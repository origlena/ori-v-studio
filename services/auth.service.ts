'use client';

import type { User } from 'firebase/auth';
import { getFirebaseConfig } from '@/lib/firebase/config';
import {
  firebaseLoginWithEmail,
  firebaseLoginWithGoogle,
  firebaseLogout,
  firebaseResendEmailVerification,
  firebaseSendPasswordReset,
  firebaseSignupWithEmail,
  mapFirebaseUserToProfile,
  subscribeToFirebaseAuth,
  syncServerSessionCookie,
} from '@/lib/firebase/auth';
import {
  firestoreGetUserProfile,
  firestoreUpsertUserProfile,
} from '@/lib/firebase/firestore';
import type { UserProfile } from '@/types';

export const DEFAULT_DEMO_USER: UserProfile = {
  id: 'demo-user-01',
  name: 'Alex Mercer',
  email: 'alex.mercer@oriv.studio',
  role: 'Embedded Systems Student',
  accountRole: 'student',
  organization: 'ORI V Hardware Lab',
  bio: 'Prototyping ESP32 telemetry nodes and autonomous Arduino rovers.',
  emailVerified: true,
  plan: 'Student Free',
  isDemoUser: true,
  connectedProviders: {
    github: false,
    google: false,
    firebase: false,
  },
};

export interface AuthServiceResult<T> {
  data?: T;
  error?: string;
  mode: 'firebase' | 'demo';
  message?: string;
}

export function isFirebaseConfigured(): boolean {
  return getFirebaseConfig().isConfigured;
}

function formatFirebaseAuthError(err: unknown, fallback: string): string {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: string }).code) : '';

  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Invalid email or password. Please verify your credentials.';
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Try signing in instead.';
    case 'auth/weak-password':
      return 'Password is too weak. Use at least 8 characters with uppercase letters and numbers.';
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is not enabled yet in Firebase Console → Authentication → Sign-in method. You can use Google Sign-In or enable Email/Password in Firebase Console.';
    case 'auth/popup-closed-by-user':
      return 'Google sign-in popup was closed before completing authentication.';
    case 'auth/cancelled-popup-request':
      return 'A previous sign-in popup was still open. Please click "Continue with Google" once to finish signing in.';
    case 'auth/popup-blocked':
      return 'Sign-in popup was blocked by your browser. Allow popups for this workspace and try again.';
    case 'auth/web-storage-unsupported':
      return 'Third-party browser storage is restricted in this tab. Allow cookies/storage or open the app in a standalone tab and try again.';
    case 'auth/too-many-requests':
      return 'Too many authentication attempts. Wait a moment and try again.';
    case 'auth/network-request-failed':
      return 'Network error while contacting Firebase Authentication. Check your internet connection.';
    default: {
      const msg = err instanceof Error ? err.message : fallback;
      if (msg.includes('Pending promise was never set') || msg.includes('INTERNAL ASSERTION FAILED')) {
        return 'Google sign-in was interrupted before finishing. Please try signing in again.';
      }
      return msg;
    }
  }
}

async function hydrateProfileFromFirestore(baseProfile: UserProfile): Promise<UserProfile> {
  try {
    await firestoreUpsertUserProfile(baseProfile);
    const stored = await firestoreGetUserProfile(baseProfile.id);
    if (!stored) return baseProfile;
    return {
      ...baseProfile,
      name: stored.name || baseProfile.name,
      role: stored.role || baseProfile.role,
      accountRole: stored.accountRole ?? baseProfile.accountRole,
      organization: stored.organization || baseProfile.organization,
      bio: stored.bio ?? baseProfile.bio,
      avatarUrl: stored.avatarUrl ?? baseProfile.avatarUrl,
      plan: stored.plan ?? baseProfile.plan,
    };
  } catch {
    return baseProfile;
  }
}

export async function loginWithEmail(
  email: string,
  password: string
): Promise<AuthServiceResult<UserProfile>> {
  if (!isFirebaseConfigured()) {
    return {
      mode: 'demo',
      data: {
        ...DEFAULT_DEMO_USER,
        email,
        name: email.split('@')[0].replace(/[._-]/g, ' '),
        isDemoUser: true,
        connectedProviders: { github: false, google: false, firebase: false },
      },
      message: 'Signed in locally (Demo Mode — configure Firebase env vars for cloud auth).',
    };
  }

  try {
    const baseProfile = await firebaseLoginWithEmail(email, password);
    const profile = await hydrateProfileFromFirestore(baseProfile);
    return { mode: 'firebase', data: profile };
  } catch (err) {
    return {
      mode: 'firebase',
      error: formatFirebaseAuthError(err, 'Unable to sign in with Firebase Authentication.'),
    };
  }
}

export async function signupWithEmail(
  name: string,
  email: string,
  password: string
): Promise<AuthServiceResult<UserProfile>> {
  if (!isFirebaseConfigured()) {
    return {
      mode: 'demo',
      data: {
        ...DEFAULT_DEMO_USER,
        name,
        email,
        emailVerified: false,
        isDemoUser: true,
        connectedProviders: { github: false, google: false, firebase: false },
      },
      message: 'Local demo account created. Configure Firebase to send real verification emails.',
    };
  }

  try {
    const baseProfile = await firebaseSignupWithEmail(name, email, password);
    const profile = await hydrateProfileFromFirestore(baseProfile);
    return { mode: 'firebase', data: profile };
  } catch (err) {
    return {
      mode: 'firebase',
      error: formatFirebaseAuthError(err, 'Unable to create Firebase account.'),
    };
  }
}

export async function loginWithGoogle(): Promise<AuthServiceResult<UserProfile>> {
  if (!isFirebaseConfigured()) {
    return {
      mode: 'demo',
      error:
        'Firebase is not configured yet. Configure NEXT_PUBLIC_FIREBASE_* variables to enable Google OAuth.',
    };
  }

  try {
    const baseProfile = await firebaseLoginWithGoogle();
    const profile = await hydrateProfileFromFirestore(baseProfile);
    return { mode: 'firebase', data: profile };
  } catch (err) {
    return {
      mode: 'firebase',
      error: formatFirebaseAuthError(err, 'Google sign-in failed.'),
    };
  }
}

export async function requestPasswordReset(email: string): Promise<AuthServiceResult<null>> {
  if (!isFirebaseConfigured()) {
    return {
      mode: 'demo',
      data: null,
      message: `Demo Mode: Password reset flow validated for ${email}. Configure Firebase Authentication to deliver real emails.`,
    };
  }

  try {
    await firebaseSendPasswordReset(email);
    return {
      mode: 'firebase',
      data: null,
      message: `Password reset link sent to ${email} via Firebase Authentication.`,
    };
  } catch (err) {
    return {
      mode: 'firebase',
      error: formatFirebaseAuthError(err, 'Failed to send password reset email.'),
    };
  }
}

export async function resendEmailVerification(): Promise<AuthServiceResult<null>> {
  if (!isFirebaseConfigured()) {
    return {
      mode: 'demo',
      data: null,
      message: 'Demo Mode: Configure Firebase Authentication to send real email verification links.',
    };
  }

  try {
    await firebaseResendEmailVerification();
    return {
      mode: 'firebase',
      data: null,
      message: 'Verification email dispatched via Firebase Authentication.',
    };
  } catch (err) {
    return {
      mode: 'firebase',
      error: formatFirebaseAuthError(err, 'Failed to resend verification email.'),
    };
  }
}

export async function signOutUser(): Promise<void> {
  if (!isFirebaseConfigured()) return;
  await firebaseLogout();
}

export function subscribeToAuthChanges(
  onProfileChange: (profile: UserProfile | null) => void
): () => void {
  if (!isFirebaseConfigured()) {
    return () => {};
  }

  let hadSignedInUser = false;

  return subscribeToFirebaseAuth(async (firebaseUser: User | null) => {
    if (!firebaseUser) {
      if (hadSignedInUser) {
        hadSignedInUser = false;
        await syncServerSessionCookie(null);
      }
      onProfileChange(null);
      return;
    }

    hadSignedInUser = true;
    await syncServerSessionCookie(firebaseUser);
    const baseProfile = mapFirebaseUserToProfile(firebaseUser);
    const hydrated = await hydrateProfileFromFirestore(baseProfile);
    onProfileChange(hydrated);
  });
}
