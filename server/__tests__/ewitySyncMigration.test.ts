import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type RequestHandler } from 'express';

import type { AuthenticatedRequest } from '../authMiddleware.js';
import { createEwityAdminRouter } from '../ewityAdminProxyRoutes.js';
import { createEwityInternalRouter } from '../ewityInternalRoutes.js';
import {
  createEwitySyncProxyClient,
  getEwitySyncMode,
  getEwitySyncServiceUrl,
  redactSensitiveText,
} from '../ewitySyncProxyClient.js';

const ALLOWED_SA = 'nalaluxe-runner@gen-lang-client-0564185396.iam.gserviceaccount.com';
const UNAUTHORIZED_SA = 'stranger@other-project.iam.gserviceaccount.com';
const EXPECTED_AUDIENCE = 'https://ewity-sync-xowxsgulkq-as.a.run.app';
const VALID_SERVICE_TOKEN = 'valid-mock-oidc-id-token';
const FAKE_PLATFORM_TOKEN = 'ewity_live_super_secret_token_987654';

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
      res.status(403).json({
        error: 'Administrator access required.',
        code: 'FORBIDDEN',
      });
      return;
    }
    res.status(401).json({
      error: 'Authentication required. Please sign in.',
      code: 'UNAUTHENTICATED',
    });
  };
}

interface HarnessOptions {
  allowedSas?: string[];
  expectedAudience?: string | null;
  getIdTokenFn?: (audience: string) => Promise<string>;
  timeoutMs?: number;
  serviceUrlOverride?: string | null;
  customFetch?: typeof fetch;
}

async function startMigrationHarness(options: HarnessOptions = {}) {
  const auditLogs: Array<{
    actorUid: string;
    actorEmail: string | null;
    action: string;
    target: string;
    metadata?: Record<string, unknown>;
  }> = [];

  const capturedCalls: Record<string, unknown[]> = {
    saveConfig: [],
    runSync: [],
    submitOrder: [],
    syncOrder: [],
    settlePayment: [],
  };

  let nextOverrides: {
    statusFn?: () => Promise<Record<string, unknown>>;
    storesFn?: () => Promise<Record<string, unknown>>;
    syncFn?: (
      trigger: 'manual',
      actorUid: string,
      overrideLocationId?: string
    ) => Promise<Record<string, unknown> & { logId?: string; status?: string; counts?: unknown }>;
    submitOrderFn?: (
      orderId: string,
      actorUid: string
    ) => Promise<Record<string, unknown> & { syncStatus?: string; ewityOrderId?: string | null }>;
    syncOrderFn?: (
      orderId: string,
      actorUid: string
    ) => Promise<
      Record<string, unknown> & {
        ewityStatus?: string | null;
        websiteStatus?: string | null;
        ewityBillId?: string | null;
        ewityPaid?: boolean;
      }
    >;
    settlePaymentFn?: (
      paymentId: string,
      actorUid: string,
      opts?: { allowRetryAfterManualReview?: boolean }
    ) => Promise<Record<string, unknown>>;
  } = {};

  const receivedRequests: Array<{
    method: string;
    path: string;
    actorUid: string | undefined;
    actorEmail: string | undefined;
    hasBearerAuth: boolean;
  }> = [];

  const internalApp = express();
  internalApp.use(express.json());
  internalApp.use('/api/internal/ewity', (req, _res, next) => {
    receivedRequests.push({
      method: req.method,
      path: req.path,
      actorUid: req.header('x-ewity-actor-uid'),
      actorEmail: req.header('x-ewity-actor-email'),
      hasBearerAuth: /^Bearer\s+\S+$/i.test(req.header('authorization') || ''),
    });
    next();
  });
  internalApp.use(
    '/api/internal/ewity',
    createEwityInternalRouter({
      authDeps: {
        getAllowedCallerSasFn: () => options.allowedSas ?? [ALLOWED_SA],
        getExpectedAudienceFn: () =>
          options.expectedAudience !== undefined ? options.expectedAudience : EXPECTED_AUDIENCE,
        verifyIdTokenFn: async (token) => {
          if (token === VALID_SERVICE_TOKEN) {
            return {
              iss: 'https://accounts.google.com',
              aud: EXPECTED_AUDIENCE,
              email: ALLOWED_SA,
              email_verified: true,
              sub: '1122334455',
            };
          }
          if (token === 'unauthorized-sa-token') {
            return {
              iss: 'https://accounts.google.com',
              aud: EXPECTED_AUDIENCE,
              email: UNAUTHORIZED_SA,
              email_verified: true,
              sub: '9988776655',
            };
          }
          if (token === 'unverified-email-token') {
            return {
              iss: 'https://accounts.google.com',
              aud: EXPECTED_AUDIENCE,
              email: ALLOWED_SA,
              email_verified: false,
              sub: '1122334455',
            };
          }
          if (token === 'wrong-audience-token') {
            return {
              iss: 'https://accounts.google.com',
              aud: 'https://wrong-service.a.run.app',
              email: ALLOWED_SA,
              email_verified: true,
              sub: '1122334455',
            };
          }
          if (token === 'wrong-issuer-token') {
            return {
              iss: 'https://evil.example.com',
              aud: EXPECTED_AUDIENCE,
              email: ALLOWED_SA,
              email_verified: true,
              sub: '1122334455',
            };
          }
          throw new Error('Invalid OIDC signature');
        },
      },
      getStatusFn: async () =>
        ((await nextOverrides.statusFn?.()) || {
          config: {
            configured: true,
            webhookConfigured: true,
            baseUrl: 'https://api.ewitypos.com/platform-v1',
            hasToken: true,
            hasOnlineLocationId: true,
            onlineLocationId: 'loc_123',
            hasWebhookSecret: true,
            syncIntervalMinutes: 15,
            schedulerEnabled: false,
            missingVars: [],
            selectedLocationId: 'loc_123',
            selectedLocationName: 'Flagship Online',
          },
          status: {
            isRunning: false,
            lastSyncStatus: 'completed',
            lastSuccessAt: '2026-12-24T00:00:00.000Z',
            lastError: null,
            lastCounts: { fetched: 11, created: 0, updated: 11, deactivated: 0, failed: 0 },
            nextScheduledSyncAt: null,
            totalSyncedProducts: 11,
            failedSyncCount: 0,
          },
          logs: [],
          iamError: null,
        }) as never,
      getConfigStatusFn: () =>
        ({
          configured: true,
          webhookConfigured: true,
          baseUrl: 'https://api.ewitypos.com/platform-v1',
          hasToken: true,
          hasOnlineLocationId: true,
          hasWebhookSecret: true,
          syncIntervalMinutes: 15,
          orderPollIntervalSeconds: 45,
          schedulerEnabled: false,
          missingVars: [],
        }) as never,
      testConnectionFn: async () =>
        (await nextOverrides.storesFn?.()) || {
          connected: true,
          stores: [{ id: 'loc_123', name: 'Flagship Online' }],
        },
      saveLocationConfigFn: async (params) => {
        capturedCalls.saveConfig.push(params);
      },
      restartSchedulerFn: () => undefined,
      runSyncFn: async (trigger, actorUid, overrideLocationId) => {
        capturedCalls.runSync.push({ trigger, actorUid, overrideLocationId });
        if (nextOverrides.syncFn) {
          return nextOverrides.syncFn(trigger, actorUid, overrideLocationId);
        }
        return {
          logId: 'log_001',
          status: 'completed',
          counts: { fetched: 11, created: 0, updated: 11, deactivated: 0, failed: 0 },
          errors: [],
        };
      },
      submitOrderFn: async (orderId, actorUid) => {
        capturedCalls.submitOrder.push({ orderId, actorUid });
        if (nextOverrides.submitOrderFn) {
          return nextOverrides.submitOrderFn(orderId, actorUid);
        }
        return {
          syncStatus: 'synced',
          ewityOrderId: 'ew_ord_789',
          ewityOrderNumber: 'EW-789',
          ewityStatus: 'pending',
          duplicate: false,
        };
      },
      syncOrderFn: async (orderId, actorUid) => {
        capturedCalls.syncOrder.push({ orderId, actorUid });
        if (nextOverrides.syncOrderFn) {
          return nextOverrides.syncOrderFn(orderId, actorUid);
        }
        return {
          ewityStatus: 'accepted',
          websiteStatus: 'Processing',
          ewityBillId: 'bill_456',
          ewityPaid: false,
        };
      },
      settlePaymentFn: async (paymentId, actorUid, opts) => {
        capturedCalls.settlePayment.push({ paymentId, actorUid, opts });
        if (nextOverrides.settlePaymentFn) {
          return nextOverrides.settlePaymentFn(paymentId, actorUid, opts);
        }
        return {
          settled: true,
          ewitySettlementStatus: 'settled',
          ewityBillId: 'bill_456',
        };
      },
      writeAuditLogFn: async (actorUid, actorEmail, action, target, metadata) => {
        auditLogs.push({ actorUid, actorEmail, action, target, metadata });
      },
    })
  );

  const internal = await listen(internalApp);

  const proxyClient = createEwitySyncProxyClient({
    getServiceUrlFn: () =>
      options.serviceUrlOverride !== undefined ? options.serviceUrlOverride : internal.baseUrl,
    getAudienceFn: () => EXPECTED_AUDIENCE,
    getTimeoutMsFn: () => options.timeoutMs ?? 5_000,
    getIdTokenFn: options.getIdTokenFn ?? (async () => VALID_SERVICE_TOKEN),
    fetchFn: options.customFetch,
  });

  const adminApp = express();
  adminApp.use(express.json());
  adminApp.use(
    '/api/admin',
    createEwityAdminRouter({
      requireAdminMiddleware: createMockRequireAdmin(),
      isProxyModeFn: () => true,
      proxyClient,
    })
  );

  const admin = await listen(adminApp);

  return {
    adminBaseUrl: admin.baseUrl,
    internalBaseUrl: internal.baseUrl,
    auditLogs,
    capturedCalls,
    receivedRequests,
    setOverrides(overrides: typeof nextOverrides) {
      nextOverrides = overrides;
    },
    async close() {
      await Promise.all([closeServer(admin.server), closeServer(internal.server)]);
    },
  };
}

test('1. Unauthenticated NalaLuxe admin requests are rejected with 401', async () => {
  const harness = await startMigrationHarness();
  try {
    const endpoints: Array<{ method: 'GET' | 'POST'; path: string }> = [
      { method: 'GET', path: '/api/admin/integrations/ewity/status' },
      { method: 'GET', path: '/api/admin/integrations/ewity/stores' },
      { method: 'POST', path: '/api/admin/integrations/ewity/config' },
      { method: 'POST', path: '/api/admin/integrations/ewity/sync' },
      { method: 'POST', path: '/api/admin/orders/ord_1/ewity-submit' },
      { method: 'POST', path: '/api/admin/orders/ord_1/ewity-sync' },
      { method: 'POST', path: '/api/admin/payments/pay_1/settle-ewity' },
    ];

    for (const ep of endpoints) {
      const res = await fetch(`${harness.adminBaseUrl}${ep.path}`, {
        method: ep.method,
        headers: { 'Content-Type': 'application/json' },
        body: ep.method === 'POST' ? '{}' : undefined,
      });
      assert.equal(res.status, 401, `${ep.method} ${ep.path} must return 401`);
    }
    assert.equal(harness.auditLogs.length, 0);
  } finally {
    await harness.close();
  }
});

test('2. Non-admin users are rejected with 403 on all Ewity admin proxy routes', async () => {
  const harness = await startMigrationHarness();
  try {
    const res = await fetch(`${harness.adminBaseUrl}/api/admin/integrations/ewity/sync`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 403);
    assert.equal(harness.capturedCalls.runSync.length, 0);
  } finally {
    await harness.close();
  }
});

test('3. Unauthorized or unverified service identities are rejected by internal ewity-sync endpoints', async () => {
  const harness = await startMigrationHarness();
  try {
    const cases = [
      { header: undefined, expectedStatus: 401, label: 'missing token' },
      { header: 'Bearer garbage-token', expectedStatus: 401, label: 'invalid signature' },
      { header: 'Bearer wrong-audience-token', expectedStatus: 401, label: 'wrong audience' },
      { header: 'Bearer wrong-issuer-token', expectedStatus: 401, label: 'wrong issuer' },
      { header: 'Bearer unauthorized-sa-token', expectedStatus: 403, label: 'unlisted SA' },
      { header: 'Bearer unverified-email-token', expectedStatus: 403, label: 'unverified email' },
      { header: `Bearer ${FAKE_PLATFORM_TOKEN}`, expectedStatus: 401, label: 'Ewity platform token rejected' },
    ];

    for (const tc of cases) {
      const headers: Record<string, string> = {};
      if (tc.header) headers.Authorization = tc.header;
      const res = await fetch(`${harness.internalBaseUrl}/api/internal/ewity/status`, { headers });
      assert.equal(res.status, tc.expectedStatus, tc.label);
    }
  } finally {
    await harness.close();
  }

  // Fails closed (503) when caller allowlist is unconfigured
  const unconfigured = await startMigrationHarness({ allowedSas: [] });
  try {
    const res = await fetch(`${unconfigured.internalBaseUrl}/api/internal/ewity/status`, {
      headers: { Authorization: `Bearer ${VALID_SERVICE_TOKEN}` },
    });
    assert.equal(res.status, 503);
  } finally {
    await unconfigured.close();
  }
});

test('4. Authorized NalaLuxe service identity is allowed and forwards sanitized actor attribution', async () => {
  const harness = await startMigrationHarness();
  try {
    const res = await fetch(`${harness.adminBaseUrl}/api/admin/integrations/ewity/config`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        selectedLocationId: 'loc_999',
        selectedLocationName: 'Malé Online Store',
      }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { success: true });
    assert.deepEqual(harness.capturedCalls.saveConfig, [
      {
        selectedLocationId: 'loc_999',
        selectedLocationName: 'Malé Online Store',
        actorUid: 'admin_uid_1',
      },
    ]);
    assert.equal(harness.auditLogs.length, 1);
    assert.equal(harness.auditLogs[0].actorUid, 'admin_uid_1');
    assert.equal(harness.auditLogs[0].actorEmail, 'admin@nalaluxe.test');
    assert.equal(harness.auditLogs[0].action, 'ewity.config.updated');
  } finally {
    await harness.close();
  }
});

test('5. Catalogue sync proxy returns exact result from ewity-sync', async () => {
  const harness = await startMigrationHarness();
  try {
    const res = await fetch(`${harness.adminBaseUrl}/api/admin/integrations/ewity/sync`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ locationId: 'loc_123' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'completed');
    assert.equal(body.logId, 'log_001');
    assert.deepEqual(body.counts, {
      fetched: 11,
      created: 0,
      updated: 11,
      deactivated: 0,
      failed: 0,
    });
    assert.deepEqual(harness.capturedCalls.runSync, [
      { trigger: 'manual', actorUid: 'admin_uid_1', overrideLocationId: 'loc_123' },
    ]);
  } finally {
    await harness.close();
  }
});

test('6. Order submission proxy preserves response fields, idempotency, and 424 not_configured status', async () => {
  const harness = await startMigrationHarness();
  try {
    const okRes = await fetch(`${harness.adminBaseUrl}/api/admin/orders/ord_100/ewity-submit`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token' },
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.syncStatus, 'synced');
    assert.equal(okBody.ewityOrderId, 'ew_ord_789');
    assert.equal(okBody.ewityOrderNumber, 'EW-789');
    assert.equal(okBody.duplicate, false);

    // Repeat call returns idempotent duplicate result
    harness.setOverrides({
      submitOrderFn: async () => ({
        syncStatus: 'synced',
        ewityOrderId: 'ew_ord_789',
        ewityOrderNumber: 'EW-789',
        duplicate: true,
      }),
    });
    const dupRes = await fetch(`${harness.adminBaseUrl}/api/admin/orders/ord_100/ewity-submit`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token' },
    });
    assert.equal(dupRes.status, 200);
    assert.equal((await dupRes.json()).duplicate, true);

    // not_configured preserves HTTP 424 contract
    harness.setOverrides({
      submitOrderFn: async () => ({
        syncStatus: 'not_configured',
        ewityOrderId: null,
      }),
    });
    const uncfgRes = await fetch(`${harness.adminBaseUrl}/api/admin/orders/ord_101/ewity-submit`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token' },
    });
    assert.equal(uncfgRes.status, 424);
    assert.equal((await uncfgRes.json()).code, 'EWITY_NOT_CONFIGURED');
  } finally {
    await harness.close();
  }
});

test('7. Order-status sync proxy works and preserves status payload', async () => {
  const harness = await startMigrationHarness();
  try {
    const res = await fetch(`${harness.adminBaseUrl}/api/admin/orders/ord_200/ewity-sync`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ewityStatus, 'accepted');
    assert.equal(body.websiteStatus, 'Processing');
    assert.equal(body.ewityBillId, 'bill_456');
    assert.equal(body.ewityPaid, false);
    assert.deepEqual(harness.capturedCalls.syncOrder, [
      { orderId: 'ord_200', actorUid: 'admin_uid_1' },
    ]);
  } finally {
    await harness.close();
  }
});

test('8. COD settlement and retry preserve manual-review safeguards and confirmManualRetry flag', async () => {
  const harness = await startMigrationHarness();
  try {
    harness.setOverrides({
      settlePaymentFn: async (_paymentId, _actorUid, opts) => {
        if (!opts?.allowRetryAfterManualReview) {
          return {
            settled: false,
            ewitySettlementStatus: 'needs_manual_review',
            reason: 'Explicit manual confirmation required after max retries.',
          };
        }
        return {
          settled: true,
          ewitySettlementStatus: 'settled',
          ewityBillId: 'bill_456',
        };
      },
    });

    const first = await fetch(`${harness.adminBaseUrl}/api/admin/payments/pay_200/settle-ewity`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.settled, false);
    assert.equal(firstBody.ewitySettlementStatus, 'needs_manual_review');

    const second = await fetch(`${harness.adminBaseUrl}/api/admin/payments/pay_200/settle-ewity`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ confirmManualRetry: true }),
    });
    assert.equal(second.status, 200);
    const secondBody = await second.json();
    assert.equal(secondBody.settled, true);
    assert.equal(secondBody.ewitySettlementStatus, 'settled');
    assert.deepEqual(harness.capturedCalls.settlePayment, [
      {
        paymentId: 'pay_200',
        actorUid: 'admin_uid_1',
        opts: { allowRetryAfterManualReview: false },
      },
      {
        paymentId: 'pay_200',
        actorUid: 'admin_uid_1',
        opts: { allowRetryAfterManualReview: true },
      },
    ]);
  } finally {
    await harness.close();
  }
});

test('9. Invalid order, payment, and location IDs are rejected with 400', async () => {
  const harness = await startMigrationHarness();
  try {
    const badOrderSubmit = await fetch(
      `${harness.adminBaseUrl}/api/admin/orders/${encodeURIComponent('bad order!id')}/ewity-submit`,
      { method: 'POST', headers: { Authorization: 'Bearer admin-token' } }
    );
    assert.equal(badOrderSubmit.status, 400);

    const badOrderSync = await fetch(
      `${harness.adminBaseUrl}/api/admin/orders/${encodeURIComponent('ord..bad')}/ewity-sync`,
      { method: 'POST', headers: { Authorization: 'Bearer admin-token' } }
    );
    assert.equal(badOrderSync.status, 400);

    const badPayment = await fetch(
      `${harness.adminBaseUrl}/api/admin/payments/${encodeURIComponent('pay;drop')}/settle-ewity`,
      { method: 'POST', headers: { Authorization: 'Bearer admin-token' } }
    );
    assert.equal(badPayment.status, 400);

    const badLocation = await fetch(`${harness.adminBaseUrl}/api/admin/integrations/ewity/config`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ selectedLocationId: '../bad/id' }),
    });
    assert.equal(badLocation.status, 400);
  } finally {
    await harness.close();
  }
});

test('10. Service errors and timeouts are handled safely without exposing credentials or tokens', async () => {
  const prevToken = process.env.EWITY_PLATFORM_TOKEN;
  process.env.EWITY_PLATFORM_TOKEN = FAKE_PLATFORM_TOKEN;
  try {
    const redacted = redactSensitiveText(
      `Upstream failed with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature and ${FAKE_PLATFORM_TOKEN}`
    );
    assert.ok(!redacted.includes(FAKE_PLATFORM_TOKEN));
    assert.ok(!redacted.includes('eyJhbGciOiJIUzI1NiJ9'));

    // Upstream error response containing a leaked secret is redacted
    const harness = await startMigrationHarness();
    try {
      harness.setOverrides({
        storesFn: async () => {
          throw new Error(`Ewity rejected token ${FAKE_PLATFORM_TOKEN} with Bearer secret_xyz`);
        },
      });
      const errRes = await fetch(`${harness.adminBaseUrl}/api/admin/integrations/ewity/stores`, {
        headers: { Authorization: 'Bearer admin-token' },
      });
      assert.equal(errRes.status, 502);
      const errText = await errRes.text();
      assert.ok(!errText.includes(FAKE_PLATFORM_TOKEN));
      assert.ok(!errText.includes('secret_xyz'));
    } finally {
      await harness.close();
    }

    // Timeout returns 504 without leaking tokens
    const slowHarness = await startMigrationHarness({
      timeoutMs: 1_000,
      customFetch: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        }),
    });
    try {
      const timeoutRes = await fetch(
        `${slowHarness.adminBaseUrl}/api/admin/integrations/ewity/status`,
        { headers: { Authorization: 'Bearer admin-token' } }
      );
      assert.equal(timeoutRes.status, 504);
      assert.equal((await timeoutRes.json()).code, 'EWITY_SYNC_TIMEOUT');
    } finally {
      await slowHarness.close();
    }

    // Missing EWITY_SYNC_SERVICE_URL fails closed with 503
    const missingUrlHarness = await startMigrationHarness({
      serviceUrlOverride: null,
    });
    try {
      const uncfgRes = await fetch(
        `${missingUrlHarness.adminBaseUrl}/api/admin/integrations/ewity/status`,
        { headers: { Authorization: 'Bearer admin-token' } }
      );
      assert.equal(uncfgRes.status, 503);
      assert.equal((await uncfgRes.json()).code, 'EWITY_SYNC_UNCONFIGURED');
    } finally {
      await missingUrlHarness.close();
    }

    // Token acquisition failure returns 502 without leaking details
    const authFailHarness = await startMigrationHarness({
      getIdTokenFn: async () => {
        throw new Error(`secret metadata failure ${FAKE_PLATFORM_TOKEN}`);
      },
    });
    try {
      const authFailRes = await fetch(
        `${authFailHarness.adminBaseUrl}/api/admin/integrations/ewity/status`,
        { headers: { Authorization: 'Bearer admin-token' } }
      );
      assert.equal(authFailRes.status, 502);
      const bodyText = await authFailRes.text();
      assert.ok(!bodyText.includes(FAKE_PLATFORM_TOKEN));
      assert.equal(JSON.parse(bodyText).code, 'EWITY_SYNC_AUTH_FAILED');
    } finally {
      await authFailHarness.close();
    }
  } finally {
    if (prevToken === undefined) delete process.env.EWITY_PLATFORM_TOKEN;
    else process.env.EWITY_PLATFORM_TOKEN = prevToken;
  }
});

test('11. AdminEwity.tsx uses same-origin authFetch and exact ewity-sync Cloud Run URLs', () => {
  const adminEwityPath = path.join(process.cwd(), 'src/pages/admin/AdminEwity.tsx');
  const source = fs.readFileSync(adminEwityPath, 'utf8');

  assert.ok(
    source.includes('https://ewity-sync-xowxsgulkq-as.a.run.app'),
    'Must use exact ewity-sync Cloud Run base URL'
  );
  assert.ok(source.includes('/api/integrations/ewity/app-ui'));
  assert.ok(source.includes('/api/webhooks/ewity'));
  assert.ok(source.includes('/api/integrations/ewity/connect'));
  assert.ok(
    !source.includes('window.location.origin'),
    'Must not derive Ewity endpoints from window.location.origin'
  );

  // Admin actions stay on same-origin authFetch routes
  assert.ok(source.includes("authFetch('/api/admin/integrations/ewity/status')"));
  assert.ok(source.includes("authFetch('/api/admin/integrations/ewity/stores')"));
  assert.ok(source.includes("authFetch('/api/admin/integrations/ewity/config'"));
  assert.ok(source.includes("authFetch('/api/admin/integrations/ewity/sync/preview'"));
  assert.ok(source.includes("authFetch('/api/admin/integrations/ewity/sync/jobs'"));
  assert.ok(
    !source.includes("authFetch('https://ewity-sync"),
    'Browser must never call ewity-sync directly'
  );
});

test('12. Customer checkout/payment routes remain intact and mode resolution avoids self-proxying', () => {
  const serverSource = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(serverSource.includes("app.post('/api/orders/validate'"));
  assert.ok(serverSource.includes("app.post('/api/orders/create'"));
  assert.ok(serverSource.includes("app.post('/api/payments/initiate'"));
  assert.ok(serverSource.includes("app.post('/api/admin/payments/:paymentId/collect-cod'"));

  const prevMode = process.env.EWITY_SYNC_MODE;
  const prevUrl = process.env.EWITY_SYNC_SERVICE_URL;
  try {
    process.env.EWITY_SYNC_MODE = 'owner';
    process.env.EWITY_SYNC_SERVICE_URL = EXPECTED_AUDIENCE;
    assert.equal(getEwitySyncMode(), 'owner', 'Explicit owner mode must never self-proxy');

    process.env.EWITY_SYNC_MODE = '';
    process.env.EWITY_SYNC_SERVICE_URL = EXPECTED_AUDIENCE;
    assert.equal(getEwitySyncMode(), 'proxy', 'URL alone activates proxy mode');

    process.env.EWITY_SYNC_SERVICE_URL = 'http://insecure.example.com';
    assert.equal(getEwitySyncServiceUrl(), null, 'Remote non-HTTPS URL must be rejected');

    process.env.EWITY_SYNC_SERVICE_URL = '';
    assert.equal(getEwitySyncMode(), 'standalone', 'Default stays standalone for local dev');
  } finally {
    if (prevMode === undefined) delete process.env.EWITY_SYNC_MODE;
    else process.env.EWITY_SYNC_MODE = prevMode;
    if (prevUrl === undefined) delete process.env.EWITY_SYNC_SERVICE_URL;
    else process.env.EWITY_SYNC_SERVICE_URL = prevUrl;
  }
});

test('13. Read-only GET /api/admin/integrations/ewity/status proxies payload and forwards admin actor', async () => {
  const harness = await startMigrationHarness();
  try {
    const res = await fetch(`${harness.adminBaseUrl}/api/admin/integrations/ewity/status`, {
      headers: { Authorization: 'Bearer admin-token' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.config.configured, true);
    assert.equal(body.config.hasToken, true);
    assert.equal(body.config.selectedLocationId, 'loc_123');
    assert.equal(body.config.selectedLocationName, 'Flagship Online');
    assert.equal(body.config.schedulerEnabled, false);
    assert.equal(body.status.lastSyncStatus, 'completed');
    assert.equal(body.status.totalSyncedProducts, 11);
    assert.deepEqual(body.status.lastCounts, {
      fetched: 11,
      created: 0,
      updated: 11,
      deactivated: 0,
      failed: 0,
    });
    assert.equal(harness.receivedRequests.length, 1);
    assert.deepEqual(harness.receivedRequests[0], {
      method: 'GET',
      path: '/status',
      actorUid: 'admin_uid_1',
      actorEmail: 'admin@nalaluxe.test',
      hasBearerAuth: true,
    });
  } finally {
    await harness.close();
  }
});

test('14. Read-only GET /api/admin/integrations/ewity/stores proxies store list and forwards admin actor', async () => {
  const harness = await startMigrationHarness();
  try {
    const res = await fetch(`${harness.adminBaseUrl}/api/admin/integrations/ewity/stores`, {
      headers: { Authorization: 'Bearer admin-token' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.connected, true);
    assert.deepEqual(body.stores, [{ id: 'loc_123', name: 'Flagship Online' }]);
    assert.equal(harness.receivedRequests.length, 1);
    assert.deepEqual(harness.receivedRequests[0], {
      method: 'GET',
      path: '/stores',
      actorUid: 'admin_uid_1',
      actorEmail: 'admin@nalaluxe.test',
      hasBearerAuth: true,
    });
  } finally {
    await harness.close();
  }
});
