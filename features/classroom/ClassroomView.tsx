'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { GraduationCap, Plus, Users } from 'lucide-react';
import { CLASSROOM_COHORTS } from '@/config/templates';
import { BOARD_SHORT_LABELS } from '@/config/app';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { useAuthStore } from '@/stores/useAuthStore';
import { fetchUserClassrooms } from '@/services/classroom.service';

export function ClassroomView() {
  const userId = useAuthStore((state) => state.user.id);
  const isDemoUser = useAuthStore((state) => state.user.isDemoUser);

  const [cohorts, setCohorts] = useState(CLASSROOM_COHORTS);
  const [joinCode, setJoinCode] = useState('');
  const [joinError, setJoinError] = useState<string | undefined>();
  const [joinFeedback, setJoinFeedback] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void fetchUserClassrooms(userId, isDemoUser).then((res) => {
      if (active && res.cohorts.length > 0) {
        setCohorts(res.cohorts);
      }
    });
    return () => {
      active = false;
    };
  }, [userId, isDemoUser]);

  const handleJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setJoinError(undefined);
    setJoinFeedback(null);

    const code = joinCode.trim().toUpperCase();
    if (code.length < 4) {
      setJoinError('Enter a valid course invite code (minimum 4 characters, e.g. EE-204).');
      return;
    }

    const exists = cohorts.some((c) => c.courseCode.toUpperCase() === code);
    if (exists) {
      setJoinFeedback(`You are already enrolled in ${code}.`);
      setJoinCode('');
      return;
    }

    setCohorts((prev) => [
      {
        id: `cohort-${Date.now()}`,
        name: `Joined Hardware Lab (${code})`,
        courseCode: code,
        instructor: 'Lab Coordinator',
        term: 'Fall 2026',
        studentCount: 18,
        activeLab: 'Starter Lab: Microcontroller Bring-Up',
        nextDeadline: 'Dec 28, 2026',
        board: prev[0].board,
      },
      ...prev,
    ]);
    setJoinFeedback(`Joined lab cohort ${code} in Demo Mode.`);
    setJoinCode('');
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white">
            Classroom Labs
          </h2>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Manage engineering course cohorts, starter lab templates, and upcoming assignment
            schedules.
          </p>
        </div>
        <Link
          href="/projects/new"
          className="inline-flex h-10 items-center gap-2 rounded-md bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-500 whitespace-nowrap shrink-0"
        >
          <Plus className="h-4 w-4" />
          <span>Create Lab Starter</span>
        </Link>
      </div>

      {/* Join Cohort Bar */}
      <form
        onSubmit={handleJoinSubmit}
        noValidate
        className="flex flex-col gap-3 rounded-lg border border-slate-200 bg-white p-5 sm:flex-row sm:items-end dark:border-slate-800 dark:bg-[#0D1526]"
      >
        <div className="flex-1">
          <Input
            label="Join a classroom cohort"
            placeholder="Enter course code (e.g. ROB-101)"
            value={joinCode}
            onChange={(e) => setJoinCode(e.target.value)}
            error={joinError}
          />
        </div>
        <Button type="submit">Join Cohort</Button>
      </form>

      {joinFeedback && (
        <div
          role="status"
          className="rounded-md border border-blue-200 bg-blue-50 px-4 py-2.5 text-xs text-blue-800 dark:border-cyan-900/60 dark:bg-cyan-950/40 dark:text-cyan-200"
        >
          {joinFeedback}
        </div>
      )}

      {/* Cohorts Grid */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {cohorts.map((cohort) => (
          <article
            key={cohort.id}
            className="flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]"
          >
            <div>
              <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                <span className="font-mono font-semibold text-blue-700 dark:text-cyan-400">
                  {cohort.courseCode} · {cohort.term}
                </span>
                <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                  <Users className="h-3.5 w-3.5" />
                  {cohort.studentCount} students
                </span>
              </div>
              <h3 className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
                {cohort.name}
              </h3>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                Instructor: {cohort.instructor} · Target board: {BOARD_SHORT_LABELS[cohort.board]}
              </p>

              <div className="mt-4 border-t border-slate-100 pt-4 text-xs dark:border-slate-800">
                <p className="font-semibold text-slate-900 dark:text-slate-100">
                  Active Assignment
                </p>
                <p className="mt-1 text-slate-600 dark:text-slate-300">{cohort.activeLab}</p>
                <p className="mt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                  Due {cohort.nextDeadline}
                </p>
              </div>
            </div>

            <div className="mt-5 flex items-center justify-between border-t border-slate-100 pt-4 dark:border-slate-800">
              <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                <GraduationCap className="h-4 w-4" />
                Portable .ori.json &amp; .hex lab workflow
              </span>
              <Link
                href="/projects/new?template=sensor"
                className="text-xs font-semibold text-blue-700 hover:underline dark:text-cyan-400"
              >
                Open starter lab
              </Link>
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}
