import type { PlatformProbeResult } from '@/server/compiler/core/compiler.interface';
import { BaseArduinoCompilerAdapter } from './base-arduino.adapter';
import {
  PINNED_TOOLCHAIN_VERSIONS,
  listInstalledCores,
  probeArduinoCliVersion,
  probeAvrGccVersion,
} from './toolchain-config';

export class ArduinoAvrCompilerAdapter extends BaseArduinoCompilerAdapter {
  constructor() {
    super({
      architecture: 'avr',
      platformId: 'arduino:avr',
      primaryExtension: '.hex',
      allowedExtensions: ['.hex', '.elf', '.map'],
      defaultFlashMax: 32256,
      defaultRamMax: 2048,
      probePlatform: async (): Promise<PlatformProbeResult> => {
        const cliVersion = await probeArduinoCliVersion();
        if (!cliVersion) {
          return {
            installed: false,
            platformId: 'arduino:avr',
            installedVersion: null,
            compilerVersion: null,
            statusMessage:
              'Arduino CLI binary is not installed in this environment. Provision the hardened Docker compile worker (workers/compile-worker/Dockerfile) with arduino:avr@1.8.8 to enable AVR builds.',
          };
        }

        const cores = await listInstalledCores();
        const avrCore = cores.find((c) => c.id === 'arduino:avr');
        const avrGcc = await probeAvrGccVersion();

        if (!avrCore || !avrGcc) {
          return {
            installed: false,
            platformId: 'arduino:avr',
            installedVersion: avrCore?.installedVersion ?? null,
            compilerVersion: avrGcc,
            statusMessage: `Arduino AVR Boards core (pinned ${PINNED_TOOLCHAIN_VERSIONS.avrCore}) or avr-gcc is not installed under ORIV_TOOLCHAIN_ROOT.`,
          };
        }

        return {
          installed: true,
          platformId: 'arduino:avr',
          installedVersion: avrCore.installedVersion,
          compilerVersion: avrGcc,
          statusMessage: `Arduino AVR Core ${avrCore.installedVersion} + ${avrGcc} ready (Uno R3, Classic Nano New/Old, Mega 2560).`,
        };
      },
    });
  }
}
