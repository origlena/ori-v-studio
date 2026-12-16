'use client';

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  ExternalLink,
  KeyRound,
  Link2,
  Link2Off,
  PackageCheck,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Terminal,
  Wrench,
} from 'lucide-react';
import {
  DEPENDENCY_BOARD_PROFILES,
  DEPENDENCY_PACKAGES,
  resolveDependencyStatus,
  type DependencyStatus,
  type SupportedHostOS,
} from './dependency-catalog';
import { useLocalRuntimeStore } from '@/stores/useLocalRuntimeStore';
import { DEFAULT_LOCAL_RUNTIME_PORT } from '@/features/local-runtime/types';

function detectBrowserHostOS(): SupportedHostOS {
  if (typeof navigator === 'undefined') return 'linux';
  const p = navigator.platform?.toLowerCase() || '';
  if (p.includes('win')) return 'windows';
  if (p.includes('mac')) return 'macos';
  return 'linux';
}

function getStatusBadgeClass(status: DependencyStatus): string {
  switch (status) {
    case 'Installed':
      return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
    case 'Detecting':
      return 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-cyan-300';
    case 'Update Available':
      return 'border-cyan-500/30 bg-cyan-500/10 text-cyan-800 dark:text-cyan-300';
    case 'Version Mismatch':
    case 'Installation Required':
    case 'Connection Required':
      return 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300';
    case 'Download Available':
    case 'Not Installed':
      return 'border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300';
    case 'Unsupported':
      return 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300';
  }
}

export function DependencyCenterView() {
  const port = useLocalRuntimeStore((s) => s.port);
  const connectionState = useLocalRuntimeStore((s) => s.connectionState);
  const health = useLocalRuntimeStore((s) => s.health);
  const detection = useLocalRuntimeStore((s) => s.detection);
  const errorMessage = useLocalRuntimeStore((s) => s.errorMessage);
  const initFromDevice = useLocalRuntimeStore((s) => s.initFromDevice);
  const setPort = useLocalRuntimeStore((s) => s.setPort);
  const probeHealth = useLocalRuntimeStore((s) => s.probeHealth);
  const requestChallenge = useLocalRuntimeStore((s) => s.requestChallenge);
  const pairWithCode = useLocalRuntimeStore((s) => s.pairWithCode);
  const detectToolchains = useLocalRuntimeStore((s) => s.detectToolchains);
  const disconnect = useLocalRuntimeStore((s) => s.disconnect);

  const [pairingCodeInput, setPairingCodeInput] = useState('');
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<string>('All');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const hostOS = useSyncExternalStore<SupportedHostOS>(
    () => () => {},
    detectBrowserHostOS,
    () => 'linux'
  );
  const portInput = portDraft ?? String(port);

  useEffect(() => {
    initFromDevice();
  }, [initFromDevice]);

  const categories = ['All', 'Runtime', 'CLI', 'Board Core', 'Libraries'] as const;

  const filteredPackages = useMemo(() => {
    if (categoryFilter === 'All') return DEPENDENCY_PACKAGES;
    return DEPENDENCY_PACKAGES.filter((p) => p.category === categoryFilter);
  }, [categoryFilter]);

  const handleCopyCommand = async (key: string, command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handlePortSaveAndProbe = async () => {
    const parsed = Number.parseInt(portInput.trim(), 10);
    if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535) {
      setPort(parsed);
    }
    setPortDraft(null);
    await probeHealth();
  };

  const handlePairSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pairingCodeInput.trim()) return;
    const ok = await pairWithCode(pairingCodeInput);
    if (ok) {
      setPairingCodeInput('');
    }
  };

  return (
    <div className="space-y-8">
      {/* Header */}
      <section className="border-b border-slate-200 pb-6 dark:border-slate-800">
        <div className="flex flex-col justify-between gap-4 md:flex-row md:items-end">
          <div>
            <p className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 dark:text-cyan-400">
              <PackageCheck className="h-3.5 w-3.5" />
              <span>Local Runtime &amp; Official SDK Integration</span>
            </p>
            <h2 className="mt-1.5 font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-3xl">
              Dependency Center &amp; Hardware Toolchains
            </h2>
            <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-slate-600 dark:text-slate-400">
              Inspect compiler availability, pair the loopback ORI V Local Runtime companion on your
              workstation, and jump directly to official vendor guides for Arduino CLI and board SDKs.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void (connectionState === 'connected' ? detectToolchains() : probeHealth())}
              disabled={connectionState === 'mobile-unsupported' || connectionState === 'detecting'}
              className="inline-flex h-10 items-center gap-2 rounded-md border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-[#0D1526] dark:text-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  connectionState === 'detecting' ? 'animate-spin' : ''
                }`}
              />
              <span>
                {connectionState === 'connected' ? 'Re-detect Local Tools' : 'Probe Loopback'}
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* Mobile Unsupported Banner OR Loopback Companion Pairing Card */}
      {connectionState === 'mobile-unsupported' ? (
        <section
          data-testid="mobile-runtime-unsupported-banner"
          className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-5 text-amber-950 dark:text-amber-200"
        >
          <div className="flex items-start gap-3">
            <Smartphone className="mt-0.5 h-5 w-5 shrink-0" />
            <div>
              <h3 className="font-display text-base font-semibold">
                Desktop Workstation Required for Local Firmware Compilation
              </h3>
              <p className="mt-1 text-xs leading-relaxed">
                Mobile browsers cannot run native C/C++ compilers (`avr-gcc`, `xtensa-esp32-elf-gcc`,
                `arduino-cli`) or loopback workstation daemons. You can still inspect pinouts, edit
                circuits, review validation rules, and run pre-compiled AVR simulations from this device.
              </p>
            </div>
          </div>
        </section>
      ) : (
        <section
          data-testid="local-runtime-pairing-card"
          className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]"
        >
          <div className="flex flex-col justify-between gap-4 border-b border-slate-200 pb-4 lg:flex-row lg:items-center dark:border-slate-800">
            <div className="flex items-start gap-3">
              <div
                className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-md border ${
                  connectionState === 'connected'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                    : 'border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {connectionState === 'connected' ? (
                  <ShieldCheck className="h-5 w-5" />
                ) : (
                  <Terminal className="h-5 w-5" />
                )}
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-display text-base font-semibold text-slate-950 dark:text-white">
                    ORI V Local Runtime Companion
                  </h3>
                  <span
                    data-testid="local-runtime-connection-badge"
                    className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium ${
                      connectionState === 'connected'
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                        : connectionState === 'detecting' || connectionState === 'pairing'
                        ? 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-cyan-300'
                        : 'border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                    }`}
                  >
                    {connectionState === 'connected'
                      ? 'Paired & Active'
                      : connectionState === 'detecting'
                      ? 'Detecting Toolchains...'
                      : connectionState === 'pairing'
                      ? 'Pairing...'
                      : health
                      ? 'Reachable (Pairing Required)'
                      : 'Not Running'}
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                  Loopback endpoint: <code className="font-mono">http://127.0.0.1:{port}</code> ·
                  Origin-verified · No generic shell execution · Auto-cleans temp build workspaces
                </p>
              </div>
            </div>

            {connectionState === 'connected' && (
              <button
                type="button"
                onClick={() => void disconnect()}
                className="inline-flex h-10 items-center gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-4 text-xs font-semibold text-red-700 hover:bg-red-500/20 dark:text-red-300 cursor-pointer shrink-0"
              >
                <Link2Off className="h-4 w-4" />
                <span>Disconnect Session</span>
              </button>
            )}
          </div>

          <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Start Command & Port Config */}
            <div className="space-y-3">
              <p className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                1. Start Local Runtime on your workstation
              </p>
              <div className="flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 dark:border-slate-800">
                <span className="truncate">node runtime/ori-v-local-runtime/server.mjs</span>
                <button
                  type="button"
                  onClick={() =>
                    void handleCopyCommand(
                      'runtime-start',
                      'node runtime/ori-v-local-runtime/server.mjs'
                    )
                  }
                  aria-label="Copy Local Runtime launch command"
                  className="inline-flex h-7 items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 text-[11px] text-slate-200 hover:bg-slate-700 cursor-pointer shrink-0"
                >
                  {copiedKey === 'runtime-start' ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  <span>{copiedKey === 'runtime-start' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <label
                  htmlFor="runtime-port-input"
                  className="text-xs text-slate-600 dark:text-slate-400"
                >
                  Loopback Port
                </label>
                <input
                  id="runtime-port-input"
                  type="number"
                  min={1024}
                  max={65535}
                  value={portInput}
                  onChange={(e) => setPortDraft(e.target.value)}
                  className="h-9 w-28 rounded-md border border-slate-300 bg-white px-2.5 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100"
                />
                <button
                  type="button"
                  onClick={() => void handlePortSaveAndProbe()}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Check Port</span>
                </button>
              </div>
            </div>

            {/* Pairing Form / Active Session Summary */}
            <div className="space-y-3">
              {connectionState === 'connected' ? (
                <div className="rounded-md border border-emerald-500/30 bg-emerald-500/5 p-4 text-xs space-y-2">
                  <div className="flex items-center gap-2 font-semibold text-emerald-800 dark:text-emerald-300">
                    <CheckCircle2 className="h-4 w-4" />
                    <span>Workstation Connected ({health?.platform}/{health?.arch})</span>
                  </div>
                  <p className="text-slate-600 dark:text-slate-300">
                    Node.js {health?.nodeVersion ?? 'v20+'} · Arduino CLI:{' '}
                    <strong>
                      {detection?.arduinoCli.installed
                        ? `v${detection.arduinoCli.version}`
                        : 'Not installed on PATH'}
                    </strong>{' '}
                    · Detected {detection?.cores.length ?? 0} board core(s),{' '}
                    {detection?.libraries.length ?? 0} user library/libraries.
                  </p>
                  {detection && detection.notes.length > 0 && (
                    <ul className="list-disc pl-4 text-[11px] text-slate-500 dark:text-slate-400">
                      {detection.notes.map((note, idx) => (
                        <li key={idx}>{note}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : (
                <form onSubmit={handlePairSubmit} className="space-y-3">
                  <p className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    2. Enter 6-digit pairing code shown in your terminal
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative">
                      <KeyRound className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        aria-label="6-digit pairing code"
                        placeholder="e.g. 482910"
                        value={pairingCodeInput}
                        onChange={(e) => setPairingCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        className="h-10 w-40 rounded-md border border-slate-300 bg-white pl-8 pr-3 font-mono text-sm tracking-widest text-slate-950 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#080E1A] dark:text-white"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={pairingCodeInput.length !== 6 || connectionState === 'pairing'}
                      className="inline-flex h-10 items-center gap-2 rounded-md bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
                    >
                      <Link2 className="h-4 w-4" />
                      <span>Pair &amp; Detect</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void requestChallenge()}
                      className="inline-flex h-10 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      <span>New Code</span>
                    </button>
                  </div>
                  {errorMessage && (
                    <p className="flex items-center gap-1.5 text-xs text-red-600 dark:text-red-400">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>{errorMessage}</span>
                    </p>
                  )}
                </form>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Supported Hardware & Simulation Matrix */}
      <section className="space-y-3">
        <div>
          <h3 className="font-display text-lg font-semibold text-slate-950 dark:text-white">
            Supported Boards &amp; Simulation Capability Matrix
          </h3>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Every supported board in ORI V STUDIO maps transparently to its official Arduino core FQBN and honest execution runtime.
          </p>
        </div>

        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#0D1526]">
          <table className="w-full min-w-[680px] text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:border-slate-800 dark:bg-[#0B1221] dark:text-slate-400">
              <tr>
                <th className="px-4 py-3">Board</th>
                <th className="px-4 py-3">MCU</th>
                <th className="px-4 py-3">FQBN / Core</th>
                <th className="px-4 py-3">Execution &amp; Simulation Mode</th>
                <th className="px-4 py-3">Local Core Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {DEPENDENCY_BOARD_PROFILES.map((profile) => {
                const pkg = DEPENDENCY_PACKAGES.find((p) => p.id === profile.corePackageId);
                const resolved = pkg
                  ? resolveDependencyStatus(pkg, connectionState, detection, hostOS)
                  : { status: 'Not Installed' as DependencyStatus, detectedVersion: null, detail: '' };
                return (
                  <tr key={profile.board} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/30">
                    <td className="px-4 py-3 font-semibold text-slate-950 dark:text-white">
                      {profile.name}
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-600 dark:text-slate-300">
                      {profile.mcu}
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                      {profile.fqbn}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-medium ${
                          profile.supportsAvrSimulation
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            : 'border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                        }`}
                      >
                        <Cpu className="h-3 w-3" />
                        <span>{profile.simulationLabel}</span>
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium ${getStatusBadgeClass(
                          resolved.status
                        )}`}
                      >
                        {resolved.status}
                        {resolved.detectedVersion ? ` (${resolved.detectedVersion})` : ''}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Dependency Catalog Cards */}
      <section className="space-y-4">
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
          <div>
            <h3 className="font-display text-lg font-semibold text-slate-950 dark:text-white">
              Official Dependency Packages
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Verified official vendor documentation and CLI install commands. No unofficial mirrors or unsigned third-party binaries.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter dependencies">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategoryFilter(cat)}
                className={`h-9 rounded-md border px-3 text-xs font-medium transition-colors cursor-pointer ${
                  categoryFilter === cat
                    ? 'border-blue-600 bg-blue-600 text-white'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#0D1526] dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {filteredPackages.map((pkg) => {
            const statusInfo = resolveDependencyStatus(pkg, connectionState, detection, hostOS);
            return (
              <article
                key={pkg.id}
                data-testid={`dependency-card-${pkg.id}`}
                className="flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#0D1526]"
              >
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <span className="text-[11px] font-medium text-blue-700 dark:text-cyan-400">
                        {pkg.category} · Target {pkg.recommendedVersion}
                      </span>
                      <h4 className="mt-0.5 font-display text-base font-semibold text-slate-950 dark:text-white">
                        {pkg.name}
                      </h4>
                    </div>
                    <span
                      className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium ${getStatusBadgeClass(
                        statusInfo.status
                      )}`}
                    >
                      {statusInfo.status}
                    </span>
                  </div>

                  <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                    {pkg.description}
                  </p>

                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    <strong>Status detail:</strong> {statusInfo.detail}
                  </p>

                  <div className="flex flex-wrap gap-3 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    <span>Disk: {pkg.diskFootprintLabel}</span>
                    <span>OS: {pkg.supportedOS.join(', ')}</span>
                  </div>

                  {pkg.cliCommand && (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-950 px-3 py-2 font-mono text-[11px] text-slate-100 dark:border-slate-800">
                      <span className="truncate">{pkg.cliCommand}</span>
                      <button
                        type="button"
                        onClick={() => void handleCopyCommand(pkg.id, pkg.cliCommand!)}
                        aria-label={`Copy install command for ${pkg.name}`}
                        className="inline-flex h-7 items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 text-[10px] text-slate-200 hover:bg-slate-700 cursor-pointer shrink-0"
                      >
                        {copiedKey === pkg.id ? (
                          <Check className="h-3 w-3 text-emerald-400" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>{copiedKey === pkg.id ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  )}

                  <ol className="list-decimal space-y-1 pl-4 text-[11px] text-slate-600 dark:text-slate-400">
                    {pkg.installSteps.map((step, i) => (
                      <li key={i}>{step}</li>
                    ))}
                  </ol>
                </div>

                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3 dark:border-slate-800">
                  <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    <Wrench className="h-3.5 w-3.5" />
                    Verify: {pkg.verifyCommand}
                  </span>
                  <a
                    href={pkg.officialInstallDocsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <span>Official Install Guide</span>
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </div>
              </article>
            );
          })}
        </div>
      </section>
    </div>
  );
}
