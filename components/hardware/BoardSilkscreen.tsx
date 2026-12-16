'use client';

import React from 'react';
import type { HardwareBoardDefinition } from '@/features/hardware/board-metadata';
import { mmToPx } from '@/features/hardware/board-renderer';
import {
  BB_Y,
  BREADBOARD_BOTTOM_ROWS,
  BREADBOARD_COLUMNS,
  BREADBOARD_TOP_ROWS,
  getBreadboardColumnXMm,
} from '@/features/hardware/breadboard';

interface BoardSilkscreenProps {
  definition: HardwareBoardDefinition;
}

export const BoardSilkscreen = React.memo(function BoardSilkscreen({
  definition,
}: BoardSilkscreenProps) {
  if (definition.id === 'arduino-uno-r3') {
    return (
      <g className="pointer-events-none select-none" fontFamily="var(--font-mono), monospace">
        {/* Top Digital Pin Labels */}
        {definition.pins
          .filter((p) => p.headerGroup === 'digital-high' || p.headerGroup === 'digital-low')
          .map((pin) => {
            const x = mmToPx(pin.physicalPosition.x);
            const y = mmToPx(pin.physicalPosition.y) + 17;
            return (
              <text
                key={`silk-${pin.id}`}
                x={x}
                y={y}
                fill="#E2F4F8"
                fontSize="6.3"
                fontWeight="600"
                textAnchor="middle"
                transform={`rotate(-90 ${x} ${y})`}
              >
                {pin.label}
              </text>
            );
          })}

        {/* Header Group Titles */}
        <text x={mmToPx(43.5)} y={mmToPx(8.2)} fill="#CBEBF2" fontSize="6" fontWeight="700" letterSpacing="0.8">
          DIGITAL (PWM~)
        </text>

        {/* Bottom Power & Analog Pin Labels */}
        {definition.pins
          .filter((p) => p.headerGroup === 'power' || p.headerGroup === 'analog')
          .map((pin) => {
            const x = mmToPx(pin.physicalPosition.x);
            const y = mmToPx(pin.physicalPosition.y) - 18;
            return (
              <text
                key={`silk-${pin.id}`}
                x={x}
                y={y}
                fill="#E2F4F8"
                fontSize="6"
                fontWeight="600"
                textAnchor="middle"
                transform={`rotate(-90 ${x} ${y})`}
              >
                {pin.label}
              </text>
            );
          })}

        <text x={mmToPx(34.5)} y={mmToPx(43.2)} fill="#CBEBF2" fontSize="6" fontWeight="700" letterSpacing="0.8">
          POWER
        </text>
        <text x={mmToPx(53.0)} y={mmToPx(43.2)} fill="#CBEBF2" fontSize="6" fontWeight="700" letterSpacing="0.8">
          ANALOG IN
        </text>

        {/* Board Brand & Identity Silkscreen */}
        <text x={mmToPx(24.0)} y={mmToPx(17.5)} fill="#FFFFFF" fontSize="13.5" fontWeight="800" letterSpacing="1.2">
          UNO
        </text>
        <text x={mmToPx(24.0)} y={mmToPx(21.2)} fill="#BAE6FD" fontSize="6.5" fontWeight="700" letterSpacing="1.4">
          ARDUINO R3 · 5V
        </text>
        <text x={mmToPx(61.5)} y={mmToPx(22.2)} fill="#E2F4F8" fontSize="5.2" fontWeight="700">
          ICSP
        </text>

        {/* LED Silkscreen Labels */}
        <text x={mmToPx(50.2)} y={mmToPx(15.2)} fill="#E2F4F8" fontSize="5.2" fontWeight="700">
          L
        </text>
        <text x={mmToPx(23.5)} y={mmToPx(24.8)} fill="#E2F4F8" fontSize="5" fontWeight="700">
          TX
        </text>
        <text x={mmToPx(23.5)} y={mmToPx(28.0)} fill="#E2F4F8" fontSize="5" fontWeight="700">
          RX
        </text>
        <text x={mmToPx(58.5)} y={mmToPx(15.2)} fill="#E2F4F8" fontSize="5.2" fontWeight="700">
          ON
        </text>
      </g>
    );
  }

  if (definition.id === 'esp32-devkit-v1') {
    return (
      <g className="pointer-events-none select-none" fontFamily="var(--font-mono), monospace">
        {definition.pins.map((pin) => {
          const x = mmToPx(pin.physicalPosition.x);
          const isTop = pin.headerGroup === 'row-top';
          const y = isTop
            ? mmToPx(pin.physicalPosition.y) + 12
            : mmToPx(pin.physicalPosition.y) - 9;
          return (
            <text
              key={`silk-${pin.id}`}
              x={x}
              y={y}
              fill={pin.type === 'power' ? '#FCA5A5' : pin.type === 'ground' ? '#94A3B8' : '#E2E8F0'}
              fontSize="5.4"
              fontWeight="600"
              textAnchor="middle"
              transform={`rotate(-90 ${x} ${y})`}
            >
              {pin.label}
            </text>
          );
        })}
        <text x={mmToPx(34.5)} y={mmToPx(11.4)} fill="#CBD5E1" fontSize="6.5" fontWeight="700" letterSpacing="0.5">
          ESP32 DEVKIT V1
        </text>
        <text x={mmToPx(34.5)} y={mmToPx(14.0)} fill="#94A3B8" fontSize="5.2">
          3.3V LOGIC · 30P
        </text>
        <text x={mmToPx(43.2)} y={mmToPx(8.0)} fill="#E2E8F0" fontSize="5" fontWeight="700">
          EN
        </text>
        <text x={mmToPx(42.5)} y={mmToPx(21.4)} fill="#E2E8F0" fontSize="5" fontWeight="700">
          BOOT
        </text>
      </g>
    );
  }

  if (definition.id === 'arduino-nano-v3') {
    return (
      <g className="pointer-events-none select-none" fontFamily="var(--font-mono), monospace">
        {definition.pins.map((pin) => {
          const x = mmToPx(pin.physicalPosition.x);
          const isTop = pin.headerGroup === 'row-top';
          const y = isTop
            ? mmToPx(pin.physicalPosition.y) + 11.5
            : mmToPx(pin.physicalPosition.y) - 8.5;
          return (
            <text
              key={`silk-${pin.id}`}
              x={x}
              y={y}
              fill="#E2F4F8"
              fontSize="5.2"
              fontWeight="600"
              textAnchor="middle"
              transform={`rotate(-90 ${x} ${y})`}
            >
              {pin.label}
            </text>
          );
        })}
        <text x={mmToPx(12.2)} y={mmToPx(10.0)} fill="#FFFFFF" fontSize="7.2" fontWeight="800" letterSpacing="0.8">
          NANO V3
        </text>
        <text x={mmToPx(31.2)} y={mmToPx(9.8)} fill="#BAE6FD" fontSize="5.2" fontWeight="700">
          RST
        </text>
      </g>
    );
  }

  if (definition.id === 'raspberry-pi-pico') {
    return (
      <g className="pointer-events-none select-none" fontFamily="var(--font-mono), monospace">
        {definition.pins
          .filter((p) => p.headerGroup !== 'swd')
          .map((pin) => {
            const x = mmToPx(pin.physicalPosition.x);
            const isTop = pin.headerGroup === 'row-top';
            const y = isTop
              ? mmToPx(pin.physicalPosition.y) + 12.5
              : mmToPx(pin.physicalPosition.y) - 8.5;
            return (
              <text
                key={`silk-${pin.id}`}
                x={x}
                y={y}
                fill={pin.type === 'power' ? '#FDE68A' : '#DCFCE7'}
                fontSize="4.8"
                fontWeight="600"
                textAnchor="middle"
                transform={`rotate(-90 ${x} ${y})`}
              >
                {pin.label}
              </text>
            );
          })}
        <text x={mmToPx(29.8)} y={mmToPx(10.2)} fill="#ECFDF5" fontSize="6.2" fontWeight="800" letterSpacing="0.5">
          Raspberry Pi Pico
        </text>
        <text x={mmToPx(29.8)} y={mmToPx(12.6)} fill="#A7F3D0" fontSize="4.8">
          RP2040 · 3.3V
        </text>
        <text x={mmToPx(11.3)} y={mmToPx(7.2)} fill="#ECFDF5" fontSize="4.5" fontWeight="700">
          BOOTSEL
        </text>
        <text x={mmToPx(44.2)} y={mmToPx(10.8)} fill="#ECFDF5" fontSize="4.5" fontWeight="700">
          DEBUG
        </text>
      </g>
    );
  }

  if (definition.id === 'arduino-mega-2560') {
    return (
      <g className="pointer-events-none select-none" fontFamily="var(--font-mono), monospace">
        {definition.pins
          .filter((p) => p.headerGroup !== 'right')
          .map((pin) => {
            const x = mmToPx(pin.physicalPosition.x);
            const isTop = pin.physicalPosition.y < 20;
            const y = isTop ? mmToPx(pin.physicalPosition.y) + 15 : mmToPx(pin.physicalPosition.y) - 14;
            return (
              <text
                key={`silk-${pin.id}`}
                x={x}
                y={y}
                fill="#E2F4F8"
                fontSize="5.4"
                fontWeight="600"
                textAnchor="middle"
                transform={`rotate(-90 ${x} ${y})`}
              >
                {pin.label}
              </text>
            );
          })}
        <text x={mmToPx(21)} y={mmToPx(17.5)} fill="#FFFFFF" fontSize="11.5" fontWeight="800" letterSpacing="1">
          MEGA 2560
        </text>
        <text x={mmToPx(21)} y={mmToPx(21)} fill="#BAE6FD" fontSize="6" fontWeight="700">
          ARDUINO REV3 · 5V
        </text>
      </g>
    );
  }

  if (definition.id === 'esp8266-nodemcu') {
    return (
      <g className="pointer-events-none select-none" fontFamily="var(--font-mono), monospace">
        {definition.pins.map((pin) => {
          const x = mmToPx(pin.physicalPosition.x);
          const isTop = pin.headerGroup === 'row-top';
          const y = isTop ? mmToPx(pin.physicalPosition.y) + 11.5 : mmToPx(pin.physicalPosition.y) - 8.5;
          return (
            <text
              key={`silk-${pin.id}`}
              x={x}
              y={y}
              fill={pin.type === 'power' ? '#FCA5A5' : '#E2E8F0'}
              fontSize="4.8"
              fontWeight="600"
              textAnchor="middle"
              transform={`rotate(-90 ${x} ${y})`}
            >
              {pin.label}
            </text>
          );
        })}
        <text x={mmToPx(34)} y={mmToPx(11.5)} fill="#E2E8F0" fontSize="6.2" fontWeight="700">
          NODEMCU
        </text>
        <text x={mmToPx(34)} y={mmToPx(14.5)} fill="#94A3B8" fontSize="4.8">
          ESP8266 · 3.3V
        </text>
      </g>
    );
  }

  if (definition.kind === 'breadboard') {
    const colNumbers = [1, 5, 10, 15, 20, 25, 30];
    return (
      <g className="pointer-events-none select-none" fontFamily="var(--font-mono), monospace">
        {/* Power Rail Stripes */}
        <line
          x1={mmToPx(5.5)}
          y1={mmToPx(BB_Y.TOP_NEG - 1.5)}
          x2={mmToPx(77.5)}
          y2={mmToPx(BB_Y.TOP_NEG - 1.5)}
          stroke="#2563EB"
          strokeWidth={1.6}
          opacity={0.85}
        />
        <line
          x1={mmToPx(5.5)}
          y1={mmToPx(BB_Y.TOP_POS + 1.6)}
          x2={mmToPx(77.5)}
          y2={mmToPx(BB_Y.TOP_POS + 1.6)}
          stroke="#DC2626"
          strokeWidth={1.6}
          opacity={0.85}
        />
        <line
          x1={mmToPx(5.5)}
          y1={mmToPx(BB_Y.BOT_POS - 1.6)}
          x2={mmToPx(77.5)}
          y2={mmToPx(BB_Y.BOT_POS - 1.6)}
          stroke="#DC2626"
          strokeWidth={1.6}
          opacity={0.85}
        />
        <line
          x1={mmToPx(5.5)}
          y1={mmToPx(BB_Y.BOT_NEG + 1.5)}
          x2={mmToPx(77.5)}
          y2={mmToPx(BB_Y.BOT_NEG + 1.5)}
          stroke="#2563EB"
          strokeWidth={1.6}
          opacity={0.85}
        />

        {/* + / - markers */}
        <text x={mmToPx(2.8)} y={mmToPx(BB_Y.TOP_NEG + 0.6)} fill="#2563EB" fontSize="9" fontWeight="800" textAnchor="middle">
          −
        </text>
        <text x={mmToPx(2.8)} y={mmToPx(BB_Y.TOP_POS + 0.7)} fill="#DC2626" fontSize="9" fontWeight="800" textAnchor="middle">
          +
        </text>
        <text x={mmToPx(2.8)} y={mmToPx(BB_Y.BOT_POS + 0.7)} fill="#DC2626" fontSize="9" fontWeight="800" textAnchor="middle">
          +
        </text>
        <text x={mmToPx(2.8)} y={mmToPx(BB_Y.BOT_NEG + 0.6)} fill="#2563EB" fontSize="9" fontWeight="800" textAnchor="middle">
          −
        </text>

        {/* Column index ticks */}
        {colNumbers.map((col) => {
          const x = mmToPx(getBreadboardColumnXMm(col));
          return (
            <React.Fragment key={`bb-col-${col}`}>
              <text x={x} y={mmToPx(10.6)} fill="#475569" fontSize="6.5" fontWeight="700" textAnchor="middle">
                {col}
              </text>
              <text x={x} y={mmToPx(45.3)} fill="#475569" fontSize="6.5" fontWeight="700" textAnchor="middle">
                {col}
              </text>
            </React.Fragment>
          );
        })}

        {/* Row letters A-E and F-J */}
        {BREADBOARD_TOP_ROWS.map((row, idx) => {
          const y = mmToPx(BB_Y.ROW_A + idx * 2.54) + 2;
          return (
            <React.Fragment key={`bb-row-${row}`}>
              <text x={mmToPx(2.4)} y={y} fill="#64748B" fontSize="6" fontWeight="700" textAnchor="middle">
                {row.toLowerCase()}
              </text>
              <text x={mmToPx(80.6)} y={y} fill="#64748B" fontSize="6" fontWeight="700" textAnchor="middle">
                {row.toLowerCase()}
              </text>
            </React.Fragment>
          );
        })}
        {BREADBOARD_BOTTOM_ROWS.map((row, idx) => {
          const y = mmToPx(BB_Y.ROW_F + idx * 2.54) + 2;
          return (
            <React.Fragment key={`bb-row-${row}`}>
              <text x={mmToPx(2.4)} y={y} fill="#64748B" fontSize="6" fontWeight="700" textAnchor="middle">
                {row.toLowerCase()}
              </text>
              <text x={mmToPx(80.6)} y={y} fill="#64748B" fontSize="6" fontWeight="700" textAnchor="middle">
                {row.toLowerCase()}
              </text>
            </React.Fragment>
          );
        })}

        {/* Column count label */}
        <text x={mmToPx(41.5)} y={mmToPx(BB_Y.CENTER_CHANNEL_Y + 0.7)} fill="#94A3B8" fontSize="5.8" fontWeight="600" textAnchor="middle" letterSpacing="1.2">
          BB-400 · {BREADBOARD_COLUMNS} SPLIT STRIPS · 2.54MM
        </text>
      </g>
    );
  }

  return null;
});
