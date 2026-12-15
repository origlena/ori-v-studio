'use client';

import { useMemo, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { HARDWARE_COMPONENT_CATALOG } from '@/config/templates';
import { filterHardwareComponents } from '@/lib/workspace-logic';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import type { HardwareCategory } from '@/types';

const SIDEBAR_CATEGORIES: (HardwareCategory | 'All')[] = [
  'All',
  'Microcontrollers',
  'Sensors',
  'Actuators',
  'Displays',
  'Power & Passives',
  'Communication',
];

export function ComponentLibraryPanel() {
  const addComponentToCanvas = useWorkspaceStore((state) => state.addComponentToCanvas);
  const setMobileTab = useWorkspaceStore((state) => state.setMobileTab);

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<HardwareCategory | 'All'>('All');

  const filtered = useMemo(
    () => filterHardwareComponents(HARDWARE_COMPONENT_CATALOG, query, category),
    [query, category]
  );

  return (
    <div className="flex h-full flex-col bg-white dark:bg-[#0B1221]">
      <div className="border-b border-slate-200 p-3 dark:border-slate-800">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-xs font-semibold text-slate-900 dark:text-slate-100">
            Component Library
          </h2>
          <span className="font-mono text-[11px] tabular-nums text-slate-500">
            {filtered.length}
          </span>
        </div>

        <div className="relative mt-2.5">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <label htmlFor="studio-component-search" className="sr-only">
            Filter studio components
          </label>
          <input
            id="studio-component-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search components..."
            className="h-8 w-full rounded-md border border-slate-300 bg-slate-50 pl-8 pr-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100"
          />
        </div>

        <div className="mt-2">
          <label htmlFor="studio-category-select" className="sr-only">
            Component category
          </label>
          <select
            id="studio-category-select"
            value={category}
            onChange={(e) => setCategory(e.target.value as HardwareCategory | 'All')}
            className="h-8 w-full rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-800 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-200"
          >
            {SIDEBAR_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
        {filtered.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-slate-500 dark:text-slate-400">
            No hardware modules match your query.
          </p>
        ) : (
          filtered.map((spec) => (
            <div
              key={spec.id}
              className="rounded-md border border-slate-200 bg-slate-50/70 p-2.5 transition-colors hover:border-blue-500/60 dark:border-slate-800 dark:bg-[#0F172A] dark:hover:border-cyan-500/50"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                    {spec.name}
                  </p>
                  <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                    {spec.voltage} · {spec.interfaceType}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label={`Add ${spec.name} to circuit canvas`}
                  onClick={() => {
                    addComponentToCanvas(spec);
                    setMobileTab('circuit');
                  }}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-slate-300 bg-white text-slate-700 hover:border-blue-600 hover:bg-blue-600 hover:text-white dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-200 dark:hover:border-cyan-400 dark:hover:bg-blue-600 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
