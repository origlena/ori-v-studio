import test from 'node:test';
import assert from 'node:assert/strict';
import { TargetBoard } from '@/types';
import { Rp2040EmulatorAdapter } from '../adapters/rp2040-adapter';
import { encodeUf2 } from './test-firmware-builders';

// ARM Cortex-M0+ Thumb-1 instruction helpers
const movs = (rd: number, imm8: number) => 0x2000 | ((rd & 7) << 8) | (imm8 & 0xff);
const lsls = (rd: number, rm: number, imm5: number) =>
  0x0000 | ((imm5 & 31) << 6) | ((rm & 7) << 3) | (rd & 7);
const ldrLit = (rt: number, pcWordOffset: number) => 0x4800 | ((rt & 7) << 8) | (pcWordOffset & 0xff);
const strImm = (rt: number, rn: number, wordOffset: number) =>
  0x6000 | ((wordOffset & 31) << 6) | ((rn & 7) << 3) | (rt & 7);
const bSelf = () => 0xe7fe;

/**
 * Builds a real ARM Cortex-M0+ Thumb-1 image placed at 0x10000100 (standard Pico XIP post-boot2)
 * that:
 * 1. Configures GPIO25 (onboard Pico LED) FUNCSEL = 5 (SIO) at IO_BANK0 0x400140CC
 * 2. Enables GPIO25 output (SIO GPIO_OE_SET = 1 << 25) and drives it HIGH (GPIO_OUT_SET = 1 << 25)
 * 3. Enables UART0 (0x40034030 = 0x301) and transmits "RP\n" to UARTDR (0x40034000)
 * 4. Loops cleanly
 */
function buildRealRp2040FlashImage(): Uint8Array {
  const image = new Uint8Array(512).fill(0);
  const view = new DataView(image.buffer);

  // 0x000..0x0FF: 256-byte stage2 boot2 region (filled with NOPs / zeros)
  // 0x100: Application Vector Table
  const vtorOffset = 0x100;
  const resetHandlerOffset = 0x110;

  view.setUint32(vtorOffset + 0, 0x20040000, true); // Initial MSP
  view.setUint32(vtorOffset + 4, 0x10000000 + resetHandlerOffset + 1, true); // Reset_Handler (Thumb bit set)

  // Literal pool placed at 0x160 (aligned to 4 bytes):
  const litBase = 0x160;
  view.setUint32(litBase + 0x00, 0x400140cc, true); // IO_BANK0 GPIO25_CTRL
  view.setUint32(litBase + 0x04, 0xd0000000, true); // SIO_BASE
  view.setUint32(litBase + 0x08, 0x40034000, true); // UART0_BASE
  view.setUint32(litBase + 0x0c, 0x00000301, true); // UARTEN | TXE | RXE

  const pcOffsetWords = (instrOffset: number, literalOffset: number) => {
    const pcVal = (instrOffset + 4) & ~3;
    return (literalOffset - pcVal) / 4;
  };

  let cur = resetHandlerOffset;
  const emit16 = (opcode: number) => {
    view.setUint16(cur, opcode, true);
    cur += 2;
  };

  // 1. *(0x400140CC) = 5 (GPIO25 -> SIO)
  emit16(ldrLit(0, pcOffsetWords(cur, litBase + 0x00)));
  emit16(movs(1, 5));
  emit16(strImm(1, 0, 0));

  // 2. SIO->GPIO_OE_SET (offset 0x24 = 9 words) & GPIO_OUT_SET (offset 0x14 = 5 words) = (1 << 25)
  emit16(ldrLit(0, pcOffsetWords(cur, litBase + 0x04)));
  emit16(movs(1, 1));
  emit16(lsls(1, 1, 25));
  emit16(strImm(1, 0, 9)); // GPIO_OE_SET
  emit16(strImm(1, 0, 5)); // GPIO_OUT_SET

  // 3. Enable UART0 (offset 0x30 = 12 words) & emit "RP\n" to UARTDR (offset 0)
  emit16(ldrLit(0, pcOffsetWords(cur, litBase + 0x08)));
  emit16(ldrLit(1, pcOffsetWords(cur, litBase + 0x0c)));
  emit16(strImm(1, 0, 12)); // UARTCR = 0x301
  emit16(movs(1, 0x52)); // 'R'
  emit16(strImm(1, 0, 0));
  emit16(movs(1, 0x50)); // 'P'
  emit16(strImm(1, 0, 0));
  emit16(movs(1, 0x0a)); // '\n'
  emit16(strImm(1, 0, 0));

  // 4. Infinite loop
  emit16(bSelf());

  assert.ok(cur <= litBase, 'Code overflowed into literal pool');
  return image;
}

test('Tier 2 RP2040 (Raspberry Pi Pico): decodes UF2, executes ARM Cortex-M0+ Thumb-1, drives GP25 and UART0', async () => {
  const flashImg = buildRealRp2040FlashImage();
  const uf2Bytes = encodeUf2(flashImg, 0x10000000);

  const serialBytes: number[] = [];
  const adapter = new Rp2040EmulatorAdapter();
  await adapter.initialize(
    { board: TargetBoard.RASPBERRY_PI_PICO, processorId: 'rp2040' },
    { onSerialByte: (b) => serialBytes.push(b) }
  );

  const loadRes = await adapter.loadFirmware({
    format: 'uf2',
    board: TargetBoard.RASPBERRY_PI_PICO,
    fileName: 'pico_blink.uf2',
    data: uf2Bytes,
  });
  assert.equal(loadRes.ok, true, loadRes.error);
  assert.equal(loadRes.programBytesLoaded, 512);

  adapter.start();
  adapter.stepSlice(200);

  const state = adapter.getState();
  const diag = adapter.getDiagnostics();
  assert.equal(state.pins['GP25'].digitalHigh, true, 'GP25 onboard LED should be HIGH');
  assert.equal(state.builtinLedHigh, true);
  assert.equal(new TextDecoder().decode(new Uint8Array(serialBytes)), 'RP\n');
  assert.ok(diag.instructionsExecuted >= 16);
  assert.ok(diag.simulatedTimeMs > 0);

  // Verify digital input injection & ADC channel injection
  adapter.setDigitalInput('GP15', true);
  adapter.setAnalogInput('GP26', 1.65);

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
});

test('Tier 2 RP2040: rejects invalid UF2 magic and non-RP2040 family IDs cleanly', async () => {
  const adapter = new Rp2040EmulatorAdapter();
  await adapter.initialize({ board: TargetBoard.RASPBERRY_PI_PICO });

  const badUf2 = encodeUf2(buildRealRp2040FlashImage(), 0x10000000, 0xdeadbeef);
  const resBadFamily = await adapter.loadFirmware({
    format: 'uf2',
    board: TargetBoard.RASPBERRY_PI_PICO,
    fileName: 'wrong_family.uf2',
    data: badUf2,
  });
  assert.equal(resBadFamily.ok, false);
  assert.match(resBadFamily.error ?? '', /family ID/i);

  const truncated = new Uint8Array(100);
  const resTrunc = await adapter.loadFirmware({
    format: 'uf2',
    board: TargetBoard.RASPBERRY_PI_PICO,
    fileName: 'broken.uf2',
    data: truncated,
  });
  assert.equal(resTrunc.ok, false);
  adapter.dispose();
});
