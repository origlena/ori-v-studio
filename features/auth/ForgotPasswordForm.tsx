'use client';

import { useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { AuthShell } from './AuthShell';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { forgotPasswordSchema } from '@/lib/validation';
import { requestPasswordReset } from '@/services/auth.service';

export function ForgotPasswordForm() {
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [submitting, setSubmitting] = useState(false);
  const [resultMessage, setResultMessage] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(undefined);
    setResultMessage(null);

    const parsed = forgotPasswordSchema.safeParse({ email });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Enter a valid email address.');
      return;
    }

    setSubmitting(true);
    try {
      const response = await requestPasswordReset(parsed.data.email);
      if (response.error) {
        setError(response.error);
      } else {
        setResultMessage(
          response.message ?? `Password reset link sent to ${parsed.data.email}.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send recovery email.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthShell
      title="Reset your password"
      subtitle="Enter your account email to receive a Firebase password reset link."
      footer={
        <Link
          href="/auth/login"
          className="font-semibold text-blue-700 hover:underline dark:text-cyan-400"
        >
          Return to sign in
        </Link>
      }
    >
      {resultMessage ? (
        <div className="space-y-4">
          <div className="flex items-start gap-3 rounded-md border border-emerald-300 bg-emerald-50 p-4 text-sm text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <div>
              <p className="font-semibold">Recovery request processed</p>
              <p className="mt-1 text-xs leading-relaxed">{resultMessage}</p>
            </div>
          </div>
          <Button
            variant="outline"
            className="w-full"
            onClick={() => {
              setResultMessage(null);
              setEmail('');
            }}
          >
            Send to a different email
          </Button>
        </div>
      ) : (
        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          <Input
            label="Email address"
            type="email"
            name="email"
            autoComplete="email"
            placeholder="engineer@university.edu"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            error={error}
            required
          />
          <Button type="submit" className="w-full" disabled={submitting}>
            {submitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Processing request...</span>
              </>
            ) : (
              <span>Send Recovery Link</span>
            )}
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
