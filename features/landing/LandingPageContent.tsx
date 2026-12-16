'use client';

import { useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import {
  ArrowRight,
  Check,
  Code2,
  Cpu,
  Layers,
  Terminal,
} from 'lucide-react';
import { motion } from 'motion/react';
import {
  APP_CONFIG,
  BOARD_SHORT_LABELS,
  PRICING_TIERS,
  SUPPORTED_HARDWARE_SPECS,
} from '@/config/app';
import { COMMUNITY_SHOWCASE_PROJECTS, HARDWARE_COMPONENT_CATALOG } from '@/config/templates';
import { LandingHeader } from './LandingHeader';
import { ThemeToggle } from '@/components/layout/ThemeToggle';
import { PWAInstallButton } from '@/components/layout/PWAInstallButton';

type PreviewTab = 'circuit' | 'code' | 'library';

export function LandingPageContent() {
  const [previewTab, setPreviewTab] = useState<PreviewTab>('circuit');

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900 dark:bg-[#080E1A] dark:text-slate-100">
      <LandingHeader />

      <main>
        {/* 1. Hero Section */}
        <section className="border-b border-slate-200 dark:border-slate-800/80">
          <div className="mx-auto max-w-[1200px] px-4 py-14 sm:px-6 sm:py-20 lg:px-8 lg:py-24">
            <div className="grid grid-cols-1 items-stretch gap-10 lg:grid-cols-12 lg:gap-12">
              <motion.div
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
                className="flex flex-col justify-between lg:col-span-6"
              >
                <div>
                  <p className="text-xs font-medium tracking-wide text-blue-700 dark:text-cyan-400">
                    Electronics · Robotics · IoT Development Platform
                  </p>
                  <h1
                    className="mt-4 font-display font-bold tracking-tight text-slate-950 dark:text-white"
                    style={{
                      fontSize: 'clamp(2.25rem, 4vw, 3.6rem)',
                      lineHeight: 1.08,
                      textWrap: 'balance',
                    }}
                  >
                    Design. Code. Simulate. Build.
                  </h1>
                  <p className="mt-5 max-w-xl text-base leading-relaxed text-slate-600 dark:text-slate-300">
                    ORI V STUDIO unites interactive PCB circuit design, Monaco C++ firmware editing,
                    real ATmega instruction-level AVR simulation, and user-managed Local Runtime
                    compilation in one production engineering workspace.
                  </p>

                  <div className="mt-8 flex flex-wrap items-center gap-4">
                    <Link
                      href="/dashboard"
                      className="inline-flex h-11 items-center gap-2 rounded-md bg-blue-600 px-5 text-sm font-semibold text-white transition-colors hover:bg-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 whitespace-nowrap shrink-0"
                    >
                      <span>Start Building</span>
                      <ArrowRight className="h-4 w-4" />
                    </Link>
                    <Link
                      href="/auth/login"
                      className="inline-flex h-11 items-center justify-center rounded-md border border-slate-300 bg-white px-4 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-[#0F172A] dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                    >
                      Sign In
                    </Link>
                    <Link
                      href="/studio/demo-uno-heartbeat"
                      className="text-sm font-medium text-slate-600 underline-offset-4 hover:text-slate-950 hover:underline dark:text-slate-300 dark:hover:text-white whitespace-nowrap shrink-0"
                    >
                      Launch Live AVR Demo
                    </Link>
                  </div>
                </div>

                <div className="mt-10 grid grid-cols-3 gap-4 sm:gap-6 border-t border-slate-200 pt-6 dark:border-slate-800">
                  <div>
                    <p className="font-mono text-lg sm:text-xl font-semibold tabular-nums text-slate-950 dark:text-white">
                      6 Boards
                    </p>
                    <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                      Uno, Mega, Nano, ESP32, ESP8266, Pico
                    </p>
                  </div>
                  <div>
                    <p className="font-mono text-lg sm:text-xl font-semibold tabular-nums text-slate-950 dark:text-white">
                      AVR CPU
                    </p>
                    <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                      Real avr8js GPIO, PWM, ADC, UART, I2C
                    </p>
                  </div>
                  <div>
                    <p className="font-mono text-lg sm:text-xl font-semibold tabular-nums text-slate-950 dark:text-white">
                      Local CLI
                    </p>
                    <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                      Loopback Companion &amp; Dependency Hub
                    </p>
                  </div>
                </div>
              </motion.div>

              <motion.div
                initial={{ opacity: 0, y: 14 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.4, delay: 0.08, ease: [0.16, 1, 0.3, 1] }}
                className="lg:col-span-6"
              >
                <div className="relative h-full min-h-[280px] overflow-hidden rounded-lg border border-slate-200 bg-[#0B1221] dark:border-slate-800">
                  <Image
                    src="/images/hero-hardware-bench.jpg"
                    alt="Microcontroller development board with OLED display and routed jumper wires on an engineering desk"
                    fill
                    priority
                    referrerPolicy="no-referrer"
                    className="object-cover"
                    sizes="(max-width: 1024px) 100vw, 50vw"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-[#080E1A]/90 via-[#080E1A]/20 to-transparent" />
                  <div className="absolute bottom-0 left-0 right-0 p-5">
                    <p className="text-xs font-medium text-cyan-300">
                      Unified Browser Lab Environment
                    </p>
                    <p className="mt-1 text-sm text-slate-100">
                      Prototype ESP32 and Arduino architectures before touching a soldering iron.
                    </p>
                  </div>
                </div>
              </motion.div>
            </div>
          </div>
        </section>

        {/* 2. Interactive Product Preview */}
        <section className="border-b border-slate-200 bg-white py-16 dark:border-slate-800/80 dark:bg-[#0B1221] sm:py-20">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
            <div className="flex flex-col justify-between gap-6 md:flex-row md:items-end">
              <div>
                <h2
                  className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-3xl"
                  style={{ textWrap: 'balance' }}
                >
                  Inside the ORI V Studio Workspace
                </h2>
                <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Inspect each core panel of the resizable browser IDE shell—designed so schematics,
                  firmware, and console output remain visible together.
                </p>
              </div>

              <div
                role="tablist"
                aria-label="Workspace preview modes"
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-100 p-1 dark:border-slate-800 dark:bg-[#080E1A]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={previewTab === 'circuit'}
                  onClick={() => setPreviewTab('circuit')}
                  className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    previewTab === 'circuit'
                      ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-800 dark:text-white'
                      : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  Circuit Canvas
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={previewTab === 'code'}
                  onClick={() => setPreviewTab('code')}
                  className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    previewTab === 'code'
                      ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-800 dark:text-white'
                      : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  Monaco Code Editor
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={previewTab === 'library'}
                  onClick={() => setPreviewTab('library')}
                  className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    previewTab === 'library'
                      ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-800 dark:text-white'
                      : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  Component Library
                </button>
              </div>
            </div>

            <div className="mt-8 overflow-hidden rounded-lg border border-slate-200 bg-[#080E1A] text-slate-100 dark:border-slate-800">
              {/* IDE Window Bar */}
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 bg-[#0D1526] px-4 py-2.5 text-xs">
                <div className="flex items-center gap-3 text-slate-300">
                  <span className="font-mono font-semibold text-white">
                    ESP32 Environmental Telemetry Node
                  </span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span className="text-slate-400">ESP32 DevKit V1</span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span className="text-cyan-400">Live Studio IDE</span>
                </div>
                <Link
                  href="/studio/demo-esp32-env-node"
                  className="inline-flex items-center gap-1.5 font-medium text-cyan-400 hover:text-cyan-300 whitespace-nowrap shrink-0"
                >
                  <span>Open interactive workspace</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </div>

              <div className="grid grid-cols-1 divide-y divide-slate-800 lg:grid-cols-12 lg:divide-x lg:divide-y-0">
                {/* Main Preview Surface */}
                <div className="lg:col-span-8">
                  {previewTab === 'circuit' && (
                    <div className="circuit-grid-dark relative min-h-[300px] p-6">
                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                        <div className="rounded-md border border-blue-500/50 bg-[#0F172A] p-4">
                          <p className="text-[11px] font-medium text-cyan-400">Microcontroller</p>
                          <p className="mt-1 font-mono text-sm font-semibold text-white">
                            ESP32 DevKit V1
                          </p>
                          <p className="mt-3 font-mono text-[11px] text-slate-400">
                            3V3 · GND · GPIO21/SDA · GPIO22/SCL
                          </p>
                        </div>
                        <div className="rounded-md border border-slate-700 bg-[#0F172A] p-4">
                          <p className="text-[11px] font-medium text-slate-400">Sensor · I2C 0x76</p>
                          <p className="mt-1 font-mono text-sm font-semibold text-white">
                            BME280 Module
                          </p>
                          <p className="mt-3 font-mono text-[11px] text-slate-400">
                            VIN · GND · SCL · SDA
                          </p>
                        </div>
                        <div className="rounded-md border border-slate-700 bg-[#0F172A] p-4">
                          <p className="text-[11px] font-medium text-slate-400">Display · I2C 0x3C</p>
                          <p className="mt-1 font-mono text-sm font-semibold text-white">
                            SSD1306 OLED
                          </p>
                          <p className="mt-3 font-mono text-[11px] text-slate-400">
                            VCC · GND · SCL · SDA
                          </p>
                        </div>
                      </div>
                      <p className="mt-6 text-xs text-slate-400">
                        24px snap grid · Drag component blocks, rotate orientation, and inspect pin definitions directly in the Studio shell.
                      </p>
                    </div>
                  )}

                  {previewTab === 'code' && (
                    <div className="min-h-[300px] bg-[#090F1D] p-5 font-mono text-xs leading-6 text-slate-200 overflow-x-auto">
                      <pre>{`// env_telemetry.cpp — ESP32 DevKit V1
#include <Arduino.h>
#include <Wire.h>

constexpr uint8_t I2C_SDA = 21;
constexpr uint8_t I2C_SCL = 22;

void setup() {
  Serial.begin(115200);
  Wire.begin(I2C_SDA, I2C_SCL);
  Serial.println("Environmental station scaffold ready.");
}

void loop() {
  // Polls I2C 0x76 BME280 environment registers
  delay(2000);
}`}</pre>
                    </div>
                  )}

                  {previewTab === 'library' && (
                    <div className="min-h-[300px] bg-[#0B1221] p-5">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        {HARDWARE_COMPONENT_CATALOG.slice(0, 6).map((comp) => (
                          <div
                            key={comp.id}
                            className="rounded-md border border-slate-800 bg-[#0F172A] p-3.5"
                          >
                            <p className="text-sm font-semibold text-white">{comp.name}</p>
                            <p className="mt-1 text-xs text-slate-400">
                              {comp.category} · {comp.voltage} · {comp.interfaceType}
                            </p>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Right Column Context Summary */}
                <div className="flex flex-col justify-between bg-[#0D1526] p-5 lg:col-span-4">
                  <div className="space-y-4">
                    <h3 className="font-display text-base font-semibold text-white">
                      Built for Real Workflows
                    </h3>
                    <ul className="space-y-3 text-xs leading-relaxed text-slate-300">
                      <li className="flex items-start gap-2.5">
                        <Layers className="mt-0.5 h-4 w-4 shrink-0 text-cyan-400" />
                        <span>Resizable sidebars and console drawers with touch-friendly mobile panel tabs.</span>
                      </li>
                      <li className="flex items-start gap-2.5">
                        <Code2 className="mt-0.5 h-4 w-4 shrink-0 text-cyan-400" />
                        <span>Monaco Editor integration point configured for C++, Arduino sketches, and JSON circuit manifests.</span>
                      </li>
                      <li className="flex items-start gap-2.5">
                        <Terminal className="mt-0.5 h-4 w-4 shrink-0 text-cyan-400" />
                        <span>Real AVR instruction-level simulation, USART0 Serial Monitor, GPIO telemetry, and Local Runtime diagnostics.</span>
                      </li>
                    </ul>
                  </div>
                  <div className="mt-6 border-t border-slate-800 pt-4">
                    <Link
                      href="/projects/new"
                      className="inline-flex h-9 w-full items-center justify-center rounded-md bg-blue-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-blue-500"
                    >
                      Create a Project from Template
                    </Link>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* 3. Features (Asymmetric Bento Layout) */}
        <section id="features" className="border-b border-slate-200 py-16 dark:border-slate-800/80 sm:py-20">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
            <div className="max-w-2xl">
              <h2
                className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-3xl"
                style={{ textWrap: 'balance' }}
              >
                Engineered for Hardware Prototyping and Classroom Scale
              </h2>
              <p className="mt-2.5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                Every subsystem is separated cleanly so circuit editing, firmware tooling, and cloud
                persistence evolve without rewriting the workspace shell.
              </p>
            </div>

            <div className="mt-10 grid grid-cols-1 gap-5 md:grid-cols-3">
              <div className="rounded-lg border border-slate-200 bg-white p-6 md:col-span-2 dark:border-slate-800 dark:bg-[#0D1526]">
                <p className="text-xs font-medium text-blue-700 dark:text-cyan-400">
                  01. Browser IDE Architecture
                </p>
                <h3 className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
                  Circuit Staging, Monaco Editor, and Diagnostics in One Shell
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Place microcontrollers, sensors, and motor drivers on a snapped engineering grid
                  while editing C++ or MicroPython firmware side by side. Resize panels to fit
                  ultrawide monitors or switch to dedicated panel tabs on tablets and phones.
                </p>
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]">
                <p className="text-xs font-medium text-blue-700 dark:text-cyan-400">
                  02. Firebase Backend Ready
                </p>
                <h3 className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
                  Zero-Trust Auth &amp; Firestore Rules
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Modular Firebase Auth, Firestore, and Storage adapters enforce owner-scoped
                  security rules in production and fall back cleanly to Demo Mode locally.
                </p>
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#0D1526]">
                <p className="text-xs font-medium text-blue-700 dark:text-cyan-400">
                  03. Starter Templates &amp; JSON Import
                </p>
                <h3 className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
                  Start From Verified Hardware Scaffolds
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Launch Arduino Uno, ESP32, Robotics, or Sensor stations in seconds, or import
                  schema-validated JSON archives directly into your workspace.
                </p>
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-6 md:col-span-2 dark:border-slate-800 dark:bg-[#0D1526]">
                <p className="text-xs font-medium text-blue-700 dark:text-cyan-400">
                  04. Learning Hub &amp; Classroom Workflows
                </p>
                <h3 className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
                  Built for University Labs and Self-Guided Makers
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Pair structured electronics tracks with cohort assignment dashboards, searchable
                  component datasheets, and installable PWA access so students can open labs from
                  any classroom machine without local toolchain setup.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* 4. Supported Hardware */}
        <section id="hardware" className="border-b border-slate-200 bg-white py-16 dark:border-slate-800/80 dark:bg-[#0B1221] sm:py-20">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
            <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
              <div>
                <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-3xl">
                  Supported Hardware Architecture
                </h2>
                <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
                  Verified pin definitions, electrical DRC rules, Local Runtime FQBN targets, and AVR simulation support.
                </p>
              </div>
              <Link
                href="/components"
                className="inline-flex items-center gap-1.5 text-sm font-medium text-blue-700 hover:underline dark:text-cyan-400 whitespace-nowrap shrink-0"
              >
                <span>Browse full component library</span>
                <ArrowRight className="h-4 w-4" />
              </Link>
            </div>

            <div className="mt-8 overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
              <table className="w-full min-w-[680px] border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600 dark:border-slate-800 dark:bg-[#0F172A] dark:text-slate-400">
                    <th className="px-5 py-3.5">Target Board</th>
                    <th className="px-5 py-3.5">Processor &amp; Clock</th>
                    <th className="px-5 py-3.5">Peripherals &amp; Buses</th>
                    <th className="px-5 py-3.5">Simulation &amp; Toolchain</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {SUPPORTED_HARDWARE_SPECS.map((item) => (
                    <tr
                      key={item.name}
                      className="bg-white transition-colors hover:bg-slate-50/80 dark:bg-[#0B1221] dark:hover:bg-[#0F172A]/80"
                    >
                      <td className="px-5 py-4 font-display font-semibold text-slate-950 dark:text-white">
                        {item.name}
                      </td>
                      <td className="px-5 py-4 font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {item.mcu}
                      </td>
                      <td className="px-5 py-4 text-xs text-slate-600 dark:text-slate-300">
                        {item.io}
                      </td>
                      <td className="px-5 py-4 text-xs text-slate-600 dark:text-slate-400">
                        {item.status}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {/* 5. How It Works */}
        <section id="workflow" className="border-b border-slate-200 py-16 dark:border-slate-800/80 sm:py-20">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
            <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-3xl">
              How It Works
            </h2>
            <div className="mt-10 grid grid-cols-1 gap-8 md:grid-cols-3">
              <div className="border-t border-slate-300 pt-5 dark:border-slate-700">
                <p className="font-mono text-xs font-semibold text-blue-700 dark:text-cyan-400">
                  01. Select Hardware
                </p>
                <h3 className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
                  Initialize from a Board Template
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Pick Blank, Arduino Starter, ESP32 Starter, Robotics, or Sensor templates—or
                  import a structured JSON project bundle.
                </p>
              </div>
              <div className="border-t border-slate-300 pt-5 dark:border-slate-700">
                <p className="font-mono text-xs font-semibold text-blue-700 dark:text-cyan-400">
                  02. Design &amp; Code
                </p>
                <h3 className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
                  Stage Circuits Beside Firmware
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Add components from the searchable library onto the canvas and author C++ or
                  MicroPython routines in the integrated Monaco editor.
                </p>
              </div>
              <div className="border-t border-slate-300 pt-5 dark:border-slate-700">
                <p className="font-mono text-xs font-semibold text-blue-700 dark:text-cyan-400">
                  03. Sync &amp; Share
                </p>
                <h3 className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
                  Persist to Cloud Firestore
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Save project snapshots, export portable JSON schematics, and publish hardware
                  blueprints for classrooms or the community catalog.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* 6. Community Preview */}
        <section id="community" className="border-b border-slate-200 bg-white py-16 dark:border-slate-800/80 dark:bg-[#0B1221] sm:py-20">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
            <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
              <div>
                <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-3xl">
                  Community Blueprints
                </h2>
                <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
                  Reference robotics and IoT starter architectures ready to inspect or clone into
                  your workspace.
                </p>
              </div>
              <Link
                href="/explore"
                className="inline-flex items-center gap-1.5 text-sm font-medium text-blue-700 hover:underline dark:text-cyan-400 whitespace-nowrap shrink-0"
              >
                <span>Explore all community projects</span>
                <ArrowRight className="h-4 w-4" />
              </Link>
            </div>

            <div className="mt-8 grid grid-cols-1 gap-6 md:grid-cols-2">
              {COMMUNITY_SHOWCASE_PROJECTS.slice(0, 2).map((item) => (
                <article
                  key={item.id}
                  className="overflow-hidden rounded-lg border border-slate-200 bg-[#F8FAFC] dark:border-slate-800 dark:bg-[#0D1526]"
                >
                  {item.image && (
                    <div className="relative aspect-[16/9] w-full overflow-hidden bg-slate-900">
                      <Image
                        src={item.image}
                        alt={item.title}
                        fill
                        referrerPolicy="no-referrer"
                        className="object-cover"
                        sizes="(max-width: 768px) 100vw, 50vw"
                      />
                    </div>
                  )}
                  <div className="p-6">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                      <span>{item.category}</span>
                      <span aria-hidden="true">·</span>
                      <span>{BOARD_SHORT_LABELS[item.board]}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{item.forks} clones</span>
                    </div>
                    <h3 className="mt-2 font-display text-lg font-semibold text-slate-950 dark:text-white">
                      {item.title}
                    </h3>
                    <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                      {item.description}
                    </p>
                    <div className="mt-4 flex items-center justify-between border-t border-slate-200 pt-4 text-xs dark:border-slate-800">
                      <span className="text-slate-600 dark:text-slate-400">
                        {item.author} · {item.organization}
                      </span>
                      <Link
                        href="/explore"
                        className="font-semibold text-blue-700 hover:underline dark:text-cyan-400"
                      >
                        Inspect blueprint
                      </Link>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* 7. Pricing */}
        <section id="pricing" className="border-b border-slate-200 py-16 dark:border-slate-800/80 sm:py-20">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
            <div className="max-w-2xl">
              <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-3xl">
                Transparent Plans for Makers, Teams, and Labs
              </h2>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
                Start free in the cloud and Local Runtime workspace with transparent limits.
              </p>
            </div>

            <div className="mt-10 grid grid-cols-1 gap-6 lg:grid-cols-3">
              {PRICING_TIERS.map((tier) => (
                <div
                  key={tier.id}
                  className={`flex flex-col justify-between rounded-lg border p-6 ${
                    tier.highlighted
                      ? 'border-blue-600 bg-white dark:border-cyan-500/70 dark:bg-[#0F172A]'
                      : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-[#0D1526]'
                  }`}
                >
                  <div>
                    <p className="text-xs font-medium text-blue-700 dark:text-cyan-400">
                      {tier.audience}
                    </p>
                    <h3 className="mt-1.5 font-display text-lg font-bold text-slate-950 dark:text-white">
                      {tier.name}
                    </h3>
                    <div className="mt-4 flex items-baseline gap-1.5">
                      <span className="font-mono text-3xl font-bold tabular-nums text-slate-950 dark:text-white">
                        {tier.price}
                      </span>
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        / {tier.cadence}
                      </span>
                    </div>
                    <ul className="mt-6 space-y-2.5 border-t border-slate-200 pt-5 text-sm text-slate-700 dark:border-slate-800 dark:text-slate-300">
                      {tier.limits.map((limit) => (
                        <li key={limit} className="flex items-start gap-2.5">
                          <Check className="mt-0.5 h-4 w-4 shrink-0 text-blue-600 dark:text-cyan-400" />
                          <span>{limit}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <Link
                    href={tier.ctaHref}
                    className={`mt-8 inline-flex h-10 w-full items-center justify-center rounded-md px-4 text-sm font-semibold transition-colors ${
                      tier.highlighted
                        ? 'bg-blue-600 text-white hover:bg-blue-500'
                        : 'border border-slate-300 bg-slate-50 text-slate-900 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {tier.cta}
                  </Link>
                </div>
              ))}
            </div>
          </div>
        </section>
      </main>

      {/* 8. Footer */}
      <footer className="bg-white py-12 dark:bg-[#070C17]">
        <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 gap-8 md:grid-cols-4">
            <div className="md:col-span-2">
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-blue-600 dark:text-cyan-400" />
                <span className="font-display text-sm font-bold tracking-tight text-slate-950 dark:text-white">
                  {APP_CONFIG.name}
                </span>
              </div>
              <p className="mt-2 max-w-sm text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                {APP_CONFIG.tagline} A modular browser platform for Electronics, Robotics, and IoT
                engineering workflows.
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <ThemeToggle showLabel />
                <PWAInstallButton compact />
              </div>
            </div>

            <div>
              <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-200">Platform</h3>
              <ul className="mt-3 space-y-2 text-xs text-slate-600 dark:text-slate-400">
                <li>
                  <Link href="/dashboard" className="hover:text-slate-950 dark:hover:text-white">
                    Dashboard
                  </Link>
                </li>
                <li>
                  <Link href="/projects/new" className="hover:text-slate-950 dark:hover:text-white">
                    New Project
                  </Link>
                </li>
                <li>
                  <Link href="/components" className="hover:text-slate-950 dark:hover:text-white">
                    Component Library
                  </Link>
                </li>
                <li>
                  <Link href="/learn" className="hover:text-slate-950 dark:hover:text-white">
                    Learning Hub
                  </Link>
                </li>
              </ul>
            </div>

            <div>
              <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-200">Account</h3>
              <ul className="mt-3 space-y-2 text-xs text-slate-600 dark:text-slate-400">
                <li>
                  <Link href="/auth/login" className="hover:text-slate-950 dark:hover:text-white">
                    Sign In
                  </Link>
                </li>
                <li>
                  <Link href="/auth/signup" className="hover:text-slate-950 dark:hover:text-white">
                    Create Account
                  </Link>
                </li>
                <li>
                  <Link href="/classroom" className="hover:text-slate-950 dark:hover:text-white">
                    Classroom Labs
                  </Link>
                </li>
                <li>
                  <Link href="/settings" className="hover:text-slate-950 dark:hover:text-white">
                    Settings
                  </Link>
                </li>
              </ul>
            </div>
          </div>

          <div className="mt-10 flex flex-col items-start justify-between gap-2 border-t border-slate-200 pt-6 text-xs text-slate-500 sm:flex-row sm:items-center dark:border-slate-800 dark:text-slate-400">
            <p>© {new Date().getFullYear()} ORI V STUDIO. Browser Hardware &amp; Firmware Engineering Platform.</p>
            <p>ORI V Local Runtime · AVR8js · Dependency Center</p>
          </div>
        </div>
      </footer>
    </div>
  );
}
