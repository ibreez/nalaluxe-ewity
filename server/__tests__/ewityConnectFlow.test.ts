import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type RequestHandler } from 'express';

import type { AuthenticatedRequest } from '../authMiddleware.js';
import {
  EWITY_CONNECT_CODES_COLLECTION,
  EWITY_CONNECT_CODE_TTL_MS,
  EWITY_DEFAULT_DISPLAY_NAME,
  EWITY_DEFAULT_EXTERNAL_ACCOUNT_ID,
  generateEwityConnectionCode,
  getEwityConnectResponse,
  hashConnectCode,
  normalizeConnectCode,
  resolveEwityExternalAccount,
  verifyAndConsumeEwityConnectionCode,
  verifyEwityPlatformBearerToken,
  type EwityConnectDbLike,
  type EwityConnectDocRef,
  type EwityConnectDocSnap,
  type EwityConnectTransaction,
} from '../ewityConnectService.js';
import { createEwityInternalRouter } from '../ewityInternalRoutes.js';
import { createEwityAdminRouter } from '../ewityAdminProxyRoutes.js';
import { createEwitySyncProxyClient } from '../ewitySyncProxyClient.js';

const MOCK_PLATFORM_TOKEN = 'ewity_mock_platform_token_abc123456';
const MOCK_WEBHOOK_SECRET = 'ewity_mock_webhook_secret_xyz789';
const ALLOWED_SA = '1089093294645-compute@developer.gserviceaccount.com';
const UNAUTHORIZED_SA = 'rogue@other-project.iam.gserviceaccount.com';
const EXPECTED_AUDIENCE = 'https://ewity-sync-xowxsgulkq-as.a.run.app';
const VALID_OIDC_TOKEN = 'valid-mock-oidc-token';

function listen(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

/**
 * In-memory Firestore fake supporting `create()`, `get()`, and serialized
 * atomic `runTransaction()` with simulated async jitter to rigorously verify
 * race-condition safety against concurrent code redemption attempts.
 */
function createFakeConnectDb(initialDocs: Record<string, Record<string, unknown>> = {}) {
  const store = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(initialDocs)) {
    store.set(k, { ...v });
  }

  let txChain = Promise.resolve();

  const makeSnap = (docPath: string): EwityConnectDocSnap => {
    const data = store.get(docPath);
    return {
      exists: data !== undefined,
      data: () => (data ? { ...data } : undefined),
    };
  };

  const makeDocRef = (docPath: string): EwityConnectDocRef => ({
    async get() {
      return makeSnap(docPath);
    },
    async create(data: Record<string, unknown>) {
      if (store.has(docPath)) {
        const err = new Error('Document already exists') as Error & { code?: number };
        err.code = 6;
        throw err;
      }
      store.set(docPath, { ...data });
    },
  });

  const db: EwityConnectDbLike = {
    collection(name: string) {
      return {
        doc(id: string) {
          return makeDocRef(`${name}/${id}`);
        },
      };
    },
    doc(docPath: string) {
      return {
        async get() {
          return makeSnap(docPath);
        },
      };
    },
    runTransaction<T>(fn: (tx: EwityConnectTransaction) => Promise<T>): Promise<T> {
      const run = txChain.then(async () => {
        const pendingWrites: Array<{ path: string; data: Record<string, unknown> }> = [];
        const tx: EwityConnectTransaction = {
          async get(ref: EwityConnectDocRef) {
            await new Promise((r) => setTimeout(r, 5));
            return ref.get();
          },
          update(ref: EwityConnectDocRef, data: Record<string, unknown>) {
            pendingWrites.push({
              path: (ref as unknown as { __path: string }).__path,
              data,
            });
          },
        };
        // Track exact docPath on fake ref for updates
        const origGet = tx.get.bind(tx);
        tx.get = async (ref) => origGet(ref);
        const result = await fn(tx);
        for (const w of pendingWrites) {
          const existing = store.get(w.path) || {};
          store.set(w.path, { ...existing, ...w.data });
        }
        return result;
      });
      txChain = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };

  // Attach __path to doc refs so tx.update maps to exact store key
  const origCollection = db.collection.bind(db);
  db.collection = (name: string) => ({
    doc(id: string) {
      const ref = origCollection(name).doc(id);
      Object.defineProperty(ref, '__path', { value: `${name}/${id}` });
      return ref;
    },
  });

  return { db, store };
}

function createMockRequireAdmin(): RequestHandler {
  return (req: AuthenticatedRequest, res, next) => {
    const header = req.header('authorization') || '';
    if (header === 'Bearer admin-token') {
      req.authUser = {
        uid: 'admin_uid_1',
        email: 'admin@nalaluxe.test',
        emailVerified: true,
        role: 'admin',
      };
      next();
      return;
    }
    if (header === 'Bearer customer-token') {
      res.status(403).json({ error: 'Administrator access required.', code: 'FORBIDDEN' });
      return;
    }
    res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
  };
}

test('1. Bearer auth strictly verifies EWITY_PLATFORM_TOKEN and rejects missing/wrong/secret tokens', () => {
  assert.deepEqual(
    verifyEwityPlatformBearerToken(`Bearer ${MOCK_PLATFORM_TOKEN}`, MOCK_PLATFORM_TOKEN),
    { ok: true }
  );
  assert.deepEqual(
    verifyEwityPlatformBearerToken(`bearer ${MOCK_PLATFORM_TOKEN}`, MOCK_PLATFORM_TOKEN),
    { ok: true }
  );

  const missing = verifyEwityPlatformBearerToken(undefined, MOCK_PLATFORM_TOKEN);
  assert.equal(missing.ok, false);
  if (missing.ok === false) assert.equal(missing.status, 401);

  const wrongScheme = verifyEwityPlatformBearerToken(
    `Basic ${MOCK_PLATFORM_TOKEN}`,
    MOCK_PLATFORM_TOKEN
  );
  assert.equal(wrongScheme.ok, false);
  if (wrongScheme.ok === false) assert.equal(wrongScheme.status, 401);

  const webhookSecretUsed = verifyEwityPlatformBearerToken(
    `Bearer ${MOCK_WEBHOOK_SECRET}`,
    MOCK_PLATFORM_TOKEN
  );
  assert.equal(webhookSecretUsed.ok, false);
  if (webhookSecretUsed.ok === false) assert.equal(webhookSecretUsed.status, 401);

  const extraSpaces = verifyEwityPlatformBearerToken(
    `Bearer ${MOCK_PLATFORM_TOKEN} extra`,
    MOCK_PLATFORM_TOKEN
  );
  assert.equal(extraSpaces.ok, false);
  if (extraSpaces.ok === false) assert.equal(extraSpaces.status, 401);

  const unconfigured = verifyEwityPlatformBearerToken(`Bearer ${MOCK_PLATFORM_TOKEN}`, '');
  assert.equal(unconfigured.ok, false);
  if (unconfigured.ok === false) {
    assert.equal(unconfigured.status, 503);
    assert.equal(unconfigured.code, 'CONNECT_NOT_CONFIGURED');
  }
});

test('2. Pairing code generation uses high entropy, stores only SHA-256 hash, sets 10-min TTL, and never invalidates other admins', async () => {
  const { db, store } = createFakeConnectDb();
  const baseNow = 1_760_000_000_000;

  const logsCaptured: string[] = [];
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  console.log = (...args) => logsCaptured.push(args.join(' '));
  console.info = (...args) => logsCaptured.push(args.join(' '));
  console.warn = (...args) => logsCaptured.push(args.join(' '));

  try {
    const first = await generateEwityConnectionCode(
      { actorUid: 'admin_a', actorEmail: 'a@nalaluxe.test' },
      { db, nowMs: () => baseNow, serverTimestampFn: () => 'SERVER_TS' }
    );
    const second = await generateEwityConnectionCode(
      { actorUid: 'admin_b', actorEmail: 'b@nalaluxe.test' },
      { db, nowMs: () => baseNow + 1000, serverTimestampFn: () => 'SERVER_TS' }
    );

    assert.notEqual(first.code, second.code);
    assert.match(first.code, /^NLX-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}){3}$/);
    assert.equal(first.expiresInSeconds, 600);
    assert.equal(first.singleUse, true);
    assert.equal(first.externalAccountId, EWITY_DEFAULT_EXTERNAL_ACCOUNT_ID);
    assert.equal(first.externalAccountId, second.externalAccountId);
    assert.equal(new Date(first.expiresAt).getTime(), baseNow + EWITY_CONNECT_CODE_TTL_MS);

    // Ensure both records exist independently in Firestore (no invalidation of admin_a by admin_b)
    assert.equal(store.size, 2);

    const normalized1 = normalizeConnectCode(first.code)!;
    const hash1 = hashConnectCode(normalized1);
    const docPath1 = `${EWITY_CONNECT_CODES_COLLECTION}/${hash1}`;
    const stored1 = store.get(docPath1);
    assert.ok(stored1, 'Document must be keyed strictly by SHA-256 hash');
    assert.equal(stored1.codeHash, hash1);
    assert.equal(stored1.createdByUid, 'admin_a');
    assert.equal(stored1.consumed, false);
    assert.equal(stored1.expiresAtMs, baseNow + EWITY_CONNECT_CODE_TTL_MS);

    // Verify plaintext code NEVER appears anywhere in stored Firestore data or logs
    const serializedStore = JSON.stringify(Array.from(store.entries()));
    assert.ok(!serializedStore.includes(first.code));
    assert.ok(!serializedStore.includes(normalized1));
    assert.ok(!serializedStore.includes(second.code));
    assert.ok(!logsCaptured.join('\n').includes(first.code));
    assert.ok(!logsCaptured.join('\n').includes(second.code));

    // Confirm admin_a's code still verifies even after admin_b generated a new code
    const verifyA = await verifyAndConsumeEwityConnectionCode(first.code, {
      db,
      nowMs: () => baseNow + 2000,
      serverTimestampFn: () => 'SERVER_TS',
    });
    assert.deepEqual(verifyA, {
      ok: true,
      external_account_id: EWITY_DEFAULT_EXTERNAL_ACCOUNT_ID,
      display_name: EWITY_DEFAULT_DISPLAY_NAME,
    });
  } finally {
    console.log = origLog;
    console.info = origInfo;
    console.warn = origWarn;
  }
});

test('3. Normalization tolerates case/spaces/hyphens while rejecting malformed or oversized codes', async () => {
  const { db } = createFakeConnectDb();
  const baseNow = 1_760_000_000_000;
  const generated = await generateEwityConnectionCode(
    { actorUid: 'admin_1' },
    { db, nowMs: () => baseNow, serverTimestampFn: () => 'TS' }
  );

  // Lowercase with spaces instead of hyphens still normalizes and redeems
  const messyInput = `  ${generated.code.toLowerCase().replace(/-/g, ' ')}  `;
  assert.equal(normalizeConnectCode(messyInput), normalizeConnectCode(generated.code));

  const malformed = [null, undefined, 12345, '', '   ', 'NLX-BAD', 'A'.repeat(100), 'NLX-0000-1111-OOOO-IIII'];
  for (const bad of malformed) {
    const res = await verifyAndConsumeEwityConnectionCode(bad, { db, nowMs: () => baseNow });
    assert.equal(res.ok, false);
    if (res.ok === false) assert.equal(res.status, 400);
  }

  const ok = await verifyAndConsumeEwityConnectionCode(messyInput, {
    db,
    nowMs: () => baseNow + 1000,
    serverTimestampFn: () => 'TS',
  });
  assert.equal(ok.ok, true);
});

test('4. Unknown, expired (server time), and reused pairing codes are rejected cleanly', async () => {
  const { db } = createFakeConnectDb();
  const baseNow = 1_760_000_000_000;

  // Unknown well-formed code -> 401
  const unknown = await verifyAndConsumeEwityConnectionCode('NLX-2222-3333-4444-5555', {
    db,
    nowMs: () => baseNow,
  });
  assert.equal(unknown.ok, false);
  if (unknown.ok === false) {
    assert.equal(unknown.status, 401);
    assert.equal(unknown.code, 'INVALID_CONNECT_CODE');
  }

  // Expired code -> 410 (enforced using server time >= expiresAtMs)
  const expCode = await generateEwityConnectionCode(
    { actorUid: 'admin_1' },
    { db, nowMs: () => baseNow, serverTimestampFn: () => 'TS' }
  );
  const expired = await verifyAndConsumeEwityConnectionCode(expCode.code, {
    db,
    nowMs: () => baseNow + EWITY_CONNECT_CODE_TTL_MS,
  });
  assert.equal(expired.ok, false);
  if (expired.ok === false) {
    assert.equal(expired.status, 410);
    assert.equal(expired.code, 'CONNECT_CODE_EXPIRED');
  }

  // Consumed code -> 409
  const liveCode = await generateEwityConnectionCode(
    { actorUid: 'admin_1' },
    { db, nowMs: () => baseNow, serverTimestampFn: () => 'TS' }
  );
  const firstUse = await verifyAndConsumeEwityConnectionCode(liveCode.code, {
    db,
    nowMs: () => baseNow + 5000,
    serverTimestampFn: () => 'TS',
  });
  assert.equal(firstUse.ok, true);

  const secondUse = await verifyAndConsumeEwityConnectionCode(liveCode.code, {
    db,
    nowMs: () => baseNow + 6000,
    serverTimestampFn: () => 'TS',
  });
  assert.equal(secondUse.ok, false);
  if (secondUse.ok === false) {
    assert.equal(secondUse.status, 409);
    assert.equal(secondUse.code, 'CONNECT_CODE_USED');
  }
});

test('5. Concurrent simultaneous POST verifications allow strictly ONE atomic redemption', async () => {
  const { db } = createFakeConnectDb();
  const baseNow = 1_760_000_000_000;
  const generated = await generateEwityConnectionCode(
    { actorUid: 'admin_1' },
    { db, nowMs: () => baseNow, serverTimestampFn: () => 'TS' }
  );

  const attempts = await Promise.all(
    Array.from({ length: 5 }, () =>
      verifyAndConsumeEwityConnectionCode(generated.code, {
        db,
        nowMs: () => baseNow + 1000,
        serverTimestampFn: () => 'TS',
      })
    )
  );

  const succeeded = attempts.filter((r) => r.ok === true);
  const rejectedUsed = attempts.filter((r) => r.ok === false && r.status === 409);

  assert.equal(succeeded.length, 1, 'Exactly one concurrent redemption may succeed');
  assert.equal(rejectedUsed.length, 4, 'All losing concurrent attempts must return 409 used');
});

test('6. External account ID stays stable across reconnects and display_name avoids inventing from email', async () => {
  const { db: emailDb } = createFakeConnectDb({
    'settings/email': { fromName: 'owner@nalaluxe.mv' },
  });
  const accFromEmail = await resolveEwityExternalAccount({ db: emailDb });
  assert.equal(accFromEmail.external_account_id, EWITY_DEFAULT_EXTERNAL_ACCOUNT_ID);
  assert.equal(accFromEmail.display_name, EWITY_DEFAULT_DISPLAY_NAME);

  const { db: brandDb } = createFakeConnectDb({
    'settings/email': { fromName: 'NalaLuxe Boutique' },
  });
  const accFromBrand = await resolveEwityExternalAccount({ db: brandDb });
  assert.equal(accFromBrand.external_account_id, EWITY_DEFAULT_EXTERNAL_ACCOUNT_ID);
  assert.equal(accFromBrand.display_name, 'NalaLuxe Boutique');
});

test('7. Internal OIDC route, admin proxy mode, and standalone/owner mode enforce strict auth and audit safely', async () => {
  const { db } = createFakeConnectDb();
  const auditLogs: Array<{
    actorUid: string;
    actorEmail: string | null;
    action: string;
    target: string;
    metadata?: Record<string, unknown>;
  }> = [];

  const internalApp = express();
  internalApp.use(express.json());
  internalApp.use(
    '/api/internal/ewity',
    createEwityInternalRouter({
      authDeps: {
        getAllowedCallerSasFn: () => [ALLOWED_SA],
        getExpectedAudienceFn: () => EXPECTED_AUDIENCE,
        verifyIdTokenFn: async (token) => {
          if (token === VALID_OIDC_TOKEN) {
            return {
              iss: 'https://accounts.google.com',
              aud: EXPECTED_AUDIENCE,
              email: ALLOWED_SA,
              email_verified: true,
              sub: '1234',
            };
          }
          if (token === 'rogue-sa-token') {
            return {
              iss: 'https://accounts.google.com',
              aud: EXPECTED_AUDIENCE,
              email: UNAUTHORIZED_SA,
              email_verified: true,
              sub: '9999',
            };
          }
          throw new Error('Bad token');
        },
      },
      generateConnectionCodeFn: (params) =>
        generateEwityConnectionCode(params, { db, serverTimestampFn: () => 'TS' }),
      writeAuditLogFn: async (actorUid, actorEmail, action, target, metadata) => {
        auditLogs.push({ actorUid, actorEmail, action, target, metadata });
      },
    })
  );
  const internal = await listen(internalApp);

  const proxyClient = createEwitySyncProxyClient({
    getServiceUrlFn: () => internal.baseUrl,
    getAudienceFn: () => EXPECTED_AUDIENCE,
    getIdTokenFn: async () => VALID_OIDC_TOKEN,
  });

  const proxyAdminApp = express();
  proxyAdminApp.use(express.json());
  proxyAdminApp.use(
    '/api/admin',
    createEwityAdminRouter({
      requireAdminMiddleware: createMockRequireAdmin(),
      isProxyModeFn: () => true,
      proxyClient,
    })
  );
  const proxyAdmin = await listen(proxyAdminApp);

  const ownerAdminApp = express();
  ownerAdminApp.use(express.json());
  ownerAdminApp.use(
    '/api/admin',
    createEwityAdminRouter({
      requireAdminMiddleware: createMockRequireAdmin(),
      isProxyModeFn: () => false,
      generateConnectionCodeFn: (params) =>
        generateEwityConnectionCode(params, { db, serverTimestampFn: () => 'TS' }),
      writeAuditLogFn: async (actorUid, actorEmail, action, target, metadata) => {
        auditLogs.push({ actorUid, actorEmail, action, target, metadata });
      },
    })
  );
  const ownerAdmin = await listen(ownerAdminApp);

  try {
    // Internal rejects missing, platform token, and non-allowlisted SA
    assert.equal(
      (await fetch(`${internal.baseUrl}/api/internal/ewity/connection-code`, { method: 'POST' }))
        .status,
      401
    );
    assert.equal(
      (
        await fetch(`${internal.baseUrl}/api/internal/ewity/connection-code`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${MOCK_PLATFORM_TOKEN}` },
        })
      ).status,
      401
    );
    assert.equal(
      (
        await fetch(`${internal.baseUrl}/api/internal/ewity/connection-code`, {
          method: 'POST',
          headers: { Authorization: 'Bearer rogue-sa-token' },
        })
      ).status,
      403
    );

    // Admin proxy rejects unauthenticated (401) and customer (403)
    assert.equal(
      (
        await fetch(`${proxyAdmin.baseUrl}/api/admin/integrations/ewity/connection-code`, {
          method: 'POST',
        })
      ).status,
      401
    );
    assert.equal(
      (
        await fetch(`${proxyAdmin.baseUrl}/api/admin/integrations/ewity/connection-code`, {
          method: 'POST',
          headers: { Authorization: 'Bearer customer-token' },
        })
      ).status,
      403
    );

    // Admin proxy succeeds via OIDC, forwards actor headers, does not strip `code`, no-store header set
    const proxyRes = await fetch(
      `${proxyAdmin.baseUrl}/api/admin/integrations/ewity/connection-code`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-token' },
      }
    );
    assert.equal(proxyRes.status, 201);
    assert.equal(proxyRes.headers.get('cache-control'), 'no-store');
    const proxyBody = (await proxyRes.json()) as {
      code: string;
      expiresAt: string;
      expiresInSeconds: number;
      externalAccountId: string;
    };
    assert.match(proxyBody.code, /^NLX-/);
    assert.equal(proxyBody.expiresInSeconds, 600);
    assert.equal(proxyBody.externalAccountId, EWITY_DEFAULT_EXTERNAL_ACCOUNT_ID);

    // Owner/standalone mode generates locally
    const ownerRes = await fetch(
      `${ownerAdmin.baseUrl}/api/admin/integrations/ewity/connection-code`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-token' },
      }
    );
    assert.equal(ownerRes.status, 201);
    assert.equal(ownerRes.headers.get('cache-control'), 'no-store');
    const ownerBody = (await ownerRes.json()) as { code: string };
    assert.match(ownerBody.code, /^NLX-/);

    // Audit logs recorded action + actor WITHOUT plaintext code or hash
    assert.equal(auditLogs.length, 2);
    for (const entry of auditLogs) {
      assert.equal(entry.action, 'ewity.connect_code.generated');
      assert.equal(entry.actorUid, 'admin_uid_1');
      assert.equal(entry.actorEmail, 'admin@nalaluxe.test');
      const serialized = JSON.stringify(entry);
      assert.ok(!serialized.includes(proxyBody.code));
      assert.ok(!serialized.includes(ownerBody.code));
      assert.ok(!serialized.includes(hashConnectCode(normalizeConnectCode(proxyBody.code)!)));
      assert.ok(!serialized.includes(hashConnectCode(normalizeConnectCode(ownerBody.code)!)));
    }
  } finally {
    await Promise.all([
      closeServer(internal.server),
      closeServer(proxyAdmin.server),
      closeServer(ownerAdmin.server),
    ]);
  }
});

test('8. Public Connect GET/POST contract returns exact payloads, requires Bearer (not HMAC), and honors proxy guard', async () => {
  const { db } = createFakeConnectDb();
  const baseNow = 1_760_000_000_000;
  let proxyMode = false;

  const app = express();
  app.use(express.json());
  const guard = (res: express.Response) => {
    if (!proxyMode) return false;
    res.status(503).json({
      error: 'Moved to ewity-sync',
      code: 'EWITY_ENDPOINT_MOVED',
    });
    return true;
  };

  app.get('/api/integrations/ewity/connect', (req, res) => {
    if (guard(res)) return;
    res.setHeader('Cache-Control', 'no-store');
    const auth = verifyEwityPlatformBearerToken(req.header('authorization'), MOCK_PLATFORM_TOKEN);
    if (auth.ok === false) return res.status(auth.status).json({ error: auth.error, code: auth.code });
    return res.status(200).json(getEwityConnectResponse());
  });

  app.post('/api/integrations/ewity/connect', async (req, res) => {
    if (guard(res)) return;
    res.setHeader('Cache-Control', 'no-store');
    const auth = verifyEwityPlatformBearerToken(req.header('authorization'), MOCK_PLATFORM_TOKEN);
    if (auth.ok === false) return res.status(auth.status).json({ error: auth.error, code: auth.code });
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Invalid JSON body.', code: 'INVALID_CONNECT_CODE' });
    }
    const result = await verifyAndConsumeEwityConnectionCode(req.body.connect_code, {
      db,
      nowMs: () => baseNow + 1000,
      serverTimestampFn: () => 'TS',
    });
    if (result.ok === false) return res.status(result.status).json({ error: result.error, code: result.code });
    return res.status(200).json({
      external_account_id: result.external_account_id,
      display_name: result.display_name,
    });
  });

  const srv = await listen(app);
  try {
    // Missing/invalid bearer -> 401
    assert.equal((await fetch(`${srv.baseUrl}/api/integrations/ewity/connect`)).status, 401);
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/integrations/ewity/connect`, {
          headers: { Authorization: 'Bearer wrong' },
        })
      ).status,
      401
    );

    // GET with valid bearer returns ONLY instructions and code_label
    const getRes = await fetch(`${srv.baseUrl}/api/integrations/ewity/connect`, {
      headers: { Authorization: `Bearer ${MOCK_PLATFORM_TOKEN}` },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('cache-control'), 'no-store');
    const getBody = (await getRes.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(getBody).sort(), ['code_label', 'instructions']);
    assert.ok(typeof getBody.instructions === 'string' && getBody.instructions.length > 10);
    assert.ok(typeof getBody.code_label === 'string' && getBody.code_label.length > 3);

    // POST valid code (NO webhook HMAC header needed)
    const generated = await generateEwityConnectionCode(
      { actorUid: 'admin_1' },
      { db, nowMs: () => baseNow, serverTimestampFn: () => 'TS' }
    );
    const postRes = await fetch(`${srv.baseUrl}/api/integrations/ewity/connect`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MOCK_PLATFORM_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ connect_code: generated.code }),
    });
    assert.equal(postRes.status, 200);
    assert.equal(postRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await postRes.json(), {
      external_account_id: EWITY_DEFAULT_EXTERNAL_ACCOUNT_ID,
      display_name: EWITY_DEFAULT_DISPLAY_NAME,
    });

    // POST replay returns 409
    const replayRes = await fetch(`${srv.baseUrl}/api/integrations/ewity/connect`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MOCK_PLATFORM_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ connect_code: generated.code }),
    });
    assert.equal(replayRes.status, 409);

    // Proxy mode rejects public Connect with 503 EWITY_ENDPOINT_MOVED
    proxyMode = true;
    const proxyGet = await fetch(`${srv.baseUrl}/api/integrations/ewity/connect`);
    assert.equal(proxyGet.status, 503);
    assert.equal((await proxyGet.json()).code, 'EWITY_ENDPOINT_MOVED');
    const proxyPost = await fetch(`${srv.baseUrl}/api/integrations/ewity/connect`, {
      method: 'POST',
    });
    assert.equal(proxyPost.status, 503);
    assert.equal((await proxyPost.json()).code, 'EWITY_ENDPOINT_MOVED');
  } finally {
    await closeServer(srv.server);
  }
});

test('9. Firestore rules deny all client access to ewity_connect_codes and server.ts keeps Connect strictly separated from HMAC', () => {
  const rules = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
  assert.match(rules, /match\s+\/ewity_connect_codes\/\{codeHash\}\s*\{[^}]*allow\s+read,\s*write:\s*if\s+false;/);

  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const connectStart = serverSrc.indexOf("app.get('/api/integrations/ewity/connect'");
  const appUiStart = serverSrc.indexOf("app.get('/api/integrations/ewity/app-ui'");
  assert.ok(connectStart > 0 && appUiStart > connectStart);
  const connectSection = serverSrc.slice(connectStart, appUiStart);
  assert.ok(connectSection.includes('verifyEwityPlatformBearerToken'));
  assert.ok(connectSection.includes('guardEwityPublicEndpoint'));
  assert.ok(!connectSection.includes('verifyEwityWebhookSignature'));
  assert.ok(!connectSection.includes('verifyEwityContextJwt'));

  const adminEwitySrc = fs.readFileSync(
    path.join(process.cwd(), 'src/pages/admin/AdminEwity.tsx'),
    'utf8'
  );
  assert.ok(adminEwitySrc.includes("authFetch('/api/admin/integrations/ewity/connection-code'"));
  assert.ok(!adminEwitySrc.includes('EWITY_PLATFORM_TOKEN ='));
});
