import { TargetBoard } from '@/types';
import type { HardwareBoardDefinition, PinDefinition } from './board-metadata';

const PITCH = 2.54;

const V_5V_IO = {
  nominal: 5,
  min: 0,
  max: 5.5,
  maxCurrentMa: 20,
  note: '5V CMOS logic (20mA recommended, 40mA absolute max per I/O pin)',
};

const V_5V_POWER = {
  nominal: 5,
  min: 4.75,
  max: 5.25,
  maxCurrentMa: 500,
  note: 'Regulated 5V power rail',
};

const V_3V3_POWER = {
  nominal: 3.3,
  min: 3.2,
  max: 3.4,
  maxCurrentMa: 50,
  note: '3.3V onboard regulator output',
};

const V_GND = {
  nominal: 0,
  min: 0,
  max: 0,
  note: '0V common circuit ground reference',
};

// ============================================================================
// ARDUINO MEGA 2560 REV 3 (101.5 mm x 53.3 mm, ATmega2560, 5V Logic)
// ============================================================================
const MEGA_PWM_PINS = new Set([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 44, 45, 46]);

function buildMegaPins(): PinDefinition[] {
  const pins: PinDefinition[] = [];
  const topY = 2.54;
  const botY = 50.8;

  // Top header: SCL, SDA, AREF, GND_TOP, D13..D0 (18 pins)
  const topLeft: Array<{ id: string; label: string; gpio?: number; type: PinDefinition['type']; caps: PinDefinition['capabilities']; group?: string }> = [
    { id: 'SCL', label: 'SCL', gpio: 21, type: 'communication', caps: ['i2c-scl', 'digital-input', 'digital-output'], group: 'MEGA_SCL' },
    { id: 'SDA', label: 'SDA', gpio: 20, type: 'communication', caps: ['i2c-sda', 'digital-input', 'digital-output'], group: 'MEGA_SDA' },
    { id: 'AREF', label: 'AREF', type: 'reference', caps: ['aref'] },
    { id: 'GND_TOP', label: 'GND', type: 'ground', caps: ['ground'], group: 'MEGA_GND' },
  ];
  topLeft.forEach((p, idx) => {
    pins.push({
      id: p.id,
      label: p.label,
      type: p.type,
      direction: p.type === 'ground' ? 'ground' : p.type === 'reference' ? 'input' : 'bidirectional',
      gpio: p.gpio,
      headerGroup: 'digital-high',
      capabilities: p.caps,
      voltage: p.type === 'ground' ? V_GND : V_5V_IO,
      physicalPosition: { x: Number((18.0 + idx * PITCH).toFixed(2)), y: topY },
      internalGroup: p.group,
    });
  });

  for (let d = 13; d >= 0; d--) {
    const idx = 4 + (13 - d);
    const caps: PinDefinition['capabilities'] = ['digital-input', 'digital-output'];
    if (MEGA_PWM_PINS.has(d)) caps.push('pwm');
    if (d === 13) caps.push('builtin-led');
    if (d === 0) caps.push('uart-rx');
    if (d === 1) caps.push('uart-tx');
    pins.push({
      id: `D${d}`,
      label: MEGA_PWM_PINS.has(d) ? `~${d}` : String(d),
      type: d <= 1 ? 'communication' : 'digital',
      direction: 'bidirectional',
      gpio: d,
      headerGroup: d >= 8 ? 'digital-high' : 'digital-low',
      capabilities: caps,
      voltage: V_5V_IO,
      physicalPosition: { x: Number((18.0 + idx * PITCH + (d <= 7 ? 1.5 : 0)).toFixed(2)), y: topY },
    });
  }

  // Communication header D14..D21 (top right)
  for (let d = 14; d <= 21; d++) {
    const idx = 18 + (d - 14);
    const caps: PinDefinition['capabilities'] = ['digital-input', 'digital-output'];
    if (d === 14 || d === 16 || d === 18) caps.push('uart-tx');
    if (d === 15 || d === 17 || d === 19) caps.push('uart-rx');
    if (d === 20) caps.push('i2c-sda');
    if (d === 21) caps.push('i2c-scl');
    pins.push({
      id: `D${d}`,
      label: String(d),
      type: 'communication',
      direction: 'bidirectional',
      gpio: d,
      headerGroup: 'comm',
      capabilities: caps,
      voltage: V_5V_IO,
      physicalPosition: { x: Number((18.0 + idx * PITCH + 3.0).toFixed(2)), y: topY },
      internalGroup: d === 20 ? 'MEGA_SDA' : d === 21 ? 'MEGA_SCL' : undefined,
    });
  }

  // Bottom power header: RESET, 3V3, 5V, GND_1, GND_2, VIN
  const pwrDefs: Array<{ id: string; label: string; type: PinDefinition['type']; dir: PinDefinition['direction']; v: PinDefinition['voltage']; caps: PinDefinition['capabilities']; group?: string }> = [
    { id: 'RESET', label: 'RESET', type: 'reset', dir: 'input', v: V_5V_IO, caps: ['reset'] },
    { id: '3V3', label: '3V3', type: 'power', dir: 'power-source', v: V_3V3_POWER, caps: ['power-out'], group: 'MEGA_3V3' },
    { id: '5V', label: '5V', type: 'power', dir: 'power-source', v: V_5V_POWER, caps: ['power-out'], group: 'MEGA_5V' },
    { id: 'GND_1', label: 'GND', type: 'ground', dir: 'ground', v: V_GND, caps: ['ground'], group: 'MEGA_GND' },
    { id: 'GND_2', label: 'GND', type: 'ground', dir: 'ground', v: V_GND, caps: ['ground'], group: 'MEGA_GND' },
    { id: 'VIN', label: 'VIN', type: 'power', dir: 'power-sink', v: { nominal: 9, min: 7, max: 12, note: '7-12V VIN input' }, caps: ['power-in'] },
  ];
  pwrDefs.forEach((p, idx) => {
    pins.push({
      id: p.id,
      label: p.label,
      type: p.type,
      direction: p.dir,
      headerGroup: 'power',
      capabilities: p.caps,
      voltage: p.v,
      physicalPosition: { x: Number((22.0 + idx * PITCH).toFixed(2)), y: botY },
      internalGroup: p.group,
    });
  });

  // Analog inputs A0..A15 (GPIO 54..69)
  for (let a = 0; a < 16; a++) {
    pins.push({
      id: `A${a}`,
      label: `A${a}`,
      type: 'analog',
      direction: 'bidirectional',
      gpio: 54 + a,
      headerGroup: 'analog',
      capabilities: ['analog-input', 'digital-input', 'digital-output'],
      voltage: V_5V_IO,
      physicalPosition: { x: Number((40.0 + a * PITCH + (a >= 8 ? 1.5 : 0)).toFixed(2)), y: botY },
    });
  }

  // Right-edge dual-row digital pins D22..D53 (compact 2-column header along right PCB edge)
  for (let d = 22; d <= 53; d++) {
    const row = Math.floor((d - 22) / 2);
    const col = (d - 22) % 2;
    const caps: PinDefinition['capabilities'] = ['digital-input', 'digital-output'];
    if (MEGA_PWM_PINS.has(d)) caps.push('pwm');
    if (d === 50) caps.push('spi-miso');
    if (d === 51) caps.push('spi-mosi');
    if (d === 52) caps.push('spi-sck');
    if (d === 53) caps.push('spi-ss');
    pins.push({
      id: `D${d}`,
      label: MEGA_PWM_PINS.has(d) ? `~${d}` : String(d),
      type: 'digital',
      direction: 'bidirectional',
      gpio: d,
      headerGroup: 'digital-mega-ext',
      capabilities: caps,
      voltage: V_5V_IO,
      physicalPosition: {
        x: Number((93.5 + col * PITCH).toFixed(2)),
        y: Number((7.5 + row * PITCH).toFixed(2)),
      },
    });
  }

  return pins;
}

export const ARDUINO_MEGA_2560_BOARD: HardwareBoardDefinition = {
  id: 'arduino-mega-2560',
  componentId: 'mcu-arduino-mega',
  targetBoard: TargetBoard.ARDUINO_MEGA,
  kind: 'board',
  name: 'Arduino Mega 2560 R3',
  shortName: 'Mega 2560',
  variant: 'ATmega2560-16AU (54 Digital I/O, 16 Analog, 4 UART)',
  manufacturer: 'Arduino',
  category: 'Microcontrollers',
  dimensions: { width: 101.5, height: 53.3 },
  logicVoltage: 5,
  supplyVoltage: '5V USB or 7–12V DC Jack',
  pcbTheme: 'arduino-blue',
  mountingHoles: [
    { x: 14.0, y: 2.5, diameterMm: 3.2 },
    { x: 15.2, y: 50.8, diameterMm: 3.2 },
    { x: 90.2, y: 2.5, diameterMm: 3.2 },
    { x: 96.5, y: 50.8, diameterMm: 3.2 },
  ],
  pins: buildMegaPins(),
  pinAliases: {
    GND: 'GND_1',
    RX0: 'D0',
    TX0: 'D1',
    TX1: 'D18',
    RX1: 'D19',
    TX2: 'D16',
    RX2: 'D17',
    TX3: 'D14',
    RX3: 'D15',
  },
  referenceNote: 'Verified against Arduino Mega 2560 R3 schematic (ATmega2560, 256 KB Flash, 8 KB SRAM).',
};

// ============================================================================
// EXTENDED REQUIRED HARDWARE COMPONENTS
// ============================================================================
export const RGB_LED_DEF: HardwareBoardDefinition = {
  id: 'passive-rgb-led',
  componentId: 'passive-rgb-led',
  kind: 'component',
  name: 'Common-Cathode RGB LED',
  shortName: 'RGB LED',
  variant: '5mm 4-Pin Common Cathode RGB Diode',
  manufacturer: 'Generic Optoelectronics',
  category: 'Power & Passives',
  dimensions: { width: 16.0, height: 18.0 },
  logicVoltage: 3.3,
  supplyVoltage: '2.0–3.2V Vf per channel',
  pcbTheme: 'passive',
  pins: [
    { id: 'R', label: 'R', type: 'passive', direction: 'input', headerGroup: 'leads', capabilities: ['passive-terminal'], voltage: V_5V_IO, physicalPosition: { x: 4.19, y: 16.2 }, required: true },
    { id: 'GND', label: 'GND', type: 'ground', direction: 'ground', headerGroup: 'leads', capabilities: ['ground'], voltage: V_GND, physicalPosition: { x: 6.73, y: 16.2 }, required: true },
    { id: 'G', label: 'G', type: 'passive', direction: 'input', headerGroup: 'leads', capabilities: ['passive-terminal'], voltage: V_5V_IO, physicalPosition: { x: 9.27, y: 16.2 }, required: true },
    { id: 'B', label: 'B', type: 'passive', direction: 'input', headerGroup: 'leads', capabilities: ['passive-terminal'], voltage: V_5V_IO, physicalPosition: { x: 11.81, y: 16.2 }, required: true },
  ],
  pinAliases: { COM: 'GND', RED: 'R', GREEN: 'G', BLUE: 'B' },
  referenceNote: 'Common-cathode RGB LED with independent R/G/B anode pins.',
};

export const TOGGLE_SWITCH_DEF: HardwareBoardDefinition = {
  id: 'passive-toggle-switch',
  componentId: 'passive-toggle-switch',
  kind: 'component',
  name: 'SPDT Slide / Toggle Switch',
  shortName: 'Toggle SW',
  variant: 'Latching 3-Pin SPDT Switch (COM / NO / NC)',
  manufacturer: 'Generic Electromechanical',
  category: 'Power & Passives',
  dimensions: { width: 14.0, height: 12.0 },
  logicVoltage: 5,
  supplyVoltage: 'Passive up to 24V / 100mA',
  pcbTheme: 'passive',
  pins: [
    { id: 'NC', label: 'NC', type: 'passive', direction: 'passive', headerGroup: 'bot', capabilities: ['passive-terminal'], voltage: { nominal: 0, min: 0, max: 24, note: 'Normally Closed' }, physicalPosition: { x: 4.46, y: 10.0 } },
    { id: 'COM', label: 'COM', type: 'passive', direction: 'passive', headerGroup: 'bot', capabilities: ['passive-terminal'], voltage: { nominal: 0, min: 0, max: 24, note: 'Common terminal' }, physicalPosition: { x: 7.0, y: 10.0 }, required: true },
    { id: 'NO', label: 'NO', type: 'passive', direction: 'passive', headerGroup: 'bot', capabilities: ['passive-terminal'], voltage: { nominal: 0, min: 0, max: 24, note: 'Normally Open' }, physicalPosition: { x: 9.54, y: 10.0 } },
  ],
  referenceNote: 'Latching SPDT toggle switch bridging COM to NO when ON, COM to NC when OFF.',
};

export const POTENTIOMETER_DEF: HardwareBoardDefinition = {
  id: 'passive-potentiometer',
  componentId: 'passive-potentiometer',
  kind: 'component',
  name: '10kΩ Rotary Potentiometer',
  shortName: '10k Pot',
  variant: 'Linear Taper 10kΩ B10K (VCC / WIPER / GND)',
  manufacturer: 'Generic Passives',
  category: 'Power & Passives',
  dimensions: { width: 18.0, height: 18.0 },
  logicVoltage: 5,
  supplyVoltage: '0–5V Voltage Divider',
  pcbTheme: 'passive',
  pins: [
    { id: 'VCC', label: 'VCC', type: 'power', direction: 'power-sink', headerGroup: 'bot', capabilities: ['power-in'], voltage: { nominal: 5, min: 1.8, max: 5.5, note: 'Top of resistive track' }, physicalPosition: { x: 6.46, y: 16.0 }, required: true },
    { id: 'WIPER', label: 'SIG', type: 'analog', direction: 'output', headerGroup: 'bot', capabilities: ['analog-input'], voltage: V_5V_IO, physicalPosition: { x: 9.0, y: 16.0 }, required: true },
    { id: 'GND', label: 'GND', type: 'ground', direction: 'ground', headerGroup: 'bot', capabilities: ['ground'], voltage: V_GND, physicalPosition: { x: 11.54, y: 16.0 }, required: true },
  ],
  pinAliases: { SIG: 'WIPER', OUT: 'WIPER' },
  referenceNote: 'Outputs analog voltage proportional to wiper rotation (0..100%).',
};

export const BUZZER_DEF: HardwareBoardDefinition = {
  id: 'actuator-buzzer',
  componentId: 'actuator-buzzer',
  kind: 'component',
  name: 'Piezo Sounder / Buzzer',
  shortName: 'Buzzer',
  variant: '12mm Passive Piezo Buzzer (5V Tone)',
  manufacturer: 'Generic Acoustics',
  category: 'Actuators',
  dimensions: { width: 15.0, height: 15.0 },
  logicVoltage: 5,
  supplyVoltage: '3.3V–5V Square Wave / PWM',
  pcbTheme: 'passive',
  pins: [
    { id: 'POS', label: '+', type: 'digital', direction: 'input', headerGroup: 'leads', capabilities: ['digital-input', 'pwm'], voltage: V_5V_IO, physicalPosition: { x: 4.96, y: 13.0 }, required: true },
    { id: 'NEG', label: '-', type: 'ground', direction: 'ground', headerGroup: 'leads', capabilities: ['ground'], voltage: V_GND, physicalPosition: { x: 10.04, y: 13.0 }, required: true },
  ],
  pinAliases: { '+': 'POS', '-': 'NEG', GND: 'NEG', SIG: 'POS' },
  referenceNote: 'Estimates acoustic tone frequency from digital toggle / PWM rate.',
};

export const DC_MOTOR_DEF: HardwareBoardDefinition = {
  id: 'actuator-dc-motor',
  componentId: 'actuator-dc-motor',
  kind: 'component',
  name: 'Brushed DC Hobby Motor',
  shortName: 'DC Motor',
  variant: '3–6V Miniature Geared DC Motor',
  manufacturer: 'Generic Actuators',
  category: 'Actuators',
  dimensions: { width: 24.0, height: 16.0 },
  logicVoltage: 5,
  supplyVoltage: '3V–6V DC',
  pcbTheme: 'passive',
  pins: [
    { id: 'POS', label: 'M+', type: 'passive', direction: 'input', headerGroup: 'leads', capabilities: ['passive-terminal'], voltage: { nominal: 5, min: 0, max: 12, note: 'Positive terminal' }, physicalPosition: { x: 21.5, y: 5.5 }, required: true },
    { id: 'NEG', label: 'M-', type: 'passive', direction: 'input', headerGroup: 'leads', capabilities: ['passive-terminal'], voltage: { nominal: 0, min: 0, max: 12, note: 'Negative terminal' }, physicalPosition: { x: 21.5, y: 10.5 }, required: true },
  ],
  pinAliases: { '+': 'POS', '-': 'NEG' },
  referenceNote: 'Basic DC motor approximating CW/CCW direction and PWM duty speed.',
};

export const LCD1602_DEF: HardwareBoardDefinition = {
  id: 'display-lcd1602',
  componentId: 'display-lcd1602',
  kind: 'component',
  name: 'LCD 16×2 Character Display',
  shortName: 'LCD 16x2',
  variant: 'HD44780 16×2 Parallel 4-Bit Interface',
  manufacturer: 'Generic Optoelectronics',
  category: 'Displays',
  dimensions: { width: 80.0, height: 36.0 },
  logicVoltage: 5,
  supplyVoltage: '5V DC (4-bit RS/E/D4–D7)',
  pcbTheme: 'pico-green',
  pins: [
    { id: 'VSS', label: 'VSS', type: 'ground', direction: 'ground', headerGroup: 'top', capabilities: ['ground'], voltage: V_GND, physicalPosition: { x: 8.0, y: 2.2 }, required: true },
    { id: 'VDD', label: 'VDD', type: 'power', direction: 'power-sink', headerGroup: 'top', capabilities: ['power-in'], voltage: V_5V_POWER, physicalPosition: { x: 8.0 + PITCH * 1, y: 2.2 }, required: true },
    { id: 'V0', label: 'V0', type: 'analog', direction: 'input', headerGroup: 'top', capabilities: ['passive-terminal'], voltage: V_5V_IO, physicalPosition: { x: 8.0 + PITCH * 2, y: 2.2 } },
    { id: 'RS', label: 'RS', type: 'digital', direction: 'input', headerGroup: 'top', capabilities: ['digital-input'], voltage: V_5V_IO, physicalPosition: { x: 8.0 + PITCH * 3, y: 2.2 }, required: true },
    { id: 'RW', label: 'RW', type: 'digital', direction: 'input', headerGroup: 'top', capabilities: ['digital-input'], voltage: V_5V_IO, physicalPosition: { x: 8.0 + PITCH * 4, y: 2.2 } },
    { id: 'E', label: 'E', type: 'digital', direction: 'input', headerGroup: 'top', capabilities: ['digital-input'], voltage: V_5V_IO, physicalPosition: { x: 8.0 + PITCH * 5, y: 2.2 }, required: true },
    { id: 'D4', label: 'D4', type: 'digital', direction: 'input', headerGroup: 'top', capabilities: ['digital-input'], voltage: V_5V_IO, physicalPosition: { x: 8.0 + PITCH * 6, y: 2.2 }, required: true },
    { id: 'D5', label: 'D5', type: 'digital', direction: 'input', headerGroup: 'top', capabilities: ['digital-input'], voltage: V_5V_IO, physicalPosition: { x: 8.0 + PITCH * 7, y: 2.2 }, required: true },
    { id: 'D6', label: 'D6', type: 'digital', direction: 'input', headerGroup: 'top', capabilities: ['digital-input'], voltage: V_5V_IO, physicalPosition: { x: 8.0 + PITCH * 8, y: 2.2 }, required: true },
    { id: 'D7', label: 'D7', type: 'digital', direction: 'input', headerGroup: 'top', capabilities: ['digital-input'], voltage: V_5V_IO, physicalPosition: { x: 8.0 + PITCH * 9, y: 2.2 }, required: true },
  ],
  pinAliases: { GND: 'VSS', VCC: 'VDD' },
  referenceNote: 'HD44780 16×2 LCD decoding 4-bit LiquidCrystal writes into live display lines.',
};

export const LCD1602_I2C_DEF: HardwareBoardDefinition = {
  id: 'display-lcd1602-i2c',
  componentId: 'display-lcd1602-i2c',
  kind: 'component',
  name: 'I2C LCD 16×2 Display',
  shortName: 'I2C LCD',
  variant: 'HD44780 + PCF8574 I2C Backpack (0x27)',
  manufacturer: 'Generic Optoelectronics',
  category: 'Displays',
  dimensions: { width: 80.0, height: 36.0 },
  logicVoltage: 5,
  supplyVoltage: '5V DC · I2C 0x27',
  pcbTheme: 'module-blue',
  pins: [
    { id: 'GND', label: 'GND', type: 'ground', direction: 'ground', headerGroup: 'left', capabilities: ['ground'], voltage: V_GND, physicalPosition: { x: 2.2, y: 12.0 }, required: true },
    { id: 'VCC', label: 'VCC', type: 'power', direction: 'power-sink', headerGroup: 'left', capabilities: ['power-in'], voltage: V_5V_POWER, physicalPosition: { x: 2.2, y: 14.54 }, required: true },
    { id: 'SDA', label: 'SDA', type: 'communication', direction: 'bidirectional', headerGroup: 'left', capabilities: ['i2c-sda'], voltage: V_5V_IO, physicalPosition: { x: 2.2, y: 17.08 }, required: true },
    { id: 'SCL', label: 'SCL', type: 'communication', direction: 'input', headerGroup: 'left', capabilities: ['i2c-scl'], voltage: V_5V_IO, physicalPosition: { x: 2.2, y: 19.62 }, required: true },
  ],
  referenceNote: 'I2C 16×2 LCD module (PCF8574 backpack at address 0x27).',
};

export const PIR_DIGITAL_DEF: HardwareBoardDefinition = {
  id: 'sensor-pir-digital',
  componentId: 'sensor-pir-digital',
  kind: 'component',
  name: 'HC-SR501 PIR Motion Sensor',
  shortName: 'PIR Sensor',
  variant: 'Digital Pyroelectric Infrared Sensor (3.3V Output)',
  manufacturer: 'Generic Sensors',
  category: 'Sensors',
  dimensions: { width: 32.0, height: 24.0 },
  logicVoltage: 3.3,
  supplyVoltage: '5V DC (3.3V Digital OUT)',
  pcbTheme: 'pico-green',
  pins: [
    { id: 'VCC', label: 'VCC', type: 'power', direction: 'power-sink', headerGroup: 'bottom', capabilities: ['power-in'], voltage: { nominal: 5, min: 4.5, max: 12, note: '5V power input' }, physicalPosition: { x: 13.46, y: 22.0 }, required: true },
    { id: 'OUT', label: 'OUT', type: 'digital', direction: 'output', headerGroup: 'bottom', capabilities: ['digital-output'], voltage: { nominal: 3.3, min: 0, max: 3.6, note: '3.3V active-HIGH motion pulse' }, physicalPosition: { x: 16.0, y: 22.0 }, required: true },
    { id: 'GND', label: 'GND', type: 'ground', direction: 'ground', headerGroup: 'bottom', capabilities: ['ground'], voltage: V_GND, physicalPosition: { x: 18.54, y: 22.0 }, required: true },
  ],
  referenceNote: 'Digital motion sensor driving HIGH/LOW on OUT when toggled interactively.',
};

export const LDR_ANALOG_DEF: HardwareBoardDefinition = {
  id: 'sensor-ldr-analog',
  componentId: 'sensor-ldr-analog',
  kind: 'component',
  name: 'Analog Light Sensor (LDR Module)',
  shortName: 'LDR Analog',
  variant: 'Photoresistor Divider Breakout (AO)',
  manufacturer: 'Generic Sensors',
  category: 'Sensors',
  dimensions: { width: 22.0, height: 14.0 },
  logicVoltage: 5,
  supplyVoltage: '3.3V–5V DC',
  pcbTheme: 'module-blue',
  pins: [
    { id: 'VCC', label: 'VCC', type: 'power', direction: 'power-sink', headerGroup: 'right', capabilities: ['power-in'], voltage: { nominal: 5, min: 3.0, max: 5.5, note: '3.3V-5V supply' }, physicalPosition: { x: 20.0, y: 4.46 }, required: true },
    { id: 'GND', label: 'GND', type: 'ground', direction: 'ground', headerGroup: 'right', capabilities: ['ground'], voltage: V_GND, physicalPosition: { x: 20.0, y: 7.0 }, required: true },
    { id: 'AO', label: 'AO', type: 'analog', direction: 'output', headerGroup: 'right', capabilities: ['analog-input'], voltage: V_5V_IO, physicalPosition: { x: 20.0, y: 9.54 }, required: true },
  ],
  referenceNote: 'Analog optical sensor outputting 0..VCC proportional to simulated light level.',
};

export const POWER_SUPPLY_RAIL_DEF: HardwareBoardDefinition = {
  id: 'power-supply-rail',
  componentId: 'power-supply-rail',
  kind: 'component',
  name: 'Virtual Bench Power Supply',
  shortName: 'DC Supply',
  variant: 'Adjustable Regulated DC Source (1.8V–12V)',
  manufacturer: 'ORI V Bench',
  category: 'Power & Passives',
  dimensions: { width: 26.0, height: 18.0 },
  logicVoltage: 5,
  supplyVoltage: '1.8V–12V Adjustable',
  pcbTheme: 'esp32-dark',
  pins: [
    { id: 'VOUT', label: 'V+', type: 'power', direction: 'power-source', headerGroup: 'right', capabilities: ['power-out'], voltage: V_5V_POWER, physicalPosition: { x: 24.0, y: 6.5 }, required: true },
    { id: 'GND', label: 'GND', type: 'ground', direction: 'ground', headerGroup: 'right', capabilities: ['ground'], voltage: V_GND, physicalPosition: { x: 24.0, y: 11.5 }, required: true },
  ],
  referenceNote: 'Virtual bench power rail with interactive voltage and output enable toggle.',
};

export const EXTENDED_HARDWARE_DEFINITIONS: HardwareBoardDefinition[] = [
  ARDUINO_MEGA_2560_BOARD,
  RGB_LED_DEF,
  TOGGLE_SWITCH_DEF,
  POTENTIOMETER_DEF,
  BUZZER_DEF,
  DC_MOTOR_DEF,
  LCD1602_DEF,
  LCD1602_I2C_DEF,
  PIR_DIGITAL_DEF,
  LDR_ANALOG_DEF,
  POWER_SUPPLY_RAIL_DEF,
];
