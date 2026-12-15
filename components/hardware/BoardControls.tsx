'use client';

import React from 'react';
import {
  Cable,
  Grid3X3,
  Maximize2,
  MousePointer2,
  Redo2,
  RotateCw,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { TargetBoard, type CircuitComponentNode } from '@/types';
import { SELECTABLE_BOARDS } from '@/features/hardware/board-registry';
import { WIRE_COLOR_PRESETS } from '@/features/hardware/board-interactions';
import type { CanvasInteractionMode, WireColorMode } from '@/stores/useWorkspaceStore';

interface BoardControlsProps {
  activeBoard: TargetBoard;
  nodeCount: number;
  wireCount: number;
  interactionMode: CanvasInteractionMode;
  wireColorMode: WireColorMode;
  isWiringActive: boolean;
  zoom: number;
  showGrid: boolean;
  canUndo: boolean;
  canRedo: boolean;
  selectedNodes: CircuitComponentNode[];
  selectedWireId: string | null;
  onSwitchBoard: (board: TargetBoard) => void;
  onSetInteractionMode: (mode: CanvasInteractionMode) => void;
  onSetWireColorMode: (mode: WireColorMode) => void;
  onCancelWire: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleGrid: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitView: () => void;
  onRotateSelected: () => void;
  onDeleteSelected: () => void;
  onUpdateNodeProperties: (
    instanceId: string,
    patch: Partial<NonNullable<CircuitComponentNode['properties']>>
  ) => void;
}

const RESISTOR_PRESETS = [220, 330, 1000, 10000];
const LED_COLORS: Array<'red' | 'green' | 'blue' | 'amber'> = ['red', 'green', 'blue', 'amber'];

export function BoardControls({
  activeBoard,
  nodeCount,
  wireCount,
  interactionMode,
  wireColorMode,
  isWiringActive,
  zoom,
  showGrid,
  canUndo,
  canRedo,
  selectedNodes,
  selectedWireId,
  onSwitchBoard,
  onSetInteractionMode,
  onSetWireColorMode,
  onCancelWire,
  onUndo,
  onRedo,
  onToggleGrid,
  onZoomIn,
  onZoomOut,
  onFitView,
  onRotateSelected,
  onDeleteSelected,
  onUpdateNodeProperties,
}: BoardControlsProps) {
  const singleSelectedNode = selectedNodes.length === 1 ? selectedNodes[0] : null;
  const hasDeletableSelection = selectedNodes.length > 0 || Boolean(selectedWireId);
  const currentBoardValue = SELECTABLE_BOARDS.some((b) => b.targetBoard === activeBoard)
    ? activeBoard
    : TargetBoard.ARDUINO_UNO;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-3 py-1.5 text-xs dark:border-slate-800 dark:bg-[#0D1526]">
      {/* Left: Board Selector & Interaction Mode */}
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
          <span className="hidden text-[11px] font-medium xl:inline">Board:</span>
          <select
            aria-label="Select development board"
            data-testid="board-selector"
            value={currentBoardValue}
            onChange={(e) => onSwitchBoard(e.target.value as TargetBoard)}
            className="h-7 rounded border border-slate-300 bg-slate-50 px-2 font-mono text-[11px] font-semibold text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100 cursor-pointer"
          >
            {SELECTABLE_BOARDS.map((board) => (
              <option key={board.id} value={board.targetBoard}>
                {board.name} ({board.logicVoltage}V)
              </option>
            ))}
          </select>
        </label>

        <span className="h-4 w-px bg-slate-200 dark:bg-slate-700" />

        {/* Select vs Wire Mode */}
        <div
          role="group"
          aria-label="Canvas interaction mode"
          className="flex items-center rounded border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-700 dark:bg-[#080E1A]"
        >
          <button
            type="button"
            data-testid="mode-select-btn"
            aria-pressed={interactionMode === 'select'}
            onClick={() => onSetInteractionMode('select')}
            title="Select & Move (V)"
            className={`inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium cursor-pointer ${
              interactionMode === 'select'
                ? 'bg-white text-blue-700 shadow-xs dark:bg-slate-800 dark:text-cyan-300'
                : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            <MousePointer2 className="h-3.5 w-3.5" />
            <span>Select</span>
          </button>
          <button
            type="button"
            data-testid="mode-wire-btn"
            aria-pressed={interactionMode === 'wire'}
            onClick={() => onSetInteractionMode('wire')}
            title="Wire Pins (W)"
            className={`inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium cursor-pointer ${
              interactionMode === 'wire'
                ? 'bg-white text-blue-700 shadow-xs dark:bg-slate-800 dark:text-cyan-300'
                : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            <Cable className="h-3.5 w-3.5" />
            <span>Wire</span>
          </button>
        </div>

        {/* Wire Signal Color Selector */}
        <div className="flex items-center gap-1" role="group" aria-label="Wire color preset">
          <button
            type="button"
            onClick={() => onSetWireColorMode('auto')}
            title="Auto-select wire color by pin function"
            className={`h-6 rounded px-1.5 font-mono text-[10px] font-semibold cursor-pointer ${
              wireColorMode === 'auto'
                ? 'bg-blue-600 text-white dark:bg-cyan-500 dark:text-slate-950'
                : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
            }`}
          >
            Auto
          </button>
          {WIRE_COLOR_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => onSetWireColorMode(preset.id)}
              aria-label={`Wire color: ${preset.label}`}
              title={preset.label}
              className={`flex h-5 w-5 items-center justify-center rounded border cursor-pointer ${
                wireColorMode === preset.id
                  ? 'border-blue-600 ring-2 ring-blue-500/35 dark:border-cyan-400'
                  : 'border-slate-300 dark:border-slate-700'
              }`}
            >
              <span
                className="h-3 w-3 rounded-xs"
                style={{ backgroundColor: preset.color }}
              />
            </button>
          ))}
        </div>

        {isWiringActive && (
          <button
            type="button"
            onClick={onCancelWire}
            className="inline-flex h-6 items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 px-2 text-[11px] font-medium text-cyan-700 dark:text-cyan-300 cursor-pointer"
          >
            <X className="h-3 w-3" />
            <span>Cancel Wire (Esc)</span>
          </button>
        )}
      </div>

      {/* Right: Undo/Redo, Selection Actions & Viewport Controls */}
      <div className="flex flex-wrap items-center gap-1">
        {/* Component-specific property quick controls */}
        {singleSelectedNode?.componentId === 'passive-resistor-220' && (
          <label className="mr-1 flex items-center gap-1 text-[11px] text-slate-600 dark:text-slate-300">
            <span>Value:</span>
            <select
              aria-label="Resistor resistance value"
              value={singleSelectedNode.properties?.resistanceOhms ?? 220}
              onChange={(e) =>
                onUpdateNodeProperties(singleSelectedNode.instanceId, {
                  resistanceOhms: Number(e.target.value),
                })
              }
              className="h-6 rounded border border-slate-300 bg-white px-1.5 font-mono text-[11px] text-slate-900 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100 cursor-pointer"
            >
              {RESISTOR_PRESETS.map((ohm) => (
                <option key={ohm} value={ohm}>
                  {ohm >= 1000 ? `${ohm / 1000}kΩ` : `${ohm}Ω`}
                </option>
              ))}
            </select>
          </label>
        )}

        {singleSelectedNode?.componentId === 'passive-led-5mm' && (
          <label className="mr-1 flex items-center gap-1 text-[11px] text-slate-600 dark:text-slate-300">
            <span>LED:</span>
            <select
              aria-label="LED color"
              value={singleSelectedNode.properties?.ledColor ?? 'red'}
              onChange={(e) =>
                onUpdateNodeProperties(singleSelectedNode.instanceId, {
                  ledColor: e.target.value as 'red' | 'green' | 'blue' | 'amber',
                })
              }
              className="h-6 rounded border border-slate-300 bg-white px-1.5 font-mono text-[11px] capitalize text-slate-900 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100 cursor-pointer"
            >
              {LED_COLORS.map((color) => (
                <option key={color} value={color}>
                  {color}
                </option>
              ))}
            </select>
          </label>
        )}

        {/* Undo / Redo */}
        <button
          type="button"
          onClick={onUndo}
          disabled={!canUndo}
          aria-label="Undo circuit edit"
          title="Undo (Ctrl+Z)"
          className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-600 hover:bg-slate-100 disabled:opacity-35 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer disabled:cursor-not-allowed"
        >
          <Undo2 className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onRedo}
          disabled={!canRedo}
          aria-label="Redo circuit edit"
          title="Redo (Ctrl+Shift+Z)"
          className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-600 hover:bg-slate-100 disabled:opacity-35 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer disabled:cursor-not-allowed"
        >
          <Redo2 className="h-3.5 w-3.5" />
        </button>

        <span className="mx-0.5 h-4 w-px bg-slate-200 dark:bg-slate-700" />

        {/* Grid & Zoom */}
        <button
          type="button"
          onClick={onToggleGrid}
          aria-label="Toggle engineering grid"
          aria-pressed={showGrid}
          className={`inline-flex h-7 w-7 items-center justify-center rounded cursor-pointer ${
            showGrid
              ? 'bg-blue-50 text-blue-700 dark:bg-blue-600/20 dark:text-cyan-300'
              : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
          }`}
        >
          <Grid3X3 className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={onZoomOut}
          aria-label="Zoom out circuit canvas"
          className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </button>
        <span className="w-10 text-center font-mono text-[11px] tabular-nums text-slate-600 dark:text-slate-300">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={onZoomIn}
          aria-label="Zoom in circuit canvas"
          className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onFitView}
          aria-label="Fit circuit to viewport"
          title="Fit Circuit to Viewport"
          className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>

        {/* Selection Rotate / Delete */}
        {selectedNodes.length > 0 && (
          <>
            <span className="mx-0.5 h-4 w-px bg-slate-200 dark:bg-slate-700" />
            <button
              type="button"
              onClick={onRotateSelected}
              aria-label="Rotate selected component"
              title="Rotate 90° (R)"
              className="inline-flex h-7 items-center gap-1 rounded px-2 text-xs text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer"
            >
              <RotateCw className="h-3.5 w-3.5" />
              <span className="hidden 2xl:inline">Rotate</span>
            </button>
          </>
        )}

        {hasDeletableSelection && (
          <button
            type="button"
            onClick={onDeleteSelected}
            aria-label={selectedWireId ? 'Delete selected wire' : 'Delete selected component'}
            title="Delete (Del)"
            className="inline-flex h-7 items-center gap-1 rounded px-2 text-xs text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40 cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span className="hidden 2xl:inline">
              {selectedWireId ? 'Remove Wire' : 'Delete'}
            </span>
          </button>
        )}

        <span className="hidden font-mono text-[10px] tabular-nums text-slate-400 2xl:inline ml-1">
          {nodeCount} parts · {wireCount} wires
        </span>
      </div>
    </div>
  );
}
