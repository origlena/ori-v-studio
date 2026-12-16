# ORI V STUDIO — Production Deployment Guide

## 1. Environment Configuration

Copy `.env.example` to `.env.local` (or inject via your container orchestrator):

- **Firebase Client Variables (`NEXT_PUBLIC_FIREBASE_*`)**: Required only for cloud authentication, Firestore workspace persistence, and Cloud Storage avatars/attachments. When omitted, ORI V STUDIO runs cleanly in local Demo Mode.
- **Single-Instance Editor Reliability Guardrail**:
  - `ORIV_EDITOR_DEPLOYMENT_MODE=single-instance`
  - `ORIV_SERVER_REPLICAS=1`
- **Optional Server Compiler / Terminal Isolation**:
  - Leave unset for safe fail-closed mode (`DisabledSandboxIsolationProvider` / `DisabledCompilerIsolationProvider`) when users compile via **ORI V Local Runtime** on their workstations.
  - For dedicated cloud compilation nodes, build and register the hardened worker image defined in `.github/workflows/compiler-worker-build.yml` on Linux with Docker/OCI isolation enabled.

## 2. Build & Start Commands

```bash
npm ci
npx tsc --noEmit
npm run lint
npx eslint firestore.rules storage.rules
NODE_OPTIONS="--max-old-space-size=6144" npm run build
npm run start
```

## 3. Standalone Runtime & PWA

- Next.js outputs `.next/standalone/server.js` for lean containerized production deployments on port `3000`.
- Web App Manifest (`/manifest.webmanifest` from `app/manifest.ts`) and icons (`public/pwa-*.png`, `public/apple-touch-icon.png`) enable desktop/mobile standalone PWA installation.
