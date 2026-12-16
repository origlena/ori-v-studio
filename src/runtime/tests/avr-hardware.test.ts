import test from 'node:test';
import assert from 'node:assert/strict';
import { TargetBoard } from '@/types';
import { AvrEmulatorAdapter } from '../adapters/avr-adapter';
import { encodeIntelHex, wordsToBytesLE } from './test-firmware-builders';

// AVR instruction encoders (verified against ATmega328P / ATmega2560 Instruction Set Manual)
const ldi = (r: number, k: number) => 0xe000 | ((k & 0xf0) << 4) | ((r - 16) << 4) | (k & 0x0f);
const outIo = (ioAddr: number, r: number) =>
  0xb800 | ((ioAddr & 0x30) << 5) | ((r & 0x1f) << 4) | (ioAddr & 0x0f);
const inIo = (r: number, ioAddr: number) =>
  0xb000 | ((ioAddr & 0x30) << 5) | ((r & 0x1f) << 4) | (ioAddr & 0x0f);
const sts = (dataAddr: number, r: number): [number, number] => [
  0x9200 | ((r & 0x1f) << 4),
  dataAddr & 0xffff,
];
const lds = (r: number, dataAddr: number): [number, number] => [
  0x9000 | ((r & 0x1f) << 4),
  dataAddr & 0xffff,
];
const rjmp = (relWords: number) => 0xc000 | (relWords & 0x0fff);
const jmp = (wordAddr: number): [number, number] => [0x940c, wordAddr & 0xffff];
const sei = () => 0x9478;
const reti = () => 0x9518;
const sbrc = (r: number, b: number) => 0xfc00 | ((r & 0x1f) << 4) | (b & 7);
const sbrs = (r: number, b: number) => 0xfe00 | ((r & 0x1f) << 4) | (b & 7);
const inc = (r: number) => 0x9403 | ((r & 0x1f) << 4);
const nop = () => 0x0000;

test('Tier 1 AVR (Uno R3, Nano New, Nano Old): executes real GPIO output, input read, and USART TX/RX', async () => {
  const targets: Array<{ board: TargetBoard; processorId: string }> = [
    { board: TargetBoard.ARDUINO_UNO, processorId: 'atmega328p' },
    { board: TargetBoard.ARDUINO_NANO, processorId: 'atmega328' },
    { board: TargetBoard.ARDUINO_NANO, processorId: 'atmega328old' },
  ];

  // Program:
  // - Set DDRB bit 5 (D13) as output, set PORTB bit 5 HIGH
  // - Enable USART0 TXEN | RXEN (UCSR0B = 0x18 at 0xC1)
  // - Transmit "OK\n" via UDR0 (0xC6)
  // - Loop: read PIND (IO 0x09); if bit 2 (D2) is set, set PORTB bit 5 HIGH else LOW
  //         also check UCSR0A (0xC0) bit 7 (RXC); if received, echo byte + 1 to UDR0!
  const words = [
    ldi(16, 0x20), // r16 = 0x20 (bit 5 = D13)
    outIo(0x04, 16), // DDRB = 0x20
    outIo(0x05, 16), // PORTB = 0x20 (D13 HIGH)
    ldi(17, 0x18), // r17 = TXEN | RXEN
    ...sts(0xc1, 17), // UCSR0B = 0x18
    ldi(18, 0x4f), // 'O'
    ...sts(0xc6, 18),
    ldi(18, 0x4b), // 'K'
    ...sts(0xc6, 18),
    ldi(18, 0x0a), // '\n'
    ...sts(0xc6, 18),
    // loop (word offset 14):
    inIo(19, 0x09), // r19 = PIND
    sbrc(19, 2), // skip next if D2 == 0
    rjmp(2), // jump to set_high
    ldi(20, 0x00),
    rjmp(1),
    ldi(20, 0x20), // set_high
    outIo(0x05, 20), // PORTB = r20
    // check RXC (bit 7 of UCSR0A = 0xC0):
    ...lds(21, 0xc0),
    sbrs(21, 7),
    rjmp(-11), // back to loop
    ...lds(22, 0xc6), // r22 = UDR0
    inc(22), // echo byte + 1 (e.g. 'A' -> 'B')
    ...sts(0xc6, 22),
    rjmp(-16),
  ];

  const hex = encodeIntelHex(wordsToBytesLE(words));
  const hexBytes = new TextEncoder().encode(hex);

  for (const target of targets) {
    const serialBytes: number[] = [];
    const adapter = new AvrEmulatorAdapter();
    await adapter.initialize(
      { board: target.board, processorId: target.processorId },
      {
        onSerialByte: (b) => serialBytes.push(b),
      }
    );

    const loadRes = await adapter.loadFirmware({
      format: 'ihex',
      board: target.board,
      processorId: target.processorId,
      fileName: 'firmware.hex',
      data: hexBytes,
    });
    assert.equal(loadRes.ok, true, `Failed to load HEX for ${target.processorId}`);
    assert.ok(loadRes.programBytesLoaded > 0);

    adapter.start();
    adapter.setDigitalInput('D2', true);
    adapter.stepSlice(2_000);

    const stateHigh = adapter.getState();
    assert.equal(stateHigh.pins['D13'].digitalHigh, true, `${target.processorId} D13 should be HIGH`);
    assert.equal(stateHigh.builtinLedHigh, true);
    assert.equal(new TextDecoder().decode(new Uint8Array(serialBytes)), 'OK\n');

    // Toggle input D2 LOW -> firmware clears D13
    adapter.setDigitalInput('D2', false);
    adapter.stepSlice(2_000);
    assert.equal(adapter.getState().pins['D13'].digitalHigh, false, `${target.processorId} D13 should follow D2 LOW`);

    // Send UART RX 'A' -> firmware echoes 'B'
    adapter.sendSerialBytes(new TextEncoder().encode('A'));
    adapter.stepSlice(40_000);
    assert.equal(new TextDecoder().decode(new Uint8Array(serialBytes)), 'OK\nB');

    // Verify pause/resume/reset/stop lifecycle
    adapter.pause();
    assert.equal(adapter.getState().status, 'paused');
    adapter.resume();
    assert.equal(adapter.getState().status, 'running');
    adapter.reset();
    assert.equal(adapter.getState().cyclesExecuted, 0);
    adapter.stop();
    assert.equal(adapter.getState().status, 'stopped');
    adapter.dispose();
  }
});

test('Tier 1 AVR (Uno R3): executes real Timer0 OVF interrupt and 10-bit ADC read', async () => {
  // Vector 0 (word 0x00): JMP main (word 0x24)
  // Vector 16 (word 0x20, TIMER0_OVF_vect): JMP isr (word 0x40)
  const words = new Array<number>(0x50).fill(nop());
  const [jmpMain0, jmpMain1] = jmp(0x24);
  words[0] = jmpMain0;
  words[1] = jmpMain1;
  const [jmpIsr0, jmpIsr1] = jmp(0x40);
  words[0x20] = jmpIsr0;
  words[0x21] = jmpIsr1;

  // Main at word 0x24:
  // - Set DDRB = 0xFF (IO 0x04)
  // - Enable Timer0 prescaler /1 (TCCR0B IO 0x25 = 1)
  // - Enable TOIE0 (TIMSK0 0x6E = 1)
  // - Start ADC single conversion on channel 0 (ADMUX 0x7C = 0x40 AVCC, ADCSRA 0x7A = 0xC0 ADEN|ADSC)
  // - Enable global interrupts (SEI) and loop forever
  const mainCode = [
    ldi(16, 0xff),
    outIo(0x04, 16), // DDRB = 0xFF
    ldi(16, 0x01),
    outIo(0x25, 16), // TCCR0B = 1 (clk/1)
    ...sts(0x6e, 16), // TIMSK0 = 1 (TOIE0)
    ldi(16, 0x40),
    ...sts(0x7c, 16), // ADMUX = 0x40 (AVCC ref, channel 0)
    ldi(16, 0xc0),
    ...sts(0x7a, 16), // ADCSRA = 0xC0 (ADEN | ADSC)
    sei(),
    // Wait loop: copy ADCH (0x79) -> PORTB (IO 0x05) once conversion completes, or let ISR set D8
    ...lds(17, 0x79), // r17 = ADCH
    outIo(0x05, 17),
    rjmp(-4),
  ];
  mainCode.forEach((w, idx) => {
    words[0x24 + idx] = w;
  });

  // ISR at word 0x40: set GPIOR0 (IO 0x1E) = 0xA5 and RETI
  const isrCode = [
    ldi(18, 0xa5),
    outIo(0x1e, 18), // GPIOR0 = 0xA5
    reti(),
  ];
  isrCode.forEach((w, idx) => {
    words[0x40 + idx] = w;
  });

  const hex = encodeIntelHex(wordsToBytesLE(words));
  const adapter = new AvrEmulatorAdapter();
  await adapter.initialize({ board: TargetBoard.ARDUINO_UNO });
  const res = await adapter.loadFirmware({
    format: 'ihex',
    board: TargetBoard.ARDUINO_UNO,
    fileName: 'timer_adc.hex',
    data: new TextEncoder().encode(hex),
  });
  assert.equal(res.ok, true);

  // Set A0 = 2.5V (50% of 5.0V AVCC -> 10-bit value ~512 -> ADCH = 2, bit 1 of PORTB = D9 HIGH)
  adapter.setAnalogInput('A0', 2.5);
  adapter.start();
  adapter.stepSlice(2_000);

  // Verify Timer0 OVF ISR fired and wrote GPIOR0 = 0xA5
  const cpu = (adapter as unknown as { cpu: { data: Uint8Array } }).cpu;
  assert.equal(cpu.data[0x3e], 0xa5, 'Timer0 OVF ISR should have executed and set GPIOR0=0xA5');
  // Verify ADC conversion completed: 2.5V / 5.0V * 1024 = 512 -> ADCH = 2 -> PORTB bit 1 (D9) HIGH
  assert.equal(adapter.getState().pins['D9'].digitalHigh, true, 'ADC result in ADCH should set D9 HIGH');
  adapter.dispose();
});

test('Tier 1 AVR (Arduino Mega 2560): executes 22-bit PC mode, Port B (D13), Port L (D49), Timer0 (0x2E), and USART0 (0x32)', async () => {
  // Vector 0 (word 0x00): JMP main (0x40)
  // Vector 24 (word 0x2E, ATmega2560 TIMER0_OVF_vect): JMP isr (0x60)
  const words = new Array<number>(0x70).fill(nop());
  const [jmpMain0, jmpMain1] = jmp(0x40);
  words[0] = jmpMain0;
  words[1] = jmpMain1;
  const [jmpIsr0, jmpIsr1] = jmp(0x60);
  words[0x2e] = jmpIsr0;
  words[0x2f] = jmpIsr1;

  // Main at 0x40:
  // - Mega2560 D13 is PB7 (DDRB = 0x80, PORTB = 0x80)
  // - Mega2560 D49 is PL0 (DDRL at 0x10A = 0x01, PORTL at 0x10B = 0x01)
  // - USART0 TX "M\n" via UDR0 (0xC6)
  // - Enable Timer0 OVF interrupt at vector 0x2E
  const mainCode = [
    ldi(16, 0x80),
    outIo(0x04, 16), // DDRB = 0x80 (D13)
    outIo(0x05, 16), // PORTB = 0x80
    ldi(16, 0x01),
    ...sts(0x10a, 16), // DDRL = 0x01 (D49)
    ...sts(0x10b, 16), // PORTL = 0x01
    ldi(17, 0x18),
    ...sts(0xc1, 17), // UCSR0B = TXEN | RXEN
    ldi(18, 0x4d), // 'M'
    ...sts(0xc6, 18),
    ldi(18, 0x0a), // '\n'
    ...sts(0xc6, 18),
    ldi(16, 0x01),
    outIo(0x25, 16), // TCCR0B = 1
    ...sts(0x6e, 16), // TIMSK0 = 1
    sei(),
    rjmp(-1),
  ];
  mainCode.forEach((w, idx) => {
    words[0x40 + idx] = w;
  });

  const isrCode = [ldi(19, 0x5a), outIo(0x1e, 19), reti()];
  isrCode.forEach((w, idx) => {
    words[0x60 + idx] = w;
  });

  const hex = encodeIntelHex(wordsToBytesLE(words));
  const serialBytes: number[] = [];
  const adapter = new AvrEmulatorAdapter();
  await adapter.initialize(
    { board: TargetBoard.ARDUINO_MEGA, processorId: 'atmega2560' },
    { onSerialByte: (b) => serialBytes.push(b) }
  );

  const loadRes = await adapter.loadFirmware({
    format: 'ihex',
    board: TargetBoard.ARDUINO_MEGA,
    processorId: 'atmega2560',
    fileName: 'mega.hex',
    data: new TextEncoder().encode(hex),
  });
  assert.equal(loadRes.ok, true);
  assert.equal(adapter.getDiagnostics().flashTotalBytes, 256 * 1024);

  adapter.start();
  adapter.stepSlice(2_000);

  const state = adapter.getState();
  assert.equal(state.pins['D13'].digitalHigh, true, 'Mega D13 (PB7) should be HIGH');
  assert.equal(state.pins['D49'].digitalHigh, true, 'Mega D49 (PL0) should be HIGH');
  assert.equal(state.builtinLedHigh, true);
  assert.equal(new TextDecoder().decode(new Uint8Array(serialBytes)), 'M\n');

  const cpu = (adapter as unknown as { cpu: { data: Uint8Array; pc22Bits: boolean } }).cpu;
  assert.equal(cpu.pc22Bits, true, 'Mega 2560 should enable 22-bit PC mode');
  assert.equal(cpu.data[0x3e], 0x5a, 'ATmega2560 Timer0 OVF vector 0x2E should have fired');
  adapter.dispose();
});
