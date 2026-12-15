import type { CircuitComponentNode, CircuitWire } from '@/types';
import type {
  CircuitValidationIssue,
  CircuitValidationReport,
  PinDefinition,
} from './board-metadata';
import {
  getHardwareDefinitionByComponentId,
  resolvePinDefinition,
} from './board-registry';
import { generateCircuitNetlist } from './netlist';

interface NetMember {
  instanceId: string;
  node: CircuitComponentNode;
  componentKind: 'board' | 'breadboard' | 'component';
  pinDef: PinDefinition;
}

/**
 * Deterministic, rules-based electrical validation engine.
 * Strictly uses verified board metadata & component electrical specifications (never an LLM).
 */
export function validateCircuit(
  nodes: CircuitComponentNode[],
  wires: CircuitWire[],
  fallbackBoard = 'custom-generic'
): CircuitValidationReport {
  const issues: CircuitValidationIssue[] = [];
  const seenKeys = new Set<string>();

  const pushIssue = (issue: Omit<CircuitValidationIssue, 'id'>) => {
    const dedupeKey = `${issue.code}:${issue.affectedPinRefs
      .map((r) => `${r.instanceId}:${r.pinId}`)
      .sort()
      .join('|')}:${issue.title}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    issues.push({
      ...issue,
      id: `val-${issues.length + 1}-${issue.code.toLowerCase()}`,
    });
  };

  const nodeMap = new Map<string, CircuitComponentNode>();
  for (const node of nodes) {
    nodeMap.set(node.instanceId, node);
  }

  // ---------------------------------------------------------------------------
  // 1. Invalid pin or component references in wires
  // ---------------------------------------------------------------------------
  const validWires: CircuitWire[] = [];
  for (const wire of wires) {
    const fromNode = nodeMap.get(wire.fromInstanceId);
    const toNode = nodeMap.get(wire.toInstanceId);

    if (!fromNode || !toNode) {
      pushIssue({
        code: 'INVALID_PIN_REF',
        severity: 'error',
        title: 'Wire references missing component',
        message: `Wire "${wire.id}" references a component instance that is no longer present on the canvas.`,
        affectedInstanceIds: [wire.fromInstanceId, wire.toInstanceId].filter((id) => nodeMap.has(id)),
        affectedPinRefs: [],
        wireIds: [wire.id],
      });
      continue;
    }

    const fromPin = resolvePinDefinition(fromNode.componentId, wire.fromPin);
    const toPin = resolvePinDefinition(toNode.componentId, wire.toPin);

    if (!fromPin || !toPin) {
      pushIssue({
        code: 'INVALID_PIN_REF',
        severity: 'error',
        title: 'Invalid pin reference detected',
        message: `Wire "${wire.id}" connects an unrecognized pin (${
          !fromPin ? `${fromNode.label}.${wire.fromPin}` : ''
        }${!fromPin && !toPin ? ' & ' : ''}${
          !toPin ? `${toNode.label}.${wire.toPin}` : ''
        }).`,
        affectedInstanceIds: [fromNode.instanceId, toNode.instanceId],
        affectedPinRefs: [
          { instanceId: fromNode.instanceId, pinId: wire.fromPin },
          { instanceId: toNode.instanceId, pinId: wire.toPin },
        ],
        wireIds: [wire.id],
      });
      continue;
    }

    if (fromNode.instanceId === toNode.instanceId && fromPin.id === toPin.id) {
      pushIssue({
        code: 'INVALID_PIN_REF',
        severity: 'warning',
        title: 'Self-loop wire on identical pin',
        message: `Wire "${wire.id}" starts and ends on ${fromNode.label}.${fromPin.label}.`,
        affectedInstanceIds: [fromNode.instanceId],
        affectedPinRefs: [{ instanceId: fromNode.instanceId, pinId: fromPin.id }],
        wireIds: [wire.id],
      });
      continue;
    }

    validWires.push(wire);
  }

  // Generate canonical nets (includes breadboard internal conductive rails & terminal strips)
  const netlist = generateCircuitNetlist(nodes, validWires, fallbackBoard);

  // Track which pins on each instance have at least one connection
  const connectedPinsByInstance = new Map<string, Set<string>>();
  for (const wire of validWires) {
    const fNode = nodeMap.get(wire.fromInstanceId);
    const tNode = nodeMap.get(wire.toInstanceId);
    if (fNode) {
      const fPin = resolvePinDefinition(fNode.componentId, wire.fromPin);
      if (fPin) {
        const set = connectedPinsByInstance.get(fNode.instanceId) ?? new Set<string>();
        set.add(fPin.id);
        connectedPinsByInstance.set(fNode.instanceId, set);
      }
    }
    if (tNode) {
      const tPin = resolvePinDefinition(tNode.componentId, wire.toPin);
      if (tPin) {
        const set = connectedPinsByInstance.get(tNode.instanceId) ?? new Set<string>();
        set.add(tPin.id);
        connectedPinsByInstance.set(tNode.instanceId, set);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Net-level electrical analysis (Shorts, Rail Conflicts, Voltage, Contention, Pin Misuse)
  // ---------------------------------------------------------------------------
  const boardInstancesOnAnyNet = new Set<string>();

  for (const net of netlist.nets) {
    const members: NetMember[] = [];
    for (const ref of net.connections) {
      const node = nodeMap.get(ref.instanceId);
      if (!node) continue;
      const def = getHardwareDefinitionByComponentId(node.componentId);
      const pinDef = resolvePinDefinition(node.componentId, ref.pinId);
      if (!def || !pinDef) continue;
      members.push({
        instanceId: node.instanceId,
        node,
        componentKind: def.kind,
        pinDef,
      });
      if (def.kind === 'board') {
        boardInstancesOnAnyNet.add(node.instanceId);
      }
    }

    const nonBreadboard = members.filter((m) => m.componentKind !== 'breadboard');
    const pinRefs = nonBreadboard.map((m) => ({
      instanceId: m.instanceId,
      pinId: m.pinDef.id,
    }));
    const instanceIds = Array.from(new Set(nonBreadboard.map((m) => m.instanceId)));

    // 2A. Power-to-Ground Short
    const powerSources = nonBreadboard.filter(
      (m) => m.pinDef.direction === 'power-source' || m.pinDef.type === 'power'
    );
    const groundPins = nonBreadboard.filter(
      (m) => m.pinDef.type === 'ground' || m.pinDef.capabilities.includes('ground')
    );

    if (powerSources.length > 0 && groundPins.length > 0) {
      const pwrLabels = powerSources.map((p) => `${p.node.label}.${p.pinDef.label}`).join(', ');
      const gndLabels = groundPins.map((g) => `${g.node.label}.${g.pinDef.label}`).join(', ');
      pushIssue({
        code: 'POWER_GROUND_SHORT',
        severity: 'error',
        title: `Power-to-Ground short circuit on ${net.name}`,
        message: `Direct conductive path between power (${pwrLabels}) and ground (${gndLabels}). Disconnect immediately to prevent hardware damage.`,
        affectedInstanceIds: instanceIds,
        affectedPinRefs: pinRefs,
      });
    }

    // 2B. Power Rail Voltage Conflict (e.g., 5V tied directly to 3.3V)
    const activeSupplies = nonBreadboard.filter((m) => m.pinDef.direction === 'power-source');
    const distinctSupplyVoltages = Array.from(
      new Set(activeSupplies.map((s) => s.pinDef.voltage.nominal))
    );
    if (distinctSupplyVoltages.length > 1) {
      pushIssue({
        code: 'POWER_RAIL_CONFLICT',
        severity: 'error',
        title: `Conflicting power rails shorted on ${net.name}`,
        message: `Supply rails at different voltages (${distinctSupplyVoltages
          .map((v) => `${v}V`)
          .join(' and ')}) are tied together on the same electrical net.`,
        affectedInstanceIds: instanceIds,
        affectedPinRefs: activeSupplies.map((s) => ({
          instanceId: s.instanceId,
          pinId: s.pinDef.id,
        })),
      });
    }

    // 2C. Voltage Compatibility Check (e.g., 5V source or 5V MCU driving 3.3V-max pin)
    const drivingVoltages = nonBreadboard
      .filter(
        (m) =>
          m.pinDef.direction === 'power-source' ||
          m.pinDef.direction === 'output' ||
          (m.componentKind === 'board' &&
            m.pinDef.direction === 'bidirectional' &&
            m.pinDef.voltage.nominal > 0)
      )
      .map((m) => ({
        member: m,
        nominal: m.pinDef.voltage.nominal,
      }));

    if (drivingVoltages.length > 0) {
      const highestDriver = drivingVoltages.reduce((a, b) =>
        b.nominal > a.nominal ? b : a
      );

      for (const target of nonBreadboard) {
        if (target.instanceId === highestDriver.member.instanceId) continue;
        if (target.pinDef.type === 'ground' || target.pinDef.type === 'passive') continue;
        // Skip passive resistor/breadboard, check real voltage max limits
        if (highestDriver.nominal > target.pinDef.voltage.max + 0.05) {
          pushIssue({
            code: 'VOLTAGE_MISMATCH',
            severity: 'error',
            title: `Voltage incompatibility (${highestDriver.nominal}V → ${target.pinDef.voltage.max}V max)`,
            message: `${highestDriver.member.node.label}.${highestDriver.member.pinDef.label} (${highestDriver.nominal}V) exceeds the safe maximum (${target.pinDef.voltage.max}V) of ${target.node.label}.${target.pinDef.label}. Use a level shifter or 3.3V supply.`,
            affectedInstanceIds: [highestDriver.member.instanceId, target.instanceId],
            affectedPinRefs: [
              { instanceId: highestDriver.member.instanceId, pinId: highestDriver.member.pinDef.id },
              { instanceId: target.instanceId, pinId: target.pinDef.id },
            ],
          });
        }
      }
    }

    // 2D. Output-to-Output Contention (e.g., two dedicated digital outputs or two UART TX pins on same net)
    const dedicatedOutputs = nonBreadboard.filter(
      (m) =>
        m.pinDef.direction === 'output' ||
        (m.pinDef.capabilities.includes('uart-tx') &&
          !m.pinDef.capabilities.includes('i2c-sda') &&
          !m.pinDef.capabilities.includes('i2c-scl'))
    );
    const uniqueOutputInstances = new Set(dedicatedOutputs.map((o) => `${o.instanceId}:${o.pinDef.id}`));
    if (uniqueOutputInstances.size > 1) {
      // Only flag TX-to-TX or dedicated output-to-output
      const allUartTx = dedicatedOutputs.every((o) => o.pinDef.capabilities.includes('uart-tx'));
      const nonUartOutputs = dedicatedOutputs.filter((o) => o.pinDef.direction === 'output');
      if (allUartTx || nonUartOutputs.length > 1) {
        pushIssue({
          code: 'OUTPUT_CONTENTION',
          severity: 'error',
          title: `Output-to-output contention on ${net.name}`,
          message: `Multiple output drivers (${dedicatedOutputs
            .map((o) => `${o.node.label}.${o.pinDef.label}`)
            .join(', ')}) are tied together, risking bus contention or excess sink current.`,
          affectedInstanceIds: Array.from(new Set(dedicatedOutputs.map((o) => o.instanceId))),
          affectedPinRefs: dedicatedOutputs.map((o) => ({
            instanceId: o.instanceId,
            pinId: o.pinDef.id,
          })),
        });
      }
    }

    // 2E. Unsupported Pin Function: Input-only pins (ESP32 GPIO34/35/36/39 or Nano A6/A7) connected to an output load / actuator / LED
    const inputOnlyPins = nonBreadboard.filter((m) => m.pinDef.inputOnly);
    if (inputOnlyPins.length > 0) {
      const outputConsumers = nonBreadboard.filter(
        (m) =>
          m.node.componentId === 'passive-led-5mm' ||
          m.node.category === 'Actuators' ||
          (m.componentKind === 'component' && m.pinDef.direction === 'input')
      );
      if (outputConsumers.length > 0) {
        for (const ioPin of inputOnlyPins) {
          pushIssue({
            code: 'UNSUPPORTED_PIN_FUNCTION',
            severity: 'error',
            title: `Input-only pin ${ioPin.node.label}.${ioPin.pinDef.label} cannot drive loads`,
            message: `${ioPin.pinDef.id} (${ioPin.pinDef.label}) is strictly input-only on ${ioPin.node.label} and cannot output signals to ${outputConsumers
              .map((c) => c.node.label)
              .join(', ')}. Choose a bidirectional GPIO instead.`,
            affectedInstanceIds: [ioPin.instanceId, ...outputConsumers.map((c) => c.instanceId)],
            affectedPinRefs: [
              { instanceId: ioPin.instanceId, pinId: ioPin.pinDef.id },
              ...outputConsumers.map((c) => ({ instanceId: c.instanceId, pinId: c.pinDef.id })),
            ],
          });
        }
      }
    }

    // 2F. Unsupported Bus Mismatch (I2C SDA tied to SCL)
    const hasSda = nonBreadboard.some((m) => m.pinDef.capabilities.includes('i2c-sda') && m.pinDef.type === 'communication');
    const hasScl = nonBreadboard.some((m) => m.pinDef.capabilities.includes('i2c-scl') && m.pinDef.type === 'communication');
    if (hasSda && hasScl) {
      pushIssue({
        code: 'GPIO_CONFLICT',
        severity: 'error',
        title: `I2C SDA and SCL lines crossed on ${net.name}`,
        message: `An I2C data line (SDA) is connected directly to an I2C clock line (SCL). Wire SDA-to-SDA and SCL-to-SCL.`,
        affectedInstanceIds: instanceIds,
        affectedPinRefs: pinRefs,
      });
    }

    // 2G. Boot-strapping pin warnings (e.g., ESP32 GPIO2, GPIO5, GPIO12, GPIO15)
    for (const member of nonBreadboard) {
      if (member.pinDef.bootStrapping) {
        pushIssue({
          code: 'BOOT_STRAPPING_PIN',
          severity: 'warning',
          title: `Boot-strapping pin in use: ${member.node.label}.${member.pinDef.id}`,
          message:
            member.pinDef.restrictions?.[0] ??
            `${member.pinDef.id} influences MCU boot behavior. Verify external pull-ups/loads do not prevent flashing or startup.`,
          affectedInstanceIds: [member.instanceId],
          affectedPinRefs: [{ instanceId: member.instanceId, pinId: member.pinDef.id }],
        });
      }
    }

    // 2H. Duplicate / Conflicting GPIO usage: multiple non-I2C peripherals sharing one MCU GPIO
    const mcuDigitalPins = nonBreadboard.filter(
      (m) =>
        m.componentKind === 'board' &&
        (m.pinDef.type === 'digital' || m.pinDef.type === 'analog' || m.pinDef.type === 'communication')
    );
    const peripheralSignalPins = nonBreadboard.filter(
      (m) =>
        m.componentKind === 'component' &&
        m.pinDef.type !== 'power' &&
        m.pinDef.type !== 'ground' &&
        m.pinDef.type !== 'passive'
    );
    const isSharedBusNet =
      peripheralSignalPins.every(
        (p) =>
          p.pinDef.capabilities.includes('i2c-sda') ||
          p.pinDef.capabilities.includes('i2c-scl') ||
          p.pinDef.capabilities.includes('spi-mosi') ||
          p.pinDef.capabilities.includes('spi-miso') ||
          p.pinDef.capabilities.includes('spi-sck')
      ) && peripheralSignalPins.length > 0;

    if (mcuDigitalPins.length > 0 && peripheralSignalPins.length > 1 && !isSharedBusNet) {
      pushIssue({
        code: 'GPIO_CONFLICT',
        severity: 'warning',
        title: `Multiple peripherals sharing ${mcuDigitalPins[0].node.label}.${mcuDigitalPins[0].pinDef.label}`,
        message: `${peripheralSignalPins
          .map((p) => `${p.node.label}.${p.pinDef.label}`)
          .join(', ')} share a single GPIO pin without a multi-drop bus protocol (I2C/SPI).`,
        affectedInstanceIds: instanceIds,
        affectedPinRefs: pinRefs,
      });
    }

    // 2I. Direct LED Anode to Power/MCU GPIO without a Series Current-Limiting Resistor
    const ledAnodes = nonBreadboard.filter(
      (m) => m.node.componentId === 'passive-led-5mm' && m.pinDef.id === 'ANODE'
    );
    if (ledAnodes.length > 0) {
      const hasDirectDriver = nonBreadboard.some(
        (m) =>
          m.componentKind === 'board' &&
          (m.pinDef.direction === 'power-source' ||
            m.pinDef.capabilities.includes('digital-output'))
      );
      const hasSeriesResistorOnNet = nonBreadboard.some(
        (m) => m.node.componentId === 'passive-resistor-220'
      );

      // Check whether the LED cathode has a resistor in series instead (either side protects the LED)
      for (const led of ledAnodes) {
        const cathodeNet = netlist.nets.find((n) =>
          n.connections.some((c) => c.instanceId === led.instanceId && c.pinId === 'CATHODE')
        );
        const cathodeHasResistor = Boolean(
          cathodeNet?.connections.some((c) => c.componentId === 'passive-resistor-220')
        );

        if (hasDirectDriver && !hasSeriesResistorOnNet && !cathodeHasResistor) {
          pushIssue({
            code: 'LED_NO_RESISTOR',
            severity: 'warning',
            title: `Missing current-limiting resistor for ${led.node.label}`,
            message: `${led.node.label} is wired directly to a voltage source/GPIO without a series resistor. Insert a 220Ω–330Ω resistor in series to keep current within the 20mA LED and GPIO limit.`,
            affectedInstanceIds: [led.instanceId, ...instanceIds],
            affectedPinRefs: [
              { instanceId: led.instanceId, pinId: 'ANODE' },
              ...pinRefs.filter((r) => r.instanceId !== led.instanceId),
            ],
          });
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Unconnected required pins on placed peripheral modules & LEDs
  // ---------------------------------------------------------------------------
  for (const node of nodes) {
    const def = getHardwareDefinitionByComponentId(node.componentId);
    if (!def || def.kind === 'breadboard' || def.kind === 'board') continue;

    const connectedSet = connectedPinsByInstance.get(node.instanceId) ?? new Set<string>();
    const requiredPins = def.pins.filter((p) => p.required);
    const missingRequired = requiredPins.filter((p) => !connectedSet.has(p.id));

    if (missingRequired.length > 0) {
      pushIssue({
        code: 'UNCONNECTED_REQUIRED_PIN',
        severity: connectedSet.size > 0 ? 'warning' : 'info',
        title: `Unconnected required pin${missingRequired.length > 1 ? 's' : ''} on ${node.label}`,
        message: `${node.label} requires connections on: ${missingRequired
          .map((p) => p.label)
          .join(', ')}.`,
        affectedInstanceIds: [node.instanceId],
        affectedPinRefs: missingRequired.map((p) => ({
          instanceId: node.instanceId,
          pinId: p.id,
        })),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Disconnected circuit sections (isolated islands not linked to a controller)
  // ---------------------------------------------------------------------------
  const boards = nodes.filter((n) => getHardwareDefinitionByComponentId(n.componentId)?.kind === 'board');
  if (boards.length > 0 && validWires.length > 0) {
    // Build component-level adjacency graph across nets + passive two-terminal components
    const adj = new Map<string, Set<string>>();
    const connectInst = (a: string, b: string) => {
      if (!adj.has(a)) adj.set(a, new Set());
      if (!adj.has(b)) adj.set(b, new Set());
      adj.get(a)!.add(b);
      adj.get(b)!.add(a);
    };
    for (const net of netlist.nets) {
      const insts = Array.from(new Set(net.connections.map((c) => c.instanceId)));
      for (let i = 0; i < insts.length; i++) {
        for (let j = i + 1; j < insts.length; j++) {
          connectInst(insts[i], insts[j]);
        }
      }
    }

    const visited = new Set<string>();
    const queue = boards.map((b) => b.instanceId);
    for (const q of queue) visited.add(q);

    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const next of adj.get(curr) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }

    for (const node of nodes) {
      if (!visited.has(node.instanceId)) {
        const def = getHardwareDefinitionByComponentId(node.componentId);
        if (def?.kind === 'breadboard' && !connectedPinsByInstance.has(node.instanceId)) {
          continue; // Empty staging breadboard is expected during early layout
        }
        pushIssue({
          code: 'DISCONNECTED_SECTION',
          severity: 'info',
          title: `Disconnected component: ${node.label}`,
          message: `${node.label} has no conductive path to any microcontroller board in this circuit.`,
          affectedInstanceIds: [node.instanceId],
          affectedPinRefs: [],
        });
      }
    }
  }

  // Informative electrical honesty note when resistors have custom/unverified loads or no active MCU power budget can be simulated
  if (boards.length > 0 && validWires.length > 0 && issues.every((i) => i.severity !== 'error')) {
    const primaryBoard = boards[0];
    const bDef = getHardwareDefinitionByComponentId(primaryBoard.componentId);
    if (bDef && !boardInstancesOnAnyNet.has(primaryBoard.instanceId)) {
      pushIssue({
        code: 'DISCONNECTED_SECTION',
        severity: 'info',
        title: `${primaryBoard.label} has no active pin connections`,
        message: `Click any physical pin on ${primaryBoard.label} in Wire Mode to start connecting components.`,
        affectedInstanceIds: [primaryBoard.instanceId],
        affectedPinRefs: [],
      });
    } else if (nodes.some((n) => n.componentId === 'actuator-l298n' || n.componentId === 'actuator-sg90')) {
      pushIssue({
        code: 'CURRENT_LIMIT_UNKNOWN',
        severity: 'info',
        title: 'Motor/servo load current cannot be verified statically',
        message: 'Dynamic stall current for motors and servos depends on mechanical load. Power actuators from an external supply with shared GND rather than MCU 5V USB pins.',
        affectedInstanceIds: nodes
          .filter((n) => n.componentId === 'actuator-l298n' || n.componentId === 'actuator-sg90')
          .map((n) => n.instanceId),
        affectedPinRefs: [],
      });
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const infoCount = issues.filter((i) => i.severity === 'info').length;

  return {
    valid: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    issues,
    evaluatedAt: new Date().toISOString(),
  };
}
