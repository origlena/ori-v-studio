'use client';

import { useState } from 'react';
import Link from 'next/link';
import { BookOpen, CheckCircle2, Wrench } from 'lucide-react';
import { LEARNING_MODULES } from '@/config/templates';
import { Button } from '@/components/ui/Button';

const TRACKS = ['All', 'Electronics', 'Microcontrollers', 'Robotics', 'IoT'] as const;

export function LearningHubView() {
  const [track, setTrack] = useState<(typeof TRACKS)[number]>('All');
  const [completedIds, setCompletedIds] = useState<string[]>(['learn-gpio-basics']);

  const filtered = LEARNING_MODULES.filter(
    (m) => track === 'All' || m.track === track
  );

  const toggleCompleted = (id: string) => {
    setCompletedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white">
            Learning Hub
          </h2>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Guided electronics, firmware, and robotics tracks paired with starter studio templates.
          </p>
        </div>
        <p className="font-mono text-xs tabular-nums text-slate-600 dark:text-slate-400">
          {completedIds.length} of {LEARNING_MODULES.length} modules marked complete
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-1 rounded-md border border-slate-200 bg-slate-100 p-1 w-fit dark:border-slate-800 dark:bg-[#0D1526]">
        {TRACKS.map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTrack(t)}
            className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              track === t
                ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-800 dark:text-white'
                : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {filtered.map((mod) => {
          const done = completedIds.includes(mod.id);
          return (
            <article
              key={mod.id}
              className="flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]"
            >
              <div>
                <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <span>
                    {mod.track} · {mod.level}
                  </span>
                  <span className="font-mono tabular-nums">
                    {mod.lessonsCount} lessons · {mod.durationMinutes} min
                  </span>
                </div>
                <h3 className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
                  {mod.title}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
                  {mod.summary}
                </p>
              </div>

              <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4 dark:border-slate-800">
                <Button
                  variant={done ? 'outline' : 'ghost'}
                  size="sm"
                  onClick={() => toggleCompleted(mod.id)}
                >
                  <CheckCircle2
                    className={`h-4 w-4 ${
                      done ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'
                    }`}
                  />
                  <span>{done ? 'Completed' : 'Mark complete'}</span>
                </Button>

                <Link
                  href={`/projects/new?template=${mod.recommendedTemplate}`}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-semibold text-white hover:bg-blue-500 whitespace-nowrap"
                >
                  <Wrench className="h-3.5 w-3.5" />
                  <span>Open Lab Template</span>
                </Link>
              </div>
            </article>
          );
        })}
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-5 text-xs text-slate-600 dark:border-slate-800 dark:bg-[#0D1526] dark:text-slate-400 flex items-center gap-3">
        <BookOpen className="h-4 w-4 shrink-0 text-blue-600 dark:text-cyan-400" />
        <span>
          Every lab template connects directly to ORI V STUDIO&apos;s deterministic electrical DRC validator and instruction-level AVR simulator.
        </span>
      </div>
    </div>
  );
}
