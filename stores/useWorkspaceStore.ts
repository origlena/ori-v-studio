'use client';

import { create } from 'zustand';
import {
  CircuitComponentNode,
  CircuitWire,
  ConsoleEntry,
  HardwareComponentSpec,
  ProjectFile,
  ProjectLibrarySpec,
  ProjectRecord,
  SaveStatus,
  SimulationShellStatus,
  TargetBoard,
  WireSignalType,
} from '@/types';
import { isSafeSourcePath } from '@/features/compiler/types/compiler.types';
import { clampPanelSize, computeNextNodePosition, snapToGrid } from '@/lib/workspace-logic';
import {
  cloneCircuitSnapshot,
  inferWireSignalType,
  isDuplicateWire,
  WIRE_COLOR_BY_SIGNAL,
  type CircuitSnapshot,
} from '@/features/hardware/board-interactions';
import {
  getBoardDefinitionByTargetBoard,
  getHardwareDefinitionByComponentId,
  isMicrocontrollerComponent,
  resolveCanonicalPinId,
  resolvePinDefinition,
} from '@/features/hardware/board-registry';
import { validateCircuit } from '@/features/hardware/circuit-validator';
import { generateCircuitNetlist } from '@/features/hardware/netlist';

export type MobileStudioTab = 'circuit' | 'code' | 'components' | 'inspect' | 'console';
export type BottomPanelTab =
  | 'simulation'
  | 'build'
  | 'diagnostics'
  | 'history'
  | 'validation'
  | 'netlist'
  | 'console'
  | 'terminal';
export type CanvasInteractionMode = 'select' | 'wire';
export type WireColorMode = 'auto' | WireSignalType;

const MAX_UNDO_HISTORY = 40;

interface WorkspaceState {
  activeProject: ProjectRecord | null;
  activeFileId: string | null;
  selectedNodeId: string | null;
  selectedNodeIds: string[];
  selectedWireId: string | null;
  interactionMode: CanvasInteractionMode;
  wireColorMode: WireColorMode;
  activeWireOrigin: { instanceId: string; pinId: string } | null;
  saveStatus: SaveStatus;
  simulationStatus: SimulationShellStatus;
  consoleEntries: ConsoleEntry[];
  leftSidebarWidth: number;
  rightEditorWidth: number;
  consoleHeight: number;
  canvasZoom: number;
  canvasPan: { x: number; y: number };
  showGrid: boolean;
  mobileTab: MobileStudioTab;
  bottomPanelTab: BottomPanelTab;
  undoStack: CircuitSnapshot[];
  redoStack: CircuitSnapshot[];

  loadProjectIntoWorkspace: (project: ProjectRecord, isDemoMode: boolean) => void;
  selectFile: (fileId: string) => void;
  selectFileByName: (fileName: string) => void;
  updateActiveFileContent: (content: string) => void;
  createProjectFile: (filePath: string, initialContent?: string) => { ok: boolean; error?: string };
  renameProjectFile: (fileId: string, nextPath: string) => { ok: boolean; error?: string };
  deleteProjectFile: (fileId: string) => { ok: boolean; error?: string };
  setMainProjectFile: (filePath: string) => void;
  addProjectLibrary: (library: ProjectLibrarySpec) => void;
  removeProjectLibrary: (libraryName: string) => void;
  addComponentToCanvas: (spec: HardwareComponentSpec) => void;
  moveCanvasNode: (instanceId: string, x: number, y: number) => void;
  setCanvasNodePositions: (
    positions: Record<string, { x: number; y: number }>,
    snap?: boolean
  ) => void;
  pushCircuitUndoSnapshot: () => void;
  rotateCanvasNode: (instanceId: string) => void;
  rotateSelectedNodes: () => void;
  removeCanvasNode: (instanceId: string) => void;
  selectCanvasNode: (instanceId: string | null) => void;
  setSelectedNodes: (instanceIds: string[]) => void;
  toggleNodeSelection: (instanceId: string) => void;
  setInteractionMode: (mode: CanvasInteractionMode) => void;
  setWireColorMode: (mode: WireColorMode) => void;
  startWireFromPin: (instanceId: string, pinId: string) => void;
  completeWireToPin: (toInstanceId: string, toPinId: string) => void;
  cancelWire: () => void;
  selectWire: (wireId: string | null) => void;
  deleteWire: (wireId: string) => void;
  deleteSelectedItems: () => void;
  updateNodeProperties: (
    instanceId: string,
    patch: Partial<NonNullable<CircuitComponentNode['properties']>>
  ) => void;
  switchPrimaryBoard: (targetBoard: TargetBoard) => void;
  renameActiveProject: (name: string) => void;
  undo: () => void;
  redo: () => void;
  setLeftSidebarWidth: (width: number) => void;
  setRightEditorWidth: (width: number) => void;
  setConsoleHeight: (height: number) => void;
  setCanvasZoom: (zoom: number) => void;
  setCanvasPan: (pan: { x: number; y: number }) => void;
  toggleGrid: () => void;
  setMobileTab: (tab: MobileStudioTab) => void;
  setBottomPanelTab: (tab: BottomPanelTab) => void;
  setSaveStatus: (status: SaveStatus) => void;
  triggerRunShellCheck: () => void;
  triggerStopShell: () => void;
  triggerResetWorkspace: () => void;
  clearConsole: () => void;
  appendConsole: (entry: Omit<ConsoleEntry, 'id' | 'timestamp'>) => void;
}

function makeTimestamp(): string {
  const now = new Date();
  return now.toTimeString().slice(0, 8);
}

function createEntry(
  level: ConsoleEntry['level'],
  source: ConsoleEntry['source'],
  message: string
): ConsoleEntry {
  return {
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: makeTimestamp(),
    level,
    source,
    message,
  };
}

function pushUndo(
  stack: CircuitSnapshot[],
  project: ProjectRecord
): CircuitSnapshot[] {
  const snap = cloneCircuitSnapshot(project.circuitNodes, project.wires);
  const next = [...stack, snap];
  return next.length > MAX_UNDO_HISTORY ? next.slice(next.length - MAX_UNDO_HISTORY) : next;
}

function formatResistanceLabel(ohms: number): string {
  if (ohms >= 1000) {
    const k = ohms / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}kΩ Resistor`;
  }
  return `${ohms}Ω Resistor`;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  activeProject: null,
  activeFileId: null,
  selectedNodeId: null,
  selectedNodeIds: [],
  selectedWireId: null,
  interactionMode: 'select',
  wireColorMode: 'auto',
  activeWireOrigin: null,
  saveStatus: SaveStatus.SAVED,
  simulationStatus: SimulationShellStatus.IDLE,
  consoleEntries: [],
  leftSidebarWidth: 264,
  rightEditorWidth: 420,
  consoleHeight: 204,
  canvasZoom: 0.9,
  canvasPan: { x: 24, y: 24 },
  showGrid: true,
  mobileTab: 'circuit',
  bottomPanelTab: 'validation',
  undoStack: [],
  redoStack: [],

  loadProjectIntoWorkspace: (project, isDemoMode) => {
    const firstFileId = project.files[0]?.id ?? null;
    const firstNodeId = project.circuitNodes[0]?.instanceId ?? null;
    const report = validateCircuit(project.circuitNodes, project.wires, project.board);
    const netlist = generateCircuitNetlist(project.circuitNodes, project.wires, project.board);

    set({
      activeProject: project,
      activeFileId: firstFileId,
      selectedNodeId: firstNodeId,
      selectedNodeIds: firstNodeId ? [firstNodeId] : [],
      selectedWireId: null,
      interactionMode: 'select',
      activeWireOrigin: null,
      saveStatus: SaveStatus.SAVED,
      simulationStatus: SimulationShellStatus.IDLE,
      canvasZoom: 0.9,
      canvasPan: { x: 24, y: 24 },
      undoStack: [],
      redoStack: [],
      consoleEntries: [
        createEntry(
          'system',
          'workspace',
          `Opened "${project.name}" (${project.circuitNodes.length} hardware modules, ${project.wires.length} wires, ${netlist.nets.length} active electrical nets).`
        ),
        createEntry(
          report.errorCount > 0 ? 'error' : report.warningCount > 0 ? 'warning' : 'info',
          'shell',
          `Hardware Designer, Electrical DRC Validator, Firmware Compiler & AVR Simulator ready: ${report.errorCount} error(s), ${report.warningCount} warning(s), ${report.infoCount} note(s).`
        ),
        createEntry(
          isDemoMode ? 'warning' : 'info',
          'firebase',
          isDemoMode
            ? 'Demo Mode active: circuit edits save locally in this browser. Sign in with Firebase Authentication to sync hardware designs to Cloud Firestore.'
            : 'Connected to Firebase Firestore workspace storage.'
        ),
      ],
    });
  },

  selectFile: (fileId) => set({ activeFileId: fileId }),

  selectFileByName: (fileName) =>
    set((state) => {
      if (!state.activeProject) return state;
      const targetLower = fileName.replace(/\\/g, '/').toLowerCase();
      const targetBase = targetLower.split('/').pop() ?? targetLower;
      const matched =
        state.activeProject.files.find(
          (f) => f.name.replace(/\\/g, '/').toLowerCase() === targetLower
        ) ??
        state.activeProject.files.find(
          (f) => (f.name.replace(/\\/g, '/').toLowerCase().split('/').pop() ?? '') === targetBase
        );
      if (!matched) return state;
      return { activeFileId: matched.id };
    }),

  updateActiveFileContent: (content) =>
    set((state) => {
      if (!state.activeProject || !state.activeFileId) return state;
      const files = state.activeProject.files.map((file) =>
        file.id === state.activeFileId ? { ...file, content } : file
      );
      return {
        activeProject: { ...state.activeProject, files },
        saveStatus: SaveStatus.UNSAVED,
      };
    }),

  createProjectFile: (rawPath, initialContent) => {
    const project = get().activeProject;
    if (!project) return { ok: false, error: 'No active project loaded.' };
    const cleanPath = rawPath.trim().replace(/^\/+/, '');
    if (!isSafeSourcePath(cleanPath)) {
      return {
        ok: false,
        error: 'Use a relative filename ending in .ino, .cpp, .c, .h, .hpp, .txt, or .json.',
      };
    }
    if (project.files.length >= 25) {
      return { ok: false, error: 'Maximum of 25 files per project reached.' };
    }
    if (project.files.some((f) => f.name.toLowerCase() === cleanPath.toLowerCase())) {
      return { ok: false, error: `File "${cleanPath}" already exists.` };
    }
    const language: ProjectFile['language'] = cleanPath.endsWith('.json')
      ? 'json'
      : cleanPath.endsWith('.txt')
      ? 'markdown'
      : 'cpp';
    const defaultContent =
      initialContent ??
      (cleanPath.endsWith('.h') || cleanPath.endsWith('.hpp')
        ? `#pragma once\n\n// ${cleanPath}\n`
        : cleanPath.endsWith('.json')
        ? `{\n  "board": "${project.board}"\n}\n`
        : cleanPath.endsWith('.txt')
        ? `# Project libraries (name@version)\n`
        : `#include <Arduino.h>\n\n// ${cleanPath}\n`);

    const newFile: ProjectFile = {
      id: `file-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      name: cleanPath,
      language,
      content: defaultContent,
    };

    set((state) => {
      if (!state.activeProject) return state;
      return {
        activeProject: {
          ...state.activeProject,
          files: [...state.activeProject.files, newFile],
        },
        activeFileId: newFile.id,
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: [
          ...state.consoleEntries,
          createEntry('info', 'editor', `Created firmware file "${cleanPath}".`),
        ],
      };
    });
    return { ok: true };
  },

  renameProjectFile: (fileId, rawNextPath) => {
    const project = get().activeProject;
    if (!project) return { ok: false, error: 'No active project loaded.' };
    const cleanPath = rawNextPath.trim().replace(/^\/+/, '');
    if (!isSafeSourcePath(cleanPath)) {
      return {
        ok: false,
        error: 'Invalid filename. Allowed extensions: .ino, .cpp, .c, .h, .hpp, .txt, .json.',
      };
    }
    const existing = project.files.find((f) => f.id === fileId);
    if (!existing) return { ok: false, error: 'File not found.' };
    if (
      project.files.some(
        (f) => f.id !== fileId && f.name.toLowerCase() === cleanPath.toLowerCase()
      )
    ) {
      return { ok: false, error: `File "${cleanPath}" already exists.` };
    }
    const language: ProjectFile['language'] = cleanPath.endsWith('.json')
      ? 'json'
      : cleanPath.endsWith('.txt')
      ? 'markdown'
      : 'cpp';

    set((state) => {
      if (!state.activeProject) return state;
      const nextMain =
        state.activeProject.mainFile === existing.name
          ? cleanPath
          : state.activeProject.mainFile;
      return {
        activeProject: {
          ...state.activeProject,
          mainFile: nextMain,
          files: state.activeProject.files.map((f) =>
            f.id === fileId ? { ...f, name: cleanPath, language } : f
          ),
        },
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: [
          ...state.consoleEntries,
          createEntry('info', 'editor', `Renamed "${existing.name}" to "${cleanPath}".`),
        ],
      };
    });
    return { ok: true };
  },

  deleteProjectFile: (fileId) => {
    const project = get().activeProject;
    if (!project) return { ok: false, error: 'No active project loaded.' };
    if (project.files.length <= 1) {
      return { ok: false, error: 'Project must retain at least one source file.' };
    }
    const target = project.files.find((f) => f.id === fileId);
    if (!target) return { ok: false, error: 'File not found.' };

    const remaining = project.files.filter((f) => f.id !== fileId);
    set((state) => {
      if (!state.activeProject) return state;
      return {
        activeProject: {
          ...state.activeProject,
          mainFile:
            state.activeProject.mainFile === target.name
              ? remaining[0]?.name
              : state.activeProject.mainFile,
          files: remaining,
        },
        activeFileId:
          state.activeFileId === fileId ? (remaining[0]?.id ?? null) : state.activeFileId,
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: [
          ...state.consoleEntries,
          createEntry('info', 'editor', `Deleted file "${target.name}".`),
        ],
      };
    });
    return { ok: true };
  },

  setMainProjectFile: (filePath) =>
    set((state) => {
      if (!state.activeProject) return state;
      return {
        activeProject: {
          ...state.activeProject,
          mainFile: filePath,
        },
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: [
          ...state.consoleEntries,
          createEntry('info', 'editor', `Set main compilation entry file to "${filePath}".`),
        ],
      };
    }),

  addProjectLibrary: (library) =>
    set((state) => {
      if (!state.activeProject) return state;
      const current = state.activeProject.libraries ?? [];
      if (current.some((l) => l.name.toLowerCase() === library.name.toLowerCase())) {
        return state;
      }
      return {
        activeProject: {
          ...state.activeProject,
          libraries: [...current, library].slice(0, 20),
        },
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: [
          ...state.consoleEntries,
          createEntry(
            'info',
            'compiler',
            `Added locked dependency ${library.name}@${library.version} to project.`
          ),
        ],
      };
    }),

  removeProjectLibrary: (libraryName) =>
    set((state) => {
      if (!state.activeProject) return state;
      const current = state.activeProject.libraries ?? [];
      return {
        activeProject: {
          ...state.activeProject,
          libraries: current.filter((l) => l.name !== libraryName),
        },
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: [
          ...state.consoleEntries,
          createEntry('info', 'compiler', `Removed library dependency "${libraryName}".`),
        ],
      };
    }),

  addComponentToCanvas: (spec) =>
    set((state) => {
      if (!state.activeProject) return state;
      const pos = computeNextNodePosition(state.activeProject.circuitNodes);
      const def = getHardwareDefinitionByComponentId(spec.id);
      const defaultProps: CircuitComponentNode['properties'] | undefined =
        spec.id === 'passive-resistor-220'
          ? { resistanceOhms: 220 }
          : spec.id === 'passive-led-5mm'
          ? { ledColor: 'red' }
          : def?.kind === 'board'
          ? { boardVariantId: def.id }
          : undefined;

      const newNode: CircuitComponentNode = {
        instanceId: `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        componentId: spec.id,
        label: spec.shortName,
        category: spec.category,
        x: pos.x,
        y: pos.y,
        rotation: 0,
        pins: def ? def.pins.slice(0, 8).map((p) => p.id) : spec.pins.slice(0, 6),
        ...(defaultProps ? { properties: defaultProps } : {}),
      };

      return {
        undoStack: pushUndo(state.undoStack, state.activeProject),
        redoStack: [],
        activeProject: {
          ...state.activeProject,
          circuitNodes: [...state.activeProject.circuitNodes, newNode],
        },
        selectedNodeId: newNode.instanceId,
        selectedNodeIds: [newNode.instanceId],
        selectedWireId: null,
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: [
          ...state.consoleEntries,
          createEntry(
            'info',
            'workspace',
            `Placed ${spec.name} on hardware canvas at (${pos.x}, ${pos.y}).`
          ),
        ],
      };
    }),

  pushCircuitUndoSnapshot: () =>
    set((state) => {
      if (!state.activeProject) return state;
      return {
        undoStack: pushUndo(state.undoStack, state.activeProject),
        redoStack: [],
      };
    }),

  moveCanvasNode: (instanceId, x, y) =>
    set((state) => {
      if (!state.activeProject) return state;
      const sx = snapToGrid(Math.max(24, x));
      const sy = snapToGrid(Math.max(24, y));
      return {
        activeProject: {
          ...state.activeProject,
          circuitNodes: state.activeProject.circuitNodes.map((n) =>
            n.instanceId === instanceId ? { ...n, x: sx, y: sy } : n
          ),
        },
        saveStatus: SaveStatus.UNSAVED,
      };
    }),

  setCanvasNodePositions: (positions, snap = true) =>
    set((state) => {
      if (!state.activeProject) return state;
      let changed = false;
      const nextNodes = state.activeProject.circuitNodes.map((node) => {
        const target = positions[node.instanceId];
        if (!target) return node;
        const nx = snap ? snapToGrid(Math.max(24, target.x), 12) : Math.max(24, Math.round(target.x));
        const ny = snap ? snapToGrid(Math.max(24, target.y), 12) : Math.max(24, Math.round(target.y));
        if (nx !== node.x || ny !== node.y) {
          changed = true;
          return { ...node, x: nx, y: ny };
        }
        return node;
      });
      if (!changed) return state;
      return {
        activeProject: {
          ...state.activeProject,
          circuitNodes: nextNodes,
        },
        saveStatus: SaveStatus.UNSAVED,
      };
    }),

  rotateCanvasNode: (instanceId) =>
    set((state) => {
      if (!state.activeProject) return state;
      return {
        undoStack: pushUndo(state.undoStack, state.activeProject),
        redoStack: [],
        activeProject: {
          ...state.activeProject,
          circuitNodes: state.activeProject.circuitNodes.map((n) =>
            n.instanceId === instanceId
              ? { ...n, rotation: (n.rotation + 90) % 360 }
              : n
          ),
        },
        saveStatus: SaveStatus.UNSAVED,
      };
    }),

  rotateSelectedNodes: () =>
    set((state) => {
      if (!state.activeProject || state.selectedNodeIds.length === 0) return state;
      const selected = new Set(state.selectedNodeIds);
      return {
        undoStack: pushUndo(state.undoStack, state.activeProject),
        redoStack: [],
        activeProject: {
          ...state.activeProject,
          circuitNodes: state.activeProject.circuitNodes.map((n) =>
            selected.has(n.instanceId)
              ? { ...n, rotation: (n.rotation + 90) % 360 }
              : n
          ),
        },
        saveStatus: SaveStatus.UNSAVED,
      };
    }),

  removeCanvasNode: (instanceId) =>
    set((state) => {
      if (!state.activeProject) return state;
      const target = state.activeProject.circuitNodes.find((n) => n.instanceId === instanceId);
      const remainingIds = state.selectedNodeIds.filter((id) => id !== instanceId);
      return {
        undoStack: pushUndo(state.undoStack, state.activeProject),
        redoStack: [],
        activeProject: {
          ...state.activeProject,
          circuitNodes: state.activeProject.circuitNodes.filter(
            (n) => n.instanceId !== instanceId
          ),
          wires: state.activeProject.wires.filter(
            (w) => w.fromInstanceId !== instanceId && w.toInstanceId !== instanceId
          ),
        },
        selectedNodeIds: remainingIds,
        selectedNodeId: remainingIds[0] ?? null,
        activeWireOrigin:
          state.activeWireOrigin?.instanceId === instanceId ? null : state.activeWireOrigin,
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: target
          ? [
              ...state.consoleEntries,
              createEntry('info', 'workspace', `Removed ${target.label} and its attached wires.`),
            ]
          : state.consoleEntries,
      };
    }),

  selectCanvasNode: (instanceId) =>
    set({
      selectedNodeId: instanceId,
      selectedNodeIds: instanceId ? [instanceId] : [],
      selectedWireId: null,
    }),

  setSelectedNodes: (instanceIds) => {
    const unique = Array.from(new Set(instanceIds));
    set({
      selectedNodeIds: unique,
      selectedNodeId: unique[0] ?? null,
      selectedWireId: null,
    });
  },

  toggleNodeSelection: (instanceId) =>
    set((state) => {
      const exists = state.selectedNodeIds.includes(instanceId);
      const next = exists
        ? state.selectedNodeIds.filter((id) => id !== instanceId)
        : [...state.selectedNodeIds, instanceId];
      return {
        selectedNodeIds: next,
        selectedNodeId: next[0] ?? null,
        selectedWireId: null,
      };
    }),

  setInteractionMode: (mode) =>
    set({
      interactionMode: mode,
      activeWireOrigin: mode === 'select' ? null : get().activeWireOrigin,
    }),

  setWireColorMode: (mode) => set({ wireColorMode: mode }),

  startWireFromPin: (instanceId, pinId) =>
    set((state) => {
      if (!state.activeProject) return state;
      const node = state.activeProject.circuitNodes.find((n) => n.instanceId === instanceId);
      if (!node) return state;
      const canonical = resolveCanonicalPinId(node.componentId, pinId);
      return {
        activeWireOrigin: { instanceId, pinId: canonical },
        selectedWireId: null,
      };
    }),

  completeWireToPin: (toInstanceId, toPinId) =>
    set((state) => {
      const project = state.activeProject;
      const origin = state.activeWireOrigin;
      if (!project || !origin) return state;

      const fromNode = project.circuitNodes.find((n) => n.instanceId === origin.instanceId);
      const toNode = project.circuitNodes.find((n) => n.instanceId === toInstanceId);
      if (!fromNode || !toNode) {
        return { activeWireOrigin: null };
      }

      const fromPinDef = resolvePinDefinition(fromNode.componentId, origin.pinId);
      const toPinDef = resolvePinDefinition(toNode.componentId, toPinId);
      if (!fromPinDef || !toPinDef) {
        return {
          activeWireOrigin: null,
          consoleEntries: [
            ...state.consoleEntries,
            createEntry('error', 'workspace', 'Cannot wire unrecognized pin reference.'),
          ],
        };
      }

      if (fromNode.instanceId === toNode.instanceId && fromPinDef.id === toPinDef.id) {
        return { activeWireOrigin: null };
      }

      if (
        isDuplicateWire(
          project.wires,
          project.circuitNodes,
          fromNode.instanceId,
          fromPinDef.id,
          toNode.instanceId,
          toPinDef.id
        )
      ) {
        return {
          activeWireOrigin: null,
          consoleEntries: [
            ...state.consoleEntries,
            createEntry(
              'warning',
              'workspace',
              `Connection already exists between ${fromNode.label}.${fromPinDef.label} and ${toNode.label}.${toPinDef.label}.`
            ),
          ],
        };
      }

      const signalType: WireSignalType =
        state.wireColorMode === 'auto'
          ? inferWireSignalType(fromPinDef, toPinDef)
          : state.wireColorMode;
      const color = WIRE_COLOR_BY_SIGNAL[signalType];

      const newWire: CircuitWire = {
        id: `wire-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        fromInstanceId: fromNode.instanceId,
        fromPin: fromPinDef.id,
        toInstanceId: toNode.instanceId,
        toPin: toPinDef.id,
        color,
        signalType,
      };

      const nextWires = [...project.wires, newWire];
      const validation = validateCircuit(project.circuitNodes, nextWires, project.board);
      const summarySuffix =
        validation.errorCount > 0
          ? ` — ${validation.errorCount} electrical error(s) detected!`
          : validation.warningCount > 0
          ? ` — ${validation.warningCount} warning(s).`
          : '';

      return {
        undoStack: pushUndo(state.undoStack, project),
        redoStack: [],
        activeProject: {
          ...project,
          wires: nextWires,
        },
        activeWireOrigin: null,
        selectedWireId: newWire.id,
        selectedNodeId: null,
        selectedNodeIds: [],
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: [
          ...state.consoleEntries,
          createEntry(
            validation.errorCount > 0 ? 'error' : 'info',
            'workspace',
            `Wired ${fromNode.label}.${fromPinDef.label} → ${toNode.label}.${toPinDef.label} (${signalType})${summarySuffix}`
          ),
        ],
      };
    }),

  cancelWire: () => set({ activeWireOrigin: null }),

  selectWire: (wireId) =>
    set({
      selectedWireId: wireId,
      selectedNodeId: null,
      selectedNodeIds: [],
      activeWireOrigin: null,
    }),

  deleteWire: (wireId) =>
    set((state) => {
      if (!state.activeProject) return state;
      const existing = state.activeProject.wires.find((w) => w.id === wireId);
      if (!existing) return state;
      return {
        undoStack: pushUndo(state.undoStack, state.activeProject),
        redoStack: [],
        activeProject: {
          ...state.activeProject,
          wires: state.activeProject.wires.filter((w) => w.id !== wireId),
        },
        selectedWireId: state.selectedWireId === wireId ? null : state.selectedWireId,
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: [
          ...state.consoleEntries,
          createEntry(
            'info',
            'workspace',
            `Deleted wire ${existing.fromPin} → ${existing.toPin}.`
          ),
        ],
      };
    }),

  deleteSelectedItems: () =>
    set((state) => {
      if (!state.activeProject) return state;
      if (state.selectedWireId) {
        const wire = state.activeProject.wires.find((w) => w.id === state.selectedWireId);
        if (!wire) return state;
        return {
          undoStack: pushUndo(state.undoStack, state.activeProject),
          redoStack: [],
          activeProject: {
            ...state.activeProject,
            wires: state.activeProject.wires.filter((w) => w.id !== state.selectedWireId),
          },
          selectedWireId: null,
          saveStatus: SaveStatus.UNSAVED,
          consoleEntries: [
            ...state.consoleEntries,
            createEntry('info', 'workspace', `Deleted selected wire (${wire.fromPin} → ${wire.toPin}).`),
          ],
        };
      }

      if (state.selectedNodeIds.length === 0) return state;
      const removedSet = new Set(state.selectedNodeIds);
      const removedCount = state.activeProject.circuitNodes.filter((n) =>
        removedSet.has(n.instanceId)
      ).length;
      if (removedCount === 0) return state;

      return {
        undoStack: pushUndo(state.undoStack, state.activeProject),
        redoStack: [],
        activeProject: {
          ...state.activeProject,
          circuitNodes: state.activeProject.circuitNodes.filter(
            (n) => !removedSet.has(n.instanceId)
          ),
          wires: state.activeProject.wires.filter(
            (w) => !removedSet.has(w.fromInstanceId) && !removedSet.has(w.toInstanceId)
          ),
        },
        selectedNodeId: null,
        selectedNodeIds: [],
        activeWireOrigin:
          state.activeWireOrigin && removedSet.has(state.activeWireOrigin.instanceId)
            ? null
            : state.activeWireOrigin,
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: [
          ...state.consoleEntries,
          createEntry(
            'info',
            'workspace',
            `Removed ${removedCount} selected component${removedCount > 1 ? 's' : ''} from canvas.`
          ),
        ],
      };
    }),

  updateNodeProperties: (instanceId, patch) =>
    set((state) => {
      if (!state.activeProject) return state;
      return {
        undoStack: pushUndo(state.undoStack, state.activeProject),
        redoStack: [],
        activeProject: {
          ...state.activeProject,
          circuitNodes: state.activeProject.circuitNodes.map((n) => {
            if (n.instanceId !== instanceId) return n;
            const nextProps = { ...(n.properties ?? {}), ...patch };
            let nextLabel = n.label;
            if (n.componentId === 'passive-resistor-220' && typeof nextProps.resistanceOhms === 'number') {
              nextLabel = formatResistanceLabel(nextProps.resistanceOhms);
            } else if (n.componentId === 'passive-led-5mm' && nextProps.ledColor) {
              const colorName = nextProps.ledColor.charAt(0).toUpperCase() + nextProps.ledColor.slice(1);
              nextLabel = `LED 5mm (${colorName})`;
            }
            return {
              ...n,
              label: nextLabel,
              properties: nextProps,
            };
          }),
        },
        saveStatus: SaveStatus.UNSAVED,
      };
    }),

  switchPrimaryBoard: (targetBoard) =>
    set((state) => {
      if (!state.activeProject) return state;
      const boardDef = getBoardDefinitionByTargetBoard(targetBoard);
      if (!boardDef) {
        return {
          undoStack: pushUndo(state.undoStack, state.activeProject),
          redoStack: [],
          activeProject: {
            ...state.activeProject,
            board: targetBoard,
          },
          saveStatus: SaveStatus.UNSAVED,
          consoleEntries: [
            ...state.consoleEntries,
            createEntry(
              'system',
              'workspace',
              `Switched target firmware board to ${targetBoard}.`
            ),
          ],
        };
      }

      const existingBoardIndex = state.activeProject.circuitNodes.findIndex((n) =>
        isMicrocontrollerComponent(n.componentId)
      );

      let nextNodes: CircuitComponentNode[];
      let nextWires: CircuitWire[];
      let selectedId: string;

      if (existingBoardIndex >= 0) {
        const oldNode = state.activeProject.circuitNodes[existingBoardIndex];
        if (oldNode.componentId === boardDef.componentId) {
          return {
            selectedNodeId: oldNode.instanceId,
            selectedNodeIds: [oldNode.instanceId],
          };
        }
        const replaced: CircuitComponentNode = {
          ...oldNode,
          componentId: boardDef.componentId,
          label: boardDef.name,
          pins: boardDef.pins.slice(0, 8).map((p) => p.id),
          properties: {
            ...(oldNode.properties ?? {}),
            boardVariantId: boardDef.id,
          },
        };
        selectedId = replaced.instanceId;
        nextNodes = state.activeProject.circuitNodes.map((n, i) =>
          i === existingBoardIndex ? replaced : n
        );
        // Remove wires attached to old board pins that do not map to the new board
        nextWires = state.activeProject.wires.filter((w) => {
          if (w.fromInstanceId === oldNode.instanceId) {
            return Boolean(resolvePinDefinition(boardDef.componentId, w.fromPin));
          }
          if (w.toInstanceId === oldNode.instanceId) {
            return Boolean(resolvePinDefinition(boardDef.componentId, w.toPin));
          }
          return true;
        });
      } else {
        const created: CircuitComponentNode = {
          instanceId: `node-board-${Date.now().toString(36)}`,
          componentId: boardDef.componentId,
          label: boardDef.name,
          category: 'Microcontrollers',
          x: 72,
          y: 96,
          rotation: 0,
          pins: boardDef.pins.slice(0, 8).map((p) => p.id),
          properties: { boardVariantId: boardDef.id },
        };
        selectedId = created.instanceId;
        nextNodes = [created, ...state.activeProject.circuitNodes];
        nextWires = state.activeProject.wires;
      }

      const prunedCount = state.activeProject.wires.length - nextWires.length;

      return {
        undoStack: pushUndo(state.undoStack, state.activeProject),
        redoStack: [],
        activeProject: {
          ...state.activeProject,
          board: targetBoard,
          circuitNodes: nextNodes,
          wires: nextWires,
        },
        selectedNodeId: selectedId,
        selectedNodeIds: [selectedId],
        selectedWireId: null,
        activeWireOrigin: null,
        saveStatus: SaveStatus.UNSAVED,
        consoleEntries: [
          ...state.consoleEntries,
          createEntry(
            'system',
            'workspace',
            `Switched primary development board to ${boardDef.name} (${boardDef.logicVoltage}V logic)${
              prunedCount > 0 ? `. Removed ${prunedCount} incompatible wire(s).` : '.'
            }`
          ),
        ],
      };
    }),

  renameActiveProject: (name) =>
    set((state) => {
      const trimmed = name.trim();
      if (!state.activeProject || !trimmed) return state;
      return {
        activeProject: {
          ...state.activeProject,
          name: trimmed,
        },
        saveStatus: SaveStatus.UNSAVED,
      };
    }),

  undo: () =>
    set((state) => {
      if (!state.activeProject || state.undoStack.length === 0) return state;
      const previous = state.undoStack[state.undoStack.length - 1];
      const currentSnap = cloneCircuitSnapshot(
        state.activeProject.circuitNodes,
        state.activeProject.wires
      );
      return {
        undoStack: state.undoStack.slice(0, -1),
        redoStack: [...state.redoStack, currentSnap].slice(-MAX_UNDO_HISTORY),
        activeProject: {
          ...state.activeProject,
          circuitNodes: previous.circuitNodes,
          wires: previous.wires,
        },
        activeWireOrigin: null,
        selectedWireId: null,
        saveStatus: SaveStatus.UNSAVED,
      };
    }),

  redo: () =>
    set((state) => {
      if (!state.activeProject || state.redoStack.length === 0) return state;
      const nextSnap = state.redoStack[state.redoStack.length - 1];
      const currentSnap = cloneCircuitSnapshot(
        state.activeProject.circuitNodes,
        state.activeProject.wires
      );
      return {
        undoStack: [...state.undoStack, currentSnap].slice(-MAX_UNDO_HISTORY),
        redoStack: state.redoStack.slice(0, -1),
        activeProject: {
          ...state.activeProject,
          circuitNodes: nextSnap.circuitNodes,
          wires: nextSnap.wires,
        },
        activeWireOrigin: null,
        selectedWireId: null,
        saveStatus: SaveStatus.UNSAVED,
      };
    }),

  setLeftSidebarWidth: (width) =>
    set({ leftSidebarWidth: clampPanelSize(width, { min: 200, max: 360 }) }),

  setRightEditorWidth: (width) =>
    set({ rightEditorWidth: clampPanelSize(width, { min: 280, max: 680 }) }),

  setConsoleHeight: (height) =>
    set({ consoleHeight: clampPanelSize(height, { min: 130, max: 380 }) }),

  setCanvasZoom: (zoom) =>
    set({ canvasZoom: Math.max(0.4, Math.min(2.2, Number(zoom.toFixed(2)))) }),

  setCanvasPan: (pan) =>
    set({ canvasPan: { x: Math.round(pan.x), y: Math.round(pan.y) } }),

  toggleGrid: () => set((state) => ({ showGrid: !state.showGrid })),

  setMobileTab: (tab) => set({ mobileTab: tab }),

  setBottomPanelTab: (tab) => set({ bottomPanelTab: tab }),

  setSaveStatus: (status) => set({ saveStatus: status }),

  triggerRunShellCheck: () => {
    const project = get().activeProject;
    if (!project) return;
    const activeFile = project.files.find((f) => f.id === get().activeFileId);
    const report = validateCircuit(project.circuitNodes, project.wires, project.board);
    const netlist = generateCircuitNetlist(project.circuitNodes, project.wires, project.board);

    set((state) => ({
      simulationStatus: SimulationShellStatus.SHELL_CHECK,
      bottomPanelTab: report.issues.length > 0 ? 'validation' : state.bottomPanelTab,
      consoleEntries: [
        ...state.consoleEntries,
        createEntry(
          report.errorCount > 0 ? 'error' : report.warningCount > 0 ? 'warning' : 'info',
          'shell',
          `Electrical check for "${activeFile?.name ?? 'main.cpp'}": ${report.errorCount} error(s), ${report.warningCount} warning(s), ${netlist.nets.length} net(s) verified. Use Simulate to run AVR firmware or Build to compile.`
        ),
      ],
    }));
  },

  triggerStopShell: () =>
    set((state) => ({
      simulationStatus: SimulationShellStatus.STOPPED,
      consoleEntries: [
        ...state.consoleEntries,
        createEntry(
          'info',
          'shell',
          'Workspace returned to Stopped state. Electrical validation remains active continuously during wiring.'
        ),
      ],
    })),

  triggerResetWorkspace: () =>
    set((state) => ({
      simulationStatus: SimulationShellStatus.IDLE,
      canvasZoom: 0.9,
      canvasPan: { x: 24, y: 24 },
      activeWireOrigin: null,
      consoleEntries: [
        ...state.consoleEntries,
        createEntry(
          'system',
          'workspace',
          'Canvas viewport pan/zoom and inspection shell reset to default.'
        ),
      ],
    })),

  clearConsole: () => set({ consoleEntries: [] }),

  appendConsole: (entry) =>
    set((state) => ({
      consoleEntries: [
        ...state.consoleEntries,
        createEntry(entry.level, entry.source, entry.message),
      ],
    })),
}));
