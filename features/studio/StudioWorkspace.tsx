'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Code2, Cpu, FolderKanban, Layers, ShieldCheck, Terminal, TerminalSquare } from 'lucide-react';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useAuthStore } from '@/stores/useAuthStore';
import { useRuntimeStore } from '@/stores/useRuntimeStore';
import { useWorkspaceStore, type MobileStudioTab } from '@/stores/useWorkspaceStore';
import { StudioToolbar } from './StudioToolbar';
import { ComponentLibraryPanel } from './ComponentLibraryPanel';
import { CircuitCanvasShell } from './CircuitCanvasShell';
import { CodeEditorPanel } from './CodeEditorPanel';
import { SimulationConsolePanel } from './SimulationConsolePanel';
import { SerialMonitorPanel } from './SerialMonitorPanel';
import { StudioBottomDock } from './StudioBottomDock';
import { EmptyState } from '@/components/ui/EmptyState';

export function StudioWorkspace({ projectId }: { projectId: string }) {
  const projects = useProjectsStore((state) => state.projects);
  const storageMode = useProjectsStore((state) => state.storageMode);
  const isHydrated = useProjectsStore((state) => state.isHydrated);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const enterDemoMode = useAuthStore((state) => state.enterDemoMode);

  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const leftSidebarWidth = useWorkspaceStore((state) => state.leftSidebarWidth);
  const rightEditorWidth = useWorkspaceStore((state) => state.rightEditorWidth);
  const consoleHeight = useWorkspaceStore((state) => state.consoleHeight);
  const mobileTab = useWorkspaceStore((state) => state.mobileTab);

  const loadProjectIntoWorkspace = useWorkspaceStore(
    (state) => state.loadProjectIntoWorkspace
  );
  const setLeftSidebarWidth = useWorkspaceStore((state) => state.setLeftSidebarWidth);
  const setRightEditorWidth = useWorkspaceStore((state) => state.setRightEditorWidth);
  const setConsoleHeight = useWorkspaceStore((state) => state.setConsoleHeight);
  const setMobileTab = useWorkspaceStore((state) => state.setMobileTab);

  const matchedProject = projects.find((p) => p.id === projectId);
  const loadedIdRef = useRef<string | null>(null);
  const [isDesktop, setIsDesktop] = useState(true);

  useEffect(() => {
    const mediaQuery = window.matchMedia('(min-width: 1024px)');
    const syncViewport = () => setIsDesktop(mediaQuery.matches);
    syncViewport();
    mediaQuery.addEventListener('change', syncViewport);
    return () => mediaQuery.removeEventListener('change', syncViewport);
  }, []);

  useEffect(() => {
    if (matchedProject && loadedIdRef.current !== matchedProject.id) {
      loadedIdRef.current = matchedProject.id;
      loadProjectIntoWorkspace(matchedProject, storageMode !== 'firebase');
    }
  }, [matchedProject, loadProjectIntoWorkspace, storageMode]);

  useEffect(() => {
    return () => {
      void useRuntimeStore.getState().disposeRuntime();
    };
  }, []);

  const startResize = (
    axis: 'left' | 'right' | 'console',
    startEvent: React.PointerEvent<HTMLDivElement>
  ) => {
    startEvent.preventDefault();
    const startX = startEvent.clientX;
    const startY = startEvent.clientY;
    const initialLeft = leftSidebarWidth;
    const initialRight = rightEditorWidth;
    const initialConsole = consoleHeight;

    const onMove = (moveEvent: PointerEvent) => {
      if (axis === 'left') {
        setLeftSidebarWidth(initialLeft + (moveEvent.clientX - startX));
      } else if (axis === 'right') {
        setRightEditorWidth(initialRight - (moveEvent.clientX - startX));
      } else {
        setConsoleHeight(initialConsole - (moveEvent.clientY - startY));
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  if (!isAuthenticated) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F8FAFC] p-6 dark:bg-[#080E1A]">
        <div className="max-w-md rounded-lg border border-slate-200 bg-white p-6 text-center dark:border-slate-800 dark:bg-[#0D1526]">
          <h2 className="font-display text-lg font-bold text-slate-950 dark:text-white">
            Sign in to access Studio Workspace
          </h2>
          <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
            This Studio route is protected. Sign in with Firebase Authentication to load your
            Firestore project, or continue in local Demo Mode.
          </p>
          <div className="mt-5 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
            <Link
              href="/auth/login"
              className="inline-flex h-10 items-center justify-center rounded-md bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-500"
            >
              Sign In with Firebase
            </Link>
            <button
              type="button"
              onClick={enterDemoMode}
              className="inline-flex h-10 items-center justify-center rounded-md border border-slate-300 px-4 text-sm font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer"
            >
              Continue in Demo Mode
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!matchedProject && !isHydrated) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#080E1A] text-sm text-slate-300">
        Loading workspace...
      </div>
    );
  }

  if (!matchedProject) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F8FAFC] p-6 dark:bg-[#080E1A]">
        <EmptyState
          icon={<FolderKanban className="h-5 w-5" />}
          title="Project workspace not found"
          description="This project ID does not exist in your active workspace session. Select an existing project or create a new one."
          action={
            <div className="flex items-center gap-3">
              <Link
                href="/projects"
                className="inline-flex h-10 items-center rounded-md bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-500"
              >
                My Projects
              </Link>
              <Link
                href="/projects/new"
                className="inline-flex h-10 items-center rounded-md border border-slate-300 px-4 text-sm font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                New Project
              </Link>
            </div>
          }
        />
      </div>
    );
  }

  if (!activeProject || activeProject.id !== matchedProject.id) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#080E1A] text-sm text-slate-300">
        Initializing Studio Workspace...
      </div>
    );
  }

  const MOBILE_TABS: {
    id: MobileStudioTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }[] = [
    { id: 'circuit', label: 'Circuit', icon: Layers },
    { id: 'code', label: 'Code', icon: Code2 },
    { id: 'components', label: 'Parts', icon: Cpu },
    { id: 'serial', label: 'Serial', icon: TerminalSquare },
    { id: 'inspect', label: 'Inspect', icon: ShieldCheck },
    { id: 'console', label: 'Console', icon: Terminal },
  ];

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#F8FAFC] text-slate-900 dark:bg-[#080E1A] dark:text-slate-100">
      <StudioToolbar />

      {isDesktop ? (
        /* Desktop Resizable Multi-Pane IDE Layout */
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1">
            {/* Left: Component Library */}
            <aside
              style={{ width: `${leftSidebarWidth}px` }}
              className="h-full shrink-0 border-r border-slate-200 dark:border-slate-800"
            >
              <ComponentLibraryPanel />
            </aside>

            {/* Resize Handle: Left */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize component library sidebar"
              tabIndex={0}
              onPointerDown={(e) => startResize('left', e)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft') setLeftSidebarWidth(leftSidebarWidth - 20);
                if (e.key === 'ArrowRight') setLeftSidebarWidth(leftSidebarWidth + 20);
              }}
              className="w-1.5 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-blue-500/40 dark:hover:bg-cyan-400/40"
            />

            {/* Center: Realistic Interactive Hardware Circuit Workspace */}
            <section className="min-w-0 flex-1">
              <CircuitCanvasShell />
            </section>

            {/* Resize Handle: Right */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize code editor panel"
              tabIndex={0}
              onPointerDown={(e) => startResize('right', e)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft') setRightEditorWidth(rightEditorWidth + 24);
                if (e.key === 'ArrowRight') setRightEditorWidth(rightEditorWidth - 24);
              }}
              className="w-1.5 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-blue-500/40 dark:hover:bg-cyan-400/40"
            />

            {/* Right: Code Editor */}
            <section
              style={{ width: `${rightEditorWidth}px` }}
              className="h-full shrink-0 border-l border-slate-200 dark:border-slate-800"
            >
              <CodeEditorPanel />
            </section>
          </div>

          {/* Resize Handle: Bottom Diagnostics Dock */}
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize bottom diagnostics panel"
            tabIndex={0}
            onPointerDown={(e) => startResize('console', e)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp') setConsoleHeight(consoleHeight + 20);
              if (e.key === 'ArrowDown') setConsoleHeight(consoleHeight - 20);
            }}
            className="h-1.5 shrink-0 cursor-row-resize border-t border-slate-200 bg-transparent transition-colors hover:bg-blue-500/40 dark:border-slate-800 dark:hover:bg-cyan-400/40"
          />

          {/* Bottom: Validation, Netlist & Console Dock */}
          <section style={{ height: `${consoleHeight}px` }} className="shrink-0">
            <StudioBottomDock />
          </section>
        </div>
      ) : (
        /* Mobile / Tablet Single-Pane Tabbed IDE Layout */
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 overflow-hidden">
            {mobileTab === 'circuit' && <CircuitCanvasShell />}
            {mobileTab === 'code' && <CodeEditorPanel />}
            {mobileTab === 'components' && <ComponentLibraryPanel />}
            {mobileTab === 'serial' && <SerialMonitorPanel />}
            {mobileTab === 'inspect' && <StudioBottomDock />}
            {mobileTab === 'console' && <SimulationConsolePanel />}
          </div>

          <nav
            aria-label="Mobile workspace panel switcher"
            className="grid h-14 shrink-0 grid-cols-6 border-t border-slate-200 bg-white dark:border-slate-800 dark:bg-[#0B1221]"
          >
            {MOBILE_TABS.map((tab) => {
              const Icon = tab.icon;
              const active = mobileTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    setMobileTab(tab.id);
                  }}
                  className={`flex flex-col items-center justify-center gap-1 text-[11px] font-medium cursor-pointer ${
                    active
                      ? 'text-blue-700 dark:text-cyan-400'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </nav>
        </div>
      )}
    </div>
  );
}
