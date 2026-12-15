import { Suspense } from 'react';
import { NewProjectWizard } from '@/features/projects/NewProjectWizard';

export default function NewProjectPage() {
  return (
    <Suspense fallback={<div className="h-64 animate-pulse rounded-lg bg-slate-200 dark:bg-slate-900" />}>
      <NewProjectWizard />
    </Suspense>
  );
}
