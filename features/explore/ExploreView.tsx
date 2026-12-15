'use client';

import { useMemo, useState } from 'react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { Compass, Copy, Search } from 'lucide-react';
import { COMMUNITY_SHOWCASE_PROJECTS } from '@/config/templates';
import { BOARD_SHORT_LABELS } from '@/config/app';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useAuthStore } from '@/stores/useAuthStore';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';

const CATEGORIES = ['All', 'Robotics', 'IoT Telemetry', 'Embedded Systems', 'Sensors'] as const;

export function ExploreView() {
  const router = useRouter();
  const cloneCommunityProject = useProjectsStore((state) => state.cloneCommunityProject);
  const user = useAuthStore((state) => state.user);

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]>('All');
  const [cloningId, setCloningId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return COMMUNITY_SHOWCASE_PROJECTS.filter((item) => {
      if (category !== 'All' && item.category !== category) return false;
      if (!q) return true;
      return `${item.title} ${item.description} ${item.author} ${item.organization} ${item.board}`
        .toLowerCase()
        .includes(q);
    });
  }, [query, category]);

  const handleClone = async (projectId: string) => {
    const target = COMMUNITY_SHOWCASE_PROJECTS.find((p) => p.id === projectId);
    if (!target) return;
    setCloningId(projectId);
    const created = await cloneCommunityProject(target, user.id, user.name);
    router.push(`/studio/${created.id}`);
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white">
          Explore Community Blueprints
        </h2>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Inspect curated electronics, robotics, and IoT reference architectures and clone them into
          your workspace.
        </p>
      </div>

      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="relative w-full md:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <label htmlFor="explore-search" className="sr-only">
            Search community projects
          </label>
          <input
            id="explore-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search robotics, ESP32, BME280, author..."
            className="h-10 w-full rounded-md border border-slate-300 bg-white pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 dark:border-slate-700 dark:bg-[#0D1526] dark:text-slate-100"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1 rounded-md border border-slate-200 bg-slate-100 p-1 dark:border-slate-800 dark:bg-[#0D1526]">
          {CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCategory(cat)}
              className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                category === cat
                  ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-800 dark:text-white'
                  : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          icon={<Compass className="h-5 w-5" />}
          title="No blueprints match your filters"
          description="Try a broader hardware search term or view all community categories."
          action={
            <Button
              variant="outline"
              onClick={() => {
                setQuery('');
                setCategory('All');
              }}
            >
              Clear search
            </Button>
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          {filtered.map((item) => (
            <article
              key={item.id}
              className="flex flex-col justify-between overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#0D1526]"
            >
              <div>
                {item.image && (
                  <div className="relative aspect-[16/9] w-full bg-slate-900">
                    <Image
                      src={item.image}
                      alt={item.title}
                      fill
                      referrerPolicy="no-referrer"
                      className="object-cover"
                      sizes="(max-width: 768px) 100vw, 50vw"
                    />
                  </div>
                )}
                <div className="p-5">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span>{item.category}</span>
                    <span aria-hidden="true">·</span>
                    <span>{BOARD_SHORT_LABELS[item.board]}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {item.componentsCount} components
                    </span>
                  </div>
                  <h3 className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
                    {item.title}
                  </h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
                    {item.description}
                  </p>
                </div>
              </div>

              <div className="flex items-center justify-between gap-4 border-t border-slate-100 px-5 py-3.5 text-xs dark:border-slate-800">
                <div className="text-slate-600 dark:text-slate-400">
                  <span className="font-medium text-slate-900 dark:text-slate-200">
                    {item.author}
                  </span>{' '}
                  · {item.organization}
                </div>
                <Button
                  size="sm"
                  onClick={() => void handleClone(item.id)}
                  disabled={cloningId === item.id}
                >
                  <Copy className="h-3.5 w-3.5" />
                  <span>{cloningId === item.id ? 'Cloning...' : 'Clone to Studio'}</span>
                </Button>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
