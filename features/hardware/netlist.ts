import { z } from 'zod';
import type { CircuitComponentNode, CircuitWire, WireSignalType } from '@/types';
import type { CircuitNet, CircuitNetlist, NetlistPinRef, PinDefinition } from './board-metadata';
import {
  getHardwareDefinitionByComponentId,
  resolvePinDefinition,
} from './board-registry';
import { getBreadboardInternalGroup } from './breadboard';
import { inferWireSignalType } from './board-interactions';

export const netlistPinRefSchema = z.object({
  componentId: z.string().min(1),
  instanceId: z.string().min(1),
  componentName: z.string().min(1),
  pinId: z.string().min(1),
  pinLabel: z.string().min(1),
});

export const circuitNetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  signalHint: z.enum(['power', 'ground', 'signal', 'communication', 'digital']),
  connections: z.array(netlistPinRefSchema).min(2),
});

export const circuitNetlistSchema = z.object({
  schemaVersion: z.literal('2.0'),
  board: z.string().min(1),
  generatedAt: z.string().min(1),
  components: z.array(
    z.object({
      instanceId: z.string().min(1),
      componentId: z.string().min(1),
      name: z.string().min(1),
      variant: z.string().optional(),
      logicVoltage: z.number().optional(),
    })
  ),
  nets: z.array(circuitNetSchema),
});

class UnionFind {
  private parent = new Map<string, string>();

  add(x: string) {
    if (!this.parent.has(x)) this.parent.set(x, x);
  }

  find(x: string): string {
    this.add(x);
    let root = x;
    while (this.parent.get(root) !== root) {
      root = this.parent.get(root)!;
    }
    let curr = x;
    while (curr !== root) {
      const next = this.parent.get(curr)!;
      this.parent.set(curr, root);
      curr = next;
    }
    return root;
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

export interface InternalPinNode {
  key: string;
  instanceId: string;
  componentId: string;
  componentName: string;
  pinId: string;
  pinLabel: string;
  pinDef: PinDefinition;
}

/**
 * Generates a deterministic, Zod-validated electrical netlist from placed hardware nodes and wires.
 * Electrical connectivity is computed strictly from pin identities, wire endpoints, and real internal
 * conductive paths (breadboard rails/terminal strips, pushbutton internal pairs, board shared GND/I2C ties)
 * — completely independent of visual wire paths or viewport zoom.
 */
export function generateCircuitNetlist(
  nodes: CircuitComponentNode[],
  wires: CircuitWire[],
  fallbackBoard = 'custom-generic'
): CircuitNetlist {
  const uf = new UnionFind();
  const activePins = new Map<string, InternalPinNode>();
  const nodeMap = new Map<string, CircuitComponentNode>();

  for (const node of nodes) {
    nodeMap.set(node.instanceId, node);
  }

  const registerPin = (instanceId: string, rawPinId: string): InternalPinNode | null => {
    const node = nodeMap.get(instanceId);
    if (!node) return null;
    const def = getHardwareDefinitionByComponentId(node.componentId);
    const pinDef = resolvePinDefinition(node.componentId, rawPinId);
    if (!def || !pinDef) return null;

    const key = `${instanceId}::${pinDef.id}`;
    if (!activePins.has(key)) {
      activePins.set(key, {
        key,
        instanceId,
        componentId: def.id,
        componentName: node.label || def.name,
        pinId: pinDef.id,
        pinLabel: pinDef.label,
        pinDef,
      });
      uf.add(key);
    }
    return activePins.get(key)!;
  };

  // 1. Register and union all valid wire endpoints
  for (const wire of wires) {
    const fromPin = registerPin(wire.fromInstanceId, wire.fromPin);
    const toPin = registerPin(wire.toInstanceId, wire.toPin);
    if (fromPin && toPin) {
      uf.union(fromPin.key, toPin.key);
    }
  }

  // 2. Union internally connected pins on the same component instance:
  //    - Breadboard rails (TOP_POS, TOP_NEG, BOT_POS, BOT_NEG) & terminal strips (STRIP_T_col / STRIP_B_col)
  //    - Pushbutton internal pairs (1A-1B, 2A-2B)
  //    - Board internal shared ties (e.g. Uno GND_1/GND_2/GND_TOP, Uno A4/SDA, A5/SCL)
  const internalGroups = new Map<string, string[]>();
  for (const pinNode of activePins.values()) {
    const node = nodeMap.get(pinNode.instanceId);
    if (!node) continue;
    const def = getHardwareDefinitionByComponentId(node.componentId);
    if (!def) continue;

    let groupId: string | null = pinNode.pinDef.internalGroup ?? null;
    if (!groupId && def.kind === 'breadboard') {
      groupId = getBreadboardInternalGroup(pinNode.pinId);
    }

    if (groupId) {
      const scopedGroup = `${pinNode.instanceId}::INTERNAL::${groupId}`;
      const list = internalGroups.get(scopedGroup) ?? [];
      list.push(pinNode.key);
      internalGroups.set(scopedGroup, list);
    }
  }

  for (const keys of internalGroups.values()) {
    for (let i = 1; i < keys.length; i++) {
      uf.union(keys[0], keys[i]);
    }
  }

  // 3. Collect connected components into sorted deterministic nets
  const netBuckets = new Map<string, InternalPinNode[]>();
  for (const pinNode of activePins.values()) {
    const root = uf.find(pinNode.key);
    const bucket = netBuckets.get(root) ?? [];
    bucket.push(pinNode);
    netBuckets.set(root, bucket);
  }

  const sortedBuckets = Array.from(netBuckets.values())
    .filter((bucket) => bucket.length >= 2)
    .map((bucket) =>
      bucket.sort((a, b) =>
        `${a.instanceId}:${a.pinId}`.localeCompare(`${b.instanceId}:${b.pinId}`)
      )
    )
    .sort((a, b) =>
      `${a[0].instanceId}:${a[0].pinId}`.localeCompare(`${b[0].instanceId}:${b[0].pinId}`)
    );

  const nets: CircuitNet[] = sortedBuckets.map((bucket, idx) => {
    const connections: NetlistPinRef[] = bucket.map((item) => ({
      componentId: item.componentId,
      instanceId: item.instanceId,
      componentName: item.componentName,
      pinId: item.pinId,
      pinLabel: item.pinLabel,
    }));

    const signalHint = deriveNetSignalHint(bucket.map((b) => b.pinDef));
    const netName = deriveCanonicalNetName(bucket, idx + 1);

    return {
      id: `net-${idx + 1}`,
      name: netName,
      signalHint,
      connections,
    };
  });

  // Determine primary microcontroller board ID for netlist header
  const primaryBoardNode = nodes.find((n) => {
    const d = getHardwareDefinitionByComponentId(n.componentId);
    return d?.kind === 'board';
  });
  const primaryBoardDef = primaryBoardNode
    ? getHardwareDefinitionByComponentId(primaryBoardNode.componentId)
    : undefined;

  const netlist: CircuitNetlist = {
    schemaVersion: '2.0',
    board: primaryBoardDef?.id ?? fallbackBoard,
    generatedAt: new Date().toISOString(),
    components: nodes.map((n) => {
      const def = getHardwareDefinitionByComponentId(n.componentId);
      return {
        instanceId: n.instanceId,
        componentId: def?.id ?? n.componentId,
        name: n.label || def?.name || n.componentId,
        ...(def?.variant ? { variant: def.variant } : {}),
        ...(def ? { logicVoltage: def.logicVoltage } : {}),
      };
    }),
    nets,
  };

  return circuitNetlistSchema.parse(netlist);
}

function deriveNetSignalHint(pins: PinDefinition[]): WireSignalType {
  if (pins.some((p) => p.type === 'ground')) return 'ground';
  if (pins.some((p) => p.type === 'power')) return 'power';
  for (let i = 0; i < pins.length; i++) {
    const inferred = inferWireSignalType(pins[i]);
    if (inferred === 'communication') return 'communication';
  }
  if (pins.some((p) => p.type === 'analog' || p.capabilities.includes('pwm'))) return 'signal';
  return 'digital';
}

function deriveCanonicalNetName(bucket: InternalPinNode[], index: number): string {
  const gndPin = bucket.find((b) => b.pinDef.type === 'ground');
  if (gndPin) return 'GND';

  const powerPin = bucket.find((b) => b.pinDef.direction === 'power-source');
  if (powerPin) return `PWR_${powerPin.pinId}`;

  const busPin = bucket.find((b) =>
    b.pinDef.capabilities.some((c) =>
      ['i2c-sda', 'i2c-scl', 'spi-mosi', 'spi-miso', 'spi-sck', 'uart-tx', 'uart-rx'].includes(c)
    )
  );
  if (busPin) return `BUS_${busPin.pinId}`;

  const mcuPin = bucket.find((b) => {
    const def = getHardwareDefinitionByComponentId(b.componentId);
    return def?.kind === 'board' && b.pinDef.type !== 'breadboard';
  });
  if (mcuPin) return `SIG_${mcuPin.pinId}`;

  return `NET_${index}`;
}
