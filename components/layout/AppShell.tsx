'use client';

import { useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import Image from 'next/image';
import {
  BookOpen,
  Compass,
  Cpu,
  FolderKanban,
  GraduationCap,
  LayoutDashboard,
  LogOut,
  Menu,
  PackageCheck,
  Plus,
  Settings,
  X,
} from 'lucide-react';
import { APP_CONFIG, WORKSPACE_NAV_ITEMS, type NavItem } from '@/config/app';
import { useAuthStore } from '@/stores/useAuthStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { ThemeToggle } from './ThemeToggle';
import { PWAInstallButton } from './PWAInstallButton';
import { DemoModeBanner } from './DemoModeBanner';
import { cn } from '@/lib/utils';

const ICONS: Record<NavItem['iconName'], React.ComponentType<{ className?: string }>> = {
  LayoutDashboard,
  FolderKanban,
  Compass,
  Cpu,
  PackageCheck,
  BookOpen,
  GraduationCap,
  Settings,
};

function getPageTitle(pathname: string): string {
  if (pathname.startsWith('/dashboard/dependencies') || pathname.startsWith('/dependencies')) {
    return 'Dependency & Toolchain Center';
  }
  if (pathname.startsWith('/projects/new')) return 'New Project';
  if (pathname.startsWith('/projects')) return 'My Projects';
  if (pathname.startsWith('/explore')) return 'Explore Community';
  if (pathname.startsWith('/components')) return 'Hardware Components';
  if (pathname.startsWith('/learn')) return 'Learning Hub';
  if (pathname.startsWith('/classroom')) return 'Classroom Labs';
  if (pathname.startsWith('/settings')) return 'Profile & Settings';
  return 'Dashboard';
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const user = useAuthStore((state) => state.user);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const enterDemoMode = useAuthStore((state) => state.enterDemoMode);
  const logout = useAuthStore((state) => state.logout);
  const projectsCount = useProjectsStore((state) => state.projects.length);

  const pageTitle = getPageTitle(pathname);
  const usagePercent = Math.min(
    100,
    Math.round((projectsCount / APP_CONFIG.maxProjectsFreeTier) * 100)
  );

  const renderSidebarContent = (onNavigate?: () => void) => (
    <div className="flex h-full flex-col justify-between bg-white dark:bg-[#0B1221]">
      <div>
        <div className="flex h-16 items-center justify-between border-b border-slate-200 px-5 dark:border-slate-800">
          <Link
            href="/"
            onClick={onNavigate}
            className="flex items-center gap-2.5 font-display text-sm font-bold tracking-tight text-slate-950 dark:text-white whitespace-nowrap"
          >
            <Cpu className="h-4 w-4 text-blue-600 dark:text-cyan-400" />
            <span>{APP_CONFIG.name}</span>
          </Link>
          {onNavigate && (
            <button
              type="button"
              onClick={onNavigate}
              aria-label="Close sidebar navigation"
              className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white lg:hidden"
            >
              <X className="h-5 w-5" />
            </button>
          )}
        </div>

        <div className="p-4">
          <Link
            href="/projects/new"
            onClick={onNavigate}
            className="flex h-10 w-full items-center justify-center gap-2 rounded-md bg-blue-600 px-3 text-sm font-semibold text-white transition-colors hover:bg-blue-500 whitespace-nowrap"
          >
            <Plus className="h-4 w-4" />
            <span>New Project</span>
          </Link>
        </div>

        <nav aria-label="Workspace navigation" className="space-y-0.5 px-3">
          {WORKSPACE_NAV_ITEMS.map((item) => {
            const Icon = ICONS[item.iconName];
            const isActive =
              item.href === '/dashboard'
                ? pathname === '/dashboard'
                : pathname.startsWith(item.href);

            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={onNavigate}
                aria-current={isActive ? 'page' : undefined}
                className={cn(
                  'flex items-center gap-3 rounded-md px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap',
                  isActive
                    ? 'bg-blue-50 text-blue-700 dark:bg-blue-600/15 dark:text-cyan-300'
                    : 'text-slate-700 hover:bg-slate-100 hover:text-slate-950 dark:text-slate-300 dark:hover:bg-slate-800/70 dark:hover:text-white'
                )}
              >
                <Icon
                  className={cn(
                    'h-4 w-4 shrink-0',
                    isActive
                      ? 'text-blue-600 dark:text-cyan-400'
                      : 'text-slate-500 dark:text-slate-400'
                  )}
                />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>
      </div>

      {/* Bottom Usage Meter & User Footer */}
      <div className="space-y-4 border-t border-slate-200 p-4 dark:border-slate-800">
        <div>
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-700 dark:text-slate-300">Workspace quota</span>
            <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400">
              {projectsCount}/{APP_CONFIG.maxProjectsFreeTier} projects
            </span>
          </div>
          <div
            role="progressbar"
            aria-valuenow={projectsCount}
            aria-valuemin={0}
            aria-valuemax={APP_CONFIG.maxProjectsFreeTier}
            aria-label="Workspace project usage"
            className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800"
          >
            <div
              className="h-full rounded-full bg-blue-600 dark:bg-cyan-400 transition-all duration-300"
              style={{ width: `${usagePercent}%` }}
            />
          </div>
          <p className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400">
            {user.plan} · {user.isDemoUser ? 'Local Demo' : 'Firebase Cloud'}
          </p>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-slate-200 pt-3 dark:border-slate-800">
          <Link
            href="/settings"
            onClick={onNavigate}
            className="flex min-w-0 items-center gap-2.5 rounded-md p-1 hover:bg-slate-100 dark:hover:bg-slate-800/70"
          >
            <div className="relative h-8 w-8 shrink-0 overflow-hidden rounded-md border border-slate-200 dark:border-slate-700">
              <Image
                src={user.avatarUrl || '/images/avatar-engineer-lead.jpg'}
                alt={user.name}
                fill
                referrerPolicy="no-referrer"
                className="object-cover"
                sizes="32px"
              />
            </div>
            <div className="min-w-0">
              <p className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                {user.name}
              </p>
              <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                {user.email}
              </p>
            </div>
          </Link>
          <Link
            href="/auth/login"
            onClick={() => {
              void logout();
              onNavigate?.();
            }}
            aria-label="Sign out"
            title="Sign out"
            className="rounded-md p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <LogOut className="h-4 w-4" />
          </Link>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[#F8FAFC] text-slate-900 dark:bg-[#080E1A] dark:text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden w-64 shrink-0 border-r border-slate-200 lg:block dark:border-slate-800">
        <div className="sticky top-0 h-screen overflow-y-auto">{renderSidebarContent()}</div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden" role="dialog" aria-modal="true" aria-label="Navigation menu">
          <div
            className="fixed inset-0 bg-slate-950/70"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 w-72 max-w-[85vw] border-r border-slate-200 dark:border-slate-800">
            {renderSidebarContent(() => setMobileMenuOpen(false))}
          </aside>
        </div>
      )}

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-4 border-b border-slate-200 bg-white/95 px-4 backdrop-blur sm:px-6 dark:border-slate-800 dark:bg-[#0B1221]/95">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open workspace navigation"
              className="inline-flex h-10 w-10 items-center justify-center rounded-md border border-slate-200 text-slate-700 hover:bg-slate-100 lg:hidden dark:border-slate-800 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="hidden text-slate-400 sm:inline">Workspace</span>
              <span className="hidden text-slate-300 dark:text-slate-700 sm:inline">/</span>
              <h1 className="truncate font-display text-sm font-semibold text-slate-950 dark:text-white">
                {pageTitle}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <PWAInstallButton compact />
            <ThemeToggle />
            <Link
              href="/projects/new"
              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-blue-500 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Create Project</span>
              <span className="sm:hidden">New</span>
            </Link>
          </div>
        </header>

        <DemoModeBanner />

        <main className="mx-auto w-full max-w-[1200px] flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
          {!isAuthenticated ? (
            <div className="mx-auto mt-12 max-w-md rounded-lg border border-slate-200 bg-white p-6 text-center dark:border-slate-800 dark:bg-[#0D1526]">
              <h2 className="font-display text-lg font-bold text-slate-950 dark:text-white">
                Workspace Sign-In Required
              </h2>
              <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                You signed out of ORI V STUDIO. Authenticate with Firebase to access your cloud
                projects, or resume exploring in local Demo Mode.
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
          ) : (
            children
          )}
        </main>
      </div>
    </div>
  );
}
