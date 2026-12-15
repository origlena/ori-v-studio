import appletConfig from '@/firebase-applet-config.json';

export interface FirebasePublicConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  measurementId?: string;
  firestoreDatabaseId?: string;
  appCheckSiteKey?: string;
  isConfigured: boolean;
}

function cleanValue(value: string | undefined): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || trimmed.startsWith('TODO') || trimmed.startsWith('MY_')) {
    return '';
  }
  return trimmed;
}

export function getFirebaseConfig(): FirebasePublicConfig {
  const apiKey = cleanValue(process.env.NEXT_PUBLIC_FIREBASE_API_KEY) || cleanValue(appletConfig.apiKey);
  const authDomain =
    cleanValue(process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN) || cleanValue(appletConfig.authDomain);
  const projectId =
    cleanValue(process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID) || cleanValue(appletConfig.projectId);
  const storageBucket =
    cleanValue(process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET) ||
    cleanValue(appletConfig.storageBucket);
  const messagingSenderId =
    cleanValue(process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID) ||
    cleanValue(appletConfig.messagingSenderId);
  const appId = cleanValue(process.env.NEXT_PUBLIC_FIREBASE_APP_ID) || cleanValue(appletConfig.appId);
  const measurementId =
    cleanValue(process.env.NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID) ||
    cleanValue(appletConfig.measurementId);
  const firestoreDatabaseId =
    cleanValue(process.env.NEXT_PUBLIC_FIREBASE_FIRESTORE_DATABASE_ID) ||
    cleanValue(appletConfig.firestoreDatabaseId);
  const appCheckSiteKey =
    cleanValue(process.env.NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY) ||
    cleanValue(appletConfig.recaptchaSiteKey);

  const isConfigured = Boolean(apiKey && authDomain && projectId && appId);

  return {
    apiKey,
    authDomain,
    projectId,
    storageBucket,
    messagingSenderId,
    appId,
    ...(measurementId ? { measurementId } : {}),
    ...(firestoreDatabaseId ? { firestoreDatabaseId } : {}),
    ...(appCheckSiteKey ? { appCheckSiteKey } : {}),
    isConfigured,
  };
}
