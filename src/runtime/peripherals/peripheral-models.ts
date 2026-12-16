import type { InteractiveInputSpec } from './peripheral-types';

/**
 * Interactive user-controllable inputs supported per component catalog ID.
 */
export const COMPONENT_INTERACTIVE_INPUTS: Record<string, InteractiveInputSpec[]> = {
  'passive-pushbutton': [
    {
      key: 'pressed',
      label: 'Hold Button',
      kind: 'momentary',
      defaultValue: false,
    },
  ],
  'passive-toggle-switch': [
    {
      key: 'closed',
      label: 'Switch Closed (ON)',
      kind: 'boolean',
      defaultValue: false,
    },
  ],
  'passive-potentiometer': [
    {
      key: 'position',
      label: 'Wiper Position',
      kind: 'range',
      min: 0,
      max: 100,
      step: 1,
      unit: '%',
      defaultValue: 50,
    },
  ],
  'sensor-hcsr04': [
    {
      key: 'distanceCm',
      label: 'Target Distance',
      kind: 'range',
      min: 2,
      max: 400,
      step: 1,
      unit: 'cm',
      defaultValue: 42,
    },
  ],
  'sensor-pir-digital': [
    {
      key: 'motionDetected',
      label: 'Motion Detected',
      kind: 'boolean',
      defaultValue: false,
    },
  ],
  'sensor-ldr-analog': [
    {
      key: 'lightPct',
      label: 'Ambient Light',
      kind: 'range',
      min: 0,
      max: 100,
      step: 1,
      unit: '%',
      defaultValue: 65,
    },
  ],
  'sensor-bme280': [
    {
      key: 'temperatureC',
      label: 'Temperature',
      kind: 'range',
      min: -20,
      max: 60,
      step: 0.5,
      unit: '°C',
      defaultValue: 24.5,
    },
    {
      key: 'humidityPct',
      label: 'Humidity',
      kind: 'range',
      min: 0,
      max: 100,
      step: 1,
      unit: '%',
      defaultValue: 48,
    },
  ],
  'power-supply-rail': [
    {
      key: 'enabled',
      label: 'Bench Power Output',
      kind: 'boolean',
      defaultValue: true,
    },
    {
      key: 'voltage',
      label: 'Supply Voltage',
      kind: 'range',
      min: 1.8,
      max: 12,
      step: 0.1,
      unit: 'V',
      defaultValue: 5.0,
    },
  ],
};

export function getInteractiveInputsForComponent(componentId: string): InteractiveInputSpec[] {
  return COMPONENT_INTERACTIVE_INPUTS[componentId] ?? [];
}

/**
 * Stateful HD44780 16x2 parallel LCD nibble/byte decoder for 4-bit Arduino LiquidCrystal wiring.
 */
export class Hd44780LcdModel {
  private ddram = new Uint8Array(80).fill(0x20);
  private cursor = 0;
  private prevE = false;
  private highNibble: number | null = null;
  private initialized4Bit = false;

  reset(): void {
    this.ddram.fill(0x20);
    this.cursor = 0;
    this.prevE = false;
    this.highNibble = null;
    this.initialized4Bit = false;
  }

  samplePins(rsHigh: boolean, eHigh: boolean, d4: boolean, d5: boolean, d6: boolean, d7: boolean): void {
    // Capture nibble on falling edge of E (standard HD44780 bus timing)
    const fallingEdge = this.prevE && !eHigh;
    this.prevE = eHigh;
    if (!fallingEdge) return;

    const nibble = (d4 ? 1 : 0) | (d5 ? 2 : 0) | (d6 ? 4 : 0) | (d7 ? 8 : 0);

    if (!this.initialized4Bit) {
      if (nibble === 0x02 && !rsHigh) {
        this.initialized4Bit = true;
        this.highNibble = null;
      }
      return;
    }

    if (this.highNibble === null) {
      this.highNibble = nibble;
      return;
    }

    const byte = ((this.highNibble << 4) | nibble) & 0xff;
    this.highNibble = null;

    if (!rsHigh) {
      // Command
      if (byte === 0x01) {
        this.ddram.fill(0x20);
        this.cursor = 0;
      } else if (byte === 0x02) {
        this.cursor = 0;
      } else if (byte & 0x80) {
        const addr = byte & 0x7f;
        // Row 0: 0x00..0x0F, Row 1: 0x40..0x4F
        if (addr >= 0x40 && addr < 0x68) {
          this.cursor = 16 + (addr - 0x40);
        } else {
          this.cursor = addr % 16;
        }
      }
    } else {
      // Character data
      if (this.cursor >= 0 && this.cursor < 32) {
        this.ddram[this.cursor] = byte >= 0x20 && byte <= 0x7e ? byte : 0x20;
        this.cursor = (this.cursor + 1) % 32;
      }
    }
  }

  getLines(): [string, string] {
    const decode = (start: number) =>
      String.fromCharCode(...Array.from(this.ddram.subarray(start, start + 16)));
    return [decode(0), decode(16)];
  }
}
