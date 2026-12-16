import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TargetBoard,
  type CircuitComponentNode,
  type CircuitWire,
} from '@/types';
import {
  SELECTABLE_BOARDS,
  getBoardDefinitionByTargetBoard,
  getHardwareDefinitionByComponentId,
  resolveCanonicalPinId,
  resolvePinDefinition,
} from './board-registry';
import {
  ARDUINO_NANO_V3_BOARD,
  ARDUINO_UNO_R3_BOARD,
  ESP32_DEVKIT_V1_BOARD,
  RASPBERRY_PI_PICO_BOARD,
} from './pin-mapping';
import {
  areBreadboardHolesInternallyConnected,
  BREADBOARD_PINS,
  getBreadboardInternalGroup,
} from './breadboard';
import {
  computeOrthogonalWirePoints,
  getComponentDimensionsPx,
  getWorldPinPositionPx,
  PIXELS_PER_MM,
  resolveWireGeometry,
  trimPolylineEnds,
} from './board-renderer';
import {
  cloneCircuitSnapshot,
  inferWireSignalType,
  isDuplicateWire,
} from './board-interactions';
import { circuitNetlistSchema, generateCircuitNetlist } from './netlist';
import { validateCircuit } from './circuit-validator';
import { PROJECT_TEMPLATES } from '@/config/templates';
import { updateProjectSchema } from '@/lib/validation';
import { serializeProjectForExport } from '@/lib/workspace-logic';

test('all six target hardware boards exist with accurate dimensions, logic voltage, and unique pin IDs', () => {
  assert.equal(SELECTABLE_BOARDS.length, 6);
  const targets = SELECTABLE_BOARDS.map((b) => b.targetBoard);
  assert.deepEqual(targets, [
    TargetBoard.ARDUINO_UNO,
    TargetBoard.ARDUINO_MEGA,
    TargetBoard.ARDUINO_NANO,
    TargetBoard.ESP32_DEVKIT,
    TargetBoard.ESP8266_NODEMCU,
    TargetBoard.RASPBERRY_PI_PICO,
  ]);

  assert.equal(ARDUINO_UNO_R3_BOARD.logicVoltage, 5);
  assert.equal(ESP32_DEVKIT_V1_BOARD.logicVoltage, 3.3);
  assert.equal(ARDUINO_NANO_V3_BOARD.logicVoltage, 5);
  assert.equal(RASPBERRY_PI_PICO_BOARD.logicVoltage, 3.3);
  assert.ok(getBoardDefinitionByTargetBoard(TargetBoard.ARDUINO_MEGA)?.logicVoltage === 5);
  assert.ok(getBoardDefinitionByTargetBoard(TargetBoard.ESP8266_NODEMCU)?.logicVoltage === 3.3);
  assert.ok(getHardwareDefinitionByComponentId('passive-potentiometer'));
  assert.ok(getHardwareDefinitionByComponentId('passive-rgb-led'));
  assert.ok(getHardwareDefinitionByComponentId('actuator-buzzer'));
  assert.ok(getHardwareDefinitionByComponentId('display-lcd1602'));

  for (const board of SELECTABLE_BOARDS) {
    assert.ok(board.dimensions.width > 15 && board.dimensions.height > 15);
    const ids = new Set(board.pins.map((p) => p.id));
    assert.equal(ids.size, board.pins.length, `Duplicate pin ID detected on ${board.id}`);
  }
});

test('verified GPIO capabilities and restrictions are accurate across all four boards', () => {
  // Arduino Uno R3: D3/D5/D6/D9/D10/D11 have PWM; D13 does NOT have hardware PWM
  const unoD9 = resolvePinDefinition('mcu-arduino-uno', 'D9');
  const unoD13 = resolvePinDefinition('mcu-arduino-uno', 'D13');
  const unoA4 = resolvePinDefinition('mcu-arduino-uno', 'A4/SDA'); // Legacy Sprint 01 alias
  assert.ok(unoD9?.capabilities.includes('pwm'));
  assert.ok(!unoD13?.capabilities.includes('pwm'));
  assert.ok(unoD13?.capabilities.includes('builtin-led'));
  assert.equal(unoA4?.id, 'A4');
  assert.ok(unoA4?.capabilities.includes('i2c-sda'));

  // ESP32 DevKit V1: GPIO34/35/36/39 input-only, GPIO12 boot-strapping, GPIO25 DAC, GPIO6-11 absent
  const esp34 = resolvePinDefinition('mcu-esp32-devkit', 'GPIO34');
  const esp36 = resolvePinDefinition('mcu-esp32-devkit', 'VP/ADC');
  const esp12 = resolvePinDefinition('mcu-esp32-devkit', 'GPIO12');
  const esp25 = resolvePinDefinition('mcu-esp32-devkit', 'GPIO25');
  assert.equal(esp34?.inputOnly, true);
  assert.equal(esp36?.id, 'GPIO36');
  assert.equal(esp36?.inputOnly, true);
  assert.equal(esp12?.bootStrapping, true);
  assert.ok(esp25?.capabilities.includes('dac-output'));
  assert.equal(resolvePinDefinition('mcu-esp32-devkit', 'GPIO6'), undefined);

  // Arduino Nano V3: A6 & A7 strictly analog input-only (no digital output)
  const nanoA6 = resolvePinDefinition('mcu-arduino-nano', 'A6');
  const nanoA7 = resolvePinDefinition('mcu-arduino-nano', 'A7');
  assert.equal(nanoA6?.inputOnly, true);
  assert.equal(nanoA7?.inputOnly, true);
  assert.ok(!nanoA6?.capabilities.includes('digital-output'));

  // Raspberry Pi Pico: 3.3V logic max, 40 header pins + 3 SWD debug pads
  const picoGp0 = resolvePinDefinition('mcu-rp2040-pico', 'GP0');
  const picoSwclk = resolvePinDefinition('mcu-rp2040-pico', 'SWCLK');
  assert.equal(picoGp0?.voltage.nominal, 3.3);
  assert.ok((picoGp0?.voltage.max ?? 99) <= 3.6);
  assert.ok(picoSwclk?.capabilities.includes('swd'));
  assert.equal(RASPBERRY_PI_PICO_BOARD.pins.length, 43);
});

test('physical coordinates transform accurately into world SVG coordinates across 0/90/180/270 rotations', () => {
  const unoNode: CircuitComponentNode = {
    instanceId: 'uno-rot',
    componentId: 'mcu-arduino-uno',
    label: 'Arduino Uno R3',
    category: 'Microcontrollers',
    x: 100,
    y: 80,
    rotation: 0,
    pins: ['D13'],
  };

  const dims = getComponentDimensionsPx(ARDUINO_UNO_R3_BOARD);
  assert.equal(dims.width, Number((ARDUINO_UNO_R3_BOARD.dimensions.width * PIXELS_PER_MM).toFixed(2)));

  const p0 = getWorldPinPositionPx(unoNode, 'D13');
  const p90 = getWorldPinPositionPx({ ...unoNode, rotation: 90 }, 'D13');
  const p180 = getWorldPinPositionPx({ ...unoNode, rotation: 180 }, 'D13');
  const p270 = getWorldPinPositionPx({ ...unoNode, rotation: 270 }, 'D13');
  const p360 = getWorldPinPositionPx({ ...unoNode, rotation: 360 }, 'D13');

  assert.ok(p0 && p90 && p180 && p270 && p360);
  assert.deepEqual(p360, p0);
  assert.notDeepEqual(p90, p0);
  assert.notDeepEqual(p180, p0);
  assert.notDeepEqual(p270, p0);

  // Verify distance to component center is invariant under rotation
  const cx = unoNode.x + dims.width / 2;
  const cy = unoNode.y + dims.height / 2;
  const r0 = Math.hypot(p0.x - cx, p0.y - cy);
  const r90 = Math.hypot(p90.x - cx, p90.y - cy);
  const r180 = Math.hypot(p180.x - cx, p180.y - cy);
  assert.ok(Math.abs(r0 - r90) < 0.2);
  assert.ok(Math.abs(r0 - r180) < 0.2);
});

test('400-tie-point breadboard models real internal rails, vertical strips, and center divider isolation', () => {
  assert.equal(BREADBOARD_PINS.length, 400);

  // Top power rails are internally continuous but isolated from negative & bottom rails
  assert.equal(getBreadboardInternalGroup('TP+1'), 'RAIL_TOP_POS');
  assert.equal(areBreadboardHolesInternallyConnected('TP+1', 'TP+25'), true);
  assert.equal(areBreadboardHolesInternallyConnected('TP+1', 'TN-1'), false);
  assert.equal(areBreadboardHolesInternallyConnected('TP+1', 'BP+1'), false);

  // Terminal strip columns: A..E connected, F..J connected, isolated across center gap and adjacent columns
  assert.equal(areBreadboardHolesInternallyConnected('A1', 'E1'), true);
  assert.equal(areBreadboardHolesInternallyConnected('F1', 'J1'), true);
  assert.equal(areBreadboardHolesInternallyConnected('E1', 'F1'), false);
  assert.equal(areBreadboardHolesInternallyConnected('A1', 'A2'), false);
});

test('breadboard internal strip conductivity merges wired components into a single electrical net', () => {
  const nodes: CircuitComponentNode[] = [
    {
      instanceId: 'uno-1',
      componentId: 'mcu-arduino-uno',
      label: 'Arduino Uno R3',
      category: 'Microcontrollers',
      x: 48,
      y: 72,
      rotation: 0,
      pins: ['D13', 'GND_TOP'],
    },
    {
      instanceId: 'bb-1',
      componentId: 'passive-breadboard',
      label: 'BB-400',
      category: 'Power & Passives',
      x: 456,
      y: 72,
      rotation: 0,
      pins: ['A5', 'E5', 'F5', 'TN-1', 'TN-5'],
    },
    {
      instanceId: 'res-1',
      componentId: 'passive-resistor-220',
      label: '220Ω Resistor',
      category: 'Power & Passives',
      x: 456,
      y: 384,
      rotation: 0,
      pins: ['T1', 'T2'],
      properties: { resistanceOhms: 220 },
    },
    {
      instanceId: 'led-1',
      componentId: 'passive-led-5mm',
      label: 'LED 5mm',
      category: 'Power & Passives',
      x: 600,
      y: 384,
      rotation: 0,
      pins: ['ANODE', 'CATHODE'],
    },
  ];

  // Wire Uno D13 -> BB A5; Resistor T1 -> BB E5 (same strip!); Resistor T2 -> LED ANODE; LED CATHODE -> BB TN-5; Uno GND_TOP -> BB TN-1
  const wires: CircuitWire[] = [
    { id: 'w1', fromInstanceId: 'uno-1', fromPin: 'D13', toInstanceId: 'bb-1', toPin: 'A5', color: '#22C55E' },
    { id: 'w2', fromInstanceId: 'res-1', fromPin: 'T1', toInstanceId: 'bb-1', toPin: 'E5', color: '#22C55E' },
    { id: 'w3', fromInstanceId: 'res-1', fromPin: 'T2', toInstanceId: 'led-1', toPin: 'ANODE', color: '#EAB308' },
    { id: 'w4', fromInstanceId: 'led-1', fromPin: 'CATHODE', toInstanceId: 'bb-1', toPin: 'TN-5', color: '#1E293B' },
    { id: 'w5', fromInstanceId: 'uno-1', fromPin: 'GND_TOP', toInstanceId: 'bb-1', toPin: 'TN-1', color: '#1E293B' },
  ];

  const netlist = generateCircuitNetlist(nodes, wires, TargetBoard.ARDUINO_UNO);
  assert.ok(circuitNetlistSchema.parse(netlist));

  // Uno D13 and Resistor T1 must be merged into the same net via breadboard strip STRIP_T_5
  const d13Net = netlist.nets.find((n) =>
    n.connections.some((c) => c.instanceId === 'uno-1' && c.pinId === 'D13')
  );
  assert.ok(d13Net);
  assert.ok(d13Net.connections.some((c) => c.instanceId === 'res-1' && c.pinId === 'T1'));

  // LED Cathode and Uno GND_TOP must share the GND net via breadboard TOP_NEG rail
  const gndNet = netlist.nets.find((n) => n.name === 'GND');
  assert.ok(gndNet);
  assert.ok(gndNet.connections.some((c) => c.instanceId === 'led-1' && c.pinId === 'CATHODE'));
  assert.ok(gndNet.connections.some((c) => c.instanceId === 'uno-1' && c.pinId === 'GND_TOP'));

  // Properly series-resistor-protected LED circuit must have 0 errors and 0 LED_NO_RESISTOR warnings
  const report = validateCircuit(nodes, wires, TargetBoard.ARDUINO_UNO);
  assert.equal(report.errorCount, 0);
  assert.equal(report.issues.filter((i) => i.code === 'LED_NO_RESISTOR').length, 0);
});

test('netlist generation is strictly independent of visual node coordinates and wire geometry', () => {
  const starter = PROJECT_TEMPLATES.find((t) => t.id === 'arduino-starter')!;
  const netA = generateCircuitNetlist(starter.defaultNodes, starter.defaultWires, TargetBoard.ARDUINO_UNO);

  const movedNodes = starter.defaultNodes.map((n, i) => ({
    ...n,
    x: n.x + 240 + i * 48,
    y: n.y + 120,
    rotation: (n.rotation + 90) % 360,
  }));
  const netB = generateCircuitNetlist(movedNodes, starter.defaultWires, TargetBoard.ARDUINO_UNO);

  assert.deepEqual(netA.nets, netB.nets);

  // Verify wire routing still resolves valid orthogonal SVG paths
  const geom = resolveWireGeometry(starter.defaultWires[0], movedNodes, 0);
  assert.ok(geom && geom.pathD.startsWith('M ') && geom.points.length >= 2);
});

test('deterministic electrical validation flags shorts, voltage mismatches, input-only misuse, LED without resistor, and invalid pins', () => {
  const uno: CircuitComponentNode = {
    instanceId: 'uno',
    componentId: 'mcu-arduino-uno',
    label: 'Arduino Uno R3',
    category: 'Microcontrollers',
    x: 48,
    y: 48,
    rotation: 0,
    pins: ['5V', '3V3', 'GND_1', 'D13'],
  };
  const bme: CircuitComponentNode = {
    instanceId: 'bme',
    componentId: 'sensor-bme280',
    label: 'BME280',
    category: 'Sensors',
    x: 456,
    y: 48,
    rotation: 0,
    pins: ['VIN', 'GND', 'SDA', 'SCL'],
  };
  const led: CircuitComponentNode = {
    instanceId: 'led',
    componentId: 'passive-led-5mm',
    label: 'Direct LED',
    category: 'Power & Passives',
    x: 456,
    y: 240,
    rotation: 0,
    pins: ['ANODE', 'CATHODE'],
  };

  // 1. Power-to-ground short + 5V to 3.3V BME280 voltage mismatch + LED without series resistor
  const faultyWires: CircuitWire[] = [
    { id: 'w-short', fromInstanceId: 'uno', fromPin: '5V', toInstanceId: 'uno', toPin: 'GND_1', color: '#EF4444' },
    { id: 'w-volt', fromInstanceId: 'uno', fromPin: '5V', toInstanceId: 'bme', toPin: 'VIN', color: '#EF4444' },
    { id: 'w-led-a', fromInstanceId: 'uno', fromPin: 'D13', toInstanceId: 'led', toPin: 'ANODE', color: '#22C55E' },
    { id: 'w-led-c', fromInstanceId: 'uno', fromPin: 'GND_2', toInstanceId: 'led', toPin: 'CATHODE', color: '#1E293B' },
    { id: 'w-bad', fromInstanceId: 'uno', fromPin: 'NON_EXISTENT_PIN', toInstanceId: 'bme', toPin: 'SDA', color: '#3B82F6' },
  ];

  const report = validateCircuit([uno, bme, led], faultyWires, TargetBoard.ARDUINO_UNO);
  const codes = new Set(report.issues.map((i) => i.code));
  assert.equal(report.valid, false);
  assert.ok(codes.has('POWER_GROUND_SHORT'));
  assert.ok(codes.has('VOLTAGE_MISMATCH'));
  assert.ok(codes.has('LED_NO_RESISTOR'));
  assert.ok(codes.has('INVALID_PIN_REF'));

  // 2. ESP32 input-only GPIO34 driving LED + boot-strapping GPIO12 warning
  const esp: CircuitComponentNode = {
    instanceId: 'esp',
    componentId: 'mcu-esp32-devkit',
    label: 'ESP32 DevKit V1',
    category: 'Microcontrollers',
    x: 48,
    y: 48,
    rotation: 0,
    pins: ['GPIO34', 'GPIO12', 'GND_2'],
  };
  const espReport = validateCircuit(
    [esp, led],
    [
      { id: 'we1', fromInstanceId: 'esp', fromPin: 'GPIO34', toInstanceId: 'led', toPin: 'ANODE', color: '#22C55E' },
      { id: 'we2', fromInstanceId: 'esp', fromPin: 'GPIO12', toInstanceId: 'led', toPin: 'CATHODE', color: '#1E293B' },
    ],
    TargetBoard.ESP32_DEVKIT
  );
  const espCodes = new Set(espReport.issues.map((i) => i.code));
  assert.ok(espCodes.has('UNSUPPORTED_PIN_FUNCTION'));
  assert.ok(espCodes.has('BOOT_STRAPPING_PIN'));
});

test('wire helpers prevent duplicate connections and clone circuit snapshots cleanly for undo/redo', () => {
  const starter = PROJECT_TEMPLATES.find((t) => t.id === 'arduino-starter')!;
  const isDupForward = isDuplicateWire(
    starter.defaultWires,
    starter.defaultNodes,
    'node-uno-1',
    'D13',
    'node-res-1',
    'T1'
  );
  const isDupReverse = isDuplicateWire(
    starter.defaultWires,
    starter.defaultNodes,
    'node-res-1',
    'T1',
    'node-uno-1',
    'D13'
  );
  assert.equal(isDupForward, true);
  assert.equal(isDupReverse, true);

  const pwrPin = resolvePinDefinition('mcu-arduino-uno', '5V');
  const gndPin = resolvePinDefinition('mcu-arduino-uno', 'GND_1');
  const sdaPin = resolvePinDefinition('mcu-esp32-devkit', 'GPIO21');
  assert.equal(inferWireSignalType(pwrPin), 'power');
  assert.equal(inferWireSignalType(gndPin), 'ground');
  assert.equal(inferWireSignalType(sdaPin), 'communication');

  const snap = cloneCircuitSnapshot(starter.defaultNodes, starter.defaultWires);
  snap.circuitNodes[0].x = 999;
  assert.notEqual(starter.defaultNodes[0].x, 999);
});

test('starter templates pass deterministic electrical validation and persist cleanly through Zod update schema', () => {
  for (const tpl of PROJECT_TEMPLATES) {
    const report = validateCircuit(tpl.defaultNodes, tpl.defaultWires, tpl.board);
    assert.equal(
      report.errorCount,
      0,
      `Template ${tpl.id} unexpectedly had electrical errors: ${report.issues
        .filter((i) => i.severity === 'error')
        .map((i) => i.title)
        .join('; ')}`
    );

    const parsedUpdate = updateProjectSchema.safeParse({
      name: tpl.title,
      board: tpl.board,
      circuitNodes: tpl.defaultNodes as unknown as Record<string, unknown>[],
      wires: tpl.defaultWires as unknown as Record<string, unknown>[],
    });
    assert.equal(parsedUpdate.success, true, `updateProjectSchema failed for ${tpl.id}`);
  }

  // Verify Arduino Nano board persistence schema & registry round-trip
  const nanoBoard = getBoardDefinitionByTargetBoard(TargetBoard.ARDUINO_NANO);
  assert.ok(nanoBoard);
  assert.equal(getHardwareDefinitionByComponentId('mcu-arduino-nano')?.id, 'arduino-nano-v3');
  assert.equal(resolveCanonicalPinId('mcu-arduino-nano', 'GND'), 'GND_1');

  const nanoPayload = updateProjectSchema.safeParse({
    name: 'Nano Sensor Node',
    board: TargetBoard.ARDUINO_NANO,
    circuitNodes: [
      {
        instanceId: 'n1',
        componentId: 'mcu-arduino-nano',
        label: 'Arduino Nano V3',
        category: 'Microcontrollers',
        x: 72,
        y: 96,
        rotation: 0,
        pins: ['5V', 'GND_1', 'D13'],
        properties: { boardVariantId: 'arduino-nano-v3' },
      },
    ],
    wires: [],
  });
  assert.equal(nanoPayload.success, true);

  // Export serialization preserves circuitNodes & wires
  const exported = JSON.parse(
    serializeProjectForExport({
      id: 'test-1',
      projectId: 'test-1',
      name: 'Nano Export Test',
      description: 'Round-trip verification',
      board: TargetBoard.ARDUINO_NANO,
      templateId: PROJECT_TEMPLATES[0].id,
      visibility: 'private' as never,
      ownerId: 'user-1',
      ownerName: 'Engineer',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      files: [],
      circuitNodes: PROJECT_TEMPLATES[1].defaultNodes,
      wires: PROJECT_TEMPLATES[1].defaultWires,
      tags: ['Nano'],
      isDemoData: false,
    })
  ) as { circuitNodes: unknown[]; wires: unknown[]; board: string };
  assert.equal(exported.board, TargetBoard.ARDUINO_NANO);
  assert.equal(exported.circuitNodes.length, PROJECT_TEMPLATES[1].defaultNodes.length);
  assert.equal(exported.wires.length, PROJECT_TEMPLATES[1].defaultWires.length);
});

test('orthogonal wire routing exits cleanly above top headers and trims hit-target ends away from pins', () => {
  // Top-row Uno pin exiting upward (0, -1) to right-side resistor exiting left (-1, 0) at lower Y
  const from = { x: 200, y: 120 };
  const to = { x: 460, y: 185 };
  const points = computeOrthogonalWirePoints(from, to, { x: 0, y: -1 }, { x: -1, y: 0 }, 0);

  // First bend after stub must move horizontally ABOVE the PCB (y <= from.y - 18), never downward across from.x
  assert.ok(points.length >= 4);
  assert.ok(points[1].y < from.y, 'stub should exit upward');
  assert.equal(points[2].y, points[1].y, 'wire should route horizontally above the PCB before descending');
  assert.ok(points[2].x > from.x, 'wire should clear the PCB to the right before descending');

  // Hit-target trim should leave at least ~9.5px clearance from both terminal pin centers
  const trimmed = trimPolylineEnds(points, 10);
  const startDist = Math.hypot(trimmed[0].x - from.x, trimmed[0].y - from.y);
  const endDist = Math.hypot(
    trimmed[trimmed.length - 1].x - to.x,
    trimmed[trimmed.length - 1].y - to.y
  );
  assert.ok(startDist >= 9.5, `expected start clearance >= 9.5px, got ${startDist}`);
  assert.ok(endDist >= 9.5, `expected end clearance >= 9.5px, got ${endDist}`);
});

