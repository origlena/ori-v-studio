import type { EmulatorDiagnosticsSnapshot, EmulatorRuntimeState } from '../core/types';

export interface RuntimeDebuggerReport {
  status: EmulatorRuntimeState['status'];
  pcHex: string;
  spHex: string;
  cyclesExecuted: number;
  instructionsExecuted: number;
  simulatedTimeMs: number;
  flashUtilizationPct: number;
  activeOutputPins: string[];
  activePwmPins: string[];
  error?: string;
}

export function buildRuntimeDebuggerReport(
  state: EmulatorRuntimeState | null,
  diag: EmulatorDiagnosticsSnapshot | null
): RuntimeDebuggerReport | null {
  if (!state || !diag) return null;

  const activeOutputPins: string[] = [];
  const activePwmPins: string[] = [];
  for (const pin of Object.values(state.pins)) {
    if (pin.mode === 'output' && pin.digitalHigh) {
      activeOutputPins.push(pin.pinId);
    } else if (pin.mode === 'pwm' && pin.dutyCycle > 0) {
      activePwmPins.push(`${pin.pinId}:${Math.round(pin.dutyCycle * 100)}%`);
    }
  }

  const flashPct =
    diag.flashTotalBytes > 0
      ? Number(((diag.flashUsedBytes / diag.flashTotalBytes) * 100).toFixed(1))
      : 0;

  return {
    status: state.status,
    pcHex: `0x${diag.pc.toString(16).padStart(4, '0')}`,
    spHex: `0x${diag.sp.toString(16).padStart(4, '0')}`,
    cyclesExecuted: diag.cyclesExecuted,
    instructionsExecuted: diag.instructionsExecuted,
    simulatedTimeMs: diag.simulatedTimeMs,
    flashUtilizationPct: flashPct,
    activeOutputPins,
    activePwmPins,
    error: state.error ?? diag.lastError ?? diag.unsupportedReason,
  };
}
