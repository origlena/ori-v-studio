'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { FolderKanban, Plus, Search, Trash2, AlertCircle } from 'lucide-react';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useAuthStore } from '@/stores/useAuthStore';
import { BOARD_SHORT_LABELS } from '@/config/app';
import { filterProjects, formatRelativeDate } from '@/lib/workspace-logic';
import { TargetBoard } from '@/types';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';

const BOARD_FILTERS: { label: string; value: TargetBoard | 'all' }[] = [
  { label: 'All Boards', value: 'all' },
  { label: 'Arduino Uno', value: TargetBoard.ARDUINO_UNO },
  { label: 'ESP32', value: TargetBoard.ESP32_DEVKIT },
  { label: 'RP2040 Pico', value: TargetBoard.RASPBERRY_PI_PICO },
  { label: 'Generic', value: TargetBoard.CUSTOM_GENERIC },
];

export function ProjectsListView() {
  const projects = useProjectsStore((state) => state.projects);
  const isLoading = useProjectsStore((state) => state.isLoading);
  const error = useProjectsStore((state) => state.error);
  const loadProjects = useProjectsStore((state) => state.loadProjects);
  const deleteProject = useProjectsStore((state) => state.deleteProject);
  const userId = useAuthStore((state) => state.user.id);

  const [query, setQuery] = useState('');
  const [boardFilter, setBoardFilter] = useState<TargetBoard | 'all'>('all');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const filtered = useMemo(
    () => filterProjects(projects, query, boardFilter),
    [projects, query, boardFilter]
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white">
            My Projects
          </h2>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Search, filter, and open your hardware workspaces in ORI V STUDIO.
          </p>
        </div>
        <Link
          href="/projects/new"
          className="inline-flex h-10 items-center gap-2 rounded-md bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-500 whitespace-nowrap shrink-0"
        >
          <Plus className="h-4 w-4" />
          <span>New Project</span>
        </Link>
      </div>

      {/* Search & Board Filters */}
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="relative w-full md:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <label htmlFor="project-search" className="sr-only">
            Search projects
          </label>
          <input
            id="project-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by project name, board, or tag..."
            className="h-10 w-full rounded-md border border-slate-300 bg-white pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 dark:border-slate-700 dark:bg-[#0D1526] dark:text-slate-100"
          />
        </div>

        <div
          role="group"
          aria-label="Filter projects by hardware board"
          className="flex flex-wrap items-center gap-1 rounded-md border border-slate-200 bg-slate-100 p-1 dark:border-slate-800 dark:bg-[#0D1526]"
        >
          {BOARD_FILTERS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setBoardFilter(opt.value)}
              className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                boardFilter === opt.value
                  ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-800 dark:text-white'
                  : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
          <Button variant="outline" size="sm" onClick={() => void loadProjects(userId)}>
            Retry
          </Button>
        </div>
      )}

      {isLoading ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3].map((n) => (
            <div
              key={n}
              className="h-44 animate-pulse rounded-lg border border-slate-200 bg-slate-100 dark:border-slate-800 dark:bg-slate-900"
            />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<FolderKanban className="h-5 w-5" />}
          title={projects.length === 0 ? 'No projects created yet' : 'No matching projects found'}
          description={
            projects.length === 0
              ? 'Create your first hardware project using a starter template or import an existing JSON bundle.'
              : 'Try clearing your search query or switching the board filter back to All Boards.'
          }
          action={
            projects.length === 0 ? (
              <Link
                href="/projects/new"
                className="inline-flex h-10 items-center gap-2 rounded-md bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-500"
              >
                <Plus className="h-4 w-4" />
                <span>Create Project</span>
              </Link>
            ) : (
              <Button
                variant="outline"
                onClick={() => {
                  setQuery('');
                  setBoardFilter('all');
                }}
              >
                Reset filters
              </Button>
            )
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {filtered.map((project) => (
            <article
              key={project.id}
              className="flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#0D1526]"
            >
              <div>
                <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <span>{BOARD_SHORT_LABELS[project.board]}</span>
                  <span className="capitalize">{project.visibility}</span>
                </div>
                <Link href={`/studio/${project.id}`} className="mt-2 block group">
                  <h3 className="font-display text-base font-semibold text-slate-950 group-hover:text-blue-700 dark:text-white dark:group-hover:text-cyan-300">
                    {project.name}
                  </h3>
                </Link>
                <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                  {project.description}
                </p>
                <p className="mt-3 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                  {project.circuitNodes.length} components · {project.files.length} files ·{' '}
                  {formatRelativeDate(project.updatedAt)}
                </p>
              </div>

              <div className="mt-5 flex items-center justify-between gap-2 border-t border-slate-100 pt-3.5 dark:border-slate-800">
                <Link
                  href={`/studio/${project.id}`}
                  className="inline-flex h-9 items-center rounded-md bg-blue-600 px-3.5 text-xs font-semibold text-white hover:bg-blue-500"
                >
                  Open Workspace
                </Link>

                {confirmDeleteId === project.id ? (
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => {
                        void deleteProject(project.id);
                        setConfirmDeleteId(null);
                      }}
                    >
                      Confirm
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <button
                    type="button"
                    aria-label={`Delete project ${project.name}`}
                    onClick={() => setConfirmDeleteId(project.id)}
                    className="inline-flex h-9 w-9 items-center justify-center rounded-md text-slate-500 hover:bg-red-50 hover:text-red-600 dark:text-slate-400 dark:hover:bg-red-950/40 dark:hover:text-red-400 cursor-pointer"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
