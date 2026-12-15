'use client';

import { useEffect } from 'react';
import { useThemeStore } from '@/stores/useThemeStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useAuthStore } from '@/stores/useAuthStore';
import { testFirestoreConnection } from '@/lib/firebase/client';

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const initializeTheme = useThemeStore((state) => state.initializeTheme);
  const initAuthListener = useAuthStore((state) => state.initAuthListener);
  const userId = useAuthStore((state) => state.user.id);
  const isDemoUser = useAuthStore((state) => state.user.isDemoUser);

  const loadProjects = useProjectsStore((state) => state.loadProjects);
  const loadedForOwnerId = useProjectsStore((state) => state.loadedForOwnerId);

  useEffect(() => {
    initializeTheme();
    void testFirestoreConnection();
    const unsubscribe = initAuthListener();
    return () => {
      unsubscribe();
    };
  }, [initializeTheme, initAuthListener]);

  useEffect(() => {
    if (loadedForOwnerId !== userId) {
      void loadProjects(userId, isDemoUser);
    }
  }, [loadedForOwnerId, loadProjects, userId, isDemoUser]);

  return <>{children}</>;
}
