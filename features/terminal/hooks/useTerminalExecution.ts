'use client';

import { useCallback, useEffect, useRef } from 'react';
import { useAuthStore } from '@/stores/useAuthStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import {
  TERMINAL_FINAL_STATUSES,
  type TerminalCommandId,
} from '@/server/terminal/types';
import {
  cancelTerminalExecution,
  fetchTerminalHistory,
  getTerminalExecutionStatus,
  startTerminalExecution,
  streamTerminalExecution,
} from '../terminal-client';
import { useTerminalStore } from '../stores/useTerminalStore';

export function useTerminalExecution() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const storageMode = useProjectsStore((state) => state.storageMode);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const userId = useAuthStore((state) => state.user?.id ?? '');

  const projectId = activeProject?.id ?? '';
  const isFirebaseAuthenticated = isAuthenticated && storageMode === 'firebase' && Boolean(userId);

  const capabilities = useTerminalStore((s) => s.capabilities);
  const capabilitiesLoaded = useTerminalStore((s) => s.capabilitiesLoaded);
  const capabilitiesLoading = useTerminalStore((s) => s.capabilitiesLoading);
  const activeExecution = useTerminalStore((s) => s.activeExecution);
  const outputLines = useTerminalStore((s) => s.outputLines);
  const lastSeq = useTerminalStore((s) => s.lastSeq);
  const outputTruncated = useTerminalStore((s) => s.outputTruncated);
  const isStreaming = useTerminalStore((s) => s.isStreaming);
  const isSubmitting = useTerminalStore((s) => s.isSubmitting);
  const isCancelling = useTerminalStore((s) => s.isCancelling);
  const history = useTerminalStore((s) => s.history);
  const historyLoading = useTerminalStore((s) => s.historyLoading);
  const commandHistory = useTerminalStore((s) => s.commandHistory);
  const cwd = useTerminalStore((s) => s.cwd);
  const errorCode = useTerminalStore((s) => s.errorCode);
  const errorMessage = useTerminalStore((s) => s.errorMessage);

  const streamAbortRef = useRef<AbortController | null>(null);

  const stopLocalStream = useCallback(() => {
    if (streamAbortRef.current) {
      streamAbortRef.current.abort();
      streamAbortRef.current = null;
    }
    useTerminalStore.getState().setStreaming(false);
  }, []);

  const refreshHistory = useCallback(async () => {
    if (!projectId) return;
    if (!isFirebaseAuthenticated) {
      useTerminalStore.getState().setCapabilities({
        providerId: 'disabled-sandbox',
        isolationLevel: 'NONE_DISABLED',
        available: false,
        filesystemIsolation: false,
        networkIsolation: false,
        cpuLimitEnforced: false,
        memoryLimitEnforced: false,
        processCountLimitEnforced: false,
        reason:
          'Sign in with Firebase Authentication to verify server terminal isolation and run workspace commands.',
      });
      useTerminalStore.getState().setHistory([]);
      return;
    }

    const store = useTerminalStore.getState();
    store.setCapabilitiesLoading(true);
    store.setHistoryLoading(true);
    const res = await fetchTerminalHistory({ projectId, limit: 25 });
    if (res.ok) {
      store.setCapabilities(res.capabilities);
      store.setHistory(res.items);
    } else {
      store.setCapabilities({
        providerId: 'disabled-sandbox',
        isolationLevel: 'NONE_DISABLED',
        available: false,
        filesystemIsolation: false,
        networkIsolation: false,
        cpuLimitEnforced: false,
        memoryLimitEnforced: false,
        processCountLimitEnforced: false,
        reason: res.error,
      });
      store.setHistory([]);
      store.setError(res.code, res.error);
    }
  }, [projectId, isFirebaseAuthenticated]);

  useEffect(() => {
    stopLocalStream();
    useTerminalStore.getState().resetForProject(projectId || null);
    if (projectId) {
      void refreshHistory();
    }
    return () => {
      stopLocalStream();
    };
  }, [projectId, isFirebaseAuthenticated, refreshHistory, stopLocalStream]);

  const attachStream = useCallback(
    async (executionId: string, afterSeq = 0) => {
      stopLocalStream();
      const abort = new AbortController();
      streamAbortRef.current = abort;
      const store = useTerminalStore.getState();
      store.setStreaming(true);

      try {
        const res = await streamTerminalExecution({
          executionId,
          afterSeq,
          signal: abort.signal,
          onEvent: (evt) => {
            useTerminalStore.getState().appendStreamEvent(evt);
          },
        });

        if (!res.ok && !abort.signal.aborted) {
          useTerminalStore.getState().setError(res.code, res.error);
        }

        if (!abort.signal.aborted) {
          const latestStatus = await getTerminalExecutionStatus(executionId);
          if (latestStatus.ok) {
            useTerminalStore.getState().applyExecutionRecord(latestStatus.execution);
          }
          await refreshHistory();
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          useTerminalStore
            .getState()
            .setError(
              'TERMINAL_STREAM_DISCONNECTED',
              err instanceof Error ? err.message : 'Terminal stream disconnected.'
            );
        }
      } finally {
        if (streamAbortRef.current === abort) {
          streamAbortRef.current = null;
        }
        useTerminalStore.getState().setStreaming(false);
      }
    },
    [stopLocalStream, refreshHistory]
  );

  const executePayload = useCallback(
    async (
      payload:
        | { commandLine: string }
        | { commandId: TerminalCommandId; args?: string[] }
    ) => {
      if (!projectId) return null;
      const store = useTerminalStore.getState();
      store.setError(null, null);
      store.setSubmitting(true);

      try {
        const res = await startTerminalExecution({
          projectId,
          ...payload,
          cwd,
        });

        if (!res.ok) {
          if (res.capabilities) {
            store.setCapabilities(res.capabilities);
          }
          store.setError(res.code, res.error);
          return null;
        }

        store.clearOutput();
        store.applyExecutionRecord(res.execution);
        if ('commandLine' in payload) {
          store.pushCommandHistory(payload.commandLine);
        } else {
          store.pushCommandHistory(res.execution.command.displayCommand);
        }

        void attachStream(res.execution.executionId, 0);
        return res.execution;
      } finally {
        useTerminalStore.getState().setSubmitting(false);
      }
    },
    [projectId, cwd, attachStream]
  );

  const runCommandLine = useCallback(
    async (commandLine: string) => {
      const trimmed = commandLine.trim();
      if (!trimmed) return null;
      return executePayload({ commandLine: trimmed });
    },
    [executePayload]
  );

  const runCommandId = useCallback(
    async (commandId: TerminalCommandId, args?: string[]) => {
      return executePayload({ commandId, args });
    },
    [executePayload]
  );

  const cancelActive = useCallback(async () => {
    const exec = useTerminalStore.getState().activeExecution;
    if (!exec || TERMINAL_FINAL_STATUSES.has(exec.status)) return;
    const store = useTerminalStore.getState();
    store.setCancelling(true);
    const res = await cancelTerminalExecution(exec.executionId, {
      reason: 'Cancelled by user in Studio Terminal.',
    });
    if (res.ok) {
      store.applyExecutionRecord(res.execution);
      await refreshHistory();
    } else {
      store.setCancelling(false);
      store.setError(res.code, res.error);
    }
  }, [refreshHistory]);

  const reconnectStream = useCallback(async () => {
    const state = useTerminalStore.getState();
    if (!state.activeExecution) return;
    state.setError(null, null);
    await attachStream(state.activeExecution.executionId, state.lastSeq);
  }, [attachStream]);

  const isRunning =
    Boolean(activeExecution) &&
    !TERMINAL_FINAL_STATUSES.has(activeExecution!.status);

  return {
    projectId,
    isFirebaseAuthenticated,
    capabilities,
    capabilitiesLoaded,
    capabilitiesLoading,
    activeExecution,
    outputLines,
    lastSeq,
    outputTruncated,
    isStreaming,
    isSubmitting,
    isCancelling,
    isRunning,
    history,
    historyLoading,
    commandHistory,
    cwd,
    errorCode,
    errorMessage,
    runCommandLine,
    runCommandId,
    cancelActive,
    reconnectStream,
    refreshHistory,
    clearOutput: () => useTerminalStore.getState().clearOutput(),
    setCwd: (nextCwd: string) => useTerminalStore.getState().setCwd(nextCwd),
  };
}
