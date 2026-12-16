'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Info } from 'lucide-react';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useThemeStore } from '@/stores/useThemeStore';
import { useSimulationStore } from '@/stores/useSimulationStore';
import type { PinDefinition } from '@/features/hardware/board-metadata';
import {
  buildPinLookupKey,
  getPinDefForInstance,
  getWiresForPin,
  inferWireSignalType,
  WIRE_COLOR_BY_SIGNAL,
} from '@/features/hardware/board-interactions';
import {
  getComponentDimensionsPx,
  type Point2D,
} from '@/features/hardware/board-renderer';
import { validateCircuit } from '@/features/hardware/circuit-validator';
import { generateCircuitNetlist } from '@/features/hardware/netlist';
import { BoardControls } from './BoardControls';
import { BoardScene, type MarqueeRect } from './BoardScene';
import { PinTooltip } from './PinTooltip';
import { InteractiveComponentOverlay } from '@/features/simulation/components/InteractiveComponentOverlay';

interface HoveredPinState {
  instanceId: string;
  pin: PinDefinition;
  clientX: number;
  clientY: number;
  containerRect: DOMRect | null;
}

export function BoardCanvas() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const selectedNodeIds = useWorkspaceStore((state) => state.selectedNodeIds);
  const selectedWireId = useWorkspaceStore((state) => state.selectedWireId);
  const interactionMode = useWorkspaceStore((state) => state.interactionMode);
  const wireColorMode = useWorkspaceStore((state) => state.wireColorMode);
  const activeWireOrigin = useWorkspaceStore((state) => state.activeWireOrigin);
  const canvasZoom = useWorkspaceStore((state) => state.canvasZoom);
  const canvasPan = useWorkspaceStore((state) => state.canvasPan);
  const showGrid = useWorkspaceStore((state) => state.showGrid);
  const undoStack = useWorkspaceStore((state) => state.undoStack);
  const redoStack = useWorkspaceStore((state) => state.redoStack);

  const selectCanvasNode = useWorkspaceStore((state) => state.selectCanvasNode);
  const setSelectedNodes = useWorkspaceStore((state) => state.setSelectedNodes);
  const toggleNodeSelection = useWorkspaceStore((state) => state.toggleNodeSelection);
  const setCanvasNodePositions = useWorkspaceStore((state) => state.setCanvasNodePositions);
  const pushCircuitUndoSnapshot = useWorkspaceStore((state) => state.pushCircuitUndoSnapshot);
  const setInteractionMode = useWorkspaceStore((state) => state.setInteractionMode);
  const setWireColorMode = useWorkspaceStore((state) => state.setWireColorMode);
  const startWireFromPin = useWorkspaceStore((state) => state.startWireFromPin);
  const completeWireToPin = useWorkspaceStore((state) => state.completeWireToPin);
  const cancelWire = useWorkspaceStore((state) => state.cancelWire);
  const selectWire = useWorkspaceStore((state) => state.selectWire);
  const rotateSelectedNodes = useWorkspaceStore((state) => state.rotateSelectedNodes);
  const deleteSelectedItems = useWorkspaceStore((state) => state.deleteSelectedItems);
  const updateNodeProperties = useWorkspaceStore((state) => state.updateNodeProperties);
  const switchPrimaryBoard = useWorkspaceStore((state) => state.switchPrimaryBoard);
  const undo = useWorkspaceStore((state) => state.undo);
  const redo = useWorkspaceStore((state) => state.redo);
  const setCanvasZoom = useWorkspaceStore((state) => state.setCanvasZoom);
  const setCanvasPan = useWorkspaceStore((state) => state.setCanvasPan);
  const toggleGrid = useWorkspaceStore((state) => state.toggleGrid);

  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const simSnapshot = useSimulationStore((state) => state.snapshot);
  const simStatus = useSimulationStore((state) => state.status);
  const syncCircuitToSim = useSimulationStore((state) => state.syncCircuit);

  const viewportRef = useRef<HTMLDivElement>(null);
  const [hoveredPin, setHoveredPin] = useState<HoveredPinState | null>(null);
  const [wireCursorWorld, setWireCursorWorld] = useState<Point2D | null>(null);
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);

  // Interaction refs (panning, dragging nodes, marquee selection)
  const dragRef = useRef<{
    type: 'nodes';
    startClientX: number;
    startClientY: number;
    initialPositions: Record<string, { x: number; y: number }>;
    didMove: boolean;
  } | {
    type: 'pan';
    startClientX: number;
    startClientY: number;
    initialPan: { x: number; y: number };
  } | {
    type: 'marquee';
    startWorldX: number;
    startWorldY: number;
  } | null>(null);

  const nodes = useMemo(
    () => activeProject?.circuitNodes ?? [],
    [activeProject?.circuitNodes]
  );
  const wires = useMemo(
    () => activeProject?.wires ?? [],
    [activeProject?.wires]
  );
  const board = activeProject?.board;

  useEffect(() => {
    if (simStatus === 'running' || simStatus === 'paused') {
      syncCircuitToSim(nodes, wires);
    }
  }, [nodes, wires, simStatus, syncCircuitToSim]);

  const validationReport = useMemo(
    () => validateCircuit(nodes, wires, board ?? 'custom-generic'),
    [nodes, wires, board]
  );

  const netlist = useMemo(
    () => generateCircuitNetlist(nodes, wires, board ?? 'custom-generic'),
    [nodes, wires, board]
  );

  const screenToWorld = useCallback(
    (clientX: number, clientY: number): Point2D | null => {
      const rect = viewportRef.current?.getBoundingClientRect();
      if (!rect) return null;
      return {
        x: (clientX - rect.left - canvasPan.x) / canvasZoom,
        y: (clientY - rect.top - canvasPan.y) / canvasZoom,
      };
    },
    [canvasPan.x, canvasPan.y, canvasZoom]
  );

  const handleFitView = useCallback(() => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect || nodes.length === 0) {
      setCanvasZoom(0.9);
      setCanvasPan({ x: 24, y: 24 });
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of nodes) {
      const dims = getComponentDimensionsPx(node.componentId);
      const maxDim = Math.max(dims.width, dims.height);
      const pad = node.rotation % 180 === 0 ? 0 : (maxDim - Math.min(dims.width, dims.height)) / 2;
      minX = Math.min(minX, node.x - pad);
      minY = Math.min(minY, node.y - pad);
      maxX = Math.max(maxX, node.x + dims.width + pad);
      maxY = Math.max(maxY, node.y + dims.height + pad + 24);
    }

    const contentW = Math.max(200, maxX - minX);
    const contentH = Math.max(160, maxY - minY);
    const padding = 48;
    const scaleX = (rect.width - padding * 2) / contentW;
    const scaleY = (rect.height - padding * 2) / contentH;
    const nextZoom = Math.max(0.45, Math.min(1.25, Number(Math.min(scaleX, scaleY).toFixed(2))));

    const nextPanX = (rect.width - contentW * nextZoom) / 2 - minX * nextZoom;
    const nextPanY = (rect.height - contentH * nextZoom) / 2 - minY * nextZoom;

    setCanvasZoom(nextZoom);
    setCanvasPan({ x: nextPanX, y: nextPanY });
  }, [nodes, setCanvasPan, setCanvasZoom]);

  // Keyboard shortcuts scoped so they never interfere with Monaco Editor or form inputs
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.closest('.monaco-editor'))
      ) {
        return;
      }

      if (e.key === 'Escape') {
        if (activeWireOrigin) {
          cancelWire();
          setWireCursorWorld(null);
        } else {
          selectCanvasNode(null);
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedNodeIds.length > 0 || selectedWireId) {
          e.preventDefault();
          deleteSelectedItems();
        }
        return;
      }

      if (e.key.toLowerCase() === 'r' && !e.metaKey && !e.ctrlKey && selectedNodeIds.length > 0) {
        e.preventDefault();
        rotateSelectedNodes();
        return;
      }

      if (e.key.toLowerCase() === 'w' && !e.metaKey && !e.ctrlKey) {
        setInteractionMode('wire');
        return;
      }

      if (e.key.toLowerCase() === 'v' && !e.metaKey && !e.ctrlKey) {
        setInteractionMode('select');
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeWireOrigin,
    cancelWire,
    deleteSelectedItems,
    redo,
    rotateSelectedNodes,
    selectCanvasNode,
    selectedNodeIds.length,
    selectedWireId,
    setInteractionMode,
    undo,
  ]);

  const handleSelectNode = useCallback(
    (instanceId: string, additive: boolean) => {
      if (additive) {
        toggleNodeSelection(instanceId);
      } else {
        selectCanvasNode(instanceId);
      }
    },
    [selectCanvasNode, toggleNodeSelection]
  );

  const handleStartDragNode = useCallback(
    (instanceId: string, e: React.PointerEvent<SVGGElement>) => {
      if (e.button !== 0) return;
      e.stopPropagation();

      const activeSelection = selectedNodeIds.includes(instanceId)
        ? selectedNodeIds
        : [instanceId];

      if (!selectedNodeIds.includes(instanceId)) {
        selectCanvasNode(instanceId);
      }

      const initialPositions: Record<string, { x: number; y: number }> = {};
      for (const id of activeSelection) {
        const node = nodes.find((n) => n.instanceId === id);
        if (node) {
          initialPositions[id] = { x: node.x, y: node.y };
        }
      }

      dragRef.current = {
        type: 'nodes',
        startClientX: e.clientX,
        startClientY: e.clientY,
        initialPositions,
        didMove: false,
      };
    },
    [nodes, selectCanvasNode, selectedNodeIds]
  );

  const handlePinClick = useCallback(
    (instanceId: string, pin: PinDefinition, e: React.MouseEvent | React.KeyboardEvent) => {
      e.stopPropagation();
      if (!activeWireOrigin) {
        startWireFromPin(instanceId, pin.id);
        const rect = viewportRef.current?.getBoundingClientRect();
        if (rect && 'clientX' in e) {
          setWireCursorWorld({
            x: (e.clientX - rect.left - canvasPan.x) / canvasZoom,
            y: (e.clientY - rect.top - canvasPan.y) / canvasZoom,
          });
        }
      } else if (
        activeWireOrigin.instanceId === instanceId &&
        activeWireOrigin.pinId === pin.id
      ) {
        cancelWire();
        setWireCursorWorld(null);
      } else {
        completeWireToPin(instanceId, pin.id);
        setWireCursorWorld(null);
      }
    },
    [activeWireOrigin, cancelWire, canvasPan.x, canvasPan.y, canvasZoom, completeWireToPin, startWireFromPin]
  );

  const handlePinHover = useCallback(
    (instanceId: string, pin: PinDefinition | null, clientX?: number, clientY?: number) => {
      if (!pin) {
        setHoveredPin(null);
        return;
      }
      setHoveredPin({
        instanceId,
        pin,
        clientX: clientX ?? 0,
        clientY: clientY ?? 0,
        containerRect: viewportRef.current?.getBoundingClientRect() ?? null,
      });
    },
    []
  );

  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Middle-click or left-click on empty canvas pans (Shift+drag draws multi-select marquee)
    if (e.button === 1 || (e.button === 0 && !e.shiftKey)) {
      if (activeWireOrigin && e.button === 0) {
        cancelWire();
        setWireCursorWorld(null);
        return;
      }
      dragRef.current = {
        type: 'pan',
        startClientX: e.clientX,
        startClientY: e.clientY,
        initialPan: { ...canvasPan },
      };
      selectCanvasNode(null);
      return;
    }

    if (e.button === 0 && e.shiftKey) {
      const world = screenToWorld(e.clientX, e.clientY);
      if (!world) return;
      dragRef.current = {
        type: 'marquee',
        startWorldX: world.x,
        startWorldY: world.y,
      };
      setMarquee({ x: world.x, y: world.y, width: 0, height: 0 });
    }
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activeWireOrigin) {
      const world = screenToWorld(e.clientX, e.clientY);
      if (world) setWireCursorWorld(world);
    }

    const drag = dragRef.current;
    if (!drag) return;

    if (drag.type === 'pan') {
      const dx = e.clientX - drag.startClientX;
      const dy = e.clientY - drag.startClientY;
      setCanvasPan({
        x: drag.initialPan.x + dx,
        y: drag.initialPan.y + dy,
      });
      return;
    }

    if (drag.type === 'nodes') {
      const dxWorld = (e.clientX - drag.startClientX) / canvasZoom;
      const dyWorld = (e.clientY - drag.startClientY) / canvasZoom;
      if (!drag.didMove && Math.hypot(dxWorld, dyWorld) > 3) {
        drag.didMove = true;
        pushCircuitUndoSnapshot();
      }
      if (drag.didMove) {
        const nextPositions: Record<string, { x: number; y: number }> = {};
        for (const [id, init] of Object.entries(drag.initialPositions)) {
          nextPositions[id] = {
            x: init.x + dxWorld,
            y: init.y + dyWorld,
          };
        }
        setCanvasNodePositions(nextPositions, true);
      }
      return;
    }

    if (drag.type === 'marquee') {
      const world = screenToWorld(e.clientX, e.clientY);
      if (!world) return;
      const x = Math.min(drag.startWorldX, world.x);
      const y = Math.min(drag.startWorldY, world.y);
      const width = Math.abs(world.x - drag.startWorldX);
      const height = Math.abs(world.y - drag.startWorldY);
      setMarquee({ x, y, width, height });
    }
  };

  const handleViewportPointerUp = () => {
    const drag = dragRef.current;
    if (drag?.type === 'marquee' && marquee && marquee.width > 5 && marquee.height > 5) {
      const hitIds: string[] = [];
      for (const node of nodes) {
        const dims = getComponentDimensionsPx(node.componentId);
        const intersects =
          node.x < marquee.x + marquee.width &&
          node.x + dims.width > marquee.x &&
          node.y < marquee.y + marquee.height &&
          node.y + dims.height > marquee.y;
        if (intersects) hitIds.push(node.instanceId);
      }
      setSelectedNodes(hitIds);
    }
    dragRef.current = null;
    setMarquee(null);
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > 0) {
      e.preventDefault();
      const rect = viewportRef.current?.getBoundingClientRect();
      if (!rect) return;
      const delta = e.deltaY < 0 ? 0.08 : -0.08;
      const nextZoom = Math.max(0.4, Math.min(2.2, Number((canvasZoom + delta).toFixed(2))));
      if (nextZoom === canvasZoom) return;

      // Zoom around cursor position
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;
      const worldX = (mouseX - canvasPan.x) / canvasZoom;
      const worldY = (mouseY - canvasPan.y) / canvasZoom;
      setCanvasZoom(nextZoom);
      setCanvasPan({
        x: mouseX - worldX * nextZoom,
        y: mouseY - worldY * nextZoom,
      });
    }
  };

  if (!activeProject) return null;

  const selectedNodes = nodes.filter((n) => selectedNodeIds.includes(n.instanceId));

  // Tooltip metadata for currently hovered pin
  const tooltipData = (() => {
    if (!hoveredPin) return null;
    const node = nodes.find((n) => n.instanceId === hoveredPin.instanceId);
    if (!node) return null;
    const connectedWires = getWiresForPin(wires, nodes, hoveredPin.instanceId, hoveredPin.pin.id);
    const peers = connectedWires.map((w) => {
      const isFrom = w.fromInstanceId === hoveredPin.instanceId;
      const peerId = isFrom ? w.toInstanceId : w.fromInstanceId;
      const peerPin = isFrom ? w.toPin : w.fromPin;
      const peerNode = nodes.find((n) => n.instanceId === peerId);
      return `${peerNode?.label ?? peerId}.${peerPin}`;
    });
    return {
      componentLabel: node.label,
      pin: hoveredPin.pin,
      connectionCount: connectedWires.length,
      connectedPeers: peers,
      screenPosition: { x: hoveredPin.clientX, y: hoveredPin.clientY },
      containerRect: hoveredPin.containerRect,
    };
  })();

  // Determine preview wire color
  const previewWireColor = (() => {
    if (wireColorMode !== 'auto') return WIRE_COLOR_BY_SIGNAL[wireColorMode];
    if (!activeWireOrigin) return '#22D3EE';
    const originPin = getPinDefForInstance(nodes, activeWireOrigin.instanceId, activeWireOrigin.pinId);
    return WIRE_COLOR_BY_SIGNAL[inferWireSignalType(originPin)];
  })();

  const hoveredPinKey = hoveredPin
    ? buildPinLookupKey(hoveredPin.instanceId, hoveredPin.pin.id)
    : null;

  return (
    <div className="flex h-full flex-col bg-[#F1F5F9] dark:bg-[#070D19]">
      <BoardControls
        activeBoard={activeProject.board}
        nodeCount={nodes.length}
        wireCount={wires.length}
        interactionMode={interactionMode}
        wireColorMode={wireColorMode}
        isWiringActive={Boolean(activeWireOrigin)}
        zoom={canvasZoom}
        showGrid={showGrid}
        canUndo={undoStack.length > 0}
        canRedo={redoStack.length > 0}
        selectedNodes={selectedNodes}
        selectedWireId={selectedWireId}
        onSwitchBoard={switchPrimaryBoard}
        onSetInteractionMode={setInteractionMode}
        onSetWireColorMode={setWireColorMode}
        onCancelWire={() => {
          cancelWire();
          setWireCursorWorld(null);
        }}
        onUndo={undo}
        onRedo={redo}
        onToggleGrid={toggleGrid}
        onZoomIn={() => setCanvasZoom(canvasZoom + 0.12)}
        onZoomOut={() => setCanvasZoom(canvasZoom - 0.12)}
        onFitView={handleFitView}
        onRotateSelected={rotateSelectedNodes}
        onDeleteSelected={deleteSelectedItems}
        onUpdateNodeProperties={updateNodeProperties}
      />

      {/* Interactive SVG Hardware Viewport */}
      <div
        ref={viewportRef}
        data-testid="circuit-canvas-surface"
        onPointerDown={handleViewportPointerDown}
        onPointerMove={handleViewportPointerMove}
        onPointerUp={handleViewportPointerUp}
        onPointerLeave={handleViewportPointerUp}
        onWheel={handleWheel}
        className={`relative min-h-0 flex-1 overflow-hidden ${
          interactionMode === 'wire' || activeWireOrigin
            ? 'cursor-crosshair'
            : 'cursor-default'
        }`}
      >
        <BoardScene
          nodes={nodes}
          wires={wires}
          validationReport={validationReport}
          selectedNodeIds={selectedNodeIds}
          selectedWireId={selectedWireId}
          hoveredPinKey={hoveredPinKey}
          activeWireOrigin={activeWireOrigin}
          wirePreviewCursorWorld={wireCursorWorld}
          wirePreviewColor={previewWireColor}
          wiringMode={interactionMode === 'wire'}
          zoom={canvasZoom}
          pan={canvasPan}
          showGrid={showGrid}
          resolvedTheme={resolvedTheme}
          marqueeRect={marquee}
          nodeVisuals={simSnapshot?.nodeVisuals}
          onSelectNode={handleSelectNode}
          onStartDragNode={handleStartDragNode}
          onPinClick={handlePinClick}
          onPinHover={handlePinHover}
          onSelectWire={(wireId) => selectWire(wireId)}
        />

        {/* Interactive Pin Metadata Tooltip */}
        {tooltipData && (
          <PinTooltip
            componentLabel={tooltipData.componentLabel}
            pin={tooltipData.pin}
            connectionCount={tooltipData.connectionCount}
            connectedPeers={tooltipData.connectedPeers}
            screenPosition={tooltipData.screenPosition}
            containerRect={tooltipData.containerRect}
          />
        )}

        {/* Live Pushbutton / Potentiometer / Sensor Simulation Controls */}
        <InteractiveComponentOverlay nodes={nodes} />
      </div>

      {/* Live Engineering & DRC Status Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-white px-3 py-1.5 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-[#0B1221] dark:text-slate-400">
        <div className="flex min-w-0 items-center gap-2">
          <Info className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-cyan-400" />
          <span className="truncate">
            {activeWireOrigin
              ? `Wiring from ${activeWireOrigin.pinId} — click any target pin to connect, or press Esc to cancel`
              : 'Click any physical pin to wire · Drag components to arrange · Drag empty canvas to pan · Shift+drag to multi-select'}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-3 font-mono text-[11px] tabular-nums">
          <span>{netlist.nets.length} nets</span>
          <span
            className={
              validationReport.errorCount > 0
                ? 'font-semibold text-red-600 dark:text-red-400'
                : 'text-emerald-600 dark:text-emerald-400'
            }
          >
            {validationReport.errorCount} err
          </span>
          <span
            className={
              validationReport.warningCount > 0
                ? 'font-semibold text-amber-600 dark:text-amber-400'
                : 'text-slate-500 dark:text-slate-400'
            }
          >
            {validationReport.warningCount} warn
          </span>
        </div>
      </div>
    </div>
  );
}
