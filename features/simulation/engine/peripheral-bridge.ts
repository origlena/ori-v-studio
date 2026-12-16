import { type CircuitComponentNode, type CircuitWire, TargetBoard } from '@/types';
import {
  getHardwareDefinitionByComponentId,
  resolveCanonicalPinId,
} from '@/features/hardware/board-registry';
import type {
  PeripheralInspectorState,
  PinElectricalTelemetry,
  SimulationInteractiveOverrides,
  SimulationNodeVisual,
} from '../types/simulation.types';

export interface AvrPinLocation {
  port: 'B' | 'C' | 'D' | 'E' | 'G' | 'H' | 'J' | 'L';
  bit: number;
  adcChannel?: number;
  pwmTimer?: {
    tccrAddr: number;
    comShift: number;
    ocrAddr: number;
    is16Bit?: boolean;
  };
}

// ATmega328P pin map (Uno & Nano)
const UNO_PIN_MAP: Record<string, AvrPinLocation> = {
  D0: { port: 'D', bit: 0 },
  D1: { port: 'D', bit: 1 },
  D2: { port: 'D', bit: 2 },
  D3: { port: 'D', bit: 3, pwmTimer: { tccrAddr: 0xb0, comShift: 4, ocrAddr: 0xb4 } }, // OC2B
  D4: { port: 'D', bit: 4 },
  D5: { port: 'D', bit: 5, pwmTimer: { tccrAddr: 0x44, comShift: 4, ocrAddr: 0x48 } }, // OC0B
  D6: { port: 'D', bit: 6, pwmTimer: { tccrAddr: 0x44, comShift: 6, ocrAddr: 0x47 } }, // OC0A
  D7: { port: 'D', bit: 7 },
  D8: { port: 'B', bit: 0 },
  D9: { port: 'B', bit: 1, pwmTimer: { tccrAddr: 0x80, comShift: 6, ocrAddr: 0x88, is16Bit: true } }, // OC1A
  D10: { port: 'B', bit: 2, pwmTimer: { tccrAddr: 0x80, comShift: 4, ocrAddr: 0x8a, is16Bit: true } }, // OC1B
  D11: { port: 'B', bit: 3, pwmTimer: { tccrAddr: 0xb0, comShift: 6, ocrAddr: 0xb3 } }, // OC2A
  D12: { port: 'B', bit: 4 },
  D13: { port: 'B', bit: 5 },
  A0: { port: 'C', bit: 0, adcChannel: 0 },
  A1: { port: 'C', bit: 1, adcChannel: 1 },
  A2: { port: 'C', bit: 2, adcChannel: 2 },
  A3: { port: 'C', bit: 3, adcChannel: 3 },
  A4: { port: 'C', bit: 4, adcChannel: 4 },
  A5: { port: 'C', bit: 5, adcChannel: 5 },
};

// ATmega2560 core header mapping compatible with Uno D0..D13/A0..A5 conventions
const MEGA_PIN_MAP: Record<string, AvrPinLocation> = {
  D0: { port: 'E', bit: 0 },
  D1: { port: 'E', bit: 1 },
  D2: { port: 'E', bit: 4 },
  D3: { port: 'E', bit: 5 },
  D4: { port: 'G', bit: 5, pwmTimer: { tccrAddr: 0x44, comShift: 4, ocrAddr: 0x48 } },
  D5: { port: 'E', bit: 3 },
  D6: { port: 'H', bit: 3 },
  D7: { port: 'H', bit: 4 },
  D8: { port: 'H', bit: 5 },
  D9: { port: 'H', bit: 6 },
  D10: { port: 'B', bit: 4 },
  D11: { port: 'B', bit: 5 },
  D12: { port: 'B', bit: 6 },
  D13: { port: 'B', bit: 7, pwmTimer: { tccrAddr: 0x44, comShift: 6, ocrAddr: 0x47 } },
  A0: { port: 'C', bit: 0, adcChannel: 0 },
  A1: { port: 'C', bit: 1, adcChannel: 1 },
  A2: { port: 'C', bit: 2, adcChannel: 2 },
  A3: { port: 'C', bit: 3, adcChannel: 3 },
  A4: { port: 'C', bit: 4, adcChannel: 4 },
  A5: { port: 'C', bit: 5, adcChannel: 5 },
};

export function getPinMapForBoard(board: TargetBoard): Record<string, AvrPinLocation> {
  return board === TargetBoard.ARDUINO_MEGA ? MEGA_PIN_MAP : UNO_PIN_MAP;
}

/**
 * Resolves a wire + breadboard + passive-series electrical graph where resistors and
 * closed pushbuttons propagate signal continuity between MCU GPIO and peripherals.
 */
export class CircuitTopologyIndex {
  private parent = new Map<string, string>();
  private keyToNode = new Map<string, CircuitComponentNode>();
  public readonly mcuNode: CircuitComponentNode | null = null;
  public readonly power5vRoot: string | null = null;
  public readonly gndRoot: string | null = null;
  private pinToMcuPins = new Map<string, string[]>();

  constructor(
    public readonly nodes: CircuitComponentNode[],
    public readonly wires: CircuitWire[],
    overrides: SimulationInteractiveOverrides
  ) {
    const nodeMap = new Map(nodes.map((n) => [n.instanceId, n]));
    this.mcuNode =
      nodes.find((n) => getHardwareDefinitionByComponentId(n.componentId)?.kind === 'board') ??
      null;

    // 1. Initialize DSU keys for all pins on placed nodes
    for (const node of nodes) {
      this.keyToNode.set(node.instanceId, node);
      const def = getHardwareDefinitionByComponentId(node.componentId);
      if (!def) continue;

      // Breadboard internal strip conductivity
      if (node.componentId === 'passive-breadboard') {
        const railRows = new Map<string, string[]>();
        const termCols = new Map<string, string[]>();
        for (const pin of def.pins) {
          const fullKey = this.makeKey(node.instanceId, pin.id);
          this.makeSet(fullKey);
          if (pin.id.startsWith('TP+') || pin.id.startsWith('TN-') || pin.id.startsWith('BP+') || pin.id.startsWith('BN-')) {
            const k = pin.id.slice(0, 3);
            const arr = railRows.get(k) || [];
            arr.push(fullKey);
            railRows.set(k, arr);
          } else {
            const m = pin.id.match(/^([A-J])(\d+)$/);
            if (m) {
              const half = m[1] <= 'E' ? 'TOP' : 'BOT';
              const gk = `${half}_${m[2]}`;
              const arr = termCols.get(gk) || [];
              arr.push(fullKey);
              termCols.set(gk, arr);
            }
          }
        }
        for (const grp of railRows.values()) {
          for (let i = 1; i < grp.length; i++) this.union(grp[0], grp[i]);
        }
        for (const grp of termCols.values()) {
          for (let i = 1; i < grp.length; i++) this.union(grp[0], grp[i]);
        }
      } else {
        for (const pin of def.pins) {
          this.makeSet(this.makeKey(node.instanceId, pin.id));
        }
      }

      // Series resistor bridges T1<->T2 electrically for LED/GPIO signal tracing
      if (node.componentId === 'passive-resistor-220') {
        this.union(
          this.makeKey(node.instanceId, 'T1'),
          this.makeKey(node.instanceId, 'T2')
        );
      }

      // Pushbutton internal bridges (1A<->1B and 2A<->2B permanently; 1A<->2A when pressed)
      if (node.componentId === 'passive-pushbutton') {
        this.union(this.makeKey(node.instanceId, '1A'), this.makeKey(node.instanceId, '1B'));
        this.union(this.makeKey(node.instanceId, '2A'), this.makeKey(node.instanceId, '2B'));
        const isPressed = Boolean(overrides.pressedButtons[node.instanceId] ?? node.properties?.pressed);
        if (isPressed) {
          this.union(this.makeKey(node.instanceId, '1A'), this.makeKey(node.instanceId, '2A'));
        }
      }
    }

    // 2. Union explicit user wires
    for (const wire of wires) {
      const fNode = nodeMap.get(wire.fromInstanceId);
      const tNode = nodeMap.get(wire.toInstanceId);
      if (!fNode || !tNode) continue;
      const fk = this.makeKey(
        fNode.instanceId,
        resolveCanonicalPinId(fNode.componentId, wire.fromPin)
      );
      const tk = this.makeKey(
        tNode.instanceId,
        resolveCanonicalPinId(tNode.componentId, wire.toPin)
      );
      this.makeSet(fk);
      this.makeSet(tk);
      this.union(fk, tk);
    }

    // 3. Union MCU ground pins first, then index power, ground, and GPIO roots
    if (this.mcuNode) {
      const def = getHardwareDefinitionByComponentId(this.mcuNode.componentId);
      for (const pin of def?.pins ?? []) {
        const key = this.makeKey(this.mcuNode.instanceId, pin.id);
        if (pin.type === 'ground') {
          if (!this.gndRoot) {
            this.gndRoot = this.find(key);
          } else {
            this.union(this.gndRoot, key);
            this.gndRoot = this.find(this.gndRoot);
          }
        }
      }
      for (const pin of def?.pins ?? []) {
        const root = this.find(this.makeKey(this.mcuNode.instanceId, pin.id));
        if (pin.type === 'power' && (pin.id === '5V' || pin.id === 'V3_3' || pin.id === '3V3')) {
          if (!this.power5vRoot) this.power5vRoot = root;
        }
        const existing = this.pinToMcuPins.get(root) || [];
        existing.push(pin.id);
        this.pinToMcuPins.set(root, existing);
      }
    }
  }

  private makeKey(instanceId: string, pinId: string): string {
    return `${instanceId}::${pinId}`;
  }

  private makeSet(key: string) {
    if (!this.parent.has(key)) {
      this.parent.set(key, key);
    }
  }

  private find(key: string): string {
    this.makeSet(key);
    let root = key;
    while (this.parent.get(root) !== root) {
      root = this.parent.get(root)!;
    }
    let cur = key;
    while (cur !== root) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  private union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      this.parent.set(rb, ra);
    }
  }

  private resolvePinKey(instanceId: string, pinId: string): string {
    const node = this.keyToNode.get(instanceId);
    const canonical = node ? resolveCanonicalPinId(node.componentId, pinId) : pinId;
    return this.makeKey(instanceId, canonical);
  }

  getConnectedMcuPins(instanceId: string, pinId: string): string[] {
    const root = this.find(this.resolvePinKey(instanceId, pinId));
    return this.pinToMcuPins.get(root) ?? [];
  }

  isGrounded(instanceId: string, pinId: string): boolean {
    if (!this.gndRoot) return false;
    return this.find(this.resolvePinKey(instanceId, pinId)) === this.find(this.gndRoot);
  }

  isPowered5V(instanceId: string, pinId: string): boolean {
    if (!this.power5vRoot) return false;
    return this.find(this.resolvePinKey(instanceId, pinId)) === this.find(this.power5vRoot);
  }
}

/**
 * Software I2C peripheral model bridging SSD1306 (0x3C), LCD 1602 PCF8574 (0x27),
 * and Bosch BME280 (0x76/0x77) over AVR TWI transactions.
 */
export class VirtualI2CDeviceBus {
  public readonly oledGddram = new Uint8Array(1024);
  public oledDisplayOn = true;
  private oledCol = 0;
  private oledPage = 0;
  private oledControlMode: 'command' | 'data' | null = null;
  private oledCmdBytesWritten = 0;
  private oledDataBytesWritten = 0;

  // HD44780 LCD1602 via PCF8574 @ 0x27 / 0x3F
  public lcdLines: [string, string] = ['ORI V LCD READY ', '                '];
  public lcdBacklight = true;
  private lcdChars: string[][] = [
    Array(16).fill(' '),
    Array(16).fill(' '),
  ];
  private lcdCursorRow = 0;
  private lcdCursorCol = 0;
  private lcdPrevEnable = false;
  private lcdHighNibble: number | null = null;
  private lcdBytesWritten = 0;

  // BME280 @ 0x76 / 0x77
  private bmeRegister = 0xd0;
  private bmeBytesWritten = 0;
  private activeSlaveAddr = 0;
  private temperatureC = 24.5;

  setTemperatureC(tempC: number) {
    this.temperatureC = tempC;
  }

  reset() {
    this.oledGddram.fill(0);
    this.oledDisplayOn = false;
    this.oledCol = 0;
    this.oledPage = 0;
    this.oledControlMode = null;
    this.oledCmdBytesWritten = 0;
    this.oledDataBytesWritten = 0;
    this.lcdChars = [Array(16).fill(' '), Array(16).fill(' ')];
    this.lcdLines = ['                ', '                '];
    this.lcdCursorRow = 0;
    this.lcdCursorCol = 0;
    this.lcdPrevEnable = false;
    this.lcdHighNibble = null;
    this.lcdBytesWritten = 0;
    this.bmeBytesWritten = 0;
    this.activeSlaveAddr = 0;
  }

  startTransaction(addr: number): boolean {
    this.activeSlaveAddr = addr;
    if (addr === 0x3c || addr === 0x3d) {
      this.oledControlMode = null;
      return true;
    }
    if (addr === 0x27 || addr === 0x3f || addr === 0x76 || addr === 0x77) {
      return true;
    }
    return false;
  }

  writeByte(value: number): boolean {
    if (this.activeSlaveAddr === 0x3c || this.activeSlaveAddr === 0x3d) {
      if (this.oledControlMode === null) {
        this.oledControlMode = (value & 0x40) !== 0 ? 'data' : 'command';
        return true;
      }
      if (this.oledControlMode === 'command') {
        this.oledCmdBytesWritten += 1;
        if (value === 0xaf) this.oledDisplayOn = true;
        else if (value === 0xae) this.oledDisplayOn = false;
        else if (value >= 0xb0 && value <= 0xb7) this.oledPage = value & 0x07;
        return true;
      }
      // GDDRAM write
      this.oledDataBytesWritten += 1;
      const idx = this.oledPage * 128 + (this.oledCol & 0x7f);
      if (idx >= 0 && idx < this.oledGddram.length) {
        this.oledGddram[idx] = value & 0xff;
      }
      this.oledCol += 1;
      if (this.oledCol >= 128) {
        this.oledCol = 0;
        this.oledPage = (this.oledPage + 1) & 0x07;
      }
      this.oledDisplayOn = true;
      return true;
    }

    if (this.activeSlaveAddr === 0x27 || this.activeSlaveAddr === 0x3f) {
      this.lcdBytesWritten += 1;
      const rs = (value & 0x01) !== 0;
      const en = (value & 0x04) !== 0;
      this.lcdBacklight = (value & 0x08) !== 0;
      const nibble = (value >> 4) & 0x0f;

      if (this.lcdPrevEnable && !en) {
        if (this.lcdHighNibble === null) {
          this.lcdHighNibble = nibble;
        } else {
          const fullByte = (this.lcdHighNibble << 4) | nibble;
          this.lcdHighNibble = null;
          this.applyHd44780Byte(rs, fullByte);
        }
      }
      this.lcdPrevEnable = en;
      return true;
    }

    if (this.activeSlaveAddr === 0x76 || this.activeSlaveAddr === 0x77) {
      this.bmeRegister = value & 0xff;
      this.bmeBytesWritten += 1;
      return true;
    }

    return false;
  }

  readByte(): number {
    if (this.activeSlaveAddr === 0x76 || this.activeSlaveAddr === 0x77) {
      if (this.bmeRegister === 0xd0) return 0x60; // BME280 chip ID
      if (this.bmeRegister === 0xfa) {
        // Rough MSB encoding scaled from temperatureC
        return Math.max(0, Math.min(255, Math.round((this.temperatureC + 40) * 2)));
      }
      return 0x80;
    }
    return 0xff;
  }

  private applyHd44780Byte(isData: boolean, byte: number) {
    if (!isData) {
      if (byte === 0x01) {
        this.lcdChars = [Array(16).fill(' '), Array(16).fill(' ')];
        this.lcdCursorRow = 0;
        this.lcdCursorCol = 0;
      } else if (byte === 0x02) {
        this.lcdCursorRow = 0;
        this.lcdCursorCol = 0;
      } else if ((byte & 0x80) !== 0) {
        const ddram = byte & 0x7f;
        this.lcdCursorRow = ddram >= 0x40 ? 1 : 0;
        this.lcdCursorCol = Math.min(15, ddram & 0x0f);
      }
    } else {
      const ch = byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : ' ';
      this.lcdChars[this.lcdCursorRow][this.lcdCursorCol] = ch;
      this.lcdCursorCol = (this.lcdCursorCol + 1) % 16;
    }
    this.lcdLines = [
      this.lcdChars[0].join(''),
      this.lcdChars[1].join(''),
    ];
  }

  getInspectorDevices(): PeripheralInspectorState['i2cDevices'] {
    return [
      {
        addressHex: '0x3C',
        label: 'SSD1306 128x64 OLED',
        bytesWritten: this.oledCmdBytesWritten + this.oledDataBytesWritten,
        active: this.oledCmdBytesWritten + this.oledDataBytesWritten > 0,
      },
      {
        addressHex: '0x27',
        label: 'LCD 1602 (PCF8574)',
        bytesWritten: this.lcdBytesWritten,
        active: this.lcdBytesWritten > 0,
      },
      {
        addressHex: '0x76',
        label: 'BME280 Env Sensor',
        bytesWritten: this.bmeBytesWritten,
        active: this.bmeBytesWritten > 0,
      },
    ];
  }
}

export function buildNodeVisualsFromTelemetry(
  topology: CircuitTopologyIndex,
  pins: Record<string, PinElectricalTelemetry>,
  i2cBus: VirtualI2CDeviceBus,
  overrides: SimulationInteractiveOverrides,
  uartCounters: { txRecent: boolean; rxRecent: boolean }
): {
  nodeVisuals: Record<string, SimulationNodeVisual>;
  servoTargets: PeripheralInspectorState['servoTargets'];
  sonarTargets: PeripheralInspectorState['sonarTargets'];
} {
  const nodeVisuals: Record<string, SimulationNodeVisual> = {};
  const servoTargets: PeripheralInspectorState['servoTargets'] = [];
  const sonarTargets: PeripheralInspectorState['sonarTargets'] = [];

  for (const node of topology.nodes) {
    const compId = node.componentId;
    if (
      compId === 'mcu-arduino-uno' ||
      compId === 'mcu-arduino-nano' ||
      compId === 'mcu-arduino-mega'
    ) {
      const d13 = pins['D13'];
      nodeVisuals[node.instanceId] = {
        instanceId: node.instanceId,
        builtinLedBrightness: d13 ? d13.dutyCycle : 0,
        uartTxActive: uartCounters.txRecent,
        uartRxActive: uartCounters.rxRecent,
      };
      continue;
    }

    if (compId === 'passive-led-5mm') {
      const mcuPins = topology.getConnectedMcuPins(node.instanceId, 'ANODE');
      const gndOk =
        topology.isGrounded(node.instanceId, 'CATHODE') ||
        topology.getConnectedMcuPins(node.instanceId, 'CATHODE').length === 0;
      let brightness = 0;
      for (const mp of mcuPins) {
        const t = pins[mp];
        if (t && gndOk) brightness = Math.max(brightness, t.dutyCycle);
      }
      nodeVisuals[node.instanceId] = {
        instanceId: node.instanceId,
        ledBrightness: brightness,
      };
      continue;
    }

    if (compId === 'passive-rgb-led') {
      const evalPin = (pName: string) => {
        const mps = topology.getConnectedMcuPins(node.instanceId, pName);
        return mps.reduce((max, mp) => Math.max(max, pins[mp]?.dutyCycle ?? 0), 0);
      };
      nodeVisuals[node.instanceId] = {
        instanceId: node.instanceId,
        rgb: { r: evalPin('R'), g: evalPin('G'), b: evalPin('B') },
      };
      continue;
    }

    if (compId === 'actuator-buzzer') {
      const mps = topology.getConnectedMcuPins(node.instanceId, 'SIG');
      let maxHz = 0;
      for (const mp of mps) {
        const t = pins[mp];
        if (t) {
          maxHz = Math.max(maxHz, t.toggleFrequencyHz ?? (t.high ? 440 : 0));
        }
      }
      nodeVisuals[node.instanceId] = {
        instanceId: node.instanceId,
        buzzerHz: maxHz,
      };
      continue;
    }

    if (compId === 'actuator-sg90') {
      const mps = topology.getConnectedMcuPins(node.instanceId, 'PWM');
      let duty = 0;
      for (const mp of mps) {
        duty = Math.max(duty, pins[mp]?.dutyCycle ?? 0);
      }
      const angleDeg = Math.round(duty * 180);
      servoTargets.push({ instanceId: node.instanceId, label: node.label, angleDeg });
      nodeVisuals[node.instanceId] = {
        instanceId: node.instanceId,
        servoAngleDeg: angleDeg,
      };
      continue;
    }

    if (compId === 'actuator-l298n') {
      const dutyOf = (pinId: string) =>
        topology.getConnectedMcuPins(node.instanceId, pinId).reduce((m, mp) => Math.max(m, pins[mp]?.dutyCycle ?? 0), 0);
      const highOf = (pinId: string) =>
        topology.getConnectedMcuPins(node.instanceId, pinId).some((mp) => pins[mp]?.high);
      const ena = dutyOf('ENA') || 1;
      const enb = dutyOf('ENB') || 1;
      const in1 = highOf('IN1');
      const in2 = highOf('IN2');
      const in3 = highOf('IN3');
      const in4 = highOf('IN4');
      nodeVisuals[node.instanceId] = {
        instanceId: node.instanceId,
        motorASpeed: in1 && !in2 ? ena : !in1 && in2 ? -ena : 0,
        motorBSpeed: in3 && !in4 ? enb : !in3 && in4 ? -enb : 0,
      };
      continue;
    }

    if (compId === 'passive-pushbutton') {
      nodeVisuals[node.instanceId] = {
        instanceId: node.instanceId,
        buttonPressed: Boolean(overrides.pressedButtons[node.instanceId] ?? node.properties?.pressed),
      };
      continue;
    }

    if (compId === 'passive-potentiometer') {
      nodeVisuals[node.instanceId] = {
        instanceId: node.instanceId,
        potentiometerRatio:
          overrides.potentiometers[node.instanceId] ?? node.properties?.potentiometerRatio ?? 0.5,
      };
      continue;
    }

    if (compId === 'display-ssd1306') {
      nodeVisuals[node.instanceId] = {
        instanceId: node.instanceId,
        oledActive: i2cBus.oledDisplayOn,
        oledPages: Array.from(i2cBus.oledGddram.slice(0, 128)),
      };
      continue;
    }

    if (compId === 'display-lcd1602') {
      nodeVisuals[node.instanceId] = {
        instanceId: node.instanceId,
        lcdLines: i2cBus.lcdLines,
        lcdBacklight: i2cBus.lcdBacklight,
      };
      continue;
    }

    if (compId === 'sensor-hcsr04') {
      const distanceCm =
        overrides.ultrasonicDistancesCm[node.instanceId] ?? node.properties?.distanceCm ?? 42;
      sonarTargets.push({ instanceId: node.instanceId, label: node.label, distanceCm });
    }
  }

  return { nodeVisuals, servoTargets, sonarTargets };
}
