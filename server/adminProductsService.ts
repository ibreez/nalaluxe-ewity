import { adminDb } from './firebaseAdmin.js';

export const EWITY_PRODUCT_DELETE_BATCH_SIZE = 400;
export const EWITY_SYNC_SOURCE = 'ewity' as const;

export interface EwityDeleteDocSnapshotLike {
  id: string;
  ref: unknown;
  data?: () => Record<string, unknown> | undefined;
}

export interface EwityDeleteQuerySnapshotLike {
  size: number;
  docs: EwityDeleteDocSnapshotLike[];
}

export interface EwityDeleteQueryLike {
  get(): Promise<EwityDeleteQuerySnapshotLike>;
  select?: (...fields: string[]) => {
    get(): Promise<EwityDeleteQuerySnapshotLike>;
  };
  count?: () => {
    get(): Promise<{ data(): { count: number } }>;
  };
}

export interface EwityDeleteBatchLike {
  delete(ref: unknown): unknown;
  commit(): Promise<unknown>;
}

export interface EwityDeleteDbLike {
  collection(name: string): {
    where(field: string, op: '==', value: unknown): EwityDeleteQueryLike;
  };
  batch(): EwityDeleteBatchLike;
}

export interface BulkDeleteEwityResult {
  success: boolean;
  deletedCount: number;
  totalMatched: number;
  failedCount: number;
  batchesCommitted: number;
  filter: { syncSource: typeof EWITY_SYNC_SOURCE };
  error?: unknown;
}

function resolveBatchSize(requested?: number): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) {
    return EWITY_PRODUCT_DELETE_BATCH_SIZE;
  }
  return Math.max(1, Math.min(450, Math.floor(requested)));
}

/**
 * Counts documents in the `products` collection explicitly marked `syncSource == 'ewity'`.
 * Uses Firestore count aggregation when available to minimize read units.
 */
export async function countEwitySyncedProducts(
  db: EwityDeleteDbLike = adminDb as unknown as EwityDeleteDbLike
): Promise<number> {
  const query = db.collection('products').where('syncSource', '==', EWITY_SYNC_SOURCE);
  if (typeof query.count === 'function') {
    const aggSnap = await query.count().get();
    const count = Number(aggSnap.data().count);
    return Number.isFinite(count) && count >= 0 ? count : 0;
  }
  const snap = typeof query.select === 'function'
    ? await query.select('syncSource').get()
    : await query.get();
  if (Array.isArray(snap.docs)) {
    return snap.docs.filter((docSnap) => {
      if (typeof docSnap.data !== 'function') return true;
      const data = docSnap.data();
      return !data || data.syncSource === EWITY_SYNC_SOURCE;
    }).length;
  }
  return snap.size;
}

/**
 * Re-queries `products` where `syncSource == 'ewity'` and deletes matching documents
 * in sequential Firestore batches (default 400 writes/batch, safely below the 500 limit).
 *
 * Only documents committed in succeeded batches are counted in `deletedCount`.
 * Partial failures stop immediately and return the exact committed count.
 */
export async function deleteAllEwitySyncedProducts(options?: {
  db?: EwityDeleteDbLike;
  batchSize?: number;
}): Promise<BulkDeleteEwityResult> {
  const db = options?.db || (adminDb as unknown as EwityDeleteDbLike);
  const batchSize = resolveBatchSize(options?.batchSize);

  const query = db.collection('products').where('syncSource', '==', EWITY_SYNC_SOURCE);
  const snap =
    typeof query.select === 'function'
      ? await query.select('syncSource').get()
      : await query.get();

  // Defense-in-depth: confirm `syncSource === 'ewity'` when document data is present.
  const docsToDelete = snap.docs.filter((docSnap) => {
    if (typeof docSnap.data !== 'function') return true;
    const data = docSnap.data();
    return data?.syncSource === EWITY_SYNC_SOURCE;
  });

  const totalMatched = docsToDelete.length;
  if (totalMatched === 0) {
    return {
      success: true,
      deletedCount: 0,
      totalMatched: 0,
      failedCount: 0,
      batchesCommitted: 0,
      filter: { syncSource: EWITY_SYNC_SOURCE },
    };
  }

  let deletedCount = 0;
  let batchesCommitted = 0;

  for (let offset = 0; offset < totalMatched; offset += batchSize) {
    const chunk = docsToDelete.slice(offset, offset + batchSize);
    const batch = db.batch();
    for (const docSnap of chunk) {
      batch.delete(docSnap.ref);
    }

    try {
      await batch.commit();
      deletedCount += chunk.length;
      batchesCommitted += 1;
    } catch (err) {
      return {
        success: false,
        deletedCount,
        totalMatched,
        failedCount: totalMatched - deletedCount,
        batchesCommitted,
        filter: { syncSource: EWITY_SYNC_SOURCE },
        error: err,
      };
    }
  }

  return {
    success: true,
    deletedCount,
    totalMatched,
    failedCount: 0,
    batchesCommitted,
    filter: { syncSource: EWITY_SYNC_SOURCE },
  };
}
