'use client';

import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  OperationType,
  getFirebaseClientServices,
  handleFirestoreError,
} from './client';
import { FIRESTORE_COLLECTIONS } from './collections';
import { TargetBoard, type ClassroomCohort, type ProjectRecord, type UserProfile } from '@/types';
import type { BuildJobRecord } from '@/features/compiler/types/compiler.types';

function toIsoString(val: unknown): string {
  if (val instanceof Timestamp) {
    return val.toDate().toISOString();
  }
  if (typeof val === 'string') return val;
  if (
    val &&
    typeof val === 'object' &&
    'toDate' in val &&
    typeof (val as { toDate: () => Date }).toDate === 'function'
  ) {
    return (val as { toDate: () => Date }).toDate().toISOString();
  }
  return new Date().toISOString();
}

function mapDocToProject(id: string, data: Record<string, unknown>): ProjectRecord {
  return {
    id,
    projectId: String(data.projectId ?? id),
    name: String(data.name ?? 'Untitled Project'),
    description: String(data.description ?? ''),
    board: data.board as ProjectRecord['board'],
    templateId: data.templateId as ProjectRecord['templateId'],
    visibility: data.visibility as ProjectRecord['visibility'],
    ownerId: String(data.ownerId ?? ''),
    ownerName: String(data.ownerName ?? 'ORI V User'),
    createdAt: toIsoString(data.createdAt),
    updatedAt: toIsoString(data.updatedAt),
    files: Array.isArray(data.files) ? (data.files as ProjectRecord['files']) : [],
    ...(Array.isArray(data.libraries)
      ? { libraries: data.libraries as ProjectRecord['libraries'] }
      : {}),
    ...(typeof data.mainFile === 'string' ? { mainFile: data.mainFile } : {}),
    circuitNodes: Array.isArray(data.circuitNodes)
      ? (data.circuitNodes as ProjectRecord['circuitNodes'])
      : [],
    wires: Array.isArray(data.wires) ? (data.wires as ProjectRecord['wires']) : [],
    tags: Array.isArray(data.tags) ? (data.tags as string[]) : [],
    isDemoData: false,
  };
}

export async function firestoreUpsertUserProfile(profile: UserProfile): Promise<void> {
  const services = getFirebaseClientServices();
  if (!services || !services.auth.currentUser) return;

  const uid = services.auth.currentUser.uid;
  const userRef = doc(services.db, FIRESTORE_COLLECTIONS.USERS, uid);
  const path = `${FIRESTORE_COLLECTIONS.USERS}/${uid}`;

  try {
    const snap = await getDoc(userRef);
    if (!snap.exists()) {
      await setDoc(userRef, {
        uid,
        name: profile.name.slice(0, 80),
        email: profile.email.slice(0, 254),
        role: profile.role.slice(0, 80),
        accountRole: 'student',
        organization: profile.organization.slice(0, 100),
        bio: profile.bio.slice(0, 240),
        ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl.slice(0, 512) } : {}),
        plan: 'Student Free',
        emailVerified: profile.emailVerified,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(userRef, {
        name: profile.name.slice(0, 80),
        role: profile.role.slice(0, 80),
        organization: profile.organization.slice(0, 100),
        bio: profile.bio.slice(0, 240),
        ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl.slice(0, 512) } : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function firestoreGetUserProfile(uid: string): Promise<Partial<UserProfile> | null> {
  const services = getFirebaseClientServices();
  if (!services) return null;

  const path = `${FIRESTORE_COLLECTIONS.USERS}/${uid}`;
  try {
    const snap = await getDoc(doc(services.db, FIRESTORE_COLLECTIONS.USERS, uid));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      name: String(data.name ?? ''),
      role: String(data.role ?? 'Embedded Systems Engineer'),
      accountRole: (data.accountRole as UserProfile['accountRole']) ?? 'student',
      organization: String(data.organization ?? ''),
      bio: String(data.bio ?? ''),
      avatarUrl: typeof data.avatarUrl === 'string' ? data.avatarUrl : undefined,
      plan: (data.plan as UserProfile['plan']) ?? 'Student Free',
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function firestoreListUserProjects(ownerId: string): Promise<ProjectRecord[]> {
  const services = getFirebaseClientServices();
  if (!services) return [];

  const path = FIRESTORE_COLLECTIONS.PROJECTS;
  try {
    const q = query(
      collection(services.db, path),
      where('ownerId', '==', ownerId),
      limit(50)
    );
    const snapshot = await getDocs(q);
    return snapshot.docs
      .map((docSnap) =>
        mapDocToProject(docSnap.id, docSnap.data() as Record<string, unknown>)
      )
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function firestoreCreateProject(project: ProjectRecord): Promise<ProjectRecord> {
  const services = getFirebaseClientServices();
  if (!services) {
    throw new Error('Firebase Firestore is not configured.');
  }

  const projectId = project.id;
  const path = `${FIRESTORE_COLLECTIONS.PROJECTS}/${projectId}`;

  try {
    const cleanNodes = JSON.parse(JSON.stringify(project.circuitNodes.slice(0, 100)));
    const cleanWires = JSON.parse(JSON.stringify(project.wires.slice(0, 250)));

    await setDoc(doc(services.db, FIRESTORE_COLLECTIONS.PROJECTS, projectId), {
      projectId,
      name: project.name.slice(0, 80),
      description: project.description.slice(0, 300),
      ownerId: project.ownerId,
      ownerName: project.ownerName.slice(0, 80),
      board: project.board,
      templateId: project.templateId,
      visibility: project.visibility,
      files: project.files.slice(0, 25),
      circuitNodes: cleanNodes,
      wires: cleanWires,
      tags: project.tags.slice(0, 10),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    return {
      ...project,
      projectId,
      isDemoData: false,
      updatedAt: new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function firestoreUpdateProject(project: ProjectRecord): Promise<ProjectRecord> {
  const services = getFirebaseClientServices();
  if (!services) {
    throw new Error('Firebase Firestore is not configured.');
  }

  const path = `${FIRESTORE_COLLECTIONS.PROJECTS}/${project.id}`;
  try {
    const cleanNodes = JSON.parse(JSON.stringify(project.circuitNodes.slice(0, 100)));
    const cleanWires = JSON.parse(JSON.stringify(project.wires.slice(0, 250)));

    await updateDoc(doc(services.db, FIRESTORE_COLLECTIONS.PROJECTS, project.id), {
      name: project.name.slice(0, 80),
      description: project.description.slice(0, 300),
      board: project.board,
      visibility: project.visibility,
      files: project.files.slice(0, 25),
      ...(project.libraries ? { libraries: project.libraries.slice(0, 20) } : {}),
      ...(project.mainFile ? { mainFile: project.mainFile.slice(0, 96) } : {}),
      circuitNodes: cleanNodes,
      wires: cleanWires,
      tags: project.tags.slice(0, 10),
      updatedAt: serverTimestamp(),
    });

    return {
      ...project,
      isDemoData: false,
      updatedAt: new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function firestoreDeleteProject(projectId: string): Promise<void> {
  const services = getFirebaseClientServices();
  if (!services) {
    throw new Error('Firebase Firestore is not configured.');
  }

  const path = `${FIRESTORE_COLLECTIONS.PROJECTS}/${projectId}`;
  try {
    await deleteDoc(doc(services.db, FIRESTORE_COLLECTIONS.PROJECTS, projectId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function firestoreListUserClassrooms(userId: string): Promise<ClassroomCohort[]> {
  const services = getFirebaseClientServices();
  if (!services) return [];

  const membershipsPath = FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS;
  try {
    const memberQ = query(
      collection(services.db, membershipsPath),
      where('userId', '==', userId),
      limit(25)
    );
    const memberSnap = await getDocs(memberQ);

    const cohorts: ClassroomCohort[] = [];
    for (const mDoc of memberSnap.docs) {
      const classroomId = String(mDoc.data().classroomId ?? '');
      if (!classroomId) continue;
      const cSnap = await getDoc(doc(services.db, FIRESTORE_COLLECTIONS.CLASSROOMS, classroomId));
      if (!cSnap.exists()) continue;
      const data = cSnap.data();
      cohorts.push({
        id: cSnap.id,
        name: String(data.name ?? 'Hardware Lab'),
        courseCode: String(data.courseCode ?? 'LAB-101'),
        instructor: String(data.instructorName ?? 'Instructor'),
        term: String(data.term ?? 'Current Term'),
        studentCount: Number(data.studentCount ?? 1),
        activeLab: String(data.activeLab ?? 'Starter Lab'),
        nextDeadline: String(data.nextDeadline ?? 'TBD'),
        board: data.board as ClassroomCohort['board'],
      });
    }
    return cohorts;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, membershipsPath);
  }
}

export async function firestoreSaveBuildRecord(build: BuildJobRecord): Promise<void> {
  const services = getFirebaseClientServices();
  if (!services || !services.auth.currentUser) return;

  const uid = services.auth.currentUser.uid;
  const path = `${FIRESTORE_COLLECTIONS.BUILDS}/${build.buildId}`;
  try {
    const cleanDiagnostics = JSON.parse(JSON.stringify(build.diagnostics.slice(0, 50)));
    const cleanArtifacts = JSON.parse(JSON.stringify(build.artifacts.slice(0, 6)));
    const cleanLibraries = JSON.parse(JSON.stringify((build.libraries ?? []).slice(0, 20)));
    const persistedBoardId =
      build.board === TargetBoard.ARDUINO_MEGA || build.board === TargetBoard.ESP8266_NODEMCU
        ? TargetBoard.CUSTOM_GENERIC
        : build.board;

    await setDoc(doc(services.db, FIRESTORE_COLLECTIONS.BUILDS, build.buildId), {
      buildId: build.buildId,
      projectId: build.projectId.slice(0, 128),
      userId: uid,
      boardId: persistedBoardId,
      fqbn: build.fqbn.slice(0, 120),
      processorId: build.processorId.slice(0, 64),
      architecture: build.architecture,
      toolchainVersion: build.toolchainVersion.slice(0, 160),
      status: build.status,
      duration: Math.max(0, Math.min(600_000, Math.round(build.durationMs))),
      errorCount: build.errorCount,
      warningCount: build.warningCount,
      diagnostics: cleanDiagnostics,
      artifacts: cleanArtifacts,
      ...(build.memoryUsage ? { memoryUsage: JSON.parse(JSON.stringify(build.memoryUsage)) } : {}),
      libraries: cleanLibraries,
      ...(build.failureReason ? { failureReason: build.failureReason.slice(0, 400) } : {}),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function firestoreListProjectBuilds(
  userId: string,
  projectId: string
): Promise<BuildJobRecord[]> {
  const services = getFirebaseClientServices();
  if (!services || !services.auth.currentUser) return [];

  const path = FIRESTORE_COLLECTIONS.BUILDS;
  try {
    const q = query(
      collection(services.db, path),
      where('userId', '==', userId),
      limit(40)
    );
    const snapshot = await getDocs(q);
    return snapshot.docs
      .map((docSnap) => {
        const data = docSnap.data() as Record<string, unknown>;
        const fqbn = String(data.fqbn ?? '');
        const processorId = String(data.processorId ?? '');
        const rawBoard = String(data.boardId ?? '');
        const restoredBoard: TargetBoard =
          rawBoard === TargetBoard.ARDUINO_MEGA ||
          fqbn.startsWith('arduino:avr:mega') ||
          processorId === 'atmega2560'
            ? TargetBoard.ARDUINO_MEGA
            : (rawBoard as TargetBoard);
        const status = (data.status as BuildJobRecord['status']) ?? 'failed';
        const lifecycleState: BuildJobRecord['lifecycleState'] =
          status === 'succeeded'
            ? 'COMPLETED'
            : status === 'cancelled'
            ? 'CANCELLED'
            : status === 'timed_out'
            ? 'TIMED_OUT'
            : status === 'queued'
            ? 'QUEUED'
            : status === 'preparing'
            ? 'PREPARING'
            : status === 'compiling'
            ? 'COMPILING'
            : 'FAILED';

        return {
          buildId: docSnap.id,
          projectId: String(data.projectId ?? ''),
          userId: String(data.userId ?? userId),
          board: restoredBoard,
          fqbn,
          processorId,
          architecture: (data.architecture as BuildJobRecord['architecture']) ?? 'avr',
          toolchainVersion: String(data.toolchainVersion ?? ''),
          status,
          lifecycleState,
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
          createdAt: toIsoString(data.createdAt),
        } satisfies BuildJobRecord;
      })
      .filter((b) => !projectId || b.projectId === projectId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

