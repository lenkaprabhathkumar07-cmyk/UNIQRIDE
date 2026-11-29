import fs from 'fs';
import path from 'path';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';

function resolveFirebaseProjectId(): string {
  const envProject = (
    process.env.FIREBASE_PROJECT_ID ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.VITE_FIREBASE_PROJECT_ID ||
    ''
  ).trim();
  if (envProject) return envProject;

  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { projectId?: string };
      if (parsed?.projectId) return parsed.projectId;
    }
  } catch {
    // Ignore missing/unreadable config in serverless environments
  }

  return 'aerobic-edge-hk4jk';
}

let cachedAuth: Auth | null = null;

export function getFirebaseAdminAuth(): Auth {
  if (cachedAuth) return cachedAuth;
  if (!getApps().length) {
    initializeApp({
      projectId: resolveFirebaseProjectId(),
    });
  }
  cachedAuth = getAuth();
  return cachedAuth;
}

export const adminAuth = {
  verifyIdToken(idToken: string, checkRevoked?: boolean) {
    return getFirebaseAdminAuth().verifyIdToken(idToken, checkRevoked);
  },
};
