import { TargetBoard } from '@/types';
import {
  ALLOWED_BUILD_FLAGS,
  SUPPORTED_BOARD_TOOLCHAINS,
  getSupportedBoardToolchain,
  resolveBoardFqbn,
  type AllowedBuildFlag,
  type SupportedBoardToolchain,
  type SupportedCompilerBoard,
} from '@/features/compiler/types/compiler.types';

export interface ValidatedBoardBuildConfig {
  board: SupportedCompilerBoard;
  fqbn: string;
  processorId: string;
  mcu: string;
  clockFrequency: string;
  flashSize: string;
  flashMode?: string;
  buildFlags: AllowedBuildFlag[];
  toolchain: SupportedBoardToolchain;
}

export type BoardConfigValidationResult =
  | { ok: true; config: ValidatedBoardBuildConfig }
  | { ok: false; code: string; status: number; error: string };

const ALLOWED_FLAGS_SET = new Set<string>(ALLOWED_BUILD_FLAGS);

export const ALL_SUPPORTED_COMPILER_BOARDS: readonly SupportedCompilerBoard[] = [
  TargetBoard.ARDUINO_UNO,
  TargetBoard.ARDUINO_NANO,
  TargetBoard.ARDUINO_MEGA,
  TargetBoard.ESP32_DEVKIT,
] as const;

/**
 * Validates and normalizes board, processor, MCU, clock frequency, flash size/mode,
 * and allowlisted compiler flags on the server before enqueueing any compilation job.
 */
export function validateBoardBuildConfiguration(input: {
  board: TargetBoard;
  processorId?: string;
  clockFrequency?: string;
  flashSize?: string;
  flashMode?: string;
  buildFlags?: string[];
}): BoardConfigValidationResult {
  const toolchain = getSupportedBoardToolchain(input.board);
  if (!toolchain) {
    return {
      ok: false,
      code: 'UNSUPPORTED_BOARD',
      status: 400,
      error: `Board "${input.board}" does not have a configured real firmware compiler adapter yet. Supported targets: Arduino Uno R3, Classic Arduino Nano (ATmega328P), Arduino Mega 2560 (ATmega2560), and Classic ESP32 DevKit.`,
    };
  }

  const resolved = resolveBoardFqbn(input.board, input.processorId, {
    clockFrequency: input.clockFrequency,
    flashSize: input.flashSize,
    flashMode: input.flashMode,
  });

  if (!resolved) {
    return {
      ok: false,
      code: 'INVALID_BOARD_CONFIGURATION',
      status: 400,
      error: `Invalid board configuration for ${toolchain.displayName}. Verify processor, clock frequency, and flash options against the supported target profile.`,
    };
  }

  const sanitizedFlags: AllowedBuildFlag[] = [];
  const seenFlags = new Set<string>();
  for (const flag of input.buildFlags ?? []) {
    if (!ALLOWED_FLAGS_SET.has(flag)) {
      return {
        ok: false,
        code: 'DISALLOWED_BUILD_FLAG',
        status: 400,
        error: `Build flag "${flag}" is not permitted by the compiler security allowlist.`,
      };
    }
    if (!seenFlags.has(flag)) {
      seenFlags.add(flag);
      sanitizedFlags.push(flag as AllowedBuildFlag);
    }
  }

  return {
    ok: true,
    config: {
      board: toolchain.board as SupportedCompilerBoard,
      fqbn: resolved.fqbn,
      processorId: resolved.processorId,
      mcu: resolved.mcu,
      clockFrequency: resolved.clockFrequency,
      flashSize: resolved.flashSize,
      flashMode: resolved.flashMode,
      buildFlags: sanitizedFlags,
      toolchain,
    },
  };
}

export function listBoardProfiles(): SupportedBoardToolchain[] {
  return ALL_SUPPORTED_COMPILER_BOARDS.map((b) => SUPPORTED_BOARD_TOOLCHAINS[b]);
}
