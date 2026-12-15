import type { PlatformProbeResult } from '@/server/compiler/core/compiler.interface';
import { BaseArduinoCompilerAdapter } from './base-arduino.adapter';
import {
  ESP32_CLASSIC_PROVISIONING_POLICY,
  evaluateEsp32ProvisioningPolicy,
  listInstalledCores,
  probeArduinoCliVersion,
  probeEsp32GccVersion,
} from './toolchain-config';

export class Esp32CompilerAdapter extends BaseArduinoCompilerAdapter {
  constructor() {
    super({
      architecture: 'esp32',
      platformId: 'esp32:esp32',
      primaryExtension: '.bin',
      allowedExtensions: ['.bin', '.elf', '.map'],
      defaultFlashMax: 1310720,
      defaultRamMax: 327680,
      probePlatform: async (): Promise<PlatformProbeResult> => {
        const cliVersion = await probeArduinoCliVersion();
        const policy = await evaluateEsp32ProvisioningPolicy();

        if (!cliVersion) {
          return {
            installed: false,
            platformId: 'esp32:esp32',
            installedVersion: null,
            compilerVersion: null,
            statusMessage:
              policy.blockerReason ||
              `Classic ESP32 toolchain (esp32:esp32@${ESP32_CLASSIC_PROVISIONING_POLICY.pinnedCoreVersion}, xtensa-esp32-elf-gcc) is not installed in this environment. Use the external Docker/CI compile worker.`,
          };
        }

        const cores = await listInstalledCores();
        const espCore = cores.find((c) => c.id === 'esp32:esp32');
        const espGcc = await probeEsp32GccVersion();

        if (!espCore || !espGcc) {
          return {
            installed: false,
            platformId: 'esp32:esp32',
            installedVersion: espCore?.installedVersion ?? null,
            compilerVersion: espGcc,
            statusMessage:
              policy.blockerReason ||
              `ESP32 Arduino Core (pinned ${ESP32_CLASSIC_PROVISIONING_POLICY.pinnedCoreVersion}) with classic xtensa-esp32-elf-gcc is not installed in this environment. Provision via scripts/provision-esp32-classic.sh inside the external Docker compile worker.`,
          };
        }

        return {
          installed: true,
          platformId: 'esp32:esp32',
          installedVersion: espCore.installedVersion,
          compilerVersion: espGcc,
          statusMessage: `Classic ESP32 Core ${espCore.installedVersion} + ${espGcc} ready.`,
        };
      },
    });
  }
}
