'use client';

import React, { useMemo } from 'react';
import type { CircuitComponentNode, CircuitWire } from '@/types';
import type { CircuitValidationReport, PinDefinition } from '@/features/hardware/board-metadata';
import {
  getHardwareDefinitionByComponentId,
  resolveCanonicalPinId,
} from '@/features/hardware/board-registry';
import {
  buildRoundedSvgPath,
  computeOrthogonalWirePoints,
  getPinExitDirection,
  getWorldPinPositionPx,
  resolveWireGeometry,
  type Point2D,
} from '@/features/hardware/board-renderer';
import {
  buildPinLookupKey,
  WIRE_COLOR_BY_SIGNAL,
} from '@/features/hardware/board-interactions';
import { HardwareRenderer } from './HardwareRenderer';
import type { PinVisualStatus } from './PinRenderer';
import type { SimulationNodeVisual } from '@/features/simulation/types/simulation.types';

export interface MarqueeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface BoardSceneProps {
  nodes: CircuitComponentNode[];
  wires: CircuitWire[];
  validationReport: CircuitValidationReport;
  selectedNodeIds: string[];
  selectedWireId: string | null;
  hoveredPinKey: string | null;
  activeWireOrigin: { instanceId: string; pinId: string } | null;
  wirePreviewCursorWorld: Point2D | null;
  wirePreviewColor: string;
  wiringMode: boolean;
  zoom: number;
  pan: { x: number; y: number };
  showGrid: boolean;
  resolvedTheme: 'dark' | 'light';
  marqueeRect: MarqueeRect | null;
  nodeVisuals?: Record<string, SimulationNodeVisual>;
  onSelectNode: (instanceId: string, additive: boolean) => void;
  onStartDragNode: (instanceId: string, e: React.PointerEvent<SVGGElement>) => void;
  onPinClick: (instanceId: string, pin: PinDefinition, e: React.MouseEvent | React.KeyboardEvent) => void;
  onPinHover: (instanceId: string, pin: PinDefinition | null, clientX?: number, clientY?: number) => void;
  onSelectWire: (wireId: string, e: React.MouseEvent) => void;
}

export function BoardScene({
  nodes,
  wires,
  validationReport,
  selectedNodeIds,
  selectedWireId,
  hoveredPinKey,
  activeWireOrigin,
  wirePreviewCursorWorld,
  wirePreviewColor,
  wiringMode,
  zoom,
  pan,
  showGrid,
  resolvedTheme,
  marqueeRect,
  nodeVisuals,
  onSelectNode,
  onStartDragNode,
  onPinClick,
  onPinHover,
  onSelectWire,
}: BoardSceneProps) {
  const selectedNodeSet = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds]);

  // Build per-instance validation states and per-pin visual status map
  const { nodeErrorSet, nodeWarningSet, pinStatuses } = useMemo(() => {
    const nErr = new Set<string>();
    const nWarn = new Set<string>();
    const pMap = new Map<string, PinVisualStatus>();

    const ensurePinStatus = (key: string): PinVisualStatus => {
      const existing = pMap.get(key);
      if (existing) return existing;
      const fresh: PinVisualStatus = {
        isConnected: false,
        isSelected: false,
        isWireOrigin: false,
        isHighlightedByWire: false,
      };
      pMap.set(key, fresh);
      return fresh;
    };

    const nodeById = new Map(nodes.map((n) => [n.instanceId, n]));

    // Mark connected pins and selected wire endpoints
    for (const wire of wires) {
      const isSelectedWire = wire.id === selectedWireId;
      const fNode = nodeById.get(wire.fromInstanceId);
      const tNode = nodeById.get(wire.toInstanceId);
      if (fNode) {
        const canon = resolveCanonicalPinId(fNode.componentId, wire.fromPin);
        const st = ensurePinStatus(buildPinLookupKey(fNode.instanceId, canon));
        st.isConnected = true;
        if (isSelectedWire) st.isHighlightedByWire = true;
      }
      if (tNode) {
        const canon = resolveCanonicalPinId(tNode.componentId, wire.toPin);
        const st = ensurePinStatus(buildPinLookupKey(tNode.instanceId, canon));
        st.isConnected = true;
        if (isSelectedWire) st.isHighlightedByWire = true;
      }
    }

    // Mark validation errors & warnings on nodes and pins
    for (const issue of validationReport.issues) {
      if (issue.severity === 'error') {
        for (const instId of issue.affectedInstanceIds) nErr.add(instId);
        for (const ref of issue.affectedPinRefs) {
          const n = nodeById.get(ref.instanceId);
          const canon = n ? resolveCanonicalPinId(n.componentId, ref.pinId) : ref.pinId;
          ensurePinStatus(buildPinLookupKey(ref.instanceId, canon)).severity = 'error';
        }
      } else if (issue.severity === 'warning') {
        for (const instId of issue.affectedInstanceIds) nWarn.add(instId);
        for (const ref of issue.affectedPinRefs) {
          const n = nodeById.get(ref.instanceId);
          const canon = n ? resolveCanonicalPinId(n.componentId, ref.pinId) : ref.pinId;
          const st = ensurePinStatus(buildPinLookupKey(ref.instanceId, canon));
          if (st.severity !== 'error') {
            st.severity = 'warning';
          }
        }
      }
    }

    // Mark active wire origin
    if (activeWireOrigin) {
      const st = ensurePinStatus(
        buildPinLookupKey(activeWireOrigin.instanceId, activeWireOrigin.pinId)
      );
      st.isWireOrigin = true;
      st.isSelected = true;
    }

    return { nodeErrorSet: nErr, nodeWarningSet: nWarn, pinStatuses: pMap };
  }, [nodes, wires, validationReport, activeWireOrigin, selectedWireId]);

  // Compute orthogonal wire paths
  const renderedWires = useMemo(() => {
    return wires
      .map((wire, idx) => {
        const geom = resolveWireGeometry(wire, nodes, idx);
        if (!geom) return null;
        return { wire, geom };
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
  }, [wires, nodes]);

  // Compute live preview orthogonal wire path while wiring
  const livePreviewPath = useMemo(() => {
    if (!activeWireOrigin || !wirePreviewCursorWorld) return null;
    const fromNode = nodes.find((n) => n.instanceId === activeWireOrigin.instanceId);
    if (!fromNode) return null;
    const from = getWorldPinPositionPx(fromNode, activeWireOrigin.pinId);
    if (!from) return null;
    const fromDir = getPinExitDirection(fromNode, activeWireOrigin.pinId);
    const dx = wirePreviewCursorWorld.x - from.x;
    const dy = wirePreviewCursorWorld.y - from.y;
    const toDir: Point2D =
      Math.abs(dx) > Math.abs(dy)
        ? { x: dx > 0 ? -1 : 1, y: 0 }
        : { x: 0, y: dy > 0 ? -1 : 1 };
    const pts = computeOrthogonalWirePoints(from, wirePreviewCursorWorld, fromDir, toDir, 0);
    return {
      from,
      to: wirePreviewCursorWorld,
      pathD: buildRoundedSvgPath(pts, 7),
    };
  }, [activeWireOrigin, wirePreviewCursorWorld, nodes]);

  const minorGridStroke = resolvedTheme === 'dark' ? '#13203A' : '#E2E8F0';
  const majorGridStroke = resolvedTheme === 'dark' ? '#1C2E52' : '#CBD5E1';
  const wireCasingStroke = resolvedTheme === 'dark' ? '#040812' : '#FFFFFF';

  return (
    <svg
      data-testid="hardware-board-svg"
      className="h-full w-full select-none block"
      role="region"
      aria-label="Interactive hardware circuit board canvas"
    >
      <defs>
        {/* Realistic PCB & Metallic Material Gradients */}
        <linearGradient id="pcb-arduino-blue" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#0E8898" />
          <stop offset="52%" stopColor="#0A7080" />
          <stop offset="100%" stopColor="#075361" />
        </linearGradient>

        <linearGradient id="pcb-esp32-dark" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#1E2530" />
          <stop offset="55%" stopColor="#131820" />
          <stop offset="100%" stopColor="#0B0F15" />
        </linearGradient>

        <linearGradient id="pcb-pico-green" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#16794B" />
          <stop offset="55%" stopColor="#0E5E38" />
          <stop offset="100%" stopColor="#094327" />
        </linearGradient>

        <linearGradient id="pcb-module-blue" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#1D4E89" />
          <stop offset="100%" stopColor="#12315A" />
        </linearGradient>

        <linearGradient id="pcb-module-red" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#B91C1C" />
          <stop offset="100%" stopColor="#7F1D1D" />
        </linearGradient>

        <linearGradient id="pcb-module-purple" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#6D28D9" />
          <stop offset="100%" stopColor="#4C1D95" />
        </linearGradient>

        <linearGradient id="metal-steel" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#E2E8F0" />
          <stop offset="35%" stopColor="#CBD5E1" />
          <stop offset="70%" stopColor="#94A3B8" />
          <stop offset="100%" stopColor="#CBD5E1" />
        </linearGradient>

        <linearGradient id="metal-shield" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#E5E7EB" />
          <stop offset="45%" stopColor="#CBD5E1" />
          <stop offset="80%" stopColor="#9CA3AF" />
          <stop offset="100%" stopColor="#D1D5DB" />
        </linearGradient>

        <linearGradient id="breadboard-abs" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#F8FAFC" />
          <stop offset="50%" stopColor="#F1F5F9" />
          <stop offset="100%" stopColor="#E2E8F0" />
        </linearGradient>

        {/* Subtle Hardware PCB Elevation Shadow */}
        <filter id="pcb-drop-shadow" x="-12%" y="-12%" width="128%" height="132%">
          <feDropShadow dx="0" dy="4" stdDeviation="4.5" floodColor="#020617" floodOpacity="0.34" />
        </filter>

        {/* Engineering Grid Pattern synced with Pan/Zoom */}
        <pattern
          id="engineering-grid-minor"
          width={24 * zoom}
          height={24 * zoom}
          patternUnits="userSpaceOnUse"
          x={pan.x % (24 * zoom)}
          y={pan.y % (24 * zoom)}
        >
          <path
            d={`M ${24 * zoom} 0 L 0 0 0 ${24 * zoom}`}
            fill="none"
            stroke={minorGridStroke}
            strokeWidth={0.75}
          />
        </pattern>
        <pattern
          id="engineering-grid-major"
          width={120 * zoom}
          height={120 * zoom}
          patternUnits="userSpaceOnUse"
          x={pan.x % (120 * zoom)}
          y={pan.y % (120 * zoom)}
        >
          <rect width={120 * zoom} height={120 * zoom} fill="url(#engineering-grid-minor)" />
          <path
            d={`M ${120 * zoom} 0 L 0 0 0 ${120 * zoom}`}
            fill="none"
            stroke={majorGridStroke}
            strokeWidth={1}
          />
        </pattern>
      </defs>

      {/* Grid Background */}
      {showGrid && (
        <rect
          width="100%"
          height="100%"
          fill="url(#engineering-grid-major)"
          className="pointer-events-none"
        />
      )}

      {/* World Transform Layer */}
      <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
        {/* Layer 1: Realistic Hardware Boards, Breadboards & Peripherals */}
        <g data-layer="hardware-nodes">
          {nodes.map((node) => {
            const def = getHardwareDefinitionByComponentId(node.componentId);
            if (!def) return null;
            return (
              <HardwareRenderer
                key={node.instanceId}
                node={node}
                definition={def}
                simVisual={nodeVisuals?.[node.instanceId]}
                isSelected={selectedNodeSet.has(node.instanceId)}
                hasValidationError={nodeErrorSet.has(node.instanceId)}
                hasValidationWarning={nodeWarningSet.has(node.instanceId)}
                pinStatuses={pinStatuses}
                hoveredPinKey={hoveredPinKey}
                wiringMode={wiringMode || Boolean(activeWireOrigin)}
                onSelectNode={onSelectNode}
                onStartDragNode={onStartDragNode}
                onPinClick={onPinClick}
                onPinHover={onPinHover}
              />
            );
          })}
        </g>

        {/* Layer 2: Interactive Orthogonal Wires */}
        <g
          data-layer="circuit-wires"
          className={wiringMode || activeWireOrigin ? 'pointer-events-none' : undefined}
        >
          {renderedWires.map(({ wire, geom }) => {
            const isSelected = wire.id === selectedWireId;
            const strokeColor =
              wire.color ||
              (wire.signalType ? WIRE_COLOR_BY_SIGNAL[wire.signalType] : '#22D3EE');
            // Ensure black ground wires remain crisp in Dark Navy mode
            const visualColor =
              resolvedTheme === 'dark' &&
              (strokeColor.toUpperCase() === '#1E293B' ||
                strokeColor.toUpperCase() === '#0F172A' ||
                strokeColor.toUpperCase() === '#000000')
                ? '#475569'
                : strokeColor;

            return (
              <g
                key={wire.id}
                data-testid={`circuit-wire-${wire.id}`}
                data-wire-id={wire.id}
                className="cursor-pointer"
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectWire(wire.id, e);
                }}
              >
                {/* Wide Invisible Hit Target (end-trimmed so pins remain 100% unobstructed) */}
                <path
                  d={geom.hitPathD}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={14}
                  strokeLinecap="butt"
                  strokeLinejoin="round"
                />

                {/* Selected Halo */}
                {isSelected && (
                  <path
                    d={geom.pathD}
                    fill="none"
                    stroke="#22D3EE"
                    strokeWidth={8}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    opacity={0.4}
                    className="pointer-events-none"
                  />
                )}

                {/* Contrast Insulation Outer Casing */}
                <path
                  d={geom.pathD}
                  fill="none"
                  stroke={wireCasingStroke}
                  strokeWidth={isSelected ? 5.2 : 4.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  opacity={0.75}
                  className="pointer-events-none"
                />

                {/* Core Colored Jumper Wire */}
                <path
                  d={geom.pathD}
                  fill="none"
                  stroke={visualColor}
                  strokeWidth={isSelected ? 3.4 : 2.6}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="pointer-events-none"
                />

                {/* Terminal Pin Sleeves */}
                <circle
                  cx={geom.from.x}
                  cy={geom.from.y}
                  r={isSelected ? 4.2 : 3.2}
                  fill={visualColor}
                  stroke={isSelected ? '#22D3EE' : '#0F172A'}
                  strokeWidth={1.1}
                  className="pointer-events-none"
                />
                <circle
                  cx={geom.to.x}
                  cy={geom.to.y}
                  r={isSelected ? 4.2 : 3.2}
                  fill={visualColor}
                  stroke={isSelected ? '#22D3EE' : '#0F172A'}
                  strokeWidth={1.1}
                  className="pointer-events-none"
                />
              </g>
            );
          })}
        </g>

        {/* Layer 3: Live Orthogonal Wire Preview While Placing */}
        {livePreviewPath && (
          <g className="pointer-events-none" data-testid="wire-preview">
            <path
              d={livePreviewPath.pathD}
              fill="none"
              stroke={wirePreviewColor}
              strokeWidth={2.6}
              strokeDasharray="6 4"
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity={0.92}
            />
            <circle
              cx={livePreviewPath.from.x}
              cy={livePreviewPath.from.y}
              r={4.5}
              fill="#22D3EE"
              stroke="#0F172A"
              strokeWidth={1.2}
            />
            <circle
              cx={livePreviewPath.to.x}
              cy={livePreviewPath.to.y}
              r={3.5}
              fill={wirePreviewColor}
            />
          </g>
        )}

        {/* Layer 4: Multi-Selection Marquee Box */}
        {marqueeRect && marqueeRect.width > 3 && marqueeRect.height > 3 && (
          <rect
            x={marqueeRect.x}
            y={marqueeRect.y}
            width={marqueeRect.width}
            height={marqueeRect.height}
            fill="rgba(34, 211, 238, 0.12)"
            stroke="#22D3EE"
            strokeWidth={1.2 / zoom}
            strokeDasharray={`${4 / zoom} ${3 / zoom}`}
            className="pointer-events-none"
          />
        )}
      </g>
    </svg>
  );
}
