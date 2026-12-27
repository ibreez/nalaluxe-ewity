import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.js';

export const EWITY_CONNECT_CODES_COLLECTION = 'ewity_connect_codes';
export const EWITY_CONNECT_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const EWITY_CONNECT_CODE_TTL_SECONDS = 600;
export const EWITY_CONNECT_CODE_PREFIX = 'NLX';
export const EWITY_CONNECT_CODE_LENGTH = 16; // 16 chars from 32-char alphabet = 80 bits entropy
export const EWITY_CONNECT_CODE_MAX_RAW_LENGTH = 64;
export const EWITY_CONNECT_CODE_LABEL = 'NalaLuxe Connection Code';
export const EWITY_CONNECT_INSTRUCTIONS =
  'Open your NalaLuxe Admin Dashboard, go to Ewity POS, click "Generate Connection Code", and paste the single-use pairing code below. Codes expire after 10 minutes.';

export const EWITY_DEFAULT_EXTERNAL_ACCOUNT_ID = 'nalaluxe_storefront';
export const EWITY_DEFAULT_DISPLAY_NAME = 'NalaLuxe';

// Unambiguous uppercase base32 alphabet (excludes 0, O, 1, I)
const PAIRING_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const NORMALIZED_CODE_REGEX = new RegExp(
  `^${EWITY_CONNECT_CODE_PREFIX}[${PAIRING_CODE_ALPHABET}]{${EWITY_CONNECT_CODE_LENGTH}}$`
);
const SAFE_EXTERNAL_ACCOUNT_ID_REGEX = /^[a-zA-Z0-9._:-]{3,128}$/;

export interface EwityConnectExternalAccount {
  external_account_id: string;
  display_name: string;
}

export interface EwityConnectCodeRecord {
  codeHash: string;
  createdByUid: string;
  createdByEmail: string | null;
  createdAt: unknown;
  createdAtMs: number;
  expiresAt: string;
  expiresAtMs: number;
  consumed: boolean;
  consumedAt: unknown | null;
  consumedAtMs: number | null;
  externalAccountId: string;
}

export interface GeneratedEwityConnectCode {
  code: string;
  expiresAt: string;
  expiresInSeconds: number;
  singleUse: true;
  externalAccountId: string;
}

export type VerifyBearerResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; code: string; error: string };

export type VerifyConnectCodeResult =
  | { ok: true; external_account_id: string; display_name: string }
  | { ok: false; status: 400 | 401 | 409 | 410; code: string; error: string };

export interface EwityConnectDocSnap {
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface EwityConnectDocRef {
  get(): Promise<EwityConnectDocSnap>;
  create(data: Record<string, unknown>): Promise<unknown>;
}

export interface EwityConnectTransaction {
  get(ref: EwityConnectDocRef): Promise<EwityConnectDocSnap>;
  update(ref: EwityConnectDocRef, data: Record<string, unknown>): void;
}

export interface EwityConnectDbLike {
  collection(name: string): {
    doc(id: string): EwityConnectDocRef;
  };
  doc(path: string): {
    get(): Promise<EwityConnectDocSnap>;
  };
  runTransaction<T>(fn: (tx: EwityConnectTransaction) => Promise<T>): Promise<T>;
}

export interface EwityConnectServiceDeps {
  db?: EwityConnectDbLike;
  nowMs?: () => number;
  ttlMs?: number;
  randomIntFn?: (maxExclusive: number) => number;
  serverTimestampFn?: () => unknown;
  resolveExternalAccountFn?: () => Promise<EwityConnectExternalAccount>;
}

function getDefaultDb(): EwityConnectDbLike {
  return adminDb as unknown as EwityConnectDbLike;
}

/**
 * Normalizes a user-pasted pairing code by trimming, uppercasing, and stripping
 * whitespace and hyphens. Returns null if malformed or outside bounds.
 */
export function normalizeConnectCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > EWITY_CONNECT_CODE_MAX_RAW_LENGTH) return null;
  const compact = raw.trim().toUpperCase().replace(/[\s-]+/g, '');
  if (!NORMALIZED_CODE_REGEX.test(compact)) return null;
  return compact;
}

/**
 * Computes a deterministic SHA-256 hex digest for storing and looking up
 * pairing codes without ever persisting plaintext values.
 */
export function hashConnectCode(normalizedCode: string): string {
  return crypto.createHash('sha256').update(normalizedCode, 'utf8').digest('hex');
}

/**
 * Generates a formatted, easy-to-read pairing code with 80 bits of CSPRNG entropy:
 * e.g. `NLX-7K9P-M3QX-W2RT-H8VN`.
 */
export function createFormattedPairingCode(
  randomIntFn: (maxExclusive: number) => number = (max) => crypto.randomInt(0, max)
): { code: string; normalized: string } {
  const chars: string[] = [];
  for (let i = 0; i < EWITY_CONNECT_CODE_LENGTH; i++) {
    chars.push(PAIRING_CODE_ALPHABET[randomIntFn(PAIRING_CODE_ALPHABET.length)]);
  }
  const body = chars.join('');
  const grouped = `${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}-${body.slice(12, 16)}`;
  return {
    code: `${EWITY_CONNECT_CODE_PREFIX}-${grouped}`,
    normalized: `${EWITY_CONNECT_CODE_PREFIX}${body}`,
  };
}

function timingSafeStringDigestEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Authenticates official Ewity Connect GET/POST requests strictly against
 * server-side `EWITY_PLATFORM_TOKEN` using constant-time digest comparison.
 * Never mixes with webhook HMAC, App UI JWT, Cloud Run OIDC, or Firebase Auth.
 */
export function verifyEwityPlatformBearerToken(
  authHeader: string | undefined,
  configuredTokenOverride?: string
): VerifyBearerResult {
  const expectedToken = (
    configuredTokenOverride !== undefined
      ? configuredTokenOverride
      : process.env.EWITY_PLATFORM_TOKEN || ''
  ).trim();

  if (!expectedToken) {
    return {
      ok: false,
      status: 503,
      code: 'CONNECT_NOT_CONFIGURED',
      error: 'EWITY_PLATFORM_TOKEN is not configured yet.',
    };
  }

  if (!authHeader || typeof authHeader !== 'string') {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Invalid or missing bearer token.',
    };
  }

  const match = authHeader.trim().match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Invalid or missing bearer token.',
    };
  }

  const providedToken = match[1];
  if (!timingSafeStringDigestEqual(expectedToken, providedToken)) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Invalid or missing bearer token.',
    };
  }

  return { ok: true };
}

/**
 * Resolves the deterministic, stable external account identity for NalaLuxe.
 * Independent of temporary pairing codes and which admin generated a code,
 * so future reconnects and app reinstalls always resolve to the same ID.
 */
export async function resolveEwityExternalAccount(
  deps: Pick<EwityConnectServiceDeps, 'db'> = {}
): Promise<EwityConnectExternalAccount> {
  const envAccountId = (process.env.EWITY_EXTERNAL_ACCOUNT_ID || '').trim();
  const externalAccountId = SAFE_EXTERNAL_ACCOUNT_ID_REGEX.test(envAccountId)
    ? envAccountId
    : EWITY_DEFAULT_EXTERNAL_ACCOUNT_ID;

  let displayName = EWITY_DEFAULT_DISPLAY_NAME;
  try {
    const db = deps.db || getDefaultDb();
    const emailSettingsSnap = await db.doc('settings/email').get();
    if (emailSettingsSnap.exists) {
      const fromName = emailSettingsSnap.data()?.fromName;
      if (
        typeof fromName === 'string' &&
        fromName.trim().length > 0 &&
        fromName.trim().length <= 80 &&
        !fromName.includes('@')
      ) {
        displayName = fromName.trim();
      }
    }
  } catch {
    // Fall back safely to the established brand name if settings/email is unavailable
  }

  return {
    external_account_id: externalAccountId,
    display_name: displayName,
  };
}

/**
 * Returns the public Connect GET descriptor containing only safe instructions
 * and the input field label (no secrets, tokens, account IDs, or internals).
 */
export function getEwityConnectResponse(): {
  instructions: string;
  code_label: string;
} {
  return {
    instructions: EWITY_CONNECT_INSTRUCTIONS,
    code_label: EWITY_CONNECT_CODE_LABEL,
  };
}

function isAlreadyExistsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const message = (err as { message?: unknown }).message;
  return (
    code === 6 ||
    code === 'already-exists' ||
    (typeof message === 'string' && /already exists/i.test(message))
  );
}

/**
 * Generates a short-lived, single-use pairing code for an authenticated admin.
 * Persists ONLY the SHA-256 hash in `ewity_connect_codes/{codeHash}`.
 * Does not invalidate unrelated codes created by other admins or sessions.
 */
export async function generateEwityConnectionCode(
  params: { actorUid: string; actorEmail?: string | null },
  deps: EwityConnectServiceDeps = {}
): Promise<GeneratedEwityConnectCode> {
  const actorUid = String(params.actorUid || '').trim();
  if (!actorUid) {
    throw new Error('Authenticated admin UID is required to generate a connection code.');
  }
  const actorEmail =
    typeof params.actorEmail === 'string' && params.actorEmail.trim()
      ? params.actorEmail.trim().slice(0, 254)
      : null;

  const db = deps.db || getDefaultDb();
  const nowMs = (deps.nowMs || Date.now)();
  const ttlMs =
    typeof deps.ttlMs === 'number' && Number.isFinite(deps.ttlMs) && deps.ttlMs > 0
      ? Math.floor(deps.ttlMs)
      : EWITY_CONNECT_CODE_TTL_MS;
  const serverTimestampFn = deps.serverTimestampFn || (() => FieldValue.serverTimestamp());
  const resolveAccountFn =
    deps.resolveExternalAccountFn || (() => resolveEwityExternalAccount({ db }));

  const account = await resolveAccountFn();
  const expiresAtMs = nowMs + ttlMs;
  const expiresAt = new Date(expiresAtMs).toISOString();

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { code, normalized } = createFormattedPairingCode(deps.randomIntFn);
    const codeHash = hashConnectCode(normalized);
    const docRef = db.collection(EWITY_CONNECT_CODES_COLLECTION).doc(codeHash);

    const record: EwityConnectCodeRecord = {
      codeHash,
      createdByUid: actorUid,
      createdByEmail: actorEmail,
      createdAt: serverTimestampFn(),
      createdAtMs: nowMs,
      expiresAt,
      expiresAtMs,
      consumed: false,
      consumedAt: null,
      consumedAtMs: null,
      externalAccountId: account.external_account_id,
    };

    try {
      await docRef.create(record as unknown as Record<string, unknown>);
      return {
        code,
        expiresAt,
        expiresInSeconds: Math.round(ttlMs / 1000),
        singleUse: true,
        externalAccountId: account.external_account_id,
      };
    } catch (err) {
      if (isAlreadyExistsError(err) && attempt < maxAttempts) {
        continue;
      }
      throw err;
    }
  }

  throw new Error('Failed to generate a unique connection code. Please try again.');
}

/**
 * Validates and atomically consumes a one-time Ewity pairing code inside a
 * Firestore transaction so concurrent requests cannot both succeed.
 * Returns only `{ external_account_id, display_name }` on success.
 */
export async function verifyAndConsumeEwityConnectionCode(
  rawCode: unknown,
  deps: EwityConnectServiceDeps = {}
): Promise<VerifyConnectCodeResult> {
  const normalized = normalizeConnectCode(rawCode);
  if (!normalized) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CONNECT_CODE',
      error: 'Invalid or missing connect_code.',
    };
  }

  const db = deps.db || getDefaultDb();
  const nowMs = (deps.nowMs || Date.now)();
  const serverTimestampFn = deps.serverTimestampFn || (() => FieldValue.serverTimestamp());
  const resolveAccountFn =
    deps.resolveExternalAccountFn || (() => resolveEwityExternalAccount({ db }));

  const codeHash = hashConnectCode(normalized);
  const docRef = db.collection(EWITY_CONNECT_CODES_COLLECTION).doc(codeHash);
  const account = await resolveAccountFn();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    if (!snap.exists) {
      return {
        ok: false as const,
        status: 401 as const,
        code: 'INVALID_CONNECT_CODE',
        error: 'Invalid connection code.',
      };
    }

    const data = snap.data() || {};
    if (data.consumed === true || data.consumedAt != null || data.consumedAtMs != null) {
      return {
        ok: false as const,
        status: 409 as const,
        code: 'CONNECT_CODE_USED',
        error: 'This connection code has already been used.',
      };
    }

    const expiresAtMs = Number(data.expiresAtMs);
    if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
      return {
        ok: false as const,
        status: 410 as const,
        code: 'CONNECT_CODE_EXPIRED',
        error: 'This connection code has expired. Generate a new code and try again.',
      };
    }

    tx.update(docRef, {
      consumed: true,
      consumedAt: serverTimestampFn(),
      consumedAtMs: nowMs,
      updatedAt: serverTimestampFn(),
    });

    const storedAccountId =
      typeof data.externalAccountId === 'string' &&
      SAFE_EXTERNAL_ACCOUNT_ID_REGEX.test(data.externalAccountId)
        ? data.externalAccountId
        : account.external_account_id;

    return {
      ok: true as const,
      external_account_id: storedAccountId,
      display_name: account.display_name,
    };
  });
}
