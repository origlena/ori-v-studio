export interface ParsedIntelHex {
  progMem: Uint16Array;
  byteLength: number;
  highestAddress: number;
  recordCount: number;
}

/**
 * Parses an Intel HEX string into word-aligned little-endian AVR program memory (`Uint16Array`).
 * Enforces record checksum validation and flash boundary safety.
 */
export function parseIntelHex(hexText: string, maxFlashBytes = 256 * 1024): ParsedIntelHex {
  if (!hexText || typeof hexText !== 'string') {
    throw new Error('Intel HEX input is empty.');
  }

  const lines = hexText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    throw new Error('No Intel HEX records found.');
  }

  const byteMap = new Map<number, number>();
  let extendedSegment = 0;
  let extendedLinear = 0;
  let highestAddress = 0;
  let recordCount = 0;
  let sawEof = false;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    if (!line.startsWith(':')) {
      throw new Error(`Invalid Intel HEX line ${lineIdx + 1}: missing ':' prefix.`);
    }
    const hexBody = line.slice(1);
    if (hexBody.length < 10 || hexBody.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/.test(hexBody)) {
      throw new Error(`Malformed Intel HEX syntax on line ${lineIdx + 1}.`);
    }

    const byteCount = Number.parseInt(hexBody.slice(0, 2), 16);
    const expectedChars = 10 + byteCount * 2;
    if (hexBody.length !== expectedChars) {
      throw new Error(`Intel HEX record length mismatch on line ${lineIdx + 1}.`);
    }

    let checksumSum = 0;
    const rawBytes: number[] = [];
    for (let i = 0; i < hexBody.length; i += 2) {
      const val = Number.parseInt(hexBody.slice(i, i + 2), 16);
      rawBytes.push(val);
      checksumSum = (checksumSum + val) & 0xff;
    }

    if (checksumSum !== 0) {
      throw new Error(`Intel HEX checksum mismatch on line ${lineIdx + 1}.`);
    }

    const address = (rawBytes[1] << 8) | rawBytes[2];
    const recordType = rawBytes[3];
    recordCount += 1;

    if (recordType === 0x00) {
      const baseAddr = extendedLinear + extendedSegment + address;
      for (let i = 0; i < byteCount; i++) {
        const absAddr = baseAddr + i;
        if (absAddr >= maxFlashBytes) {
          throw new Error(
            `Firmware image address 0x${absAddr.toString(16)} exceeds target flash capacity (${maxFlashBytes} bytes).`
          );
        }
        byteMap.set(absAddr, rawBytes[4 + i]);
        if (absAddr + 1 > highestAddress) {
          highestAddress = absAddr + 1;
        }
      }
    } else if (recordType === 0x01) {
      sawEof = true;
      break;
    } else if (recordType === 0x02) {
      if (byteCount !== 2) {
        throw new Error(`Invalid Extended Segment Address record on line ${lineIdx + 1}.`);
      }
      extendedSegment = ((rawBytes[4] << 8) | rawBytes[5]) << 4;
      extendedLinear = 0;
    } else if (recordType === 0x04) {
      if (byteCount !== 2) {
        throw new Error(`Invalid Extended Linear Address record on line ${lineIdx + 1}.`);
      }
      extendedLinear = (((rawBytes[4] << 8) | rawBytes[5]) << 16) >>> 0;
      extendedSegment = 0;
    } else if (recordType === 0x03 || recordType === 0x05) {
      // Execution start address hint; safe to ignore for AVR flash image
    } else {
      throw new Error(
        `Unsupported Intel HEX record type 0x${recordType.toString(16).padStart(2, '0')} on line ${lineIdx + 1}.`
      );
    }
  }

  if (!sawEof) {
    throw new Error('Intel HEX file is missing required EOF (:00000001FF) record.');
  }

  // ATmega2560 uses >64KB flash (`pc22Bits` in avr8js triggers when progMem.length > 0x8000 words)
  const minWordCapacity = maxFlashBytes > 65536 ? 0x20000 : 0x4000;
  const wordLen = Math.max(minWordCapacity, Math.ceil(highestAddress / 2));
  const progMem = new Uint16Array(wordLen);

  for (const [addr, byteVal] of byteMap.entries()) {
    const wordIdx = addr >>> 1;
    if ((addr & 1) === 0) {
      progMem[wordIdx] = (progMem[wordIdx] & 0xff00) | (byteVal & 0xff);
    } else {
      progMem[wordIdx] = (progMem[wordIdx] & 0x00ff) | ((byteVal & 0xff) << 8);
    }
  }

  return {
    progMem,
    byteLength: byteMap.size,
    highestAddress,
    recordCount,
  };
}

/**
 * Encodes little-endian 16-bit AVR words into standard 16-byte Intel HEX lines with valid checksums.
 */
export function encodeWordsToIntelHex(words: number[]): string {
  const bytes: number[] = [];
  for (const w of words) {
    bytes.push(w & 0xff);
    bytes.push((w >> 8) & 0xff);
  }

  const lines: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const slice = bytes.slice(offset, offset + 16);
    const len = slice.length;
    const addrHi = (offset >> 8) & 0xff;
    const addrLo = offset & 0xff;
    const record = [len, addrHi, addrLo, 0x00, ...slice];
    const sum = record.reduce((acc, b) => (acc + b) & 0xff, 0);
    const checksum = (-sum) & 0xff;
    lines.push(
      ':' + [...record, checksum].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('')
    );
  }
  lines.push(':00000001FF');
  return lines.join('\n') + '\n';
}
