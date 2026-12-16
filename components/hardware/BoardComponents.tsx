'use client';

import React from 'react';
import type { CircuitComponentNode } from '@/types';
import type { HardwareBoardDefinition } from '@/features/hardware/board-metadata';
import { getComponentDimensionsPx, mmToPx } from '@/features/hardware/board-renderer';
import { BB_Y } from '@/features/hardware/breadboard';

import type { SimulationNodeVisual } from '@/features/simulation/types/simulation.types';

interface BoardComponentsProps {
  definition: HardwareBoardDefinition;
  node: CircuitComponentNode;
  simVisual?: SimulationNodeVisual;
}

function getResistorBands(ohms: number): [string, string, string, string] {
  const map: Record<number, [string, string, string, string]> = {
    220: ['#DC2626', '#DC2626', '#78350F', '#D97706'], // Red Red Brown Gold
    330: ['#EA580C', '#EA580C', '#78350F', '#D97706'], // Orange Orange Brown Gold
    1000: ['#78350F', '#111827', '#DC2626', '#D97706'], // Brown Black Red Gold
    4700: ['#EAB308', '#7C3AED', '#DC2626', '#D97706'], // Yellow Violet Red Gold
    10000: ['#78350F', '#111827', '#EA580C', '#D97706'], // Brown Black Orange Gold
  };
  return map[ohms] ?? map[220];
}

export const BoardComponents = React.memo(function BoardComponents({
  definition,
  node,
  simVisual,
}: BoardComponentsProps) {
  const { width, height } = getComponentDimensionsPx(definition);

  // ===========================================================================
  // 1. ARDUINO UNO R3 — Authentic Teal-Blue PCB with DIP ATmega328P, USB-B, DC Jack
  // ===========================================================================
  if (definition.id === 'arduino-uno-r3') {
    // Authentic beveled right edge path of Arduino Uno R3
    const outlinePath = `
      M 4 0
      L ${mmToPx(66.0)} 0
      L ${mmToPx(66.0)} ${mmToPx(5.2)}
      L ${width} ${mmToPx(7.8)}
      L ${width} ${mmToPx(46.2)}
      L ${mmToPx(66.0)} ${mmToPx(48.8)}
      L ${mmToPx(66.0)} ${height}
      L 4 ${height}
      Q 0 ${height} 0 ${height - 4}
      L 0 4
      Q 0 0 4 0 Z
    `;

    return (
      <g className="pointer-events-none">
        {/* PCB Solder Mask Body */}
        <path
          d={outlinePath}
          fill="url(#pcb-arduino-blue)"
          stroke="#004C59"
          strokeWidth={1.5}
        />

        {/* Subtle Copper Trace Art Under Solder Mask */}
        <g stroke="#008FA6" strokeWidth={1.1} fill="none" opacity={0.48}>
          <path d={`M ${mmToPx(34)} ${mmToPx(12)} L ${mmToPx(34)} ${mmToPx(24)} L ${mmToPx(39)} ${mmToPx(28)}`} />
          <path d={`M ${mmToPx(37)} ${mmToPx(12)} L ${mmToPx(37)} ${mmToPx(23)} L ${mmToPx(42)} ${mmToPx(28)}`} />
          <path d={`M ${mmToPx(47)} ${mmToPx(12)} L ${mmToPx(47)} ${mmToPx(24)} L ${mmToPx(50)} ${mmToPx(28)}`} />
          <path d={`M ${mmToPx(51)} ${mmToPx(42)} L ${mmToPx(51)} ${mmToPx(38)} L ${mmToPx(48)} ${mmToPx(35)}`} />
          <path d={`M ${mmToPx(54)} ${mmToPx(42)} L ${mmToPx(54)} ${mmToPx(38)} L ${mmToPx(51)} ${mmToPx(35)}`} />
          <path d={`M ${mmToPx(16)} ${mmToPx(22)} L ${mmToPx(24)} ${mmToPx(22)} L ${mmToPx(28)} ${mmToPx(26)}`} />
        </g>

        {/* 4 Plated Mounting Holes */}
        {definition.mountingHoles?.map((h, i) => (
          <g key={`uno-hole-${i}`}>
            <circle cx={mmToPx(h.x)} cy={mmToPx(h.y)} r={mmToPx(h.diameterMm / 2) + 2.2} fill="#EAB308" opacity={0.85} />
            <circle cx={mmToPx(h.x)} cy={mmToPx(h.y)} r={mmToPx(h.diameterMm / 2)} fill="#080E1A" stroke="#94A3B8" strokeWidth={0.8} />
          </g>
        ))}

        {/* USB Type-B Connector (Brushed Steel Housing overhanging left edge) */}
        <g>
          <rect
            x={-16}
            y={mmToPx(9.2)}
            width={mmToPx(16.2)}
            height={mmToPx(12.2)}
            rx={2}
            fill="url(#metal-steel)"
            stroke="#475569"
            strokeWidth={1.2}
          />
          <rect x={-16} y={mmToPx(10.6)} width={8} height={mmToPx(9.4)} fill="#64748B" opacity={0.35} />
          <line x1={mmToPx(6.5)} y1={mmToPx(9.2)} x2={mmToPx(6.5)} y2={mmToPx(21.4)} stroke="#475569" strokeWidth={0.9} opacity={0.6} />
          <text x={mmToPx(3.5)} y={mmToPx(16.0)} fill="#334155" fontSize="6" fontWeight="700" fontFamily="var(--font-mono)" textAnchor="middle">
            USB-B
          </text>
        </g>

        {/* DC Barrel Power Jack (Bottom Left) */}
        <g>
          <rect
            x={-8}
            y={mmToPx(37.6)}
            width={mmToPx(14.5)}
            height={mmToPx(9.2)}
            rx={1.5}
            fill="#181C24"
            stroke="#0F172A"
            strokeWidth={1.2}
          />
          <rect x={-8} y={mmToPx(39.4)} width={mmToPx(3.2)} height={mmToPx(5.6)} fill="#0B0F17" />
          <rect x={mmToPx(6.5)} y={mmToPx(38.8)} width={mmToPx(5.5)} height={mmToPx(6.8)} fill="#252B36" />
          <text x={mmToPx(4.2)} y={mmToPx(43.0)} fill="#94A3B8" fontSize="5" fontFamily="var(--font-mono)" textAnchor="middle">
            7-12V
          </text>
        </g>

        {/* Tactile Reset Button (Top Left) */}
        <g>
          <rect
            x={mmToPx(4.8)}
            y={mmToPx(2.2)}
            width={mmToPx(6.4)}
            height={mmToPx(5.2)}
            rx={1.5}
            fill="#CBD5E1"
            stroke="#475569"
            strokeWidth={1}
          />
          <circle cx={mmToPx(8.0)} cy={mmToPx(4.8)} r={mmToPx(1.55)} fill="#DC2626" stroke="#991B1B" strokeWidth={0.8} />
          <circle cx={mmToPx(7.6)} cy={mmToPx(4.4)} r={2.2} fill="#FCA5A5" opacity={0.55} />
        </g>

        {/* ATmega16U2 USB Interface QFN Chip */}
        <g>
          <rect
            x={mmToPx(15.2)}
            y={mmToPx(14.5)}
            width={mmToPx(5.4)}
            height={mmToPx(5.4)}
            rx={1}
            fill="#181B22"
            stroke="#334155"
            strokeWidth={0.8}
          />
          <circle cx={mmToPx(16.2)} cy={mmToPx(15.5)} r={1.2} fill="#64748B" />
          <text x={mmToPx(17.9)} y={mmToPx(17.8)} fill="#94A3B8" fontSize="4.2" fontFamily="var(--font-mono)" textAnchor="middle">
            16U2
          </text>
        </g>

        {/* 16 MHz Crystal Oscillator */}
        <rect
          x={mmToPx(15.0)}
          y={mmToPx(22.4)}
          width={mmToPx(5.2)}
          height={mmToPx(2.6)}
          rx={3}
          fill="url(#metal-steel)"
          stroke="#475569"
          strokeWidth={0.8}
        />

        {/* SOT-223 5V Voltage Regulator & Electrolytic Capacitors */}
        <rect
          x={mmToPx(14.6)}
          y={mmToPx(34.0)}
          width={mmToPx(6.2)}
          height={mmToPx(4.2)}
          rx={1}
          fill="#1E242E"
          stroke="#475569"
          strokeWidth={0.8}
        />
        <rect x={mmToPx(15.8)} y={mmToPx(32.8)} width={mmToPx(3.8)} height={mmToPx(1.4)} fill="#CBD5E1" />
        {[
          { cx: 19.6, cy: 42.6 },
          { cx: 24.4, cy: 42.6 },
        ].map((cap, idx) => (
          <g key={`cap-${idx}`}>
            <rect x={mmToPx(cap.cx - 2.3)} y={mmToPx(cap.cy - 2.3)} width={mmToPx(4.6)} height={mmToPx(4.6)} rx={1.5} fill="#0F172A" />
            <circle cx={mmToPx(cap.cx)} cy={mmToPx(cap.cy)} r={mmToPx(1.9)} fill="url(#metal-steel)" stroke="#64748B" strokeWidth={0.8} />
            <path d={`M ${mmToPx(cap.cx - 1.9)} ${mmToPx(cap.cy)} A ${mmToPx(1.9)} ${mmToPx(1.9)} 0 0 1 ${mmToPx(cap.cx + 1.9)} ${mmToPx(cap.cy)} Z`} fill="#1E293B" opacity={0.45} />
          </g>
        ))}

        {/* ATmega328P-PU 28-Pin DIP Microcontroller in IC Socket */}
        <g>
          {/* Socket Body */}
          <rect
            x={mmToPx(26.5)}
            y={mmToPx(28.0)}
            width={mmToPx(34.5)}
            height={mmToPx(10.4)}
            rx={1.5}
            fill="#0F131A"
            stroke="#334155"
            strokeWidth={1}
          />
          {/* 14 Top + 14 Bottom Silver DIP Leads */}
          {Array.from({ length: 14 }).map((_, i) => {
            const px = mmToPx(28.0 + i * 2.42);
            return (
              <React.Fragment key={`dip-pin-${i}`}>
                <rect x={px - 1.5} y={mmToPx(26.9)} width={3} height={5} fill="#CBD5E1" />
                <rect x={px - 1.5} y={mmToPx(38.4) - 2} width={3} height={5} fill="#CBD5E1" />
              </React.Fragment>
            );
          })}
          {/* IC Epoxy Package */}
          <rect
            x={mmToPx(27.2)}
            y={mmToPx(28.9)}
            width={mmToPx(33.1)}
            height={mmToPx(8.6)}
            rx={1}
            fill="#1C2029"
            stroke="#334155"
            strokeWidth={0.7}
          />
          {/* Pin 1 Orientation Notch */}
          <path
            d={`M ${mmToPx(27.2)} ${mmToPx(31.8)} A 6 6 0 0 1 ${mmToPx(27.2)} ${mmToPx(34.6)}`}
            fill="#0B0F17"
            stroke="#475569"
            strokeWidth={0.8}
          />
          <text
            x={mmToPx(44.2)}
            y={mmToPx(34.2)}
            fill="#CBD5E1"
            fontSize="7.4"
            fontWeight="700"
            fontFamily="var(--font-mono)"
            textAnchor="middle"
            letterSpacing="0.8"
          >
            ATMEGA328P-PU
          </text>
        </g>

        {/* SMD Indicator LEDs (ON Green, L Amber driven by D13, TX/RX UART) */}
        <g>
          {/* ON LED */}
          <rect x={mmToPx(58.0)} y={mmToPx(16.6)} width={9} height={5} rx={1} fill="#1E293B" />
          <rect x={mmToPx(58.3)} y={mmToPx(16.85)} width={5.5} height={3.2} rx={0.8} fill="#22C55E" />
          {/* L LED (Pin 13) */}
          <rect x={mmToPx(49.8)} y={mmToPx(16.6)} width={9} height={5} rx={1} fill="#1E293B" />
          {(() => {
            const lDuty = simVisual?.builtinLedBrightness ?? 0.35;
            const isSimActive = simVisual !== undefined;
            return (
              <>
                {isSimActive && lDuty > 0.05 && (
                  <circle
                    cx={mmToPx(50.7)}
                    cy={mmToPx(17.2)}
                    r={9}
                    fill="#F59E0B"
                    opacity={Math.min(0.65, lDuty * 0.65)}
                  />
                )}
                <rect
                  x={mmToPx(50.1)}
                  y={mmToPx(16.85)}
                  width={5.5}
                  height={3.2}
                  rx={0.8}
                  fill={isSimActive ? (lDuty > 0.05 ? '#FBBF24' : '#451A03') : '#F59E0B'}
                  opacity={isSimActive ? Math.max(0.35, lDuty) : 1}
                />
              </>
            );
          })()}
          {/* TX & RX LEDs */}
          <rect
            x={mmToPx(26.2)}
            y={mmToPx(23.5)}
            width={8}
            height={4.5}
            rx={0.8}
            fill={simVisual?.uartTxActive ? '#FBBF24' : '#F59E0B'}
            opacity={simVisual !== undefined ? (simVisual.uartTxActive ? 1 : 0.25) : 0.85}
          />
          <rect
            x={mmToPx(26.2)}
            y={mmToPx(26.7)}
            width={8}
            height={4.5}
            rx={0.8}
            fill={simVisual?.uartRxActive ? '#38BDF8' : '#F59E0B'}
            opacity={simVisual !== undefined ? (simVisual.uartRxActive ? 1 : 0.25) : 0.85}
          />
        </g>

        {/* Female Header Plastic Housings */}
        {/* Top 10-pin */}
        <rect x={mmToPx(16.5)} y={mmToPx(0.9)} width={mmToPx(25.8)} height={mmToPx(3.3)} rx={1} fill="#11161F" stroke="#334155" strokeWidth={0.8} />
        {/* Top 8-pin */}
        <rect x={mmToPx(43.4)} y={mmToPx(0.9)} width={mmToPx(20.8)} height={mmToPx(3.3)} rx={1} fill="#11161F" stroke="#334155" strokeWidth={0.8} />
        {/* Bottom Power 8-pin (includes NC slot) */}
        <rect x={mmToPx(24.0)} y={mmToPx(49.2)} width={mmToPx(20.7)} height={mmToPx(3.3)} rx={1} fill="#11161F" stroke="#334155" strokeWidth={0.8} />
        {/* Bottom Analog 6-pin */}
        <rect x={mmToPx(46.8)} y={mmToPx(49.2)} width={mmToPx(15.6)} height={mmToPx(3.3)} rx={1} fill="#11161F" stroke="#334155" strokeWidth={0.8} />
        {/* ICSP 2x3 Plastic Base */}
        <rect x={mmToPx(61.8)} y={mmToPx(23.1)} width={mmToPx(5.1)} height={mmToPx(7.7)} rx={1} fill="#11161F" stroke="#475569" strokeWidth={0.7} />
      </g>
    );
  }

  // ===========================================================================
  // 2. ESP32 DEVKIT V1 (30-Pin DOIT ESP-WROOM-32) — Matte Charcoal PCB + Metallic Shield
  // ===========================================================================
  if (definition.id === 'esp32-devkit-v1') {
    return (
      <g className="pointer-events-none">
        {/* Matte Charcoal PCB Body */}
        <rect
          x={0}
          y={0}
          width={width}
          height={height}
          rx={5}
          fill="url(#pcb-esp32-dark)"
          stroke="#334155"
          strokeWidth={1.3}
        />

        {/* PCB Meander Wi-Fi 2.4GHz Antenna on Left Edge */}
        <g>
          <rect x={2} y={mmToPx(5.0)} width={mmToPx(6.8)} height={mmToPx(18.0)} rx={2} fill="#0F141D" stroke="#273244" strokeWidth={0.7} />
          <path
            d={`M ${mmToPx(7.5)} ${mmToPx(21.2)} H ${mmToPx(2.2)} V ${mmToPx(18.6)} H ${mmToPx(6.2)} V ${mmToPx(16.0)} H ${mmToPx(2.2)} V ${mmToPx(13.4)} H ${mmToPx(6.2)} V ${mmToPx(10.8)} H ${mmToPx(2.2)} V ${mmToPx(8.2)} H ${mmToPx(7.5)}`}
            fill="none"
            stroke="#D4AF37"
            strokeWidth={2.2}
            strokeLinecap="square"
          />
        </g>

        {/* Metallic ESP-WROOM-32 RF Shield */}
        <g>
          <rect
            x={mmToPx(8.2)}
            y={mmToPx(5.0)}
            width={mmToPx(20.4)}
            height={mmToPx(18.0)}
            rx={2}
            fill="url(#metal-shield)"
            stroke="#64748B"
            strokeWidth={1.2}
          />
          <rect
            x={mmToPx(9.1)}
            y={mmToPx(5.9)}
            width={mmToPx(18.6)}
            height={mmToPx(16.2)}
            rx={1.5}
            fill="none"
            stroke="#94A3B8"
            strokeWidth={0.6}
            opacity={0.7}
          />
          <text x={mmToPx(18.4)} y={mmToPx(11.8)} fill="#1E293B" fontSize="6.8" fontWeight="800" fontFamily="var(--font-mono)" textAnchor="middle">
            ESP-WROOM-32
          </text>
          <text x={mmToPx(18.4)} y={mmToPx(15.2)} fill="#334155" fontSize="5" fontWeight="600" fontFamily="var(--font-mono)" textAnchor="middle">
            2.4GHz Wi-Fi · BLE
          </text>
          <text x={mmToPx(18.4)} y={mmToPx(18.4)} fill="#475569" fontSize="4.6" fontFamily="var(--font-mono)" textAnchor="middle">
            FCC ID: 2AC7Z-ESPWROOM32
          </text>
        </g>

        {/* CP2102 USB-to-UART Bridge QFN IC */}
        <rect
          x={mmToPx(37.2)}
          y={mmToPx(11.0)}
          width={mmToPx(5.4)}
          height={mmToPx(5.4)}
          rx={0.8}
          fill="#0B0F17"
          stroke="#475569"
          strokeWidth={0.8}
        />
        <text x={mmToPx(39.9)} y={mmToPx(14.3)} fill="#94A3B8" fontSize="4" fontFamily="var(--font-mono)" textAnchor="middle">
          CP2102
        </text>

        {/* AMS1117-3.3 Voltage Regulator */}
        <rect
          x={mmToPx(30.4)}
          y={mmToPx(17.5)}
          width={mmToPx(5.4)}
          height={mmToPx(3.6)}
          rx={0.8}
          fill="#0B0F17"
          stroke="#475569"
          strokeWidth={0.7}
        />
        <rect x={mmToPx(31.4)} y={mmToPx(16.6)} width={mmToPx(3.4)} height={mmToPx(1.0)} fill="#CBD5E1" />

        {/* EN and BOOT Tactile Micro Switches */}
        {[
          { y: 6.2 },
          { y: 18.8 },
        ].map((sw, idx) => (
          <g key={`esp-sw-${idx}`}>
            <rect x={mmToPx(45.5)} y={mmToPx(sw.y)} width={mmToPx(4.0)} height={mmToPx(3.0)} rx={0.8} fill="#CBD5E1" stroke="#475569" strokeWidth={0.7} />
            <circle cx={mmToPx(47.5)} cy={mmToPx(sw.y + 1.5)} r={3.6} fill="#1E293B" />
          </g>
        ))}

        {/* Micro-USB Port (Right Edge) */}
        <rect
          x={mmToPx(49.2)}
          y={mmToPx(10.0)}
          width={mmToPx(7.2)}
          height={mmToPx(8.0)}
          rx={1.5}
          fill="url(#metal-steel)"
          stroke="#475569"
          strokeWidth={1}
        />

        {/* Red Power LED & Blue GPIO2 LED */}
        <rect x={mmToPx(44.2)} y={mmToPx(11.6)} width={6} height={3.8} rx={0.6} fill="#EF4444" />
        <rect x={mmToPx(44.2)} y={mmToPx(15.2)} width={6} height={3.8} rx={0.6} fill="#3B82F6" />

        {/* 4 Mounting Holes */}
        {definition.mountingHoles?.map((h, i) => (
          <g key={`esp-hole-${i}`}>
            <circle cx={mmToPx(h.x)} cy={mmToPx(h.y)} r={mmToPx(h.diameterMm / 2) + 1.8} fill="#D4AF37" opacity={0.85} />
            <circle cx={mmToPx(h.x)} cy={mmToPx(h.y)} r={mmToPx(h.diameterMm / 2)} fill="#080E1A" />
          </g>
        ))}

        {/* Dual 15-Pin Header Strips */}
        <rect x={mmToPx(9.8)} y={mmToPx(0.6)} width={mmToPx(38.4)} height={mmToPx(2.4)} rx={0.8} fill="#090D14" opacity={0.85} />
        <rect x={mmToPx(9.8)} y={mmToPx(25.0)} width={mmToPx(38.4)} height={mmToPx(2.4)} rx={0.8} fill="#090D14" opacity={0.85} />
      </g>
    );
  }

  // ===========================================================================
  // 3. ARDUINO NANO V3 (Classic ATmega328P TQFP-32 + Mini-B USB)
  // ===========================================================================
  if (definition.id === 'arduino-nano-v3') {
    return (
      <g className="pointer-events-none">
        <rect x={0} y={0} width={width} height={height} rx={3} fill="url(#pcb-arduino-blue)" stroke="#004C59" strokeWidth={1.3} />

        {/* Mini-B USB Connector (Left Edge) */}
        <rect x={-9} y={mmToPx(5.0)} width={mmToPx(9.6)} height={mmToPx(8.0)} rx={1.5} fill="url(#metal-steel)" stroke="#475569" strokeWidth={1} />

        {/* 45-degree Rotated ATmega328P TQFP-32 Chip */}
        <g transform={`translate(${mmToPx(21.2)} ${mmToPx(9.0)}) rotate(45)`}>
          <rect x={-17} y={-17} width={34} height={34} rx={1.5} fill="#181C24" stroke="#CBD5E1" strokeWidth={1.2} strokeDasharray="2 1.8" />
          <circle cx={-11} cy={-11} r={1.8} fill="#94A3B8" />
          <text x={0} y={2} fill="#CBD5E1" fontSize="4.6" fontFamily="var(--font-mono)" textAnchor="middle">
            328P
          </text>
        </g>

        {/* Tactile Reset Button */}
        <rect x={mmToPx(29.8)} y={mmToPx(7.0)} width={mmToPx(4.2)} height={mmToPx(4.0)} rx={1} fill="#CBD5E1" stroke="#475569" strokeWidth={0.8} />
        <circle cx={mmToPx(31.9)} cy={mmToPx(9.0)} r={4.2} fill="#F8FAFC" stroke="#64748B" strokeWidth={0.7} />

        {/* Right-edge ICSP 2x3 visual pins */}
        <rect x={mmToPx(39.4)} y={mmToPx(5.5)} width={mmToPx(4.4)} height={mmToPx(7.0)} rx={0.8} fill="#11161F" />
        {[0, 1].map((c) =>
          [0, 1, 2].map((r) => (
            <circle key={`nano-icsp-${c}-${r}`} cx={mmToPx(40.6 + c * 2.0)} cy={mmToPx(6.8 + r * 2.2)} r={1.8} fill="#D4AF37" />
          ))
        )}

        {/* SMD LEDs */}
        <rect x={mmToPx(10.5)} y={mmToPx(5.4)} width={5} height={3} fill="#22C55E" />
        <rect
          x={mmToPx(10.5)}
          y={mmToPx(11.8)}
          width={5}
          height={3}
          fill={simVisual !== undefined ? ((simVisual.builtinLedBrightness ?? 0) > 0.05 ? '#FBBF24' : '#451A03') : '#F59E0B'}
        />
      </g>
    );
  }

  // ===========================================================================
  // 4. RASPBERRY PI PICO (RP2040 Rev 3 — Emerald PCB, Castellated Pads, BOOTSEL)
  // ===========================================================================
  if (definition.id === 'raspberry-pi-pico') {
    return (
      <g className="pointer-events-none">
        <rect x={0} y={0} width={width} height={height} rx={3} fill="url(#pcb-pico-green)" stroke="#073D22" strokeWidth={1.3} />

        {/* Subtle Copper Traces */}
        <g stroke="#15803D" strokeWidth={0.9} fill="none" opacity={0.55}>
          <path d={`M ${mmToPx(18)} ${mmToPx(5)} L ${mmToPx(22)} ${mmToPx(8)}`} />
          <path d={`M ${mmToPx(28)} ${mmToPx(5)} L ${mmToPx(25)} ${mmToPx(8)}`} />
          <path d={`M ${mmToPx(22)} ${mmToPx(13)} L ${mmToPx(18)} ${mmToPx(16)}`} />
        </g>

        {/* Micro-USB Port (Left Edge) */}
        <rect x={-8} y={mmToPx(6.6)} width={mmToPx(7.6)} height={mmToPx(7.8)} rx={1.4} fill="url(#metal-steel)" stroke="#475569" strokeWidth={1} />

        {/* White BOOTSEL Button */}
        <rect x={mmToPx(10.2)} y={mmToPx(8.0)} width={mmToPx(4.8)} height={mmToPx(4.2)} rx={1} fill="#E2E8F0" stroke="#475569" strokeWidth={0.8} />
        <rect x={mmToPx(11.3)} y={mmToPx(8.9)} width={mmToPx(2.6)} height={mmToPx(2.4)} rx={0.6} fill="#FFFFFF" stroke="#94A3B8" strokeWidth={0.7} />

        {/* Winbond 2MB QSPI Flash SOIC-8 */}
        <rect x={mmToPx(16.4)} y={mmToPx(7.6)} width={mmToPx(4.2)} height={mmToPx(5.2)} rx={0.8} fill="#181C24" stroke="#475569" strokeWidth={0.7} />

        {/* Central RP2040 QFN-56 Chip */}
        <g>
          <rect
            x={mmToPx(22.0)}
            y={mmToPx(7.0)}
            width={mmToPx(7.0)}
            height={mmToPx(7.0)}
            rx={1}
            fill="#141820"
            stroke="#64748B"
            strokeWidth={0.9}
          />
          <text x={mmToPx(25.5)} y={mmToPx(10.9)} fill="#E2E8F0" fontSize="5" fontWeight="700" fontFamily="var(--font-mono)" textAnchor="middle">
            RP2040
          </text>
        </g>

        {/* Green Onboard GP25 LED */}
        <rect x={mmToPx(7.5)} y={mmToPx(5.2)} width={6} height={3.5} rx={0.6} fill="#22C55E" />

        {/* 4 Mounting Holes */}
        {definition.mountingHoles?.map((h, i) => (
          <g key={`pico-hole-${i}`}>
            <circle cx={mmToPx(h.x)} cy={mmToPx(h.y)} r={mmToPx(h.diameterMm / 2) + 1.5} fill="#D4AF37" />
            <circle cx={mmToPx(h.x)} cy={mmToPx(h.y)} r={mmToPx(h.diameterMm / 2)} fill="#080E1A" />
          </g>
        ))}
      </g>
    );
  }

  // ===========================================================================
  // 5. HALF-SIZE 400-POINT SOLDERLESS BREADBOARD
  // ===========================================================================
  if (definition.kind === 'breadboard') {
    return (
      <g className="pointer-events-none">
        {/* Outer Molded Off-White ABS Housing */}
        <rect
          x={0}
          y={0}
          width={width}
          height={height}
          rx={6}
          fill="url(#breadboard-abs)"
          stroke="#CBD5E1"
          strokeWidth={1.5}
        />
        {/* Rail Divider Grooves */}
        <line x1={6} y1={mmToPx(8.9)} x2={width - 6} y2={mmToPx(8.9)} stroke="#CBD5E1" strokeWidth={1} />
        <line x1={6} y1={mmToPx(46.1)} x2={width - 6} y2={mmToPx(46.1)} stroke="#CBD5E1" strokeWidth={1} />
        {/* Recessed Central IC Channel */}
        <rect
          x={8}
          y={mmToPx(BB_Y.CENTER_CHANNEL_Y - 2.3)}
          width={width - 16}
          height={mmToPx(4.6)}
          rx={2}
          fill="#E2E8F0"
          stroke="#CBD5E1"
          strokeWidth={0.8}
        />
      </g>
    );
  }

  // ===========================================================================
  // 5B. ARDUINO MEGA 2560 & ESP8266 NODEMCU BOARDS
  // ===========================================================================
  if (definition.id === 'arduino-mega-2560') {
    const lDuty = simVisual?.builtinLedBrightness ?? 0.35;
    const isSimActive = simVisual !== undefined;
    return (
      <g className="pointer-events-none">
        <rect x={0} y={0} width={width} height={height} rx={6} fill="url(#pcb-arduino-blue)" stroke="#004C59" strokeWidth={1.5} />
        <rect x={-14} y={mmToPx(9.2)} width={mmToPx(14.5)} height={mmToPx(12.0)} rx={2} fill="url(#metal-steel)" stroke="#475569" strokeWidth={1.2} />
        <rect x={-8} y={mmToPx(37.6)} width={mmToPx(14.5)} height={mmToPx(9.2)} rx={1.5} fill="#181C24" stroke="#0F172A" strokeWidth={1.2} />
        {/* ATmega2560 TQFP-100 Package */}
        <rect x={mmToPx(34)} y={mmToPx(20)} width={mmToPx(16)} height={mmToPx(16)} rx={1.5} fill="#181C24" stroke="#94A3B8" strokeWidth={1} />
        <text x={mmToPx(42)} y={mmToPx(28.5)} fill="#E2E8F0" fontSize="6" fontWeight="700" fontFamily="var(--font-mono)" textAnchor="middle">ATMEGA2560</text>
        {/* ON + L LEDs */}
        <rect x={mmToPx(55)} y={mmToPx(16)} width={7} height={4} rx={0.8} fill="#22C55E" />
        <rect
          x={mmToPx(55)}
          y={mmToPx(21)}
          width={7}
          height={4}
          rx={0.8}
          fill={isSimActive ? (lDuty > 0.05 ? '#FBBF24' : '#451A03') : '#F59E0B'}
        />
        {/* Header Striping */}
        <rect x={mmToPx(16.5)} y={mmToPx(1)} width={mmToPx(75)} height={mmToPx(3.1)} rx={1} fill="#11161F" />
        <rect x={mmToPx(26.5)} y={mmToPx(49.2)} width={mmToPx(64)} height={mmToPx(3.1)} rx={1} fill="#11161F" />
        <rect x={mmToPx(96.5)} y={mmToPx(16)} width={mmToPx(3.1)} height={mmToPx(13)} rx={1} fill="#11161F" />
      </g>
    );
  }

  if (definition.id === 'esp8266-nodemcu') {
    return (
      <g className="pointer-events-none">
        <rect x={0} y={0} width={width} height={height} rx={5} fill="url(#pcb-esp32-dark)" stroke="#334155" strokeWidth={1.3} />
        {/* ESP-12E Metallic Shield */}
        <rect x={mmToPx(8)} y={mmToPx(4.5)} width={mmToPx(19)} height={mmToPx(17)} rx={2} fill="url(#metal-shield)" stroke="#64748B" strokeWidth={1.1} />
        <text x={mmToPx(17.5)} y={mmToPx(12.2)} fill="#1E293B" fontSize="6.5" fontWeight="800" fontFamily="var(--font-mono)" textAnchor="middle">ESP-12E</text>
        <text x={mmToPx(17.5)} y={mmToPx(15.6)} fill="#334155" fontSize="4.8" fontWeight="600" fontFamily="var(--font-mono)" textAnchor="middle">Wi-Fi 802.11</text>
        {/* USB-C / Micro-USB */}
        <rect x={mmToPx(44.5)} y={mmToPx(9.2)} width={mmToPx(6.5)} height={mmToPx(7.6)} rx={1.3} fill="url(#metal-steel)" stroke="#475569" strokeWidth={1} />
        <rect x={mmToPx(5.2)} y={mmToPx(0.6)} width={mmToPx(38.4)} height={mmToPx(2.2)} rx={0.8} fill="#090D14" />
        <rect x={mmToPx(5.2)} y={mmToPx(23.2)} width={mmToPx(38.4)} height={mmToPx(2.2)} rx={0.8} fill="#090D14" />
      </g>
    );
  }

  // ===========================================================================
  // 6. 5MM INDICATOR LED (with Live PWM Brightness & Radiating Glow)
  // ===========================================================================
  if (definition.id === 'passive-led-5mm') {
    const colorKey = node.properties?.ledColor ?? 'red';
    const palette: Record<string, { main: string; glow: string; rim: string }> = {
      red: { main: '#EF4444', glow: '#FCA5A5', rim: '#991B1B' },
      green: { main: '#22C55E', glow: '#86EFAC', rim: '#166534' },
      blue: { main: '#3B82F6', glow: '#93C5FD', rim: '#1E40AF' },
      amber: { main: '#F59E0B', glow: '#FDE68A', rim: '#92400E' },
    };
    const p = palette[colorKey] ?? palette.red;
    const cx = width / 2;
    const isSim = simVisual !== undefined;
    const brightness = isSim ? Math.max(0, Math.min(1, simVisual.ledBrightness ?? 0)) : 0.85;
    return (
      <g className="pointer-events-none" data-led-brightness={brightness.toFixed(2)}>
        {isSim && brightness > 0.05 && (
          <circle
            cx={cx}
            cy={25}
            r={22 + brightness * 10}
            fill={p.glow}
            opacity={brightness * 0.45}
          />
        )}
        <path d={`M ${cx - 6.3} 42 L ${cx - 6.3} 81`} stroke="#CBD5E1" strokeWidth={2.4} strokeLinecap="round" />
        <path d={`M ${cx + 6.3} 42 L ${cx + 6.3} 81`} stroke="#94A3B8" strokeWidth={2.4} strokeLinecap="round" />
        <path d={`M ${cx - 17} 40 L ${cx + 14} 40 L ${cx + 14} 46 L ${cx - 17} 46 Z`} fill={p.rim} />
        <path
          d={`M ${cx - 14} 40 L ${cx - 14} 22 A 14 14 0 0 1 ${cx + 14} 22 L ${cx + 14} 40 Z`}
          fill={isSim && brightness < 0.05 ? '#334155' : p.main}
          stroke={p.rim}
          strokeWidth={1.2}
          opacity={isSim ? 0.35 + brightness * 0.65 : 0.92}
        />
        <path d={`M ${cx - 5} 40 L ${cx - 5} 26 L ${cx - 2} 26`} stroke="#1E293B" strokeWidth={1.8} opacity={0.4} fill="none" />
        <path d={`M ${cx + 5} 40 L ${cx + 5} 24 L ${cx + 1} 28`} stroke="#1E293B" strokeWidth={2.4} opacity={0.45} fill="none" />
        <ellipse cx={cx - 5.5} cy={18} rx={3.2} ry={6.5} fill={p.glow} opacity={isSim ? brightness * 0.85 : 0.65} />
        <text x={cx - 11} y={66} fill="#94A3B8" fontSize="7" fontWeight="700" fontFamily="var(--font-mono)">+</text>
        <text x={cx + 10} y={66} fill="#94A3B8" fontSize="7" fontWeight="700" fontFamily="var(--font-mono)">−</text>
      </g>
    );
  }

  // ===========================================================================
  // 6B. RGB LED & ROTARY POTENTIOMETER
  // ===========================================================================
  if (definition.id === 'passive-rgb-led') {
    const cx = width / 2;
    const isSim = simVisual?.rgb !== undefined;
    const r = Math.round((simVisual?.rgb?.r ?? 0.5) * 255);
    const g = Math.round((simVisual?.rgb?.g ?? 0.5) * 255);
    const b = Math.round((simVisual?.rgb?.b ?? 0.8) * 255);
    const activeGlow = isSim ? (r + g + b) > 15 : true;
    const fillCol = activeGlow ? `rgb(${r}, ${g}, ${b})` : '#334155';
    return (
      <g className="pointer-events-none">
        {isSim && activeGlow && (
          <circle cx={cx} cy={25} r={28} fill={fillCol} opacity={0.38} />
        )}
        {[-19, -6.3, 6.3, 19].map((dx, i) => (
          <path key={`rgb-leg-${i}`} d={`M ${cx + dx} 42 L ${cx + dx} 81`} stroke="#CBD5E1" strokeWidth={2} strokeLinecap="round" />
        ))}
        <rect x={cx - 22} y={40} width={44} height={6} rx={1} fill="#1E293B" />
        <path
          d={`M ${cx - 16} 40 L ${cx - 16} 21 A 16 16 0 0 1 ${cx + 16} 21 L ${cx + 16} 40 Z`}
          fill={fillCol}
          stroke="#475569"
          strokeWidth={1.2}
          opacity={activeGlow ? 0.94 : 0.45}
        />
      </g>
    );
  }

  if (definition.id === 'passive-potentiometer') {
    const ratio = simVisual?.potentiometerRatio ?? node.properties?.potentiometerRatio ?? 0.5;
    const angle = -135 + ratio * 270;
    const cx = width / 2;
    const cy = height / 2 - 4;
    return (
      <g className="pointer-events-none">
        <rect x={8} y={6} width={width - 16} height={height - 20} rx={5} fill="#1E3A8A" stroke="#1D4ED8" strokeWidth={1.2} />
        <circle cx={cx} cy={cy} r={26} fill="#334155" stroke="#94A3B8" strokeWidth={1.5} />
        <g transform={`rotate(${angle} ${cx} ${cy})`}>
          <circle cx={cx} cy={cy} r={19} fill="#0F172A" stroke="#64748B" strokeWidth={1} />
          <line x1={cx} y1={cy - 17} x2={cx} y2={cy - 3} stroke="#22D3EE" strokeWidth={3} strokeLinecap="round" />
        </g>
        <text x={cx} y={height - 18} fill="#94A3B8" fontSize="6.5" fontWeight="700" fontFamily="var(--font-mono)" textAnchor="middle">
          {Math.round(ratio * 100)}%
        </text>
      </g>
    );
  }

  // ===========================================================================
  // 7. 220Ω AXIAL RESISTOR
  // ===========================================================================
  if (definition.id === 'passive-resistor-220') {
    const ohms = node.properties?.resistanceOhms ?? 220;
    const [b1, b2, b3, b4] = getResistorBands(ohms);
    const cy = height / 2;
    return (
      <g className="pointer-events-none">
        <line x1={8} y1={cy} x2={width - 8} y2={cy} stroke="#CBD5E1" strokeWidth={3} strokeLinecap="round" />
        <rect x={22} y={cy - 10} width={56} height={20} rx={8} fill="#E7C89B" stroke="#A6824C" strokeWidth={1.2} />
        <rect x={31} y={cy - 9.5} width={4.8} height={19} fill={b1} />
        <rect x={40} y={cy - 9.5} width={4.8} height={19} fill={b2} />
        <rect x={49} y={cy - 9.5} width={4.8} height={19} fill={b3} />
        <rect x={63} y={cy - 9.5} width={4.8} height={19} fill={b4} />
        <rect x={26} y={cy - 7} width={48} height={3.5} rx={1.5} fill="#FFFFFF" opacity={0.32} />
        <text x={width / 2} y={cy + 17} fill="#94A3B8" fontSize="6.8" fontWeight="700" fontFamily="var(--font-mono)" textAnchor="middle">
          {ohms >= 1000 ? `${ohms / 1000}kΩ` : `${ohms}Ω`}
        </text>
      </g>
    );
  }

  // ===========================================================================
  // 8. 6MM TACTILE PUSHBUTTON (live depressed visual)
  // ===========================================================================
  if (definition.id === 'passive-pushbutton') {
    const pressed = Boolean(simVisual?.buttonPressed ?? node.properties?.pressed);
    return (
      <g className="pointer-events-none" data-button-pressed={pressed ? 'true' : 'false'}>
        <rect x={10} y={10} width={width - 20} height={height - 20} rx={4} fill="#CBD5E1" stroke="#475569" strokeWidth={1.3} />
        <circle cx={16} cy={16} r={2.2} fill="#334155" />
        <circle cx={width - 16} cy={16} r={2.2} fill="#334155" />
        <circle cx={16} cy={height - 16} r={2.2} fill="#334155" />
        <circle cx={width - 16} cy={height - 16} r={2.2} fill="#334155" />
        <circle
          cx={width / 2}
          cy={height / 2}
          r={pressed ? 11.2 : 12.5}
          fill={pressed ? '#0EA5E9' : '#1E293B'}
          stroke={pressed ? '#22D3EE' : '#0F172A'}
          strokeWidth={1.6}
        />
        <circle cx={width / 2 - 3} cy={height / 2 - 3} r={3.5} fill="#94A3B8" opacity={pressed ? 0.85 : 0.45} />
      </g>
    );
  }

  // ===========================================================================
  // 9. HC-SR04 ULTRASONIC SENSOR
  // ===========================================================================
  if (definition.id === 'sensor-hcsr04') {
    return (
      <g className="pointer-events-none">
        <rect x={0} y={0} width={width} height={height} rx={4} fill="url(#pcb-module-blue)" stroke="#1E3A8A" strokeWidth={1.3} />
        {[56, width - 56].map((cx, i) => (
          <g key={`sonar-${i}`}>
            <circle cx={cx} cy={46} r={34} fill="url(#metal-steel)" stroke="#475569" strokeWidth={1.5} />
            <circle cx={cx} cy={46} r={26} fill="#1E293B" stroke="#94A3B8" strokeWidth={1} />
            <circle cx={cx} cy={46} r={17} fill="none" stroke="#64748B" strokeWidth={1} strokeDasharray="3 2" />
            <circle cx={cx} cy={46} r={8} fill="#334155" stroke="#94A3B8" strokeWidth={0.8} />
          </g>
        ))}
        <rect x={width / 2 - 14} y={14} width={28} height={11} rx={5} fill="url(#metal-steel)" stroke="#64748B" strokeWidth={0.9} />
        <text x={width / 2} y={76} fill="#E2E8F0" fontSize="8" fontWeight="800" fontFamily="var(--font-mono)" textAnchor="middle">
          HC-SR04
        </text>
        <text x={24} y={96} fill="#BAE6FD" fontSize="7" fontWeight="700" fontFamily="var(--font-mono)">T</text>
        <text x={width - 24} y={96} fill="#BAE6FD" fontSize="7" fontWeight="700" fontFamily="var(--font-mono)">R</text>
      </g>
    );
  }

  // ===========================================================================
  // 10. SSD1306 128x64 OLED DISPLAY (Live I2C Framebuffer Preview)
  // ===========================================================================
  if (definition.id === 'display-ssd1306') {
    const hasFramebuffer = Boolean(simVisual?.oledPages && simVisual.oledPages.length >= 1024);
    const oledPixels: React.ReactNode[] = [];
    if (hasFramebuffer && simVisual?.oledPages) {
      // Sample every 2x2 pixel block cleanly for fast SVG rendering
      const pages = simVisual.oledPages;
      for (let py = 0; py < 64; py += 2) {
        const page = Math.floor(py / 8);
        const bit = py % 8;
        for (let px = 0; px < 128; px += 2) {
          const byteVal = pages[page * 128 + px] ?? 0;
          if ((byteVal >> bit) & 1) {
            oledPixels.push(
              <rect
                key={`op-${px}-${py}`}
                x={14 + (px / 128) * (width - 28)}
                y={32 + (py / 64) * 64}
                width={1.7}
                height={1.9}
                fill="#38BDF8"
              />
            );
          }
        }
      }
    }

    return (
      <g className="pointer-events-none">
        <rect x={0} y={0} width={width} height={height} rx={4} fill="url(#pcb-module-blue)" stroke="#1E3A8A" strokeWidth={1.3} />
        <rect x={8} y={24} width={width - 16} height={82} rx={2} fill="#05080F" stroke="#334155" strokeWidth={1.2} />
        <rect x={14} y={32} width={width - 28} height={64} rx={1} fill="#040B16" stroke="#0EA5E9" strokeWidth={0.7} opacity={0.95} />
        {oledPixels.length > 0 ? (
          <g>{oledPixels}</g>
        ) : (
          <>
            <text x={width / 2} y={56} fill="#38BDF8" fontSize="8.5" fontWeight="700" fontFamily="var(--font-mono)" textAnchor="middle">
              SSD1306
            </text>
            <text x={width / 2} y={72} fill="#7DD3FC" fontSize="6.8" fontFamily="var(--font-mono)" textAnchor="middle">
              {simVisual?.oledActive ? 'I2C ACTIVE' : '128×64 OLED'}
            </text>
            <text x={width / 2} y={86} fill="#0EA5E9" fontSize="5.8" fontFamily="var(--font-mono)" textAnchor="middle">
              I2C 0x3C
            </text>
          </>
        )}
        <rect x={width / 2 - 22} y={108} width={44} height={22} rx={1} fill="#92400E" opacity={0.85} />
      </g>
    );
  }

  // ===========================================================================
  // 10B. 16x2 CHARACTER LCD (I2C 0x27)
  // ===========================================================================
  if (definition.id === 'display-lcd1602') {
    const line1 = simVisual?.lcdLines?.[0] ?? 'ORI V STUDIO 16x2';
    const line2 = simVisual?.lcdLines?.[1] ?? 'I2C 0x27 READY  ';
    return (
      <g className="pointer-events-none">
        <rect x={0} y={0} width={width} height={height} rx={4} fill="url(#pcb-pico-green)" stroke="#064E3B" strokeWidth={1.3} />
        <rect x={22} y={12} width={width - 34} height={height - 24} rx={2} fill="#0F172A" stroke="#334155" strokeWidth={1} />
        <rect
          x={30}
          y={20}
          width={width - 50}
          height={height - 40}
          rx={2}
          fill={simVisual?.lcdBacklight === false ? '#365314' : '#84CC16'}
          opacity={0.9}
        />
        <text x={36} y={48} fill="#1A2E05" fontSize="11" fontWeight="700" fontFamily="var(--font-mono)">
          {line1.slice(0, 16)}
        </text>
        <text x={36} y={74} fill="#1A2E05" fontSize="11" fontWeight="700" fontFamily="var(--font-mono)">
          {line2.slice(0, 16)}
        </text>
      </g>
    );
  }

  // ===========================================================================
  // 11. L298N MOTOR DRIVER, SG90 SERVO & PIEZO BUZZER
  // ===========================================================================
  if (definition.id === 'actuator-l298n') {
    const aSpd = simVisual?.motorASpeed ?? 0;
    return (
      <g className="pointer-events-none">
        <rect x={0} y={0} width={width} height={height} rx={4} fill="url(#pcb-module-red)" stroke="#7F1D1D" strokeWidth={1.4} />
        <rect x={width / 2 - 48} y={16} width={96} height={54} rx={2} fill="#181C24" stroke="#334155" strokeWidth={1} />
        {[0, 1, 2, 3, 4, 5, 6].map((i) => (
          <line key={`fin-${i}`} x1={width / 2 - 42 + i * 14} y1={18} x2={width / 2 - 42 + i * 14} y2={68} stroke="#334155" strokeWidth={2.5} />
        ))}
        <rect x={10} y={84} width={28} height={46} rx={2} fill="#1D4ED8" stroke="#1E3A8A" strokeWidth={1} />
        <rect x={width - 38} y={84} width={28} height={46} rx={2} fill="#1D4ED8" stroke="#1E3A8A" strokeWidth={1} />
        <rect x={34} y={height - 46} width={66} height={28} rx={2} fill="#1D4ED8" stroke="#1E3A8A" strokeWidth={1} />
        <text x={width / 2} y={104} fill="#FEE2E2" fontSize="9.5" fontWeight="800" fontFamily="var(--font-mono)" textAnchor="middle">
          L298N
        </text>
        <text x={width / 2} y={120} fill="#FECACA" fontSize="6.2" fontFamily="var(--font-mono)" textAnchor="middle">
          {simVisual !== undefined ? `A:${Math.round(aSpd * 100)}%` : 'DUAL H-BRIDGE'}
        </text>
      </g>
    );
  }

  if (definition.id === 'actuator-sg90') {
    const angle = simVisual?.servoAngleDeg ?? 90;
    const rotDeg = angle - 90;
    return (
      <g className="pointer-events-none" data-servo-angle={angle.toFixed(0)}>
        <rect x={8} y={14} width={width - 34} height={height - 28} rx={4} fill="#1D4ED8" opacity={0.85} stroke="#1E3A8A" strokeWidth={1.3} />
        <rect x={2} y={32} width={8} height={36} rx={2} fill="#2563EB" />
        <circle cx={42} cy={height / 2} r={16} fill="#F8FAFC" stroke="#94A3B8" strokeWidth={1.2} />
        <g transform={`rotate(${rotDeg} 42 ${height / 2})`}>
          <rect x={36} y={10} width={12} height={42} rx={6} fill="#F8FAFC" stroke="#94A3B8" strokeWidth={1} />
        </g>
        <circle cx={42} cy={height / 2} r={4} fill="#64748B" />
        <text x={82} y={height / 2 + 3} fill="#DBEAFE" fontSize="7.5" fontWeight="800" fontFamily="var(--font-mono)" textAnchor="middle">
          {simVisual !== undefined ? `${Math.round(angle)}°` : 'SG90'}
        </text>
      </g>
    );
  }

  if (definition.id === 'actuator-buzzer') {
    const freq = simVisual?.buzzerHz ?? 0;
    const cx = width / 2;
    const cy = height / 2 - 4;
    return (
      <g className="pointer-events-none">
        {freq > 20 && (
          <circle cx={cx} cy={cy} r={30} fill="none" stroke="#22D3EE" strokeWidth={1.8} strokeDasharray="4 3" opacity={0.8} />
        )}
        <circle cx={cx} cy={cy} r={24} fill="#111827" stroke="#475569" strokeWidth={1.5} />
        <circle cx={cx} cy={cy} r={7} fill="#0F172A" stroke="#94A3B8" strokeWidth={1} />
        <text x={cx} y={cy + 20} fill="#CBD5E1" fontSize="6" fontFamily="var(--font-mono)" textAnchor="middle">
          {freq > 20 ? `${Math.round(freq)} Hz` : 'BUZZER'}
        </text>
      </g>
    );
  }

  // BME280 / MPU6050 / MQTT generic crisp breakout PCB
  const fillUrl =
    definition.pcbTheme === 'module-purple'
      ? 'url(#pcb-module-purple)'
      : definition.pcbTheme === 'esp32-dark'
      ? 'url(#pcb-esp32-dark)'
      : 'url(#pcb-module-blue)';

  return (
    <g className="pointer-events-none">
      <rect x={0} y={0} width={width} height={height} rx={4} fill={fillUrl} stroke="#334155" strokeWidth={1.3} />
      <rect
        x={width / 2 - 14}
        y={height / 2 - 16}
        width={28}
        height={22}
        rx={2}
        fill={definition.id === 'sensor-bme280' ? 'url(#metal-steel)' : '#181C24'}
        stroke="#64748B"
        strokeWidth={1}
      />
      {definition.id === 'sensor-bme280' && (
        <circle cx={width / 2 + 5} cy={height / 2 - 9} r={2.2} fill="#1E293B" />
      )}
      <text
        x={width / 2}
        y={16}
        fill="#F1F5F9"
        fontSize="7.4"
        fontWeight="800"
        fontFamily="var(--font-mono)"
        textAnchor="middle"
      >
        {definition.shortName}
      </text>
      <text
        x={width / 2}
        y={height - 20}
        fill="#CBD5E1"
        fontSize="5.6"
        fontFamily="var(--font-mono)"
        textAnchor="middle"
      >
        {definition.logicVoltage}V
      </text>
    </g>
  );
});
