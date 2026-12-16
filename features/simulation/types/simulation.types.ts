import type { TargetBoard } from '@/types';

export type SimulationStatus =
  | 'idle'
  | 'loading'
  | 'running'
  | 'paused'
  | 'stopped'
  | 'error'
  | 'unsupported';

export type SimulationCapabilityMode =
  | 'REAL_INSTRUCTION_EMULATION'
  | 'COMPILE_AND_VALIDATE_ONLY';

export interface BoardSimulationCapability {
  board: TargetBoard;
  mode: SimulationCapabilityMode;
  engineName: string;
  mcu: string;
  clockHz: number;
  supportsHexSimulation: boolean;
  notice: string;
}

export type FirmwareHexSourceKind =
  | 'sample-hex'
  | 'compiled-artifact'
  | 'uploaded-hex';

export interface SerialLogEntry {
  id: string;
  timestampMs: number;
  direction: 'tx' | 'rx' | 'system';
  text: string;
}

export interface SimulationEventEntry {
  id: string;
  cycle: number;
  virtualTimeMs: number;
  level: 'info' | 'warning' | 'error';
  source: 'cpu' | 'gpio' | 'pwm' | 'adc' | 'uart' | 'i2c' | 'bridge' | 'worker';
  message: string;
}

export interface PinElectricalTelemetry {
  pinId: string;
  label: string;
  mode: 'INPUT' | 'INPUT_PULLUP' | 'OUTPUT' | 'ANALOG' | 'PWM';
  high: boolean;
  dutyCycle: number; // 0..1
  voltage: number; // 0..5
  toggleFrequencyHz?: number;
}

export interface PeripheralInspectorState {
  pwmChannels: Array<{ pinId: string; dutyCycle: number; frequencyHz: number }>;
  adcChannels: Array<{ channel: number; pinId: string; voltage: number; raw10Bit: number }>;
  i2cDevices: Array<{ addressHex: string; label: string; bytesWritten: number; active: boolean }>;
  uartBaudEstimate: number;
  uartTxBytes: number;
  uartRxBytes: number;
  servoTargets: Array<{ instanceId: string; label: string; angleDeg: number }>;
  sonarTargets: Array<{ instanceId: string; label: string; distanceCm: number }>;
}

export interface SimulationNodeVisual {
  instanceId: string;
  /** Onboard pin 13 LED brightness 0..1 */
  builtinLedBrightness?: number;
  /** UART TX/RX activity indicators */
  uartTxActive?: boolean;
  uartRxActive?: boolean;
  /** LED brightness 0..1 */
  ledBrightness?: number;
  /** RGB LED intensity 0..1 each */
  rgb?: { r: number; g: number; b: number };
  /** Servo angle in degrees (0..180) */
  servoAngleDeg?: number;
  /** L298N motor driver speed (-1..1) */
  motorASpeed?: number;
  motorBSpeed?: number;
  /** Buzzer active oscillating frequency in Hz */
  buzzerHz?: number;
  /** Pushbutton pressed visual */
  buttonPressed?: boolean;
  /** Potentiometer shaft ratio 0..1 */
  potentiometerRatio?: number;
  /** SSD1306 128x64 monochrome GDDRAM (1024 bytes) encoded or decoded rows */
  oledPages?: number[];
  oledActive?: boolean;
  /** LCD 1602 2 lines of 16 characters */
  lcdLines?: [string, string];
  lcdBacklight?: boolean;
}

export interface SimulationSnapshot {
  status: SimulationStatus;
  board: TargetBoard;
  firmwareLabel: string;
  firmwareSource: FirmwareHexSourceKind;
  cycles: number;
  virtualTimeMs: number;
  speedMultiplier: number;
  cpuHz: number;
  utilizationRatio: number;
  pins: Record<string, PinElectricalTelemetry>;
  peripherals: PeripheralInspectorState;
  nodeVisuals: Record<string, SimulationNodeVisual>;
  recentSerialChunks: string[];
  errorMessage?: string;
}

export interface SimulationInteractiveOverrides {
  /** instanceId -> pressed state */
  pressedButtons: Record<string, boolean>;
  /** instanceId -> 0..1 ratio */
  potentiometers: Record<string, number>;
  /** instanceId -> cm (2..400) */
  ultrasonicDistancesCm: Record<string, number>;
  /** instanceId -> Celsius (-20..85) */
  temperaturesC: Record<string, number>;
  /** pinId (e.g. D2) -> forced external pull low/high override for standalone pin tests */
  pinOverrides?: Record<string, boolean>;
}

export type WorkerInboundMessage =
  | {
      type: 'load-and-start';
      board: TargetBoard;
      hex: string;
      firmwareLabel: string;
      firmwareSource: FirmwareHexSourceKind;
      speedMultiplier: number;
      circuitNodesJson: string;
      circuitWiresJson: string;
      overrides: SimulationInteractiveOverrides;
    }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'stop' }
  | { type: 'reset' }
  | { type: 'set-speed'; speedMultiplier: number }
  | { type: 'update-overrides'; overrides: SimulationInteractiveOverrides }
  | {
      type: 'update-circuit';
      circuitNodesJson: string;
      circuitWiresJson: string;
    }
  | { type: 'serial-tx'; text: string };

export type WorkerOutboundMessage =
  | { type: 'snapshot'; snapshot: SimulationSnapshot }
  | { type: 'serial-rx'; text: string; virtualTimeMs: number }
  | { type: 'event'; event: SimulationEventEntry }
  | { type: 'error'; message: string };
