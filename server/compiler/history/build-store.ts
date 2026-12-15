import fs from 'node:fs/promises';
import path from 'node:path';
import { FieldValue } from 'firebase-admin/firestore';
import { getFirebaseAdminDb } from '@/lib/firebase/admin';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import type { BuildJobRecord } from '@/features/compiler/types/compiler.types';
import { ARTIFACT_ROOT_DIR } from '@/server/compiler/artifacts/artifact-manager';
import {
  buildFirestoreCompatiblePayload,
  legacyStatusToLifecycleState,
  restoreBoardFromFirestoreRecord,
} from '@/server/compiler/core/lifecycle';

const HISTORY_CACHE_FILE = path.join(ARTIFACT_ROOT_DIR, 'build-history.json');
const MAX_CACHED_JOBS = 120;

export function normalizeLoadedBuildJob(raw: Partial<BuildJobRecord>): BuildJobRecord | null {
  if (!raw || typeof raw.buildId !== 'string' || typeof raw.projectId !== 'string') {
    return null;
  }
  const status = raw.status ?? 'failed';
  const lifecycleState =
    raw.lifecycleState ?? legacyStatusToLifecycleState(status, raw.failureCode);

  return {
    buildId: raw.buildId,
    projectId: raw.projectId,
    userId: String(raw.userId ?? ''),
    board: restoreBoardFromFirestoreRecord(
      String(raw.board ?? ''),
      raw.fqbn,
      raw.processorId
    ),
    fqbn: String(raw.fqbn ?? ''),
    processorId: String(raw.processorId ?? ''),
    mcu: raw.mcu,
    clockFrequency: raw.clockFrequency,
    flashSize: raw.flashSize,
    flashMode: raw.flashMode,
    architecture: raw.architecture ?? 'avr',
    toolchainVersion: String(raw.toolchainVersion ?? ''),
    status,
    lifecycleState,
    durationMs: Number(raw.durationMs ?? 0),
    errorCount: Number(raw.errorCount ?? 0),
    warningCount: Number(raw.warningCount ?? 0),
    diagnostics: Array.isArray(raw.diagnostics) ? raw.diagnostics : [],
    artifacts: Array.isArray(raw.artifacts) ? raw.artifacts : [],
    memoryUsage: raw.memoryUsage,
    libraries: Array.isArray(raw.libraries) ? raw.libraries : [],
    resolvedLibraries: Array.isArray(raw.resolvedLibraries) ? raw.resolvedLibraries : undefined,
    logs: Array.isArray(raw.logs) ? raw.logs : [],
    failureReason: raw.failureReason,
    failureCode: raw.failureCode,
    idempotencyKey: raw.idempotencyKey,
    isolationProvider: raw.isolationProvider,
    reportAvailable: raw.reportAvailable,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    startedAt: raw.startedAt,
    completedAt: raw.completedAt,
  };
}

export async function loadHistoryCacheFromDisk(): Promise<BuildJobRecord[]> {
  try {
    const raw = await fs.readFile(HISTORY_CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<BuildJobRecord>[];
    if (!Array.isArray(parsed)) return [];
    const results: BuildJobRecord[] = [];
    for (const item of parsed) {
      const normalized = normalizeLoadedBuildJob(item);
      if (normalized) results.push(normalized);
    }
    return results;
  } catch {
    return [];
  }
}

export async function saveHistoryCacheToDisk(jobs: BuildJobRecord[]): Promise<void> {
  try {
    await fs.mkdir(ARTIFACT_ROOT_DIR, { recursive: true, mode: 0o700 });
    const sorted = [...jobs]
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, MAX_CACHED_JOBS);
    await fs.writeFile(HISTORY_CACHE_FILE, JSON.stringify(sorted), {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    // Non-fatal in ephemeral containers
  }
}

/**
 * Persists completed build records to the existing `/builds/{buildId}` Firestore collection
 * using the strict deployed schema allowlist (preserving 31 collections / 35 indexes).
 */
export async function persistBuildJobToFirestore(job: BuildJobRecord): Promise<void> {
  if (job.userId === 'demo-user') return;
  const db = getFirebaseAdminDb();
  if (!db) return;

  try {
    const payload = buildFirestoreCompatiblePayload(job);
    await db
      .collection(FIRESTORE_COLLECTIONS.BUILDS)
      .doc(job.buildId)
      .set(
        {
          ...payload,
          createdAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
  } catch {
    // Best-effort Firestore write; full-fidelity local cache still preserves the record
  }
}

export async function readFirestoreBuildHistory(
  userId: string,
  projectId: string | undefined,
  limit: number
): Promise<BuildJobRecord[]> {
  if (userId === 'demo-user') return [];
  const db = getFirebaseAdminDb();
  if (!db) return [];

  try {
    const snap = await db
      .collection(FIRESTORE_COLLECTIONS.BUILDS)
      .where('userId', '==', userId)
      .limit(limit * 2)
      .get();

    const records: BuildJobRecord[] = [];
    for (const doc of snap.docs) {
      const data = doc.data() as Record<string, unknown>;
      if (projectId && data.projectId !== projectId) continue;

      const createdTs = data.createdAt as { toDate?: () => Date } | undefined;
      const fqbn = typeof data.fqbn === 'string' ? data.fqbn : '';
      const processorId = typeof data.processorId === 'string' ? data.processorId : '';
      const status = (data.status as BuildJobRecord['status']) ?? 'failed';

      records.push({
        buildId: doc.id,
        projectId: String(data.projectId ?? ''),
        userId: String(data.userId ?? userId),
        board: restoreBoardFromFirestoreRecord(String(data.boardId ?? ''), fqbn, processorId),
        fqbn,
        processorId,
        architecture: (data.architecture as BuildJobRecord['architecture']) ?? 'avr',
        toolchainVersion: String(data.toolchainVersion ?? ''),
        status,
        lifecycleState: legacyStatusToLifecycleState(status),
        durationMs: Number(data.duration ?? 0),
        errorCount: Number(data.errorCount ?? 0),
        warningCount: Number(data.warningCount ?? 0),
        diagnostics: Array.isArray(data.diagnostics)
          ? (data.diagnostics as BuildJobRecord['diagnostics'])
          : [],
        artifacts: Array.isArray(data.artifacts)
          ? (data.artifacts as BuildJobRecord['artifacts'])
          : [],
        memoryUsage: data.memoryUsage as BuildJobRecord['memoryUsage'],
        libraries: Array.isArray(data.libraries)
          ? (data.libraries as BuildJobRecord['libraries'])
          : [],
        logs: [],
        failureReason: typeof data.failureReason === 'string' ? data.failureReason : undefined,
        createdAt: createdTs?.toDate ? createdTs.toDate().toISOString() : new Date().toISOString(),
      });
    }
    return records;
  } catch {
    return [];
  }
}
