'use client';

import { FirebaseApp, getApp, getApps, initializeApp } from 'firebase/app';
import { Auth, getAuth } from 'firebase/auth';
import {
  Firestore,
  doc,
  getDocFromServer,
  getFirestore,
} from 'firebase/firestore';
import { FirebaseStorage, getStorage } from 'firebase/storage';
import { AppCheck, ReCaptchaV3Provider, initializeAppCheck } from 'firebase/app-check';
import { getFirebaseConfig } from './config';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  };
}

export interface FirebaseClientServices {
  app: FirebaseApp;
  auth: Auth;
  db: Firestore;
  storage: FirebaseStorage;
  appCheck: AppCheck | null;
}

let cachedServices: FirebaseClientServices | null = null;
let connectionTested = false;
let popupAssertionGuardInstalled = false;

function isKnownFirebasePopupAssertion(reason: unknown): boolean {
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string'
        ? reason
        : reason && typeof reason === 'object' && 'message' in reason
          ? String((reason as { message?: unknown }).message)
          : '';
  return message.includes('INTERNAL ASSERTION FAILED: Pending promise was never set');
}

function installFirebasePopupAssertionGuard(): void {
  if (typeof window === 'undefined' || popupAssertionGuardInstalled) return;
  popupAssertionGuardInstalled = true;

  // @firebase/auth PopupOperation.onAuthEvent can reject asynchronously after the
  // popup window closes or times out on slow connections without a .catch() handler.
  window.addEventListener('unhandledrejection', (event) => {
    if (isKnownFirebasePopupAssertion(event.reason)) {
      event.preventDefault();
    }
  });
}

export function getFirebaseClientServices(): FirebaseClientServices | null {
  if (typeof window === 'undefined') return null;
  if (cachedServices) return cachedServices;

  const config = getFirebaseConfig();
  if (!config.isConfigured) return null;

  installFirebasePopupAssertionGuard();

  const app =
    getApps().length > 0
      ? getApp()
      : initializeApp({
          apiKey: config.apiKey,
          authDomain: config.authDomain,
          projectId: config.projectId,
          storageBucket: config.storageBucket,
          messagingSenderId: config.messagingSenderId,
          appId: config.appId,
          ...(config.measurementId ? { measurementId: config.measurementId } : {}),
        });

  // getAuth(app) already configures browser persistence and the popup/redirect resolver.
  // Avoid calling setPersistence() unawaited here, which races with signInWithPopup().
  const auth = getAuth(app);

  const db = config.firestoreDatabaseId
    ? getFirestore(app, config.firestoreDatabaseId)
    : getFirestore(app);

  const storage = getStorage(app);

  let appCheck: AppCheck | null = null;
  if (config.appCheckSiteKey) {
    try {
      appCheck = initializeAppCheck(app, {
        provider: new ReCaptchaV3Provider(config.appCheckSiteKey),
        isTokenAutoRefreshEnabled: true,
      });
    } catch {
      appCheck = null;
    }
  }

  cachedServices = { app, auth, db, storage, appCheck };
  return cachedServices;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const services = getFirebaseClientServices();
  const currentUser = services?.auth.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData.map((provider) => ({
          providerId: provider.providerId,
          displayName: provider.displayName,
          email: provider.email,
          photoUrl: provider.photoURL,
        })) ?? [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<boolean> {
  if (typeof window === 'undefined' || connectionTested) return true;
  const services = getFirebaseClientServices();
  if (!services) return false;
  connectionTested = true;

  try {
    await getDocFromServer(doc(services.db, 'communityProjects', 'connection-check'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
      return false;
    }
    // Permission errors or not-found errors confirm network reachability
    return true;
  }
}
