import {
  CircuitComponentNode,
  HardwareCategory,
  HardwareComponentSpec,
  ProjectRecord,
  TargetBoard,
} from '@/types';

export interface PanelConstraints {
  min: number;
  max: number;
}

export function clampPanelSize(value: number, constraints: PanelConstraints): number {
  if (Number.isNaN(value)) return constraints.min;
  return Math.max(constraints.min, Math.min(constraints.max, Math.round(value)));
}

export function snapToGrid(coord: number, gridSize = 24): number {
  return Math.round(coord / gridSize) * gridSize;
}

export function filterProjects(
  projects: ProjectRecord[],
  query: string,
  boardFilter: TargetBoard | 'all'
): ProjectRecord[] {
  const normalizedQuery = query.trim().toLowerCase();
  return projects.filter((project) => {
    const matchesBoard = boardFilter === 'all' || project.board === boardFilter;
    if (!matchesBoard) return false;
    if (!normalizedQuery) return true;
    const haystack = [
      project.name,
      project.description,
      project.board,
      ...project.tags,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

export function filterHardwareComponents(
  components: HardwareComponentSpec[],
  query: string,
  category: HardwareCategory | 'All'
): HardwareComponentSpec[] {
  const normalizedQuery = query.trim().toLowerCase();
  return components.filter((item) => {
    const matchesCategory = category === 'All' || item.category === category;
    if (!matchesCategory) return false;
    if (!normalizedQuery) return true;
    const haystack = [
      item.name,
      item.shortName,
      item.category,
      item.interfaceType,
      item.description,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

export function computeNextNodePosition(
  existingNodes: CircuitComponentNode[]
): { x: number; y: number } {
  const index = existingNodes.length;
  const col = index % 3;
  const row = Math.floor(index / 3);
  return {
    x: snapToGrid(96 + col * 312),
    y: snapToGrid(96 + row * 240),
  };
}

export function serializeProjectForExport(project: ProjectRecord): string {
  const payload = {
    schemaVersion: '2.0',
    exportedFrom: 'ORI V STUDIO (Sprint 02)',
    name: project.name,
    description: project.description,
    board: project.board,
    tags: project.tags,
    files: project.files.map((f) => ({
      name: f.name,
      language: f.language,
      content: f.content,
    })),
    circuitNodes: project.circuitNodes,
    wires: project.wires,
  };
  return JSON.stringify(payload, null, 2);
}

export function formatRelativeDate(isoDate: string): string {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return 'Recently';
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}
