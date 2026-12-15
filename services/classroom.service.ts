'use client';

import { CLASSROOM_COHORTS } from '@/config/templates';
import { getFirebaseConfig } from '@/lib/firebase/config';
import { getFirebaseClientServices } from '@/lib/firebase/client';
import { firestoreListUserClassrooms } from '@/lib/firebase/firestore';
import type { ClassroomCohort } from '@/types';

function canUseFirebaseForUser(userId: string, isDemoUser: boolean): boolean {
  if (isDemoUser || !userId || userId.startsWith('demo-')) return false;
  if (!getFirebaseConfig().isConfigured) return false;
  const services = getFirebaseClientServices();
  return Boolean(services?.auth.currentUser && services.auth.currentUser.uid === userId);
}

export async function fetchUserClassrooms(
  userId: string,
  isDemoUser: boolean
): Promise<{ cohorts: ClassroomCohort[]; mode: 'firebase' | 'demo' }> {
  if (!canUseFirebaseForUser(userId, isDemoUser)) {
    return { cohorts: CLASSROOM_COHORTS, mode: 'demo' };
  }

  const cohorts = await firestoreListUserClassrooms(userId);
  return { cohorts, mode: 'firebase' };
}
