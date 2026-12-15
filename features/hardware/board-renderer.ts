import type { CircuitComponentNode, CircuitWire } from '@/types';
import type { HardwareBoardDefinition, PinDefinition } from './board-metadata';
import {
  getHardwareDefinitionByComponentId,
  resolvePinDefinition,
} from './board-registry';

/**
 * Canonical visual scale: 5 SVG pixels per real physical millimeter.
 * Physical pin coordinates in millimeters remain strictly independent of viewport zoom/pan.
 */
export const PIXELS_PER_MM = 5;

export interface Point2D {
  x: number;
  y: number;
}

export interface ComponentDimensionsPx {
  width: number;
  height: number;
}

export function mmToPx(mm: number): number {
  return Number((mm * PIXELS_PER_MM).toFixed(2));
}

export function getComponentDimensionsPx(
  defOrComponentId: HardwareBoardDefinition | string
): ComponentDimensionsPx {
  const def =
    typeof defOrComponentId === 'string'
      ? getHardwareDefinitionByComponentId(defOrComponentId)
      : defOrComponentId;
  if (!def) {
    return { width: 160, height: 96 };
  }
  return {
    width: mmToPx(def.dimensions.width),
    height: mmToPx(def.dimensions.height),
  };
}

/**
 * Converts a pin's physical millimeter coordinates into local pixel coordinates
 * relative to the unrotated component top-left origin.
 */
export function getLocalPinPositionPx(pin: PinDefinition): Point2D {
  return {
    x: mmToPx(pin.physicalPosition.x),
    y: mmToPx(pin.physicalPosition.y),
  };
}

/**
 * Transforms a pin's physical mm position into world-space SVG canvas coordinates,
 * accounting for the placed component's (x, y) and rotation (0, 90, 180, 270 deg)
 * around the component's geometric center.
 */
export function getWorldPinPositionPx(
  node: CircuitComponentNode,
  rawPinId: string
): Point2D | null {
  const def = getHardwareDefinitionByComponentId(node.componentId);
  if (!def) return null;
  const pin = resolvePinDefinition(node.componentId, rawPinId);
  if (!pin) return null;

  const { width, height } = getComponentDimensionsPx(def);
  const local = getLocalPinPositionPx(pin);
  const cx = width / 2;
  const cy = height / 2;

  const dx = local.x - cx;
  const dy = local.y - cy;

  const normalizedRot = ((node.rotation % 360) + 360) % 360;
  let rx = dx;
  let ry = dy;
  if (normalizedRot === 90) {
    rx = -dy;
    ry = dx;
  } else if (normalizedRot === 180) {
    rx = -dx;
    ry = -dy;
  } else if (normalizedRot === 270) {
    rx = dy;
    ry = -dx;
  } else if (normalizedRot !== 0) {
    const rad = (normalizedRot * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    rx = dx * cos - dy * sin;
    ry = dx * sin + dy * cos;
  }

  return {
    x: Number((node.x + cx + rx).toFixed(2)),
    y: Number((node.y + cy + ry).toFixed(2)),
  };
}

/**
 * Computes an outward stub vector direction for a pin relative to its board/component edge
 * so routed orthogonal wires exit headers cleanly instead of crossing over the PCB.
 */
export function getPinExitDirection(
  node: CircuitComponentNode,
  rawPinId: string
): Point2D {
  const def = getHardwareDefinitionByComponentId(node.componentId);
  const pin = resolvePinDefinition(node.componentId, rawPinId);
  if (!def || !pin) return { x: 0, y: -1 };

  // Breadboard tie-points exit vertically away from the center channel
  if (def.kind === 'breadboard') {
    const localY = pin.physicalPosition.y;
    const dir = localY < def.dimensions.height / 2 ? { x: 0, y: -1 } : { x: 0, y: 1 };
    return rotateVector(dir, node.rotation);
  }

  const distTop = pin.physicalPosition.y;
  const distBottom = def.dimensions.height - pin.physicalPosition.y;
  const distLeft = pin.physicalPosition.x;
  const distRight = def.dimensions.width - pin.physicalPosition.x;
  const minDist = Math.min(distTop, distBottom, distLeft, distRight);

  let localDir: Point2D = { x: 0, y: -1 };
  if (minDist === distTop) localDir = { x: 0, y: -1 };
  else if (minDist === distBottom) localDir = { x: 0, y: 1 };
  else if (minDist === distLeft) localDir = { x: -1, y: 0 };
  else localDir = { x: 1, y: 0 };

  return rotateVector(localDir, node.rotation);
}

function rotateVector(v: Point2D, rotationDeg: number): Point2D {
  const norm = ((rotationDeg % 360) + 360) % 360;
  if (norm === 90) return { x: -v.y, y: v.x };
  if (norm === 180) return { x: -v.x, y: -v.y };
  if (norm === 270) return { x: v.y, y: -v.x };
  return v;
}

/**
 * Generates deterministic orthogonal polyline waypoints between two world pin coordinates,
 * with clean stub clearances and subtle lane offsetting based on wire index to minimize overlaps.
 */
export function computeOrthogonalWirePoints(
  from: Point2D,
  to: Point2D,
  fromDir: Point2D,
  toDir: Point2D,
  laneIndex = 0
): Point2D[] {
  const laneOffset = ((laneIndex % 5) - 2) * 7;
  const stub = 18 + (laneIndex % 3) * 6;

  const p1: Point2D = {
    x: from.x + fromDir.x * stub,
    y: from.y + fromDir.y * stub,
  };
  const p2: Point2D = {
    x: to.x + toDir.x * stub,
    y: to.y + toDir.y * stub,
  };

  const points: Point2D[] = [from, p1];

  const fromVertical = Math.abs(fromDir.y) >= Math.abs(fromDir.x);
  const toVertical = Math.abs(toDir.y) >= Math.abs(toDir.x);

  if (fromVertical && toVertical) {
    if (fromDir.y * toDir.y > 0) {
      // Both pins exit in the same vertical direction (e.g. both top-row headers):
      // route cleanly outside both boards instead of dipping across a PCB.
      const routeY =
        fromDir.y < 0
          ? Math.min(p1.y, p2.y) - Math.abs(laneOffset)
          : Math.max(p1.y, p2.y) + Math.abs(laneOffset);
      points.push({ x: p1.x, y: routeY }, { x: p2.x, y: routeY });
    } else if ((p2.y - p1.y) * fromDir.y >= 0) {
      const midY = (p1.y + p2.y) / 2 + laneOffset;
      points.push({ x: p1.x, y: midY }, { x: p2.x, y: midY });
    } else {
      const midX = (p1.x + p2.x) / 2 + laneOffset;
      points.push({ x: midX, y: p1.y }, { x: midX, y: p2.y });
    }
  } else if (!fromVertical && !toVertical) {
    if (fromDir.x * toDir.x > 0) {
      const routeX =
        fromDir.x < 0
          ? Math.min(p1.x, p2.x) - Math.abs(laneOffset)
          : Math.max(p1.x, p2.x) + Math.abs(laneOffset);
      points.push({ x: routeX, y: p1.y }, { x: routeX, y: p2.y });
    } else if ((p2.x - p1.x) * fromDir.x >= 0) {
      const midX = (p1.x + p2.x) / 2 + laneOffset;
      points.push({ x: midX, y: p1.y }, { x: midX, y: p2.y });
    } else {
      const midY = (p1.y + p2.y) / 2 + laneOffset;
      points.push({ x: p1.x, y: midY }, { x: p2.x, y: midY });
    }
  } else if (fromVertical && !toVertical) {
    // Avoid reversing opposite fromDir.y back across the PCB body
    if ((p2.y - p1.y) * fromDir.y < 0) {
      points.push({ x: p2.x, y: p1.y });
    } else {
      points.push({ x: p1.x, y: p2.y });
    }
  } else {
    // !fromVertical && toVertical: avoid reversing opposite fromDir.x across the component body
    if ((p2.x - p1.x) * fromDir.x < 0) {
      points.push({ x: p1.x, y: p2.y });
    } else {
      points.push({ x: p2.x, y: p1.y });
    }
  }

  points.push(p2, to);
  return simplifyOrthogonalPoints(points);
}

/**
 * Trims `trimPx` from both ends of a polyline so invisible wide wire hit-targets
 * never overlap circular pin hover/click regions at wire terminals.
 */
export function trimPolylineEnds(points: Point2D[], trimPx = 10): Point2D[] {
  if (points.length < 2) return points;

  const segLens: number[] = [];
  let totalLen = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const len = Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
    segLens.push(len);
    totalLen += len;
  }

  if (totalLen <= 2) return points;
  const trim = Math.min(trimPx, totalLen * 0.35);

  const sliceFromDistance = (dist: number): { index: number; point: Point2D } => {
    let acc = 0;
    for (let i = 0; i < segLens.length; i++) {
      const len = segLens[i];
      if (acc + len >= dist || i === segLens.length - 1) {
        const t = len > 0 ? Math.max(0, Math.min(1, (dist - acc) / len)) : 0;
        return {
          index: i,
          point: {
            x: Number((points[i].x + (points[i + 1].x - points[i].x) * t).toFixed(1)),
            y: Number((points[i].y + (points[i + 1].y - points[i].y) * t).toFixed(1)),
          },
        };
      }
      acc += len;
    }
    return { index: 0, point: points[0] };
  };

  const start = sliceFromDistance(trim);
  const end = sliceFromDistance(totalLen - trim);
  const trimmed: Point2D[] = [start.point];
  for (let i = start.index + 1; i <= end.index; i++) {
    trimmed.push(points[i]);
  }
  trimmed.push(end.point);
  return simplifyOrthogonalPoints(trimmed);
}

function simplifyOrthogonalPoints(raw: Point2D[]): Point2D[] {
  const deduped: Point2D[] = [];
  for (const pt of raw) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > 0.5) {
      deduped.push({ x: Number(pt.x.toFixed(1)), y: Number(pt.y.toFixed(1)) });
    }
  }
  // Remove collinear middle points
  if (deduped.length <= 2) return deduped;
  const clean: Point2D[] = [deduped[0]];
  for (let i = 1; i < deduped.length - 1; i++) {
    const a = clean[clean.length - 1];
    const b = deduped[i];
    const c = deduped[i + 1];
    const collinearX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5;
    const collinearY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5;
    if (!collinearX && !collinearY) {
      clean.push(b);
    }
  }
  clean.push(deduped[deduped.length - 1]);
  return clean;
}

/**
 * Converts orthogonal waypoints into a crisp SVG path with smooth rounded bends.
 */
export function buildRoundedSvgPath(points: Point2D[], cornerRadius = 8): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;

  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const next = points[i + 1];

    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);

    const r = Math.min(cornerRadius, len1 / 2, len2 / 2);
    if (r < 0.5) {
      d += ` L ${curr.x} ${curr.y}`;
      continue;
    }

    const startX = curr.x + (v1x / len1) * r;
    const startY = curr.y + (v1y / len1) * r;
    const endX = curr.x + (v2x / len2) * r;
    const endY = curr.y + (v2y / len2) * r;

    d += ` L ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${curr.x} ${curr.y} ${endX.toFixed(1)} ${endY.toFixed(1)}`;
  }

  const last = points[points.length - 1];
  d += ` L ${last.x} ${last.y}`;
  return d;
}

export function resolveWireGeometry(
  wire: CircuitWire,
  nodes: CircuitComponentNode[],
  laneIndex: number
): { from: Point2D; to: Point2D; points: Point2D[]; pathD: string; hitPathD: string } | null {
  const fromNode = nodes.find((n) => n.instanceId === wire.fromInstanceId);
  const toNode = nodes.find((n) => n.instanceId === wire.toInstanceId);
  if (!fromNode || !toNode) return null;

  const from = getWorldPinPositionPx(fromNode, wire.fromPin);
  const to = getWorldPinPositionPx(toNode, wire.toPin);
  if (!from || !to) return null;

  if (wire.waypoints && wire.waypoints.length > 0) {
    const points = simplifyOrthogonalPoints([from, ...wire.waypoints, to]);
    const hitPoints = trimPolylineEnds(points, 10);
    return {
      from,
      to,
      points,
      pathD: buildRoundedSvgPath(points, 8),
      hitPathD: buildRoundedSvgPath(hitPoints, 6),
    };
  }

  const fromDir = getPinExitDirection(fromNode, wire.fromPin);
  const toDir = getPinExitDirection(toNode, wire.toPin);
  const points = computeOrthogonalWirePoints(from, to, fromDir, toDir, laneIndex);
  const hitPoints = trimPolylineEnds(points, 10);
  return {
    from,
    to,
    points,
    pathD: buildRoundedSvgPath(points, 8),
    hitPathD: buildRoundedSvgPath(hitPoints, 6),
  };
}
