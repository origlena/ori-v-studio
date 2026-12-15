import { createHash } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { getFirebaseAdminDb } from '@/lib/firebase/admin';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import type { EditorSessionDataStore, EditorSessionDocument } from './types';

export function buildEditorSessionId(projectId: string, ownerUid: string): string {
  const hash = createHash('sha256')
    .update(`${projectId}::${ownerUid}`)
    .digest('hex')
    .slice(0, 24);
  return `esess_${hash}`;
}

export class FirestoreEditorSessionStore implements EditorSessionDataStore {
  constructor(private readonly db: Firestore) {}

  private col() {
    return this.db.collection(FIRESTORE_COLLECTIONS.EDITOR_SESSIONS);
  }

  async getSession(
    projectId: string,
    ownerUid: string
  ): Promise<EditorSessionDocument | null> {
    const docId = buildEditorSessionId(projectId, ownerUid);
    const snap = await this.col().doc(docId).get();
    if (!snap.exists) return null;
    return structuredClone(snap.data() as EditorSessionDocument);
  }

  async upsertSessionTransactional(input: {
    session: EditorSessionDocument;
    expectedVersion?: number;
  }): Promise<
    | { ok: true; session: EditorSessionDocument }
    | {
        ok: false;
        code: 'VERSION_CONFLICT';
        message: string;
        currentVersion: number;
      }
  > {
    const ref = this.col().doc(input.session.sessionId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists
        ? (snap.data() as EditorSessionDocument)
        : null;

      if (
        input.expectedVersion !== undefined &&
        existing &&
        existing.version !== input.expectedVersion
      ) {
        return {
          ok: false as const,
          code: 'VERSION_CONFLICT' as const,
          message: `Session version conflict: expected v${input.expectedVersion}, server is v${existing.version}.`,
          currentVersion: existing.version,
        };
      }

      if (
        input.expectedVersion !== undefined &&
        !existing &&
        input.expectedVersion > 0
      ) {
        return {
          ok: false as const,
          code: 'VERSION_CONFLICT' as const,
          message: `Session does not exist yet (expected v${input.expectedVersion}).`,
          currentVersion: 0,
        };
      }

      const nextVersion = existing ? existing.version + 1 : 1;
      const toSave: EditorSessionDocument = {
        ...structuredClone(input.session),
        version: nextVersion,
        createdAt: existing?.createdAt ?? input.session.createdAt,
      };

      tx.set(ref, toSave, { merge: false });
      return { ok: true as const, session: structuredClone(toSave) };
    });
  }

  async deleteSessionsByProject(projectId: string): Promise<number> {
    let deleted = 0;
    while (true) {
      const snap = await this.col()
        .where('projectId', '==', projectId)
        .limit(200)
        .get();
      if (snap.empty) break;
      const batch = this.db.batch();
      for (const docSnap of snap.docs) {
        batch.delete(docSnap.ref);
      }
      await batch.commit();
      deleted += snap.docs.length;
      if (snap.docs.length < 200) break;
    }
    return deleted;
  }

  async deleteSessionsByOwner(ownerUid: string): Promise<number> {
    let deleted = 0;
    while (true) {
      const snap = await this.col()
        .where('ownerUid', '==', ownerUid)
        .limit(200)
        .get();
      if (snap.empty) break;
      const batch = this.db.batch();
      for (const docSnap of snap.docs) {
        batch.delete(docSnap.ref);
      }
      await batch.commit();
      deleted += snap.docs.length;
      if (snap.docs.length < 200) break;
    }
    return deleted;
  }
}

export function createProductionEditorSessionStore(): EditorSessionDataStore | null {
  const db = getFirebaseAdminDb();
  return db ? new FirestoreEditorSessionStore(db) : null;
}
