'use client';

import {
  firestoreListProjectBuilds,
  firestoreSaveBuildRecord,
} from '@/lib/firebase/firestore';
import type { BuildJobRecord } from '../types/compiler.types';
import { fetchBuildHistoryFromApi } from './compiler-client';

const LOCAL_HISTORY_KEY = 'ori_v_demo_build_history_v1';

function readLocalDemoHistory(): BuildJobRecord[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(LOCAL_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as BuildJobRecord[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalDemoHistory(records: BuildJobRecord[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_HISTORY_KEY, JSON.stringify(records.slice(0, 40)));
  } catch {
    // Ignore storage quota errors in private mode
  }
}

export async function persistCompletedBuildHistory(
  build: BuildJobRecord,
  isDemoMode: boolean
): Promise<void> {
  if (isDemoMode) {
    const existing = readLocalDemoHistory().filter((b) => b.buildId !== build.buildId);
    writeLocalDemoHistory([build, ...existing]);
    return;
  }

  try {
    await firestoreSaveBuildRecord(build);
  } catch {
    // Server history cache still preserves the build even if Firestore write fails
  }
}

export async function loadMergedProjectBuildHistory(
  userId: string,
  projectId: string,
  isDemoMode: boolean
): Promise<BuildJobRecord[]> {
  const merged = new Map<string, BuildJobRecord>();

  const apiBuilds = await fetchBuildHistoryFromApi(projectId, isDemoMode).catch(() => []);
  for (const b of apiBuilds) {
    merged.set(b.buildId, b);
  }

  if (isDemoMode) {
    const localBuilds = readLocalDemoHistory().filter((b) => b.projectId === projectId);
    for (const b of localBuilds) {
      if (!merged.has(b.buildId)) {
        merged.set(b.buildId, b);
      }
    }
  } else if (userId) {
    const firestoreBuilds = await firestoreListProjectBuilds(userId, projectId).catch(() => []);
    for (const b of firestoreBuilds) {
      if (!merged.has(b.buildId)) {
        merged.set(b.buildId, b);
      }
    }
  }

  return Array.from(merged.values())
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 30);
}
