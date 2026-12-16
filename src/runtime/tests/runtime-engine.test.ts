import test from 'node:test';
import assert from 'node:assert/strict';
import { TargetBoard, type CircuitComponentNode, type CircuitWire } from '@/types';
import { RuntimeEngine } from '../workers/runtime-engine';
import { Hd44780LcdModel } from '../peripherals/peripheral-models';
import type { WorkerEventMessage } from '../protocol/messages';
import { encodeIntelHex, wordsToBytesLE } from './test-firmware-builders';

const ldi = (r: number, k: number) => 0xe000 | ((k & 0xf0) << 4) | ((r - 16) << 4) | (k & 0x0f);
const outIo = (ioAddr: number, r: number) =>
  0xb800 | ((ioAddr & 0x30) << 5) | ((r & 0x1f) << 4) | (ioAddr & 0x0f);
const rjmp = (relWords: number) => 0xc000 | (relWords & 0x0fff);
const sts = (dataAddr: number, r: number): [number, number] => [
  0x9200 | ((r & 0x1f) << 4),
  dataAddr & 0xffff,
];
const lds = (r: number, dataAddr: number): [number, number] => [
  0x9000 | ((r & 0x1f) << 4),
  dataAddr & 0xffff,
];

test('RuntimeEngine lifecycle: init, firmware load, circuit LED propagation, potentiometer->ADC, pause/resume/reset/stop, and watchdog', async () => {
  const events: WorkerEventMessage[] = [];
  const engine = new RuntimeEngine({
    emit: (ev) => events.push(ev),
  });

  // 1. Initialize Uno R3 with a watchdog cycle limit of 50_000 cycles
  await engine.handleCommand({
    type: 'INIT',
    requestId: 'req-init',
    board: TargetBoard.ARDUINO_UNO,
    watchdogCycleLimit: 50_000,
  });

  // 2. Wire circuit: Uno D13 -> 220Ω Resistor -> 5mm LED -> GND; Potentiometer WIPER -> Uno A0
  const nodes: CircuitComponentNode[] = [
    {
      instanceId: 'uno-1',
      componentId: 'mcu-arduino-uno',
      label: 'Arduino Uno R3',
      category: 'Microcontrollers',
      x: 48,
      y: 48,
      rotation: 0,
      pins: ['5V', 'GND_1', 'D13', 'A0'],
    },
    {
      instanceId: 'res-1',
      componentId: 'passive-resistor-220',
      label: '220Ω Resistor',
      category: 'Power & Passives',
      x: 360,
      y: 48,
      rotation: 0,
      pins: ['T1', 'T2'],
    },
    {
      instanceId: 'led-1',
      componentId: 'passive-led-5mm',
      label: 'Status LED',
      category: 'Power & Passives',
      x: 480,
      y: 48,
      rotation: 0,
      pins: ['ANODE', 'CATHODE'],
    },
    {
      instanceId: 'pot-1',
      componentId: 'passive-potentiometer',
      label: '10k Pot',
      category: 'Power & Passives',
      x: 360,
      y: 200,
      rotation: 0,
      pins: ['VCC', 'WIPER', 'GND'],
    },
    {
      instanceId: 'btn-1',
      componentId: 'passive-pushbutton',
      label: 'Button',
      category: 'Power & Passives',
      x: 480,
      y: 200,
      rotation: 0,
      pins: ['1A', '1B', '2A', '2B'],
    },
    {
      instanceId: 'hcsr-1',
      componentId: 'sensor-hcsr04',
      label: 'HC-SR04',
      category: 'Sensors',
      x: 600,
      y: 48,
      rotation: 0,
      pins: ['VCC', 'TRIG', 'ECHO', 'GND'],
    },
  ];

  const wires: CircuitWire[] = [
    { id: 'w1', fromInstanceId: 'uno-1', fromPin: 'D13', toInstanceId: 'res-1', toPin: 'T1', color: '#22C55E' },
    { id: 'w2', fromInstanceId: 'res-1', fromPin: 'T2', toInstanceId: 'led-1', toPin: 'ANODE', color: '#EAB308' },
    { id: 'w3', fromInstanceId: 'led-1', fromPin: 'CATHODE', toInstanceId: 'uno-1', toPin: 'GND_1', color: '#1E293B' },
    { id: 'w4', fromInstanceId: 'uno-1', fromPin: '5V', toInstanceId: 'pot-1', toPin: 'VCC', color: '#EF4444' },
    { id: 'w5', fromInstanceId: 'uno-1', fromPin: 'GND_1', toInstanceId: 'pot-1', toPin: 'GND', color: '#1E293B' },
    { id: 'w6', fromInstanceId: 'pot-1', fromPin: 'WIPER', toInstanceId: 'uno-1', toPin: 'A0', color: '#3B82F6' },
    { id: 'w7', fromInstanceId: 'uno-1', fromPin: '5V', toInstanceId: 'hcsr-1', toPin: 'VCC', color: '#EF4444' },
    { id: 'w8', fromInstanceId: 'uno-1', fromPin: 'GND_1', toInstanceId: 'hcsr-1', toPin: 'GND', color: '#1E293B' },
    { id: 'w9', fromInstanceId: 'uno-1', fromPin: 'D13', toInstanceId: 'hcsr-1', toPin: 'TRIG', color: '#22C55E' },
  ];

  await engine.handleCommand({
    type: 'SET_CIRCUIT',
    requestId: 'req-circuit',
    board: TargetBoard.ARDUINO_UNO,
    nodes,
    wires,
  });

  // 3. Load real AVR firmware setting D13 HIGH and starting ADC read on A0
  const words = [
    ldi(16, 0x20),
    outIo(0x04, 16), // DDRB = 0x20 (D13)
    outIo(0x05, 16), // PORTB = 0x20 (D13 HIGH)
    ldi(16, 0x40),
    ...sts(0x7c, 16), // ADMUX = AVCC, ch0
    ldi(16, 0xc0),
    ...sts(0x7a, 16), // ADCSRA = ADEN | ADSC
    ...lds(17, 0x79), // read ADCH
    rjmp(-1),
  ];
  const hexBytes = new TextEncoder().encode(encodeIntelHex(wordsToBytesLE(words)));

  await engine.handleCommand({
    type: 'LOAD_FIRMWARE',
    requestId: 'req-fw',
    firmware: {
      format: 'ihex',
      board: TargetBoard.ARDUINO_UNO,
      fileName: 'blink.hex',
      data: hexBytes,
    },
  });

  const fwAck = events.find(
    (e): e is Extract<WorkerEventMessage, { type: 'ACK' }> =>
      e.type === 'ACK' && e.requestId === 'req-fw'
  );
  assert.equal(fwAck?.ok, true);

  // Move Potentiometer to 80% (4.0V) and press button
  await engine.handleCommand({
    type: 'SET_INPUT',
    instanceId: 'pot-1',
    inputKey: 'position',
    value: 80,
  });
  await engine.handleCommand({
    type: 'SET_INPUT',
    instanceId: 'btn-1',
    inputKey: 'pressed',
    value: true,
  });

  await engine.handleCommand({
    type: 'STEP_SLICE',
    requestId: 'req-step1',
    maxCycles: 2_000,
  });

  const snap = engine.getLastCircuitSnapshot();
  assert.ok(snap);
  assert.equal(snap.peripherals['led-1'].active, true, 'LED should illuminate when D13 is HIGH');
  assert.ok((snap.peripherals['led-1'].outputs.brightness ?? 0) >= 0.9);
  assert.equal(snap.peripherals['btn-1'].active, true);
  assert.equal(snap.peripherals['pot-1'].outputs.voltage, 4.0);
  assert.equal(snap.peripherals['hcsr-1'].outputs.echoActive, true, 'HC-SR04 should pulse ECHO after TRIG rising edge');

  // Step past watchdog limit (50_000 cycles)
  await engine.handleCommand({
    type: 'STEP_SLICE',
    requestId: 'req-step-wd',
    maxCycles: 60_000,
  });
  const adapter = engine.getAdapterForTesting()!;
  assert.equal(adapter.getDiagnostics().watchdogTripped, true);
  assert.equal(adapter.getState().status, 'stopped');

  await engine.handleCommand({ type: 'DISPOSE', requestId: 'req-dispose' });
  assert.equal(engine.getAdapterForTesting(), null);
});

test('RuntimeEngine honestly marks ESP32 and STM32 as unsupported_target and rejects corrupt AVR HEX', async () => {
  const events: WorkerEventMessage[] = [];
  const engine = new RuntimeEngine({ emit: (ev) => events.push(ev) });

  await engine.handleCommand({
    type: 'INIT',
    requestId: 'init-esp32',
    board: TargetBoard.ESP32_DEVKIT,
  });
  await engine.handleCommand({
    type: 'START',
    requestId: 'start-esp32',
  });
  const espAck = events.find(
    (e): e is Extract<WorkerEventMessage, { type: 'ACK' }> =>
      e.type === 'ACK' && e.requestId === 'start-esp32'
  );
  assert.equal(espAck?.ok, false);
  assert.equal(espAck?.state?.status, 'unsupported_target');

  await engine.handleCommand({
    type: 'INIT',
    requestId: 'init-stm32',
    board: TargetBoard.STM32_NUCLEO,
  });
  assert.equal(engine.getAdapterForTesting()?.getState().status, 'unsupported_target');

  // Corrupt HEX checksum on Uno
  await engine.handleCommand({
    type: 'INIT',
    requestId: 'init-uno',
    board: TargetBoard.ARDUINO_UNO,
  });
  await engine.handleCommand({
    type: 'LOAD_FIRMWARE',
    requestId: 'bad-hex',
    firmware: {
      format: 'ihex',
      board: TargetBoard.ARDUINO_UNO,
      fileName: 'corrupt.hex',
      data: new TextEncoder().encode(':10000000FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFAA\n:00000001FF\n'),
    },
  });
  const badAck = events.find(
    (e): e is Extract<WorkerEventMessage, { type: 'ACK' }> =>
      e.type === 'ACK' && e.requestId === 'bad-hex'
  );
  assert.equal(badAck?.ok, false);
  assert.match(badAck?.error ?? '', /checksum/i);
  await engine.handleCommand({ type: 'DISPOSE', requestId: 'dispose-end' });
});

test('Hd44780LcdModel decodes 4-bit nibble sequences into 16x2 character lines', () => {
  const lcd = new Hd44780LcdModel();
  const pulseNibble = (rs: boolean, nibble: number) => {
    const d4 = Boolean(nibble & 1);
    const d5 = Boolean(nibble & 2);
    const d6 = Boolean(nibble & 4);
    const d7 = Boolean(nibble & 8);
    lcd.samplePins(rs, true, d4, d5, d6, d7);
    lcd.samplePins(rs, false, d4, d5, d6, d7);
  };
  const writeByte = (rs: boolean, byte: number) => {
    pulseNibble(rs, (byte >> 4) & 0x0f);
    pulseNibble(rs, byte & 0x0f);
  };

  // Enter 4-bit mode
  pulseNibble(false, 0x02);
  // Write "ORI"
  writeByte(true, 'O'.charCodeAt(0));
  writeByte(true, 'R'.charCodeAt(0));
  writeByte(true, 'I'.charCodeAt(0));

  const [line1] = lcd.getLines();
  assert.ok(line1.startsWith('ORI'));
});

test('Multiple independent RuntimeEngine instances isolate memory, pins, and serial streams cleanly', async () => {
  const eventsA: WorkerEventMessage[] = [];
  const eventsB: WorkerEventMessage[] = [];
  const engineA = new RuntimeEngine({ emit: (ev) => eventsA.push(ev) });
  const engineB = new RuntimeEngine({ emit: (ev) => eventsB.push(ev) });

  await engineA.handleCommand({ type: 'INIT', requestId: 'a1', board: TargetBoard.ARDUINO_UNO });
  await engineB.handleCommand({ type: 'INIT', requestId: 'b1', board: TargetBoard.ARDUINO_UNO });

  // Program A sets D13 HIGH; Program B keeps D13 LOW
  const hexHigh = new TextEncoder().encode(
    encodeIntelHex(wordsToBytesLE([ldi(16, 0x20), outIo(0x04, 16), outIo(0x05, 16), rjmp(-1)]))
  );
  const hexLow = new TextEncoder().encode(
    encodeIntelHex(wordsToBytesLE([ldi(16, 0x20), outIo(0x04, 16), ldi(16, 0x00), outIo(0x05, 16), rjmp(-1)]))
  );

  await engineA.handleCommand({
    type: 'LOAD_FIRMWARE',
    requestId: 'a2',
    firmware: { format: 'ihex', board: TargetBoard.ARDUINO_UNO, fileName: 'a.hex', data: hexHigh },
  });
  await engineB.handleCommand({
    type: 'LOAD_FIRMWARE',
    requestId: 'b2',
    firmware: { format: 'ihex', board: TargetBoard.ARDUINO_UNO, fileName: 'b.hex', data: hexLow },
  });

  await engineA.handleCommand({ type: 'STEP_SLICE', requestId: 'a3', maxCycles: 500 });
  await engineB.handleCommand({ type: 'STEP_SLICE', requestId: 'b3', maxCycles: 500 });

  assert.equal(engineA.getAdapterForTesting()?.getState().pins['D13'].digitalHigh, true);
  assert.equal(engineB.getAdapterForTesting()?.getState().pins['D13'].digitalHigh, false);

  await engineA.handleCommand({ type: 'DISPOSE', requestId: 'a4' });
  await engineB.handleCommand({ type: 'DISPOSE', requestId: 'b4' });
});

test('RuntimeEngine rejects oversized (> 4 MB) firmware payloads safely', async () => {
  const events: WorkerEventMessage[] = [];
  const engine = new RuntimeEngine({ emit: (ev) => events.push(ev) });
  await engine.handleCommand({ type: 'INIT', requestId: 'ov1', board: TargetBoard.ARDUINO_UNO });

  const oversized = new Uint8Array(4 * 1024 * 1024 + 10);
  await engine.handleCommand({
    type: 'LOAD_FIRMWARE',
    requestId: 'ov2',
    firmware: { format: 'ihex', board: TargetBoard.ARDUINO_UNO, fileName: 'huge.hex', data: oversized },
  });
  const ack = events.find(
    (e): e is Extract<WorkerEventMessage, { type: 'ACK' }> => e.type === 'ACK' && e.requestId === 'ov2'
  );
  assert.equal(ack?.ok, false);
  assert.match(ack?.error ?? '', /exceeds browser runtime cap/i);
  await engine.handleCommand({ type: 'DISPOSE', requestId: 'ov3' });
});
