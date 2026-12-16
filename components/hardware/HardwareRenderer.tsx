'use client';

import React from 'react';
import type { CircuitComponentNode } from '@/types';
import type { HardwareBoardDefinition, PinDefinition } from '@/features/hardware/board-metadata';
import { getComponentDimensionsPx } from '@/features/hardware/board-renderer';
import { BoardComponents } from './BoardComponents';
import { BoardSilkscreen } from './BoardSilkscreen';
import { PinRenderer, type PinVisualStatus } from './PinRenderer';

import type { SimulationNodeVisual } from '@/features/simulation/types/simulation.types';

interface HardwareRendererProps {
  node: CircuitComponentNode;
  definition: HardwareBoardDefinition;
  simVisual?: SimulationNodeVisual;
  isSelected: boolean;
  hasValidationError: boolean;
  hasValidationWarning: boolean;
  pinStatuses: Map<string, PinVisualStatus>;
  hoveredPinKey: string | null;
  wiringMode: boolean;
  onSelectNode: (instanceId: string, additive: boolean) => void;
  onStartDragNode: (instanceId: string, e: React.PointerEvent<SVGGElement>) => void;
  onPinClick: (instanceId: string, pin: PinDefinition, e: React.MouseEvent | React.KeyboardEvent) => void;
  onPinHover: (instanceId: string, pin: PinDefinition | null, clientX?: number, clientY?: number) => void;
}

export const HardwareRenderer = React.memo(function HardwareRenderer({
  node,
  definition,
  simVisual,
  isSelected,
  hasValidationError,
  hasValidationWarning,
  pinStatuses,
  hoveredPinKey,
  wiringMode,
  onSelectNode,
  onStartDragNode,
  onPinClick,
  onPinHover,
}: HardwareRendererProps) {
  const { width, height } = getComponentDimensionsPx(definition);
  const cx = width / 2;
  const cy = height / 2;

  return (
    <g
      data-testid={`hardware-node-${node.instanceId}`}
      data-component-id={definition.id}
      transform={`translate(${node.x}, ${node.y}) rotate(${node.rotation}, ${cx}, ${cy})`}
      className={wiringMode ? 'cursor-default' : 'cursor-grab active:cursor-grabbing'}
      onPointerDown={(e) => {
        if (wiringMode) {
          e.stopPropagation();
          onSelectNode(node.instanceId, e.shiftKey);
          return;
        }
        onStartDragNode(node.instanceId, e);
      }}
      onClick={(e) => {
        e.stopPropagation();
        onSelectNode(node.instanceId, e.shiftKey);
      }}
    >
      {/* Realistic Hardware Drop Shadow */}
      <g filter="url(#pcb-drop-shadow)">
        <BoardComponents definition={definition} node={node} simVisual={simVisual} />
      </g>

      {/* Authentic Silkscreen Layer */}
      <BoardSilkscreen definition={definition} />

      {/* Selection & Validation Outline */}
      {(isSelected || hasValidationError || hasValidationWarning) && (
        <rect
          x={-4}
          y={-4}
          width={width + 8}
          height={height + 8}
          rx={7}
          fill="none"
          stroke={
            isSelected
              ? '#22D3EE'
              : hasValidationError
              ? '#EF4444'
              : '#F59E0B'
          }
          strokeWidth={isSelected ? 2 : 1.5}
          strokeDasharray={isSelected ? '6 3' : undefined}
          className="pointer-events-none"
        />
      )}

      {/* Interactive Physical Pins */}
      <PinRenderer
        instanceId={node.instanceId}
        nodeLabel={node.label}
        definition={definition}
        pinStatuses={pinStatuses}
        hoveredPinKey={hoveredPinKey}
        wiringMode={wiringMode}
        onPinClick={onPinClick}
        onPinHover={onPinHover}
      />

      {/* Quiet Component Reference Caption Below Component */}
      <text
        x={cx}
        y={height + 14}
        fill="#94A3B8"
        fontSize="9"
        fontWeight="600"
        fontFamily="var(--font-mono), monospace"
        textAnchor="middle"
        className="pointer-events-none select-none"
      >
        {node.label}
      </text>
    </g>
  );
});
