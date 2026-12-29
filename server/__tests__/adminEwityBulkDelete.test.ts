import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  countEwitySyncedProducts,
  deleteAllEwitySyncedProducts,
  EWITY_PRODUCT_DELETE_BATCH_SIZE,
  EWITY_SYNC_SOURCE,
  type EwityDeleteDbLike,
} from '../adminProductsService.js';
import { requireAdmin, type AuthenticatedRequest } from '../authMiddleware.js';

type DocData = Record<string, unknown>;

interface FakeFirestoreOptions {
  enableCount?: boolean;
  failOnBatchCommitNumber?: number;
  ignoreFilterOnQuery?: boolean;
}

function createFakeProductFirestore(
  seed: Record<string, DocData>,
  options: FakeFirestoreOptions = {}
) {
  const store = new Map<string, DocData>();
  for (const [docPath, data] of Object.entries(seed)) {
    store.set(docPath, structuredClone(data));
  }

  const committedBatchSizes: number[] = [];
  let commitAttempts = 0;

  const makeQuery = (collectionName: string, field: string, op: '==', value: unknown) => {
    const resolveDocs = () => {
      const prefix = `${collectionName}/`;
      const docs: Array<{
        id: string;
        ref: { path: string };
        data: () => DocData;
      }> = [];
      for (const [docPath, data] of store.entries()) {
        if (!docPath.startsWith(prefix)) continue;
        const id = docPath.slice(prefix.length);
        if (id.includes('/')) continue;
        if (!options.ignoreFilterOnQuery) {
          if (op !== '==' || data[field] !== value) continue;
        }
        docs.push({
          id,
          ref: { path: docPath },
          data: () => structuredClone(data),
        });
      }
      return docs;
    };

    const query: ReturnType<EwityDeleteDbLike['collection']>['where'] extends (
      ...args: never[]
    ) => infer R
      ? R
      : never = {
      get: async () => {
        const docs = resolveDocs();
        return { size: docs.length, docs };
      },
      select: (...fields: string[]) => ({
        get: async () => {
          const docs = resolveDocs().map((d) => ({
            id: d.id,
            ref: d.ref,
            data: () => {
              const full = d.data();
              const projected: DocData = {};
              for (const f of fields) {
                if (f in full) projected[f] = full[f];
              }
              return projected;
            },
          }));
          return { size: docs.length, docs };
        },
      }),
    };

    if (options.enableCount !== false) {
      query.count = () => ({
        get: async () => ({
          data: () => ({ count: resolveDocs().length }),
        }),
      });
    }

    return query;
  };

  const db: EwityDeleteDbLike & {
    store: Map<string, DocData>;
    committedBatchSizes: number[];
    getCommitAttempts: () => number;
  } = {
    store,
    committedBatchSizes,
    getCommitAttempts: () => commitAttempts,
    collection: (name: string) => ({
      where: (field: string, op: '==', value: unknown) => makeQuery(name, field, op, value),
    }),
    batch: () => {
      const pendingDeletes: string[] = [];
      return {
        delete: (ref: unknown) => {
          const pathValue = (ref as { path?: string }).path;
          assert.ok(pathValue, 'Expected valid document ref with path');
          pendingDeletes.push(pathValue);
        },
        commit: async () => {
          commitAttempts += 1;
          if (
            options.failOnBatchCommitNumber !== undefined &&
            commitAttempts === options.failOnBatchCommitNumber
          ) {
            throw new Error(`Simulated Firestore commit failure on batch ${commitAttempts}`);
          }
          for (const docPath of pendingDeletes) {
            store.delete(docPath);
          }
          committedBatchSizes.push(pendingDeletes.length);
        },
      };
    },
  };

  return db;
}

function createBaseSeed(): Record<string, DocData> {
  return {
    'products/ew_1': { name: 'Ewity Lipstick', syncSource: 'ewity', price: 150 },
    'products/ew_2': { name: 'Ewity Serum', syncSource: 'ewity', price: 420 },
    'products/ew_3': { name: 'Ewity Cream', syncSource: 'ewity', price: 290 },
    'products/manual_1': { name: 'Manual Candle', syncSource: 'manual', price: 190 },
    'products/manual_no_source': { name: 'Legacy Manual Bag', price: 550 },
    'products/other_source': { name: 'Imported Item', syncSource: 'csv_import', price: 320 },
    'categories/cat_1': { name: 'Skincare', syncSource: 'ewity' },
    'orders/ord_1': { total: 420, status: 'Processing' },
    'payments/pay_1': { orderId: 'ord_1', amount: 420, status: 'paid' },
  };
}

test('Preview returns exact count of syncSource == ewity products only', async () => {
  const dbWithCount = createFakeProductFirestore(createBaseSeed(), { enableCount: true });
  assert.equal(await countEwitySyncedProducts(dbWithCount), 3);

  const dbWithoutCount = createFakeProductFirestore(createBaseSeed(), { enableCount: false });
  assert.equal(await countEwitySyncedProducts(dbWithoutCount), 3);
});

test('Bulk delete removes only Ewity-synced products and preserves manual products, categories, orders, and payments', async () => {
  const db = createFakeProductFirestore(createBaseSeed());

  const result = await deleteAllEwitySyncedProducts({ db });
  assert.equal(result.success, true);
  assert.equal(result.deletedCount, 3);
  assert.equal(result.totalMatched, 3);
  assert.equal(result.failedCount, 0);
  assert.equal(result.batchesCommitted, 1);
  assert.deepEqual(result.filter, { syncSource: EWITY_SYNC_SOURCE });

  // Deleted Ewity products
  assert.equal(db.store.has('products/ew_1'), false);
  assert.equal(db.store.has('products/ew_2'), false);
  assert.equal(db.store.has('products/ew_3'), false);

  // Preserved records
  assert.equal(db.store.has('products/manual_1'), true);
  assert.equal(db.store.has('products/manual_no_source'), true);
  assert.equal(db.store.has('products/other_source'), true);
  assert.equal(db.store.has('categories/cat_1'), true);
  assert.equal(db.store.has('orders/ord_1'), true);
  assert.equal(db.store.has('payments/pay_1'), true);

  // Preview is now 0
  assert.equal(await countEwitySyncedProducts(db), 0);
});

test('Bulk delete defensively skips non-ewity docs even if returned by a faulty query', async () => {
  const db = createFakeProductFirestore(createBaseSeed(), { ignoreFilterOnQuery: true });
  const result = await deleteAllEwitySyncedProducts({ db });

  assert.equal(result.success, true);
  assert.equal(result.deletedCount, 3);
  assert.equal(db.store.has('products/manual_1'), true);
  assert.equal(db.store.has('products/manual_no_source'), true);
  assert.equal(db.store.has('products/other_source'), true);
  assert.equal(db.store.has('categories/cat_1'), true);
  assert.equal(db.store.has('orders/ord_1'), true);
  assert.equal(db.store.has('payments/pay_1'), true);
});

test('Bulk delete handles zero matching Ewity products without committing batches', async () => {
  const seed = {
    'products/manual_1': { name: 'Manual Candle', syncSource: 'manual' },
    'products/legacy_1': { name: 'Legacy Product' },
    'categories/cat_1': { name: 'Skincare' },
  };
  const db = createFakeProductFirestore(seed);

  assert.equal(await countEwitySyncedProducts(db), 0);

  const result = await deleteAllEwitySyncedProducts({ db });
  assert.equal(result.success, true);
  assert.equal(result.deletedCount, 0);
  assert.equal(result.totalMatched, 0);
  assert.equal(result.failedCount, 0);
  assert.equal(result.batchesCommitted, 0);
  assert.equal(db.getCommitAttempts(), 0);
  assert.equal(db.store.size, 3);
});

test('Bulk delete splits large catalogues across multiple Firestore batches <= 400 writes', async () => {
  const seed: Record<string, DocData> = {
    'products/manual_keep': { name: 'Manual Keep' },
  };
  for (let i = 1; i <= 950; i += 1) {
    seed[`products/ew_${i}`] = { name: `Ewity Item ${i}`, syncSource: 'ewity' };
  }
  const db = createFakeProductFirestore(seed);

  assert.equal(EWITY_PRODUCT_DELETE_BATCH_SIZE, 400);
  assert.equal(await countEwitySyncedProducts(db), 950);

  const result = await deleteAllEwitySyncedProducts({ db });
  assert.equal(result.success, true);
  assert.equal(result.deletedCount, 950);
  assert.equal(result.totalMatched, 950);
  assert.equal(result.failedCount, 0);
  assert.equal(result.batchesCommitted, 3);
  assert.deepEqual(db.committedBatchSizes, [400, 400, 150]);
  assert.equal(db.store.size, 1);
  assert.equal(db.store.has('products/manual_keep'), true);
});

test('Bulk delete reports honest partial failure counts when a subsequent batch fails', async () => {
  const seed: Record<string, DocData> = {
    'products/manual_keep': { name: 'Manual Keep' },
    'orders/ord_1': { total: 100 },
  };
  for (let i = 1; i <= 950; i += 1) {
    seed[`products/ew_${i}`] = { name: `Ewity Item ${i}`, syncSource: 'ewity' };
  }
  const db = createFakeProductFirestore(seed, { failOnBatchCommitNumber: 2 });

  const result = await deleteAllEwitySyncedProducts({ db });
  assert.equal(result.success, false);
  assert.equal(result.deletedCount, 400);
  assert.equal(result.totalMatched, 950);
  assert.equal(result.failedCount, 550);
  assert.equal(result.batchesCommitted, 1);
  assert.ok(result.error instanceof Error);

  // Batch 1 (400 docs) deleted; batches 2 and 3 (550 docs) remain + manual & order intact
  assert.equal(await countEwitySyncedProducts(db), 550);
  assert.equal(db.store.has('products/manual_keep'), true);
  assert.equal(db.store.has('orders/ord_1'), true);
});

test('Re-imported Ewity products after bulk deletion are accepted and counted again', async () => {
  const db = createFakeProductFirestore(createBaseSeed());
  const firstDelete = await deleteAllEwitySyncedProducts({ db });
  assert.equal(firstDelete.deletedCount, 3);
  assert.equal(await countEwitySyncedProducts(db), 0);

  // Simulate future Ewity catalogue sync writing products again
  db.store.set('products/ew_resync_1', { name: 'Resynced Gloss', syncSource: 'ewity', price: 180 });
  db.store.set('products/ew_resync_2', { name: 'Resynced Liner', syncSource: 'ewity', price: 120 });

  assert.equal(await countEwitySyncedProducts(db), 2);
});

test('Unauthenticated requests to preview and delete routes are rejected with 401 by requireAdmin', async () => {
  const app = express();
  app.get('/api/admin/products/ewity-delete-preview', requireAdmin, (_req, res) => {
    res.json({ count: 0 });
  });
  app.delete('/api/admin/products/ewity-synced', requireAdmin, (_req: AuthenticatedRequest, res) => {
    res.json({ success: true, deletedCount: 0 });
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const previewRes = await fetch(`http://127.0.0.1:${port}/api/admin/products/ewity-delete-preview`);
    assert.equal(previewRes.status, 401);

    const deleteRes = await fetch(`http://127.0.0.1:${port}/api/admin/products/ewity-synced`, {
      method: 'DELETE',
    });
    assert.equal(deleteRes.status, 401);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('server.ts and AdminProducts.tsx enforce requireAdmin, audit logging, and authFetch', () => {
  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.match(serverSrc, /app\.get\(\s*'\/api\/admin\/products\/ewity-delete-preview',\s*requireAdmin/);
  assert.match(serverSrc, /app\.delete\(\s*'\/api\/admin\/products\/ewity-synced',\s*requireAdmin/);
  assert.match(serverSrc, /'products\.ewity_bulk_deleted'/);

  const adminProductsSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/pages/admin/AdminProducts.tsx'),
    'utf8'
  );
  assert.match(adminProductsSrc, /authFetch\('\/api\/admin\/products\/ewity-delete-preview'\)/);
  assert.match(adminProductsSrc, /authFetch\('\/api\/admin\/products\/ewity-synced'/);
  assert.match(adminProductsSrc, /Delete Ewity Products/);
});
