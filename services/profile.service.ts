'use client';

import { getFirebaseConfig } from '@/lib/firebase/config';
import { getFirebaseClientServices } from '@/lib/firebase/client';
import {
  firestoreGetUserProfile,
  firestoreUpsertUserProfile,
} from '@/lib/firebase/firestore';
import { uploadUserAvatar } from '@/lib/firebase/storage';
import type { UserProfile } from '@/types';

function canUseFirebaseForUser(userId: string, isDemoUser: boolean): boolean {
  if (isDemoUser || !userId || userId.startsWith('demo-')) return false;
  if (!getFirebaseConfig().isConfigured) return false;
  const services = getFirebaseClientServices();
  return Boolean(services?.auth.currentUser && services.auth.currentUser.uid === userId);
}

export async function loadUserProfile(
  baseProfile: UserProfile
): Promise<{ profile: UserProfile; mode: 'firebase' | 'demo' }> {
  if (!canUseFirebaseForUser(baseProfile.id, baseProfile.isDemoUser)) {
    return { profile: baseProfile, mode: 'demo' };
  }

  const stored = await firestoreGetUserProfile(baseProfile.id);
  if (!stored) {
    return { profile: baseProfile, mode: 'firebase' };
  }

  return {
    mode: 'firebase',
    profile: {
      ...baseProfile,
      name: stored.name || baseProfile.name,
      role: stored.role || baseProfile.role,
      accountRole: stored.accountRole ?? baseProfile.accountRole,
      organization: stored.organization || baseProfile.organization,
      bio: stored.bio ?? baseProfile.bio,
      avatarUrl: stored.avatarUrl ?? baseProfile.avatarUrl,
      plan: stored.plan ?? baseProfile.plan,
    },
  };
}

export async function saveUserProfile(
  profile: UserProfile
): Promise<{ profile: UserProfile; mode: 'firebase' | 'demo' }> {
  if (!canUseFirebaseForUser(profile.id, profile.isDemoUser)) {
    return { profile, mode: 'demo' };
  }

  await firestoreUpsertUserProfile(profile);
  return { profile, mode: 'firebase' };
}

export async function uploadProfileAvatar(
  userId: string,
  file: File,
  isDemoUser: boolean
): Promise<{ avatarUrl?: string; error?: string; mode: 'firebase' | 'demo' }> {
  if (!canUseFirebaseForUser(userId, isDemoUser)) {
    return {
      mode: 'demo',
      error: 'Sign in with a Firebase account to upload profile avatars to Cloud Storage.',
    };
  }

  try {
    const avatarUrl = await uploadUserAvatar(userId, file);
    return { avatarUrl, mode: 'firebase' };
  } catch (err) {
    return {
      mode: 'firebase',
      error: err instanceof Error ? err.message : 'Failed to upload avatar.',
    };
  }
}
