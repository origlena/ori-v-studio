'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import {
  CheckCircle2,
  Cloud,
  CreditCard,
  Github,
  KeyRound,
  Monitor,
  Moon,
  ShieldCheck,
  Sun,
  Upload,
} from 'lucide-react';
import { useAuthStore } from '@/stores/useAuthStore';
import { useThemeStore } from '@/stores/useThemeStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { getFirebaseConfig } from '@/lib/firebase/config';
import { APP_CONFIG } from '@/config/app';
import { profileSettingsSchema } from '@/lib/validation';
import { ThemePreference } from '@/types';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { PWAInstallButton } from '@/components/layout/PWAInstallButton';

export function SettingsView() {
  const user = useAuthStore((state) => state.user);
  const updateProfile = useAuthStore((state) => state.updateProfile);
  const uploadAvatar = useAuthStore((state) => state.uploadAvatar);
  const toggleIntegration = useAuthStore((state) => state.toggleIntegration);

  const preference = useThemeStore((state) => state.preference);
  const setTheme = useThemeStore((state) => state.setTheme);

  const projectsCount = useProjectsStore((state) => state.projects.length);
  const firebaseConfig = getFirebaseConfig();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useState<{
    userId: string;
    name?: string;
    role?: string;
    organization?: string;
    bio?: string;
  }>({ userId: user.id });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [avatarNotice, setAvatarNotice] = useState<string | null>(null);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const activeDraft = draft.userId === user.id ? draft : { userId: user.id };
  const name = activeDraft.name ?? user.name;
  const role = activeDraft.role ?? user.role;
  const organization = activeDraft.organization ?? user.organization;
  const bio = activeDraft.bio ?? user.bio;

  const setField = (field: 'name' | 'role' | 'organization' | 'bio', value: string) => {
    setDraft((prev) => ({
      ...(prev.userId === user.id ? prev : { userId: user.id }),
      userId: user.id,
      [field]: value,
    }));
  };

  const handleProfileSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrors({});
    setSavedNotice(null);

    const parsed = profileSettingsSchema.safeParse({
      name,
      role,
      organization,
      bio,
    });

    if (!parsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form');
        if (!nextErrors[key]) nextErrors[key] = issue.message;
      }
      setErrors(nextErrors);
      return;
    }

    setSaving(true);
    try {
      const res = await updateProfile(parsed.data);
      setDraft({ userId: user.id });
      setSavedNotice(
        res.mode === 'firebase'
          ? 'Profile saved to Cloud Firestore.'
          : 'Profile updated in local Demo Mode session.'
      );
    } catch (err) {
      setErrors({
        form: err instanceof Error ? err.message : 'Unable to save profile.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleAvatarChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setAvatarNotice(null);
    setAvatarError(null);
    const result = await uploadAvatar(file);
    if (result.error) {
      setAvatarError(result.error);
    } else if (result.avatarUrl) {
      setAvatarNotice('Avatar uploaded to Firebase Storage and linked to your profile.');
    }
    e.target.value = '';
  };

  return (
    <div className="space-y-8">
      <div>
        <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white">
          Profile &amp; Settings
        </h2>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Manage your engineering profile, workspace theme, Firebase backend status, and
          subscription quota.
        </p>
      </div>

      {/* 1. User Profile */}
      <section className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5 dark:border-slate-800">
          <div className="flex items-center gap-4">
            <div className="relative h-14 w-14 overflow-hidden rounded-md border border-slate-200 dark:border-slate-700">
              <Image
                src={user.avatarUrl || '/images/avatar-engineer-lead.jpg'}
                alt={user.name}
                fill
                referrerPolicy="no-referrer"
                className="object-cover"
                sizes="56px"
              />
            </div>
            <div>
              <h3 className="font-display text-base font-semibold text-slate-950 dark:text-white">
                User Profile
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {user.email} · {user.emailVerified ? 'Email verified' : 'Verification pending'} ·{' '}
                <span className="capitalize">{user.accountRole}</span>
              </p>
            </div>
          </div>

          <div>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(e) => void handleAvatarChange(e)}
              className="hidden"
              aria-label="Upload avatar image"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="h-3.5 w-3.5" />
              <span>Upload Avatar</span>
            </Button>
          </div>
        </div>

        {avatarNotice && (
          <div
            role="status"
            className="mt-4 rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200"
          >
            {avatarNotice}
          </div>
        )}
        {avatarError && (
          <div
            role="alert"
            className="mt-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
          >
            {avatarError}
          </div>
        )}

        <form onSubmit={(e) => void handleProfileSave(e)} noValidate className="mt-5 space-y-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Input
              label="Full name"
              value={name}
              onChange={(e) => setField('name', e.target.value)}
              error={errors.name}
              required
            />
            <Input
              label="Engineering role"
              value={role}
              onChange={(e) => setField('role', e.target.value)}
              error={errors.role}
              required
            />
            <Input
              label="Organization or university"
              value={organization}
              onChange={(e) => setField('organization', e.target.value)}
              error={errors.organization}
            />
            <Input
              label="Short bio"
              value={bio}
              onChange={(e) => setField('bio', e.target.value)}
              error={errors.bio}
            />
          </div>

          {errors.form && (
            <div
              role="alert"
              className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
            >
              {errors.form}
            </div>
          )}

          {savedNotice && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200"
            >
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{savedNotice}</span>
            </div>
          )}

          <div className="flex justify-end">
            <Button type="submit" disabled={saving}>
              {saving ? 'Saving...' : 'Save Profile'}
            </Button>
          </div>
        </form>
      </section>

      {/* 2. Theme Preference & PWA */}
      <section className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]">
        <h3 className="font-display text-base font-semibold text-slate-950 dark:text-white">
          Appearance &amp; Desktop Install
        </h3>
        <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
          Switch between the default dark navy engineering surface and the clean light theme.
        </p>

        <div
          role="radiogroup"
          aria-label="Theme preference"
          className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3"
        >
          {[
            {
              id: ThemePreference.DARK,
              label: 'Dark Navy',
              desc: 'Low-glare IDE workspace',
              icon: Moon,
            },
            {
              id: ThemePreference.LIGHT,
              label: 'Clean Light',
              desc: 'High-clarity lab daylight',
              icon: Sun,
            },
            {
              id: ThemePreference.SYSTEM,
              label: 'System Default',
              desc: 'Match OS appearance',
              icon: Monitor,
            },
          ].map((opt) => {
            const Icon = opt.icon;
            const active = preference === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setTheme(opt.id)}
                className={`flex items-start gap-3 rounded-lg border p-4 text-left transition-colors cursor-pointer ${
                  active
                    ? 'border-blue-600 bg-blue-50/70 dark:border-cyan-400 dark:bg-blue-600/10'
                    : 'border-slate-200 hover:border-slate-300 dark:border-slate-800 dark:hover:border-slate-700'
                }`}
              >
                <Icon
                  className={`mt-0.5 h-4 w-4 shrink-0 ${
                    active ? 'text-blue-600 dark:text-cyan-400' : 'text-slate-500'
                  }`}
                />
                <div>
                  <p className="text-sm font-semibold text-slate-950 dark:text-white">
                    {opt.label}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{opt.desc}</p>
                </div>
              </button>
            );
          })}
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
          <div>
            <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
              Progressive Web App (PWA)
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Install ORI V STUDIO to launch in a standalone window from your dock or home screen.
            </p>
          </div>
          <PWAInstallButton />
        </div>
      </section>

      {/* 3. Connected Integrations */}
      <section
        id="integrations"
        className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]"
      >
        <h3 className="font-display text-base font-semibold text-slate-950 dark:text-white">
          Connected Integrations
        </h3>
        <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
          Backend configuration status for Firebase Authentication, Cloud Firestore, Cloud Storage,
          App Check, and GitHub.
        </p>

        <div className="mt-4 divide-y divide-slate-200 dark:divide-slate-800">
          <div className="flex flex-col justify-between gap-3 py-4 sm:flex-row sm:items-center">
            <div className="flex items-start gap-3">
              <Cloud className="mt-0.5 h-5 w-5 shrink-0 text-blue-600 dark:text-cyan-400" />
              <div>
                <p className="text-sm font-semibold text-slate-950 dark:text-white">
                  Firebase Platform (Auth · Firestore · Storage)
                </p>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                  {firebaseConfig.isConfigured
                    ? `Configured for project ${firebaseConfig.projectId}${
                        firebaseConfig.firestoreDatabaseId
                          ? ` (DB: ${firebaseConfig.firestoreDatabaseId})`
                          : ''
                      }. ${
                        user.isDemoUser
                          ? 'Sign in to switch from Demo Mode to Firestore cloud sync.'
                          : 'Active authenticated session synced to Firestore.'
                      }`
                    : 'Not configured — running in Demo Mode. Set NEXT_PUBLIC_FIREBASE_* variables in .env.local.'}
                </p>
              </div>
            </div>
            <span className="font-mono text-xs font-medium text-slate-700 dark:text-slate-300 whitespace-nowrap shrink-0">
              {firebaseConfig.isConfigured
                ? user.isDemoUser
                  ? 'Ready (Demo)'
                  : 'Connected'
                : 'Demo Mode'}
            </span>
          </div>

          <div className="flex flex-col justify-between gap-3 py-4 sm:flex-row sm:items-center">
            <div className="flex items-start gap-3">
              <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-blue-600 dark:text-cyan-400" />
              <div>
                <p className="text-sm font-semibold text-slate-950 dark:text-white">
                  Firebase App Check (reCAPTCHA v3)
                </p>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                  {firebaseConfig.appCheckSiteKey
                    ? 'App Check site key detected; client token auto-refresh enabled.'
                    : 'Integration hook ready. Set NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY in .env.local to activate.'}
                </p>
              </div>
            </div>
            <span className="font-mono text-xs font-medium text-slate-700 dark:text-slate-300 whitespace-nowrap shrink-0">
              {firebaseConfig.appCheckSiteKey ? 'Enabled' : 'Optional'}
            </span>
          </div>

          <div className="flex flex-col justify-between gap-3 py-4 sm:flex-row sm:items-center">
            <div className="flex items-start gap-3">
              <Github className="mt-0.5 h-5 w-5 shrink-0 text-slate-700 dark:text-slate-300" />
              <div>
                <p className="text-sm font-semibold text-slate-950 dark:text-white">
                  GitHub Repository Sync (ori-v-studio)
                </p>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                  Codebase is GitHub-ready; live OAuth push/pull sync is scheduled for Sprint 02.
                </p>
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => toggleIntegration('github')}
            >
              {user.connectedProviders.github ? 'Disconnect (Preview)' : 'Mark Planned'}
            </Button>
          </div>
        </div>
      </section>

      {/* 4. Account Security & Subscription */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-blue-600 dark:text-cyan-400" />
            <h3 className="font-display text-base font-semibold text-slate-950 dark:text-white">
              Account Settings
            </h3>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
            Manage Firebase Authentication credentials, email verification, and password recovery.
          </p>
          <div className="mt-5 flex flex-wrap items-center gap-3">
            <Link
              href="/auth/login"
              className="inline-flex h-9 items-center rounded-md border border-slate-300 px-3.5 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Sign In / Switch Account
            </Link>
            <Link
              href="/auth/forgot-password"
              className="inline-flex h-9 items-center rounded-md border border-slate-300 px-3.5 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Reset Password
            </Link>
            <Link
              href="/auth/verify-email"
              className="inline-flex h-9 items-center rounded-md border border-slate-300 px-3.5 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Email Verification
            </Link>
          </div>
        </section>

        <section className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]">
          <div className="flex items-center gap-2">
            <CreditCard className="h-4 w-4 text-blue-600 dark:text-cyan-400" />
            <h3 className="font-display text-base font-semibold text-slate-950 dark:text-white">
              Subscription Information
            </h3>
          </div>
          <div className="mt-3 flex items-baseline justify-between">
            <span className="font-display text-lg font-bold text-slate-950 dark:text-white">
              {user.plan}
            </span>
            <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
              {projectsCount} / {APP_CONFIG.maxProjectsFreeTier} projects used
            </span>
          </div>
          <p className="mt-2 text-xs text-slate-600 dark:text-slate-400">
            Billing integration is not enabled in Sprint 01. Upgrade paths will activate with Pro
            cloud simulation quotas.
          </p>
          <div className="mt-4">
            <Link
              href="/#pricing"
              className="text-xs font-semibold text-blue-700 hover:underline dark:text-cyan-400"
            >
              Compare plan limits
            </Link>
          </div>
        </section>
      </div>
    </div>
  );
}
