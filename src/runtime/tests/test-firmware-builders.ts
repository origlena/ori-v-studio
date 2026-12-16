/**
 * Deterministic real binary encoders for AVR Intel HEX and RP2040 UF2 firmware images
 * used to verify genuine CPU instruction execution in hardware tests.
 */

export function encodeIntelHex(programBytes: Uint8Array, baseAddress = 0): string {
  const lines: string[] = [];
  const chunkSize = 16;

  for (let offset = 0; offset < programBytes.length; offset += chunkSize) {
    const slice = programBytes.subarray(offset, Math.min(offset + chunkSize, programBytes.length));
    const addr = baseAddress + offset;
    const bytes = [
      slice.length,
      (addr >> 8) & 0xff,
      addr & 0xff,
      0x00,
      ...Array.from(slice),
    ];
    const sum = bytes.reduce((acc, b) => (acc + b) & 0xff, 0);
    const checksum = ((~sum + 1) & 0xff);
    const hex = [...bytes, checksum].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('');
    lines.push(`:${hex}`);
  }

  lines.push(':00000001FF');
  return lines.join('\n') + '\n';
}

export function wordsToBytesLE(words: number[]): Uint8Array {
  const buf = new Uint8Array(words.length * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < words.length; i++) {
    view.setUint16(i * 2, words[i] & 0xffff, true);
  }
  return buf;
}

export function encodeUf2(
  payload: Uint8Array,
  startAddress = 0x10000000,
  familyId = 0xe48bff56
): Uint8Array {
  const blockPayloadSize = 256;
  const numBlocks = Math.max(1, Math.ceil(payload.length / blockPayloadSize));
  const out = new Uint8Array(numBlocks * 512);
  const view = new DataView(out.buffer);

  for (let i = 0; i < numBlocks; i++) {
    const off = i * 512;
    const srcStart = i * blockPayloadSize;
    const slice = payload.subarray(srcStart, Math.min(srcStart + blockPayloadSize, payload.length));

    view.setUint32(off + 0, 0x0a324655, true); // magicStart0
    view.setUint32(off + 4, 0x9e5d5157, true); // magicStart1
    view.setUint32(off + 8, 0x00002000, true); // flags: familyID present
    view.setUint32(off + 12, startAddress + srcStart, true); // targetAddr
    view.setUint32(off + 16, slice.length, true); // payloadSize
    view.setUint32(off + 20, i, true); // blockNo
    view.setUint32(off + 24, numBlocks, true); // numBlocks
    view.setUint32(off + 28, familyId, true); // RP2040 family ID
    out.set(slice, off + 32);
    view.setUint32(off + 508, 0x0ab16f30, true); // magicEnd
  }

  return out;
}
