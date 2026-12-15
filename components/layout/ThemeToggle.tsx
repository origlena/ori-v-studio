'use client';

import { Moon, Sun } from 'lucide-react';
import { useThemeStore } from '@/stores/useThemeStore';
import { Button } from '@/components/ui/Button';

export function ThemeToggle({ showLabel = false }: { showLabel?: boolean }) {
  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const toggleTheme = useThemeStore((state) => state.toggleTheme);

  const isDark = resolvedTheme === 'dark';

  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={toggleTheme}
      aria-label={isDark ? 'Switch to light theme' : 'Switch to dark navy theme'}
      title={isDark ? 'Switch to light theme' : 'Switch to dark navy theme'}
      className="gap-2"
    >
      {isDark ? <Sun className="h-4 w-4 text-cyan-400" /> : <Moon className="h-4 w-4 text-slate-700" />}
      {showLabel && <span>{isDark ? 'Light theme' : 'Dark navy'}</span>}
    </Button>
  );
}
