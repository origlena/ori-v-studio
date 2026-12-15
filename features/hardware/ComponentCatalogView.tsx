'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { Cpu, Search } from 'lucide-react';
import { HARDWARE_COMPONENT_CATALOG } from '@/config/templates';
import { filterHardwareComponents } from '@/lib/workspace-logic';
import type { HardwareCategory } from '@/types';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';

const CATEGORIES: (HardwareCategory | 'All')[] = [
  'All',
  'Microcontrollers',
  'Sensors',
  'Actuators',
  'Displays',
  'Power & Passives',
  'Communication',
];

export function ComponentCatalogView() {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<HardwareCategory | 'All'>('All');
  const [selectedId, setSelectedId] = useState<string>(HARDWARE_COMPONENT_CATALOG[0].id);

  const filtered = useMemo(
    () => filterHardwareComponents(HARDWARE_COMPONENT_CATALOG, query, category),
    [query, category]
  );

  const selected =
    filtered.find((c) => c.id === selectedId) ?? filtered[0] ?? null;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white">
          Hardware Component Library
        </h2>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Browse electrical characteristics, communication buses, and pinouts available inside the
          ORI V Studio sidebar.
        </p>
      </div>

      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="relative w-full lg:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <label htmlFor="component-catalog-search" className="sr-only">
            Search hardware components
          </label>
          <input
            id="component-catalog-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search MCU, I2C sensor, OLED, servo..."
            className="h-10 w-full rounded-md border border-slate-300 bg-white pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 dark:border-slate-700 dark:bg-[#0D1526] dark:text-slate-100"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1 rounded-md border border-slate-200 bg-slate-100 p-1 dark:border-slate-800 dark:bg-[#0D1526]">
          {CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCategory(cat)}
              className={`rounded px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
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
          icon={<Cpu className="h-5 w-5" />}
          title="No components found"
          description="No hardware modules matched your search query and category filter."
          action={
            <Button
              variant="outline"
              onClick={() => {
                setQuery('');
                setCategory('All');
              }}
            >
              Reset library filter
            </Button>
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:col-span-7">
            {filtered.map((item) => {
              const isSelected = selected?.id === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSelectedId(item.id)}
                  className={`flex flex-col items-start rounded-lg border p-4 text-left transition-colors cursor-pointer ${
                    isSelected
                      ? 'border-blue-600 bg-blue-50/60 dark:border-cyan-400 dark:bg-blue-600/10'
                      : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-[#0D1526] dark:hover:border-slate-700'
                  }`}
                >
                  <p className="text-[11px] font-medium text-blue-700 dark:text-cyan-400">
                    {item.category}
                  </p>
                  <h3 className="mt-1 font-display text-sm font-semibold text-slate-950 dark:text-white">
                    {item.name}
                  </h3>
                  <p className="mt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {item.voltage} · {item.interfaceType}
                  </p>
                </button>
              );
            })}
          </div>

          {selected && (
            <aside className="lg:col-span-5">
              <div className="sticky top-24 rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]">
                <p className="text-xs font-medium text-blue-700 dark:text-cyan-400">
                  {selected.category} · {selected.shortName}
                </p>
                <h3 className="mt-1.5 font-display text-xl font-bold text-slate-950 dark:text-white">
                  {selected.name}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  {selected.description}
                </p>

                <dl className="mt-5 space-y-3 border-t border-slate-200 pt-4 text-xs dark:border-slate-800">
                  <div className="flex justify-between gap-4">
                    <dt className="text-slate-500 dark:text-slate-400">Operating Voltage</dt>
                    <dd className="font-mono font-medium text-slate-900 dark:text-slate-100">
                      {selected.voltage}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-slate-500 dark:text-slate-400">Interface / Bus</dt>
                    <dd className="font-mono font-medium text-slate-900 dark:text-slate-100">
                      {selected.interfaceType}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Datasheet Summary</dt>
                    <dd className="mt-1 font-mono text-slate-800 dark:text-slate-200">
                      {selected.datasheetSummary}
                    </dd>
                  </div>
                </dl>

                <div className="mt-5 border-t border-slate-200 pt-4 dark:border-slate-800">
                  <p className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Exposed Pins ({selected.pins.length})
                  </p>
                  <p className="mt-1.5 font-mono text-xs leading-relaxed text-slate-600 dark:text-cyan-300">
                    {selected.pins.join(' · ')}
                  </p>
                </div>

                <div className="mt-6">
                  <Link
                    href="/projects/new"
                    className="inline-flex h-10 w-full items-center justify-center rounded-md bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-500"
                  >
                    Use in a New Project
                  </Link>
                </div>
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}
