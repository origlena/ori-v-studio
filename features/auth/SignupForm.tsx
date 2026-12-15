'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Chrome, Loader2 } from 'lucide-react';
import { AuthShell } from './AuthShell';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { signupSchema } from '@/lib/validation';
import { useAuthStore } from '@/stores/useAuthStore';

export function SignupForm() {
  const router = useRouter();
  const signup = useAuthStore((state) => state.signup);
  const loginGoogle = useAuthStore((state) => state.loginGoogle);
  const isLoading = useAuthStore((state) => state.isLoading);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const isDemoMode = useAuthStore((state) => state.isDemoMode);

  const googlePendingRef = useRef(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  useEffect(() => {
    if (isAuthenticated && !isDemoMode) {
      router.replace('/dashboard');
    }
  }, [isAuthenticated, isDemoMode, router]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFieldErrors({});
    setErrorBanner(null);
    setStatusMessage(null);

    const parsed = signupSchema.safeParse({ name, email, password, confirmPassword });
    if (!parsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form');
        if (!nextErrors[key]) nextErrors[key] = issue.message;
      }
      setFieldErrors(nextErrors);
      return;
    }

    try {
      await signup(parsed.data.name, parsed.data.email, parsed.data.password);
      router.push(`/auth/verify-email?email=${encodeURIComponent(parsed.data.email)}`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to create account.');
    }
  };

  const handleGoogleSignup = () => {
    if (googlePendingRef.current || isLoading) return;
    googlePendingRef.current = true;
    setErrorBanner(null);
    setStatusMessage(null);

    void loginGoogle()
      .then((message) => {
        setStatusMessage(message);
        router.push('/dashboard');
      })
      .catch((err) => {
        setErrorBanner(err instanceof Error ? err.message : 'Google sign-up failed.');
      })
      .finally(() => {
        googlePendingRef.current = false;
      });
  };

  return (
    <AuthShell
      title="Create your workspace account"
      subtitle="Build circuits, organize microcontroller code, and sync across devices."
      footer={
        <>
          Already have an account?{' '}
          <Link
            href="/auth/login"
            className="font-semibold text-blue-700 hover:underline dark:text-cyan-400"
          >
            Sign in
          </Link>
        </>
      }
    >
      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <Input
          label="Full name"
          type="text"
          name="name"
          autoComplete="name"
          placeholder="Elena Rostova"
          value={name}
          onChange={(e) => setName(e.target.value)}
          error={fieldErrors.name}
          required
        />
        <Input
          label="Email address"
          type="email"
          name="email"
          autoComplete="email"
          placeholder="elena@roboticslab.org"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={fieldErrors.email}
          required
        />
        <Input
          label="Password"
          type="password"
          name="password"
          autoComplete="new-password"
          placeholder="8+ chars, 1 uppercase, 1 number"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={fieldErrors.password}
          required
        />
        <Input
          label="Confirm password"
          type="password"
          name="confirmPassword"
          autoComplete="new-password"
          placeholder="Re-enter password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          error={fieldErrors.confirmPassword}
          required
        />

        {errorBanner && (
          <div
            role="alert"
            className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
          >
            {errorBanner}
          </div>
        )}

        {statusMessage && (
          <div
            role="status"
            className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800 dark:border-cyan-900/60 dark:bg-cyan-950/40 dark:text-cyan-200"
          >
            {statusMessage}
          </div>
        )}

        <Button type="submit" className="w-full" disabled={isLoading}>
          {isLoading ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Creating account...</span>
            </>
          ) : (
            <span>Create Account</span>
          )}
        </Button>

        <Button
          type="button"
          variant="outline"
          className="w-full"
          disabled={isLoading}
          onClick={() => void handleGoogleSignup()}
        >
          <Chrome className="h-4 w-4" />
          <span>Sign up with Google</span>
        </Button>
      </form>
    </AuthShell>
  );
}
