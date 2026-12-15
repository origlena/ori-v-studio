'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Chrome, Loader2 } from 'lucide-react';
import { AuthShell } from './AuthShell';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { loginSchema } from '@/lib/validation';
import { useAuthStore } from '@/stores/useAuthStore';

export function LoginForm() {
  const router = useRouter();
  const login = useAuthStore((state) => state.login);
  const loginGoogle = useAuthStore((state) => state.loginGoogle);
  const isLoading = useAuthStore((state) => state.isLoading);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const isDemoMode = useAuthStore((state) => state.isDemoMode);

  const googlePendingRef = useRef(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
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

    const parsed = loginSchema.safeParse({ email, password });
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
      const message = await login(parsed.data.email, parsed.data.password);
      setStatusMessage(message);
      router.push('/dashboard');
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to sign in.');
    }
  };

  const handleGoogleLogin = () => {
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
        setErrorBanner(err instanceof Error ? err.message : 'Google sign-in failed.');
      })
      .finally(() => {
        googlePendingRef.current = false;
      });
  };

  return (
    <AuthShell
      title="Sign in to ORI V STUDIO"
      subtitle="Access your microcontroller projects, schematics, and classroom labs."
      footer={
        <>
          New to ORI V STUDIO?{' '}
          <Link
            href="/auth/signup"
            className="font-semibold text-blue-700 hover:underline dark:text-cyan-400"
          >
            Create an account
          </Link>
        </>
      }
    >
      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <Input
          label="Email address"
          type="email"
          name="email"
          autoComplete="email"
          placeholder="engineer@university.edu"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={fieldErrors.email}
          required
        />

        <div>
          <Input
            label="Password"
            type="password"
            name="password"
            autoComplete="current-password"
            placeholder="Minimum 8 characters"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            error={fieldErrors.password}
            required
          />
          <div className="mt-1.5 text-right">
            <Link
              href="/auth/forgot-password"
              className="text-xs font-medium text-blue-700 hover:underline dark:text-cyan-400"
            >
              Forgot password?
            </Link>
          </div>
        </div>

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
              <span>Signing in...</span>
            </>
          ) : (
            <span>Sign In</span>
          )}
        </Button>

        <div className="relative py-2">
          <div className="absolute inset-0 flex items-center">
            <span className="w-full border-t border-slate-200 dark:border-slate-800" />
          </div>
          <div className="relative flex justify-center text-xs">
            <span className="bg-white px-2 text-slate-500 dark:bg-[#0D1526] dark:text-slate-400">
              or continue with
            </span>
          </div>
        </div>

        <Button
          type="button"
          variant="outline"
          className="w-full"
          disabled={isLoading}
          onClick={() => void handleGoogleLogin()}
        >
          <Chrome className="h-4 w-4" />
          <span>Continue with Google</span>
        </Button>
      </form>
    </AuthShell>
  );
}
