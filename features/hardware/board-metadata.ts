import { HardwareCategory, TargetBoard, WireSignalType } from '@/types';

export type PinType =
  | 'digital'
  | 'analog'
  | 'power'
  | 'ground'
  | 'reset'
  | 'reference'
  | 'communication'
  | 'debug'
  | 'passive'
  | 'breadboard'
  | 'reserved';

export type PinCapability =
  | 'digital-input'
  | 'digital-output'
  | 'input-only'
  | 'analog-input'
  | 'dac-output'
  | 'pwm'
  | 'i2c-sda'
  | 'i2c-scl'
  | 'spi-mosi'
  | 'spi-miso'
  | 'spi-sck'
  | 'spi-ss'
  | 'uart-tx'
  | 'uart-rx'
  | 'interrupt'
  | 'touch'
  | 'power-out'
  | 'power-in'
  | 'ground'
  | 'reset'
  | 'aref'
  | 'icsp'
  | 'swd'
  | 'builtin-led'
  | 'boot-strapping'
  | 'passive-terminal'
  | 'breadboard-tie';

export type PinDirection =
  | 'bidirectional'
  | 'input'
  | 'output'
  | 'power-source'
  | 'power-sink'
  | 'ground'
  | 'passive';

export interface PhysicalPointMm {
  /** Millimeters from left edge of the component/PCB body */
  x: number;
  /** Millimeters from top edge of the component/PCB body */
  y: number;
}

export interface PinVoltageSpec {
  /** Nominal voltage in volts (e.g. 5, 3.3, 0 for GND) */
  nominal: number;
  /** Minimum safe voltage in volts */
  min: number;
  /** Maximum safe voltage in volts */
  max: number;
  /** Optional max source/sink current in mA when documented */
  maxCurrentMa?: number;
  /** Human-readable restriction note */
  note: string;
}

export interface PinDefinition {
  /** Unique stable electrical pin identity on this board/component */
  id: string;
  /** Silkscreen label printed on the PCB */
  label: string;
  /** Pin category */
  type: PinType;
  /** Electrical direction / role for deterministic validation */
  direction: PinDirection;
  /** MCU GPIO number when applicable */
  gpio?: number;
  /** Header group identifier (e.g. "digital-high", "analog", "left", "icsp") */
  headerGroup: string;
  /** Supported verified electrical capabilities */
  capabilities: PinCapability[];
  /** Verified voltage limits and restrictions */
  voltage: PinVoltageSpec;
  /** Physical pin center in millimeters relative to board/component top-left */
  physicalPosition: PhysicalPointMm;
  /** Whether pin is input-only (e.g. ESP32 GPIO34-39, Nano A6-A7) */
  inputOnly?: boolean;
  /** Whether pin affects MCU boot mode (e.g. ESP32 GPIO0, 2, 5, 12, 15) */
  bootStrapping?: boolean;
  /** Whether pin is reserved or has special caveat (e.g. ADC2 during Wi-Fi) */
  restrictions?: string[];
  /** Whether this pin is required for normal operation on peripheral modules */
  required?: boolean;
  /** Optional internal connectivity group ID (for breadboards / switches / tied pins) */
  internalGroup?: string;
}

export interface MountingHoleMm {
  x: number;
  y: number;
  diameterMm: number;
}

export interface HardwareBoardDefinition {
  /** Canonical hardware variant ID (e.g., "arduino-uno-r3") */
  id: string;
  /** Component catalog ID used in CircuitComponentNode.componentId */
  componentId: string;
  /** TargetBoard enum mapping */
  targetBoard?: TargetBoard;
  /** Kind of hardware element */
  kind: 'board' | 'breadboard' | 'component';
  /** Official hardware name and variant */
  name: string;
  shortName: string;
  variant: string;
  manufacturer: string;
  category: HardwareCategory;
  /** Verified physical dimensions in millimeters */
  dimensions: {
    width: number;
    height: number;
  };
  /** Logic voltage in volts (e.g., 5 for Uno/Nano, 3.3 for ESP32/Pico) */
  logicVoltage: number;
  /** Supply voltage description */
  supplyVoltage: string;
  /** PCB solder mask theme color token */
  pcbTheme: 'arduino-blue' | 'esp32-dark' | 'pico-green' | 'module-blue' | 'module-red' | 'module-purple' | 'breadboard' | 'passive';
  /** Physical mounting holes in mm */
  mountingHoles?: MountingHoleMm[];
  /** Verified physical pin definitions */
  pins: PinDefinition[];
  /** Legacy or alternate pin names mapped to canonical PinDefinition.id */
  pinAliases?: Record<string, string>;
  /** Reference documentation note */
  referenceNote: string;
}

export type ValidationSeverity = 'error' | 'warning' | 'info';

export interface CircuitValidationIssue {
  id: string;
  code:
    | 'POWER_GROUND_SHORT'
    | 'POWER_RAIL_CONFLICT'
    | 'VOLTAGE_MISMATCH'
    | 'OUTPUT_CONTENTION'
    | 'INVALID_PIN_REF'
    | 'UNSUPPORTED_PIN_FUNCTION'
    | 'BOOT_STRAPPING_PIN'
    | 'GPIO_CONFLICT'
    | 'LED_NO_RESISTOR'
    | 'UNCONNECTED_REQUIRED_PIN'
    | 'DISCONNECTED_SECTION'
    | 'CURRENT_LIMIT_UNKNOWN';
  severity: ValidationSeverity;
  title: string;
  message: string;
  affectedInstanceIds: string[];
  affectedPinRefs: Array<{ instanceId: string; pinId: string }>;
  wireIds?: string[];
}

export interface CircuitValidationReport {
  valid: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  issues: CircuitValidationIssue[];
  evaluatedAt: string;
}

export interface NetlistPinRef {
  componentId: string;
  instanceId: string;
  componentName: string;
  pinId: string;
  pinLabel: string;
}

export interface CircuitNet {
  id: string;
  name: string;
  signalHint: WireSignalType;
  connections: NetlistPinRef[];
}

export interface CircuitNetlist {
  schemaVersion: '2.0';
  board: string;
  generatedAt: string;
  components: Array<{
    instanceId: string;
    componentId: string;
    name: string;
    variant?: string;
    logicVoltage?: number;
  }>;
  nets: CircuitNet[];
}
