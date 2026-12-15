import { NextRequest, NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getFirebaseAdminDb } from '@/lib/firebase/admin';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import { TargetBoard } from '@/types';
import { requireAuth } from '@/server/auth/auth-guard';

const createClassroomSchema = z
  .object({
    name: z.string().trim().min(3).max(100),
    courseCode: z.string().trim().min(2).max(24),
    term: z.string().trim().min(2).max(40),
    board: z.nativeEnum(TargetBoard),
    activeLab: z.string().trim().max(120).optional().default('Lab 01: Hardware Bring-Up'),
    nextDeadline: z.string().trim().max(40).optional().default('TBD'),
  })
  .strict();

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) {
    return auth.response;
  }
  const decoded = auth.user;

  const db = getFirebaseAdminDb();
  if (!db) {
    return NextResponse.json(
      {
        error: 'Firebase Admin service account credentials are not configured.',
        code: 'ADMIN_SERVICE_ACCOUNT_REQUIRED',
      },
      { status: 503, headers: auth.headers }
    );
  }

  const memberships = await db
    .collection(FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS)
    .where('userId', '==', decoded.uid)
    .limit(25)
    .get();

  const classrooms = [];
  for (const mDoc of memberships.docs) {
    const classroomId = mDoc.data().classroomId;
    if (typeof classroomId !== 'string') continue;
    const cSnap = await db.collection(FIRESTORE_COLLECTIONS.CLASSROOMS).doc(classroomId).get();
    if (!cSnap.exists) continue;
    const c = cSnap.data()!;
    classrooms.push({
      id: cSnap.id,
      name: c.name,
      courseCode: c.courseCode,
      instructor: c.instructorName,
      term: c.term,
      studentCount: c.studentCount ?? 1,
      activeLab: c.activeLab ?? 'Starter Lab',
      nextDeadline: c.nextDeadline ?? 'TBD',
      board: c.board,
      memberRole: mDoc.data().role,
    });
  }

  return NextResponse.json({ classrooms }, { headers: auth.headers });
}

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req, {
    requireCsrf: true,
    requiredRoles: ['teacher', 'admin'],
  });
  if (!auth.ok) {
    return auth.response;
  }
  const decoded = auth.user;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400, headers: auth.headers });
  }

  const parsed = createClassroomSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid classroom payload.' },
      { status: 400, headers: auth.headers }
    );
  }

  const db = getFirebaseAdminDb();
  if (!db) {
    return NextResponse.json(
      {
        error: 'Firebase Admin service account credentials are not configured.',
        code: 'ADMIN_SERVICE_ACCOUNT_REQUIRED',
      },
      { status: 503, headers: auth.headers }
    );
  }

  const userSnap = await db.collection(FIRESTORE_COLLECTIONS.USERS).doc(decoded.uid).get();
  const classroomId = `cls_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const instructorName =
    userSnap.data()?.name || decoded.name || decoded.email?.split('@')[0] || 'Instructor';

  await db.collection(FIRESTORE_COLLECTIONS.CLASSROOMS).doc(classroomId).set({
    classroomId,
    name: parsed.data.name,
    courseCode: parsed.data.courseCode,
    instructorId: decoded.uid,
    instructorName,
    term: parsed.data.term,
    board: parsed.data.board,
    studentCount: 1,
    activeLab: parsed.data.activeLab,
    nextDeadline: parsed.data.nextDeadline,
    createdAt: FieldValue.serverTimestamp(),
  });

  await db
    .collection(FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS)
    .doc(`${classroomId}_${decoded.uid}`)
    .set({
      classroomId,
      userId: decoded.uid,
      role: 'teacher',
      joinedAt: FieldValue.serverTimestamp(),
    });

  return NextResponse.json({ classroomId, created: true }, { status: 201, headers: auth.headers });
}
