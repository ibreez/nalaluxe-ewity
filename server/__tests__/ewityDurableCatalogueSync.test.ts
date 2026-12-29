import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  cancelCatalogueSyncJob,
  computeJobProgressFromBatchStats,
  getSyncJobStatus,
  packCatalogueIntoBatches,
  previewCatalogueSync,
  processCatalogueSyncBatch,
  resumeCatalogueSyncJob,
  startCatalogueSyncJob,
  SYNC_JOB_BATCHES_SUBCOLLECTION,
  SYNC_JOB_FAILURES_SUBCOLLECTION,
  SYNC_JOBS_COLLECTION,
  type CatalogueSyncJobDeps,
} from '../ewityCatalogueSyncJobService.js';
import {
  createCloudTasksDispatcher,
  DurableDispatchUnconfiguredError,
  type CatalogueBatchTaskPayload,
  type CatalogueTaskDispatcher,
} from '../cloudTasksDispatcher.js';
import { createEwityInternalRouter } from '../ewityInternalRoutes.js';
import { createEwityAdminRouter } from '../ewityAdminProxyRoutes.js';
import { upsertEwityProduct, type SyncCounts } from '../ewityCatalogueSyncService.js';
import { createEwitySyncProxyClient } from '../ewitySyncProxyClient.js';

// ---------------------------------------------------------------------------
// Minimal atomic in-memory Firestore fake (supports subcollections, where ==,
// orderBy desc, limit, merge sets, deletes, and serialized runTransaction).
// ---------------------------------------------------------------------------
function deepClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
  // Preserve FieldValue sentinels (identified by constructor name)
  if (value.constructor && value.constructor.name !== 'Object' && value.constructor.name !== 'Array') {
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => deepClone(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = deepClone(v);
  }
  return out as T;
}

class FakeFirestore {
  store = new Map<string, Record<string, unknown>>();
  deletedPaths: string[] = [];
  private autoIdCounter = 0;
  private txChain: Promise<unknown> = Promise.resolve();

  private applySet(docPath: string, data: Record<string, unknown>, options?: { merge?: boolean }) {
    const existing = options?.merge ? this.store.get(docPath) || {} : {};
    const next: Record<string, unknown> = { ...deepClone(existing) };
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && v.constructor?.name === 'ServerTimestampTransform') {
        next[k] = new Date().toISOString();
      } else {
        next[k] = deepClone(v);
      }
    }
    this.store.set(docPath, next);
  }

  doc(docPath: string) {
    const normalized = docPath.replace(/^\/+|\/+$/g, '');
    const parts = normalized.split('/');
    const id = parts[parts.length - 1];
    const self = this;

    const ref = {
      id,
      path: normalized,
      async get() {
        const data = self.store.get(normalized);
        return {
          id,
          exists: data !== undefined,
          ref,
          data: () => (data !== undefined ? deepClone(data) : undefined),
        };
      },
      async set(data: Record<string, unknown>, options?: { merge?: boolean }) {
        self.applySet(normalized, data, options);
      },
      async update(data: Record<string, unknown>) {
        if (!self.store.has(normalized)) {
          throw new Error(`NOT_FOUND: ${normalized}`);
        }
        self.applySet(normalized, data, { merge: true });
      },
      async delete() {
        self.deletedPaths.push(normalized);
        self.store.delete(normalized);
      },
      collection(subName: string) {
        return self.collection(`${normalized}/${subName}`);
      },
    };
    return ref;
  }

  collection(colPath: string) {
    const prefix = colPath.replace(/^\/+|\/+$/g, '');
    const self = this;

    const makeQuery = (
      filters: Array<{ field: string; value: unknown }> = [],
      orderBySpec: { field: string; dir: 'asc' | 'desc' } | null = null,
      maxDocs: number | null = null
    ) => ({
      where(field: string, op: string, value: unknown) {
        assert.equal(op, '==', 'FakeFirestore only supports == operator');
        return makeQuery([...filters, { field, value }], orderBySpec, maxDocs);
      },
      orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
        return makeQuery(filters, { field, dir }, maxDocs);
      },
      limit(n: number) {
        return makeQuery(filters, orderBySpec, n);
      },
      async get() {
        const directDepth = prefix.split('/').length + 1;
        let entries: Array<{ path: string; id: string; data: Record<string, unknown> }> = [];

        for (const [docPath, data] of self.store.entries()) {
          if (!docPath.startsWith(`${prefix}/`)) continue;
          const parts = docPath.split('/');
          if (parts.length !== directDepth) continue;
          const matches = filters.every((f) => data[f.field] === f.value);
          if (!matches) continue;
          entries.push({ path: docPath, id: parts[parts.length - 1], data: deepClone(data) });
        }

        if (orderBySpec) {
          entries.sort((a, b) => {
            const av = String(a.data[orderBySpec.field] ?? '');
            const bv = String(b.data[orderBySpec.field] ?? '');
            return orderBySpec.dir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
          });
        }

        if (typeof maxDocs === 'number') {
          entries = entries.slice(0, maxDocs);
        }

        const docs = entries.map((e) => {
          const ref = self.doc(e.path);
          return {
            id: e.id,
            exists: true,
            ref,
            data: () => deepClone(e.data),
          };
        });

        return {
          empty: docs.length === 0,
          size: docs.length,
          docs,
        };
      },
    });

    return {
      doc(docId?: string) {
        const id = docId || `auto_job_${++self.autoIdCounter}`;
        return self.doc(`${prefix}/${id}`);
      },
      async add(data: Record<string, unknown>) {
        const id = `auto_doc_${++self.autoIdCounter}`;
        const ref = self.doc(`${prefix}/${id}`);
        await ref.set(data);
        return ref;
      },
      ...makeQuery(),
    };
  }

  async runTransaction<T>(
    fn: (tx: {
      get: (ref: { get: () => Promise<unknown> }) => Promise<any>;
      set: (
        ref: { path: string },
        data: Record<string, unknown>,
        options?: { merge?: boolean }
      ) => void;
      update: (ref: { path: string }, data: Record<string, unknown>) => void;
      delete: (ref: { path: string }) => void;
    }) => Promise<T>
  ): Promise<T> {
    const run = async (): Promise<T> => {
      const writes: Array<() => void> = [];
      const tx = {
        get: (ref: { get: () => Promise<unknown> }) => ref.get(),
        set: (
          ref: { path: string },
          data: Record<string, unknown>,
          options?: { merge?: boolean }
        ) => {
          writes.push(() => this.applySet(ref.path, data, options));
        },
        update: (ref: { path: string }, data: Record<string, unknown>) => {
          writes.push(() => {
            if (!this.store.has(ref.path)) throw new Error(`NOT_FOUND: ${ref.path}`);
            this.applySet(ref.path, data, { merge: true });
          });
        },
        delete: (ref: { path: string }) => {
          writes.push(() => {
            this.deletedPaths.push(ref.path);
            this.store.delete(ref.path);
          });
        },
      };
      const result = await fn(tx);
      for (const apply of writes) apply();
      return result;
    };

    const next = this.txChain.then(run, run);
    this.txChain = next.catch(() => {});
    return next;
  }
}

function createFakeDispatcher(configured = true) {
  const enqueued: CatalogueBatchTaskPayload[] = [];
  const dispatcher: CatalogueTaskDispatcher = {
    isConfigured: () => configured,
    getMissingVars: () =>
      configured
        ? []
        : ['CLOUD_TASKS_PROJECT', 'CLOUD_TASKS_LOCATION', 'CLOUD_TASKS_QUEUE'],
    async enqueueBatchTask(payload) {
      if (!configured) {
        throw new DurableDispatchUnconfiguredError([
          'CLOUD_TASKS_PROJECT',
          'CLOUD_TASKS_LOCATION',
          'CLOUD_TASKS_QUEUE',
        ]);
      }
      enqueued.push({ ...payload });
      return { taskName: `projects/test/tasks/${enqueued.length}` };
    },
  };
  return { dispatcher, enqueued };
}

function makeCatalogueProducts(count: number, prefix = 'ewp') {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}_${idx + 1}`,
    product_name: `Test Product ${idx + 1}`,
    description: `Ewity description ${idx + 1}`,
    price: 100 + idx,
    category_id: 'cat_1',
    category_name: 'Watches',
    quantity: 5,
    available: true,
    images: [`https://ewity.example/img-${idx + 1}.jpg`],
  }));
}

function makeFullCataloguePageResponse(products: Array<Record<string, unknown>>) {
  return {
    data: products,
    raw: {
      data: {
        categories: [{ id: 'cat_1', name: 'Watches', products }],
        products,
      },
    },
    endpoint: '/platform-v1/locations/2334/catalogue',
    responseSource: 'full_catalogue' as const,
    fullCatalogueValidation: {
      isFullCatalogueEndpoint: true,
      endpoint: '/platform-v1/locations/2334/catalogue',
      hasPaginationIndicators: false,
      valid: true,
      malformed: false,
      productCount: products.length,
      flattenedItemCount: products.length,
    },
  };
}

function createBaseDeps(
  db: FakeFirestore,
  products: Array<Record<string, unknown>>,
  overrides: Partial<CatalogueSyncJobDeps> = {}
) {
  const { dispatcher, enqueued } = createFakeDispatcher(true);
  const nowState = { ms: Date.parse('2026-12-27T12:00:00.000Z') };
  const deps: CatalogueSyncJobDeps = {
    db: db as any,
    dispatcher,
    listStoresFn: async () => [
      {
        id: 1,
        name: 'Flagship Store',
        online_locations: [{ id: 2334, name: 'Online Store' }],
      },
    ],
    getEffectiveLocationIdFn: async () => '2334',
    getLocationCataloguePageFn: async () => makeFullCataloguePageResponse(products) as any,
    nowFn: () => nowState.ms,
    batchSize: 10,
    concurrency: 3,
    leaseMs: 60_000,
    heartbeatIntervalMs: 30_000,
    ...overrides,
  };
  return { deps, dispatcher, enqueued, nowState };
}

async function drainQueue(enqueued: CatalogueBatchTaskPayload[], deps: CatalogueSyncJobDeps) {
  let guard = 0;
  while (enqueued.length > 0 && guard < 100) {
    guard += 1;
    const nextTask = enqueued.shift()!;
    await processCatalogueSyncBatch(nextTask, deps);
  }
  assert.ok(guard < 100, 'Queue drain exceeded safety iteration limit');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('1. Cloud Tasks dispatcher fails closed when unconfigured and formats OIDC request properly when configured', async () => {
  const unconfigured = createCloudTasksDispatcher({
    getConfigFn: () => ({
      project: '',
      location: '',
      queue: '',
      serviceAccountEmail: '',
      targetBaseUrl: '',
      audience: '',
      missingVars: ['CLOUD_TASKS_PROJECT', 'CLOUD_TASKS_QUEUE'],
    }),
  });
  assert.equal(unconfigured.isConfigured(), false);
  await assert.rejects(
    () => unconfigured.enqueueBatchTask({ jobId: 'job_1', batchIndex: 0 }),
    (err: unknown) =>
      err instanceof DurableDispatchUnconfiguredError &&
      err.status === 503 &&
      err.code === 'DURABLE_DISPATCH_UNCONFIGURED'
  );

  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const configured = createCloudTasksDispatcher({
    getConfigFn: () => ({
      project: 'gen-lang-client-0564185396',
      location: 'asia-southeast1',
      queue: 'ewity-catalogue-sync',
      serviceAccountEmail: 'ewity-tasks@gen-lang-client-0564185396.iam.gserviceaccount.com',
      targetBaseUrl: 'https://ewity-sync-xowxsgulkq-as.a.run.app',
      audience: 'https://ewity-sync-xowxsgulkq-as.a.run.app',
      missingVars: [],
    }),
    getAccessTokenFn: async () => 'fake-access-token',
    fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response(JSON.stringify({ name: 'projects/p/locations/l/queues/q/tasks/123' }), {
        status: 200,
      });
    }) as typeof fetch,
  });

  const result = await configured.enqueueBatchTask({
    jobId: 'job_abc',
    batchIndex: 2,
    runGeneration: 3,
  });
  assert.equal(result.taskName, 'projects/p/locations/l/queues/q/tasks/123');
  assert.ok(capturedUrl.includes('cloudtasks.googleapis.com/v2/projects/gen-lang-client-0564185396'));
  const body = JSON.parse(String(capturedInit?.body));
  assert.equal(
    body.task.httpRequest.url,
    'https://ewity-sync-xowxsgulkq-as.a.run.app/api/internal/ewity/catalogue-sync/jobs/job_abc/run-batch'
  );
  assert.equal(
    body.task.httpRequest.oidcToken.audience,
    'https://ewity-sync-xowxsgulkq-as.a.run.app'
  );
  const decodedPayload = JSON.parse(
    Buffer.from(body.task.httpRequest.body, 'base64').toString('utf8')
  );
  assert.deepEqual(decodedPayload, {
    batchIndex: 2,
    retryFailedOnly: false,
    reconcileOnly: false,
    runGeneration: 3,
  });
});

test('2. packCatalogueIntoBatches enforces both item limit and Firestore byte limit', () => {
  const smallItems = makeCatalogueProducts(25);
  const byCount = packCatalogueIntoBatches(smallItems, 10);
  assert.deepEqual(
    byCount.map((c) => c.length),
    [10, 10, 5]
  );

  // Oversized items split by byte budget even when item count < batchSize
  const largeDesc = 'x'.repeat(250_000);
  const bigItems = makeCatalogueProducts(4).map((p) => ({ ...p, description: largeDesc }));
  const byBytes = packCatalogueIntoBatches(bigItems, 100, 600_000);
  assert.ok(byBytes.length >= 2, 'Large items must split into multiple Firestore-safe chunks');
  assert.equal(
    byBytes.reduce((sum, c) => sum + c.length, 0),
    4
  );
});

test('3. Preview is read-only and confirmation + location validation + dispatch config are enforced', async () => {
  const db = new FakeFirestore();
  const products = makeCatalogueProducts(14);
  const { deps, enqueued } = createBaseDeps(db, products);

  const preview = await previewCatalogueSync({}, deps);
  assert.equal(preview.locationId, '2334');
  assert.equal(preview.storeName, 'Flagship Store');
  assert.equal(preview.locationName, 'Online Store');
  assert.equal(preview.expectedTotalProducts, 14);
  assert.equal(preview.estimatedBatches, 2);
  assert.equal(preview.fullCatalogueValidated, true);
  assert.equal(preview.dispatchConfigured, true);
  assert.equal(enqueued.length, 0, 'Preview must never enqueue tasks');
  assert.equal(
    (await db.collection(SYNC_JOBS_COLLECTION).get()).size,
    0,
    'Preview must never create a job document'
  );
  assert.equal(
    (await db.collection('products').get()).size,
    0,
    'Preview must never modify products'
  );

  // Confirmation required
  await assert.rejects(
    () =>
      startCatalogueSyncJob(
        { actorUid: 'admin_1', locationId: '2334', confirmed: false },
        deps
      ),
    (err: any) => err.status === 400 && err.code === 'CONFIRMATION_REQUIRED'
  );

  // Location mismatch rejected — never silently switches
  await assert.rejects(
    () =>
      startCatalogueSyncJob(
        { actorUid: 'admin_1', locationId: '9999', confirmed: true },
        deps
      ),
    (err: any) => err.status === 409 && err.code === 'LOCATION_MISMATCH'
  );

  // Unconfigured Cloud Tasks fails closed (503)
  const unconfigured = createFakeDispatcher(false);
  await assert.rejects(
    () =>
      startCatalogueSyncJob(
        { actorUid: 'admin_1', locationId: '2334', confirmed: true },
        { ...deps, dispatcher: unconfigured.dispatcher }
      ),
    (err: any) => err.status === 503 && err.code === 'DURABLE_DISPATCH_UNCONFIGURED'
  );
});

test('4. Full multi-batch execution tracks accurate progress, prevents duplicates, and rejects duplicate active jobs', async () => {
  const db = new FakeFirestore();
  const products = makeCatalogueProducts(23);
  const { deps, enqueued } = createBaseDeps(db, products, { batchSize: 10 });

  const started = await startCatalogueSyncJob(
    { actorUid: 'admin_1', actorEmail: 'admin@nalaluxe.test', locationId: '2334', confirmed: true },
    deps
  );
  assert.equal(started.status, 'queued');
  assert.equal(started.totalProducts, 23);
  assert.equal(started.totalBatches, 3);
  assert.equal(started.remainingProducts, 23);
  assert.equal(started.progressPercentage, 0);
  assert.equal(enqueued.length, 1);

  // Duplicate active job rejected with 409 SYNC_JOB_ALREADY_ACTIVE
  await assert.rejects(
    () =>
      startCatalogueSyncJob(
        { actorUid: 'admin_2', locationId: '2334', confirmed: true },
        deps
      ),
    (err: any) =>
      err.status === 409 &&
      err.code === 'SYNC_JOB_ALREADY_ACTIVE' &&
      err.details?.activeJobId === started.jobId
  );

  await drainQueue(enqueued, deps);

  const finalJob = await getSyncJobStatus(started.jobId, {}, deps);
  assert.equal(finalJob.status, 'completed');
  assert.equal(finalJob.totalProducts, 23);
  assert.equal(finalJob.processedProducts, 23);
  assert.equal(finalJob.syncedProducts, 23);
  assert.equal(finalJob.createdProducts, 23);
  assert.equal(finalJob.updatedProducts, 0);
  assert.equal(finalJob.failedProducts, 0);
  assert.equal(finalJob.remainingProducts, 0);
  assert.equal(finalJob.progressPercentage, 100);
  assert.equal(finalJob.deactivationBlockedReason, null);
  assert.equal((await db.collection('products').get()).size, 23);

  // Replaying an already-completed batch is strictly idempotent (zero double counting)
  const replay = await processCatalogueSyncBatch(
    { jobId: started.jobId, batchIndex: 0, runGeneration: finalJob.runGeneration },
    deps
  );
  assert.equal(replay.skipped, true);
  assert.equal(replay.job.syncedProducts, 23);
  assert.equal(replay.job.createdProducts, 23);
});

test('5. Concurrent worker skips when active lease held; expired lease is reclaimed safely', async () => {
  const db = new FakeFirestore();
  const products = makeCatalogueProducts(10);
  const { deps, enqueued, nowState } = createBaseDeps(db, products, {
    batchSize: 10,
    leaseMs: 30_000,
  });

  const job = await startCatalogueSyncJob(
    { actorUid: 'admin_1', locationId: '2334', confirmed: true },
    deps
  );
  enqueued.length = 0;

  // Seed active unexpired lease held by another worker
  await db.doc('integration_locks/ewity_catalogue_sync_2334').set({
    running: true,
    ownerId: 'other-worker',
    expiresAtMs: nowState.ms + 25_000,
  });

  const skipped = await processCatalogueSyncBatch({ jobId: job.jobId, batchIndex: 0 }, deps);
  assert.equal(skipped.skipped, true);
  assert.ok(skipped.reason?.toLowerCase().includes('lease'));

  // Advance clock past lease expiry -> worker reclaims and finishes cleanly
  nowState.ms += 35_000;
  const reclaimed = await processCatalogueSyncBatch({ jobId: job.jobId, batchIndex: 0 }, deps);
  assert.equal(reclaimed.skipped, undefined);
  assert.equal(reclaimed.job.syncedProducts, 10);
  assert.equal(reclaimed.enqueuedNext, true);
});

test('6. Failed product reporting, partial status, premature deactivation block, and safe retryFailedOnly', async () => {
  const db = new FakeFirestore();
  const products = makeCatalogueProducts(12);
  let failTarget = true;
  const upsertCountsById = new Map<string, number>();

  const { deps, enqueued } = createBaseDeps(db, products, {
    batchSize: 10,
    upsertProductFn: async (item, locationId, categoryCache, counts, seenIds, options) => {
      const id = String((item as Record<string, unknown>).id);
      upsertCountsById.set(id, (upsertCountsById.get(id) || 0) + 1);
      if (id === 'ewp_3' && failTarget) {
        throw new Error('Transient Firestore error while writing ewp_3');
      }
      return upsertEwityProduct(item, locationId, categoryCache, counts, seenIds, options);
    },
  });

  // Pre-seed an existing synced product missing from Ewity — must NOT be deactivated on partial sync
  await db.doc('products/missing_existing').set({
    name: 'Old Discontinued Watch',
    ewityProductId: 'ewp_missing',
    ewityLocationId: '2334',
    isActive: true,
    isAvailable: true,
    outOfStock: false,
  });

  const started = await startCatalogueSyncJob(
    { actorUid: 'admin_1', locationId: '2334', confirmed: true },
    deps
  );
  await drainQueue(enqueued, deps);

  const partialJob = await getSyncJobStatus(started.jobId, {}, deps);
  assert.equal(partialJob.status, 'partial');
  assert.equal(partialJob.syncedProducts, 11);
  assert.equal(partialJob.failedProducts, 1);
  assert.equal(partialJob.deactivatedProducts, 0);
  assert.ok(partialJob.deactivationBlockedReason?.includes('failed'));
  assert.equal(partialJob.canRetryFailed, true);
  assert.equal(partialJob.failures?.length, 1);
  assert.equal(partialJob.failures?.[0].ewityProductId, 'ewp_3');

  // Missing product MUST remain active because sync had 1 failure
  const missingAfterPartial = (await db.doc('products/missing_existing').get()).data();
  assert.equal(missingAfterPartial?.isActive, true);

  // Now fix the transient failure and run retryFailedOnly — only ewp_3 should be retried
  failTarget = false;
  const resumed = await resumeCatalogueSyncJob(
    { jobId: started.jobId, actorUid: 'admin_1', retryFailedOnly: true },
    deps
  );
  assert.equal(resumed.status, 'queued');
  assert.equal(resumed.retryFailedOnly, true);
  assert.equal(resumed.runGeneration, partialJob.runGeneration + 1);

  await drainQueue(enqueued, deps);

  const recoveredJob = await getSyncJobStatus(started.jobId, {}, deps);
  assert.equal(recoveredJob.status, 'completed');
  assert.equal(recoveredJob.syncedProducts, 12);
  assert.equal(recoveredJob.failedProducts, 0);
  assert.equal(recoveredJob.failures?.length, 0, 'Cleared failure record after retry success');

  // Already-succeeded products must NEVER be written again during retryFailedOnly
  assert.equal(upsertCountsById.get('ewp_1'), 1);
  assert.equal(upsertCountsById.get('ewp_2'), 1);
  assert.equal(upsertCountsById.get('ewp_3'), 2);

  // Now that all 12 products succeeded with 0 failures & ratio <= 50%, missing product is safely deactivated (NOT deleted)
  assert.equal(recoveredJob.deactivatedProducts, 1);
  const missingAfterComplete = (await db.doc('products/missing_existing').get()).data();
  assert.equal(missingAfterComplete?.isActive, false);
  assert.equal(missingAfterComplete?.isAvailable, false);
  assert.equal(missingAfterComplete?.outOfStock, true);
  assert.ok(
    !db.deletedPaths.includes('products/missing_existing'),
    'Reconciliation must NEVER delete products'
  );
});

test('7. Unvalidated catalogue and excessive deactivation ratio both block missing-product deactivation', async () => {
  // Case A: unvalidated response (no pagination metadata & not full_catalogue endpoint)
  const dbA = new FakeFirestore();
  const productsA = makeCatalogueProducts(5);
  await dbA.doc('products/old_a').set({
    name: 'Legacy Product A',
    ewityProductId: 'ewp_legacy_a',
    ewityLocationId: '2334',
    isActive: true,
  });
  const unvalidatedDeps = createBaseDeps(dbA, productsA, {
    getLocationCataloguePageFn: async () =>
      ({
        data: productsA,
        raw: { data: productsA },
        endpoint: '/platform-v1/locations/2334/products',
        responseSource: 'paginated_list',
        meta: {},
      }) as any,
  });

  const jobA = await startCatalogueSyncJob(
    { actorUid: 'admin_1', locationId: '2334', confirmed: true },
    unvalidatedDeps.deps
  );
  await drainQueue(unvalidatedDeps.enqueued, unvalidatedDeps.deps);
  const finishedA = await getSyncJobStatus(jobA.jobId, {}, unvalidatedDeps.deps);
  assert.equal(finishedA.status, 'partial');
  assert.equal(finishedA.deactivatedProducts, 0);
  assert.ok(finishedA.deactivationBlockedReason);
  assert.equal((await dbA.doc('products/old_a').get()).data()?.isActive, true);

  // Case B: ratio safeguard blocks deactivating >50% of active products
  const dbB = new FakeFirestore();
  const productsB = makeCatalogueProducts(1);
  for (let i = 1; i <= 4; i++) {
    await dbB.doc(`products/old_${i}`).set({
      name: `Old ${i}`,
      ewityProductId: `ewp_old_${i}`,
      ewityLocationId: '2334',
      isActive: true,
    });
  }
  const ratioDeps = createBaseDeps(dbB, productsB, { maxDeactivationRatio: 0.5 });
  const jobB = await startCatalogueSyncJob(
    { actorUid: 'admin_1', locationId: '2334', confirmed: true },
    ratioDeps.deps
  );
  await drainQueue(ratioDeps.enqueued, ratioDeps.deps);
  const finishedB = await getSyncJobStatus(jobB.jobId, {}, ratioDeps.deps);
  assert.equal(finishedB.status, 'partial');
  assert.equal(finishedB.deactivatedProducts, 0);
  assert.ok(finishedB.deactivationBlockedReason?.includes('EWITY_MAX_DEACTIVATION_RATIO'));
  assert.equal((await dbB.doc('products/old_1').get()).data()?.isActive, true);
});

test('8. Cancellation stops queued jobs immediately and halts running jobs without reconciliation', async () => {
  const db = new FakeFirestore();
  const products = makeCatalogueProducts(15);
  await db.doc('products/keep_me').set({
    name: 'Must Stay Active',
    ewityProductId: 'ewp_keep',
    ewityLocationId: '2334',
    isActive: true,
  });

  const { deps, enqueued } = createBaseDeps(db, products, { batchSize: 10 });
  const job = await startCatalogueSyncJob(
    { actorUid: 'admin_1', locationId: '2334', confirmed: true },
    deps
  );

  // Immediate cancellation on queued job
  const cancelled = await cancelCatalogueSyncJob(
    { jobId: job.jobId, actorUid: 'admin_1' },
    deps
  );
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancelRequested, true);

  // Queued worker task arriving afterwards skips cleanly without writing any products
  const skipped = await processCatalogueSyncBatch(enqueued.shift()!, deps);
  assert.equal(skipped.skipped, true);
  assert.equal((await db.collection('products').get()).size, 1);
  assert.equal((await db.doc('products/keep_me').get()).data()?.isActive, true);
});

test('9. Worker restart resumption skips already-completed batches and completes remaining batches', async () => {
  const db = new FakeFirestore();
  const products = makeCatalogueProducts(20);
  const { deps, enqueued, nowState } = createBaseDeps(db, products, {
    batchSize: 10,
    leaseMs: 30_000,
  });

  const job = await startCatalogueSyncJob(
    { actorUid: 'admin_1', locationId: '2334', confirmed: true },
    deps
  );
  // Run ONLY batch 0, then simulate worker crash with stale expired lease
  const batch0Task = enqueued.shift()!;
  await processCatalogueSyncBatch(batch0Task, deps);
  enqueued.length = 0;

  await db.collection(SYNC_JOBS_COLLECTION).doc(job.jobId).set(
    {
      status: 'running',
      leaseOwnerId: 'dead-worker',
      leaseExpiresAtMs: nowState.ms - 5_000,
    },
    { merge: true }
  );

  const stalledView = await getSyncJobStatus(job.jobId, {}, deps);
  assert.equal(stalledView.stalled, true);
  assert.equal(stalledView.canResume, true);
  assert.equal(stalledView.syncedProducts, 10);
  assert.equal(stalledView.remainingProducts, 10);

  // Resume skips batch 0 and runs batch 1 + reconciliation
  await resumeCatalogueSyncJob({ jobId: job.jobId, actorUid: 'admin_1' }, deps);
  assert.equal(enqueued[0].batchIndex, 1, 'Resume must target first incomplete batch');

  // Verify batch 0 checkpoint stayed completed
  const b0 = (
    await db
      .collection(SYNC_JOBS_COLLECTION)
      .doc(job.jobId)
      .collection(SYNC_JOB_BATCHES_SUBCOLLECTION)
      .doc('0000')
      .get()
  ).data();
  assert.equal(b0?.status, 'completed');

  await drainQueue(enqueued, deps);
  const done = await getSyncJobStatus(job.jobId, {}, deps);
  assert.equal(done.status, 'completed');
  assert.equal(done.syncedProducts, 20);
  assert.equal(done.remainingProducts, 0);
  assert.equal(done.progressPercentage, 100);
});

test('10. upsertEwityProduct preserves custom descriptions, images, prices, variants, and website-only fields', async () => {
  const db = new FakeFirestore();
  await db.doc('products/existing_prod').set({
    name: 'Classic Watch',
    ewityProductId: 'ewp_preserve_1',
    ewityLocationId: '2334',
    description: 'Curated NalaLuxe editorial description',
    descriptionSource: 'admin',
    image: 'https://cdn.nalaluxe.test/custom-hero.jpg',
    images: ['https://cdn.nalaluxe.test/custom-hero.jpg'],
    imageSource: 'admin',
    price: 450,
    priceLockedByAdmin: true,
    provenance: 'Swiss Atelier',
    atelierArchive: true,
    isTrending: true,
    relatedProductIds: ['rel_1', 'rel_2'],
    variants: [{ id: 'v1', name: 'Gold', price: 500, stock: 2 }],
    isActive: true,
  });

  const counts: SyncCounts = {
    fetched: 0,
    created: 0,
    updated: 0,
    deactivated: 0,
    categoriesCreated: 0,
    failed: 0,
  };
  const seen = new Set<string>();
  await upsertEwityProduct(
    {
      id: 'ewp_preserve_1',
      product_name: 'Classic Watch',
      description: 'Plain POS description',
      image_url: 'https://ewity.example/pos.jpg',
      price: 0, // Zero/missing price must NOT overwrite valid storefront price
      quantity: 9,
      available: true,
      variants: [{ id: 'v1', name: 'Gold', price: 0, quantity: 9 }],
    },
    '2334',
    new Map<string, string>(),
    counts,
    seen,
    { db: db as any, errors: [] }
  );

  const updated = (await db.doc('products/existing_prod').get()).data()!;
  assert.equal(counts.updated, 1);
  assert.equal(updated.description, 'Curated NalaLuxe editorial description');
  assert.equal(updated.image, 'https://cdn.nalaluxe.test/custom-hero.jpg');
  assert.equal(updated.price, 450);
  assert.equal(updated.provenance, 'Swiss Atelier');
  assert.equal(updated.atelierArchive, true);
  assert.equal(updated.isTrending, true);
  assert.deepEqual(updated.relatedProductIds, ['rel_1', 'rel_2']);
  assert.equal(Array.isArray(updated.variants), true);
  assert.equal((updated.variants as Array<{ price: number }>)[0].price, 500);
});

test('11. OIDC internal routes, admin proxy routes, HTTP 202 status codes, and audit logs', async () => {
  const db = new FakeFirestore();
  const products = makeCatalogueProducts(6);
  const { deps } = createBaseDeps(db, products, { batchSize: 10 });
  const auditLogs: Array<{ action: string; actorUid: string; target: string }> = [];

  const ALLOWED_SA = 'nalaluxe-runtime@gen-lang-client-0564185396.iam.gserviceaccount.com';
  const AUDIENCE = 'https://ewity-sync-xowxsgulkq-as.a.run.app';

  const internalApp = express();
  internalApp.use(express.json());
  internalApp.use(
    '/api/internal/ewity',
    createEwityInternalRouter({
      authDeps: {
        getExpectedAudienceFn: () => AUDIENCE,
        getAllowedCallerSasFn: () => [ALLOWED_SA],
        verifyIdTokenFn: async (idToken) => {
          if (idToken === 'good-oidc') {
            return {
              email: ALLOWED_SA,
              email_verified: true,
              sub: 'svc_sub_1',
              aud: AUDIENCE,
              iss: 'https://accounts.google.com',
            };
          }
          if (idToken === 'wrong-sa-oidc') {
            return {
              email: 'evil@other.iam.gserviceaccount.com',
              email_verified: true,
              sub: 'evil_sub',
              aud: AUDIENCE,
              iss: 'https://accounts.google.com',
            };
          }
          throw new Error('Invalid OIDC token');
        },
      },
      writeAuditLogFn: async (actorUid, _email, action, target) => {
        auditLogs.push({ action, actorUid, target });
      },
      previewSyncJobFn: (p) => previewCatalogueSync(p, deps),
      startSyncJobFn: (p) => startCatalogueSyncJob(p, deps),
      getSyncJobFn: (id, opt) => getSyncJobStatus(id, opt, deps),
      listSyncJobsFn: async (limit) => {
        const snap = await db
          .collection(SYNC_JOBS_COLLECTION)
          .orderBy('startedAt', 'desc')
          .limit(limit)
          .get();
        return snap.docs.map((d) => ({ jobId: d.id, ...(d.data() as any) }));
      },
      resumeSyncJobFn: (p) => resumeCatalogueSyncJob(p, deps),
      cancelSyncJobFn: (p) => cancelCatalogueSyncJob(p, deps),
      runSyncBatchFn: (p) => processCatalogueSyncBatch(p, deps),
    })
  );

  const internalServer = http.createServer(internalApp);
  await new Promise<void>((resolve) => internalServer.listen(0, '127.0.0.1', resolve));
  const internalPort = (internalServer.address() as { port: number }).port;
  const internalBaseUrl = `http://127.0.0.1:${internalPort}`;

  const proxyClient = createEwitySyncProxyClient({
    getServiceUrlFn: () => internalBaseUrl,
    getAudienceFn: () => AUDIENCE,
    getIdTokenFn: async () => 'good-oidc',
  });

  const adminApp = express();
  adminApp.use(express.json());
  adminApp.use(
    '/api/admin',
    createEwityAdminRouter({
      isProxyModeFn: () => true,
      proxyClient,
      requireAdminMiddleware: (req, res, next) => {
        const auth = String(req.headers.authorization || '');
        if (auth === 'Bearer admin-token') {
          (req as any).authUser = {
            uid: 'admin_uid_1',
            email: 'admin@nalaluxe.test',
            role: 'admin',
          };
          return next();
        }
        if (auth === 'Bearer customer-token') {
          return res.status(403).json({ error: 'Admin access required.' });
        }
        return res.status(401).json({ error: 'Authentication required.' });
      },
    })
  );

  const adminServer = http.createServer(adminApp);
  await new Promise<void>((resolve) => adminServer.listen(0, '127.0.0.1', resolve));
  const adminPort = (adminServer.address() as { port: number }).port;
  const adminBaseUrl = `http://127.0.0.1:${adminPort}`;

  try {
    // OIDC rejection: missing token -> 401
    const noAuthInternal = await fetch(`${internalBaseUrl}/api/internal/ewity/catalogue-sync/jobs`);
    assert.equal(noAuthInternal.status, 401);

    // OIDC rejection: wrong SA -> 403
    const wrongSaInternal = await fetch(`${internalBaseUrl}/api/internal/ewity/catalogue-sync/jobs`, {
      headers: { Authorization: 'Bearer wrong-sa-oidc' },
    });
    assert.equal(wrongSaInternal.status, 403);

    // Admin auth: unauthenticated -> 401; customer -> 403
    const unauthAdmin = await fetch(`${adminBaseUrl}/api/admin/integrations/ewity/sync/jobs`);
    assert.equal(unauthAdmin.status, 401);
    const customerAdmin = await fetch(`${adminBaseUrl}/api/admin/integrations/ewity/sync/jobs`, {
      headers: { Authorization: 'Bearer customer-token' },
    });
    assert.equal(customerAdmin.status, 403);

    // Admin proxy start without confirmation -> 400
    const unconfirmed = await fetch(`${adminBaseUrl}/api/admin/integrations/ewity/sync/jobs`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ locationId: '2334', confirmed: false }),
    });
    assert.equal(unconfirmed.status, 400);

    // Admin proxy preview -> 200
    const prevRes = await fetch(`${adminBaseUrl}/api/admin/integrations/ewity/sync/preview`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ locationId: '2334' }),
    });
    assert.equal(prevRes.status, 200);
    const prevBody = await prevRes.json();
    assert.equal(prevBody.expectedTotalProducts, 6);

    // Admin proxy start with confirmation -> 202
    const startRes = await fetch(`${adminBaseUrl}/api/admin/integrations/ewity/sync/jobs`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ locationId: '2334', confirmed: true }),
    });
    assert.equal(startRes.status, 202);
    const startBody = await startRes.json();
    assert.ok(startBody.jobId);

    // Admin proxy cancel -> 200
    const cancelRes = await fetch(
      `${adminBaseUrl}/api/admin/integrations/ewity/sync/jobs/${startBody.jobId}/cancel`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }
    );
    assert.equal(cancelRes.status, 200);
    const cancelBody = await cancelRes.json();
    assert.equal(cancelBody.status, 'cancelled');

    assert.ok(auditLogs.some((l) => l.action === 'ewity.sync_job.started'));
    assert.ok(auditLogs.some((l) => l.action === 'ewity.sync_job.cancelled'));
  } finally {
    await new Promise<void>((resolve) => adminServer.close(() => resolve()));
    await new Promise<void>((resolve) => internalServer.close(() => resolve()));
  }
});

test('12. computeJobProgressFromBatchStats clamps totals accurately and AdminEwity implements refresh persistence + modal UX', () => {
  const progress = computeJobProgressFromBatchStats(
    100,
    {
      '0': { processed: 50, synced: 48, created: 20, updated: 28, failed: 2, status: 'partial' },
      '1': { processed: 25, synced: 25, created: 5, updated: 20, failed: 0, status: 'pending' },
    },
    'running'
  );
  assert.equal(progress.processedProducts, 75);
  assert.equal(progress.syncedProducts, 73);
  assert.equal(progress.createdProducts, 25);
  assert.equal(progress.updatedProducts, 48);
  assert.equal(progress.failedProducts, 2);
  assert.equal(progress.remainingProducts, 25);
  assert.equal(progress.progressPercentage, 75);

  // Verify AdminEwity UI contracts
  const ui = fs.readFileSync(path.join(process.cwd(), 'src/pages/admin/AdminEwity.tsx'), 'utf8');
  assert.ok(ui.includes('ACTIVE_JOB_STORAGE_KEY'));
  assert.ok(ui.includes('localStorage'));
  assert.ok(ui.includes('Confirm and Start Catalogue Sync'));
  assert.ok(ui.includes('Cancel Sync'));
  assert.ok(ui.includes('Resume Sync'));
  assert.ok(ui.includes('Retry Failed Products'));
  assert.ok(ui.includes('role="progressbar"'));
  assert.ok(ui.includes('role="dialog"'));
  assert.ok(ui.includes('!isActiveJobStatus(job.status)'));
});
