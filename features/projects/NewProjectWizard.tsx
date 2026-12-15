'use client';

import { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import {
  ArrowLeft,
  Bot,
  Cpu,
  FileCode2,
  FileJson,
  Loader2,
  Radio,
  Upload,
} from 'lucide-react';
import { PROJECT_TEMPLATES, getTemplateById } from '@/config/templates';
import { BOARD_LABELS } from '@/config/app';
import { ProjectTemplateId, ProjectVisibility, TargetBoard } from '@/types';
import { createProjectSchema, parseImportedProjectJson } from '@/lib/validation';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useAuthStore } from '@/stores/useAuthStore';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';

const SAMPLE_IMPORT_JSON = JSON.stringify(
  {
    name: 'Imported Telemetry Relay',
    description: 'ESP32 serial monitor and relay driver imported from JSON archive.',
    board: TargetBoard.ESP32_DEVKIT,
    tags: ['Imported', 'ESP32'],
    files: [
      {
        name: 'main.cpp',
        language: 'cpp',
        content:
          '// Imported firmware archive\nvoid setup() {\n  Serial.begin(115200);\n}\nvoid loop() {}\n',
      },
    ],
  },
  null,
  2
);

const TEMPLATE_OPTIONS: {
  id: ProjectTemplateId;
  title: string;
  description: string;
  board: TargetBoard;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  {
    id: ProjectTemplateId.BLANK,
    title: 'Blank Project',
    description: 'Clean breadboard workspace and empty C++ scaffold.',
    board: TargetBoard.CUSTOM_GENERIC,
    icon: FileCode2,
  },
  {
    id: ProjectTemplateId.ARDUINO_STARTER,
    title: 'Arduino Starter',
    description: 'Arduino Uno R3 with D13 status LED and UART setup.',
    board: TargetBoard.ARDUINO_UNO,
    icon: Cpu,
  },
  {
    id: ProjectTemplateId.ESP32_STARTER,
    title: 'ESP32 Starter',
    description: 'ESP32 DevKit V1 wired to I2C OLED display scaffold.',
    board: TargetBoard.ESP32_DEVKIT,
    icon: Radio,
  },
  {
    id: ProjectTemplateId.ROBOTICS,
    title: 'Robotics Project',
    description: 'Differential rover with L298N motor driver and HC-SR04 sonar.',
    board: TargetBoard.ARDUINO_UNO,
    icon: Bot,
  },
  {
    id: ProjectTemplateId.SENSOR,
    title: 'Sensor Project',
    description: 'BME280 environmental station with ESP32 and OLED telemetry.',
    board: TargetBoard.ESP32_DEVKIT,
    icon: Cpu,
  },
  {
    id: ProjectTemplateId.IMPORT,
    title: 'Import Project',
    description: 'Validate and import an ORI V STUDIO JSON project archive.',
    board: TargetBoard.ARDUINO_UNO,
    icon: FileJson,
  },
];

export function NewProjectWizard() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialTemplateParam = searchParams.get('template') as ProjectTemplateId | null;

  const isValidInitial = TEMPLATE_OPTIONS.some((o) => o.id === initialTemplateParam);
  const initialTemplate = isValidInitial && initialTemplateParam
    ? initialTemplateParam
    : ProjectTemplateId.ARDUINO_STARTER;

  const createProject = useProjectsStore((state) => state.createProject);
  const importProject = useProjectsStore((state) => state.importProject);
  const user = useAuthStore((state) => state.user);

  const [selectedTemplate, setSelectedTemplate] = useState<ProjectTemplateId>(initialTemplate);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [board, setBoard] = useState<TargetBoard>(() => {
    const matched = TEMPLATE_OPTIONS.find((o) => o.id === initialTemplate);
    return matched?.board ?? TargetBoard.ARDUINO_UNO;
  });
  const [visibility, setVisibility] = useState<ProjectVisibility>(ProjectVisibility.PRIVATE);
  const [importJson, setImportJson] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  const handleSelectTemplate = (templateId: ProjectTemplateId) => {
    setSelectedTemplate(templateId);
    setErrors({});
    if (templateId !== ProjectTemplateId.IMPORT) {
      const tpl = getTemplateById(templateId);
      setBoard(tpl.board);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 200_000) {
      setErrors({ importJson: 'Selected file exceeds the 200 KB limit.' });
      return;
    }
    const text = await file.text();
    setImportJson(text);
    setErrors({});
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrors({});

    if (selectedTemplate === ProjectTemplateId.IMPORT) {
      const parsedImport = parseImportedProjectJson(importJson);
      if (!parsedImport.success) {
        setErrors({ importJson: parsedImport.error });
        return;
      }
      setSubmitting(true);
      try {
        const created = await importProject(parsedImport.data, user.id, user.name);
        router.push(`/studio/${created.id}`);
      } catch (err) {
        setErrors({
          form: err instanceof Error ? err.message : 'Unable to import project.',
        });
        setSubmitting(false);
      }
      return;
    }

    const parsed = createProjectSchema.safeParse({
      name,
      description,
      board,
      templateId: selectedTemplate,
      visibility,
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

    setSubmitting(true);
    try {
      const created = await createProject({
        name: parsed.data.name,
        description: parsed.data.description,
        board: parsed.data.board,
        templateId: parsed.data.templateId,
        visibility: parsed.data.visibility,
        ownerId: user.id,
        ownerName: user.name,
      });
      router.push(`/studio/${created.id}`);
    } catch (err) {
      setErrors({
        form: err instanceof Error ? err.message : 'Unable to create project.',
      });
      setSubmitting(false);
    }
  };

  const activeTemplateSpec =
    selectedTemplate === ProjectTemplateId.IMPORT
      ? null
      : PROJECT_TEMPLATES.find((t) => t.id === selectedTemplate) ?? null;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-6 dark:border-slate-800">
        <div>
          <Link
            href="/projects"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to My Projects</span>
          </Link>
          <h2 className="mt-2 font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white">
            Create New Project
          </h2>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Select a hardware starter template or import an existing JSON project archive.
          </p>
        </div>
      </div>

      {/* 6 Template Choices */}
      <section aria-labelledby="template-selection-heading">
        <h3
          id="template-selection-heading"
          className="text-xs font-semibold text-slate-700 dark:text-slate-300"
        >
          1. Choose Starting Point
        </h3>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {TEMPLATE_OPTIONS.map((option) => {
            const Icon = option.icon;
            const selected = selectedTemplate === option.id;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={selected}
                onClick={() => handleSelectTemplate(option.id)}
                className={`flex flex-col items-start rounded-lg border p-4 text-left transition-colors cursor-pointer ${
                  selected
                    ? 'border-blue-600 bg-blue-50/70 dark:border-cyan-400 dark:bg-blue-600/10'
                    : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-[#0D1526] dark:hover:border-slate-700'
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="font-display text-sm font-semibold text-slate-950 dark:text-white">
                    {option.title}
                  </span>
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      selected
                        ? 'text-blue-600 dark:text-cyan-400'
                        : 'text-slate-400 dark:text-slate-500'
                    }`}
                  />
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                  {option.description}
                </p>
              </button>
            );
          })}
        </div>
      </section>

      {/* Configuration Form */}
      <form
        onSubmit={handleCreateSubmit}
        noValidate
        className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]"
      >
        <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
          {selectedTemplate === ProjectTemplateId.IMPORT
            ? '2. Upload or Paste Project JSON'
            : '2. Project Details'}
        </h3>

        {selectedTemplate === ProjectTemplateId.IMPORT ? (
          <div className="mt-4 space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-md border border-slate-300 bg-slate-50 px-4 text-xs font-medium text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800">
                <Upload className="h-4 w-4" />
                <span>Choose .json file</span>
                <input
                  type="file"
                  accept="application/json,.json"
                  onChange={handleFileUpload}
                  className="sr-only"
                />
              </label>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setImportJson(SAMPLE_IMPORT_JSON);
                  setErrors({});
                }}
              >
                Load sample JSON structure
              </Button>
            </div>

            <div>
              <label
                htmlFor="import-json-input"
                className="block text-sm font-medium text-slate-800 dark:text-slate-200"
              >
                Project JSON Payload
              </label>
              <textarea
                id="import-json-input"
                rows={10}
                value={importJson}
                onChange={(e) => setImportJson(e.target.value)}
                placeholder='{"name": "My Project", "board": "esp32-devkit", "files": [{"name": "main.cpp", "language": "cpp", "content": "..."}]}'
                className="mt-1.5 block w-full rounded-md border border-slate-300 bg-white p-3 font-mono text-xs text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100"
              />
              {errors.importJson && (
                <p role="alert" className="mt-1.5 text-xs text-red-600 dark:text-red-400">
                  {errors.importJson}
                </p>
              )}
            </div>
          </div>
        ) : (
          <div className="mt-4 grid grid-cols-1 gap-5 md:grid-cols-2">
            <Input
              label="Project name"
              name="projectName"
              placeholder="e.g. Smart Irrigation ESP32 Controller"
              value={name}
              onChange={(e) => setName(e.target.value)}
              error={errors.name}
              required
            />

            <div className="space-y-1.5">
              <label
                htmlFor="target-board-select"
                className="block text-sm font-medium text-slate-800 dark:text-slate-200"
              >
                Target hardware board
              </label>
              <select
                id="target-board-select"
                value={board}
                onChange={(e) => setBoard(e.target.value as TargetBoard)}
                className="block h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 dark:border-slate-700 dark:bg-[#0B1221] dark:text-slate-100"
              >
                {Object.entries(BOARD_LABELS).map(([val, label]) => (
                  <option key={val} value={val}>
                    {label}
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-2 space-y-1.5">
              <label
                htmlFor="project-description"
                className="block text-sm font-medium text-slate-800 dark:text-slate-200"
              >
                Description
              </label>
              <textarea
                id="project-description"
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={activeTemplateSpec?.subtitle || 'Describe your hardware objective and connected peripherals.'}
                className="block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 dark:border-slate-700 dark:bg-[#0B1221] dark:text-slate-100"
              />
              {errors.description && (
                <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                  {errors.description}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="project-visibility"
                className="block text-sm font-medium text-slate-800 dark:text-slate-200"
              >
                Visibility
              </label>
              <select
                id="project-visibility"
                value={visibility}
                onChange={(e) => setVisibility(e.target.value as ProjectVisibility)}
                className="block h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 dark:border-slate-700 dark:bg-[#0B1221] dark:text-slate-100"
              >
                <option value={ProjectVisibility.PRIVATE}>Private (Workspace only)</option>
                <option value={ProjectVisibility.UNLISTED}>Unlisted (Direct link)</option>
                <option value={ProjectVisibility.PUBLIC}>Public (Community catalog)</option>
              </select>
            </div>

            {activeTemplateSpec && (
              <div className="rounded-md border border-slate-200 bg-slate-50 p-3.5 text-xs dark:border-slate-800 dark:bg-[#09101E]">
                <p className="font-semibold text-slate-900 dark:text-slate-100">
                  Template scaffold contents
                </p>
                <p className="mt-1 text-slate-600 dark:text-slate-400">
                  Starter file: <code className="font-mono">{activeTemplateSpec.defaultFileName}</code> ·{' '}
                  {activeTemplateSpec.defaultNodes.length} pre-staged hardware blocks ·{' '}
                  {activeTemplateSpec.defaultWires.length} reference connections.
                </p>
              </div>
            )}
          </div>
        )}

        {errors.form && (
          <div
            role="alert"
            className="mt-4 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
          >
            {errors.form}
          </div>
        )}

        <div className="mt-6 flex flex-wrap items-center justify-end gap-3 border-t border-slate-200 pt-5 dark:border-slate-800">
          <Link
            href="/projects"
            className="inline-flex h-10 items-center rounded-md px-4 text-sm font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            Cancel
          </Link>
          <Button type="submit" disabled={submitting}>
            {submitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Creating workspace...</span>
              </>
            ) : selectedTemplate === ProjectTemplateId.IMPORT ? (
              <span>Validate &amp; Import Project</span>
            ) : (
              <span>Create &amp; Open Studio</span>
            )}
          </Button>
        </div>
      </form>
    </div>
  );
}
