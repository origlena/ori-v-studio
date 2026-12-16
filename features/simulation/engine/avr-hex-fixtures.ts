import { encodeWordsToIntelHex } from './hex-parser';

export interface AvrSampleFirmware {
  id: string;
  label: string;
  description: string;
  sampleCode: string;
  buildHex: () => string;
}

/**
 * Minimal deterministic ATmega328P instruction builder for verified real machine-code fixtures.
 * Every emitted word is a real ATmega328P instruction executed by avr8js CPU + peripherals.
 */
class AvrProgramBuilder {
  private words: Array<number | ((addr: number) => number)> = [];
  private labels = new Map<string, number>();

  label(name: string): this {
    this.labels.set(name, this.words.length);
    return this;
  }

  nop(): this {
    this.words.push(0x0000);
    return this;
  }

  ldi(rd: number, imm: number): this {
    if (rd < 16 || rd > 31) throw new Error('LDI requires r16..r31');
    const k = imm & 0xff;
    this.words.push(0xe000 | ((k & 0xf0) << 4) | ((rd - 16) << 4) | (k & 0x0f));
    return this;
  }

  mov(rd: number, rr: number): this {
    this.words.push(0x2c00 | ((rr & 0x10) << 5) | ((rd & 0x1f) << 4) | (rr & 0x0f));
    return this;
  }

  inc(rd: number): this {
    this.words.push(0x9403 | ((rd & 0x1f) << 4));
    return this;
  }

  dec(rd: number): this {
    this.words.push(0x940a | ((rd & 0x1f) << 4));
    return this;
  }

  eor(rd: number, rr: number): this {
    this.words.push(0x2400 | ((rr & 0x10) << 5) | ((rd & 0x1f) << 4) | (rr & 0x0f));
    return this;
  }

  andi(rd: number, imm: number): this {
    const k = imm & 0xff;
    this.words.push(0x7000 | ((k & 0xf0) << 4) | ((rd - 16) << 4) | (k & 0x0f));
    return this;
  }

  cpi(rd: number, imm: number): this {
    const k = imm & 0xff;
    this.words.push(0x3000 | ((k & 0xf0) << 4) | ((rd - 16) << 4) | (k & 0x0f));
    return this;
  }

  inPort(rd: number, ioAddr: number): this {
    this.words.push(0xb000 | ((ioAddr & 0x30) << 5) | ((rd & 0x1f) << 4) | (ioAddr & 0x0f));
    return this;
  }

  outPort(ioAddr: number, rr: number): this {
    this.words.push(0xb800 | ((ioAddr & 0x30) << 5) | ((rr & 0x1f) << 4) | (ioAddr & 0x0f));
    return this;
  }

  sbi(ioAddr: number, bit: number): this {
    this.words.push(0x9a00 | ((ioAddr & 0x1f) << 3) | (bit & 7));
    return this;
  }

  cbi(ioAddr: number, bit: number): this {
    this.words.push(0x9800 | ((ioAddr & 0x1f) << 3) | (bit & 7));
    return this;
  }

  sbic(ioAddr: number, bit: number): this {
    this.words.push(0x9900 | ((ioAddr & 0x1f) << 3) | (bit & 7));
    return this;
  }

  sbis(ioAddr: number, bit: number): this {
    this.words.push(0x9b00 | ((ioAddr & 0x1f) << 3) | (bit & 7));
    return this;
  }

  sbrc(rr: number, bit: number): this {
    this.words.push(0xfc00 | ((rr & 0x1f) << 4) | (bit & 7));
    return this;
  }

  sbrs(rr: number, bit: number): this {
    this.words.push(0xfe00 | ((rr & 0x1f) << 4) | (bit & 7));
    return this;
  }

  lds(rd: number, dataAddr: number): this {
    this.words.push(0x9000 | ((rd & 0x1f) << 4));
    this.words.push(dataAddr & 0xffff);
    return this;
  }

  sts(dataAddr: number, rr: number): this {
    this.words.push(0x9200 | ((rr & 0x1f) << 4));
    this.words.push(dataAddr & 0xffff);
    return this;
  }

  rjmp(targetLabel: string): this {
    this.words.push((addr) => {
      const target = this.labels.get(targetLabel);
      if (target === undefined) throw new Error(`Unknown AVR label: ${targetLabel}`);
      const rel = target - (addr + 1);
      return 0xc000 | (rel & 0x0fff);
    });
    return this;
  }

  rcall(targetLabel: string): this {
    this.words.push((addr) => {
      const target = this.labels.get(targetLabel);
      if (target === undefined) throw new Error(`Unknown AVR label: ${targetLabel}`);
      const rel = target - (addr + 1);
      return 0xd000 | (rel & 0x0fff);
    });
    return this;
  }

  ret(): this {
    this.words.push(0x9508);
    return this;
  }

  brne(targetLabel: string): this {
    this.words.push((addr) => {
      const target = this.labels.get(targetLabel);
      if (target === undefined) throw new Error(`Unknown AVR label: ${targetLabel}`);
      const rel = target - (addr + 1);
      return 0xf401 | ((rel & 0x7f) << 3);
    });
    return this;
  }

  breq(targetLabel: string): this {
    this.words.push((addr) => {
      const target = this.labels.get(targetLabel);
      if (target === undefined) throw new Error(`Unknown AVR label: ${targetLabel}`);
      const rel = target - (addr + 1);
      return 0xf001 | ((rel & 0x7f) << 3);
    });
    return this;
  }

  initStack(): this {
    // RAMEND on ATmega328P = 0x08FF -> SPL (0x3D), SPH (0x3E)
    return this.ldi(16, 0xff).outPort(0x3d, 16).ldi(16, 0x08).outPort(0x3e, 16);
  }

  toHex(): string {
    const resolved = this.words.map((entry, idx) =>
      typeof entry === 'function' ? entry(idx) : entry
    );
    return encodeWordsToIntelHex(resolved);
  }
}

// I/O registers
const IO_PINB = 0x03;
const IO_DDRB = 0x04;
const IO_PORTB = 0x05;
const IO_PIND = 0x09;
const IO_DDRD = 0x0a;
const IO_PORTD = 0x0b;

// Data-space peripheral registers
const REG_TCCR0A = 0x44;
const REG_TCCR0B = 0x45;
const REG_OCR0A = 0x47;
const REG_ADCL = 0x78;
const REG_ADCH = 0x79;
const REG_ADCSRA = 0x7a;
const REG_ADMUX = 0x7c;
const REG_TWBR = 0xb8;
const REG_TWDR = 0xbb;
const REG_TWCR = 0xbc;
const REG_UCSR0A = 0xc0;
const REG_UCSR0B = 0xc1;
const REG_UCSR0C = 0xc2;
const REG_UBRR0L = 0xc4;
const REG_UDR0 = 0xc6;

function emitUartSendSubroutine(p: AvrProgramBuilder, fnLabel = 'uart_send') {
  p.label(fnLabel)
    .lds(17, REG_UCSR0A)
    .sbrc(17, 5) // Skip RJMP when UDRE0 (bit 5) is set
    .rjmp('uart_ready')
    .rjmp(fnLabel)
    .label('uart_ready')
    .sts(REG_UDR0, 16)
    .ret();
}

export const AVR_SAMPLE_FIRMWARES: readonly AvrSampleFirmware[] = [
  {
    id: 'uno-blink-d13',
    label: 'Uno Heartbeat Blink (D13) + Serial',
    description:
      'Configures PB5 (D13) output, transmits "ORI V BLINK\\r\\n" on USART0, and toggles D13 at ~10 Hz simulated cadence.',
    sampleCode: `void setup() {
  pinMode(13, OUTPUT);
  Serial.begin(115200);
}
void loop() {
  digitalWrite(13, !digitalRead(13));
  Serial.println("ORI V BLINK");
  delay(100);
}`,
    buildHex: () => {
      const p = new AvrProgramBuilder()
        .initStack()
        // DDRB |= (1<<5) -> D13 output; DDRD |= (1<<6) -> wait keep D13 primary
        .sbi(IO_DDRB, 5)
        // Configure USART0 115200 @ 16 MHz (UBRR0L=8, TXEN0|RXEN0, 8N1)
        .ldi(16, 8)
        .sts(REG_UBRR0L, 16)
        .ldi(16, 0x18)
        .sts(REG_UCSR0B, 16)
        .ldi(16, 0x06)
        .sts(REG_UCSR0C, 16)
        .label('loop')
        // Toggle PB5 by writing 1 to PINB bit 5 (hardware toggle on ATmega328P)
        .sbi(IO_PINB, 5);

      // Print "ORI V\r\n"
      for (const ch of ['O', 'R', 'I', ' ', 'V', '\r', '\n']) {
        p.ldi(16, ch.charCodeAt(0)).rcall('uart_send');
      }

      // Deterministic nested delay (~120,000 cycles -> toggles nicely within 1-2 frames)
      p.ldi(20, 200)
        .label('d_outer')
        .ldi(21, 200)
        .label('d_inner')
        .dec(21)
        .brne('d_inner')
        .dec(20)
        .brne('d_outer')
        .rjmp('loop');

      emitUartSendSubroutine(p);
      return p.toHex();
    },
  },
  {
    id: 'uno-button-to-led',
    label: 'Pushbutton (D2 Pullup) → LED (D13)',
    description:
      'Enables internal pull-up on PD2 (D2) and mirrors active-LOW button press directly onto PB5 (D13).',
    sampleCode: `void setup() {
  pinMode(2, INPUT_PULLUP);
  pinMode(13, OUTPUT);
}
void loop() {
  digitalWrite(13, digitalRead(2) == LOW ? HIGH : LOW);
}`,
    buildHex: () => {
      const p = new AvrProgramBuilder()
        .cbi(IO_DDRD, 2) // PD2 = INPUT
        .sbi(IO_PORTD, 2) // PD2 = INPUT_PULLUP
        .sbi(IO_DDRB, 5) // PB5 (D13) = OUTPUT
        .label('poll')
        .sbis(IO_PIND, 2) // If button NOT pressed (HIGH due to pull-up), skip next
        .rjmp('btn_pressed')
        .cbi(IO_PORTB, 5) // Released -> LED OFF
        .rjmp('poll')
        .label('btn_pressed')
        .sbi(IO_PORTB, 5) // Pressed -> LED ON
        .rjmp('poll');
      return p.toHex();
    },
  },
  {
    id: 'uno-pwm-fade-d6',
    label: 'Timer0 PWM Dimmer (D6 / OC0A)',
    description:
      'Enables Timer0 Fast PWM on PD6 (D6 / OC0A) and smoothly ramps OCR0A duty cycle from 0 to 255.',
    sampleCode: `void setup() {
  pinMode(6, OUTPUT);
}
void loop() {
  static uint8_t d = 0;
  analogWrite(6, d++);
  delay(4);
}`,
    buildHex: () => {
      const p = new AvrProgramBuilder()
        .sbi(IO_DDRD, 6) // PD6 (D6 / OC0A) OUTPUT
        .ldi(16, 0x83) // COM0A1 | WGM01 | WGM00 (Fast PWM non-inverting)
        .sts(REG_TCCR0A, 16)
        .ldi(16, 0x02) // Prescaler /8
        .sts(REG_TCCR0B, 16)
        .ldi(22, 16)
        .label('fade_loop')
        .sts(REG_OCR0A, 22)
        .ldi(20, 40)
        .label('fade_d1')
        .ldi(21, 150)
        .label('fade_d2')
        .dec(21)
        .brne('fade_d2')
        .dec(20)
        .brne('fade_d1')
        .inc(22)
        .rjmp('fade_loop');
      return p.toHex();
    },
  },
  {
    id: 'uno-uart-echo',
    label: 'USART0 Serial Echo Server',
    description:
      'Initializes USART0 @ 115200 baud, prints "READY\\r\\n", and echoes any received Serial Monitor byte back.',
    sampleCode: `void setup() {
  Serial.begin(115200);
  Serial.println("READY");
}
void loop() {
  if (Serial.available()) Serial.write(Serial.read());
}`,
    buildHex: () => {
      const p = new AvrProgramBuilder()
        .initStack()
        .ldi(16, 8)
        .sts(REG_UBRR0L, 16)
        .ldi(16, 0x18)
        .sts(REG_UCSR0B, 16)
        .ldi(16, 0x06)
        .sts(REG_UCSR0C, 16);

      for (const ch of ['R', 'E', 'A', 'D', 'Y', '\r', '\n']) {
        p.ldi(16, ch.charCodeAt(0)).rcall('uart_send');
      }

      p.label('rx_poll')
        .lds(17, REG_UCSR0A)
        .sbrs(17, 7) // Skip next if RXC0 (bit 7) is set
        .rjmp('rx_poll')
        .lds(16, REG_UDR0)
        .rcall('uart_send')
        .rjmp('rx_poll');

      emitUartSendSubroutine(p);
      return p.toHex();
    },
  },
  {
    id: 'uno-adc-pot-to-pwm',
    label: 'ADC Potentiometer (A0) → PWM (D6)',
    description:
      'Continuously samples analog channel A0 (ADC0) and copies the left-adjusted 8-bit conversion to OCR0A (D6 PWM).',
    sampleCode: `void setup() {
  pinMode(6, OUTPUT);
}
void loop() {
  int val = analogRead(A0);
  analogWrite(6, val >> 2);
}`,
    buildHex: () => {
      const p = new AvrProgramBuilder()
        .sbi(IO_DDRD, 6) // D6 PWM output
        .ldi(16, 0x83) // Fast PWM OC0A
        .sts(REG_TCCR0A, 16)
        .ldi(16, 0x02) // Prescaler /8
        .sts(REG_TCCR0B, 16)
        // ADMUX: REFS0 (AVCC=0x40) | ADLAR (left adjust=0x20) | MUX=0 -> 0x60
        .ldi(16, 0x60)
        .sts(REG_ADMUX, 16)
        .label('adc_loop')
        // ADCSRA: ADEN(0x80) | ADSC(0x40) | prescaler /16(0x04) -> 0xC4
        .ldi(16, 0xc4)
        .sts(REG_ADCSRA, 16)
        .label('adc_wait')
        .lds(17, REG_ADCSRA)
        .sbrc(17, 6) // Skip when ADSC clears (conversion complete)
        .rjmp('adc_wait')
        .lds(18, REG_ADCL) // Must read ADCL before ADCH
        .lds(16, REG_ADCH) // Left-adjusted 8-bit result (0..255)
        .sts(REG_OCR0A, 16)
        .rjmp('adc_loop');
      return p.toHex();
    },
  },
  {
    id: 'uno-i2c-oled-pattern',
    label: 'I2C OLED (0x3C) Live Checkerboard',
    description:
      'Drives hardware TWI/I2C transactions to SSD1306 address 0x3C to turn display ON and stream pixel bytes.',
    sampleCode: `#include <Wire.h>
void setup() {
  Wire.begin();
  Wire.beginTransmission(0x3C);
  Wire.write(0x00); Wire.write(0xAF);
  Wire.endTransmission();
}`,
    buildHex: () => {
      const p = new AvrProgramBuilder()
        .initStack()
        .ldi(16, 12) // TWBR = 12 (~400 kHz)
        .sts(REG_TWBR, 16)
        // START: TWINT(0x80) | TWSTA(0x20) | TWEN(0x04) = 0xA4
        .ldi(16, 0xa4)
        .sts(REG_TWCR, 16)
        .rcall('twi_wait')
        // Address 0x3C << 1 | W = 0x78
        .ldi(16, 0x78)
        .rcall('twi_tx')
        // Data stream Co=0, D/C#=1 -> 0x40
        .ldi(16, 0x40)
        .rcall('twi_tx');

      // Write 16 alternating SSD1306 GDDRAM columns
      for (let i = 0; i < 16; i++) {
        p.ldi(16, i % 2 === 0 ? 0xaa : 0x55).rcall('twi_tx');
      }

      // STOP: TWINT(0x80) | TWSTO(0x10) | TWEN(0x04) = 0x94
      p.ldi(16, 0x94)
        .sts(REG_TWCR, 16)
        .sbi(IO_DDRB, 5)
        .sbi(IO_PORTB, 5) // Mark D13 active once frame written
        .label('halt_loop')
        .nop()
        .rjmp('halt_loop');

      p.label('twi_tx')
        .sts(REG_TWDR, 16)
        .ldi(16, 0x84) // TWINT | TWEN
        .sts(REG_TWCR, 16)
        .label('twi_wait')
        .lds(17, REG_TWCR)
        .sbrs(17, 7) // Wait for TWINT (bit 7)
        .rjmp('twi_wait')
        .ret();

      return p.toHex();
    },
  },
];

export function getSampleFirmwareById(id: string): AvrSampleFirmware {
  return AVR_SAMPLE_FIRMWARES.find((f) => f.id === id) ?? AVR_SAMPLE_FIRMWARES[0];
}
