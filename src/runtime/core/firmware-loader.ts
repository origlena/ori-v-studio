import { TargetBoard } from '@/types';
import type { FirmwareFormat, FirmwareImage, FirmwareLoadResult } from './types';

export const MAX_BROWSER_FIRMWARE_BYTES = 4 * 1024 * 1024; // 4 MB safety cap

export interface ParsedIntelHexSegment {
  address: number;
  data: Uint8Array;
}

export interface ParsedIntelHexResult {
  ok: boolean;
  segments: ParsedIntelHexSegment[];
  totalBytes: number;
  highestAddress: number;
  error?: string;
}

/**
 * Parses an Intel HEX ASCII buffer into contiguous byte segments.
 * Supports:
 * - 00: Data
 * - 01: End Of File
 * - 02: Extended Segment Address (x16)
 * - 04: Extended Linear Address (<<16)
 * - 03 / 05: Start Segment / Linear Address (ignored cleanly)
 */
export function parseIntelHex(
  input: Uint8Array | string,
  maxCapacityBytes = 512 * 1024
): ParsedIntelHexResult {
  const text =
    typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: false }).decode(input);
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    return { ok: false, segments: [], totalBytes: 0, highestAddress: 0, error: 'Intel HEX file is empty.' };
  }

  let baseAddress = 0;
  let sawEof = false;
  let totalBytes = 0;
  let highestAddress = 0;
  const segments: ParsedIntelHexSegment[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith(':') || line.length < 11 || (line.length - 1) % 2 !== 0) {
      return {
        ok: false,
        segments: [],
        totalBytes: 0,
        highestAddress: 0,
        error: `Malformed Intel HEX record at line ${i + 1}.`,
      };
    }

    const body = line.slice(1);
    if (!/^[0-9a-fA-F]+$/.test(body)) {
      return {
        ok: false,
        segments: [],
        totalBytes: 0,
        highestAddress: 0,
        error: `Invalid hexadecimal character in Intel HEX at line ${i + 1}.`,
      };
    }

    const byteCount = Number.parseInt(body.slice(0, 2), 16);
    if (body.length !== (byteCount + 5) * 2) {
      return {
        ok: false,
        segments: [],
        totalBytes: 0,
        highestAddress: 0,
        error: `Intel HEX record byte-count mismatch at line ${i + 1}.`,
      };
    }

    let sum = 0;
    for (let pos = 0; pos < body.length; pos += 2) {
      sum = (sum + Number.parseInt(body.slice(pos, pos + 2), 16)) & 0xff;
    }
    if (sum !== 0) {
      return {
        ok: false,
        segments: [],
        totalBytes: 0,
        highestAddress: 0,
        error: `Intel HEX checksum failed at line ${i + 1}.`,
      };
    }

    const offset = Number.parseInt(body.slice(2, 6), 16);
    const recordType = Number.parseInt(body.slice(6, 8), 16);

    if (recordType === 0x00) {
      const bytes = new Uint8Array(byteCount);
      for (let b = 0; b < byteCount; b++) {
        bytes[b] = Number.parseInt(body.slice(8 + b * 2, 10 + b * 2), 16);
      }
      const absAddr = baseAddress + offset;
      const endAddr = absAddr + byteCount;
      if (endAddr > maxCapacityBytes) {
        return {
          ok: false,
          segments: [],
          totalBytes: 0,
          highestAddress: 0,
          error: `Intel HEX image exceeds target flash capacity (${endAddr} > ${maxCapacityBytes} bytes).`,
        };
      }
      segments.push({ address: absAddr, data: bytes });
      totalBytes += byteCount;
      if (endAddr > highestAddress) highestAddress = endAddr;
    } else if (recordType === 0x01) {
      sawEof = true;
      break;
    } else if (recordType === 0x02 && byteCount === 2) {
      baseAddress = Number.parseInt(body.slice(8, 12), 16) << 4;
    } else if (recordType === 0x04 && byteCount === 2) {
      baseAddress = (Number.parseInt(body.slice(8, 12), 16) << 16) >>> 0;
    } else if (recordType === 0x03 || recordType === 0x05) {
      // Start address records ignored for flash image extraction
    } else {
      return {
        ok: false,
        segments: [],
        totalBytes: 0,
        highestAddress: 0,
        error: `Unsupported Intel HEX record type 0x${recordType.toString(16).padStart(2, '0')} at line ${i + 1}.`,
      };
    }
  }

  if (!sawEof) {
    return {
      ok: false,
      segments: [],
      totalBytes: 0,
      highestAddress: 0,
      error: 'Intel HEX file is missing EOF record (:00000001FF).',
    };
  }

  return { ok: true, segments, totalBytes, highestAddress };
}

export function loadIntelHexIntoBuffer(
  input: Uint8Array | string,
  targetFlashBytes: Uint8Array
): { ok: boolean; bytesLoaded: number; highestAddress: number; error?: string } {
  targetFlashBytes.fill(0xff);
  const parsed = parseIntelHex(input, targetFlashBytes.length);
  if (!parsed.ok) {
    return { ok: false, bytesLoaded: 0, highestAddress: 0, error: parsed.error };
  }
  for (const seg of parsed.segments) {
    targetFlashBytes.set(seg.data, seg.address);
  }
  return {
    ok: true,
    bytesLoaded: parsed.totalBytes,
    highestAddress: parsed.highestAddress,
  };
}

const UF2_MAGIC_START0 = 0x0a324655;
const UF2_MAGIC_START1 = 0x9e5d5157;
const UF2_MAGIC_END = 0x0ab16f30;
const UF2_FLAG_NOT_MAIN_FLASH = 0x00000001;
const UF2_FLAG_FAMILY_ID_PRESENT = 0x00002000;
export const RP2040_UF2_FAMILY_ID = 0xe48bff56;

export interface ParsedUf2Block {
  targetAddr: number;
  payload: Uint8Array;
  blockNo: number;
  numBlocks: number;
  familyId: number;
}

export interface ParsedUf2Result {
  ok: boolean;
  blocks: ParsedUf2Block[];
  totalBytes: number;
  minAddress: number;
  maxAddress: number;
  error?: string;
}

/**
 * Decodes a UF2 firmware container (512-byte blocks) for RP2040/Pico targets.
 */
export function parseUf2Image(data: Uint8Array): ParsedUf2Result {
  if (data.length === 0 || data.length % 512 !== 0) {
    return {
      ok: false,
      blocks: [],
      totalBytes: 0,
      minAddress: 0,
      maxAddress: 0,
      error: 'Invalid UF2 image: file size must be a non-zero multiple of 512 bytes.',
    };
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const numBlocksExpected = data.length / 512;
  const blocks: ParsedUf2Block[] = [];
  let totalBytes = 0;
  let minAddress = Number.MAX_SAFE_INTEGER;
  let maxAddress = 0;

  for (let i = 0; i < numBlocksExpected; i++) {
    const off = i * 512;
    const magic0 = view.getUint32(off + 0, true);
    const magic1 = view.getUint32(off + 4, true);
    const flags = view.getUint32(off + 8, true);
    const targetAddr = view.getUint32(off + 12, true);
    const payloadSize = view.getUint32(off + 16, true);
    const blockNo = view.getUint32(off + 20, true);
    const numBlocks = view.getUint32(off + 24, true);
    const familyId = view.getUint32(off + 28, true);
    const magicEnd = view.getUint32(off + 508, true);

    if (magic0 !== UF2_MAGIC_START0 || magic1 !== UF2_MAGIC_START1 || magicEnd !== UF2_MAGIC_END) {
      return {
        ok: false,
        blocks: [],
        totalBytes: 0,
        minAddress: 0,
        maxAddress: 0,
        error: `UF2 block ${i} failed magic header/footer verification.`,
      };
    }

    if (payloadSize > 476) {
      return {
        ok: false,
        blocks: [],
        totalBytes: 0,
        minAddress: 0,
        maxAddress: 0,
        error: `UF2 block ${i} payload size (${payloadSize}) exceeds 476 bytes.`,
      };
    }

    if (flags & UF2_FLAG_NOT_MAIN_FLASH) {
      continue;
    }

    if ((flags & UF2_FLAG_FAMILY_ID_PRESENT) && familyId !== RP2040_UF2_FAMILY_ID) {
      return {
        ok: false,
        blocks: [],
        totalBytes: 0,
        minAddress: 0,
        maxAddress: 0,
        error: `UF2 block ${i} targets family ID 0x${familyId.toString(16)}, expected RP2040 (0x${RP2040_UF2_FAMILY_ID.toString(16)}).`,
      };
    }

    const payload = data.subarray(off + 32, off + 32 + payloadSize);
    blocks.push({ targetAddr, payload, blockNo, numBlocks, familyId });
    totalBytes += payloadSize;
    if (targetAddr < minAddress) minAddress = targetAddr;
    if (targetAddr + payloadSize > maxAddress) maxAddress = targetAddr + payloadSize;
  }

  if (blocks.length === 0) {
    return {
      ok: false,
      blocks: [],
      totalBytes: 0,
      minAddress: 0,
      maxAddress: 0,
      error: 'UF2 container contains no main flash payload blocks.',
    };
  }

  return { ok: true, blocks, totalBytes, minAddress, maxAddress };
}

export function detectFirmwareFormat(fileName: string, data: Uint8Array): FirmwareFormat {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.hex')) return 'ihex';
  if (lower.endsWith('.uf2')) return 'uf2';
  if (lower.endsWith('.elf')) return 'elf';
  if (lower.endsWith('.bin')) return 'bin';

  if (data.length >= 4 && data[0] === 0x7f && data[1] === 0x45 && data[2] === 0x4c && data[3] === 0x46) {
    return 'elf';
  }
  if (data.length >= 512 && data.length % 512 === 0) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (view.getUint32(0, true) === UF2_MAGIC_START0 && view.getUint32(4, true) === UF2_MAGIC_START1) {
      return 'uf2';
    }
  }
  if (data.length > 0 && data[0] === 0x3a) {
    return 'ihex';
  }
  return 'bin';
}

export function validateFirmwareImageBounds(
  firmware: FirmwareImage,
  maxBytes = MAX_BROWSER_FIRMWARE_BYTES
): FirmwareLoadResult | null {
  if (!firmware.data || firmware.data.byteLength === 0) {
    return {
      ok: false,
      format: firmware.format,
      programBytesLoaded: 0,
      flashCapacityBytes: 0,
      warnings: [],
      error: 'Firmware image is empty.',
    };
  }
  if (firmware.data.byteLength > maxBytes) {
    return {
      ok: false,
      format: firmware.format,
      programBytesLoaded: 0,
      flashCapacityBytes: 0,
      warnings: [],
      error: `Firmware image (${firmware.data.byteLength} bytes) exceeds browser runtime cap (${maxBytes} bytes).`,
    };
  }
  if (firmware.board === TargetBoard.CUSTOM_GENERIC) {
    return {
      ok: false,
      format: firmware.format,
      programBytesLoaded: 0,
      flashCapacityBytes: 0,
      warnings: [],
      error: 'No concrete target microcontroller selected.',
    };
  }
  return null;
}
