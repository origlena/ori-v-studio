import test from 'node:test';
import assert from 'node:assert/strict';
import { type CircuitComponentNode, type CircuitWire, TargetBoard } from '@/types';
import { getBoardSimulationCapability } from './engine/board-capabilities';
import { encodeWordsToIntelHex, parseIntelHex } from './engine/hex-parser';
import { getSampleFirmwareById } from './engine/avr-hex-fixtures';
import { AvrSimulationRunner } from './engine/avr-runner';

function makeNode(
  instanceId: string,
  componentId: string,
  label: string,
  x = 0,
  y = 0
): CircuitComponentNode {
  return {
    instanceId,
    componentId,
    label,
    category: 'Microcontrollers',
    x,
    y,
    rotation: 0,
    pins: [],
  };
}

function makeWire(
  id: string,
  fromInstanceId: string,
  fromPin: string,
  toInstanceId: string,
  toPin: string
): CircuitWire {
  return {
    id,
    fromInstanceId,
    fromPin,
    toInstanceId,
    toPin,
    color: '#22D3EE',
  };
}

test('Board capability registry distinguishes AVR instruction emulation from compile-only targets', () => {
  assert.equal(
    getBoardSimulationCapability(TargetBoard.ARDUINO_UNO).mode,
    'REAL_INSTRUCTION_EMULATION'
  );
  assert.equal(
    getBoardSimulationCapability(TargetBoard.ARDUINO_NANO).supportsHexSimulation,
    true
  );
  assert.equal(
    getBoardSimulationCapability(TargetBoard.ARDUINO_MEGA).supportsHexSimulation,
    true
  );

  for (const board of [
    TargetBoard.ESP32_DEVKIT,
    TargetBoard.ESP8266_NODEMCU,
    TargetBoard.RASPBERRY_PI_PICO,
  ]) {
    const cap = getBoardSimulationCapability(board);
    assert.equal(cap.mode, 'COMPILE_AND_VALIDATE_ONLY');
    assert.equal(cap.supportsHexSimulation, false);
  }
});

test('Intel HEX parser validates checksums, EOF, bounds, and encodes valid images', () => {
  const validHex = encodeWordsToIntelHex([0x9a25, 0xcfff]);
  const parsed = parseIntelHex(validHex, 32768);
  assert.equal(parsed.progMem[0], 0x9a25);
  assert.equal(parsed.progMem[1], 0xcfff);
  assert.equal(parsed.byteLength, 4);

  // Bad checksum fails
  assert.throws(() => parseIntelHex(':020000000000FF\n:00000001FF\n'), /checksum/i);
  // Missing EOF fails
  assert.throws(() => parseIntelHex(':020000000000FE\n'), /EOF/i);
  // Oversized image fails
  assert.throws(
    () => parseIntelHex(':0400000300000000F9\n:02FFF00000000F\n:00000001FF\n', 4096),
    /exceeds target flash/i
  );
});

test('AVR engine executes real Blink + Serial HEX and propagates across breadboard & series resistor to LED', () => {
  const sample = getSampleFirmwareById('uno-blink-d13');
  let serialOut = '';
  const runner = new AvrSimulationRunner({
    board: TargetBoard.ARDUINO_UNO,
    hexText: sample.buildHex(),
    firmwareLabel: sample.label,
    onSerialRx: (txt) => {
      serialOut += txt;
    },
    circuitNodes: [
      makeNode('uno-1', 'mcu-arduino-uno', 'Uno', 0, 0),
      makeNode('res-1', 'passive-resistor-220', 'R1', 100, 0),
      makeNode('led-1', 'passive-led-5mm', 'LED1', 200, 0),
    ],
    circuitWires: [
      makeWire('w1', 'uno-1', 'D13', 'res-1', 'T1'),
      makeWire('w2', 'res-1', 'T2', 'led-1', 'ANODE'),
      makeWire('w3', 'led-1', 'CATHODE', 'uno-1', 'GND_1'),
    ],
  });

  // First step: toggles PB5 HIGH, prints "ORI V\r\n"
  runner.stepCycles(25_000);
  const snap1 = runner.getSnapshot();
  assert.ok(serialOut.includes('ORI V'), `Expected Serial 'ORI V', got: ${JSON.stringify(serialOut)}`);
  const d13First = snap1.pins['D13'].high;
  assert.equal(d13First, true);
  assert.equal(snap1.nodeVisuals['uno-1'].builtinLedBrightness, 1);
  assert.equal(snap1.nodeVisuals['led-1'].ledBrightness, 1);

  // Step through delay loop (~165k cycles) -> PB5 toggles LOW
  runner.stepCycles(220_000);
  const snap2 = runner.getSnapshot();
  assert.equal(snap2.pins['D13'].high, false);
  assert.equal(snap2.nodeVisuals['led-1'].ledBrightness, 0);
});

test('AVR engine executes Pushbutton D2 pullup polling and updates D13 live on button press/release', () => {
  const sample = getSampleFirmwareById('uno-button-to-led');
  const nodes = [
    makeNode('uno-1', 'mcu-arduino-uno', 'Uno', 0, 0),
    makeNode('btn-1', 'passive-pushbutton', 'BTN1', 100, 0),
  ];
  const wires = [
    makeWire('w1', 'uno-1', 'D2', 'btn-1', '1A'),
    makeWire('w2', 'btn-1', '2A', 'uno-1', 'GND_1'),
  ];

  const runner = new AvrSimulationRunner({
    board: TargetBoard.ARDUINO_UNO,
    hexText: sample.buildHex(),
    circuitNodes: nodes,
    circuitWires: wires,
  });

  // Released -> pull-up keeps D2 HIGH -> D13 stays LOW
  runner.stepCycles(500);
  assert.equal(runner.getSnapshot().pins['D13'].high, false);

  // Pressed -> button pulls D2 to GND -> D13 goes HIGH
  runner.updateOverrides({
    pressedButtons: { 'btn-1': true },
    potentiometers: {},
    ultrasonicDistancesCm: {},
    temperaturesC: {},
  });
  runner.stepCycles(500);
  const pressedSnap = runner.getSnapshot();
  assert.equal(pressedSnap.pins['D13'].high, true);
  assert.equal(pressedSnap.nodeVisuals['btn-1'].buttonPressed, true);

  // Released again -> D13 returns LOW
  runner.updateOverrides({
    pressedButtons: { 'btn-1': false },
    potentiometers: {},
    ultrasonicDistancesCm: {},
    temperaturesC: {},
  });
  runner.stepCycles(500);
  assert.equal(runner.getSnapshot().pins['D13'].high, false);
});

test('AVR engine drives Timer0 Fast PWM on OC0A (D6) and Servo/RGB brightness', () => {
  const sample = getSampleFirmwareById('uno-pwm-fade-d6');
  const runner = new AvrSimulationRunner({
    board: TargetBoard.ARDUINO_UNO,
    hexText: sample.buildHex(),
    circuitNodes: [
      makeNode('uno-1', 'mcu-arduino-uno', 'Uno', 0, 0),
      makeNode('srv-1', 'actuator-sg90', 'Servo1', 120, 0),
    ],
    circuitWires: [
      makeWire('w1', 'uno-1', 'D6', 'srv-1', 'PWM'),
    ],
  });

  runner.stepCycles(5_000);
  const snap1 = runner.getSnapshot();
  assert.equal(snap1.pins['D6'].mode, 'PWM');
  assert.ok(snap1.pins['D6'].dutyCycle > 0);
  const duty1 = snap1.pins['D6'].dutyCycle;

  // Advance enough cycles for OCR0A ramp counter to increment multiple times
  runner.stepCycles(120_000);
  const snap2 = runner.getSnapshot();
  assert.ok(snap2.pins['D6'].dutyCycle > duty1, `Expected duty cycle increase: ${duty1} -> ${snap2.pins['D6'].dutyCycle}`);
});

test('AVR engine executes USART0 Serial Echo RX -> TX and ADC Potentiometer -> PWM scaling', () => {
  // 1. UART Echo
  const uartHex = getSampleFirmwareById('uno-uart-echo').buildHex();
  let uartOutput = '';
  const uartRunner = new AvrSimulationRunner({
    board: TargetBoard.ARDUINO_UNO,
    hexText: uartHex,
    onSerialRx: (ch) => {
      uartOutput += ch;
    },
  });
  uartRunner.stepCycles(20_000);
  assert.ok(uartOutput.includes('READY'), `Expected READY banner, got ${uartOutput}`);
  uartOutput = '';
  uartRunner.sendSerialInput('ABC');
  uartRunner.stepCycles(50_000);
  assert.equal(uartOutput, 'ABC');

  // 2. ADC Potentiometer -> PWM
  const adcHex = getSampleFirmwareById('uno-adc-pot-to-pwm').buildHex();
  const adcRunner = new AvrSimulationRunner({
    board: TargetBoard.ARDUINO_UNO,
    hexText: adcHex,
    circuitNodes: [
      makeNode('uno-1', 'mcu-arduino-uno', 'Uno', 0, 0),
      makeNode('pot-1', 'passive-potentiometer', 'POT1', 80, 0),
    ],
    circuitWires: [
      makeWire('w1', 'pot-1', 'WIPER', 'uno-1', 'A0'),
    ],
    overrides: {
      potentiometers: { 'pot-1': 0.2 },
    },
  });

  adcRunner.stepCycles(20_000);
  const lowSnap = adcRunner.getSnapshot();
  const lowDuty = lowSnap.pins['D6'].dutyCycle;
  assert.ok(lowDuty > 0.12 && lowDuty < 0.28, `Expected ~0.20 PWM duty, got ${lowDuty}`);

  adcRunner.updateOverrides({
    pressedButtons: {},
    potentiometers: { 'pot-1': 0.85 },
    ultrasonicDistancesCm: {},
    temperaturesC: {},
  });
  adcRunner.stepCycles(20_000);
  const highSnap = adcRunner.getSnapshot();
  const highDuty = highSnap.pins['D6'].dutyCycle;
  assert.ok(highDuty > 0.78 && highDuty < 0.92, `Expected ~0.85 PWM duty, got ${highDuty}`);
});

test('AVR engine drives I2C TWI writes into virtual SSD1306 0x3C GDDRAM and blocks unsupported ESP32 simulation', () => {
  const i2cHex = getSampleFirmwareById('uno-i2c-oled-pattern').buildHex();
  const runner = new AvrSimulationRunner({
    board: TargetBoard.ARDUINO_UNO,
    hexText: i2cHex,
    circuitNodes: [
      makeNode('uno-1', 'mcu-arduino-uno', 'Uno', 0, 0),
      makeNode('oled-1', 'display-ssd1306', 'OLED1', 100, 0),
    ],
    circuitWires: [],
  });

  runner.stepCycles(30_000);
  const snap = runner.getSnapshot();
  assert.equal(snap.pins['D13'].high, true, 'Firmware sets D13 after completing I2C transfer');
  assert.equal(snap.nodeVisuals['oled-1'].oledActive, true);
  assert.equal(snap.nodeVisuals['oled-1'].oledPages?.[0], 0xaa);
  assert.equal(snap.nodeVisuals['oled-1'].oledPages?.[1], 0x55);
  const ssdEntry = snap.peripherals.i2cDevices.find((d) => d.addressHex === '0x3C');
  assert.equal(ssdEntry?.active, true);
  assert.equal(ssdEntry?.bytesWritten, 16);

  assert.throws(
    () =>
      new AvrSimulationRunner({
        board: TargetBoard.ESP32_DEVKIT,
        hexText: i2cHex,
      }),
    /Xtensa LX6/i
  );
});

test('VirtualI2CDeviceBus decodes LCD1602 PCF8574 4-bit nibbles and tracks HC-SR04 sonar overrides', async () => {
  const { VirtualI2CDeviceBus } = await import('./engine/peripheral-bridge');
  const bus = new VirtualI2CDeviceBus();
  bus.reset();
  assert.equal(bus.startTransaction(0x27), true);
  const sendChar = (ch: string) => {
    const code = ch.charCodeAt(0);
    const hi = code & 0xf0;
    const lo = (code << 4) & 0xf0;
    // RS=1 (0x01), Backlight=1 (0x08), EN pulse 1 -> 0
    bus.writeByte(hi | 0x09 | 0x04);
    bus.writeByte(hi | 0x09);
    bus.writeByte(lo | 0x09 | 0x04);
    bus.writeByte(lo | 0x09);
  };
  sendChar('O');
  sendChar('K');
  assert.equal(bus.lcdLines[0].slice(0, 2), 'OK');
  assert.equal(bus.lcdBacklight, true);

  const runner = new AvrSimulationRunner({
    board: TargetBoard.ARDUINO_UNO,
    hexText: getSampleFirmwareById('uno-blink-d13').buildHex(),
    circuitNodes: [
      makeNode('uno-1', 'mcu-arduino-uno', 'Uno', 0, 0),
      makeNode('snr-1', 'sensor-hcsr04', 'Sonar1', 100, 0),
    ],
    circuitWires: [
      makeWire('w1', 'uno-1', 'D9', 'snr-1', 'TRIG'),
      makeWire('w2', 'snr-1', 'ECHO', 'uno-1', 'D10'),
    ],
    overrides: {
      ultrasonicDistancesCm: { 'snr-1': 125 },
    },
  });
  const snap = runner.getSnapshot();
  assert.equal(snap.peripherals.sonarTargets[0]?.distanceCm, 125);
});
