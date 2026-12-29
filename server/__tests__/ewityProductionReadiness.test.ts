import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  acquireDistributedLease,
  LeaseLostError,
  releaseDistributedLease,
  renewDistributedLease,
  startLeaseHeartbeat,
} from '../db/distributedLease.js';
import {
  computeRetryDelayMs,
  EwityApiError,
  EwityClient,
  EWITY_HARD_MAX_RETRIES,
  EWITY_MAX_RETRY_DELAY_MS,
  getEwityConfig,
  parseRetryAfterMs,
} from '../ewityClient.js';
import {
  buildEwityCategoryIdentity,
  ensureCategory,
  getMaxDeactivationRatio,
  reconcileStaleSyncStatus,
  runFullCatalogueSync,
  upsertEwityProduct,
  validateCataloguePageResponse,
} from '../ewityCatalogueSyncService.js';
import {
  applyEwityOrderStatusUpdate,
  evaluateOrderStatusTransition,
  reconcilePendingEwityOrders,
  submitOrderToEwity,
} from '../ewityOrderService.js';
import {
  claimEwityWebhook,
  drainPendingCatalogueResync,
  PENDING_RESYNC_DOC_PATH,
  processClaimedEwityWebhook,
  STALE_RECEIVED_WEBHOOK_MS,
  verifyEwityWebhookSignature,
} from '../webhookService.js';
import {
  getActiveBackgroundJobCount,
  isEwitySchedulerActive,
  isEwitySchedulerEnabled,
  startEwityScheduler,
  stopEwityScheduler,
  trackBackgroundJob,
  waitForActiveEwityJobs,
} from '../schedulerService.js';
import {
  DEFAULT_MAX_EWITY_SETTLEMENT_ATTEMPTS,
  getMaxEwitySettlementAttempts,
  markOrderPaymentSettledFromEwity,
  reconcileAwaitingEwityPayments,
  recordPaymentInEwity,
} from '../payments/paymentService.js';

// ---------------------------------------------------------------------------
// Minimal deterministic in-memory Firestore fake (ZERO live database calls)
// ---------------------------------------------------------------------------

type DocData = Record<string, unknown>;

function applyFieldValue(existing: unknown, incoming: unknown): unknown {
  if (incoming && typeof incoming === 'object') {
    const ctorName = (incoming as { constructor?: { name?: string } }).constructor?.name || '';
    // firebase-admin NumericIncrementTransform carries `operand`
    if (ctorName === 'NumericIncrementTransform' && 'operand' in incoming) {
      const prev = typeof existing === 'number' && Number.isFinite(existing) ? existing : 0;
      const delta = Number((incoming as { operand: unknown }).operand || 0);
      return prev + delta;
    }
    if (ctorName === 'ServerTimestampTransform') {
      return new Date().toISOString();
    }
  }
  return incoming;
}

function assertNoUndefinedFirestoreValues(value: unknown, fieldPath: string = ''): void {
  if (value === undefined) {
    throw new Error(
      `Value for argument "data" is not a valid Firestore document. Cannot use "undefined" as a Firestore value (found in field "${fieldPath}").`
    );
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoUndefinedFirestoreValues(value[i], `${fieldPath}[${i}]`);
    }
    return;
  }
  const proto = Object.getPrototypeOf(value);
  // Only traverse plain objects so FieldValue transforms, Date, Buffer, etc. pass through.
  if (proto !== Object.prototype && proto !== null) {
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = fieldPath ? `${fieldPath}.${key}` : key;
    assertNoUndefinedFirestoreValues(entry, nextPath);
  }
}

function mergeDocData(base: DocData, patch: DocData, merge: boolean): DocData {
  assertNoUndefinedFirestoreValues(patch);
  const out: DocData = merge ? { ...base } : {};
  for (const [key, val] of Object.entries(patch)) {
    out[key] = applyFieldValue(base[key], val);
  }
  return out;
}

interface FilterSpec {
  field: string;
  op: '==' | 'in';
  value: unknown;
}

function createFakeFirestore(seed?: Record<string, DocData>) {
  const store = new Map<string, DocData>();
  let autoIdCounter = 0;
  let txQueue: Promise<unknown> = Promise.resolve();

  if (seed) {
    for (const [docPath, data] of Object.entries(seed)) {
      store.set(docPath, structuredClone(data));
    }
  }

  const makeSnap = (docPath: string) => {
    const parts = docPath.split('/');
    const id = parts[parts.length - 1];
    const data = store.get(docPath);
    return {
      id,
      ref: makeDocRef(docPath),
      exists: data !== undefined,
      data: () => (data ? structuredClone(data) : undefined),
    };
  };

  const makeDocRef = (docPath: string) => ({
    id: docPath.split('/').pop()!,
    path: docPath,
    get: async () => makeSnap(docPath),
    set: async (data: DocData, options?: { merge?: boolean }) => {
      const prev = store.get(docPath) || {};
      store.set(docPath, mergeDocData(prev, data, Boolean(options?.merge)));
    },
    delete: async () => {
      store.delete(docPath);
    },
  });

  const makeQuery = (collectionName: string, filters: FilterSpec[] = [], limitN?: number) => ({
    where: (field: string, op: '==' | 'in', value: unknown) =>
      makeQuery(collectionName, [...filters, { field, op, value }], limitN),
    limit: (n: number) => makeQuery(collectionName, filters, n),
    get: async () => {
      const prefix = `${collectionName}/`;
      const matches: ReturnType<typeof makeSnap>[] = [];
      for (const [docPath, data] of store.entries()) {
        if (!docPath.startsWith(prefix)) continue;
        const rest = docPath.slice(prefix.length);
        if (rest.includes('/')) continue;
        const ok = filters.every((f) => {
          const val = data[f.field];
          if (f.op === '==') return val === f.value;
          if (f.op === 'in' && Array.isArray(f.value)) return f.value.includes(val);
          return false;
        });
        if (ok) {
          matches.push(makeSnap(docPath));
        }
      }
      const docs = limitN !== undefined ? matches.slice(0, limitN) : matches;
      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
      };
    },
  });

  const db = {
    store,
    doc: (docPath: string) => makeDocRef(docPath),
    collection: (name: string) => ({
      doc: (id?: string) => {
        const finalId = id || `auto_${++autoIdCounter}`;
        return makeDocRef(`${name}/${finalId}`);
      },
      where: (field: string, op: '==' | 'in', value: unknown) =>
        makeQuery(name, [{ field, op, value }]),
      add: async (data: DocData) => {
        const ref = makeDocRef(`${name}/auto_${++autoIdCounter}`);
        await ref.set(data);
        return ref;
      },
      get: async () => makeQuery(name).get(),
    }),
    // Serialized transactions emulate Firestore optimistic concurrency isolation.
    runTransaction: async <T>(
      fn: (tx: {
        get: (ref: { path: string }) => Promise<ReturnType<typeof makeSnap>>;
        set: (ref: { path: string }, data: DocData, options?: { merge?: boolean }) => void;
      }) => Promise<T>
    ): Promise<T> => {
      const execute = async () => {
        const stagedWrites: Array<{ path: string; data: DocData; merge: boolean }> = [];
        const tx = {
          get: async (ref: { path: string }) => makeSnap(ref.path),
          set: (ref: { path: string }, data: DocData, options?: { merge?: boolean }) => {
            stagedWrites.push({ path: ref.path, data, merge: Boolean(options?.merge) });
          },
        };
        const result = await fn(tx);
        for (const w of stagedWrites) {
          const prev = store.get(w.path) || {};
          store.set(w.path, mergeDocData(prev, w.data, w.merge));
        }
        return result;
      };
      const next = txQueue.then(execute, execute);
      txQueue = next.catch(() => {});
      return next;
    },
  };

  return db;
}

// ---------------------------------------------------------------------------
// 1. Catalogue sync safety: empty, partial, threshold, missing pagination, malformed
// ---------------------------------------------------------------------------

test('Empty catalogue response preserves all active products', async () => {
  const fakeDb = createFakeFirestore({
    'products/p1': { ewityProductId: 'ew_1', ewityLocationId: 'loc_1', isActive: true, isAvailable: true, price: 250 },
    'products/p2': { ewityProductId: 'ew_2', ewityLocationId: 'loc_1', isActive: true, isAvailable: true, price: 500 },
  });

  const res = await runFullCatalogueSync('manual', 'test', 'loc_1', {
    db: fakeDb as never,
    skipLockCheck: true,
    getLocationCataloguePageFn: async () => ({
      data: [],
      pagination: { currentPage: 1, lastPage: 1, total: 0 },
    }),
  });

  assert.equal(res.counts.deactivated, 0);
  assert.equal(res.status, 'partial');
  assert.equal(fakeDb.store.get('products/p1')?.isActive, true);
  assert.equal(fakeDb.store.get('products/p2')?.isActive, true);
  assert.ok(res.errors.some((e) => /empty catalogue/i.test(e)));
});

test('Partial catalogue response exceeding threshold blocks mass deactivation', async () => {
  const prevRatio = process.env.EWITY_MAX_DEACTIVATION_RATIO;
  process.env.EWITY_MAX_DEACTIVATION_RATIO = '0.5';
  try {
    const fakeDb = createFakeFirestore({
      'products/p1': { ewityProductId: 'ew_1', ewityLocationId: 'loc_1', isActive: true, price: 100 },
      'products/p2': { ewityProductId: 'ew_2', ewityLocationId: 'loc_1', isActive: true, price: 100 },
      'products/p3': { ewityProductId: 'ew_3', ewityLocationId: 'loc_1', isActive: true, price: 100 },
      'products/p4': { ewityProductId: 'ew_4', ewityLocationId: 'loc_1', isActive: true, price: 100 },
    });

    // Only 1 of 4 products returned (75% would be deactivated > 50% threshold)
    const res = await runFullCatalogueSync('manual', 'test', 'loc_1', {
      db: fakeDb as never,
      skipLockCheck: true,
      getLocationCataloguePageFn: async () => ({
        data: [{ id: 'ew_1', name: 'Item 1', price: 120, is_active: true }],
        pagination: { currentPage: 1, lastPage: 1, total: 1 },
      }),
    });

    assert.equal(res.counts.deactivated, 0);
    assert.equal(res.status, 'partial');
    assert.equal(fakeDb.store.get('products/p2')?.isActive, true);
    assert.equal(fakeDb.store.get('products/p3')?.isActive, true);
    assert.equal(fakeDb.store.get('products/p4')?.isActive, true);
    assert.ok(res.errors.some((e) => /blocked mass product deactivation/i.test(e)));
  } finally {
    if (prevRatio === undefined) delete process.env.EWITY_MAX_DEACTIVATION_RATIO;
    else process.env.EWITY_MAX_DEACTIVATION_RATIO = prevRatio;
  }
});

test('Configurable deactivation threshold allows small valid deactivation', async () => {
  const fakeDb = createFakeFirestore({
    'products/p1': { ewityProductId: 'ew_1', ewityLocationId: 'loc_1', isActive: true, price: 100 },
    'products/p2': { ewityProductId: 'ew_2', ewityLocationId: 'loc_1', isActive: true, price: 100 },
    'products/p3': { ewityProductId: 'ew_3', ewityLocationId: 'loc_1', isActive: true, price: 100 },
    'products/p4': { ewityProductId: 'ew_4', ewityLocationId: 'loc_1', isActive: true, price: 100 },
  });

  // 3 of 4 returned -> 1/4 (25%) <= 50% threshold -> allowed
  const res = await runFullCatalogueSync('manual', 'test', 'loc_1', {
    db: fakeDb as never,
    skipLockCheck: true,
    maxDeactivationRatio: 0.5,
    getLocationCataloguePageFn: async () => ({
      data: [
        { id: 'ew_1', name: 'Item 1', price: 100, is_active: true },
        { id: 'ew_2', name: 'Item 2', price: 100, is_active: true },
        { id: 'ew_3', name: 'Item 3', price: 100, is_active: true },
      ],
      pagination: { currentPage: 1, lastPage: 1, total: 3 },
    }),
  });

  assert.equal(res.status, 'completed');
  assert.equal(res.counts.deactivated, 1);
  assert.equal(fakeDb.store.get('products/p4')?.isActive, false);
  assert.equal(fakeDb.store.get('products/p1')?.isActive, true);
});

test('Partial response where total > fetched blocks deactivation even with lastPage=1', async () => {
  const check = validateCataloguePageResponse(
    {
      data: [{ id: 'ew_1' }],
      pagination: { currentPage: 1, lastPage: 1, total: 10 },
    },
    1,
    100,
    0
  );
  assert.equal(check.paginationComplete, false);
  assert.ok(/partial catalogue/i.test(check.reason || ''));
});

test('Missing pagination metadata fails safely without deactivating products', async () => {
  const fakeDb = createFakeFirestore({
    'products/p1': { ewityProductId: 'ew_1', ewityLocationId: 'loc_1', isActive: true, price: 100 },
    'products/p2': { ewityProductId: 'ew_2', ewityLocationId: 'loc_1', isActive: true, price: 200 },
  });

  const res = await runFullCatalogueSync('manual', 'test', 'loc_1', {
    db: fakeDb as never,
    skipLockCheck: true,
    getLocationCataloguePageFn: async () => ({
      data: [{ id: 'ew_1', name: 'Item 1', price: 150, is_active: true }],
      // pagination intentionally omitted
    }),
  });

  assert.equal(res.counts.updated, 1);
  assert.equal(res.counts.deactivated, 0);
  assert.equal(res.status, 'partial');
  assert.equal(fakeDb.store.get('products/p1')?.price, 150);
  assert.equal(fakeDb.store.get('products/p2')?.isActive, true);
  assert.ok(res.errors.some((e) => /missing pagination/i.test(e)));
});

test('Malformed catalogue response fails safely and preserves active products', async () => {
  const fakeDb = createFakeFirestore({
    'products/p1': { ewityProductId: 'ew_1', ewityLocationId: 'loc_1', isActive: true, price: 300 },
  });

  const res = await runFullCatalogueSync('manual', 'test', 'loc_1', {
    db: fakeDb as never,
    skipLockCheck: true,
    getLocationCataloguePageFn: async () => ({ unexpected: true } as never),
  });

  assert.equal(res.status, 'failed');
  assert.equal(res.counts.deactivated, 0);
  assert.equal(fakeDb.store.get('products/p1')?.isActive, true);
});

test('getMaxDeactivationRatio defaults to 0.5 and honors valid overrides', () => {
  const prev = process.env.EWITY_MAX_DEACTIVATION_RATIO;
  try {
    delete process.env.EWITY_MAX_DEACTIVATION_RATIO;
    assert.equal(getMaxDeactivationRatio(), 0.5);
    process.env.EWITY_MAX_DEACTIVATION_RATIO = '0.25';
    assert.equal(getMaxDeactivationRatio(), 0.25);
    process.env.EWITY_MAX_DEACTIVATION_RATIO = '0';
    assert.equal(getMaxDeactivationRatio(), 0.5);
    process.env.EWITY_MAX_DEACTIVATION_RATIO = '1.5';
    assert.equal(getMaxDeactivationRatio(), 0.5);
  } finally {
    if (prev === undefined) delete process.env.EWITY_MAX_DEACTIVATION_RATIO;
    else process.env.EWITY_MAX_DEACTIVATION_RATIO = prev;
  }
});

// ---------------------------------------------------------------------------
// 2. Zero-price / missing-price preservation
// ---------------------------------------------------------------------------

test('Zero-price or missing-price payloads do not overwrite valid existing product or variant prices', async () => {
  const fakeDb = createFakeFirestore({
    'products/p1': {
      ewityProductId: 'ew_1',
      ewityLocationId: 'loc_1',
      name: 'Silk Scarf',
      price: 450,
      isActive: true,
      variants: [
        { id: 'var_1', ewityVariantId: 'var_1', price: 450, stock: 5 },
      ],
    },
  });

  const counts = { fetched: 0, created: 0, updated: 0, deactivated: 0, categoriesCreated: 0, failed: 0 };
  const errors: string[] = [];

  // Zero price
  await upsertEwityProduct(
    {
      id: 'ew_1',
      name: 'Silk Scarf',
      price: 0,
      variants: [{ id: 'var_1', price: 0, stock: 3 }],
    },
    'loc_1',
    new Map(),
    counts,
    new Set(),
    { db: fakeDb as never, errors }
  );

  let updated = fakeDb.store.get('products/p1')!;
  assert.equal(updated.price, 450);
  assert.equal((updated.variants as Array<{ price: number }>)[0].price, 450);
  assert.equal(errors.length, 1);

  // Missing price completely
  await upsertEwityProduct(
    {
      id: 'ew_1',
      name: 'Silk Scarf',
      variants: [{ id: 'var_1', stock: 2 }],
    },
    'loc_1',
    new Map(),
    counts,
    new Set(),
    { db: fakeDb as never, errors }
  );

  updated = fakeDb.store.get('products/p1')!;
  assert.equal(updated.price, 450);
  assert.equal((updated.variants as Array<{ price: number }>)[0].price, 450);
});

// ---------------------------------------------------------------------------
// 3. Order creation: concurrency lock + zero blind retries on ambiguous timeout/5xx
// ---------------------------------------------------------------------------

test('Concurrent checkout attempts produce exactly one Ewity order submission', async () => {
  const fakeDb = createFakeFirestore({
    'orders/ord_1': {
      orderNumber: 'NL-0001',
      status: 'Processing',
      ewitySyncStatus: 'not_configured',
      ewityOrderId: null,
      items: [{ ewityVariantId: 'var_1', quantity: 2, name: 'Scarf' }],
      shippingAddress: { phoneNumber: '7770001', fullName: 'Test User' },
    },
  });

  let createCalls = 0;
  const mockCreateOrder = async () => {
    createCalls += 1;
    await new Promise((r) => setTimeout(r, 40));
    return {
      data: { id: 'ew_ord_100', order_number: 'OD/100/1', status: 'pending' },
    };
  };

  const [r1, r2, r3] = await Promise.all([
    submitOrderToEwity('ord_1', 'checkout_1', {
      db: fakeDb as never,
      skipConfigCheck: true,
      getEffectiveLocationIdFn: async () => 'loc_1',
      createOrderFn: mockCreateOrder,
    }),
    submitOrderToEwity('ord_1', 'checkout_2', {
      db: fakeDb as never,
      skipConfigCheck: true,
      getEffectiveLocationIdFn: async () => 'loc_1',
      createOrderFn: mockCreateOrder,
    }),
    submitOrderToEwity('ord_1', 'admin_retry', {
      db: fakeDb as never,
      skipConfigCheck: true,
      getEffectiveLocationIdFn: async () => 'loc_1',
      createOrderFn: mockCreateOrder,
    }),
  ]);

  assert.equal(createCalls, 1);
  const statuses = [r1.syncStatus, r2.syncStatus, r3.syncStatus];
  assert.equal(statuses.filter((s) => s === 'synced').length, 1);
  assert.equal(statuses.filter((s) => s === 'submitting').length, 2);
  assert.equal(fakeDb.store.get('orders/ord_1')?.ewityOrderId, 'ew_ord_100');
});

test('EwityClient.createOrder performs zero automatic retries on timeout/5xx', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  const prevUrl = process.env.EWITY_API_BASE_URL;
  const prevToken = process.env.EWITY_PLATFORM_TOKEN;
  const prevLoc = process.env.EWITY_ONLINE_LOCATION_ID;

  process.env.EWITY_API_BASE_URL = 'https://mock.ewity.invalid/platform-v1';
  process.env.EWITY_PLATFORM_TOKEN = 'test-token-not-real';
  process.env.EWITY_ONLINE_LOCATION_ID = 'loc_1';

  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ message: 'Gateway timeout' }), {
      status: 504,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const client = new EwityClient();
    await assert.rejects(
      () =>
        client.createOrder({
          online_location_id: 'loc_1',
          fulfilment_type: 'pickup',
          customer: { mobile: '7770001' },
          lines: [{ variant_id: 'var_1', unit_quantity: 1 }],
        }),
      (err: unknown) => err instanceof EwityApiError && err.status === 504
    );
    assert.equal(fetchCalls, 1, 'createOrder must not retry on 504');
  } finally {
    globalThis.fetch = originalFetch;
    if (prevUrl === undefined) delete process.env.EWITY_API_BASE_URL;
    else process.env.EWITY_API_BASE_URL = prevUrl;
    if (prevToken === undefined) delete process.env.EWITY_PLATFORM_TOKEN;
    else process.env.EWITY_PLATFORM_TOKEN = prevToken;
    if (prevLoc === undefined) delete process.env.EWITY_ONLINE_LOCATION_ID;
    else process.env.EWITY_ONLINE_LOCATION_ID = prevLoc;
  }
});

test('Ambiguous timeout during order creation marks needs_manual_review and blocks blind retries', async () => {
  const fakeDb = createFakeFirestore({
    'orders/ord_ambig': {
      orderNumber: 'NL-0002',
      status: 'Processing',
      ewitySyncStatus: 'not_configured',
      ewityOrderId: null,
      items: [{ ewityVariantId: 'var_1', quantity: 1, name: 'Ring' }],
      shippingAddress: { phoneNumber: '7770002', fullName: 'Test User' },
    },
  });

  let createCalls = 0;
  const first = await submitOrderToEwity('ord_ambig', 'checkout', {
    db: fakeDb as never,
    skipConfigCheck: true,
    getEffectiveLocationIdFn: async () => 'loc_1',
    createOrderFn: async () => {
      createCalls += 1;
      throw new EwityApiError('Request timed out after 15000ms', 504);
    },
  });

  assert.equal(first.syncStatus, 'needs_manual_review');
  assert.equal(createCalls, 1);
  assert.equal(fakeDb.store.get('orders/ord_ambig')?.ewitySyncStatus, 'needs_manual_review');

  // Re-invoking submitOrderToEwity without manual reconciliation must NOT call createOrder again
  const second = await submitOrderToEwity('ord_ambig', 'scheduler_retry', {
    db: fakeDb as never,
    skipConfigCheck: true,
    getEffectiveLocationIdFn: async () => 'loc_1',
    createOrderFn: async () => {
      createCalls += 1;
      return { data: { id: 'should-not-run', status: 'pending' } };
    },
  });
  assert.equal(second.syncStatus, 'needs_manual_review');
  assert.equal(createCalls, 1);

  // reconcilePendingEwityOrders must also ignore needs_manual_review orders
  let retryCalls = 0;
  const pollRes = await reconcilePendingEwityOrders({
    db: fakeDb as never,
    skipConfigCheck: true,
    submitOrderFn: async () => {
      retryCalls += 1;
      return second;
    },
    syncOrderFn: async (id) => ({
      orderId: id,
      syncStatus: 'synced',
      ewityOrderId: id,
      ewityOrderNumber: null,
      ewityStatus: 'pending',
    }),
  });
  assert.equal(retryCalls, 0);
  assert.equal(pollRes.retried, 0);
});

test('Stale submitting lock transitions to needs_manual_review instead of blindly resubmitting', async () => {
  const now = 1_000_000;
  const fakeDb = createFakeFirestore({
    'orders/ord_stale': {
      orderNumber: 'NL-0003',
      status: 'Processing',
      ewitySyncStatus: 'submitting',
      ewitySubmitLockAtMs: now - 5 * 60 * 1000, // stale (> 2 min)
      ewityOrderId: null,
      items: [{ ewityVariantId: 'var_1', quantity: 1 }],
      shippingAddress: { phoneNumber: '7770003' },
    },
  });

  let createCalls = 0;
  const res = await submitOrderToEwity('ord_stale', 'scheduler_retry', {
    db: fakeDb as never,
    skipConfigCheck: true,
    nowFn: () => now,
    getEffectiveLocationIdFn: async () => 'loc_1',
    createOrderFn: async () => {
      createCalls += 1;
      return { data: { id: 'dup', status: 'pending' } };
    },
  });

  assert.equal(res.syncStatus, 'needs_manual_review');
  assert.equal(createCalls, 0);
  assert.equal(fakeDb.store.get('orders/ord_stale')?.ewitySyncStatus, 'needs_manual_review');
});

// ---------------------------------------------------------------------------
// 4. Composite Firestore indexes for order polling queries
// ---------------------------------------------------------------------------

test('firestore.indexes.json contains composite indexes for all order polling queries', async () => {
  const raw = fs.readFileSync(path.join(process.cwd(), 'firestore.indexes.json'), 'utf8');
  const parsed = JSON.parse(raw) as {
    indexes: Array<{
      collectionGroup: string;
      fields: Array<{ fieldPath: string; order?: string }>;
    }>;
  };

  const hasComposite = (collection: string, expectedFields: string[]) =>
    parsed.indexes.some(
      (idx) =>
        idx.collectionGroup === collection &&
        expectedFields.every((f, i) => idx.fields[i]?.fieldPath === f)
    );

  assert.equal(hasComposite('orders', ['ewitySyncStatus', 'status']), true);
  assert.equal(hasComposite('orders', ['ewitySyncStatus', 'ewitySettlementStatus']), true);
  assert.equal(hasComposite('orders', ['ewitySyncStatus', 'ewityStatus']), true);

  // Verify reconcilePendingEwityOrders executes all three polling queries and deduplicates IDs
  const fakeDb = createFakeFirestore({
    'orders/o1': { ewitySyncStatus: 'synced', status: 'Processing', ewityStatus: 'pending', ewitySettlementStatus: 'awaiting_ewity_settlement' },
    'orders/o2': { ewitySyncStatus: 'synced', status: 'Shipped', ewityStatus: 'on_delivery', ewitySettlementStatus: 'pending' },
    'orders/o3': { ewitySyncStatus: 'synced', status: 'Delivered', ewityStatus: 'accepted', ewitySettlementStatus: 'settled' },
  });

  const polledIds: string[] = [];
  const res = await reconcilePendingEwityOrders({
    db: fakeDb as never,
    skipConfigCheck: true,
    syncOrderFn: async (id) => {
      polledIds.push(id);
      return {
        orderId: id,
        syncStatus: 'synced',
        ewityOrderId: `ew_${id}`,
        ewityOrderNumber: null,
        ewityStatus: 'accepted',
        changed: id === 'o1',
      };
    },
  });

  assert.deepEqual(polledIds.sort(), ['o1', 'o2', 'o3']);
  assert.equal(res.polled, 3);
  assert.equal(res.changed, 1);
});

// ---------------------------------------------------------------------------
// 5. Distributed lease renewal & abort on lease ownership loss
// ---------------------------------------------------------------------------

test('Distributed lease renewal succeeds for owner and rejects superseded owner', async () => {
  let clock = 10_000;
  const fakeDb = createFakeFirestore();

  const acq1 = await acquireDistributedLease('integration_locks/test_lock', 'ownerA', 30_000, {
    db: fakeDb as never,
    nowFn: () => clock,
  });
  assert.equal(acq1.acquired, true);
  assert.equal(acq1.expiresAtMs, 40_000);

  clock = 25_000;
  const renewA = await renewDistributedLease('integration_locks/test_lock', 'ownerA', 30_000, {
    db: fakeDb as never,
    nowFn: () => clock,
  });
  assert.equal(renewA.acquired, true);
  assert.equal(renewA.expiresAtMs, 55_000);

  // Another owner cannot renew or steal while valid
  const stealB = await renewDistributedLease('integration_locks/test_lock', 'ownerB', 30_000, {
    db: fakeDb as never,
    nowFn: () => clock,
  });
  assert.equal(stealB.acquired, false);
  assert.equal(stealB.currentOwnerId, 'ownerA');

  // After expiry, ownerB acquires; ownerA renewal now fails
  clock = 60_000;
  const acqB = await acquireDistributedLease('integration_locks/test_lock', 'ownerB', 30_000, {
    db: fakeDb as never,
    nowFn: () => clock,
  });
  assert.equal(acqB.acquired, true);

  const lateRenewA = await renewDistributedLease('integration_locks/test_lock', 'ownerA', 30_000, {
    db: fakeDb as never,
    nowFn: () => clock,
  });
  assert.equal(lateRenewA.acquired, false);
  assert.equal(lateRenewA.currentOwnerId, 'ownerB');

  // ownerA cannot release ownerB's lease
  const releasedByA = await releaseDistributedLease('integration_locks/test_lock', 'ownerA', {
    db: fakeDb as never,
    nowFn: () => clock,
  });
  assert.equal(releasedByA, false);
  assert.equal(fakeDb.store.get('integration_locks/test_lock')?.ownerId, 'ownerB');
});

test('Catalogue sync aborts immediately on lease ownership loss and does not clear isRunning', async () => {
  const fakeDb = createFakeFirestore({
    'products/p1': { ewityProductId: 'ew_1', ewityLocationId: 'loc_1', isActive: true, price: 100 },
  });

  let pageCalls = 0;
  let renewCalls = 0;
  let heartbeatRef: ReturnType<typeof startLeaseHeartbeat> | null = null;

  // Directly verify startLeaseHeartbeat flags loss and assertOwned throws LeaseLostError
  heartbeatRef = startLeaseHeartbeat({
    docPath: 'integration_locks/ewity_catalogue_sync',
    ownerId: 'ownerA',
    leaseMs: 30_000,
    intervalMs: 60_000,
    renewFn: async () => {
      renewCalls += 1;
      return { acquired: false, ownerId: 'ownerA', currentOwnerId: 'ownerB' };
    },
  });
  const ok = await heartbeatRef.renewNow();
  assert.equal(ok, false);
  assert.equal(renewCalls, 1);
  assert.equal(heartbeatRef.isLost(), true);
  assert.throws(() => heartbeatRef!.assertOwned(), LeaseLostError);
  heartbeatRef.stop();

  // Verify runFullCatalogueSync aborts when heartbeat reports loss mid-sync
  await assert.rejects(
    () =>
      runFullCatalogueSync('manual', 'ownerA', 'loc_1', {
        db: fakeDb as never,
        leaseMs: 5_000,
        heartbeatIntervalMs: 1_000,
        acquireLeaseFn: async () => ({ acquired: true, ownerId: 'ownerA', expiresAtMs: Date.now() + 5_000 }),
        renewLeaseFn: async () => ({ acquired: false, ownerId: 'ownerA', currentOwnerId: 'ownerB' }),
        releaseLeaseFn: async () => false,
        getLocationCataloguePageFn: async (_loc, page) => {
          pageCalls += 1;
          // Wait briefly so the 1s heartbeat fires and marks lease lost before page 2
          await new Promise((r) => setTimeout(r, 1_150));
          return {
            data: [{ id: `ew_${page}`, name: `Item ${page}`, price: 100, is_active: true }],
            pagination: { currentPage: page, lastPage: 5, total: 5 },
          };
        },
      }),
    LeaseLostError
  );

  assert.equal(pageCalls, 1, 'Sync must abort before fetching page 2 after lease loss');
  // settings/ewity_status.isRunning must remain true (not clobbered by superseded owner)
  assert.equal(fakeDb.store.get('settings/ewity_status')?.isRunning, true);
});

// ---------------------------------------------------------------------------
// 6. Status transition monotonicity & transactional history preservation
// ---------------------------------------------------------------------------

test('Status transition monotonicity blocks backwards transitions', () => {
  const deliveredToAccepted = evaluateOrderStatusTransition({
    previousWebsiteStatus: 'Delivered',
    previousEwityStatus: 'completed',
    nextWebsiteStatus: 'Processing',
    nextEwityStatus: 'accepted',
  });
  assert.equal(deliveredToAccepted.allowed, false);
  assert.equal(deliveredToAccepted.regressed, true);
  assert.equal(deliveredToAccepted.effectiveWebsiteStatus, 'Delivered');
  assert.equal(deliveredToAccepted.effectiveEwityStatus, 'completed');

  const cancelledToShipped = evaluateOrderStatusTransition({
    previousWebsiteStatus: 'Cancelled',
    previousEwityStatus: 'cancelled',
    nextWebsiteStatus: 'Shipped',
    nextEwityStatus: 'on_delivery',
  });
  assert.equal(cancelledToShipped.allowed, false);
  assert.equal(cancelledToShipped.regressed, true);

  const pendingToAccepted = evaluateOrderStatusTransition({
    previousWebsiteStatus: 'Processing',
    previousEwityStatus: 'pending',
    nextWebsiteStatus: 'Processing',
    nextEwityStatus: 'accepted',
  });
  assert.equal(pendingToAccepted.allowed, true);
  assert.equal(pendingToAccepted.regressed, false);

  const acceptedToCancelled = evaluateOrderStatusTransition({
    previousWebsiteStatus: 'Processing',
    previousEwityStatus: 'accepted',
    nextWebsiteStatus: 'Cancelled',
    nextEwityStatus: 'cancelled',
  });
  assert.equal(acceptedToCancelled.allowed, true);
  assert.equal(acceptedToCancelled.regressed, false);
});

test('Transactional applyEwityOrderStatusUpdate blocks regression and preserves concurrent history entries', async () => {
  const fakeDb = createFakeFirestore({
    'orders/ord_mono': {
      status: 'Processing',
      ewityStatus: 'pending',
      ewityBillId: null,
      statusHistory: [{ status: 'Processing', ewityStatus: 'pending', source: 'website', at: 't0' }],
    },
  });

  const orderRef = fakeDb.collection('orders').doc('ord_mono');
  const staleData = fakeDb.store.get('orders/ord_mono')!;

  // Concurrent forward transitions
  await Promise.all([
    applyEwityOrderStatusUpdate(
      orderRef as never,
      staleData,
      'accepted',
      'ewity_webhook',
      null,
      'accepted',
      undefined,
      { db: fakeDb as never, skipSideEffects: true }
    ),
    applyEwityOrderStatusUpdate(
      orderRef as never,
      staleData,
      'on_delivery',
      'ewity_poll',
      'BILL-99',
      'out for delivery',
      undefined,
      { db: fakeDb as never, skipSideEffects: true }
    ),
  ]);

  let order = fakeDb.store.get('orders/ord_mono')!;
  assert.equal(order.status, 'Shipped');
  assert.equal(order.ewityStatus, 'on_delivery');
  assert.equal(order.ewityBillId, 'BILL-99');
  assert.equal((order.statusHistory as unknown[]).length, 3, 'No concurrent history entry may be dropped');

  // Delayed backwards webhook payload must be blocked
  const reg = await applyEwityOrderStatusUpdate(
    orderRef as never,
    staleData,
    'accepted',
    'ewity_webhook',
    null,
    'late webhook',
    undefined,
    { db: fakeDb as never, skipSideEffects: true }
  );
  assert.equal(reg.regressed, true);
  assert.equal(reg.websiteStatus, 'Shipped');
  assert.equal(reg.ewityStatus, 'on_delivery');

  order = fakeDb.store.get('orders/ord_mono')!;
  assert.equal(order.status, 'Shipped');
  assert.equal(order.ewityStatus, 'on_delivery');
  assert.equal((order.statusHistory as unknown[]).length, 3);
});

// ---------------------------------------------------------------------------
// 7. Webhook stale received-event recovery & deferred catalogue resync queue
// ---------------------------------------------------------------------------

test('Webhook recovers stale received events after interruption while deduplicating fresh ones', async () => {
  const fakeDb = createFakeFirestore();
  const body = Buffer.from(JSON.stringify({ event: 'order.status_changed', id: 'evt_stale_1' }));
  const payload = { event: 'order.status_changed', id: 'evt_stale_1' };
  const t0 = 1_000_000;

  const first = await claimEwityWebhook(body, payload, { eventType: 'order.status_changed', deliveryId: 'evt_stale_1' }, {
    db: fakeDb as never,
    nowFn: () => t0,
  });
  assert.equal(first.proceed, true);
  assert.equal(first.recovered, false);

  // Delivery arriving 30s later must be ignored as in-progress
  const freshDup = await claimEwityWebhook(body, payload, { eventType: 'order.status_changed', deliveryId: 'evt_stale_1' }, {
    db: fakeDb as never,
    nowFn: () => t0 + 30_000,
  });
  assert.equal(freshDup.proceed, false);
  assert.equal(freshDup.duplicate, true);

  // Delivery arriving after STALE_RECEIVED_WEBHOOK_MS must reclaim & recover
  const recovered = await claimEwityWebhook(body, payload, { eventType: 'order.status_changed', deliveryId: 'evt_stale_1' }, {
    db: fakeDb as never,
    nowFn: () => t0 + STALE_RECEIVED_WEBHOOK_MS + 1_000,
  });
  assert.equal(recovered.proceed, true);
  assert.equal(recovered.recovered, true);
  assert.equal(fakeDb.store.get('webhook_events/ewity_evt_stale_1')?.attempts, 2);
});

test('Catalogue webhook queues deferred resync when lease is occupied and drains after release', async () => {
  const fakeDb = createFakeFirestore();
  const payload = {
    event: 'catalogue.updated',
    data: {
      items: [
        { online_location_id: 'loc_1', variant_id: 'var_a' },
        { online_location_id: 'loc_1', variant_id: 'var_b' },
      ],
    },
  };

  const result = await processClaimedEwityWebhook('ewity_cat_1', 'catalogue.updated', payload, {
    db: fakeDb as never,
    runIncrementalFn: async () => {
      throw new Error('Another Ewity catalogue sync is already in progress.');
    },
  });

  assert.equal(result.status, 'deferred');
  const pendingDoc = fakeDb.store.get(PENDING_RESYNC_DOC_PATH)!;
  assert.equal(pendingDoc.pending, true);
  assert.deepEqual(pendingDoc.variantIds, ['var_a', 'var_b']);
  assert.equal(pendingDoc.locationId, 'loc_1');
  assert.equal(fakeDb.store.get('webhook_events/ewity_cat_1')?.processingStatus, 'deferred_resync');

  // Drain once lease is free
  const drainedVariants: string[] = [];
  const drainRes = await drainPendingCatalogueResync({
    db: fakeDb as never,
    runIncrementalFn: async (variantIds) => {
      drainedVariants.push(...variantIds);
    },
  });
  assert.equal(drainRes.ran, true);
  assert.equal(drainRes.mode, 'incremental');
  assert.deepEqual(drainedVariants, ['var_a', 'var_b']);
  assert.equal(fakeDb.store.get(PENDING_RESYNC_DOC_PATH)?.pending, false);
});

// ---------------------------------------------------------------------------
// 8. Scheduler strict opt-in & graceful shutdown
// ---------------------------------------------------------------------------

test('Scheduler is disabled by default and enabled only when EWITY_ENABLE_SCHEDULER is literal "true"', () => {
  const prev = process.env.EWITY_ENABLE_SCHEDULER;
  try {
    delete process.env.EWITY_ENABLE_SCHEDULER;
    assert.equal(isEwitySchedulerEnabled(), false);
    assert.equal(getEwityConfig().schedulerEnabled, false);

    for (const val of ['', 'false', 'FALSE', '0', '1', 'yes', 'TRUE', 'True', ' true ', 'true ']) {
      process.env.EWITY_ENABLE_SCHEDULER = val;
      assert.equal(isEwitySchedulerEnabled(), false, `Expected "${val}" to keep scheduler disabled`);
      assert.equal(getEwityConfig().schedulerEnabled, false, `Expected "${val}" to keep config disabled`);
    }

    process.env.EWITY_ENABLE_SCHEDULER = 'true';
    assert.equal(isEwitySchedulerEnabled(), true);
    assert.equal(getEwityConfig().schedulerEnabled, true);
  } finally {
    if (prev === undefined) delete process.env.EWITY_ENABLE_SCHEDULER;
    else process.env.EWITY_ENABLE_SCHEDULER = prev;
  }
});

test('startEwityScheduler stays inactive when EWITY_ENABLE_SCHEDULER is not "true"', async () => {
  const prev = process.env.EWITY_ENABLE_SCHEDULER;
  const prevToken = process.env.EWITY_PLATFORM_TOKEN;
  const prevLoc = process.env.EWITY_ONLINE_LOCATION_ID;
  try {
    delete process.env.EWITY_ENABLE_SCHEDULER;
    process.env.EWITY_PLATFORM_TOKEN = 'mock-token';
    process.env.EWITY_ONLINE_LOCATION_ID = 'loc_1';
    await startEwityScheduler();
    assert.equal(getActiveBackgroundJobCount(), 0);
  } finally {
    stopEwityScheduler();
    if (prev === undefined) delete process.env.EWITY_ENABLE_SCHEDULER;
    else process.env.EWITY_ENABLE_SCHEDULER = prev;
    if (prevToken === undefined) delete process.env.EWITY_PLATFORM_TOKEN;
    else process.env.EWITY_PLATFORM_TOKEN = prevToken;
    if (prevLoc === undefined) delete process.env.EWITY_ONLINE_LOCATION_ID;
    else process.env.EWITY_ONLINE_LOCATION_ID = prevLoc;
  }
});

test('Graceful shutdown waits for in-flight jobs and respects bounded timeout', async () => {
  // Fast job drains cleanly
  let finished = false;
  void trackBackgroundJob(
    new Promise<void>((resolve) => {
      setTimeout(() => {
        finished = true;
        resolve();
      }, 60);
    })
  );
  const drainedRes = await waitForActiveEwityJobs(1_000);
  assert.equal(drainedRes.drained, true);
  assert.equal(drainedRes.remaining, 0);
  assert.equal(finished, true);

  // Stuck job stops waiting at timeout boundary
  let releaseStuck!: () => void;
  void trackBackgroundJob(
    new Promise<void>((resolve) => {
      releaseStuck = resolve;
    })
  );
  const timedOutRes = await waitForActiveEwityJobs(80);
  assert.equal(timedOutRes.drained, false);
  assert.equal(timedOutRes.remaining, 1);

  releaseStuck();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(getActiveBackgroundJobCount(), 0);
});

// ===========================================================================
// Phase 2 Regression Tests: Medium-risk hardening & low-risk reviews
// ===========================================================================

// ---------------------------------------------------------------------------
// 1. Payment Idempotency — Already-Paid POS Orders
// ---------------------------------------------------------------------------

test('recordPaymentInEwity skips submission when Ewity POS already reports order paid', async () => {
  const db = createFakeFirestore({
    'orders/ord_paid': {
      orderNumber: 'NL-PAID1',
      ewityOrderId: 'ew_paid_1',
      ewityStatus: 'accepted',
      ewityBillId: 'BILL-1',
      paymentId: 'pay_ord_paid',
      paymentStatus: 'awaiting_ewity_settlement',
      ewitySettlementStatus: 'awaiting_ewity_settlement',
      total: 450,
      currency: 'MVR',
    },
    'payments/pay_ord_paid': {
      orderId: 'ord_paid',
      orderNumber: 'NL-PAID1',
      provider: 'cod',
      providerReference: 'COD-NL-PAID1',
      amount: 450,
      currency: 'MVR',
      status: 'awaiting_ewity_settlement',
      ewitySettlementStatus: 'awaiting_ewity_settlement',
      ewityRecorded: false,
      ewitySettlementAttempts: 0,
      auditHistory: [],
    },
  });

  let recordCalls = 0;
  const reconciliations: unknown[] = [];

  const res = await recordPaymentInEwity('pay_ord_paid', 'admin_test', {
    db: db as never,
    isEwityConfiguredFn: () => true,
    refreshOrderFn: async () => ({
      data: {
        id: 'ew_paid_1',
        status: 'completed',
        bill_id: 'BILL-1',
        payment_status: 'paid',
        paid_amount: 450,
        total: 450,
      },
    }),
    recordFn: async () => {
      recordCalls += 1;
      return { ok: true };
    },
    recordReconciliationFn: async (entry) => {
      reconciliations.push(entry);
      return 'rec_1';
    },
    writeAuditLogFn: async () => {},
  });

  assert.equal(res.settled, true);
  assert.equal(res.skipped, true);
  assert.equal(res.alreadyPaidInEwity, true);
  assert.equal(res.ewitySettlementStatus, 'settled');
  assert.equal(recordCalls, 0);
  assert.equal(reconciliations.length, 1);

  const savedPay = db.store.get('payments/pay_ord_paid')!;
  assert.equal(savedPay.ewityRecorded, true);
  assert.equal(savedPay.ewitySettlementStatus, 'settled');
  assert.equal(savedPay.status, 'successful');

  const savedOrder = db.store.get('orders/ord_paid')!;
  assert.equal(savedOrder.ewitySettlementStatus, 'settled');
  assert.equal(savedOrder.paymentStatus, 'successful');
});

test('recordPaymentInEwity submits payment when order is not paid in Ewity and blocks duplicates', async () => {
  const db = createFakeFirestore({
    'orders/ord_unpaid': {
      orderNumber: 'NL-UNPAID1',
      ewityOrderId: 'ew_unpaid_1',
      ewityStatus: 'accepted',
      ewityBillId: 'BILL-2',
      paymentId: 'pay_ord_unpaid',
      paymentStatus: 'successful',
      ewitySettlementStatus: 'pending',
      total: 320,
      currency: 'MVR',
    },
    'payments/pay_ord_unpaid': {
      orderId: 'ord_unpaid',
      orderNumber: 'NL-UNPAID1',
      provider: 'cod',
      providerReference: 'COD-NL-UNPAID1',
      amount: 320,
      currency: 'MVR',
      status: 'successful',
      ewitySettlementStatus: 'pending',
      ewityRecorded: false,
      ewitySettlementAttempts: 0,
      auditHistory: [],
    },
  });

  let recordCalls = 0;
  const deps = {
    db: db as never,
    isEwityConfiguredFn: () => true,
    refreshOrderFn: async () => ({
      data: {
        id: 'ew_unpaid_1',
        status: 'accepted',
        bill_id: 'BILL-2',
        payment_status: 'unpaid',
        total: 320,
      },
    }),
    recordFn: async () => {
      recordCalls += 1;
      return { ok: true };
    },
    recordReconciliationFn: async () => 'rec_1',
    writeAuditLogFn: async () => {},
  };

  const first = await recordPaymentInEwity('pay_ord_unpaid', 'admin_test', deps);
  assert.equal(first.settled, true);
  assert.equal(first.ewitySettlementStatus, 'settled');
  assert.equal(recordCalls, 1);

  // Duplicate call must be skipped cleanly
  const second = await recordPaymentInEwity('pay_ord_unpaid', 'admin_test', deps);
  assert.equal(second.settled, true);
  assert.equal(second.skipped, true);
  assert.equal(recordCalls, 1);
});

test('Concurrent recordPaymentInEwity attempts submit payment strictly once', async () => {
  const db = createFakeFirestore({
    'orders/ord_conc_pay': {
      orderNumber: 'NL-CONCPAY',
      ewityOrderId: 'ew_conc_pay',
      ewityStatus: 'accepted',
      ewityBillId: 'BILL-C',
      paymentId: 'pay_ord_conc_pay',
      paymentStatus: 'successful',
      ewitySettlementStatus: 'pending',
      total: 200,
      currency: 'MVR',
    },
    'payments/pay_ord_conc_pay': {
      orderId: 'ord_conc_pay',
      orderNumber: 'NL-CONCPAY',
      provider: 'cod',
      providerReference: 'COD-NL-CONCPAY',
      amount: 200,
      currency: 'MVR',
      status: 'successful',
      ewitySettlementStatus: 'pending',
      ewityRecorded: false,
      ewitySettlementAttempts: 0,
      auditHistory: [],
    },
  });

  let recordCalls = 0;
  const deps = {
    db: db as never,
    isEwityConfiguredFn: () => true,
    refreshOrderFn: async () => ({
      data: { id: 'ew_conc_pay', status: 'accepted', bill_id: 'BILL-C', payment_status: 'unpaid' },
    }),
    recordFn: async () => {
      recordCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return { ok: true };
    },
    recordReconciliationFn: async () => 'rec_1',
    writeAuditLogFn: async () => {},
  };

  const results = await Promise.all([
    recordPaymentInEwity('pay_ord_conc_pay', 'req_1', deps),
    recordPaymentInEwity('pay_ord_conc_pay', 'req_2', deps),
    recordPaymentInEwity('pay_ord_conc_pay', 'req_3', deps),
  ]);

  assert.equal(recordCalls, 1);
  assert.equal(results.filter((r) => r.settled && !r.skipped).length, 1);
  assert.equal(results.filter((r) => r.skipped).length, 2);
});

test('Ambiguous payment timeout marks needs_manual_review and blocks blind retries until admin confirms', async () => {
  const db = createFakeFirestore({
    'orders/ord_timeout_pay': {
      orderNumber: 'NL-TOPAY',
      ewityOrderId: 'ew_timeout_pay',
      ewityStatus: 'accepted',
      ewityBillId: 'BILL-TO',
      paymentId: 'pay_ord_timeout_pay',
      paymentStatus: 'successful',
      ewitySettlementStatus: 'pending',
      total: 180,
      currency: 'MVR',
    },
    'payments/pay_ord_timeout_pay': {
      orderId: 'ord_timeout_pay',
      orderNumber: 'NL-TOPAY',
      provider: 'cod',
      providerReference: 'COD-NL-TOPAY',
      amount: 180,
      currency: 'MVR',
      status: 'successful',
      ewitySettlementStatus: 'pending',
      ewityRecorded: false,
      ewitySettlementAttempts: 0,
      auditHistory: [],
    },
  });

  let recordCalls = 0;
  let shouldTimeout = true;
  const baseDeps = {
    db: db as never,
    isEwityConfiguredFn: () => true,
    refreshOrderFn: async () => ({
      data: { id: 'ew_timeout_pay', status: 'accepted', bill_id: 'BILL-TO', payment_status: 'unpaid' },
    }),
    recordFn: async () => {
      recordCalls += 1;
      if (shouldTimeout) {
        throw new EwityApiError('Gateway timeout', 504);
      }
      return { ok: true };
    },
    recordReconciliationFn: async () => 'rec_1',
    writeAuditLogFn: async () => {},
  };

  const first = await recordPaymentInEwity('pay_ord_timeout_pay', 'system', baseDeps);
  assert.equal(first.settled, false);
  assert.equal(first.ewitySettlementStatus, 'needs_manual_review');
  assert.equal(recordCalls, 1);

  // Automatic retry must refuse to touch needs_manual_review
  shouldTimeout = false;
  const autoRetry = await recordPaymentInEwity('pay_ord_timeout_pay', 'ewity_reconciler', baseDeps);
  assert.equal(autoRetry.skipped, true);
  assert.equal(autoRetry.ewitySettlementStatus, 'needs_manual_review');
  assert.equal(recordCalls, 1);

  // Explicit admin recovery succeeds once verified in POS
  const manualRetry = await recordPaymentInEwity('pay_ord_timeout_pay', 'admin_1', {
    ...baseDeps,
    allowRetryAfterManualReview: true,
  });
  assert.equal(manualRetry.settled, true);
  assert.equal(manualRetry.ewitySettlementStatus, 'settled');
  assert.equal(recordCalls, 2);
});

test('Stale recording lock transitions payment to needs_manual_review instead of double-submitting', async () => {
  const now = 1_700_000_000_000;
  const db = createFakeFirestore({
    'orders/ord_stale_pay': {
      orderNumber: 'NL-STALE',
      ewityOrderId: 'ew_stale_pay',
      ewityStatus: 'accepted',
      ewityBillId: 'BILL-ST',
      paymentId: 'pay_ord_stale_pay',
      paymentStatus: 'awaiting_ewity_settlement',
      ewitySettlementStatus: 'recording',
      total: 100,
      currency: 'MVR',
    },
    'payments/pay_ord_stale_pay': {
      orderId: 'ord_stale_pay',
      orderNumber: 'NL-STALE',
      provider: 'cod',
      providerReference: 'COD-NL-STALE',
      amount: 100,
      currency: 'MVR',
      status: 'awaiting_ewity_settlement',
      ewitySettlementStatus: 'recording',
      ewitySettlementLockAtMs: now - 5 * 60 * 1000, // 5 min stale
      ewityRecorded: false,
      ewitySettlementAttempts: 1,
      auditHistory: [],
    },
  });

  let recordCalls = 0;
  const res = await recordPaymentInEwity('pay_ord_stale_pay', 'ewity_reconciler', {
    db: db as never,
    nowFn: () => now,
    isEwityConfiguredFn: () => true,
    recordFn: async () => {
      recordCalls += 1;
      return { ok: true };
    },
    recordReconciliationFn: async () => 'rec_1',
  });

  assert.equal(res.settled, false);
  assert.equal(res.ewitySettlementStatus, 'needs_manual_review');
  assert.equal(recordCalls, 0);
});

test('Existing payment workflow compatibility skips pending unpaid payments', async () => {
  const db = createFakeFirestore({
    'orders/ord_cod_pending': {
      orderNumber: 'NL-CODP',
      ewityOrderId: 'ew_cod_pending',
      ewityStatus: 'accepted',
      ewityBillId: 'BILL-CP',
      paymentId: 'pay_ord_cod_pending',
      paymentStatus: 'pending',
      ewitySettlementStatus: 'pending',
      total: 150,
      currency: 'MVR',
    },
    'payments/pay_ord_cod_pending': {
      orderId: 'ord_cod_pending',
      orderNumber: 'NL-CODP',
      provider: 'cod',
      amount: 150,
      currency: 'MVR',
      status: 'pending',
      ewitySettlementStatus: 'pending',
      ewityRecorded: false,
      auditHistory: [],
    },
  });

  let recordCalls = 0;
  const res = await recordPaymentInEwity('pay_ord_cod_pending', 'system', {
    db: db as never,
    isEwityConfiguredFn: () => true,
    recordFn: async () => {
      recordCalls += 1;
      return { ok: true };
    },
  });

  assert.equal(res.settled, false);
  assert.equal(res.skipped, true);
  assert.equal(recordCalls, 0);
});

// ---------------------------------------------------------------------------
// 2. Settlement Retry Limits
// ---------------------------------------------------------------------------

test('getMaxEwitySettlementAttempts defaults to 5 and honors valid overrides', () => {
  assert.equal(DEFAULT_MAX_EWITY_SETTLEMENT_ATTEMPTS, 5);
  assert.equal(getMaxEwitySettlementAttempts(undefined), 5);
  assert.equal(getMaxEwitySettlementAttempts(''), 5);
  assert.equal(getMaxEwitySettlementAttempts('0'), 5);
  assert.equal(getMaxEwitySettlementAttempts('-3'), 5);
  assert.equal(getMaxEwitySettlementAttempts('abc'), 5);
  assert.equal(getMaxEwitySettlementAttempts('3'), 3);
  assert.equal(getMaxEwitySettlementAttempts('99'), 50);
});

test('Settlement retry limits stop looping at limit, preserve history, and allow success before limit', async () => {
  const db = createFakeFirestore({
    'orders/ord_retry_lim': {
      orderNumber: 'NL-RLIM',
      ewityOrderId: 'ew_rlim',
      ewityStatus: 'pending', // not yet accepted
      paymentId: 'pay_ord_retry_lim',
      paymentStatus: 'awaiting_ewity_settlement',
      ewitySettlementStatus: 'awaiting_ewity_settlement',
      total: 250,
      currency: 'MVR',
    },
    'payments/pay_ord_retry_lim': {
      orderId: 'ord_retry_lim',
      orderNumber: 'NL-RLIM',
      provider: 'cod',
      providerReference: 'COD-NL-RLIM',
      amount: 250,
      currency: 'MVR',
      status: 'awaiting_ewity_settlement',
      ewitySettlementStatus: 'awaiting_ewity_settlement',
      ewityRecorded: false,
      ewitySettlementAttempts: 1,
      auditHistory: [{ action: 'payment.created', actorUid: 'u1', at: '2026-01-01T00:00:00.000Z' }],
    },
    'orders/ord_retry_ok': {
      orderNumber: 'NL-ROK',
      ewityOrderId: 'ew_rok',
      ewityStatus: 'accepted',
      ewityBillId: 'BILL-OK',
      paymentId: 'pay_ord_retry_ok',
      paymentStatus: 'awaiting_ewity_settlement',
      ewitySettlementStatus: 'awaiting_ewity_settlement',
      total: 300,
      currency: 'MVR',
    },
    'payments/pay_ord_retry_ok': {
      orderId: 'ord_retry_ok',
      orderNumber: 'NL-ROK',
      provider: 'cod',
      providerReference: 'COD-NL-ROK',
      amount: 300,
      currency: 'MVR',
      status: 'awaiting_ewity_settlement',
      ewitySettlementStatus: 'awaiting_ewity_settlement',
      ewityRecorded: false,
      ewitySettlementAttempts: 2,
      auditHistory: [],
    },
  });

  const recs: Array<{ paymentId: string; status: string }> = [];
  const deps = {
    db: db as never,
    maxSettlementAttempts: 3,
    isEwityConfiguredFn: () => true,
    recordFn: async () => ({ ok: true }),
    recordReconciliationFn: async (entry: { paymentId: string; status: string }) => {
      recs.push({ paymentId: entry.paymentId, status: entry.status });
      return 'rec_x';
    },
    writeAuditLogFn: async () => {},
  };

  // Below limit (1 -> 2 < 3)
  const r1 = await recordPaymentInEwity('pay_ord_retry_lim', 'ewity_reconciler', deps);
  assert.equal(r1.ewitySettlementStatus, 'awaiting_ewity_settlement');
  assert.equal(db.store.get('payments/pay_ord_retry_lim')!.ewitySettlementAttempts, 2);

  // At limit (2 -> 3 >= 3) moves to needs_manual_review
  const r2 = await recordPaymentInEwity('pay_ord_retry_lim', 'ewity_reconciler', deps);
  assert.equal(r2.ewitySettlementStatus, 'needs_manual_review');
  assert.equal(db.store.get('orders/ord_retry_lim')!.ewitySettlementStatus, 'needs_manual_review');
  assert.equal(recs.some((r) => r.paymentId === 'pay_ord_retry_lim' && r.status === 'review_required'), true);

  // Above limit is skipped idempotently and history is preserved
  const r3 = await recordPaymentInEwity('pay_ord_retry_lim', 'ewity_reconciler', deps);
  assert.equal(r3.skipped, true);
  assert.equal(r3.ewitySettlementStatus, 'needs_manual_review');
  const hist = db.store.get('payments/pay_ord_retry_lim')!.auditHistory as unknown[];
  assert.equal(hist.length, 3);

  // Payment that succeeds before limit settles cleanly; exhausted payment excluded from reconciler
  const pollStats = await reconcileAwaitingEwityPayments(undefined, deps);
  assert.equal(pollStats.checked, 1);
  assert.equal(pollStats.settled, 1);
  assert.equal(db.store.get('payments/pay_ord_retry_ok')!.ewitySettlementStatus, 'settled');
});

test('Repeated markOrderPaymentSettledFromEwity calls are idempotent', async () => {
  const db = createFakeFirestore({
    'orders/ord_idem_settle': {
      orderNumber: 'NL-IDEM',
      paymentId: 'pay_ord_idem_settle',
      paymentStatus: 'awaiting_ewity_settlement',
      ewitySettlementStatus: 'awaiting_ewity_settlement',
      total: 120,
      currency: 'MVR',
    },
    'payments/pay_ord_idem_settle': {
      orderId: 'ord_idem_settle',
      orderNumber: 'NL-IDEM',
      provider: 'cod',
      amount: 120,
      currency: 'MVR',
      status: 'awaiting_ewity_settlement',
      ewitySettlementStatus: 'awaiting_ewity_settlement',
      ewityRecorded: false,
      auditHistory: [],
    },
  });

  let recCount = 0;
  const deps = {
    db: db as never,
    recordReconciliationFn: async () => {
      recCount += 1;
      return `rec_${recCount}`;
    },
  };

  const first = await markOrderPaymentSettledFromEwity(
    { orderId: 'ord_idem_settle', ewityOrderId: 'ew_1', ewityBillId: 'B1', source: 'webhook', paidAmount: 120 },
    deps
  );
  const second = await markOrderPaymentSettledFromEwity(
    { orderId: 'ord_idem_settle', ewityOrderId: 'ew_1', ewityBillId: 'B1', source: 'webhook', paidAmount: 120 },
    deps
  );

  assert.equal(first.updated, true);
  assert.equal(second.updated, false);
  assert.equal(second.skipped, true);
  assert.equal(recCount, 1);
});

// ---------------------------------------------------------------------------
// 3. Scheduler Startup and Duplicate Poll Prevention
// ---------------------------------------------------------------------------

test('Scheduler starts once per process, prevents duplicate startup order polls, and respects shutdown', async () => {
  const prev = process.env.EWITY_ENABLE_SCHEDULER;
  process.env.EWITY_ENABLE_SCHEDULER = 'true';

  let syncCalls = 0;
  let drainCalls = 0;
  let pollCalls = 0;

  try {
    const deps = {
      getEffectiveLocationIdFn: async () => {
        await new Promise((r) => setTimeout(r, 25));
        return 'loc_test';
      },
      getConfigStatusFn: (loc?: string) => ({
        configured: true,
        webhookConfigured: true,
        baseUrl: 'https://api.ewitypos.com/platform-v1',
        hasToken: true,
        hasOnlineLocationId: true,
        onlineLocationId: loc || 'loc_test',
        hasWebhookSecret: true,
        syncIntervalMinutes: 15,
        orderPollIntervalSeconds: 45,
        schedulerEnabled: true,
        missingVars: [],
      }),
      runCatalogueSyncFn: async () => {
        syncCalls += 1;
      },
      drainPendingResyncFn: async () => {
        drainCalls += 1;
      },
      runOrderPollFn: async () => {
        pollCalls += 1;
      },
      initialSyncDelayMs: 20,
      initialOrderPollDelayMs: 50,
      syncIntervalMs: 60_000,
      orderPollIntervalMs: 60_000,
    };

    // Concurrent repeated initializations must only schedule one set of timers
    await Promise.all([
      startEwityScheduler(deps),
      startEwityScheduler(deps),
      startEwityScheduler(deps),
    ]);
    assert.equal(isEwitySchedulerActive(), true);

    await new Promise((r) => setTimeout(r, 110));

    assert.equal(syncCalls, 1);
    assert.equal(drainCalls, 1);
    assert.equal(pollCalls, 1); // NOT 2 (startup sync tick must not double-poll orders)

    const drained = await waitForActiveEwityJobs(500);
    assert.equal(drained.drained, true);
    assert.equal(isEwitySchedulerActive(), false);
  } finally {
    stopEwityScheduler();
    if (prev === undefined) delete process.env.EWITY_ENABLE_SCHEDULER;
    else process.env.EWITY_ENABLE_SCHEDULER = prev;
  }
});

test('Manual catalogue sync remains available when EWITY_ENABLE_SCHEDULER is disabled', async () => {
  const prev = process.env.EWITY_ENABLE_SCHEDULER;
  process.env.EWITY_ENABLE_SCHEDULER = 'false';

  try {
    assert.equal(isEwitySchedulerEnabled(), false);
    const db = createFakeFirestore({
      'settings/ewity_status': { isRunning: false },
    });

    const result = await runFullCatalogueSync('manual', 'admin_test', 'loc_manual', {
      db: db as never,
      skipLockCheck: true,
      getLocationCataloguePageFn: async () => ({
        data: [{ id: 'p_manual_1', name: 'Manual Sync Item', price: 99, active: true }],
        pagination: { total: 1, pageSize: 100, current: 1, lastPage: 1 },
      }),
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.counts.created, 1);
  } finally {
    if (prev === undefined) delete process.env.EWITY_ENABLE_SCHEDULER;
    else process.env.EWITY_ENABLE_SCHEDULER = prev;
  }
});

// ---------------------------------------------------------------------------
// 4. Duplicate Ewity Category Creation
// ---------------------------------------------------------------------------

test('ensureCategory deduplicates categories with and without ewityCategoryId and keeps similar names separate', async () => {
  const db = createFakeFirestore({
    'categories/manual_serums': {
      name: 'Serums',
      slug: 'serums',
      syncSource: 'manual',
    },
  });

  const makeCounts = () => ({
    fetched: 0,
    created: 0,
    updated: 0,
    deactivated: 0,
    categoriesCreated: 0,
    failed: 0,
  });

  // 1) Category with existing ewityCategoryId
  const c1 = makeCounts();
  const idA1 = await ensureCategory(
    { category_id: 'cat_42', category_name: 'Fragrance' },
    'loc_1',
    new Map(),
    c1,
    { db: db as never }
  );
  const idA2 = await ensureCategory(
    { category_id: 'cat_42', category_name: 'Fragrance' },
    'loc_1',
    new Map(),
    c1,
    { db: db as never }
  );
  assert.equal(idA1, idA2);
  assert.equal(c1.categoriesCreated, 1);

  // 2) Category WITHOUT ewityCategoryId — repeated syncs converge without hijacking manual category
  const c2 = makeCounts();
  const noId1 = await ensureCategory(
    { category_name: '  Serums  ' },
    'loc_1',
    new Map(),
    c2,
    { db: db as never }
  );
  const noId2 = await ensureCategory(
    { category_name: 'serums' },
    'loc_1',
    new Map(),
    c2,
    { db: db as never }
  );
  assert.equal(noId1, noId2);
  assert.notEqual(noId1, 'manual_serums');
  assert.equal(c2.categoriesCreated, 1);

  // 3) Concurrent category synchronization without ewityCategoryId creates strictly 1 doc
  const c3 = makeCounts();
  const concIds = await Promise.all([
    ensureCategory({ category_name: 'Gift Sets' }, 'loc_1', new Map(), c3, { db: db as never }),
    ensureCategory({ category_name: 'gift   sets' }, 'loc_1', new Map(), c3, { db: db as never }),
    ensureCategory({ category_name: 'Gift Sets' }, 'loc_1', new Map(), c3, { db: db as never }),
  ]);
  assert.equal(new Set(concIds).size, 1);
  assert.equal(c3.categoriesCreated, 1);

  // 4) Similar names, different parents, and different locations stay separate
  const c4 = makeCounts();
  const similarId = await ensureCategory(
    { category_name: 'Serum Sets' },
    'loc_1',
    new Map(),
    c4,
    { db: db as never }
  );
  const otherLocId = await ensureCategory(
    { category_name: 'Serums' },
    'loc_2',
    new Map(),
    c4,
    { db: db as never }
  );
  const childParentId = await ensureCategory(
    { category: { name: 'Serums', parent_id: 'hair' } },
    'loc_1',
    new Map(),
    c4,
    { db: db as never }
  );

  assert.notEqual(similarId, noId1);
  assert.notEqual(otherLocId, noId1);
  assert.notEqual(childParentId, noId1);
  assert.equal(c4.categoriesCreated, 3);

  const keyInfo = buildEwityCategoryIdentity({ category_name: '  Face   Care ' }, 'LOC_1');
  assert.equal(keyInfo.stableKey, 'loc_1|root|face care');
});

// ---------------------------------------------------------------------------
// 5. Webhook Replay Protection
// ---------------------------------------------------------------------------

test('verifyEwityWebhookSignature enforces timestamp replay window and raw-body HMAC-SHA256', () => {
  const prevSecret = process.env.EWITY_WEBHOOK_SECRET;
  process.env.EWITY_WEBHOOK_SECRET = 'test_webhook_secret_123';
  const nowSec = 1_700_000_000;
  const rawBody = Buffer.from('{ "event": "order.status_changed",\n  "id": "evt_1" }', 'utf8');

  const sign = (ts: number, body: Buffer, secret = 'test_webhook_secret_123') => {
    const hex = crypto
      .createHmac('sha256', secret)
      .update(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), body]))
      .digest('hex');
    return `t=${ts},v1=${hex}`;
  };

  try {
    // Valid timestamped signature preserving exact whitespace
    assert.equal(verifyEwityWebhookSignature(rawBody, sign(nowSec, rawBody), nowSec).ok, true);

    // Altered whitespace must fail verification
    const compactBody = Buffer.from('{"event":"order.status_changed","id":"evt_1"}', 'utf8');
    assert.equal(verifyEwityWebhookSignature(compactBody, sign(nowSec, rawBody), nowSec).ok, false);

    // Legacy bare raw-body HMAC without timestamp must be REJECTED
    const bareHex = crypto.createHmac('sha256', 'test_webhook_secret_123').update(rawBody).digest('hex');
    const missingTsRes = verifyEwityWebhookSignature(rawBody, bareHex, nowSec);
    assert.equal(missingTsRes.ok, false);
    assert.match(missingTsRes.reason || '', /timestamp/i);

    // Expired timestamp (> 300s old)
    const expiredRes = verifyEwityWebhookSignature(rawBody, sign(nowSec - 301, rawBody), nowSec);
    assert.equal(expiredRes.ok, false);
    assert.match(expiredRes.reason || '', /expired/i);

    // Future timestamp (> 300s ahead)
    const futureRes = verifyEwityWebhookSignature(rawBody, sign(nowSec + 301, rawBody), nowSec);
    assert.equal(futureRes.ok, false);
    assert.match(futureRes.reason || '', /future/i);

    // Malformed signature header
    assert.equal(verifyEwityWebhookSignature(rawBody, 't=abc,v1=nothex', nowSec).ok, false);
    assert.equal(verifyEwityWebhookSignature(rawBody, 't=1700000000,v1=deadbeef', nowSec).ok, false);

    // Invalid signature (wrong secret)
    assert.equal(verifyEwityWebhookSignature(rawBody, sign(nowSec, rawBody, 'wrong_secret'), nowSec).ok, false);
  } finally {
    if (prevSecret === undefined) delete process.env.EWITY_WEBHOOK_SECRET;
    else process.env.EWITY_WEBHOOK_SECRET = prevSecret;
  }
});

test('Already-processed webhook delivery cannot be replayed', async () => {
  const db = createFakeFirestore();
  const payload = { event: 'order.status_changed', id: 'evt_replay_1' };
  const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');

  const first = await claimEwityWebhook(rawBody, payload, { eventType: 'order.status_changed', deliveryId: 'evt_replay_1' }, { db: db as never, nowFn: () => 1_000 });
  assert.equal(first.proceed, true);

  await db.collection('webhook_events').doc(first.eventDocId).set(
    { processingStatus: 'processed' },
    { merge: true }
  );

  const replay = await claimEwityWebhook(rawBody, payload, { eventType: 'order.status_changed', deliveryId: 'evt_replay_1' }, { db: db as never, nowFn: () => 1_500 });
  assert.equal(replay.proceed, false);
  assert.equal(replay.duplicate, true);
});

test('Fake Firestore rejects undefined document properties like real Firestore', async () => {
  const db = createFakeFirestore();
  await assert.rejects(
    () =>
      db.collection('webhook_events').doc('undef_direct').set({
        payloadSummary: { item_count: undefined },
      }),
    /Cannot use "undefined" as a Firestore value.*payloadSummary\.item_count/
  );
  await assert.rejects(
    () =>
      db.runTransaction(async (tx) => {
        tx.set(db.collection('webhook_events').doc('undef_tx'), {
          payloadSummary: { item_count: undefined },
        });
      }),
    /Cannot use "undefined" as a Firestore value.*payloadSummary\.item_count/
  );
});

test('Webhook events without data.items persist cleanly with item_count null and preserve duplicate handling', async () => {
  const db = createFakeFirestore();
  const cases: Array<{ deliveryId: string; eventType: string; payload: Record<string, unknown> }> = [
    {
      deliveryId: 'evt_no_items_order',
      eventType: 'order.status_changed',
      payload: {
        event: 'order.status_changed',
        id: 'evt_no_items_order',
        data: { order_id: 'ord_123', status: 'accepted' },
      },
    },
    {
      deliveryId: 'evt_no_items_store',
      eventType: 'store.turned_on',
      payload: {
        event: 'store.turned_on',
        id: 'evt_no_items_store',
        data: { online_location_id: '2334' },
      },
    },
    {
      deliveryId: 'evt_no_items_catalogue_variants',
      eventType: 'catalogue.updated',
      payload: {
        event: 'catalogue.updated',
        id: 'evt_no_items_catalogue_variants',
        data: { online_location_id: '2334', variant_ids: ['var_1', 'var_2'] },
      },
    },
  ];

  for (const tc of cases) {
    const rawBody = Buffer.from(JSON.stringify(tc.payload), 'utf8');
    const first = await claimEwityWebhook(
      rawBody,
      tc.payload,
      { eventType: tc.eventType, deliveryId: tc.deliveryId },
      { db: db as never, nowFn: () => 2_000 }
    );
    assert.equal(first.proceed, true);
    assert.equal(first.duplicate, false);

    const saved = db.store.get(`webhook_events/${first.eventDocId}`) as
      | { payloadSummary?: Record<string, unknown> }
      | undefined;
    assert.ok(saved?.payloadSummary, `Expected persisted payloadSummary for ${tc.eventType}`);
    assert.equal(saved.payloadSummary.item_count, null);
    assert.notEqual(saved.payloadSummary.item_count, undefined);

    const duplicate = await claimEwityWebhook(
      rawBody,
      tc.payload,
      { eventType: tc.eventType, deliveryId: tc.deliveryId },
      { db: db as never, nowFn: () => 2_500 }
    );
    assert.equal(duplicate.proceed, false);
    assert.equal(duplicate.duplicate, true);
  }
});

// ---------------------------------------------------------------------------
// 6. Retry Backoff Improvements
// ---------------------------------------------------------------------------

test('Retry-After parsing supports numeric, HTTP-date, and falls back on invalid values', () => {
  const nowMs = Date.parse('2026-12-24T10:00:00.000Z');

  // Numeric delay-seconds
  assert.equal(parseRetryAfterMs('5', nowMs), 5_000);
  assert.equal(parseRetryAfterMs('0', nowMs), 0);
  assert.equal(parseRetryAfterMs('120', nowMs), EWITY_MAX_RETRY_DELAY_MS);

  // HTTP-date
  assert.equal(parseRetryAfterMs('Thu, 24 Dec 2026 10:00:07 GMT', nowMs), 7_000);
  assert.equal(parseRetryAfterMs('Thu, 24 Dec 2026 09:59:50 GMT', nowMs), 0);
  assert.equal(parseRetryAfterMs('Thu, 24 Dec 2026 10:10:00 GMT', nowMs), EWITY_MAX_RETRY_DELAY_MS);

  // Invalid / negative / empty
  assert.equal(parseRetryAfterMs('-5', nowMs), null);
  assert.equal(parseRetryAfterMs('not-a-date', nowMs), null);
  assert.equal(parseRetryAfterMs('   ', nowMs), null);
  assert.equal(parseRetryAfterMs(null, nowMs), null);

  // Equal jitter bounds: [0.5 * base, 1.0 * base]
  assert.equal(computeRetryDelayMs({ attempt: 0, randomFn: () => 0 }), 500);
  assert.equal(computeRetryDelayMs({ attempt: 0, randomFn: () => 1 }), 1_000);
  assert.equal(computeRetryDelayMs({ attempt: 2, randomFn: () => 0 }), 2_000);
  assert.equal(computeRetryDelayMs({ attempt: 2, randomFn: () => 1 }), 4_000);
  assert.equal(computeRetryDelayMs({ attempt: 10, randomFn: () => 0 }), 7_500);
  assert.equal(computeRetryDelayMs({ attempt: 10, randomFn: () => 1 }), 15_000);
});

test('EwityClient caps excessive maxRetries and preserves zero retries for createOrder and recordOrderPayment', async () => {
  const prevFetch = globalThis.fetch;
  const prevToken = process.env.EWITY_PLATFORM_TOKEN;
  const prevLoc = process.env.EWITY_ONLINE_LOCATION_ID;
  process.env.EWITY_PLATFORM_TOKEN = 'mock_token';
  process.env.EWITY_ONLINE_LOCATION_ID = 'loc_1';

  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ message: 'Too many requests' }), {
      status: 429,
      headers: {
        'content-type': 'application/json',
        'retry-after': '0',
      },
    });
  }) as typeof fetch;

  try {
    const client = new EwityClient();

    // Excessive maxRetries capped at EWITY_HARD_MAX_RETRIES (1 initial + 5 retries = 6 calls)
    calls = 0;
    await assert.rejects(
      () => client.request('/stores', { method: 'GET', maxRetries: 50, requireLocationId: false }),
      (err: unknown) => err instanceof EwityApiError && err.status === 429
    );
    assert.equal(calls, 1 + EWITY_HARD_MAX_RETRIES);

    // createOrder stays at zero retries
    calls = 0;
    await assert.rejects(
      () =>
        client.createOrder({
          online_location_id: 'loc_1',
          fulfilment_type: 'delivery',
          customer: { mobile: '7000000' },
          lines: [{ variant_id: 'v1', unit_quantity: 1 }],
        }),
      (err: unknown) => err instanceof EwityApiError && err.status === 429
    );
    assert.equal(calls, 1);

    // recordOrderPayment stays at zero retries
    calls = 0;
    await assert.rejects(
      () => client.recordOrderPayment('ew_1', { amount: 100, ref: 'REF-1' }),
      (err: unknown) => err instanceof EwityApiError && err.status === 429
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevToken === undefined) delete process.env.EWITY_PLATFORM_TOKEN;
    else process.env.EWITY_PLATFORM_TOKEN = prevToken;
    if (prevLoc === undefined) delete process.env.EWITY_ONLINE_LOCATION_ID;
    else process.env.EWITY_ONLINE_LOCATION_ID = prevLoc;
  }
});

// ---------------------------------------------------------------------------
// 7. Low-risk: Stale isRunning status recovery
// ---------------------------------------------------------------------------

test('reconcileStaleSyncStatus clears stale isRunning only when lease is not actively held', async () => {
  const now = 1_700_000_000_000;

  // Case A: Lease actively held — MUST NOT clear isRunning
  const activeDb = createFakeFirestore({
    'settings/ewity_status': { isRunning: true },
    'integration_locks/ewity_catalogue_sync': {
      running: true,
      ownerId: 'active_owner',
      expiresAtMs: now + 60_000,
    },
  });
  const activeRes = await reconcileStaleSyncStatus({ db: activeDb as never, nowFn: () => now });
  assert.equal(activeRes.cleared, false);
  assert.equal(activeRes.isRunning, true);
  assert.equal(activeDb.store.get('settings/ewity_status')!.isRunning, true);

  // Case B: Lease expired — safely clears isRunning
  const staleDb = createFakeFirestore({
    'settings/ewity_status': { isRunning: true },
    'integration_locks/ewity_catalogue_sync': {
      running: true,
      ownerId: 'dead_owner',
      expiresAtMs: now - 5_000,
    },
  });
  const staleRes = await reconcileStaleSyncStatus({ db: staleDb as never, nowFn: () => now });
  assert.equal(staleRes.cleared, true);
  assert.equal(staleRes.isRunning, false);
  assert.equal(staleDb.store.get('settings/ewity_status')!.isRunning, false);
});

