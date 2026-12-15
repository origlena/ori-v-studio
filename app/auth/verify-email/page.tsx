import { Suspense } from 'react';
import { VerifyEmailView } from '@/features/auth/VerifyEmailView';

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[#080E1A]" />}>
      <VerifyEmailView />
    </Suspense>
  );
}
