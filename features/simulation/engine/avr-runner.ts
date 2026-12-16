import {
  AVRADC,
  AVRIOPort,
  AVRTimer,
  AVRTWI,
  AVRUSART,
  CPU,
  PinState,
  adcConfig,
  avrInstruction,
  portBConfig,
  portCConfig,
  portDConfig,
  portEConfig,
  portGConfig,
  portHConfig,
  timer0Config,
  timer1Config,
  timer2Config,
  twiConfig,
  usart0Config,
} from 'avr8js';
import { type CircuitComponentNode, type CircuitWire, TargetBoard } from '@/types';
import type {
  FirmwareHexSourceKind,
  PeripheralInspectorState,
  PinElectricalTelemetry,
  SimulationInteractiveOverrides,
  SimulationSnapshot,
  SimulationStatus,
} from '../types/simulation.types';
import { getBoardSimulationCapability } from './board-capabilities';
import { parseIntelHex } from './hex-parser';
import {
  type AvrPinLocation,
  CircuitTopologyIndex,
  VirtualI2CDeviceBus,
  buildNodeVisualsFromTelemetry,
  getPinMapForBoard,
} from './peripheral-bridge';

const MAX_CYCLES_PER_STEP_SLICE = 500_000;

export class AvrSimulationRunner {
  public readonly board: TargetBoard;
  public readonly cpuHz = 16_000_000;
  private cpu: CPU;
  private ports: Record<string, AVRIOPort>;
  private adc: AVRADC;
  private usart: AVRUSART;
  private twi: AVRTWI;
  private i2cBus = new VirtualI2CDeviceBus();
  private timers: AVRTimer[];

  private topology: CircuitTopologyIndex;
  private overrides: SimulationInteractiveOverrides = {
    pressedButtons: {},
    potentiometers: {},
    ultrasonicDistancesCm: {},
    temperaturesC: {},
  };

  private firmwareLabel = 'No firmware loaded';
  private firmwareSource: FirmwareHexSourceKind = 'sample-hex';
  private status: SimulationStatus = 'idle';
  private speedMultiplier = 1;
  private lastHexText = '';

  // Serial & toggle telemetry
  private serialChunks: string[] = [];
  private serialRxQueue: number[] = [];
  private uartTxBytes = 0;
  private uartRxBytes = 0;
  private uartTxRecentUntilCycle = 0;
  private uartRxRecentUntilCycle = 0;
  private pinToggleCounts = new Map<string, number>();
  private lastPinLogicStates = new Map<string, boolean>();
  private windowStartCycle = 0;
  private onSerialRx?: (text: string, virtualTimeMs: number) => void;
  private syncingInputs = false;

  // Sonar ECHO pulse tracking
  private prevTrigStates = new Map<string, boolean>();

  constructor(options: {
    board: TargetBoard;
    hexText: string;
    firmwareLabel?: string;
    firmwareSource?: FirmwareHexSourceKind;
    circuitNodes?: CircuitComponentNode[];
    circuitWires?: CircuitWire[];
    overrides?: Partial<SimulationInteractiveOverrides>;
    onSerialRx?: (text: string, virtualTimeMs: number) => void;
  }) {
    const cap = getBoardSimulationCapability(options.board);
    if (!cap.supportsHexSimulation) {
      throw new Error(cap.notice);
    }

    this.board = options.board;
    this.firmwareLabel = options.firmwareLabel ?? 'AVR Firmware (.hex)';
    this.firmwareSource = options.firmwareSource ?? 'sample-hex';
    this.lastHexText = options.hexText;
    this.onSerialRx = options.onSerialRx;
    if (options.overrides) {
      this.overrides = {
        pressedButtons: options.overrides.pressedButtons ?? {},
        potentiometers: options.overrides.potentiometers ?? {},
        ultrasonicDistancesCm: options.overrides.ultrasonicDistancesCm ?? {},
        temperaturesC: options.overrides.temperaturesC ?? {},
        pinOverrides: options.overrides.pinOverrides,
      };
    }

    const parsed = parseIntelHex(
      options.hexText,
      options.board === TargetBoard.ARDUINO_MEGA ? 256 * 1024 : 32 * 1024
    );

    const sramBytes = options.board === TargetBoard.ARDUINO_MEGA ? 8192 : 2048;
    this.cpu = new CPU(parsed.progMem, sramBytes);
    this.ports = this.initPorts(this.cpu, options.board);
    this.timers = [
      new AVRTimer(this.cpu, timer0Config),
      new AVRTimer(this.cpu, timer1Config),
      new AVRTimer(this.cpu, timer2Config),
    ];
    this.adc = new AVRADC(this.cpu, adcConfig);
    this.usart = new AVRUSART(this.cpu, usart0Config, this.cpuHz);
    this.twi = new AVRTWI(this.cpu, twiConfig, this.cpuHz);

    this.topology = new CircuitTopologyIndex(
      options.circuitNodes ?? [],
      options.circuitWires ?? [],
      this.overrides
    );

    this.wirePeripherals();
    this.syncInputsToMcu();
    this.status = 'running';
  }

  private initPorts(cpu: CPU, board: TargetBoard): Record<string, AVRIOPort> {
    const base: Record<string, AVRIOPort> = {
      B: new AVRIOPort(cpu, portBConfig),
      C: new AVRIOPort(cpu, portCConfig),
      D: new AVRIOPort(cpu, portDConfig),
    };
    if (board === TargetBoard.ARDUINO_MEGA) {
      base.E = new AVRIOPort(cpu, portEConfig);
      base.G = new AVRIOPort(cpu, portGConfig);
      base.H = new AVRIOPort(cpu, portHConfig);
    }
    return base;
  }

  private wirePeripherals() {
    this.usart.onByteTransmit = (byte) => {
      const ch = String.fromCharCode(byte);
      this.uartTxBytes += 1;
      this.uartTxRecentUntilCycle = this.cpu.cycles + 400_000;
      this.serialChunks.push(ch);
      if (this.serialChunks.length > 512) {
        this.serialChunks = this.serialChunks.slice(-512);
      }
      this.onSerialRx?.(ch, (this.cpu.cycles / this.cpuHz) * 1000);
    };

    this.twi.eventHandler = {
      start: () => this.twi.completeStart(),
      stop: () => this.twi.completeStop(),
      connectToSlave: (addr) => {
        const ack = this.i2cBus.startTransaction(addr);
        this.twi.completeConnect(ack);
      },
      writeByte: (value) => {
        const ack = this.i2cBus.writeByte(value);
        this.twi.completeWrite(ack);
      },
      readByte: () => {
        this.twi.completeRead(this.i2cBus.readByte());
      },
    };

    // Listen for GPIO state transitions, pull-up activation, toggle frequencies, and HC-SR04 TRIG edges
    const pinMap = getPinMapForBoard(this.board);
    for (const [pinId, loc] of Object.entries(pinMap)) {
      const port = this.ports[loc.port];
      if (!port) continue;
      port.addListener(() => {
        if (!this.syncingInputs) {
          this.syncSinglePinInputState(pinId, loc, port);
        }
        const st = port.pinState(loc.bit);
        const isHigh = st === PinState.High;
        const prev = this.lastPinLogicStates.get(pinId) ?? false;
        if (isHigh !== prev) {
          this.lastPinLogicStates.set(pinId, isHigh);
          this.pinToggleCounts.set(pinId, (this.pinToggleCounts.get(pinId) ?? 0) + 1);
          this.handleSonarTriggerEdge(pinId, isHigh);
        }
      });
    }
  }

  private handleSonarTriggerEdge(changedPinId: string, isHigh: boolean) {
    const pinMap = getPinMapForBoard(this.board);
    for (const node of this.topology.nodes) {
      if (node.componentId !== 'sensor-hcsr04') continue;
      const trigPins = this.topology.getConnectedMcuPins(node.instanceId, 'TRIG');
      if (!trigPins.includes(changedPinId)) continue;
      const prevHigh = this.prevTrigStates.get(node.instanceId) ?? false;
      this.prevTrigStates.set(node.instanceId, isHigh);
      // Falling edge completes trigger -> schedule ECHO pulse proportional to distance
      if (prevHigh && !isHigh) {
        const distanceCm =
          this.overrides.ultrasonicDistancesCm[node.instanceId] ?? node.properties?.distanceCm ?? 42;
        const echoPins = this.topology.getConnectedMcuPins(node.instanceId, 'ECHO');
        const pulseCycles = Math.max(1600, Math.round(distanceCm * 58 * (this.cpuHz / 1_000_000)));
        for (const ep of echoPins) {
          const loc = pinMap[ep];
          const port = loc ? this.ports[loc.port] : undefined;
          if (!port) continue;
          port.setPin(loc.bit, true);
          this.cpu.addClockEvent(() => {
            port.setPin(loc.bit, false);
          }, pulseCycles);
        }
      }
    }
  }

  updateCircuit(nodes: CircuitComponentNode[], wires: CircuitWire[]) {
    this.topology = new CircuitTopologyIndex(nodes, wires, this.overrides);
    this.syncInputsToMcu();
  }

  updateOverrides(overrides: SimulationInteractiveOverrides) {
    this.overrides = overrides;
    this.topology = new CircuitTopologyIndex(this.topology.nodes, this.topology.wires, overrides);
    this.syncInputsToMcu();
  }

  setSpeedMultiplier(multiplier: number) {
    this.speedMultiplier = Math.max(0.1, Math.min(4, multiplier));
  }

  setStatus(status: SimulationStatus) {
    this.status = status;
  }

  sendSerialInput(text: string) {
    for (let i = 0; i < text.length; i++) {
      this.serialRxQueue.push(text.charCodeAt(i));
    }
    this.pumpSerialRxQueue();
  }

  private pumpSerialRxQueue() {
    if (this.serialRxQueue.length === 0 || this.usart.rxBusy) return;
    const nextByte = this.serialRxQueue.shift()!;
    this.uartRxBytes += 1;
    this.uartRxRecentUntilCycle = this.cpu.cycles + 400_000;
    this.usart.writeByte(nextByte, false);
  }

  reset() {
    this.cpu.reset();
    this.i2cBus.reset();
    this.serialChunks = [];
    this.serialRxQueue = [];
    this.pinToggleCounts.clear();
    this.lastPinLogicStates.clear();
    this.windowStartCycle = 0;
    this.uartTxBytes = 0;
    this.uartRxBytes = 0;
    this.syncInputsToMcu();
  }

  /**
   * Executes up to `cycleCount` AVR clock cycles while capping slices against infinite stalls.
   */
  stepCycles(cycleCount: number) {
    const budget = Math.max(1, Math.min(MAX_CYCLES_PER_STEP_SLICE, Math.round(cycleCount)));
    const targetCycle = this.cpu.cycles + budget;
    let iterations = 0;
    const maxLoopGuard = budget + 50_000;

    while (this.cpu.cycles < targetCycle && iterations < maxLoopGuard) {
      if ((iterations & 0x3f) === 0 && this.serialRxQueue.length > 0 && !this.usart.rxBusy) {
        this.pumpSerialRxQueue();
      }
      avrInstruction(this.cpu);
      this.cpu.tick();
      iterations += 1;
    }
  }

  private syncSinglePinInputState(
    pinId: string,
    loc: { port: string; bit: number },
    port: AVRIOPort
  ) {
    this.syncingInputs = true;
    try {
      if (this.overrides.pinOverrides && pinId in this.overrides.pinOverrides) {
        port.setPin(loc.bit, Boolean(this.overrides.pinOverrides[pinId]));
        return;
      }
      // Check if an active pressed pushbutton pulls this pin LOW or HIGH
      for (const node of this.topology.nodes) {
        if (node.componentId !== 'passive-pushbutton') continue;
        const isPressed = Boolean(
          this.overrides.pressedButtons[node.instanceId] ?? node.properties?.pressed
        );
        if (!isPressed) continue;
        const mcuPins = this.topology.getConnectedMcuPins(node.instanceId, '1A');
        if (!mcuPins.includes(pinId)) continue;
        if (
          this.topology.isGrounded(node.instanceId, '1A') ||
          this.topology.isGrounded(node.instanceId, '2A')
        ) {
          port.setPin(loc.bit, false);
          return;
        }
        if (
          this.topology.isPowered5V(node.instanceId, '1A') ||
          this.topology.isPowered5V(node.instanceId, '2A')
        ) {
          port.setPin(loc.bit, true);
          return;
        }
      }
      const st = port.pinState(loc.bit);
      if (st === PinState.InputPullUp) {
        port.setPin(loc.bit, true);
      } else if (st === PinState.Input) {
        port.setPin(loc.bit, false);
      }
    } finally {
      this.syncingInputs = false;
    }
  }

  /**
   * Synchronizes interactive Pushbuttons, Potentiometers (ADC), and BME280 temperatures into MCU pins & ADC.
   */
  private syncInputsToMcu() {
    const pinMap = getPinMapForBoard(this.board);

    for (const [pinId, loc] of Object.entries(pinMap)) {
      const port = this.ports[loc.port];
      if (!port) continue;
      this.syncSinglePinInputState(pinId, loc, port);
    }

    for (const node of this.topology.nodes) {
      if (node.componentId === 'passive-potentiometer') {
        const ratio = Math.max(
          0,
          Math.min(
            1,
            this.overrides.potentiometers[node.instanceId] ??
              node.properties?.potentiometerRatio ??
              0.5
          )
        );
        const mcuPins = this.topology.getConnectedMcuPins(node.instanceId, 'SIG');
        for (const mp of mcuPins) {
          const loc = pinMap[mp];
          if (loc?.adcChannel !== undefined) {
            this.adc.channelValues[loc.adcChannel] = Number((ratio * 5.0).toFixed(3));
          }
        }
      } else if (node.componentId === 'sensor-bme280') {
        const tempC =
          this.overrides.temperaturesC[node.instanceId] ?? node.properties?.temperatureC ?? 24.5;
        this.i2cBus.setTemperatureC(tempC);
      }
    }
  }

  private readPwmDuty(loc: AvrPinLocation): { active: boolean; dutyCycle: number; freqHz: number } {
    if (!loc.pwmTimer) return { active: false, dutyCycle: 0, freqHz: 0 };
    const tccr = this.cpu.readData(loc.pwmTimer.tccrAddr);
    const comBits = (tccr >> loc.pwmTimer.comShift) & 0x03;
    if (comBits === 0) return { active: false, dutyCycle: 0, freqHz: 0 };
    const ocr = loc.pwmTimer.is16Bit
      ? this.cpu.readData(loc.pwmTimer.ocrAddr) | (this.cpu.readData(loc.pwmTimer.ocrAddr + 1) << 8)
      : this.cpu.readData(loc.pwmTimer.ocrAddr);
    const maxTop = loc.pwmTimer.is16Bit ? 65535 : 255;
    const rawRatio = Math.max(0, Math.min(1, ocr / maxTop));
    const dutyCycle = comBits === 3 ? 1 - rawRatio : rawRatio;
    return { active: true, dutyCycle, freqHz: 976 };
  }

  getSnapshot(): SimulationSnapshot {
    this.syncInputsToMcu();
    const pinMap = getPinMapForBoard(this.board);
    const pins: Record<string, PinElectricalTelemetry> = {};
    const pwmChannels: PeripheralInspectorState['pwmChannels'] = [];
    const adcChannels: PeripheralInspectorState['adcChannels'] = [];

    const elapsedWindowCycles = Math.max(1, this.cpu.cycles - this.windowStartCycle);

    for (const [pinId, loc] of Object.entries(pinMap)) {
      const port = this.ports[loc.port];
      if (!port) continue;
      const st = port.pinState(loc.bit);
      const isOutput = st === PinState.High || st === PinState.Low;
      const pwm = this.readPwmDuty(loc);
      const toggles = this.pinToggleCounts.get(pinId) ?? 0;
      const freqHz =
        pwm.active
          ? pwm.freqHz
          : toggles > 1
          ? Math.round((toggles / 2) * (this.cpuHz / elapsedWindowCycles))
          : undefined;

      let mode: PinElectricalTelemetry['mode'] = 'INPUT';
      if (pwm.active && isOutput) mode = 'PWM';
      else if (loc.adcChannel !== undefined && !isOutput) mode = 'ANALOG';
      else if (st === PinState.InputPullUp) mode = 'INPUT_PULLUP';
      else if (isOutput) mode = 'OUTPUT';

      const high = st === PinState.High || (pwm.active && pwm.dutyCycle > 0);
      const dutyCycle = pwm.active ? pwm.dutyCycle : st === PinState.High ? 1 : 0;
      const voltage =
        loc.adcChannel !== undefined && !isOutput
          ? this.adc.channelValues[loc.adcChannel] ?? 0
          : Number((dutyCycle * 5).toFixed(2));

      pins[pinId] = {
        pinId,
        label: pinId,
        mode,
        high,
        dutyCycle,
        voltage,
        toggleFrequencyHz: freqHz,
      };

      if (pwm.active) {
        pwmChannels.push({
          pinId,
          dutyCycle: Number(pwm.dutyCycle.toFixed(3)),
          frequencyHz: pwm.freqHz,
        });
      }

      if (loc.adcChannel !== undefined) {
        const v = this.adc.channelValues[loc.adcChannel] ?? 0;
        adcChannels.push({
          channel: loc.adcChannel,
          pinId,
          voltage: Number(v.toFixed(2)),
          raw10Bit: Math.round((v / 5) * 1023),
        });
      }
    }

    const { nodeVisuals, servoTargets, sonarTargets } = buildNodeVisualsFromTelemetry(
      this.topology,
      pins,
      this.i2cBus,
      this.overrides,
      {
        txRecent: this.cpu.cycles <= this.uartTxRecentUntilCycle,
        rxRecent: this.cpu.cycles <= this.uartRxRecentUntilCycle,
      }
    );

    const recentSerialChunks = this.serialChunks.splice(0, this.serialChunks.length);

    return {
      status: this.status,
      board: this.board,
      firmwareLabel: this.firmwareLabel,
      firmwareSource: this.firmwareSource,
      cycles: this.cpu.cycles,
      virtualTimeMs: Number(((this.cpu.cycles / this.cpuHz) * 1000).toFixed(2)),
      speedMultiplier: this.speedMultiplier,
      cpuHz: this.cpuHz,
      utilizationRatio: Math.min(1, this.speedMultiplier),
      pins,
      peripherals: {
        pwmChannels,
        adcChannels,
        i2cDevices: this.i2cBus.getInspectorDevices(),
        uartBaudEstimate: this.usart.baudRate || 115200,
        uartTxBytes: this.uartTxBytes,
        uartRxBytes: this.uartRxBytes,
        servoTargets,
        sonarTargets,
      },
      nodeVisuals,
      recentSerialChunks,
    };
  }
}
