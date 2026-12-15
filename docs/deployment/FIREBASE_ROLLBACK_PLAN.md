# ORI V STUDIO — Firebase Backup & Rollback Plan

**Target Firebase Project:** `analytical-portfolio-xqmt3`  
**Target Named Firestore Database:** `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`  
**Target Storage Bucket:** `analytical-portfolio-xqmt3.firebasestorage.app`  
**Objective:** Enable safe, deterministic, sub-5-minute rollback of rules and server configuration, plus full point-in-time data recovery if an incident occurs during or after production deployment.

---

## 1. Rollback Trigger Criteria (Immediate Abort / Revert)

Initiate rollback immediately if **any** of the following occur during or within 30 minutes of deployment:

| Trigger | Threshold / Symptom | Primary Rollback Action |
|---|---|---|
| **Auth / Rules Lockout** | >1% unexpected `PERMISSION_DENIED` on legitimate client reads/writes for `users`, `projects`, `classrooms`, or `builds` | Roll back `firestore.rules` immediately (Section 3.1) |
| **Storage Access Failure** | Legitimate avatar, asset, export, firmware, or thumbnail uploads/downloads return `storage/unauthorized` | Roll back `storage.rules` immediately (Section 3.2) |
| **Missing / Errored Index** | API routes return `500` with Firestore `9 FAILED_PRECONDITION: The query requires an index` | Pause backend rollout or revert app server to prior release while index finishes building (Section 3.3 & 3.4) |
| **Admin SDK / IAM Outage** | Widespread `503 ADMIN_SERVICE_ACCOUNT_REQUIRED` or `AUTH_SERVICE_UNAVAILABLE` on Phase 02–05 APIs | Verify/revert production env secrets & roll back app release (Section 3.4) |
| **Rate-Limiter Lockout** | Mass `429 RATE_LIMITED` across distinct users (typically caused by `AUTH_TRUST_PROXY=false` behind a reverse proxy) | Set `AUTH_TRUST_PROXY="true"` + correct `AUTH_TRUSTED_PROXY_HOPS` or roll back env config (Section 3.4) |
| **Data Corruption / Accidental Deletion** | Unintended mutation or deletion affecting production documents | Freeze writes via emergency read-only rules / app maintenance mode and restore from Stage 0 Firestore export (Section 3.5) |

---

## 2. Pre-Deployment Backup & Snapshot Procedures (Run BEFORE Deploy)

### 2.1 Snapshot Current Live Security Rules & Indexes
Before modifying production, archive the currently live rules and index definitions to a local/CI recovery directory (`backups/firebase-pre-deploy-<YYYYMMDD-HHMM>/`):

1. **Firestore Rules Snapshot:**
   - Open Firebase Console → **Firestore Database** → select `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf` → **Rules** → record the active Release ID and save the full ruleset text as `firestore.rules.live-backup`.
   - *(Alternative CLI via `gcloud`)*:
     ```bash
     gcloud firebase rules releases list --project=analytical-portfolio-xqmt3
     ```
2. **Storage Rules Snapshot:**
   - Open Firebase Console → **Storage** → **Rules** → record the active Release ID and save the full ruleset text as `storage.rules.live-backup`.
3. **Firestore Indexes Snapshot:**
   ```bash
   gcloud firestore indexes composite list \
     --project=analytical-portfolio-xqmt3 \
     --database=ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf \
     --format=json > firestore.indexes.live-backup.json
   ```

### 2.2 Full Firestore Managed Export (Data Backup)
Create a consistent managed export of the named Firestore database into a dedicated, versioning-enabled backup GCS bucket (separate from the application Storage bucket):

```bash
BACKUP_URI="gs://<your-backup-bucket>/firestore-pre-phase05-$(date -u +%Y%m%d-%H%M%S)"

gcloud firestore export "$BACKUP_URI" \
  --project=analytical-portfolio-xqmt3 \
  --database=ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf
```

Verify the export completes with `state: SUCCESSFUL` before proceeding:
```bash
gcloud firestore operations list \
  --project=analytical-portfolio-xqmt3 \
  --database=ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf \
  --limit=5
```

### 2.3 Cloud Storage Bucket Versioning / Backup (Recommended)
Enable Object Versioning on `analytical-portfolio-xqmt3.firebasestorage.app` (with a 30-day noncurrent object lifecycle rule) so accidental overwrites or deletes can be restored without downtime:
```bash
gcloud storage buckets update gs://analytical-portfolio-xqmt3.firebasestorage.app \
  --versioning
```

---

## 3. Component-by-Component Rollback Procedures

### 3.1 Instant Rollback: Firestore Security Rules (RTO: < 1 minute)

**Option A — Firebase Console (Fastest, zero CLI setup):**
1. Open Firebase Console → **Firestore Database** → select `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf` → **Rules**.
2. Click the previous release in the **Rules history** sidebar (recorded in Section 2.1).
3. Click **Restore** → **Publish**. Changes propagate globally within ~30–60 seconds.

**Option B — Firebase CLI (From archived backup file):**
```bash
cp backups/firebase-pre-deploy-<timestamp>/firestore.rules.live-backup firestore.rules
npx firebase deploy --project production --only firestore:rules
```

> **B-04 Rollback Coupling Note:** Because Remediation Sprint 01 locks `/projects` and `/workspaces` writes to server-only APIs (`services/projects.service.ts` -> `/api/projects/*`), if you roll back the Next.js application to a pre-Sprint-01 build that still calls legacy `firestoreCreateProject`/`firestoreUpdateProject`/`firestoreDeleteProject`, you MUST also restore the pre-Sprint-01 `firestore.rules` release first to prevent `PERMISSION_DENIED` on legacy clients.

---

### 3.2 Instant Rollback: Firebase Storage Security Rules (RTO: < 1 minute)

**Option A — Firebase Console:**
1. Open Firebase Console → **Storage** → **Rules**.
2. Select the pre-deployment release in the **Rules history** sidebar.
3. Click **Restore** → **Publish**.

**Option B — Firebase CLI:**
```bash
cp backups/firebase-pre-deploy-<timestamp>/storage.rules.live-backup storage.rules
npx firebase deploy --project production --only storage
```

> **Safety Note:** If rolling back `storage.rules` to a version that predates Phase 05, confirm whether the prior ruleset still ends with `match /{allPaths=**} { allow read, write: if false; }`. Because the default-deny catch-all blocks `projects/{projectId}/vfs/*`, VFS objects remain protected from unauthorized client access even after a `storage.rules` rollback.

---

### 3.3 Rollback Strategy: Firestore Composite Indexes

- **Default Rule: DO NOT delete newly created composite indexes during an emergency rollback.**
  - Composite indexes are **strictly additive** and never break legacy queries or prior application releases.
  - Leaving ready indexes in place avoids a lengthy rebuild when re-deploying the fixed release.
- **When to delete an index:** Only remove a specific index if it is stuck in `ERROR` state or causing excessive write-amplification cost:
  ```bash
  # Inspect index name first
  gcloud firestore indexes composite list \
    --project=analytical-portfolio-xqmt3 \
    --database=ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf

  # Delete only the specifically identified index resource name
  gcloud firestore indexes composite delete <INDEX_RESOURCE_NAME> \
    --project=analytical-portfolio-xqmt3 \
    --database=ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf
  ```
- **Never** run `firebase deploy --only firestore:indexes --force` with an empty or outdated `firestore.indexes.json` unless you intentionally want to drop all omitted production indexes.

---

### 3.4 Rollback Strategy: Application Server & Environment Variables (RTO: 2–5 minutes)

1. **Revert Next.js deployment** to the previous known-good container/build revision via your hosting platform (Cloud Run revision traffic split / Vercel instant rollback / Firebase App Hosting rollback).
2. **Environment variable remediation (without full rollback when appropriate):**
   - If mass `429` occurs behind a proxy: set `AUTH_TRUST_PROXY="true"` and verify `AUTH_TRUSTED_PROXY_HOPS`.
   - If transient Firestore Admin latency causes `503` on auth endpoints while `AUTH_RATE_LIMIT_FAIL_CLOSED="true"`: temporarily toggle `AUTH_RATE_LIMIT_FAIL_CLOSED="false"` during incident mitigation (note: restores availability in degraded non-distributed mode; investigate root cause immediately).
   - If `FIREBASE_ADMIN_PRIVATE_KEY` fails PEM parsing: re-verify `\n` newline escaping in secret store and redeploy.

---

### 3.5 Data Recovery: Restoring Firestore from Managed Export (RTO: 15–60+ minutes)

> **WARNING:** `gcloud firestore import` **overwrites** documents that exist in the export with their exported state and does **not** delete newer documents created after the export timestamp. Use collection-scoped imports whenever possible to minimize collateral data loss.

1. **Stabilize the database first:** Put the application in maintenance mode or deploy read-only rules so active traffic does not race with the import.
2. **Restore specific affected collection(s)** (preferred over full-database overwrite):
   ```bash
   gcloud firestore import "$BACKUP_URI" \
     --project=analytical-portfolio-xqmt3 \
     --database=ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf \
     --collection-ids="projects,users"
   ```
3. **Full database restore** (disaster recovery only):
   ```bash
   gcloud firestore import "$BACKUP_URI" \
     --project=analytical-portfolio-xqmt3 \
     --database=ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf
   ```
4. **If Storage objects were accidentally deleted** (with Bucket Versioning enabled in Section 2.3):
   - List noncurrent object versions under `projects/{projectId}/vfs/` via `gcloud storage ls -a` and copy the desired generation back to the live object path.

---

## 4. Post-Rollback Verification Checklist

After executing any rollback step, verify all of the following before declaring the incident mitigated:

- [ ] Active `firestore.rules` release ID matches the known-good pre-deployment backup.
- [ ] Active `storage.rules` release ID matches the known-good pre-deployment backup (and default-deny catch-all remains active).
- [ ] Existing users can sign in, load `/dashboard`, view existing projects, and save changes without `PERMISSION_DENIED`.
- [ ] Error rate on `/api/auth/session` and `/api/projects/*` returns to baseline (<0.1%).
- [ ] No sensitive credentials or bootstrap env vars (`SUPER_ADMIN_BOOTSTRAP_*`) were left exposed during troubleshooting.
- [ ] Root-cause postmortem logged and fix verified in staging/emulator before scheduling a new deployment attempt.
