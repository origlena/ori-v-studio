'use client';

import { useEffect } from 'react';
import { useAuthStore } from '@/stores/useAuthStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useCompilerStore } from '@/stores/useCompilerStore';

export function useBuildHistory() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const userId = useAuthStore((state) => state.user?.id ?? '');
  const storageMode = useProjectsStore((state) => state.storageMode);
  const buildHistory = useCompilerStore((state) => state.buildHistory);
  const historyLoading = useCompilerStore((state) => state.historyLoading);
  const loadHistory = useCompilerStore((state) => state.loadHistory);

  const projectId = activeProject?.id ?? '';
  const isDemoMode = storageMode !== 'firebase';

  useEffect(() => {
    if (!projectId) return;
    void loadHistory(userId, projectId, isDemoMode);
  }, [userId, projectId, isDemoMode, loadHistory]);

  return {
    buildHistory: buildHistory.filter((b) => !projectId || b.projectId === projectId),
    historyLoading,
    refreshHistory: () =>
      projectId ? loadHistory(userId, projectId, isDemoMode) : Promise.resolve(),
  };
}
