import type { AuthenticatedUser } from '@/server/auth/auth-guard';
import type { ProfileUpdatePatch, UserProfileDocument, UsersDataStore } from './types';
import { normalizePlainText, userProfilePatchSchema } from './validation';
import { recordUserActivity } from './activity.service';
import { resolveAuthoritativeSystemRole } from './role.service';

export interface ProfileServiceSuccess {
  ok: true;
  profile: UserProfileDocument;
  created?: boolean;
  changedFields?: string[];
}

export interface ProfileServiceError {
  ok: false;
  status: 400 | 403 | 404 | 409;
  code:
    | 'INVALID_PROFILE_PAYLOAD'
    | 'IMMUTABLE_FIELD_MODIFICATION'
    | 'ACCOUNT_SUSPENDED'
    | 'ACCOUNT_LOCKED'
    | 'PROFILE_NOT_FOUND'
    | 'PROFILE_VERSION_CONFLICT';
  error: string;
  currentVersion?: number;
}

const IMMUTABLE_PROFILE_FIELDS = new Set([
  'uid',
  'email',
  'emailVerified',
  'systemRole',
  'accountRole',
  'accountStatus',
  'plan',
  'createdAt',
  'updatedAt',
  'profileVersion',
  'suspendedAt',
  'suspendedBy',
  'suspendedReason',
]);

function deriveSafeDisplayName(authUser: AuthenticatedUser): string {
  const raw = authUser.name || authUser.email?.split('@')[0] || 'ORI V Engineer';
  const normalized = normalizePlainText(raw, 80);
  return normalized.length >= 2 ? normalized : 'ORI V Engineer';
}

function extractPhotoFromClaims(authUser: AuthenticatedUser): string | null {
  const picture = (authUser.claims as Record<string, unknown>)?.picture;
  if (typeof picture === 'string' && picture.startsWith('https://') && picture.length <= 512) {
    return picture;
  }
  return null;
}

/**
 * Retrieves the authenticated user's profile, auto-initializing a canonical document
 * from Firebase Auth verified claims if none exists yet.
 */
export async function getAuthenticatedUserProfile(
  store: UsersDataStore,
  authUser: AuthenticatedUser
): Promise<ProfileServiceSuccess> {
  const { profile, created } = await store.ensureUserProfile({
    uid: authUser.uid,
    email: authUser.email ?? '',
    displayName: deriveSafeDisplayName(authUser),
    photoURL: extractPhotoFromClaims(authUser),
    emailVerified: authUser.emailVerified,
  });

  if (created) {
    await recordUserActivity(store, {
      eventType: 'PROFILE_CREATED',
      actorUid: authUser.uid,
      targetUid: authUser.uid,
      actorRole: profile.systemRole,
      metadata: {
        source: 'auto-provision-on-read',
      },
    });
  }

  return {
    ok: true,
    profile: {
      ...profile,
      // Firebase Authentication remains authoritative for email and emailVerified
      email: authUser.email ?? profile.email,
      emailVerified: authUser.emailVerified,
    },
    created,
  };
}

/**
 * Validates, normalizes, and applies an optimistic-concurrency-protected profile update
 * strictly for the authenticated caller's own UID.
 */
export async function updateAuthenticatedUserProfile(
  store: UsersDataStore,
  authUser: AuthenticatedUser,
  rawPayload: unknown
): Promise<ProfileServiceSuccess | ProfileServiceError> {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PROFILE_PAYLOAD',
      error: 'Profile update payload must be a JSON object.',
    };
  }

  const attemptedForbidden = Object.keys(rawPayload as Record<string, unknown>).filter((key) =>
    IMMUTABLE_PROFILE_FIELDS.has(key)
  );
  if (attemptedForbidden.length > 0) {
    return {
      ok: false,
      status: 400,
      code: 'IMMUTABLE_FIELD_MODIFICATION',
      error: `Forbidden or immutable profile fields cannot be modified: ${attemptedForbidden.join(', ')}.`,
    };
  }

  const parsed = userProfilePatchSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PROFILE_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid profile update payload.',
    };
  }

  // Ensure profile exists before transactional update so first-time users can update seamlessly
  const ensured = await store.ensureUserProfile({
    uid: authUser.uid,
    email: authUser.email ?? '',
    displayName: deriveSafeDisplayName(authUser),
    photoURL: extractPhotoFromClaims(authUser),
    emailVerified: authUser.emailVerified,
  });

  if (ensured.profile.accountStatus === 'SUSPENDED') {
    return {
      ok: false,
      status: 403,
      code: 'ACCOUNT_SUSPENDED',
      error: 'Forbidden: suspended accounts cannot modify profile settings.',
    };
  }

  if (
    ensured.profile.accountStatus === 'PENDING_DELETION' ||
    ensured.profile.accountStatus === 'DELETED'
  ) {
    return {
      ok: false,
      status: 403,
      code: 'ACCOUNT_LOCKED',
      error: 'Forbidden: accounts pending deletion or deleted cannot be modified.',
    };
  }

  const data = parsed.data;
  const patch: ProfileUpdatePatch = {};

  if (data.displayName !== undefined) {
    patch.displayName = data.displayName;
  } else if (data.name !== undefined) {
    patch.displayName = data.name;
  }

  if (data.photoURL !== undefined) {
    patch.photoURL = data.photoURL;
  } else if (data.avatarUrl !== undefined) {
    patch.photoURL = data.avatarUrl;
  }

  if (data.bio !== undefined) patch.bio = data.bio;
  if (data.role !== undefined) patch.role = data.role;
  if (data.organization !== undefined) patch.organization = data.organization;
  if (data.preferences !== undefined) patch.preferences = data.preferences;

  const txResult = await store.updateUserProfileTransactional({
    uid: authUser.uid,
    patch,
    expectedProfileVersion: data.expectedProfileVersion,
    authEmail: authUser.email ?? ensured.profile.email,
    authEmailVerified: authUser.emailVerified,
  });

  if (!txResult.ok) {
    if (txResult.code === 'VERSION_CONFLICT') {
      return {
        ok: false,
        status: 409,
        code: 'PROFILE_VERSION_CONFLICT',
        error: txResult.message,
        currentVersion: txResult.currentVersion,
      };
    }
    if (txResult.code === 'ACCOUNT_LOCKED') {
      return {
        ok: false,
        status: 403,
        code: 'ACCOUNT_LOCKED',
        error: txResult.message,
      };
    }
    return {
      ok: false,
      status: 404,
      code: 'PROFILE_NOT_FOUND',
      error: txResult.message,
    };
  }

  const actorRole = await resolveAuthoritativeSystemRole(store, authUser.uid, txResult.profile);
  await recordUserActivity(store, {
    eventType: 'PROFILE_UPDATED',
    actorUid: authUser.uid,
    targetUid: authUser.uid,
    actorRole,
    metadata: {
      changedFields: txResult.changedFields.join(','),
      profileVersion: txResult.profile.profileVersion,
    },
  });

  return {
    ok: true,
    profile: txResult.profile,
    changedFields: txResult.changedFields,
  };
}
