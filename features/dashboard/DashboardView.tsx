'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ArrowRight,
  BookOpen,
  Compass,
  FolderKanban,
  Plus,
  Wrench,
} from 'lucide-react';
import { useAuthStore } from '@/stores/useAuthStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { APP_CONFIG, BOARD_SHORT_LABELS } from '@/config/app';
import {
  COMMUNITY_SHOWCASE_PROJECTS,
  LEARNING_MODULES,
  PROJECT_TEMPLATES,
} from '@/config/templates';
import { formatRelativeDate } from '@/lib/workspace-logic';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';

export function DashboardView() {
  const router = useRouter();
  const user = useAuthStore((state) => state.user);
  const projects = useProjectsStore((state) => state.projects);
  const isLoading = useProjectsStore((state) => state.isLoading);
  const cloneCommunityProject = useProjectsStore((state) => state.cloneCommunityProject);

  const recentProjects = projects.slice(0, 4);
  const usagePercent = Math.min(
    100,
    Math.round((projects.length / APP_CONFIG.maxProjectsFreeTier) * 100)
  );

  const handleQuickClone = async (communityId: string) => {
    const match = COMMUNITY_SHOWCASE_PROJECTS.find((c) => c.id === communityId);
    if (!match) return;
    const created = await cloneCommunityProject(match, user.id, user.name);
    router.push(`/studio/${created.id}`);
  };

  return (
    <div className="space-y-10">
      {/* Welcome & Usage Row */}
      <section className="flex flex-col justify-between gap-6 border-b border-slate-200 pb-8 md:flex-row md:items-end dark:border-slate-800">
        <div>
          <p className="text-xs font-medium text-blue-700 dark:text-cyan-400">
            {APP_CONFIG.milestone}
          </p>
          <h2 className="mt-1.5 font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-3xl">
            Welcome back, {user.name.split(' ')[0]}
          </h2>
          <p className="mt-1.5 max-w-2xl text-sm text-slate-600 dark:text-slate-400">
            Resume an active circuit workspace, launch a microcontroller starter template, or
            explore community hardware blueprints.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <Link
            href="/projects/new"
            className="inline-flex h-10 items-center gap-2 rounded-md bg-blue-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-blue-500 whitespace-nowrap"
          >
            <Plus className="h-4 w-4" />
            <span>Create Project</span>
          </Link>
          <Link
            href="/projects"
            className="inline-flex h-10 items-center gap-2 rounded-md border border-slate-300 bg-white px-4 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-[#0F172A] dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <FolderKanban className="h-4 w-4" />
            <span>My Projects</span>
          </Link>
        </div>
      </section>

      {/* Usage & Workspace Summary Strip */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#0D1526]">
          <p className="text-xs text-slate-500 dark:text-slate-400">Active Projects</p>
          <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-950 dark:text-white">
            {projects.length}{' '}
            <span className="text-xs font-normal text-slate-500">
              / {APP_CONFIG.maxProjectsFreeTier}
            </span>
          </p>
          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
            <div
              className="h-full rounded-full bg-blue-600 dark:bg-cyan-400"
              style={{ width: `${usagePercent}%` }}
            />
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#0D1526]">
          <p className="text-xs text-slate-500 dark:text-slate-400">Placed Components</p>
          <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-950 dark:text-white">
            {projects.reduce((sum, p) => sum + p.circuitNodes.length, 0)}
          </p>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
            Across {projects.length} schematics
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#0D1526]">
          <p className="text-xs text-slate-500 dark:text-slate-400">Source Files</p>
          <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-950 dark:text-white">
            {projects.reduce((sum, p) => sum + p.files.length, 0)}
          </p>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
            C++, Arduino &amp; JSON manifests
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#0D1526]">
          <p className="text-xs text-slate-500 dark:text-slate-400">Plan &amp; Storage Mode</p>
          <p className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
            {user.plan}
          </p>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
            {user.isDemoUser ? 'Local browser demo cache' : 'Firebase Firestore connected'}
          </p>
        </div>
      </section>

      {/* Recent Projects */}
      <section>
        <div className="flex items-center justify-between gap-4">
          <div>
            <h3 className="font-display text-lg font-semibold text-slate-950 dark:text-white">
              Recent Projects
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Open any project card directly in the ORI V Studio IDE shell.
            </p>
          </div>
          <Link
            href="/projects"
            className="inline-flex items-center gap-1 text-xs font-semibold text-blue-700 hover:underline dark:text-cyan-400 whitespace-nowrap"
          >
            <span>View all ({projects.length})</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>

        {isLoading ? (
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            {[1, 2].map((n) => (
              <div
                key={n}
                className="h-36 animate-pulse rounded-lg border border-slate-200 bg-slate-100 dark:border-slate-800 dark:bg-slate-900"
              />
            ))}
          </div>
        ) : recentProjects.length === 0 ? (
          <div className="mt-4">
            <EmptyState
              icon={<FolderKanban className="h-5 w-5" />}
              title="No hardware projects yet"
              description="Start with a blank schematic or choose an Arduino, ESP32, Robotics, or Sensor starter template."
              action={
                <Link
                  href="/projects/new"
                  className="inline-flex h-10 items-center gap-2 rounded-md bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-500"
                >
                  <Plus className="h-4 w-4" />
                  <span>Create First Project</span>
                </Link>
              }
            />
          </div>
        ) : (
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            {recentProjects.map((project) => (
              <Link
                key={project.id}
                href={`/studio/${project.id}`}
                className="group flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-5 transition-colors hover:border-blue-500/70 dark:border-slate-800 dark:bg-[#0D1526] dark:hover:border-cyan-500/60"
              >
                <div>
                  <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span>{BOARD_SHORT_LABELS[project.board]}</span>
                    <span className="font-mono tabular-nums">
                      Updated {formatRelativeDate(project.updatedAt)}
                    </span>
                  </div>
                  <h4 className="mt-2 font-display text-base font-semibold text-slate-950 group-hover:text-blue-700 dark:text-white dark:group-hover:text-cyan-300">
                    {project.name}
                  </h4>
                  <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                    {project.description}
                  </p>
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-3 text-xs text-slate-500 dark:border-slate-800/80 dark:text-slate-400">
                  <span className="font-mono tabular-nums">
                    {project.circuitNodes.length} blocks · {project.files.length} files
                  </span>
                  <span className="font-semibold text-blue-700 dark:text-cyan-400">
                    Open Studio
                  </span>
                </div>
              </Link>
            ))}
          </div>
        )}
      </section>

      {/* Project Templates */}
      <section>
        <div className="flex items-center justify-between gap-4">
          <div>
            <h3 className="font-display text-lg font-semibold text-slate-950 dark:text-white">
              Starter Templates
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Pre-configured microcontroller layouts and starter C++ files.
            </p>
          </div>
          <Link
            href="/projects/new"
            className="inline-flex items-center gap-1 text-xs font-semibold text-blue-700 hover:underline dark:text-cyan-400 whitespace-nowrap"
          >
            <span>All 6 options &amp; Import</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
          {PROJECT_TEMPLATES.map((tpl) => (
            <Link
              key={tpl.id}
              href={`/projects/new?template=${tpl.id}`}
              className="flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-4 transition-colors hover:border-blue-500/70 dark:border-slate-800 dark:bg-[#0D1526] dark:hover:border-cyan-500/60"
            >
              <div>
                <p className="text-[11px] font-medium text-blue-700 dark:text-cyan-400">
                  {tpl.category}
                </p>
                <h4 className="mt-1 font-display text-sm font-semibold text-slate-950 dark:text-white">
                  {tpl.title}
                </h4>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                  {tpl.subtitle}
                </p>
              </div>
              <p className="mt-4 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                {BOARD_SHORT_LABELS[tpl.board]} · {tpl.defaultNodes.length} blocks
              </p>
            </Link>
          ))}
        </div>
      </section>

      {/* Community Discovery & Learning Hub Split */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <Compass className="h-4 w-4 text-blue-600 dark:text-cyan-400" />
              <h3 className="font-display text-base font-semibold text-slate-950 dark:text-white">
                Community Discovery
              </h3>
            </div>
            <Link
              href="/explore"
              className="text-xs font-semibold text-blue-700 hover:underline dark:text-cyan-400"
            >
              Explore all
            </Link>
          </div>
          <div className="mt-4 divide-y divide-slate-200 dark:divide-slate-800">
            {COMMUNITY_SHOWCASE_PROJECTS.slice(0, 3).map((item) => (
              <div
                key={item.id}
                className="flex flex-col justify-between gap-3 py-3.5 sm:flex-row sm:items-center"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-slate-950 dark:text-white">
                    {item.title}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {item.author} · {BOARD_SHORT_LABELS[item.board]} · {item.forks} clones
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void handleQuickClone(item.id)}
                >
                  Clone
                </Button>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <BookOpen className="h-4 w-4 text-blue-600 dark:text-cyan-400" />
              <h3 className="font-display text-base font-semibold text-slate-950 dark:text-white">
                Learning Hub
              </h3>
            </div>
            <Link
              href="/learn"
              className="text-xs font-semibold text-blue-700 hover:underline dark:text-cyan-400"
            >
              View curriculum
            </Link>
          </div>
          <div className="mt-4 divide-y divide-slate-200 dark:divide-slate-800">
            {LEARNING_MODULES.slice(0, 3).map((mod) => (
              <div
                key={mod.id}
                className="flex flex-col justify-between gap-3 py-3.5 sm:flex-row sm:items-center"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-slate-950 dark:text-white">
                    {mod.title}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {mod.track} · {mod.level} · {mod.durationMinutes} min
                  </p>
                </div>
                <Link
                  href={`/projects/new?template=${mod.recommendedTemplate}`}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-300 px-3 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  <Wrench className="h-3.5 w-3.5" />
                  <span>Practice</span>
                </Link>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
