'use client';

import React from 'react';
import type { HardwareBoardDefinition, PinDefinition } from '@/features/hardware/board-metadata';
import { getLocalPinPositionPx } from '@/features/hardware/board-renderer';

export interface PinVisualStatus {
  isConnected: boolean;
  isSelected: boolean;
  isWireOrigin: boolean;
  isHighlightedByWire: boolean;
  severity?: 'error' | 'warning';
}

interface PinRendererProps {
  instanceId: string;
  nodeLabel: string;
  definition: HardwareBoardDefinition;
  pinStatuses: Map<string, PinVisualStatus>;
  hoveredPinKey: string | null;
  wiringMode: boolean;
  onPinClick: (instanceId: string, pin: PinDefinition, e: React.MouseEvent | React.KeyboardEvent) => void;
  onPinHover: (instanceId: string, pin: PinDefinition | null, clientX?: number, clientY?: number) => void;
}

function getPinBaseColors(pin: PinDefinition, kind: HardwareBoardDefinition['kind']) {
  if (kind === 'breadboard') {
    return { ring: '#94A3B8', core: '#1E293B' };
  }
  switch (pin.type) {
    case 'power':
      return { ring: '#F59E0B', core: '#7F1D1D' };
    case 'ground':
      return { ring: '#CBD5E1', core: '#0F172A' };
    case 'analog':
      return { ring: '#EAB308', core: '#1E293B' };
    case 'communication':
      return { ring: '#38BDF8', core: '#0C4A6E' };
    case 'reset':
    case 'reference':
      return { ring: '#F472B6', core: '#1E293B' };
    default:
      return { ring: '#D4AF37', core: '#111827' };
  }
}

export const PinRenderer = React.memo(function PinRenderer({
  instanceId,
  nodeLabel,
  definition,
  pinStatuses,
  hoveredPinKey,
  wiringMode,
  onPinClick,
  onPinHover,
}: PinRendererProps) {
  const isBreadboard = definition.kind === 'breadboard';

  return (
    <g>
      {definition.pins.map((pin) => {
        const pos = getLocalPinPositionPx(pin);
        const key = `${instanceId}::${pin.id}`;
        const status = pinStatuses.get(key);
        const isHovered = hoveredPinKey === key;
        const colors = getPinBaseColors(pin, definition.kind);

        const isActiveRing =
          isHovered ||
          status?.isSelected ||
          status?.isWireOrigin ||
          status?.isHighlightedByWire ||
          Boolean(status?.severity);

        let ringStroke = '#22D3EE';
        if (status?.severity === 'error') ringStroke = '#EF4444';
        else if (status?.severity === 'warning') ringStroke = '#F59E0B';
        else if (status?.isWireOrigin) ringStroke = '#38BDF8';
        else if (status?.isHighlightedByWire) ringStroke = '#22D3EE';

        // Breadboard has 400 holes; keep tabIndex on non-breadboard pins and connected/rail/column-1 breadboard pins to keep keyboard navigation ergonomic
        const isKeyboardFocusable =
          !isBreadboard ||
          status?.isConnected ||
          status?.isSelected ||
          pin.id === 'TP+1' ||
          pin.id === 'TN-1' ||
          pin.id === 'A1' ||
          pin.id === 'E1' ||
          pin.id === 'F1' ||
          pin.id === 'J1' ||
          pin.id.endsWith('10') ||
          pin.id.endsWith('15');

        return (
          <g
            key={pin.id}
            transform={`translate(${pos.x}, ${pos.y})`}
            role="button"
            tabIndex={isKeyboardFocusable ? 0 : -1}
            data-testid={`pin-${instanceId}-${pin.id}`}
            aria-label={`${nodeLabel} pin ${pin.label} (${pin.id}, ${pin.type}, ${pin.voltage.nominal}V${
              status?.isConnected ? ', connected' : ', available'
            })`}
            className="cursor-crosshair outline-none focus-visible:outline-none"
            onPointerDown={(e) => {
              // Prevent component drag when clicking directly on an electrical pin
              e.stopPropagation();
            }}
            onClick={(e) => {
              e.stopPropagation();
              onPinClick(instanceId, pin, e);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                onPinClick(instanceId, pin, e);
              }
            }}
            onMouseEnter={(e) => onPinHover(instanceId, pin, e.clientX, e.clientY)}
            onMouseMove={(e) => onPinHover(instanceId, pin, e.clientX, e.clientY)}
            onMouseLeave={() => onPinHover(instanceId, null)}
            onFocus={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              onPinHover(instanceId, pin, rect.left + rect.width / 2, rect.top);
            }}
            onBlur={() => onPinHover(instanceId, null)}
          >
            {/* Invisible generous hit area for accurate mouse/touch pin targeting */}
            <circle r={isBreadboard ? 5.6 : 6.4} fill="transparent" />

            {/* Physical Socket / Annular Pad */}
            {isBreadboard ? (
              <rect
                x={-3.2}
                y={-3.2}
                width={6.4}
                height={6.4}
                rx={1}
                fill={status?.isConnected ? '#0F172A' : '#334155'}
                stroke={isHovered ? '#0284C7' : '#94A3B8'}
                strokeWidth={isHovered ? 1.4 : 0.7}
              />
            ) : definition.id === 'arduino-uno-r3' && pin.headerGroup !== 'icsp' ? (
              // Recessed Female Header Socket
              <>
                <rect x={-4.1} y={-4.1} width={8.2} height={8.2} rx={1} fill="#1E293B" stroke="#475569" strokeWidth={0.7} />
                <rect x={-2.3} y={-2.3} width={4.6} height={4.6} rx={0.5} fill={status?.isConnected ? '#22D3EE' : '#090D14'} />
              </>
            ) : (
              // Plated Through-Hole Gold/Silver Annular Ring
              <>
                <circle r={4.2} fill={colors.ring} stroke="#0F172A" strokeWidth={0.7} />
                <circle r={2.0} fill={status?.isConnected ? '#22D3EE' : colors.core} />
              </>
            )}

            {/* Connected Pin Indicator Dot */}
            {status?.isConnected && (
              <circle
                r={isBreadboard ? 2.4 : 2.2}
                fill={status.severity === 'error' ? '#EF4444' : '#22D3EE'}
                className="pointer-events-none"
              />
            )}

            {/* Hover / Selection / Wire Origin / Conflict Halo */}
            {isActiveRing && (
              <circle
                r={isBreadboard ? 5.2 : 6.0}
                fill={status?.isWireOrigin ? 'rgba(56, 189, 248, 0.22)' : 'none'}
                stroke={ringStroke}
                strokeWidth={status?.isWireOrigin || status?.severity ? 2.0 : 1.6}
                className="pointer-events-none"
              />
            )}

            {/* Subtle Wiring-Mode Readiness Cue on Hover */}
            {wiringMode && isHovered && !status?.isWireOrigin && (
              <circle
                r={7.8}
                fill="none"
                stroke="#38BDF8"
                strokeWidth={1}
                strokeDasharray="2 2"
                className="pointer-events-none"
              />
            )}
          </g>
        );
      })}
    </g>
  );
});
