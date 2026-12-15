import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FIRESTORE_COLLECTIONS,
  STORAGE_LIMITS,
  STORAGE_PATHS,
} from './collections';
import { validateStorageUpload } from './storage';
import { getFirebaseAdminStatus, isSameOriginMutation } from './admin';
import { getFirebaseConfig } from './config';
import { profileSettingsSchema, updateProjectSchema } from '@/lib/validation';
import { ProjectVisibility } from '@/types';

test('FIRESTORE_COLLECTIONS defines all 31 required ORI V STUDIO collections', () => {
  const expected = [
    'users',
    'projects',
    'projectVersions',
    'classrooms',
    'classroomMembers',
    'assignments',
    'submissions',
    'communityProjects',
    'comments',
    'notifications',
    'usageRecords',
    'builds',
    'roleAssignments',
    'userActivity',
    'userDeletionJobs',
    'workspaces',
    'workspaceDeletionJobs',
    'projectRevisions',
    'projectActivity',
    'projectDeletionJobs',
    'projectFiles',
    'projectDirectories',
    'filesystemOperations',
    'filesystemDeletionJobs',
    'projectSnapshots',
    'projectPersistenceJobs',
    'projectSyncStates',
    'projectConflicts',
    'snapshotSchedules',
    'snapshotRetentionPolicies',
    'editorSessions',
  ];
  const actual = Object.values(FIRESTORE_COLLECTIONS);
  for (const name of expected) {
    assert.ok(actual.includes(name as (typeof actual)[number]), `Missing collection: ${name}`);
  }
  assert.equal(actual.length, 31);
});

test('STORAGE_PATHS sanitizes filenames and produces expected Firebase Storage hierarchies', () => {
  assert.equal(
    STORAGE_PATHS.userAvatar('uid_123', '../evil avatar!.png'),
    'users/uid_123/avatars/evil_avatar_.png'
  );
  assert.equal(
    STORAGE_PATHS.projectAsset('proj_1', 'schematic v1.pdf'),
    'projects/proj_1/assets/schematic_v1.pdf'
  );
  assert.equal(
    STORAGE_PATHS.projectExport('proj_1', 'export.json'),
    'projects/proj_1/exports/export.json'
  );
  assert.equal(
    STORAGE_PATHS.communityThumbnail('proj_1', 'cover.webp'),
    'community/proj_1/thumbnails/cover.webp'
  );
});

test('validateStorageUpload enforces MIME types, size limits, and path traversal checks', () => {
  const validAvatar = validateStorageUpload(
    { name: 'avatar.png', size: 256_000, type: 'image/png' },
    'avatar'
  );
  assert.equal(validAvatar.valid, true);

  const oversizedAvatar = validateStorageUpload(
    { name: 'huge.png', size: STORAGE_LIMITS.AVATAR_MAX_BYTES + 1, type: 'image/png' },
    'avatar'
  );
  assert.equal(oversizedAvatar.valid, false);

  const badMime = validateStorageUpload(
    { name: 'script.js', size: 1024, type: 'application/javascript' },
    'avatar'
  );
  assert.equal(badMime.valid, false);

  const traversal = validateStorageUpload(
    { name: '../secret.json', size: 512, type: 'application/json' },
    'project-export'
  );
  assert.equal(traversal.valid, false);

  const validExport = validateStorageUpload(
    { name: 'esp32-node.json', size: 4096, type: 'application/json' },
    'project-export'
  );
  assert.equal(validExport.valid, true);
});

test('isSameOriginMutation blocks cross-origin requests and permits same-origin or custom header', () => {
  const crossOriginReq = new Request('https://studio.example.com/api/projects', {
    method: 'POST',
    headers: {
      origin: 'https://evil.attacker.test',
      host: 'studio.example.com',
    },
  });
  assert.equal(isSameOriginMutation(crossOriginReq), false);

  const sameOriginReq = new Request('https://studio.example.com/api/projects', {
    method: 'POST',
    headers: {
      origin: 'https://studio.example.com',
      host: 'studio.example.com',
    },
  });
  assert.equal(isSameOriginMutation(sameOriginReq), true);

  const customHeaderReq = new Request('https://studio.example.com/api/auth/session', {
    method: 'POST',
    headers: {
      'x-requested-with': 'ori-v-studio',
    },
  });
  assert.equal(isSameOriginMutation(customHeaderReq), true);
});

test('Firebase projectId and named firestoreDatabaseId are consistent across config, admin, and storage.rules', () => {
  const cfg = getFirebaseConfig();
  const adminStatus = getFirebaseAdminStatus();
  assert.equal(cfg.isConfigured, true);
  assert.equal(cfg.projectId, 'analytical-portfolio-xqmt3');
  assert.equal(adminStatus.projectId, cfg.projectId);
  assert.ok(cfg.firestoreDatabaseId, 'Named firestoreDatabaseId must be configured');
  assert.equal(adminStatus.databaseId, cfg.firestoreDatabaseId);
  assert.equal(cfg.storageBucket, `${cfg.projectId}.firebasestorage.app`);

  const storageRules = fs.readFileSync(path.resolve(process.cwd(), 'storage.rules'), 'utf8');
  assert.ok(
    storageRules.includes(`/databases/${cfg.firestoreDatabaseId}/documents/projects/$(projectId)`),
    'storage.rules must reference the configured named Firestore database'
  );
});

test('Client directories never import firebase-admin or reference private Admin credentials', () => {
  const clientDirs = ['app', 'components', 'features', 'stores', 'services', 'hooks', 'config'];
  const forbiddenPatterns = [/firebase-admin/, /FIREBASE_ADMIN_PRIVATE_KEY/, /FIREBASE_ADMIN_CLIENT_EMAIL/];

  const walk = (dir: string): string[] => {
    if (!fs.existsSync(dir)) return [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'api') continue; // Server API routes are allowed
        files.push(...walk(fullPath));
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        files.push(fullPath);
      }
    }
    return files;
  };

  for (const dir of clientDirs) {
    for (const file of walk(path.resolve(process.cwd(), dir))) {
      const content = fs.readFileSync(file, 'utf8');
      for (const pattern of forbiddenPatterns) {
        assert.equal(
          pattern.test(content),
          false,
          `Forbidden server credential/admin reference (${pattern}) found in ${file}`
        );
      }
    }
  }
});

test('profileSettingsSchema strips privileged accountRole and plan fields', () => {
  const parsed = profileSettingsSchema.parse({
    name: 'Test Engineer',
    role: 'Firmware Lead',
    organization: 'MIT Lab',
    bio: 'Building robotics.',
    accountRole: 'admin',
    plan: 'Enterprise',
  });
  assert.equal('accountRole' in parsed, false);
  assert.equal('plan' in parsed, false);
});

test('updateProjectSchema strictly rejects ownerId spoofing on project updates', () => {
  const spoofAttempt = updateProjectSchema.safeParse({
    name: 'Updated Name',
    visibility: ProjectVisibility.PUBLIC,
    ownerId: 'attacker-uid',
  });
  assert.equal(spoofAttempt.success, false);
});

