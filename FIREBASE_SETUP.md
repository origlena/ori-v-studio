# Firebase Setup Guide — ORI V STUDIO

This guide walks through configuring **Firebase Authentication**, **Cloud Firestore**, **Firebase Storage**, **App Check**, and the **Firebase Admin SDK** for ORI V STUDIO.

---

## 1. Firebase Project Creation

1. Open the [Firebase Console](https://console.firebase.google.com/).
2. Click **Add project** (or select your existing Google Cloud / Firebase project).
3. Enter a project name (for example, `ori-v-studio-prod`), configure Google Analytics if desired, and click **Create project**.

---

## 2. Web App Registration

1. Inside your Firebase project, go to **Project Overview → Project settings** (gear icon).
2. Under **Your apps**, click the **Web (`</>`)** icon.
3. Register the app (e.g., `ORI V STUDIO Web`). Hosting is optional.
4. Copy the generated `firebaseConfig` values (`apiKey`, `authDomain`, `projectId`, `storageBucket`, `messagingSenderId`, `appId`, `measurementId`) for Step 6.

---

## 3. Authentication Provider Setup

1. In Firebase Console, open **Build → Authentication** and click **Get started**.
2. Open the **Sign-in method** tab and enable:
   - **Email/Password**: Toggle **Enable** and save. (Required for `/auth/signup`, `/auth/login`, password reset, and email verification.)
   - **Google**: Toggle **Enable**, set your project support email, and save. (Required for **Continue with Google** OAuth.)
3. Open **Authentication → Settings → Authorized domains** and confirm your deployment domain(s) (and `localhost` for local dev) are listed.
4. *(Optional)* Customize email templates under **Authentication → Templates** for email verification and password reset links.

---

## 4. Firestore Database Setup

1. In Firebase Console, open **Build → Firestore Database** and click **Create database**.
2. Choose your preferred Cloud region and select **Start in production mode** (we will deploy `firestore.rules` in Step 7).
3. ORI V STUDIO uses the following 11 structured Firestore collections (documented in `firebase-blueprint.json`):
   - `users`
   - `projects`
   - `projectVersions`
   - `classrooms`
   - `classroomMembers`
   - `assignments`
   - `submissions`
   - `communityProjects`
   - `comments`
   - `notifications`
   - `usageRecords`
4. If you use a named Firestore database instead of `(default)`, set `NEXT_PUBLIC_FIREBASE_FIRESTORE_DATABASE_ID` in `.env.local` (or `firestoreDatabaseId` in `firebase-applet-config.json`).
5. **Composite Index Note:** The `projects` list query filters by `ownerId == uid` and orders by `updatedAt desc`. The first time you run that query against a fresh database, Firestore will log a direct console URL to create the `(ownerId ASC, updatedAt DESC)` composite index in one click.

---

## 5. Storage Setup

1. In Firebase Console, open **Build → Storage** and click **Get started**.
2. Choose **Start in production mode** and pick the same region as your Firestore database.
3. ORI V STUDIO organizes uploads into four validated paths (`lib/firebase/collections.ts`):
   - `users/{userId}/avatars/{fileName}` (PNG/JPEG/WebP, max 2 MB)
   - `projects/{projectId}/assets/{fileName}` (images/JSON/PDF/text, max 10 MB)
   - `projects/{projectId}/exports/{fileName}` (JSON archives, max 5 MB)
   - `community/{projectId}/thumbnails/{fileName}` (PNG/JPEG/WebP, max 3 MB)

---

## 6. Environment Variable Configuration

Copy `.env.example` to `.env.local` (never commit `.env.local` to Git):

```bash
cp .env.example .env.local
```

### Browser-Safe Client Variables (`NEXT_PUBLIC_FIREBASE_*`)

Fill in the values from Step 2:

```env
NEXT_PUBLIC_FIREBASE_API_KEY="your-api-key"
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN="your-project.firebaseapp.com"
NEXT_PUBLIC_FIREBASE_PROJECT_ID="your-project-id"
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET="your-project.firebasestorage.app"
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID="your-sender-id"
NEXT_PUBLIC_FIREBASE_APP_ID="your-app-id"
NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID="G-XXXXXXXXXX"
NEXT_PUBLIC_FIREBASE_FIRESTORE_DATABASE_ID=""
NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY=""
```

### Server-Only Firebase Admin SDK Variables (`FIREBASE_ADMIN_*`)

Protected server routes (`app/api/auth/session`, `app/api/projects/*`, `app/api/profile`, `app/api/classroom`) use `firebase-admin` to verify Firebase ID tokens and manage HTTP-only session cookies and server-side Firestore access.

1. In Firebase Console, open **Project settings → Service accounts**.
2. Click **Generate new private key** to download the JSON credentials file.
3. Add the values to `.env.local` (**never** prefix with `NEXT_PUBLIC_`):

```env
FIREBASE_ADMIN_PROJECT_ID="your-project-id"
FIREBASE_ADMIN_CLIENT_EMAIL="firebase-adminsdk-xxxxx@your-project.iam.gserviceaccount.com"
FIREBASE_ADMIN_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
```

### Optional: Firebase App Check

1. Open **Build → App Check** in Firebase Console and register your Web app with **reCAPTCHA v3**.
2. Copy the reCAPTCHA v3 site key into `NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY`. `lib/firebase/client.ts` will automatically initialize `initializeAppCheck()` with `ReCaptchaV3Provider`.

---

## 7. Security Rules Deployment

ORI V STUDIO includes production-oriented rules in `firestore.rules` and `storage.rules`.

1. Install or authenticate the Firebase CLI:
   ```bash
   npx firebase login
   npx firebase use --add
   ```
2. Validate `firestore.rules` locally with ESLint before deploying:
   ```bash
   npx eslint firestore.rules
   ```
3. Deploy Firestore and Storage security rules:
   ```bash
   npx firebase deploy --only firestore:rules,storage
   ```

> **Named Database Note for `storage.rules`:** `storage.rules` checks project ownership via `firestore.exists(/databases/(default)/documents/projects/$(projectId))`. If you deploy Firestore to a named database other than `(default)`, update `(default)` in `storage.rules` to match your named database ID before deploying Storage rules.
>
> **Production Hardening Reminder:** Always review and test `firestore.rules` and `storage.rules` in the Firebase Emulator Suite before launching to broad production traffic.

---

## 8. Local Development

1. Start the Next.js development server:
   ```bash
   npm run dev
   ```
2. Open `http://localhost:3000`.
3. Verify your connection status on `/settings#integrations`:
   - **Connected:** Signed into Firebase Auth with live Cloud Firestore & Storage persistence.
   - **Ready (Demo):** Firebase project config detected; sign in via `/auth/login` to switch from local Demo Mode to Cloud Firestore.
   - **Demo Mode:** No Firebase credentials configured; changes persist only in local browser storage.
4. Run quality gates before committing:
   ```bash
   npm run lint
   npx eslint firestore.rules
   npx tsx --test lib/validation.test.ts lib/workspace-logic.test.ts lib/firebase/firebase-architecture.test.ts
   npm run build
   ```
