'use client';

import { create } from 'zustand';
import {
  DEFAULT_DEMO_USER,
  isFirebaseConfigured,
  loginWithEmail,
  loginWithGoogle,
  signOutUser,
  signupWithEmail,
  subscribeToAuthChanges,
} from '@/services/auth.service';
import { saveUserProfile, uploadProfileAvatar } from '@/services/profile.service';
import type { UserProfile } from '@/types';

interface AuthState {
  user: UserProfile;
  isAuthenticated: boolean;
  isDemoMode: boolean;
  authReady: boolean;
  isLoading: boolean;
  error: string | null;
  initAuthListener: () => () => void;
  login: (email: string, password: string) => Promise<string>;
  signup: (name: string, email: string, password: string) => Promise<string>;
  loginGoogle: () => Promise<string>;
  enterDemoMode: () => void;
  logout: () => Promise<void>;
  updateProfile: (updates: Partial<UserProfile>) => Promise<{ mode: 'firebase' | 'demo' }>;
  uploadAvatar: (file: File) => Promise<{ avatarUrl?: string; error?: string }>;
  markEmailVerified: () => void;
  toggleIntegration: (provider: 'github' | 'google') => void;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: DEFAULT_DEMO_USER,
  isAuthenticated: true,
  isDemoMode: true,
  authReady: !isFirebaseConfigured(),
  isLoading: false,
  error: null,

  initAuthListener: () => {
    if (!isFirebaseConfigured()) {
      set({ authReady: true, isDemoMode: true });
      return () => {};
    }

    return subscribeToAuthChanges((profile) => {
      if (profile) {
        set({
          user: profile,
          isAuthenticated: true,
          isDemoMode: false,
          authReady: true,
          error: null,
        });
      } else {
        set((state) => ({
          user: state.user.isDemoUser ? state.user : DEFAULT_DEMO_USER,
          isDemoMode: true,
          authReady: true,
        }));
      }
    });
  },

  login: async (email, password) => {
    set({ isLoading: true, error: null });
    const result = await loginWithEmail(email, password);
    if (result.error || !result.data) {
      const msg = result.error ?? 'Unable to sign in.';
      set({ isLoading: false, error: msg });
      throw new Error(msg);
    }
    set({
      user: result.data,
      isAuthenticated: true,
      isDemoMode: result.mode === 'demo',
      authReady: true,
      isLoading: false,
    });
    return result.message ?? 'Signed in with Firebase Authentication.';
  },

  signup: async (name, email, password) => {
    set({ isLoading: true, error: null });
    const result = await signupWithEmail(name, email, password);
    if (result.error || !result.data) {
      const msg = result.error ?? 'Unable to create account.';
      set({ isLoading: false, error: msg });
      throw new Error(msg);
    }
    set({
      user: result.data,
      isAuthenticated: true,
      isDemoMode: result.mode === 'demo',
      authReady: true,
      isLoading: false,
    });
    return result.message ?? 'Account created with Firebase Authentication.';
  },

  loginGoogle: async () => {
    set({ isLoading: true, error: null });
    const result = await loginWithGoogle();
    if (result.error || !result.data) {
      const msg = result.error ?? 'Google sign-in failed.';
      set({ isLoading: false, error: msg });
      throw new Error(msg);
    }
    set({
      user: result.data,
      isAuthenticated: true,
      isDemoMode: false,
      authReady: true,
      isLoading: false,
    });
    return result.message ?? 'Signed in with Google via Firebase Authentication.';
  },

  enterDemoMode: () =>
    set({
      user: DEFAULT_DEMO_USER,
      isAuthenticated: true,
      isDemoMode: true,
      error: null,
    }),

  logout: async () => {
    set({ isLoading: true });
    try {
      await signOutUser();
    } finally {
      set({
        user: DEFAULT_DEMO_USER,
        isAuthenticated: false,
        isDemoMode: true,
        isLoading: false,
      });
    }
  },

  updateProfile: async (updates) => {
    const current = get().user;
    const nextUser: UserProfile = {
      ...current,
      ...(typeof updates.name === 'string' ? { name: updates.name } : {}),
      ...(typeof updates.role === 'string' ? { role: updates.role } : {}),
      ...(typeof updates.organization === 'string' ? { organization: updates.organization } : {}),
      ...(typeof updates.bio === 'string' ? { bio: updates.bio } : {}),
      ...(typeof updates.avatarUrl === 'string' ? { avatarUrl: updates.avatarUrl } : {}),
    };
    set({ user: nextUser });
    const res = await saveUserProfile(nextUser);
    return { mode: res.mode };
  },

  uploadAvatar: async (file) => {
    const current = get().user;
    const res = await uploadProfileAvatar(current.id, file, current.isDemoUser);
    if (res.avatarUrl) {
      const updated = { ...current, avatarUrl: res.avatarUrl };
      set({ user: updated });
      await saveUserProfile(updated);
    }
    return { avatarUrl: res.avatarUrl, error: res.error };
  },

  markEmailVerified: () =>
    set((state) => ({
      user: { ...state.user, emailVerified: true },
    })),

  toggleIntegration: (provider) =>
    set((state) => ({
      user: {
        ...state.user,
        connectedProviders: {
          ...state.user.connectedProviders,
          [provider]: !state.user.connectedProviders[provider],
        },
      },
    })),
}));
