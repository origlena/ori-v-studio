'use client';

import { useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  FileCode2,
  FileJson,
  Hammer,
  Loader2,
  PackageCheck,
  XCircle,
} from 'lucide-react';
import { useCompiler } from '../hooks/useCompiler';
import {
  formatLifecycleStageLabel,
  type BuildLifecycleState,
} from '../types/compiler.types';

const PROGRESS_STAGES: readonly BuildLifecycleState[] = [
  'QUEUED',
  'PREPARING',
  'INSTALLING_DEPENDENCIES',
  'COMPILING',
  'LINKING',
  'PACKAGING',
  'COMPLETED',
];

function formatBytes(bytes: number): string {
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${bytes} B`;
}

export function BuildOutputPanel() {
  const {
    activeBuild,
    inspectedBuild,
    boardAvailability,
    isBuilding,
    streamConnected,
    triggerBuild,
    downloadArtifact,
  } = useCompiler();
  const [copied, setCopied] = useState(false);

  const build = inspectedBuild ?? activeBuild;

  const handleCopyLogs = async () => {
    if (!build || build.logs.length === 0) return;
    try {
      await navigator.clipboard.writeText(build.logs.join('\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable in restricted iframe
    }
  };

  if (!build) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center">
        <div className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
          <Cpu className="h-4 w-4 text-blue-600 dark:text-cyan-400" />
          <span>Firmware Compilation Engine Ready</span>
        </div>
        {boardAvailability && (
          <p className="max-w-lg text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
            {boardAvailability.statusMessage}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => void triggerBuild()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-emerald-600 px-3 text-xs font-semibold text-white hover:bg-emerald-500 cursor-pointer"
          >
            <Hammer className="h-3.5 w-3.5" />
            <span>Run First Build</span>
          </button>
          <Link
            href="/dashboard/dependencies"
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#0D1526] dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <PackageCheck className="h-3.5 w-3.5" />
            <span>Dependency Center</span>
          </Link>
        </div>
      </div>
    );
  }

  const currentStageIndex = PROGRESS_STAGES.indexOf(build.lifecycleState);
  const reportArtifact = build.artifacts.find((a) => a.fileName === 'build-report.json');
  const binaryArtifacts = build.artifacts.filter((a) => a.fileName !== 'build-report.json');

  return (
    <div className="flex h-full flex-col overflow-hidden bg-white dark:bg-[#080E1A]">
      {/* Build Metadata Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/70 px-3 py-1.5 text-[11px] dark:border-slate-800 dark:bg-[#0B1221]">
        <div className="flex flex-wrap items-center gap-2.5">
          {build.lifecycleState === 'COMPLETED' ? (
            <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="h-3.5 w-3.5" />
              Completed
            </span>
          ) : build.lifecycleState === 'FAILED' ||
            build.lifecycleState === 'TIMED_OUT' ||
            build.lifecycleState === 'RESOURCE_LIMIT_EXCEEDED' ? (
            <span className="inline-flex items-center gap-1 font-semibold text-red-600 dark:text-red-400">
              <XCircle className="h-3.5 w-3.5" />
              {formatLifecycleStageLabel(build.lifecycleState)}
            </span>
          ) : build.lifecycleState === 'CANCELLED' ? (
            <span className="inline-flex items-center gap-1 font-semibold text-slate-600 dark:text-slate-300">
              Cancelled
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 font-semibold text-blue-600 dark:text-cyan-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {formatLifecycleStageLabel(build.lifecycleState)}
              {streamConnected ? ' (SSE)' : ''}
            </span>
          )}

          <span className="font-mono text-slate-600 dark:text-slate-300">{build.fqbn}</span>
          {build.mcu && (
            <span className="font-mono text-slate-500 dark:text-slate-400">{build.mcu}</span>
          )}
          <span className="font-mono text-slate-400 dark:text-slate-500">
            {build.toolchainVersion}
          </span>
          {build.durationMs > 0 && (
            <span className="font-mono text-slate-500 dark:text-slate-400 tabular-nums">
              {(build.durationMs / 1000).toFixed(2)}s
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {build.memoryUsage && (
            <div
              data-testid="memory-usage-summary"
              className="flex items-center gap-3 font-mono text-[10px] tabular-nums"
            >
              <span className="text-slate-600 dark:text-slate-300">
                Flash:{' '}
                <strong className="text-slate-900 dark:text-white">
                  {build.memoryUsage.flashBytes.toLocaleString()} /{' '}
                  {build.memoryUsage.flashMaxBytes.toLocaleString()} B (
                  {build.memoryUsage.flashPercent}%)
                </strong>
              </span>
              <span className="text-slate-600 dark:text-slate-300">
                RAM:{' '}
                <strong className="text-slate-900 dark:text-white">
                  {build.memoryUsage.ramBytes.toLocaleString()} /{' '}
                  {build.memoryUsage.ramMaxBytes.toLocaleString()} B (
                  {build.memoryUsage.ramPercent}%)
                </strong>
              </span>
            </div>
          )}

          {reportArtifact && (
            <button
              type="button"
              data-testid="download-build-report-button"
              onClick={() => void downloadArtifact(build, reportArtifact.fileName)}
              className="inline-flex h-6 items-center gap-1 rounded border border-blue-500/30 bg-blue-500/10 px-2 text-[10px] font-medium text-blue-700 hover:bg-blue-500/20 dark:text-cyan-300 cursor-pointer"
            >
              <FileJson className="h-3 w-3" />
              <span>Report JSON</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleCopyLogs()}
            disabled={build.logs.length === 0}
            className="inline-flex h-6 items-center gap-1 rounded border border-slate-200 px-2 text-[10px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
            <span>{copied ? 'Copied' : 'Copy Log'}</span>
          </button>
        </div>
      </div>

      {/* 11-State Lifecycle Stepper Strip */}
      <div
        data-testid="build-lifecycle-stepper"
        className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-slate-100 bg-slate-50/40 px-3 py-1 font-mono text-[10px] dark:border-slate-800/70 dark:bg-[#09101E]"
      >
        {PROGRESS_STAGES.map((stage, idx) => {
          const isCompletedStep =
            build.lifecycleState === 'COMPLETED' ||
            (currentStageIndex >= 0 && idx < currentStageIndex);
          const isCurrentStep = build.lifecycleState === stage;
          return (
            <span
              key={stage}
              className={`whitespace-nowrap rounded px-1.5 py-0.5 ${
                isCurrentStep
                  ? 'bg-blue-600 font-semibold text-white'
                  : isCompletedStep
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                  : 'text-slate-400 dark:text-slate-500'
              }`}
            >
              {formatLifecycleStageLabel(stage)}
            </span>
          );
        })}
      </div>

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 overflow-y-auto p-3 space-y-2.5">
        {/* Toolchain / Isolation / Failure Banner */}
        {build.failureReason && build.lifecycleState !== 'COMPLETED' && (
          <div
            data-testid="build-failure-banner"
            className={`rounded-md border px-3 py-2 text-xs ${
              build.failureCode === 'TOOLCHAIN_UNAVAILABLE' ||
              build.failureCode === 'COMPILER_ISOLATION_UNAVAILABLE'
                ? 'border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200'
                : 'border-red-500/30 bg-red-500/10 text-red-800 dark:text-red-200'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {build.failureCode === 'COMPILER_ISOLATION_UNAVAILABLE'
                    ? 'Server Sandbox Unavailable — Use ORI V Local Runtime'
                    : build.failureCode === 'TOOLCHAIN_UNAVAILABLE'
                    ? 'Target Toolchain Not Installed In This Environment'
                    : build.lifecycleState === 'RESOURCE_LIMIT_EXCEEDED'
                    ? 'Worker Resource Limit Exceeded'
                    : 'Compilation Failed'}
                </span>
              </span>
              {(build.failureCode === 'TOOLCHAIN_UNAVAILABLE' ||
                build.failureCode === 'COMPILER_ISOLATION_UNAVAILABLE') && (
                <Link
                  href="/dashboard/dependencies"
                  className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-white/70 px-2 py-0.5 text-[11px] font-medium text-amber-900 hover:bg-white dark:bg-slate-900 dark:text-amber-200"
                >
                  Open Dependency Center
                </Link>
              )}
            </div>
            <p className="mt-1 text-[11px] leading-relaxed">{build.failureReason}</p>
          </div>
        )}

        {/* Resolved Library Dependencies Summary */}
        {build.resolvedLibraries && build.resolvedLibraries.length > 0 && (
          <div
            data-testid="resolved-libraries-summary"
            className="flex flex-wrap items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-[11px] dark:border-slate-800 dark:bg-[#0B1221]"
          >
            <PackageCheck className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-cyan-400" />
            <span className="font-semibold text-slate-700 dark:text-slate-200">Libraries:</span>
            {build.resolvedLibraries.map((lib) => (
              <span
                key={lib.name}
                className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                  lib.status === 'resolved'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'bg-red-500/15 text-red-700 dark:text-red-300'
                }`}
              >
                {lib.name}@{lib.resolvedVersion}
              </span>
            ))}
          </div>
        )}

        {/* Verified Firmware Artifacts (.hex, .elf, .bin, .map + build-report.json) */}
        {build.lifecycleState === 'COMPLETED' && binaryArtifacts.length > 0 && (
          <div
            data-testid="build-artifacts-list"
            className="flex flex-wrap items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/5 px-3 py-2"
          >
            <span className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
              Verified Artifacts:
            </span>
            {binaryArtifacts.map((artifact) => (
              <button
                key={artifact.fileName}
                type="button"
                data-testid={`artifact-download-${artifact.extension.slice(1)}`}
                onClick={() => void downloadArtifact(build, artifact.fileName)}
                className="inline-flex items-center gap-1.5 rounded border border-emerald-600/30 bg-white px-2.5 py-1 text-[11px] font-mono text-slate-800 hover:bg-emerald-50 dark:bg-[#0D1526] dark:text-slate-100 dark:hover:bg-emerald-950/50 cursor-pointer"
              >
                <FileCode2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>{artifact.fileName}</span>
                <span className="text-[10px] text-slate-400 tabular-nums">
                  {formatBytes(artifact.sizeBytes)}
                </span>
                <span className="text-[10px] text-slate-400">
                  #{artifact.sha256.slice(0, 8)}
                </span>
                <Download className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
              </button>
            ))}
          </div>
        )}

        {/* Raw Compiler Output */}
        <pre
          data-testid="compiler-output-log"
          className="overflow-x-auto whitespace-pre-wrap break-words rounded border border-slate-200 bg-slate-950 p-2.5 font-mono text-[11px] leading-relaxed text-slate-200 dark:border-slate-800"
        >
          {build.logs.length > 0
            ? build.logs.join('\n')
            : isBuilding
            ? '[compiler] Running isolated toolchain worker...'
            : '[compiler] No stdout/stderr lines emitted.'}
        </pre>
      </div>
    </div>
  );
}
