'use client';

import React from 'react';
import { AlertTriangle, CheckCircle2, Cpu, Zap } from 'lucide-react';
import type { PinDefinition } from '@/features/hardware/board-metadata';
import { formatPinCapabilitiesSummary } from '@/features/hardware/board-interactions';

interface PinTooltipProps {
  componentLabel: string;
  pin: PinDefinition;
  connectionCount: number;
  connectedPeers: string[];
  screenPosition: { x: number; y: number };
  containerRect: DOMRect | null;
}

export function PinTooltip({
  componentLabel,
  pin,
  connectionCount,
  connectedPeers,
  screenPosition,
  containerRect,
}: PinTooltipProps) {
  const functions = formatPinCapabilitiesSummary(pin);

  // Clamp tooltip inside canvas container bounds so it never clips off-screen
  let left = 16;
  let top = 16;
  if (containerRect) {
    const relX = screenPosition.x - containerRect.left;
    const relY = screenPosition.y - containerRect.top;
    const tooltipW = 280;
    const tooltipH = 210;
    left = Math.min(
      Math.max(12, relX + 16),
      Math.max(12, containerRect.width - tooltipW - 12)
    );
    top =
      relY + tooltipH + 18 > containerRect.height
        ? Math.max(12, relY - tooltipH - 12)
        : Math.max(12, relY + 14);
  }

  return (
    <div
      role="tooltip"
      data-testid="pin-tooltip"
      style={{ left: `${left}px`, top: `${top}px` }}
      className="pointer-events-none absolute z-30 w-[276px] rounded-lg border border-slate-200 bg-white/98 p-3 text-xs shadow-xl backdrop-blur-sm dark:border-slate-700 dark:bg-[#0D1526]/98"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2 border-b border-slate-200 pb-2 dark:border-slate-800">
        <div className="min-w-0">
          <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
            {componentLabel}
          </p>
          <p className="mt-0.5 font-mono text-sm font-bold text-slate-950 dark:text-white">
            {pin.id}
            {pin.label !== pin.id && (
              <span className="ml-1.5 text-xs font-normal text-slate-500 dark:text-slate-400">
                ({pin.label})
              </span>
            )}
          </p>
        </div>
        <div className="text-right font-mono text-[11px] shrink-0">
          <span className="capitalize text-blue-700 dark:text-cyan-400">{pin.type}</span>
          {typeof pin.gpio === 'number' && (
            <p className="text-[10px] text-slate-500 dark:text-slate-400">GPIO {pin.gpio}</p>
          )}
        </div>
      </div>

      {/* Supported Functions */}
      <div className="mt-2 space-y-1.5">
        <div className="flex items-start gap-1.5">
          <Cpu className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
          <p className="leading-snug text-slate-700 dark:text-slate-200">
            <span className="font-semibold text-slate-900 dark:text-white">Functions: </span>
            {functions.join(' · ')}
          </p>
        </div>

        {/* Voltage Restrictions */}
        <div className="flex items-start gap-1.5">
          <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
          <p className="leading-snug text-slate-700 dark:text-slate-300">
            <span className="font-semibold text-slate-900 dark:text-white">Electrical: </span>
            {pin.voltage.note}
          </p>
        </div>

        {/* Special Hardware Restrictions (Input-only / Boot-strapping / ADC2) */}
        {(pin.inputOnly || pin.bootStrapping || (pin.restrictions && pin.restrictions.length > 0)) && (
          <div className="flex items-start gap-1.5 rounded bg-amber-50 p-1.5 text-[11px] text-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              {pin.restrictions?.[0] ??
                (pin.inputOnly
                  ? 'Input-only pin — cannot drive digital outputs.'
                  : 'Boot-strapping pin — check startup state.')}
            </span>
          </div>
        )}

        {/* Connection Status */}
        <div className="flex items-start gap-1.5 border-t border-slate-200 pt-1.5 text-[11px] dark:border-slate-800">
          <CheckCircle2
            className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
              connectionCount > 0 ? 'text-emerald-500' : 'text-slate-400'
            }`}
          />
          <p className="text-slate-600 dark:text-slate-300">
            {connectionCount > 0 ? (
              <>
                Connected ({connectionCount}):{' '}
                <span className="font-mono text-slate-900 dark:text-white">
                  {connectedPeers.slice(0, 3).join(', ')}
                  {connectedPeers.length > 3 ? ` +${connectedPeers.length - 3}` : ''}
                </span>
              </>
            ) : (
              'Available — click to start or complete a wire'
            )}
          </p>
        </div>
      </div>
    </div>
  );
}
