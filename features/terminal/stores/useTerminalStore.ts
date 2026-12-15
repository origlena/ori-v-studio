'use client';

import { create } from 'zustand';
import {
  TERMINAL_FINAL_STATUSES,
  type TerminalExecutionHistoryEntry,
  type TerminalExecutionRecord,
  type TerminalIsolationCapabilities,
  type TerminalOutputStreamKind,
} from '@/server/terminal/types';
import type { TerminalClientStreamEvent } from '../terminal-client';

export interface TerminalOutputLine {
  id: string;
  seq: number;
  stream: TerminalOutputStreamKind;
  text: string;
  timestamp: string;
}

const MAX_CLIENT_OUTPUT_LINES = 1500;
const MAX_COMMAND_HISTORY = 50;

export const DEFAULT_UNAVAILABLE_CAPABILITIES: TerminalIsolationCapabilities = {
  providerId: 'disabled-sandbox',
  isolationLevel: 'NONE_DISABLED',
  available: false,
  filesystemIsolation: false,
  networkIsolation: false,
  cpuLimitEnforced: false,
  memoryLimitEnforced: false,
  processCountLimitEnforced: false,
  reason: 'Verifying server terminal isolation capabilities...',
};

interface TerminalStoreState {
  projectId: string | null;
  capabilities: TerminalIsolationCapabilities;
  capabilitiesLoaded: boolean;
  capabilitiesLoading: boolean;
  activeExecution: TerminalExecutionRecord | null;
  outputLines: TerminalOutputLine[];
  lastSeq: number;
  outputTruncated: boolean;
  isStreaming: boolean;
  isSubmitting: boolean;
  isCancelling: boolean;
  history: TerminalExecutionHistoryEntry[];
  historyLoading: boolean;
  commandHistory: string[];
  cwd: string;
  errorCode: string | null;
  errorMessage: string | null;

  resetForProject: (projectId: string | null) => void;
  setCapabilitiesLoading: (loading: boolean) => void;
  setCapabilities: (capabilities: TerminalIsolationCapabilities) => void;
  setSubmitting: (submitting: boolean) => void;
  setCancelling: (cancelling: boolean) => void;
  setStreaming: (streaming: boolean) => void;
  setHistoryLoading: (loading: boolean) => void;
  setHistory: (items: TerminalExecutionHistoryEntry[]) => void;
  setCwd: (cwd: string) => void;
  setError: (code: string | null, message: string | null) => void;
  applyExecutionRecord: (execution: TerminalExecutionRecord) => void;
  appendStreamEvent: (event: TerminalClientStreamEvent) => void;
  clearOutput: () => void;
  pushCommandHistory: (commandLine: string) => void;
}

export const useTerminalStore = create<TerminalStoreState>((set) => ({
  projectId: null,
  capabilities: DEFAULT_UNAVAILABLE_CAPABILITIES,
  capabilitiesLoaded: false,
  capabilitiesLoading: false,
  activeExecution: null,
  outputLines: [],
  lastSeq: 0,
  outputTruncated: false,
  isStreaming: false,
  isSubmitting: false,
  isCancelling: false,
  history: [],
  historyLoading: false,
  commandHistory: [],
  cwd: '.',
  errorCode: null,
  errorMessage: null,

  resetForProject: (projectId) =>
    set({
      projectId,
      activeExecution: null,
      outputLines: [],
      lastSeq: 0,
      outputTruncated: false,
      isStreaming: false,
      isSubmitting: false,
      isCancelling: false,
      history: [],
      cwd: '.',
      errorCode: null,
      errorMessage: null,
    }),

  setCapabilitiesLoading: (capabilitiesLoading) => set({ capabilitiesLoading }),

  setCapabilities: (capabilities) =>
    set({
      capabilities,
      capabilitiesLoaded: true,
      capabilitiesLoading: false,
    }),

  setSubmitting: (isSubmitting) => set({ isSubmitting }),
  setCancelling: (isCancelling) => set({ isCancelling }),
  setStreaming: (isStreaming) => set({ isStreaming }),
  setHistoryLoading: (historyLoading) => set({ historyLoading }),
  setHistory: (history) => set({ history, historyLoading: false }),
  setCwd: (cwd) => set({ cwd: cwd || '.' }),
  setError: (errorCode, errorMessage) => set({ errorCode, errorMessage }),

  applyExecutionRecord: (execution) =>
    set((state) => ({
      activeExecution: execution,
      outputTruncated: state.outputTruncated || execution.outputTruncated,
      isCancelling: TERMINAL_FINAL_STATUSES.has(execution.status) ? false : state.isCancelling,
      isStreaming: TERMINAL_FINAL_STATUSES.has(execution.status) ? false : state.isStreaming,
    })),

  appendStreamEvent: (event) =>
    set((state) => {
      if (event.event === 'execution.heartbeat') return state;
      if (typeof event.seq === 'number' && event.seq <= state.lastSeq) {
        return state;
      }

      const nextSeq = typeof event.seq === 'number' ? Math.max(state.lastSeq, event.seq) : state.lastSeq;
      let nextLines = state.outputLines;

      if (event.chunk && event.chunk.data) {
        const line: TerminalOutputLine = {
          id: `${event.executionId}:${event.seq}:${event.chunk.stream}`,
          seq: event.seq,
          stream: event.chunk.stream,
          text: event.chunk.data,
          timestamp: event.chunk.timestamp,
        };
        nextLines = [...state.outputLines, line];
        if (nextLines.length > MAX_CLIENT_OUTPUT_LINES) {
          nextLines = nextLines.slice(nextLines.length - MAX_CLIENT_OUTPUT_LINES);
        }
      }

      const isFinal =
        event.event === 'execution.completed' ||
        event.event === 'execution.failed' ||
        event.event === 'execution.cancelled' ||
        event.event === 'execution.timed_out' ||
        event.event === 'execution.resource_limit_exceeded' ||
        TERMINAL_FINAL_STATUSES.has(event.status);

      const nextActive: TerminalExecutionRecord | null = state.activeExecution
        ? {
            ...state.activeExecution,
            status: event.status,
            exitCode:
              event.exitCode !== undefined ? event.exitCode : state.activeExecution.exitCode,
            failureCode:
              event.failureCode !== undefined
                ? event.failureCode
                : state.activeExecution.failureCode,
            failureReason:
              event.failureReason !== undefined
                ? event.failureReason
                : state.activeExecution.failureReason,
            outputTruncated:
              Boolean(event.outputTruncated) || state.activeExecution.outputTruncated,
            completedAt: isFinal ? event.timestamp : state.activeExecution.completedAt,
          }
        : null;

      return {
        lastSeq: nextSeq,
        outputLines: nextLines,
        outputTruncated: state.outputTruncated || Boolean(event.outputTruncated),
        activeExecution: nextActive,
        isStreaming: isFinal ? false : state.isStreaming,
        isCancelling: isFinal ? false : state.isCancelling,
      };
    }),

  clearOutput: () =>
    set({
      outputLines: [],
      outputTruncated: false,
      errorCode: null,
      errorMessage: null,
    }),

  pushCommandHistory: (commandLine) =>
    set((state) => {
      const trimmed = commandLine.trim();
      if (!trimmed) return state;
      const deduped = state.commandHistory.filter((item) => item !== trimmed);
      return {
        commandHistory: [trimmed, ...deduped].slice(0, MAX_COMMAND_HISTORY),
      };
    }),
}));
