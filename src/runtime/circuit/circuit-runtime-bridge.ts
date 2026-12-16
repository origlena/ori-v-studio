import { TargetBoard, type CircuitComponentNode, type CircuitWire } from '@/types';
import {
  getHardwareDefinitionByComponentId,
  isMicrocontrollerComponent,
  resolveCanonicalPinId,
  resolvePinDefinition,
} from '@/features/hardware/board-registry';
import { getBreadboardInternalGroup } from '@/features/hardware/breadboard';
import { validateCircuit } from '@/features/hardware/circuit-validator';
import type { EmulatorAdapter } from '../core/emulator-adapter';
import type { PinElectricalState, SimulationAccuracyTier } from '../core/types';
import { getInteractiveInputsForComponent, Hd44780LcdModel } from '../peripherals/peripheral-models';
import type { EvaluatedPeripheralState } from '../peripherals/peripheral-types';

export interface NetSignalValue {
  netKey: string;
  voltage: number;
  digitalHigh: boolean;
  driven: boolean;
  drivenLow: boolean;
  drivenHigh: boolean;
  dutyCycle: number;
  drivers: string[];
  conflict?: string;
}

export interface CircuitEvaluationSnapshot {
  evaluatedAtMs: number;
  peripherals: Record<string, EvaluatedPeripheralState>;
  netVoltages: Record<string, number>;
  conflicts: string[];
  validationErrorCount: number;
  validationWarningCount: number;
}

class UnionFind {
  private parent = new Map<string, string>();
  add(k: string) {
    if (!this.parent.has(k)) this.parent.set(k, k);
  }
  find(k: string): string {
    this.add(k);
    let r = k;
    while (this.parent.get(r) !== r) r = this.parent.get(r)!;
    let c = k;
    while (c !== r) {
      const n = this.parent.get(c)!;
      this.parent.set(c, r);
      c = n;
    }
    return r;
  }
  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      if (ra < rb) this.parent.set(rb, ra);
      else this.parent.set(ra, rb);
    }
  }
}

interface PinEndpoint {
  key: string;
  instanceId: string;
  componentId: string;
  pinId: string;
}

/**
 * Deterministic bridge connecting the React/Hardware Designer circuit netlist
 * with the live microcontroller emulator running inside the Web Worker.
 *
 * Clearly separates:
 * 1. Real firmware execution (MCU GPIO, PWM duty, ADC, UART, Timers)
 * 2. Virtual peripheral behavior (LEDs, switches, buttons, potentiometers, HC-SR04 echo, LCD)
 * 3. Approximate component simulation (DC motor RPM, buzzer frequency, thermal/resistance estimates)
 */
export class CircuitRuntimeBridge {
  private board: TargetBoard = TargetBoard.CUSTOM_GENERIC;
  private nodes: CircuitComponentNode[] = [];
  private wires: CircuitWire[] = [];
  private nodeMap = new Map<string, CircuitComponentNode>();
  private userInputs = new Map<string, Record<string, boolean | number | string>>();
  private lcdModels = new Map<string, Hd44780LcdModel>();
  private hcsr04EchoUntilCycle = new Map<string, number>();
  private hcsr04PrevTrig = new Map<string, boolean>();
  private buzzerTransitionHistory = new Map<string, { lastHigh: boolean; lastCycle: number; halfPeriodCycles: number }>();

  private validationErrorCount = 0;
  private validationWarningCount = 0;

  setCircuit(board: TargetBoard, nodes: CircuitComponentNode[], wires: CircuitWire[]): void {
    this.board = board;
    this.nodes = nodes;
    this.wires = wires;
    this.nodeMap = new Map(nodes.map((n) => [n.instanceId, n]));

    // Seed defaults for interactive components while preserving active user input values
    const activeIds = new Set(nodes.map((n) => n.instanceId));
    for (const oldId of Array.from(this.userInputs.keys())) {
      if (!activeIds.has(oldId)) {
        this.userInputs.delete(oldId);
        this.lcdModels.delete(oldId);
      }
    }

    for (const node of nodes) {
      const specs = getInteractiveInputsForComponent(node.componentId);
      if (specs.length > 0 && !this.userInputs.has(node.instanceId)) {
        const defaults: Record<string, boolean | number | string> = {};
        for (const s of specs) defaults[s.key] = s.defaultValue;
        this.userInputs.set(node.instanceId, defaults);
      }
      if (node.componentId === 'display-lcd1602' && !this.lcdModels.has(node.instanceId)) {
        this.lcdModels.set(node.instanceId, new Hd44780LcdModel());
      }
    }

    const report = validateCircuit(nodes, wires, board);
    this.validationErrorCount = report.errorCount;
    this.validationWarningCount = report.warningCount;
  }

  setInput(instanceId: string, inputKey: string, value: boolean | number | string): void {
    const existing = this.userInputs.get(instanceId) ?? {};
    existing[inputKey] = value;
    this.userInputs.set(instanceId, existing);
  }

  resetDynamicState(): void {
    this.hcsr04EchoUntilCycle.clear();
    this.hcsr04PrevTrig.clear();
    this.buzzerTransitionHistory.clear();
    for (const lcd of this.lcdModels.values()) {
      lcd.reset();
    }
  }

  /**
   * Evaluates electrical nets, pushes external inputs into the MCU adapter,
   * and returns the deterministic peripheral & net snapshot.
   */
  synchronize(adapter: EmulatorAdapter): CircuitEvaluationSnapshot {
    const state = adapter.getState();
    const diag = adapter.getDiagnostics();
    const uf = new UnionFind();
    const endpoints = new Map<string, PinEndpoint>();

    const register = (instanceId: string, rawPinId: string): PinEndpoint | null => {
      const node = this.nodeMap.get(instanceId);
      if (!node) return null;
      const canon = resolveCanonicalPinId(node.componentId, rawPinId);
      const key = `${instanceId}::${canon}`;
      if (!endpoints.has(key)) {
        endpoints.set(key, {
          key,
          instanceId,
          componentId: node.componentId,
          pinId: canon,
        });
        uf.add(key);
      }
      return endpoints.get(key)!;
    };

    // 1. Union all wire connections
    for (const wire of this.wires) {
      const a = register(wire.fromInstanceId, wire.fromPin);
      const b = register(wire.toInstanceId, wire.toPin);
      if (a && b) uf.union(a.key, b.key);
    }

    // 2. Register all pins of placed components & internal bridges (breadboard, MCU shared rails, closed switches, resistors)
    const internalGroups = new Map<string, string[]>();
    for (const node of this.nodes) {
      const def = getHardwareDefinitionByComponentId(node.componentId);
      if (!def) continue;

      for (const pinDef of def.pins) {
        // Skip floating breadboard holes unless wired
        if (def.kind === 'breadboard' && !endpoints.has(`${node.instanceId}::${pinDef.id}`)) {
          continue;
        }
        const ep = register(node.instanceId, pinDef.id);
        if (!ep) continue;

        let group = pinDef.internalGroup ?? null;
        if (!group && def.kind === 'breadboard') {
          group = getBreadboardInternalGroup(pinDef.id);
        }
        if (group) {
          const gk = `${node.instanceId}::${group}`;
          const list = internalGroups.get(gk) ?? [];
          list.push(ep.key);
          internalGroups.set(gk, list);
        }
      }

      // Dynamic internal conduction:
      // - Resistor conducts passively between T1 and T2 (series voltage/signal pass-through for digital/LEDs)
      if (node.componentId === 'passive-resistor-220') {
        uf.union(`${node.instanceId}::T1`, `${node.instanceId}::T2`);
      }

      // - Tactile Pushbutton conducts 1A <-> 2A when pressed
      if (node.componentId === 'passive-pushbutton') {
        const pressed = Boolean(this.userInputs.get(node.instanceId)?.pressed);
        if (pressed) {
          uf.union(`${node.instanceId}::1A`, `${node.instanceId}::2A`);
        }
      }

      // - Toggle Switch conducts COM <-> NO when closed, COM <-> NC when open
      if (node.componentId === 'passive-toggle-switch') {
        const closed = Boolean(this.userInputs.get(node.instanceId)?.closed);
        if (closed) {
          uf.union(`${node.instanceId}::COM`, `${node.instanceId}::NO`);
        } else {
          uf.union(`${node.instanceId}::COM`, `${node.instanceId}::NC`);
        }
      }
    }

    for (const keys of internalGroups.values()) {
      for (let i = 1; i < keys.length; i++) {
        uf.union(keys[0], keys[i]);
      }
    }

    // 3. Identify primary MCU node
    const primaryMcu = this.nodes.find((n) => isMicrocontrollerComponent(n.componentId)) ?? null;
    const logicV = primaryMcu
      ? getHardwareDefinitionByComponentId(primaryMcu.componentId)?.logicVoltage ?? 5
      : 5;

    // 4. Collect active drivers per net
    const netDrivers = new Map<
      string,
      {
        voltages: number[];
        dutyCycles: number[];
        drivenHigh: boolean;
        drivenLow: boolean;
        driverNames: string[];
      }
    >();

    const addDriver = (
      pinKey: string,
      voltage: number,
      dutyCycle: number,
      isHigh: boolean,
      isLow: boolean,
      driverName: string
    ) => {
      const root = uf.find(pinKey);
      let entry = netDrivers.get(root);
      if (!entry) {
        entry = { voltages: [], dutyCycles: [], drivenHigh: false, drivenLow: false, driverNames: [] };
        netDrivers.set(root, entry);
      }
      entry.voltages.push(voltage);
      entry.dutyCycles.push(dutyCycle);
      if (isHigh) entry.drivenHigh = true;
      if (isLow) entry.drivenLow = true;
      entry.driverNames.push(driverName);
    };

    // MCU power, ground, and GPIO drivers
    if (primaryMcu) {
      const mcuDef = getHardwareDefinitionByComponentId(primaryMcu.componentId);
      if (mcuDef) {
        for (const pinDef of mcuDef.pins) {
          const key = `${primaryMcu.instanceId}::${pinDef.id}`;
          if (pinDef.type === 'ground' || pinDef.direction === 'ground') {
            addDriver(key, 0, 0, false, true, `${primaryMcu.label}.${pinDef.label}(GND)`);
          } else if (pinDef.direction === 'power-source') {
            addDriver(
              key,
              pinDef.voltage.nominal,
              1,
              true,
              false,
              `${primaryMcu.label}.${pinDef.label}(${pinDef.voltage.nominal}V)`
            );
          } else {
            const mcuPinState: PinElectricalState | undefined = state.pins[pinDef.id];
            if (mcuPinState) {
              if (mcuPinState.mode === 'output' || mcuPinState.mode === 'pwm') {
                addDriver(
                  key,
                  mcuPinState.dutyCycle * logicV,
                  mcuPinState.dutyCycle,
                  mcuPinState.digitalHigh,
                  !mcuPinState.digitalHigh,
                  `${primaryMcu.label}.${pinDef.label}`
                );
              }
            }
          }
        }
      }
    }

    // Virtual power supply & sensor output drivers
    for (const node of this.nodes) {
      const inputs = this.userInputs.get(node.instanceId) ?? {};
      if (node.componentId === 'power-supply-rail') {
        const enabled = inputs.enabled !== false;
        const voltage = Number(inputs.voltage ?? 5.0);
        addDriver(`${node.instanceId}::GND`, 0, 0, false, true, `${node.label}.GND`);
        if (enabled) {
          addDriver(`${node.instanceId}::VOUT`, voltage, 1, voltage >= 2, false, `${node.label}.VOUT(${voltage}V)`);
        }
      } else if (node.componentId === 'passive-potentiometer') {
        const pct = Math.max(0, Math.min(100, Number(inputs.position ?? 50)));
        const vOut = Number(((pct / 100) * logicV).toFixed(2));
        addDriver(`${node.instanceId}::WIPER`, vOut, pct / 100, vOut >= logicV * 0.5, vOut < 0.8, `${node.label}.WIPER`);
      } else if (node.componentId === 'sensor-ldr-analog') {
        const pct = Math.max(0, Math.min(100, Number(inputs.lightPct ?? 65)));
        const vOut = Number(((pct / 100) * logicV).toFixed(2));
        addDriver(`${node.instanceId}::AO`, vOut, pct / 100, vOut >= logicV * 0.5, vOut < 0.8, `${node.label}.AO`);
      } else if (node.componentId === 'sensor-pir-digital') {
        const motion = Boolean(inputs.motionDetected);
        addDriver(
          `${node.instanceId}::OUT`,
          motion ? 3.3 : 0,
          motion ? 1 : 0,
          motion,
          !motion,
          `${node.label}.OUT`
        );
      } else if (node.componentId === 'sensor-hcsr04') {
        const echoUntil = this.hcsr04EchoUntilCycle.get(node.instanceId) ?? 0;
        const echoHigh = diag.cyclesExecuted < echoUntil;
        addDriver(
          `${node.instanceId}::ECHO`,
          echoHigh ? 5 : 0,
          echoHigh ? 1 : 0,
          echoHigh,
          !echoHigh,
          `${node.label}.ECHO`
        );
      }
    }

    // Build resolved net signal table + conflicts
    const resolvedNets = new Map<string, NetSignalValue>();
    const conflicts: string[] = [];

    for (const [root, drv] of netDrivers.entries()) {
      let conflict: string | undefined;
      if (drv.drivenHigh && drv.drivenLow) {
        conflict = `Electrical contention / short on net (${drv.driverNames.join(' vs ')})`;
        conflicts.push(conflict);
      }
      const avgV =
        drv.voltages.length > 0
          ? drv.voltages.reduce((a, b) => a + b, 0) / drv.voltages.length
          : 0;
      const maxDuty = drv.dutyCycles.length > 0 ? Math.max(...drv.dutyCycles) : 0;

      // Ground wins in a dead short for voltage check safety
      const voltage = drv.drivenLow && !drv.drivenHigh ? 0 : drv.drivenHigh && drv.drivenLow ? 0 : avgV;
      resolvedNets.set(root, {
        netKey: root,
        voltage: Number(voltage.toFixed(2)),
        digitalHigh: drv.drivenHigh && !drv.drivenLow,
        driven: true,
        drivenLow: drv.drivenLow,
        drivenHigh: drv.drivenHigh,
        dutyCycle: maxDuty,
        drivers: drv.driverNames,
        conflict,
      });
    }

    const readPinNet = (instanceId: string, pinId: string): NetSignalValue | null => {
      const root = uf.find(`${instanceId}::${pinId}`);
      return resolvedNets.get(root) ?? null;
    };

    const netVoltages: Record<string, number> = {};
    for (const [k, v] of resolvedNets.entries()) {
      netVoltages[k] = v.voltage;
    }

    // 5. Feed external net signals back into MCU input pins!
    if (primaryMcu) {
      const mcuDef = getHardwareDefinitionByComponentId(primaryMcu.componentId);
      if (mcuDef) {
        for (const pinDef of mcuDef.pins) {
          if (pinDef.type === 'power' || pinDef.type === 'ground' || pinDef.type === 'reset') continue;
          const mcuPin = state.pins[pinDef.id];
          if (!mcuPin) continue;
          if (mcuPin.mode === 'output' || mcuPin.mode === 'pwm') continue;

          const net = readPinNet(primaryMcu.instanceId, pinDef.id);
          if (net && net.driven) {
            if (pinDef.capabilities.includes('analog-input')) {
              adapter.setAnalogInput(pinDef.id, net.voltage);
            }
            if (pinDef.capabilities.includes('digital-input')) {
              adapter.setDigitalInput(pinDef.id, net.digitalHigh);
            }
          } else if (mcuPin.mode === 'input_pullup') {
            adapter.setDigitalInput(pinDef.id, true);
          } else {
            adapter.setDigitalInput(pinDef.id, false);
          }
        }
      }
    }

    // 6. Evaluate every peripheral device state
    const peripherals: Record<string, EvaluatedPeripheralState> = {};

    for (const node of this.nodes) {
      if (isMicrocontrollerComponent(node.componentId)) continue;
      const def = getHardwareDefinitionByComponentId(node.componentId);
      if (!def) continue;

      const inputs = { ...(this.userInputs.get(node.instanceId) ?? {}) };
      const diagnostics: string[] = [];

      if (node.componentId === 'passive-led-5mm') {
        const anodeNet = readPinNet(node.instanceId, 'ANODE');
        const cathodeNet = readPinNet(node.instanceId, 'CATHODE');
        const vA = anodeNet?.voltage ?? 0;
        const vK = cathodeNet?.voltage ?? 0;
        const forwardV = vA - vK;
        const active = Boolean(anodeNet?.drivenHigh && cathodeNet?.drivenLow && forwardV >= 1.6);
        const brightness = active ? Math.max(0.08, Math.min(1, anodeNet?.dutyCycle ?? 1)) : 0;

        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy: 'virtual-peripheral-behavior',
          powered: active,
          active,
          summary: active
            ? `Illuminated (${Math.round(brightness * 100)}% duty, ${vA.toFixed(1)}V)`
            : 'Off',
          inputs,
          outputs: { brightness, voltage: forwardV },
          diagnostics,
        };
      } else if (node.componentId === 'passive-rgb-led') {
        const comNet = readPinNet(node.instanceId, 'GND');
        const rNet = readPinNet(node.instanceId, 'R');
        const gNet = readPinNet(node.instanceId, 'G');
        const bNet = readPinNet(node.instanceId, 'B');
        const grounded = Boolean(comNet?.drivenLow);
        const rVal = grounded && rNet?.drivenHigh ? Math.round((rNet.dutyCycle || 1) * 255) : 0;
        const gVal = grounded && gNet?.drivenHigh ? Math.round((gNet.dutyCycle || 1) * 255) : 0;
        const bVal = grounded && bNet?.drivenHigh ? Math.round((bNet.dutyCycle || 1) * 255) : 0;
        const active = rVal > 0 || gVal > 0 || bVal > 0;
        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy: 'virtual-peripheral-behavior',
          powered: grounded,
          active,
          summary: active ? `RGB(${rVal}, ${gVal}, ${bVal})` : grounded ? 'Off' : 'GND unconnected',
          inputs,
          outputs: { rgb: [rVal, gVal, bVal] },
          diagnostics,
        };
      } else if (node.componentId === 'passive-pushbutton') {
        const pressed = Boolean(inputs.pressed);
        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy: 'virtual-peripheral-behavior',
          powered: true,
          active: pressed,
          summary: pressed ? 'Pressed (contacts closed)' : 'Released (open)',
          inputs,
          outputs: {},
          diagnostics,
        };
      } else if (node.componentId === 'passive-toggle-switch') {
        const closed = Boolean(inputs.closed);
        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy: 'virtual-peripheral-behavior',
          powered: true,
          active: closed,
          summary: closed ? 'ON (COM → NO)' : 'OFF (COM → NC)',
          inputs,
          outputs: {},
          diagnostics,
        };
      } else if (node.componentId === 'passive-potentiometer') {
        const pct = Number(inputs.position ?? 50);
        const wiperNet = readPinNet(node.instanceId, 'WIPER');
        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy: 'virtual-peripheral-behavior',
          powered: true,
          active: true,
          summary: `${pct}% (${(wiperNet?.voltage ?? 0).toFixed(2)}V)`,
          inputs,
          outputs: { voltage: wiperNet?.voltage ?? 0 },
          diagnostics,
        };
      } else if (node.componentId === 'actuator-sg90') {
        const vccNet = readPinNet(node.instanceId, 'VCC');
        const gndNet = readPinNet(node.instanceId, 'GND');
        const pwmNet = readPinNet(node.instanceId, 'PWM');
        const powered = Boolean(vccNet && vccNet.voltage >= 4.0 && gndNet?.drivenLow);
        // Map standard servo PWM duty (or 0..1 analogWrite) to 0..180 degrees
        const duty = pwmNet?.dutyCycle ?? 0;
        const angleDeg = powered
          ? Math.max(0, Math.min(180, Math.round(duty * 180)))
          : 0;
        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy: 'approximate-simulation',
          powered,
          active: powered && Boolean(pwmNet?.driven),
          summary: powered ? `Angle ${angleDeg}° (duty ${(duty * 100).toFixed(1)}%)` : 'Unpowered',
          inputs,
          outputs: { angleDeg },
          diagnostics,
        };
      } else if (node.componentId === 'actuator-buzzer') {
        const posNet = readPinNet(node.instanceId, 'POS');
        const negNet = readPinNet(node.instanceId, 'NEG');
        const isHigh = Boolean(posNet?.drivenHigh && negNet?.drivenLow);
        const tracker = this.buzzerTransitionHistory.get(node.instanceId) ?? {
          lastHigh: false,
          lastCycle: diag.cyclesExecuted,
          halfPeriodCycles: 0,
        };
        if (tracker.lastHigh !== isHigh) {
          const delta = diag.cyclesExecuted - tracker.lastCycle;
          if (delta > 0) tracker.halfPeriodCycles = delta;
          tracker.lastCycle = diag.cyclesExecuted;
          tracker.lastHigh = isHigh;
          this.buzzerTransitionHistory.set(node.instanceId, tracker);
        }
        const hz =
          tracker.halfPeriodCycles > 0 && diag.cyclesExecuted - tracker.lastCycle < diag.clockHz / 10
            ? Math.round(diag.clockHz / (2 * tracker.halfPeriodCycles))
            : posNet && posNet.dutyCycle > 0.02 && posNet.dutyCycle < 0.98
            ? 490
            : isHigh
            ? 2400
            : 0;
        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy: 'approximate-simulation',
          powered: Boolean(negNet?.drivenLow),
          active: hz > 0,
          summary: hz > 0 ? `Tone ~${hz} Hz` : 'Silent',
          inputs,
          outputs: { buzzerHz: hz },
          diagnostics,
        };
      } else if (node.componentId === 'actuator-dc-motor' || node.componentId === 'actuator-l298n') {
        const in1 =
          node.componentId === 'actuator-dc-motor'
            ? readPinNet(node.instanceId, 'POS')
            : readPinNet(node.instanceId, 'IN1');
        const in2 =
          node.componentId === 'actuator-dc-motor'
            ? readPinNet(node.instanceId, 'NEG')
            : readPinNet(node.instanceId, 'IN2');
        const ena = node.componentId === 'actuator-l298n' ? readPinNet(node.instanceId, 'ENA') : null;
        const h1 = Boolean(in1?.drivenHigh);
        const h2 = Boolean(in2?.drivenHigh);
        const enableFactor = ena ? (ena.driven ? ena.dutyCycle || (ena.digitalHigh ? 1 : 0) : 0) : 1;
        let dir: 'CW' | 'CCW' | 'BRAKE' | 'COAST' = 'COAST';
        let speedPct = 0;
        if (h1 && !h2) {
          dir = 'CW';
          speedPct = Math.round(((in1?.dutyCycle || 1) * enableFactor) * 100);
        } else if (!h1 && h2) {
          dir = 'CCW';
          speedPct = Math.round(((in2?.dutyCycle || 1) * enableFactor) * 100);
        } else if (h1 && h2) {
          dir = 'BRAKE';
        }
        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy: 'approximate-simulation',
          powered: h1 || h2,
          active: speedPct > 0,
          summary: speedPct > 0 ? `${dir} @ ${speedPct}%` : dir,
          inputs,
          outputs: { motorDirection: dir, motorSpeedPct: speedPct },
          diagnostics,
        };
      } else if (node.componentId === 'display-lcd1602') {
        const vdd = readPinNet(node.instanceId, 'VDD');
        const vss = readPinNet(node.instanceId, 'VSS');
        const powered = Boolean(vdd && vdd.voltage >= 4.0 && vss?.drivenLow);
        const lcd = this.lcdModels.get(node.instanceId) ?? new Hd44780LcdModel();
        if (powered) {
          lcd.samplePins(
            Boolean(readPinNet(node.instanceId, 'RS')?.digitalHigh),
            Boolean(readPinNet(node.instanceId, 'E')?.digitalHigh),
            Boolean(readPinNet(node.instanceId, 'D4')?.digitalHigh),
            Boolean(readPinNet(node.instanceId, 'D5')?.digitalHigh),
            Boolean(readPinNet(node.instanceId, 'D6')?.digitalHigh),
            Boolean(readPinNet(node.instanceId, 'D7')?.digitalHigh)
          );
        }
        const lcdLines = lcd.getLines();
        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy: 'virtual-peripheral-behavior',
          powered,
          active: powered,
          summary: powered ? `${lcdLines[0].trim() || 'LCD Ready'}` : 'Unpowered',
          inputs,
          outputs: { lcdLines },
          diagnostics,
        };
      } else if (node.componentId === 'display-lcd1602-i2c' || node.componentId === 'display-ssd1306') {
        const vcc = readPinNet(node.instanceId, 'VCC');
        const gnd = readPinNet(node.instanceId, 'GND');
        const sda = readPinNet(node.instanceId, 'SDA');
        const scl = readPinNet(node.instanceId, 'SCL');
        const powered = Boolean(vcc && vcc.voltage >= 3.0 && gnd?.drivenLow);
        const busWired = Boolean(sda && scl);
        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy: 'virtual-peripheral-behavior',
          powered,
          active: powered && busWired,
          summary: powered
            ? busWired
              ? `I2C bus ready (${node.componentId === 'display-ssd1306' ? '0x3C' : '0x27'})`
              : 'Powered (SDA/SCL unwired)'
            : 'Unpowered',
          inputs,
          outputs: {
            oledStatus: powered && busWired ? 'I2C ACTIVE' : 'IDLE',
            lcdLines:
              node.componentId === 'display-lcd1602-i2c'
                ? [powered ? 'I2C LCD 0x27    ' : '                ', busWired ? 'BUS CONNECTED   ' : 'NO I2C WIRES    ']
                : undefined,
          },
          diagnostics,
        };
      } else if (node.componentId === 'sensor-hcsr04') {
        const vcc = readPinNet(node.instanceId, 'VCC');
        const gnd = readPinNet(node.instanceId, 'GND');
        const trig = readPinNet(node.instanceId, 'TRIG');
        const powered = Boolean(vcc && vcc.voltage >= 4.5 && gnd?.drivenLow);
        const trigHigh = Boolean(trig?.digitalHigh);
        const prevTrig = this.hcsr04PrevTrig.get(node.instanceId) ?? false;
        this.hcsr04PrevTrig.set(node.instanceId, trigHigh);

        const distanceCm = Math.max(2, Math.min(400, Number(inputs.distanceCm ?? 42)));
        if (powered && !prevTrig && trigHigh) {
          const echoMicros = distanceCm * 58;
          const echoCycles = Math.round((echoMicros / 1_000_000) * diag.clockHz);
          this.hcsr04EchoUntilCycle.set(node.instanceId, diag.cyclesExecuted + echoCycles);
        }
        const echoActive = diag.cyclesExecuted < (this.hcsr04EchoUntilCycle.get(node.instanceId) ?? 0);
        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy: 'virtual-peripheral-behavior',
          powered,
          active: powered && echoActive,
          summary: powered ? `${distanceCm} cm${echoActive ? ' (ECHO)' : ''}` : 'Unpowered',
          inputs,
          outputs: { echoActive },
          diagnostics,
        };
      } else {
        const accuracy: SimulationAccuracyTier =
          node.componentId === 'passive-resistor-220' || node.componentId === 'passive-breadboard'
            ? 'virtual-peripheral-behavior'
            : 'approximate-simulation';
        peripherals[node.instanceId] = {
          instanceId: node.instanceId,
          componentId: node.componentId,
          label: node.label,
          accuracy,
          powered: true,
          active: true,
          summary: def.shortName,
          inputs,
          outputs: {},
          diagnostics,
        };
      }
    }

    return {
      evaluatedAtMs: Date.now(),
      peripherals,
      netVoltages,
      conflicts,
      validationErrorCount: this.validationErrorCount,
      validationWarningCount: this.validationWarningCount,
    };
  }
}
