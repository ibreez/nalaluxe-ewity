import { initializeApp, getApps, getApp, App } from 'firebase-admin/app';
import { getFirestore, Firestore } from 'firebase-admin/firestore';
import { getAuth, Auth } from 'firebase-admin/auth';
import fs from 'fs';
import path from 'path';

export interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
}

const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
export const firebaseAppletConfig: FirebaseAppletConfig = JSON.parse(
  fs.readFileSync(configPath, 'utf8')
);

export const adminApp: App = getApps().length
  ? getApp()
  : initializeApp({
      projectId: firebaseAppletConfig.projectId,
    });

export const adminDb: Firestore =
  firebaseAppletConfig.firestoreDatabaseId &&
  firebaseAppletConfig.firestoreDatabaseId !== '(default)'
    ? getFirestore(adminApp, firebaseAppletConfig.firestoreDatabaseId)
    : getFirestore(adminApp);

export const adminAuth: Auth = getAuth(adminApp);

export function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: number | string; message?: string };
  return (
    e.code === 7 ||
    e.code === 'permission-denied' ||
    e.code === 'PERMISSION_DENIED' ||
    (typeof e.message === 'string' && e.message.includes('PERMISSION_DENIED'))
  );
}

export function formatAdminFirestoreError(err: unknown): {
  status: number;
  code: string;
  message: string;
} {
  if (isPermissionDeniedError(err)) {
    return {
      status: 503,
      code: 'FIRESTORE_IAM_REQUIRED',
      message:
        'Server-side Firestore access is denied (7 PERMISSION_DENIED). Grant roles/datastore.user to the runtime service account in Google Cloud IAM.',
    };
  }
  const message =
    err instanceof Error ? err.message : 'Unexpected server error.';
  return {
    status: 500,
    code: 'INTERNAL_ERROR',
    message,
  };
}
