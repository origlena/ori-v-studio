# ORI V STUDIO

**Build. Code. Connect. Simulate.**

ORI V STUDIO is a browser-based Electronics, Robotics, and IoT development platform. This repository implements **Sprint 01 — Application Foundation & Firebase Backend Architecture**: a modular Next.js 15 App Router foundation, responsive IDE workspace shell, Firebase Authentication, Cloud Firestore, Firebase Storage, security rules, Monaco Editor integration, Zustand state management, and PWA readiness.

> **Sprint 01 Scope Notice:** The Studio IDE shell includes the Component Library, Circuit Canvas Staging, Monaco Code Editor, and Simulation Console. Live microcontroller firmware compilation and circuit simulation engines are scheduled for Sprint 02 and are intentionally not faked.

## Tech Stack

- **Framework:** Next.js 15 (App Router) + React 19 + TypeScript
- **Styling:** Tailwind CSS v4 (Dark Navy engineering theme default + Clean Light mode)
- **State Management:** Zustand (`stores/`)
- **Code Editor:** Monaco Editor (`@monaco-editor/react`)
- **Validation:** Zod (`lib/validation.ts`)
- **Backend Platform:** Firebase (Authentication, Cloud Firestore, Cloud Storage, Admin SDK, App Check hook)
- **PWA:** Web App Manifest (`public/manifest.json`), service worker (`public/sw.js`), and install prompt

## Project Structure

```text
ori-v-studio/
├── app/                      # Next.js App Router pages and protected server API routes
│   ├── api/
│   │   ├── auth/session/     # Server-side Firebase token verification & HTTP-only cookie session
│   │   ├── projects/         # Protected project list, creation, and owner-scoped CRUD APIs
│   │   ├── profile/          # Protected profile GET/PATCH enforcing privilege immutability
│   │   └── classroom/        # Protected classroom membership & teacher-gated creation API
│   ├── auth/                 # Login, Signup, Forgot Password, Email Verification
│   ├── dashboard/            # Engineering workspace dashboard
│   ├── projects/             # My Projects + New Project wizard (6 templates + JSON import)
│   ├── studio/[projectId]/   # Resizable browser IDE shell
│   ├── explore/              # Community blueprints discovery
│   ├── components/           # Searchable hardware component catalog
│   ├── learn/                # Learning Hub curriculum
│   ├── classroom/            # Classroom cohorts & labs
│   └── settings/             # Profile, avatar upload, theme, Firebase & App Check status
├── components/               # Reusable layout shell, providers, and UI primitives
├── config/                   # App metadata, navigation, hardware specs, and project templates
├── features/                 # Feature-scoped presentation & interaction modules
├── hooks/                    # Online status, mobile viewport, and PWA install hooks
├── lib/
│   ├── firebase/             # Modular Firebase client, admin, auth, firestore, storage, config, collections
│   ├── validation.ts         # Shared Zod schemas & JSON import parser
│   └── workspace-logic.ts    # Pure canvas geometry & export utilities
├── services/                 # Facade services decoupling UI from Firebase SDK & Demo Mode
├── stores/                   # Zustand stores (auth, projects, workspace, theme)
├── types/                    # Shared TypeScript interfaces and enums
├── firestore.rules           # Production Zero-Trust Firestore security rules
├── storage.rules             # Production Firebase Storage upload & ownership rules
├── firebase-blueprint.json   # Firestore schema blueprint for all 11 collections
└── FIREBASE_SETUP.md         # Step-by-step Firebase setup & deployment guide
```

## Quick Start

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Configure environment variables:**
   Copy `.env.example` to `.env.local` and add your Firebase Web App and (optionally) Firebase Admin Service Account values. See [`FIREBASE_SETUP.md`](./FIREBASE_SETUP.md) for complete setup instructions.

   When Firebase is not configured—or before signing in with Firebase Authentication—ORI V STUDIO runs in an explicit **Demo Mode** where edits persist only in local browser storage and are clearly labeled.

3. **Run development server:**
   ```bash
   npm run dev
   ```

4. **Verify build, lint, rules, and unit tests:**
   ```bash
   npm run lint
   npx eslint firestore.rules
   npx tsx --test lib/validation.test.ts lib/workspace-logic.test.ts lib/firebase/firebase-architecture.test.ts
   npm run build
   ```

## Security & Architecture Notes

- Client components use the service facade layer (`services/`) rather than calling Firebase SDK internals directly.
- Protected server routes under `app/api/` verify Firebase ID tokens / HTTP-only session cookies via `firebase-admin` (`lib/firebase/admin.ts`) and enforce same-origin mutation checks, Zod payload validation, and owner/role checks.
- `FIREBASE_ADMIN_*` variables are strictly server-only and never exposed to client bundles.
- Review and audit `firestore.rules` and `storage.rules` before launching to broad production traffic.
