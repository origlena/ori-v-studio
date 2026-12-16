'use client';

import React from 'react';
import { Sliders, ToggleLeft } from 'lucide-react';
import type { CircuitComponentNode } from '@/types';
import { useSimulationStore } from '@/stores/useSimulationStore';

interface InteractiveComponentOverlayProps {
  nodes: CircuitComponentNode[];
}

export function InteractiveComponentOverlay({ nodes }: InteractiveComponentOverlayProps) {
  const overrides = useSimulationStore((state) => state.interactiveOverrides);
  const setButtonPressed = useSimulationStore((state) => state.setButtonPressed);
  const setPotentiometerRatio = useSimulationStore((state) => state.setPotentiometerRatio);
  const setSonarDistanceCm = useSimulationStore((state) => state.setSonarDistanceCm);
  const setTemperatureC = useSimulationStore((state) => state.setTemperatureC);

  const interactiveNodes = nodes.filter(
    (n) =>
      n.componentId === 'passive-pushbutton' ||
      n.componentId === 'passive-potentiometer' ||
      n.componentId === 'sensor-hcsr04' ||
      n.componentId === 'sensor-bme280'
  );

  if (interactiveNodes.length === 0) return null;

  return (
    <div
      data-testid="interactive-component-overlay"
      onPointerDown={(e) => e.stopPropagation()}
      className="pointer-events-auto absolute bottom-3 left-3 z-20 flex max-w-[320px] flex-col gap-2 rounded-lg border border-slate-200/90 bg-white/95 p-2.5 shadow-lg backdrop-blur dark:border-slate-700/80 dark:bg-[#0D1526]/95"
    >
      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
        <Sliders className="h-3.5 w-3.5 text-blue-600 dark:text-cyan-400" />
        <span>Live Bench Inputs</span>
      </div>

      <div className="space-y-2">
        {interactiveNodes.map((node) => {
          if (node.componentId === 'passive-pushbutton') {
            const pressed = Boolean(
              overrides.pressedButtons[node.instanceId] ?? node.properties?.pressed
            );
            return (
              <div
                key={node.instanceId}
                className="flex items-center justify-between gap-3 text-xs"
              >
                <span className="truncate font-medium text-slate-800 dark:text-slate-200">
                  {node.label}
                </span>
                <button
                  type="button"
                  data-testid={`bench-btn-${node.instanceId}`}
                  aria-pressed={pressed}
                  onPointerDown={() => setButtonPressed(node.instanceId, true)}
                  onPointerUp={() => setButtonPressed(node.instanceId, false)}
                  onPointerLeave={() => {
                    if (pressed) setButtonPressed(node.instanceId, false);
                  }}
                  onClick={() => setButtonPressed(node.instanceId, !pressed)}
                  className={`inline-flex h-7 items-center gap-1 rounded px-2.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                    pressed
                      ? 'bg-blue-600 text-white'
                      : 'border border-slate-300 bg-slate-100 text-slate-800 hover:bg-slate-200 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
                  }`}
                >
                  <ToggleLeft className="h-3 w-3" />
                  <span>{pressed ? 'Pressed' : 'Press / Hold'}</span>
                </button>
              </div>
            );
          }

          if (node.componentId === 'passive-potentiometer') {
            const ratio =
              overrides.potentiometers[node.instanceId] ??
              node.properties?.potentiometerRatio ??
              0.5;
            return (
              <label key={node.instanceId} className="block text-xs">
                <div className="flex justify-between text-[11px] text-slate-700 dark:text-slate-300">
                  <span className="truncate font-medium">{node.label}</span>
                  <span className="font-mono tabular-nums">
                    {Math.round(ratio * 100)}% ({(ratio * 5).toFixed(2)}V)
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(ratio * 100)}
                  onChange={(e) =>
                    setPotentiometerRatio(node.instanceId, Number(e.target.value) / 100)
                  }
                  className="mt-1 w-full accent-blue-600 dark:accent-cyan-400 cursor-pointer"
                />
              </label>
            );
          }

          if (node.componentId === 'sensor-hcsr04') {
            const cm =
              overrides.ultrasonicDistancesCm[node.instanceId] ??
              node.properties?.distanceCm ??
              42;
            return (
              <label key={node.instanceId} className="block text-xs">
                <div className="flex justify-between text-[11px] text-slate-700 dark:text-slate-300">
                  <span className="truncate font-medium">{node.label}</span>
                  <span className="font-mono tabular-nums">{cm} cm</span>
                </div>
                <input
                  type="range"
                  min={2}
                  max={400}
                  value={cm}
                  onChange={(e) => setSonarDistanceCm(node.instanceId, Number(e.target.value))}
                  className="mt-1 w-full accent-blue-600 dark:accent-cyan-400 cursor-pointer"
                />
              </label>
            );
          }

          if (node.componentId === 'sensor-bme280') {
            const tempC =
              overrides.temperaturesC[node.instanceId] ??
              node.properties?.temperatureC ??
              24.5;
            return (
              <label key={node.instanceId} className="block text-xs">
                <div className="flex justify-between text-[11px] text-slate-700 dark:text-slate-300">
                  <span className="truncate font-medium">{node.label}</span>
                  <span className="font-mono tabular-nums">{tempC.toFixed(1)} °C</span>
                </div>
                <input
                  type="range"
                  min={-20}
                  max={85}
                  step={0.5}
                  value={tempC}
                  onChange={(e) => setTemperatureC(node.instanceId, Number(e.target.value))}
                  className="mt-1 w-full accent-blue-600 dark:accent-cyan-400 cursor-pointer"
                />
              </label>
            );
          }

          return null;
        })}
      </div>
    </div>
  );
}
