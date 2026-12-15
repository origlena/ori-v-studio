import type { CircuitComponentNode, CircuitWire, WireSignalType } from '@/types';
import type { PinDefinition } from './board-metadata';
import { resolveCanonicalPinId, resolvePinDefinition } from './board-registry';

export interface WireColorPreset {
  id: WireSignalType;
  label: string;
  color: string;
  description: string;
}

export const WIRE_COLOR_PRESETS: WireColorPreset[] = [
  { id: 'power', label: 'Power (Red)', color: '#EF4444', description: '5V / 3.3V / VIN supply rails' },
  { id: 'ground', label: 'Ground (Black)', color: '#1E293B', description: '0V GND return paths' },
  { id: 'signal', label: 'Signal (Yellow)', color: '#EAB308', description: 'Analog, PWM & general signals' },
  { id: 'communication', label: 'Comm (Blue)', color: '#3B82F6', description: 'I2C, SPI & UART data buses' },
  { id: 'digital', label: 'Digital (Green)', color: '#22C55E', description: 'Digital GPIO control lines' },
];

export const WIRE_COLOR_BY_SIGNAL: Record<WireSignalType, string> = {
  power: '#EF4444',
  ground: '#1E293B',
  signal: '#EAB308',
  communication: '#3B82F6',
  digital: '#22C55E',
};

/**
 * Infers an appropriate default wire signal type & color from the endpoints.
 * Note: Wire color is strictly visual assistance and NEVER determines electrical validity.
 */
export function inferWireSignalType(
  pinA?: PinDefinition,
  pinB?: PinDefinition
): WireSignalType {
  const pins = [pinA, pinB].filter((p): p is PinDefinition => Boolean(p));
  if (pins.some((p) => p.type === 'ground' || p.direction === 'ground')) return 'ground';
  if (pins.some((p) => p.type === 'power' || p.direction === 'power-source' || p.direction === 'power-sink')) {
    return 'power';
  }
  if (
    pins.some(
      (p) =>
        p.type === 'communication' ||
        p.capabilities.some((c) =>
          ['i2c-sda', 'i2c-scl', 'spi-mosi', 'spi-miso', 'spi-sck', 'uart-tx', 'uart-rx'].includes(c)
        )
    )
  ) {
    return 'communication';
  }
  if (pins.some((p) => p.type === 'analog' || p.capabilities.includes('pwm'))) return 'signal';
  return 'digital';
}

export function getWiresForPin(
  wires: CircuitWire[],
  nodes: CircuitComponentNode[],
  instanceId: string,
  pinId: string
): CircuitWire[] {
  const node = nodes.find((n) => n.instanceId === instanceId);
  const canonical = node ? resolveCanonicalPinId(node.componentId, pinId) : pinId;

  return wires.filter((wire) => {
    if (wire.fromInstanceId === instanceId) {
      const fromCanon = node ? resolveCanonicalPinId(node.componentId, wire.fromPin) : wire.fromPin;
      if (fromCanon === canonical) return true;
    }
    if (wire.toInstanceId === instanceId) {
      const toCanon = node ? resolveCanonicalPinId(node.componentId, wire.toPin) : wire.toPin;
      if (toCanon === canonical) return true;
    }
    return false;
  });
}

export function isDuplicateWire(
  wires: CircuitWire[],
  nodes: CircuitComponentNode[],
  fromInstanceId: string,
  fromPin: string,
  toInstanceId: string,
  toPin: string
): boolean {
  const fromNode = nodes.find((n) => n.instanceId === fromInstanceId);
  const toNode = nodes.find((n) => n.instanceId === toInstanceId);
  const aPin = fromNode ? resolveCanonicalPinId(fromNode.componentId, fromPin) : fromPin;
  const bPin = toNode ? resolveCanonicalPinId(toNode.componentId, toPin) : toPin;

  return wires.some((w) => {
    const wFromNode = nodes.find((n) => n.instanceId === w.fromInstanceId);
    const wToNode = nodes.find((n) => n.instanceId === w.toInstanceId);
    const wFrom = wFromNode ? resolveCanonicalPinId(wFromNode.componentId, w.fromPin) : w.fromPin;
    const wTo = wToNode ? resolveCanonicalPinId(wToNode.componentId, w.toPin) : w.toPin;

    const sameDir =
      w.fromInstanceId === fromInstanceId &&
      wFrom === aPin &&
      w.toInstanceId === toInstanceId &&
      wTo === bPin;
    const revDir =
      w.fromInstanceId === toInstanceId &&
      wFrom === bPin &&
      w.toInstanceId === fromInstanceId &&
      wTo === aPin;
    return sameDir || revDir;
  });
}

export interface CircuitSnapshot {
  circuitNodes: CircuitComponentNode[];
  wires: CircuitWire[];
}

export function cloneCircuitSnapshot(
  circuitNodes: CircuitComponentNode[],
  wires: CircuitWire[]
): CircuitSnapshot {
  return {
    circuitNodes: circuitNodes.map((n) => ({
      ...n,
      pins: [...n.pins],
      ...(n.properties ? { properties: { ...n.properties } } : {}),
    })),
    wires: wires.map((w) => ({
      ...w,
      ...(w.waypoints ? { waypoints: w.waypoints.map((p) => ({ ...p })) } : {}),
    })),
  };
}

export function formatPinCapabilitiesSummary(pin: PinDefinition): string[] {
  const labelMap: Record<string, string> = {
    'digital-input': 'Digital IN',
    'digital-output': 'Digital OUT',
    'input-only': 'Input Only',
    'analog-input': 'ADC',
    'dac-output': 'DAC',
    pwm: 'PWM',
    'i2c-sda': 'I2C SDA',
    'i2c-scl': 'I2C SCL',
    'spi-mosi': 'SPI MOSI',
    'spi-miso': 'SPI MISO',
    'spi-sck': 'SPI SCK',
    'spi-ss': 'SPI CS/SS',
    'uart-tx': 'UART TX',
    'uart-rx': 'UART RX',
    interrupt: 'External INT',
    touch: 'Capacitive Touch',
    'power-out': 'Power Output',
    'power-in': 'Power Input',
    ground: 'Ground (0V)',
    reset: 'Reset / Enable',
    aref: 'Analog Reference',
    icsp: 'ICSP',
    swd: 'SWD Debug',
    'builtin-led': 'Onboard LED',
    'boot-strapping': 'Boot Strapping',
    'passive-terminal': 'Passive Lead',
    'breadboard-tie': 'Tie-Point',
  };
  return pin.capabilities.map((c) => labelMap[c] ?? c);
}

export function buildPinLookupKey(instanceId: string, pinId: string): string {
  return `${instanceId}::${pinId}`;
}

export function getPinDefForInstance(
  nodes: CircuitComponentNode[],
  instanceId: string,
  rawPinId: string
): PinDefinition | undefined {
  const node = nodes.find((n) => n.instanceId === instanceId);
  if (!node) return undefined;
  return resolvePinDefinition(node.componentId, rawPinId);
}
