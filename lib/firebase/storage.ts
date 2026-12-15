'use client';

import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { getFirebaseClientServices } from './client';
import {
  ALLOWED_MIME_TYPES,
  STORAGE_LIMITS,
  STORAGE_PATHS,
} from './collections';

export interface StorageValidationResult {
  valid: boolean;
  error?: string;
}

export function validateStorageUpload(
  file: { name: string; size: number; type: string },
  kind: 'avatar' | 'project-asset' | 'project-export' | 'community-thumbnail'
): StorageValidationResult {
  if (!file.name || file.name.includes('..')) {
    return { valid: false, error: 'Invalid filename.' };
  }

  const rules = {
    avatar: {
      maxBytes: STORAGE_LIMITS.AVATAR_MAX_BYTES,
      allowed: ALLOWED_MIME_TYPES.IMAGE,
      label: 'Avatar image (PNG, JPEG, WebP up to 2 MB)',
    },
    'project-asset': {
      maxBytes: STORAGE_LIMITS.PROJECT_ASSET_MAX_BYTES,
      allowed: ALLOWED_MIME_TYPES.PROJECT_ASSET,
      label: 'Project asset (image, JSON, PDF, or text up to 10 MB)',
    },
    'project-export': {
      maxBytes: STORAGE_LIMITS.PROJECT_EXPORT_MAX_BYTES,
      allowed: ALLOWED_MIME_TYPES.EXPORT,
      label: 'Project JSON export (JSON up to 5 MB)',
    },
    'community-thumbnail': {
      maxBytes: STORAGE_LIMITS.COMMUNITY_THUMBNAIL_MAX_BYTES,
      allowed: ALLOWED_MIME_TYPES.IMAGE,
      label: 'Community thumbnail (PNG, JPEG, WebP up to 3 MB)',
    },
  }[kind];

  if (file.size <= 0 || file.size > rules.maxBytes) {
    return {
      valid: false,
      error: `File size exceeds allowed limit for ${rules.label}.`,
    };
  }

  if (!rules.allowed.includes(file.type)) {
    return {
      valid: false,
      error: `Unsupported file type "${file.type || 'unknown'}". Expected ${rules.label}.`,
    };
  }

  return { valid: true };
}

export async function uploadUserAvatar(userId: string, file: File): Promise<string> {
  const services = getFirebaseClientServices();
  if (!services?.auth.currentUser || services.auth.currentUser.uid !== userId) {
    throw new Error('You must be signed in as this user to upload an avatar.');
  }

  const check = validateStorageUpload(file, 'avatar');
  if (!check.valid) {
    throw new Error(check.error);
  }

  const storageRef = ref(services.storage, STORAGE_PATHS.userAvatar(userId, file.name));
  const snapshot = await uploadBytes(storageRef, file, {
    contentType: file.type,
    customMetadata: { ownerId: userId },
  });
  return getDownloadURL(snapshot.ref);
}

export async function uploadProjectExportJson(
  projectId: string,
  fileName: string,
  jsonPayload: string
): Promise<string> {
  const services = getFirebaseClientServices();
  if (!services?.auth.currentUser) {
    throw new Error('Sign in with Firebase to store project exports in Cloud Storage.');
  }

  const blob = new Blob([jsonPayload], { type: 'application/json' });
  const check = validateStorageUpload(
    { name: fileName, size: blob.size, type: 'application/json' },
    'project-export'
  );
  if (!check.valid) {
    throw new Error(check.error);
  }

  const storageRef = ref(
    services.storage,
    STORAGE_PATHS.projectExport(projectId, fileName)
  );
  const snapshot = await uploadBytes(storageRef, blob, {
    contentType: 'application/json',
    customMetadata: {
      ownerId: services.auth.currentUser.uid,
      projectId,
    },
  });
  return getDownloadURL(snapshot.ref);
}

export async function uploadProjectAsset(
  projectId: string,
  file: File
): Promise<string> {
  const services = getFirebaseClientServices();
  if (!services?.auth.currentUser) {
    throw new Error('Sign in with Firebase to upload project assets.');
  }

  const check = validateStorageUpload(file, 'project-asset');
  if (!check.valid) {
    throw new Error(check.error);
  }

  const storageRef = ref(
    services.storage,
    STORAGE_PATHS.projectAsset(projectId, file.name)
  );
  const snapshot = await uploadBytes(storageRef, file, {
    contentType: file.type,
    customMetadata: {
      ownerId: services.auth.currentUser.uid,
      projectId,
    },
  });
  return getDownloadURL(snapshot.ref);
}

export async function uploadCommunityThumbnail(
  projectId: string,
  file: File
): Promise<string> {
  const services = getFirebaseClientServices();
  if (!services?.auth.currentUser) {
    throw new Error('Sign in with Firebase to upload community project thumbnails.');
  }

  const check = validateStorageUpload(file, 'community-thumbnail');
  if (!check.valid) {
    throw new Error(check.error);
  }

  const storageRef = ref(
    services.storage,
    STORAGE_PATHS.communityThumbnail(projectId, file.name)
  );
  const snapshot = await uploadBytes(storageRef, file, {
    contentType: file.type,
    customMetadata: {
      ownerId: services.auth.currentUser.uid,
      projectId,
    },
  });
  return getDownloadURL(snapshot.ref);
}
