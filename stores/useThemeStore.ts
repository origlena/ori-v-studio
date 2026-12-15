'use client';

import { create } from 'zustand';
import { ThemePreference } from '@/types';

const THEME_STORAGE_KEY = 'ori_v_studio_theme';

interface ThemeState {
  preference: ThemePreference;
  resolvedTheme: 'dark' | 'light';
  initialized: boolean;
  setTheme: (preference: ThemePreference) => void;
  toggleTheme: () => void;
  initializeTheme: () => void;
}

function resolveTheme(preference: ThemePreference): 'dark' | 'light' {
  if (preference === ThemePreference.LIGHT) return 'light';
  if (preference === ThemePreference.DARK) return 'dark';
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

function applyThemeClass(resolved: 'dark' | 'light') {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (resolved === 'dark') {
    root.classList.add('dark');
    root.style.colorScheme = 'dark';
  } else {
    root.classList.remove('dark');
    root.style.colorScheme = 'light';
  }
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  preference: ThemePreference.DARK,
  resolvedTheme: 'dark',
  initialized: false,

  initializeTheme: () => {
    if (get().initialized) return;
    let stored: ThemePreference = ThemePreference.DARK;
    if (typeof window !== 'undefined') {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (
        saved === ThemePreference.DARK ||
        saved === ThemePreference.LIGHT ||
        saved === ThemePreference.SYSTEM
      ) {
        stored = saved;
      }
    }
    const resolved = resolveTheme(stored);
    applyThemeClass(resolved);
    set({ preference: stored, resolvedTheme: resolved, initialized: true });
  },

  setTheme: (preference) => {
    const resolved = resolveTheme(preference);
    applyThemeClass(resolved);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(THEME_STORAGE_KEY, preference);
    }
    set({ preference, resolvedTheme: resolved });
  },

  toggleTheme: () => {
    const next =
      get().resolvedTheme === 'dark' ? ThemePreference.LIGHT : ThemePreference.DARK;
    get().setTheme(next);
  },
}));
