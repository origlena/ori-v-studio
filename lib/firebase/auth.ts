'use client';

import {
  GoogleAuthProvider,
  User,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile as updateFirebaseAuthProfile,
} from 'firebase/auth';
import { getFirebaseClientServices } from './client';
import type { UserProfile } from '@/types';

export function mapFirebaseUserToProfile(user: User): UserProfile {
  const providerIds = user.providerData.map((p) => p.providerId);
  return {
    id: user.uid,
    name: user.displayName || user.email?.split('@')[0] || 'ORI V Engineer',
    email: user.email || '',
    role: 'Embedded Systems Engineer',
    accountRole: 'student',
    organization: 'ORI V Workspace',
    bio: '',
    avatarUrl: user.photoURL || undefined,
    emailVerified: user.emailVerified,
    plan: 'Student Free',
    isDemoUser: false,
    connectedProviders: {
      github: providerIds.includes('github.com'),
      google: providerIds.includes('google.com'),
      firebase: true,
    },
  };
}

export async function syncServerSessionCookie(user: User | null): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    if (!user) {
      await fetch('/api/auth/session', {
        method: 'DELETE',
        headers: { 'X-Requested-With': 'ori-v-studio' },
        credentials: 'include',
      });
      return;
    }

    const idToken = await user.getIdToken();
    await fetch('/api/auth/session', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
        'X-Requested-With': 'ori-v-studio',
      },
      credentials: 'include',
      body: JSON.stringify({ idToken }),
    });
  } catch {
    // Non-fatal in preview iframes where third-party cookies may be blocked; Bearer header remains primary
  }
}

export async function getCurrentIdToken(): Promise<string | null> {
  const services = getFirebaseClientServices();
  if (!services?.auth.currentUser) return null;
  try {
    return await services.auth.currentUser.getIdToken();
  } catch {
    return null;
  }
}

export async function firebaseSignupWithEmail(
  name: string,
  email: string,
  password: string
): Promise<UserProfile> {
  const services = getFirebaseClientServices();
  if (!services) {
    throw new Error('Firebase Authentication is not configured.');
  }

  const credential = await createUserWithEmailAndPassword(services.auth, email, password);
  await updateFirebaseAuthProfile(credential.user, { displayName: name });
  await sendEmailVerification(credential.user).catch(() => {
    // Email delivery depends on Firebase Auth template configuration
  });
  await syncServerSessionCookie(credential.user);
  return mapFirebaseUserToProfile(credential.user);
}

export async function firebaseLoginWithEmail(
  email: string,
  password: string
): Promise<UserProfile> {
  const services = getFirebaseClientServices();
  if (!services) {
    throw new Error('Firebase Authentication is not configured.');
  }

  const credential = await signInWithEmailAndPassword(services.auth, email, password);
  await syncServerSessionCookie(credential.user);
  return mapFirebaseUserToProfile(credential.user);
}

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

let activeGoogleSignInPromise: Promise<UserProfile> | null = null;

export function firebaseLoginWithGoogle(): Promise<UserProfile> {
  const services = getFirebaseClientServices();
  if (!services) {
    return Promise.reject(new Error('Firebase Authentication is not configured.'));
  }

  // Deduplicate concurrent clicks so a second PopupOperation never cancels an in-flight one.
  if (activeGoogleSignInPromise) {
    return activeGoogleSignInPromise;
  }

  // Invoke signInWithPopup synchronously inside the user gesture stack (no awaits before it).
  const popupPromise = signInWithPopup(services.auth, googleProvider);

  activeGoogleSignInPromise = popupPromise
    .then(async (credential) => {
      await syncServerSessionCookie(credential.user);
      return mapFirebaseUserToProfile(credential.user);
    })
    .catch(async (err) => {
      // If the IDP exchange completed right as the popup closed or timed out, recover gracefully.
      if (services.auth.currentUser) {
        await syncServerSessionCookie(services.auth.currentUser);
        return mapFirebaseUserToProfile(services.auth.currentUser);
      }
      throw err;
    })
    .finally(() => {
      activeGoogleSignInPromise = null;
    });

  return activeGoogleSignInPromise;
}

export async function firebaseSendPasswordReset(email: string): Promise<void> {
  const services = getFirebaseClientServices();
  if (!services) {
    throw new Error('Firebase Authentication is not configured.');
  }
  await sendPasswordResetEmail(services.auth, email);
}

export async function firebaseResendEmailVerification(): Promise<void> {
  const services = getFirebaseClientServices();
  if (!services?.auth.currentUser) {
    throw new Error('Sign in first to resend a verification email.');
  }
  await sendEmailVerification(services.auth.currentUser);
}

export async function firebaseLogout(): Promise<void> {
  const services = getFirebaseClientServices();
  if (!services) return;
  await signOut(services.auth);
  await syncServerSessionCookie(null);
}

export function subscribeToFirebaseAuth(
  callback: (user: User | null) => void
): () => void {
  const services = getFirebaseClientServices();
  if (!services) {
    return () => {};
  }
  return onAuthStateChanged(services.auth, callback);
}
