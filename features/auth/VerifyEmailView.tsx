'use client';

import { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { CheckCircle2, MailCheck, RefreshCw } from 'lucide-react';
import { AuthShell } from './AuthShell';
import { Button } from '@/components/ui/Button';
import { useAuthStore } from '@/stores/useAuthStore';
import { resendEmailVerification } from '@/services/auth.service';

export function VerifyEmailView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const user = useAuthStore((state) => state.user);
  const isDemoMode = useAuthStore((state) => state.isDemoMode);
  const markEmailVerified = useAuthStore((state) => state.markEmailVerified);

  const email = searchParams.get('email') || user.email;
  const [resentMessage, setResentMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [resending, setResending] = useState(false);

  const handleResend = async () => {
    setErrorMessage(null);
    setResentMessage(null);
    setResending(true);
    try {
      const res = await resendEmailVerification();
      if (res.error) {
        setErrorMessage(res.error);
      } else {
        setResentMessage(
          res.message ?? `Verification link re-sent to ${email} via Firebase Authentication.`
        );
      }
    } finally {
      setResending(false);
    }
  };

  const handleContinue = () => {
    if (isDemoMode) {
      markEmailVerified();
    }
    router.push('/dashboard');
  };

  return (
    <AuthShell
      title="Verify your email address"
      subtitle="Confirm your inbox to complete Firebase Authentication onboarding."
      footer={
        <Link
          href="/auth/login"
          className="font-semibold text-blue-700 hover:underline dark:text-cyan-400"
        >
          Sign in with another account
        </Link>
      }
    >
      <div className="space-y-5">
        <div className="flex items-start gap-3 rounded-md border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-[#09101E]">
          <MailCheck className="mt-0.5 h-5 w-5 shrink-0 text-blue-600 dark:text-cyan-400" />
          <div className="text-sm">
            <p className="font-medium text-slate-900 dark:text-slate-100">
              Verification target: <span className="font-mono text-xs">{email}</span>
            </p>
            <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              {isDemoMode
                ? 'You are running in local Demo Mode. Configure Firebase Authentication to dispatch live verification emails, or continue directly into your dashboard.'
                : 'Open the verification link sent by Firebase Authentication to activate verified status on your account.'}
            </p>
          </div>
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
          >
            {errorMessage}
          </div>
        )}

        {resentMessage && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800 dark:border-cyan-900/60 dark:bg-cyan-950/40 dark:text-cyan-200"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{resentMessage}</span>
          </div>
        )}

        <div className="space-y-2.5">
          <Button className="w-full" onClick={handleContinue}>
            Continue to Dashboard
          </Button>
          <Button
            variant="outline"
            className="w-full"
            disabled={resending}
            onClick={() => void handleResend()}
          >
            <RefreshCw className={`h-4 w-4 ${resending ? 'animate-spin' : ''}`} />
            <span>{resending ? 'Sending verification email...' : 'Resend verification email'}</span>
          </Button>
        </div>
      </div>
    </AuthShell>
  );
}
