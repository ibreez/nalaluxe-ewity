import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb, isPermissionDeniedError } from './firebaseAdmin.js';
import {
  ewityClient,
  EwityConfigError,
  getEwityConfigStatus,
  type EwityStore,
} from './ewityClient.js';
import {
  createEmptyImageSyncStats,
  getEffectiveOnlineLocationId,
  getMaxDeactivationRatio,
  mergeImageSyncStats,
  upsertEwityProduct,
  validateCataloguePageResponse,
  type ImageSyncStats,
  type SyncCounts,
} from './ewityCatalogueSyncService.js';
import {
  acquireDistributedLease,
  buildLeaseOwnerId,
  LeaseLostError,
  releaseDistributedLease,
  renewDistributedLease,
  startLeaseHeartbeat,
  type LeaseDbLike,
} from './db/distributedLease.js';
import {
  defaultCloudTasksDispatcher,
  DurableDispatchUnconfiguredError,
  type CatalogueTaskDispatcher,
} from './cloudTasksDispatcher.js';
import { redactSensitiveText } from './ewitySyncProxyClient.js';

export const SYNC_JOBS_COLLECTION = 'ewity_catalogue_sync_jobs';
export const SYNC_JOB_BATCHES_SUBCOLLECTION = 'batches';
export const SYNC_JOB_FAILURES_SUBCOLLECTION = 'failures';
const STATUS_DOC_PATH = 'settings/ewity_status';
const CONFIG_DOC_PATH = 'settings/ewity_config';
const SYNC_LOGS_COLLECTION = 'ewity_sync_logs';

export const DEFAULT_SYNC_BATCH_SIZE = 100;
export const MIN_SYNC_BATCH_SIZE = 10;
export const MAX_SYNC_BATCH_SIZE = 100;
export const MAX_BATCH_CHUNK_BYTES = 700_000; // comfortably below Firestore's 1 MiB doc limit
export const DEFAULT_SYNC_CONCURRENCY = 5;
export const MAX_SYNC_CONCURRENCY = 10;
export const JOB_LEASE_MS = 2 * 60 * 1000; // 2 min lease renewed via heartbeat
const ACTIVE_STATUSES = new Set<CatalogueSyncJobStatus>(['queued', 'running', 'paused']);

export type CatalogueSyncJobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled';

export interface BatchStatsEntry {
  processed: number;
  synced: number;
  created: number;
  updated: number;
  failed: number;
  status: 'pending' | 'completed' | 'partial' | 'failed';
  imageStats?: ImageSyncStats;
}

export interface SyncFailureRecord {
  ewityProductId: string;
  productName: string | null;
  batchIndex: number;
  error: string;
  attempts: number;
  failedAt: string;
}

export interface CatalogueSyncJobRecord {
  jobId: string;
  locationId: string;
  locationName: string | null;
  storeName: string | null;
  status: CatalogueSyncJobStatus;
  totalProducts: number;
  expectedProductCount: number;
  processedProducts: number;
  syncedProducts: number;
  createdProducts: number;
  updatedProducts: number;
  failedProducts: number;
  remainingProducts: number;
  deactivatedProducts: number;
  categoriesCreated: number;
  progressPercentage: number;
  currentBatch: number;
  totalBatches: number;
  batchSize: number;
  batchStats: Record<string, BatchStatsEntry>;
  imageStats?: ImageSyncStats;
  completenessMode: 'full_catalogue' | 'paginated' | 'unvalidated';
  fullCatalogueValidated: boolean;
  catalogueValidationWarning: string | null;
  deactivationBlockedReason: string | null;
  cancelRequested: boolean;
  retryFailedOnly: boolean;
  runGeneration: number;
  leaseOwnerId: string | null;
  leaseExpiresAtMs: number;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  lastError: string | null;
  triggeredBy: string;
  triggeredByEmail: string | null;
  durationMs?: number | null;
  stalled?: boolean;
  canResume?: boolean;
  canCancel?: boolean;
  canRetryFailed?: boolean;
  failures?: SyncFailureRecord[];
}

export interface CatalogueSyncPreviewResult {
  locationId: string;
  locationName: string | null;
  storeName: string | null;
  expectedTotalProducts: number;
  completenessMode: 'full_catalogue' | 'paginated' | 'unvalidated';
  fullCatalogueValidated: boolean;
  validationWarning: string | null;
  batchSize: number;
  estimatedBatches: number;
  maxDeactivationRatio: number;
  dispatchConfigured: boolean;
  missingDispatchVars: string[];
  activeJobId: string | null;
  activeJobStatus: CatalogueSyncJobStatus | null;
}

export class CatalogueSyncJobError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CatalogueSyncJobError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface CatalogueSyncJobDeps {
  db?: typeof adminDb;
  dispatcher?: CatalogueTaskDispatcher;
  listStoresFn?: () => Promise<EwityStore[]>;
  getLocationCataloguePageFn?: typeof ewityClient.getLocationCataloguePage;
  getEffectiveLocationIdFn?: () => Promise<string>;
  getConfigStatusFn?: typeof getEwityConfigStatus;
  upsertProductFn?: typeof upsertEwityProduct;
  acquireLeaseFn?: typeof acquireDistributedLease;
  renewLeaseFn?: typeof renewDistributedLease;
  releaseLeaseFn?: typeof releaseDistributedLease;
  maxDeactivationRatio?: number;
  batchSize?: number;
  concurrency?: number;
  leaseMs?: number;
  heartbeatIntervalMs?: number;
  nowFn?: () => number;
}

export function getSyncBatchSize(override?: number): number {
  const raw = override !== undefined ? override : Number(process.env.EWITY_SYNC_BATCH_SIZE);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_SYNC_BATCH_SIZE;
  return Math.max(MIN_SYNC_BATCH_SIZE, Math.min(MAX_SYNC_BATCH_SIZE, Math.floor(raw)));
}

export function getSyncConcurrency(override?: number): number {
  const raw = override !== undefined ? override : Number(process.env.EWITY_SYNC_CONCURRENCY);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_SYNC_CONCURRENCY;
  return Math.max(1, Math.min(MAX_SYNC_CONCURRENCY, Math.floor(raw)));
}

export function buildLocationLockPath(locationId: string): string {
  const safe = String(locationId || 'default')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 80);
  return `integration_locks/ewity_catalogue_sync_${safe || 'default'}`;
}

export function formatBatchDocId(batchIndex: number): string {
  return String(batchIndex).padStart(4, '0');
}

function toSafeFailureDocId(ewityProductId: string): string {
  return crypto.createHash('sha256').update(String(ewityProductId), 'utf8').digest('hex').slice(0, 40);
}

function toStringOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s.length > 0 ? s : null;
}

function extractProductId(raw: Record<string, unknown>): string | null {
  return toStringOrNull(raw.id ?? raw.product_id);
}

function extractProductName(raw: Record<string, unknown>): string | null {
  return toStringOrNull(
    raw.product_name ?? raw.name ?? raw.full_name ?? raw.title ?? raw.display_name
  );
}

/**
 * Pure counter computation from per-batch unique checkpoint statistics.
 * Guarantees idempotent, non-double-counted progress across retries and crashes.
 */
export function computeJobProgressFromBatchStats(
  totalProducts: number,
  batchStats: Record<string, BatchStatsEntry>,
  status: CatalogueSyncJobStatus
): {
  processedProducts: number;
  syncedProducts: number;
  createdProducts: number;
  updatedProducts: number;
  failedProducts: number;
  remainingProducts: number;
  progressPercentage: number;
  completedBatches: number;
  imageStats: ImageSyncStats | undefined;
} {
  let processedProducts = 0;
  let syncedProducts = 0;
  let createdProducts = 0;
  let updatedProducts = 0;
  let failedProducts = 0;
  let completedBatches = 0;
  let hasImageStats = false;
  const imageStats = createEmptyImageSyncStats();

  for (const entry of Object.values(batchStats)) {
    processedProducts += Math.max(0, entry.processed || 0);
    syncedProducts += Math.max(0, entry.synced || 0);
    createdProducts += Math.max(0, entry.created || 0);
    updatedProducts += Math.max(0, entry.updated || 0);
    failedProducts += Math.max(0, entry.failed || 0);
    if (entry.imageStats) {
      hasImageStats = true;
      mergeImageSyncStats(imageStats, entry.imageStats);
    }
    if (entry.status !== 'pending') {
      completedBatches += 1;
    }
  }

  const safeTotal = Math.max(0, totalProducts);
  const clampedProcessed = Math.min(safeTotal, processedProducts);
  const remainingProducts = Math.max(0, safeTotal - clampedProcessed);
  const progressPercentage =
    safeTotal > 0
      ? Math.min(100, Math.round((clampedProcessed / safeTotal) * 10000) / 100)
      : status === 'completed'
        ? 100
        : 0;

  return {
    processedProducts: clampedProcessed,
    syncedProducts,
    createdProducts,
    updatedProducts,
    failedProducts,
    remainingProducts,
    progressPercentage,
    completedBatches,
    imageStats: hasImageStats ? imageStats : undefined,
  };
}

/**
 * Splits catalogue items into Firestore-safe chunks bounded by both
 * `maxItems <= batchSize` and `estimatedJsonBytes <= maxChunkBytes`.
 */
export function packCatalogueIntoBatches(
  items: Array<Record<string, unknown>>,
  batchSize: number = DEFAULT_SYNC_BATCH_SIZE,
  maxChunkBytes: number = MAX_BATCH_CHUNK_BYTES
): Array<Array<Record<string, unknown>>> {
  if (items.length === 0) return [];
  const safeBatchSize = getSyncBatchSize(batchSize);
  const chunks: Array<Array<Record<string, unknown>>> = [];
  let current: Array<Record<string, unknown>> = [];
  let currentBytes = 2; // "[]"

  for (const item of items) {
    const serializedLen = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
    const wouldExceedCount = current.length >= safeBatchSize;
    const wouldExceedBytes =
      current.length > 0 && currentBytes + serializedLen > maxChunkBytes;

    if (wouldExceedCount || wouldExceedBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 2;
    }

    current.push(item);
    currentBytes += serializedLen;
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

/**
 * Extracts storeName and locationName matching the exact requested `locationId`.
 * Never silently substitutes another location.
 */
function resolveStoreAndLocationNames(
  stores: EwityStore[],
  locationId: string
): { found: boolean; storeName: string | null; locationName: string | null } {
  const target = locationId.trim();
  for (const rawStore of stores) {
    const s = rawStore as Record<string, unknown>;
    const storeName = toStringOrNull(s.name ?? s.store_name);
    const nested = Array.isArray(s.online_locations)
      ? s.online_locations
      : Array.isArray(s.locations)
        ? s.locations
        : null;

    if (nested) {
      for (const locRaw of nested) {
        if (!locRaw || typeof locRaw !== 'object') continue;
        const loc = locRaw as Record<string, unknown>;
        const id = toStringOrNull(loc.online_location_id ?? loc.id);
        if (id === target) {
          return {
            found: true,
            storeName,
            locationName: toStringOrNull(loc.name ?? loc.location_name) || storeName,
          };
        }
      }
    }

    const topId = toStringOrNull(s.online_location_id ?? s.id);
    if (topId === target) {
      return {
        found: true,
        storeName,
        locationName: storeName,
      };
    }
  }
  return { found: false, storeName: null, locationName: null };
}

async function resolveAndValidateLocation(
  requestedLocationId: string | undefined,
  deps: CatalogueSyncJobDeps
): Promise<{
  locationId: string;
  storeName: string | null;
  locationName: string | null;
}> {
  const db = deps.db || adminDb;
  const resolveEffective = deps.getEffectiveLocationIdFn || getEffectiveOnlineLocationId;
  const configuredLocationId = (await resolveEffective()).trim();
  const requested = requestedLocationId ? requestedLocationId.trim() : '';

  if (!configuredLocationId && !requested) {
    throw new EwityConfigError(['EWITY_ONLINE_LOCATION_ID']);
  }

  // Never silently switch locations when the admin explicitly requested/confirmed one
  if (requested && configuredLocationId && requested !== configuredLocationId) {
    throw new CatalogueSyncJobError(
      409,
      'LOCATION_MISMATCH',
      `Requested location "${requested}" does not match the configured online location "${configuredLocationId}". Save the intended location first before syncing.`
    );
  }

  const locationId = configuredLocationId || requested;

  if (!deps.db) {
    const getCfgStatus = deps.getConfigStatusFn || getEwityConfigStatus;
    const status = getCfgStatus(locationId);
    if (!status.configured) {
      throw new EwityConfigError(status.missingVars);
    }
  }

  let savedLocationName: string | null = null;
  try {
    const cfgSnap = await db.doc(CONFIG_DOC_PATH).get();
    if (cfgSnap.exists) {
      const data = cfgSnap.data() || {};
      if (toStringOrNull(data.selectedLocationId) === locationId) {
        savedLocationName = toStringOrNull(data.selectedLocationName);
      }
    }
  } catch (err) {
    if (!isPermissionDeniedError(err)) {
      console.warn('[EwitySyncJob] Could not read saved location name:', err);
    }
  }

  let storeName: string | null = null;
  let locationName: string | null = savedLocationName;

  const listStoresFn =
    deps.listStoresFn ||
    (deps.db ? undefined : () => ewityClient.listStores());
  if (listStoresFn) {
    const stores = await listStoresFn();
    const matched = resolveStoreAndLocationNames(stores, locationId);
    if (stores.length > 0 && !matched.found) {
      throw new CatalogueSyncJobError(
        400,
        'INVALID_LOCATION',
        `Online location "${locationId}" was not found in the connected Ewity account.`
      );
    }
    storeName = matched.storeName;
    locationName = matched.locationName || savedLocationName;
  }

  return { locationId, storeName, locationName };
}

interface FetchedCatalogueSnapshot {
  items: Array<Record<string, unknown>>;
  expectedProductCount: number;
  completenessMode: 'full_catalogue' | 'paginated' | 'unvalidated';
  fullCatalogueValidated: boolean;
  validationWarning: string | null;
}

/**
 * Fetches the catalogue snapshot from Ewity (handling both the documented
 * non-paginated full-catalogue endpoint and paginated endpoints) and validates
 * completeness strictly without modifying any Firestore product or category.
 */
async function fetchValidatedCatalogueSnapshot(
  locationId: string,
  deps: CatalogueSyncJobDeps
): Promise<FetchedCatalogueSnapshot> {
  const getPageFn =
    deps.getLocationCataloguePageFn ||
    ewityClient.getLocationCataloguePage.bind(ewityClient);

  const PAGE_SIZE = 100;
  const MAX_PAGES = 200;
  const items: Array<Record<string, unknown>> = [];

  let currentPage = 1;
  let lastPage = 1;
  let paginationComplete = false;
  let fullCatalogueValidated = false;
  let expectedProductCount = 0;
  let completenessMode: 'full_catalogue' | 'paginated' | 'unvalidated' = 'unvalidated';
  let validationWarning: string | null = null;

  do {
    const pageRes = await getPageFn(locationId, currentPage, PAGE_SIZE);
    const validation = validateCataloguePageResponse(
      pageRes,
      currentPage,
      PAGE_SIZE,
      items.length
    );

    if (validation.malformed) {
      throw new CatalogueSyncJobError(
        502,
        'MALFORMED_CATALOGUE',
        redactSensitiveText(
          validation.reason || 'Malformed catalogue response received from Ewity.'
        )
      );
    }

    if (validation.empty) {
      if (validation.fullCatalogueValidated && validation.paginationComplete) {
        fullCatalogueValidated = true;
        paginationComplete = true;
        completenessMode = 'full_catalogue';
        expectedProductCount = 0;
        break;
      }
      validationWarning =
        validation.reason ||
        'Empty catalogue response received; skipping product deactivation for safety.';
      paginationComplete = false;
      break;
    }

    const pageItems = Array.isArray(pageRes.data) ? pageRes.data : [];
    items.push(...pageItems);

    if (validation.paginationComplete) {
      paginationComplete = true;
      if (validation.fullCatalogueValidated) {
        fullCatalogueValidated = true;
        completenessMode = 'full_catalogue';
        expectedProductCount = validation.expectedProductCount ?? items.length;
      } else {
        completenessMode = 'paginated';
        expectedProductCount = items.length;
      }
      break;
    }

    if (!validation.hasExplicitPagination || validation.reason) {
      paginationComplete = false;
      completenessMode = 'unvalidated';
      validationWarning =
        validation.reason ||
        'Missing or ambiguous pagination metadata; skipping product deactivation for safety.';
      if (validation.lastPage <= currentPage) {
        break;
      }
    }

    lastPage = Math.min(validation.lastPage, MAX_PAGES);
    if (currentPage >= MAX_PAGES && validation.lastPage > MAX_PAGES) {
      paginationComplete = false;
      completenessMode = 'unvalidated';
      validationWarning = `Catalogue exceeded MAX_PAGES (${MAX_PAGES}); skipping product deactivation for safety.`;
      break;
    }

    currentPage += 1;
  } while (currentPage <= lastPage);

  if (!paginationComplete && expectedProductCount === 0) {
    expectedProductCount = items.length;
  }

  return {
    items,
    expectedProductCount,
    completenessMode,
    fullCatalogueValidated: paginationComplete && (fullCatalogueValidated || completenessMode === 'paginated'),
    validationWarning,
  };
}

async function findActiveJobForLocation(
  db: typeof adminDb,
  locationId: string
): Promise<{ jobId: string; status: CatalogueSyncJobStatus } | null> {
  const snap = await db
    .collection(SYNC_JOBS_COLLECTION)
    .orderBy('startedAt', 'desc')
    .limit(15)
    .get();

  for (const docSnap of snap.docs) {
    const data = docSnap.data() || {};
    if (data.locationId !== locationId) continue;
    const status = data.status as CatalogueSyncJobStatus;
    if (ACTIVE_STATUSES.has(status)) {
      return { jobId: docSnap.id, status };
    }
  }
  return null;
}

function decorateJobView(
  jobId: string,
  data: Record<string, unknown>,
  nowMs: number,
  failures?: SyncFailureRecord[]
): CatalogueSyncJobRecord {
  const status = (data.status as CatalogueSyncJobStatus) || 'queued';
  const totalProducts = Number(data.totalProducts || 0);
  const batchStats = (data.batchStats as Record<string, BatchStatsEntry>) || {};
  const computed = computeJobProgressFromBatchStats(totalProducts, batchStats, status);
  const leaseExpiresAtMs = Number(data.leaseExpiresAtMs || 0);
  const stalled = status === 'running' && leaseExpiresAtMs > 0 && leaseExpiresAtMs <= nowMs;
  const failedProducts = computed.failedProducts;

  const startedAt = String(data.startedAt || new Date(nowMs).toISOString());
  const completedAt = data.completedAt ? String(data.completedAt) : null;
  const startMs = Date.parse(startedAt);
  const endMs = completedAt ? Date.parse(completedAt) : nowMs;
  const durationMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? endMs - startMs
      : null;

  return {
    jobId,
    locationId: String(data.locationId || ''),
    locationName: toStringOrNull(data.locationName),
    storeName: toStringOrNull(data.storeName),
    status,
    totalProducts,
    expectedProductCount: Number(data.expectedProductCount ?? totalProducts),
    processedProducts: computed.processedProducts,
    syncedProducts: computed.syncedProducts,
    createdProducts: computed.createdProducts,
    updatedProducts: computed.updatedProducts,
    failedProducts,
    remainingProducts: computed.remainingProducts,
    deactivatedProducts: Number(data.deactivatedProducts || 0),
    categoriesCreated: Number(data.categoriesCreated || 0),
    progressPercentage: computed.progressPercentage,
    currentBatch: computed.completedBatches,
    totalBatches: Number(data.totalBatches || 0),
    batchSize: Number(data.batchSize || DEFAULT_SYNC_BATCH_SIZE),
    batchStats,
    ...(computed.imageStats
      ? { imageStats: computed.imageStats }
      : data.imageStats
        ? { imageStats: data.imageStats as ImageSyncStats }
        : {}),
    completenessMode: (data.completenessMode as CatalogueSyncJobRecord['completenessMode']) || 'unvalidated',
    fullCatalogueValidated: Boolean(data.fullCatalogueValidated),
    catalogueValidationWarning: toStringOrNull(data.catalogueValidationWarning),
    deactivationBlockedReason: toStringOrNull(data.deactivationBlockedReason),
    cancelRequested: Boolean(data.cancelRequested),
    retryFailedOnly: Boolean(data.retryFailedOnly),
    runGeneration: Number(data.runGeneration || 1),
    leaseOwnerId: toStringOrNull(data.leaseOwnerId),
    leaseExpiresAtMs,
    startedAt,
    updatedAt: String(data.updatedAt || startedAt),
    completedAt,
    lastError: toStringOrNull(data.lastError),
    triggeredBy: String(data.triggeredBy || 'system'),
    triggeredByEmail: toStringOrNull(data.triggeredByEmail),
    durationMs,
    stalled,
    canResume:
      status === 'paused' ||
      status === 'failed' ||
      stalled ||
      (status === 'partial' && failedProducts > 0),
    canCancel: status === 'queued' || status === 'running' || status === 'paused',
    canRetryFailed:
      (status === 'partial' || status === 'failed' || stalled) && failedProducts > 0,
    ...(failures ? { failures } : {}),
  };
}

/**
 * Step 1 (Read-Only): Validates selected Ewity online location and returns the
 * expected product count without creating a job or writing catalogue products.
 */
export async function previewCatalogueSync(
  params: { requestedLocationId?: string } = {},
  deps: CatalogueSyncJobDeps = {}
): Promise<CatalogueSyncPreviewResult> {
  const db = deps.db || adminDb;
  const dispatcher = deps.dispatcher || defaultCloudTasksDispatcher;
  const { locationId, storeName, locationName } = await resolveAndValidateLocation(
    params.requestedLocationId,
    deps
  );

  const snapshot = await fetchValidatedCatalogueSnapshot(locationId, deps);
  const batchSize = getSyncBatchSize(deps.batchSize);
  const chunks = packCatalogueIntoBatches(snapshot.items, batchSize);
  const activeJob = await findActiveJobForLocation(db, locationId).catch(() => null);

  return {
    locationId,
    locationName,
    storeName,
    expectedTotalProducts: snapshot.expectedProductCount,
    completenessMode: snapshot.completenessMode,
    fullCatalogueValidated: snapshot.fullCatalogueValidated,
    validationWarning: snapshot.validationWarning,
    batchSize,
    estimatedBatches: chunks.length,
    maxDeactivationRatio: deps.maxDeactivationRatio ?? getMaxDeactivationRatio(),
    dispatchConfigured: dispatcher.isConfigured(),
    missingDispatchVars: dispatcher.getMissingVars(),
    activeJobId: activeJob?.jobId ?? null,
    activeJobStatus: activeJob?.status ?? null,
  };
}

/**
 * Step 2: Validates confirmation + location, persists chunked immutable catalogue
 * batches in Firestore, acquires the location guard atomically, enqueues Batch 0
 * on Cloud Tasks, and returns immediately (for HTTP 202).
 */
export async function startCatalogueSyncJob(
  params: {
    actorUid: string;
    actorEmail?: string | null;
    locationId?: string;
    confirmed?: boolean;
  },
  deps: CatalogueSyncJobDeps = {}
): Promise<CatalogueSyncJobRecord> {
  if (params.confirmed !== true) {
    throw new CatalogueSyncJobError(
      400,
      'CONFIRMATION_REQUIRED',
      'Explicit administrator confirmation is required before starting a catalogue sync.'
    );
  }

  const db = deps.db || adminDb;
  const dispatcher = deps.dispatcher || defaultCloudTasksDispatcher;
  const nowFn = deps.nowFn || Date.now;

  // Fail closed immediately if durable dispatcher (Cloud Tasks) is not configured
  if (!dispatcher.isConfigured()) {
    throw new DurableDispatchUnconfiguredError(dispatcher.getMissingVars());
  }

  // Re-validate location strictly (never silently switches location)
  const { locationId, storeName, locationName } = await resolveAndValidateLocation(
    params.locationId,
    deps
  );

  // Atomically check no other active sync job exists for this location
  const lockPath = buildLocationLockPath(locationId);
  const startGuardOwner = buildLeaseOwnerId(`job_start:${params.actorUid}`);
  const acquireFn =
    deps.acquireLeaseFn ||
    ((docPath, ownerId, leaseMs) =>
      acquireDistributedLease(docPath, ownerId, leaseMs, {
        db: db as unknown as LeaseDbLike,
        nowFn,
      }));
  const releaseFn =
    deps.releaseLeaseFn ||
    ((docPath, ownerId) =>
      releaseDistributedLease(docPath, ownerId, {
        db: db as unknown as LeaseDbLike,
        nowFn,
      }));

  const leaseMs = deps.leaseMs ?? JOB_LEASE_MS;
  const guard = await acquireFn(lockPath, startGuardOwner, leaseMs);
  if (!guard.acquired) {
    const active = await findActiveJobForLocation(db, locationId).catch(() => null);
    throw new CatalogueSyncJobError(
      409,
      'SYNC_JOB_ALREADY_ACTIVE',
      `A catalogue synchronization is already active for location ${locationId}.`,
      active ? { activeJobId: active.jobId, activeJobStatus: active.status } : undefined
    );
  }

  let jobId = '';
  let jobCreated = false;
  try {
    const active = await findActiveJobForLocation(db, locationId);
    if (active) {
      // Allow reclaiming only if an old job's lease is no longer active and guard was free
      const activeSnap = await db.collection(SYNC_JOBS_COLLECTION).doc(active.jobId).get();
      const activeData = activeSnap.data() || {};
      const activeStatus = activeData.status as CatalogueSyncJobStatus;
      const activeLeaseExp = Number(activeData.leaseExpiresAtMs || 0);
      const isActivelyQueuedOrFresh =
        activeStatus === 'queued' || (activeStatus === 'running' && activeLeaseExp > nowFn());
      if (isActivelyQueuedOrFresh) {
        throw new CatalogueSyncJobError(
          409,
          'SYNC_JOB_ALREADY_ACTIVE',
          `A catalogue synchronization job (${active.jobId}) is already ${activeStatus} for location ${locationId}.`,
          { activeJobId: active.jobId, activeJobStatus: activeStatus }
        );
      }
    }

    const snapshot = await fetchValidatedCatalogueSnapshot(locationId, deps);
    const batchSize = getSyncBatchSize(deps.batchSize);
    const chunks = packCatalogueIntoBatches(snapshot.items, batchSize);
    const totalProducts = snapshot.items.length;
    const totalBatches = chunks.length;

    const jobRef = db.collection(SYNC_JOBS_COLLECTION).doc();
    jobId = jobRef.id;
    const nowIso = new Date(nowFn()).toISOString();

    const batchStats: Record<string, BatchStatsEntry> = {};
    for (let i = 0; i < totalBatches; i++) {
      batchStats[String(i)] = {
        processed: 0,
        synced: 0,
        created: 0,
        updated: 0,
        failed: 0,
        status: 'pending',
      };
    }

    // Persist chunked batch snapshots first so workers always find complete inputs
    for (let i = 0; i < totalBatches; i++) {
      const batchRef = jobRef
        .collection(SYNC_JOB_BATCHES_SUBCOLLECTION)
        .doc(formatBatchDocId(i));
      await batchRef.set({
        batchIndex: i,
        status: 'pending',
        itemCount: chunks[i].length,
        items: chunks[i],
        succeededIds: [],
        createdIds: [],
        updatedIds: [],
        failedIds: [],
        attempts: 0,
        completedAt: null,
        updatedAt: nowIso,
      });
    }

    const jobDocData: Record<string, unknown> = {
      jobId,
      locationId,
      locationName,
      storeName,
      status: 'queued' as CatalogueSyncJobStatus,
      totalProducts,
      expectedProductCount: snapshot.expectedProductCount,
      processedProducts: 0,
      syncedProducts: 0,
      createdProducts: 0,
      updatedProducts: 0,
      failedProducts: 0,
      remainingProducts: totalProducts,
      deactivatedProducts: 0,
      categoriesCreated: 0,
      progressPercentage: 0,
      currentBatch: 0,
      totalBatches,
      batchSize,
      batchStats,
      completenessMode: snapshot.completenessMode,
      fullCatalogueValidated: snapshot.fullCatalogueValidated,
      catalogueValidationWarning: snapshot.validationWarning,
      deactivationBlockedReason: null,
      cancelRequested: false,
      retryFailedOnly: false,
      runGeneration: 1,
      leaseOwnerId: null,
      leaseExpiresAtMs: 0,
      startedAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
      lastError: null,
      triggeredBy: params.actorUid,
      triggeredByEmail: params.actorEmail || null,
      createdAt: FieldValue.serverTimestamp(),
    };

    await jobRef.set(jobDocData);
    jobCreated = true;

    await db.doc(STATUS_DOC_PATH).set(
      {
        isRunning: true,
        activeJobId: jobId,
        onlineLocationId: locationId,
        lastRunStartedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    // Release the start-guard lease so the Cloud Tasks worker can claim it cleanly
    await releaseFn(lockPath, startGuardOwner);

    try {
      await dispatcher.enqueueBatchTask({
        jobId,
        batchIndex: totalBatches > 0 ? 0 : undefined,
        reconcileOnly: totalBatches === 0,
        retryFailedOnly: false,
        runGeneration: 1,
      });
    } catch (dispatchErr) {
      const safeErr = redactSensitiveText(
        dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr)
      ).slice(0, 400);
      const failIso = new Date(nowFn()).toISOString();
      await jobRef.set(
        {
          status: 'failed',
          lastError: `Failed to enqueue background worker task: ${safeErr}`,
          completedAt: failIso,
          updatedAt: failIso,
        },
        { merge: true }
      );
      await db.doc(STATUS_DOC_PATH).set(
        {
          isRunning: false,
          activeJobId: null,
          lastSyncStatus: 'failed',
          lastError: `Failed to enqueue background worker task: ${safeErr}`,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      throw new CatalogueSyncJobError(
        503,
        'DISPATCH_ENQUEUE_FAILED',
        `Failed to enqueue durable background sync job: ${safeErr}`
      );
    }

    return decorateJobView(jobId, jobDocData, nowFn());
  } catch (err) {
    if (!jobCreated) {
      await releaseFn(lockPath, startGuardOwner).catch(() => {});
    }
    throw err;
  }
}

async function runWithBoundedConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

/**
 * Persists a compatible legacy entry in `ewity_sync_logs` and updates
 * `settings/ewity_status` when a durable sync job reaches a terminal state.
 */
async function finalizeJobStatusAndLog(
  db: typeof adminDb,
  job: CatalogueSyncJobRecord,
  finalStatus: CatalogueSyncJobStatus,
  deactivatedCount: number,
  errors: string[],
  completedAtIso: string
): Promise<void> {
  const counts: SyncCounts = {
    fetched: job.totalProducts,
    created: job.createdProducts,
    updated: job.updatedProducts,
    deactivated: deactivatedCount,
    categoriesCreated: job.categoriesCreated,
    failed: job.failedProducts,
  };

  const legacyStatus: 'completed' | 'partial' | 'failed' =
    finalStatus === 'completed'
      ? 'completed'
      : finalStatus === 'partial'
        ? 'partial'
        : 'failed';

  await db
    .collection(SYNC_LOGS_COLLECTION)
    .doc(job.jobId)
    .set({
      jobId: job.jobId,
      type: 'manual',
      triggeredBy: job.triggeredBy,
      locationId: job.locationId,
      status: legacyStatus,
      jobStatus: finalStatus,
      counts,
      ...(job.imageStats ? { imageStats: job.imageStats } : {}),
      errors: errors.slice(0, 50),
      startedAt: job.startedAt,
      completedAt: completedAtIso,
      createdAt: FieldValue.serverTimestamp(),
    })
    .catch((err) => {
      console.warn('[EwitySyncJob] Could not write summary sync log:', err);
    });

  await db
    .doc(STATUS_DOC_PATH)
    .set(
      {
        isRunning: false,
        activeJobId: null,
        lastSyncStatus: legacyStatus,
        ...(finalStatus === 'completed' || finalStatus === 'partial'
          ? { lastSuccessAt: FieldValue.serverTimestamp() }
          : {}),
        lastError: errors.length > 0 ? errors[0] : null,
        lastCounts: counts,
        ...(job.imageStats ? { lastImageStats: job.imageStats } : {}),
        onlineLocationId: job.locationId,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    )
    .catch((err) => {
      console.warn('[EwitySyncJob] Could not update ewity_status:', err);
    });
}

/**
 * Worker execution entrypoint invoked by Google Cloud Tasks (or an authorized
 * internal caller). Processes strictly ONE batch (or the final reconciliation step),
 * persists durable checkpoints idempotently, and enqueues the next Cloud Task.
 */
export async function processCatalogueSyncBatch(
  params: {
    jobId: string;
    batchIndex?: number;
    retryFailedOnly?: boolean;
    reconcileOnly?: boolean;
    runGeneration?: number;
  },
  deps: CatalogueSyncJobDeps = {}
): Promise<{
  job: CatalogueSyncJobRecord;
  skipped?: boolean;
  reason?: string;
  enqueuedNext?: boolean;
}> {
  const db = deps.db || adminDb;
  const dispatcher = deps.dispatcher || defaultCloudTasksDispatcher;
  const nowFn = deps.nowFn || Date.now;
  const jobRef = db.collection(SYNC_JOBS_COLLECTION).doc(params.jobId);
  const initialSnap = await jobRef.get();
  if (!initialSnap.exists) {
    throw new CatalogueSyncJobError(404, 'JOB_NOT_FOUND', `Sync job "${params.jobId}" not found.`);
  }

  const initialData = initialSnap.data() || {};
  const locationId = String(initialData.locationId || '').trim();
  const initialStatus = initialData.status as CatalogueSyncJobStatus;

  // Terminal jobs never re-execute
  if (
    initialStatus === 'completed' ||
    initialStatus === 'cancelled'
  ) {
    return {
      job: decorateJobView(params.jobId, initialData, nowFn()),
      skipped: true,
      reason: `Job already ${initialStatus}.`,
    };
  }

  // Ignore stale duplicate Cloud Tasks from superseded run generations
  if (
    typeof params.runGeneration === 'number' &&
    typeof initialData.runGeneration === 'number' &&
    params.runGeneration < initialData.runGeneration
  ) {
    return {
      job: decorateJobView(params.jobId, initialData, nowFn()),
      skipped: true,
      reason: `Stale runGeneration ${params.runGeneration} < ${initialData.runGeneration}.`,
    };
  }

  const lockPath = buildLocationLockPath(locationId);
  const workerOwner = buildLeaseOwnerId(`job:${params.jobId}`);
  const leaseMs = deps.leaseMs ?? JOB_LEASE_MS;

  const acquireFn =
    deps.acquireLeaseFn ||
    ((docPath, ownerId, ms) =>
      acquireDistributedLease(docPath, ownerId, ms, {
        db: db as unknown as LeaseDbLike,
        nowFn,
      }));
  const renewFn =
    deps.renewLeaseFn ||
    ((docPath, ownerId, ms) =>
      renewDistributedLease(docPath, ownerId, ms, {
        db: db as unknown as LeaseDbLike,
        nowFn,
      }));
  const releaseFn =
    deps.releaseLeaseFn ||
    ((docPath, ownerId) =>
      releaseDistributedLease(docPath, ownerId, {
        db: db as unknown as LeaseDbLike,
        nowFn,
      }));

  const acquired = await acquireFn(lockPath, workerOwner, leaseMs);
  if (!acquired.acquired) {
    return {
      job: decorateJobView(params.jobId, initialData, nowFn()),
      skipped: true,
      reason: 'Another worker currently holds the active lease for this location.',
    };
  }

  const heartbeat = startLeaseHeartbeat({
    docPath: lockPath,
    ownerId: workerOwner,
    leaseMs,
    intervalMs: deps.heartbeatIntervalMs,
    renewFn,
    onLost: (reason) => {
      console.error('[EwitySyncJob] Lease lost during batch execution:', reason);
    },
  });

  try {
    const freshSnap = await jobRef.get();
    const freshData = freshSnap.data() || {};
    const nowIso = new Date(nowFn()).toISOString();

    // Respect cancellation immediately before writing any products
    if (freshData.cancelRequested === true || freshData.status === 'cancelled') {
      const cancelledPatch = {
        status: 'cancelled' as CatalogueSyncJobStatus,
        leaseOwnerId: null,
        leaseExpiresAtMs: 0,
        completedAt: freshData.completedAt || nowIso,
        updatedAt: nowIso,
        lastError: freshData.lastError || 'Catalogue sync cancelled by administrator.',
      };
      await jobRef.set(cancelledPatch, { merge: true });
      const cancelledJob = decorateJobView(
        params.jobId,
        { ...freshData, ...cancelledPatch },
        nowFn()
      );
      await finalizeJobStatusAndLog(
        db,
        cancelledJob,
        'cancelled',
        0,
        ['Catalogue sync cancelled by administrator.'],
        nowIso
      );
      return { job: cancelledJob, skipped: true, reason: 'Job cancelled.' };
    }

    const totalBatches = Number(freshData.totalBatches || 0);
    const activeRunGen = Number(freshData.runGeneration || 1);
    const retryFailedOnly = Boolean(params.retryFailedOnly ?? freshData.retryFailedOnly);

    await jobRef.set(
      {
        status: 'running',
        leaseOwnerId: workerOwner,
        leaseExpiresAtMs: acquired.expiresAtMs || nowFn() + leaseMs,
        updatedAt: nowIso,
      },
      { merge: true }
    );

    // Phase B: Final missing-product reconciliation (strictly after all batches)
    if (params.reconcileOnly === true || totalBatches === 0) {
      return await runFinalReconciliationPhase({
        db,
        jobId: params.jobId,
        jobRef,
        locationId,
        heartbeat,
        workerOwner,
        deps,
        nowFn,
      });
    }

    // Phase A: Process a single durable batch
    const batchStats = { ...((freshData.batchStats as Record<string, BatchStatsEntry>) || {}) };
    let targetBatchIndex =
      typeof params.batchIndex === 'number' && Number.isInteger(params.batchIndex)
        ? params.batchIndex
        : -1;

    if (targetBatchIndex < 0 || targetBatchIndex >= totalBatches) {
      targetBatchIndex = findNextBatchIndex(batchStats, totalBatches, retryFailedOnly);
    }

    if (targetBatchIndex < 0) {
      return await runFinalReconciliationPhase({
        db,
        jobId: params.jobId,
        jobRef,
        locationId,
        heartbeat,
        workerOwner,
        deps,
        nowFn,
      });
    }

    const batchRef = jobRef
      .collection(SYNC_JOB_BATCHES_SUBCOLLECTION)
      .doc(formatBatchDocId(targetBatchIndex));
    const batchSnap = await batchRef.get();
    if (!batchSnap.exists) {
      throw new CatalogueSyncJobError(
        500,
        'BATCH_NOT_FOUND',
        `Durable batch checkpoint ${targetBatchIndex} is missing for job ${params.jobId}.`
      );
    }

    const batchData = batchSnap.data() || {};
    const items = Array.isArray(batchData.items)
      ? (batchData.items as Array<Record<string, unknown>>)
      : [];

    // Already completed batches are safely skipped (100% idempotent)
    if (batchData.status === 'completed') {
      const nextIdx = findNextBatchIndex(batchStats, totalBatches, retryFailedOnly);
      let enqueuedNext = false;
      if (nextIdx >= 0) {
        await dispatcher.enqueueBatchTask({
          jobId: params.jobId,
          batchIndex: nextIdx,
          retryFailedOnly,
          runGeneration: activeRunGen,
        });
        enqueuedNext = true;
      } else {
        await dispatcher.enqueueBatchTask({
          jobId: params.jobId,
          reconcileOnly: true,
          retryFailedOnly,
          runGeneration: activeRunGen,
        });
        enqueuedNext = true;
      }
      return {
        job: decorateJobView(params.jobId, (await jobRef.get()).data() || freshData, nowFn()),
        skipped: true,
        reason: `Batch ${targetBatchIndex} already completed.`,
        enqueuedNext,
      };
    }

    const succeededIds = new Set<string>(
      Array.isArray(batchData.succeededIds) ? batchData.succeededIds.map(String) : []
    );
    const createdIds = new Set<string>(
      Array.isArray(batchData.createdIds) ? batchData.createdIds.map(String) : []
    );
    const updatedIds = new Set<string>(
      Array.isArray(batchData.updatedIds) ? batchData.updatedIds.map(String) : []
    );
    const failedIds = new Set<string>(
      Array.isArray(batchData.failedIds) ? batchData.failedIds.map(String) : []
    );

    const prevAttempts = Number(batchData.attempts || 0) + 1;
    const upsertFn = deps.upsertProductFn || upsertEwityProduct;
    const concurrency = getSyncConcurrency(deps.concurrency);
    const categoryCache = new Map<string, string>();
    const prevBatchImageStats = createEmptyImageSyncStats();
    mergeImageSyncStats(
      prevBatchImageStats,
      batchData.imageStats as Partial<ImageSyncStats> | undefined
    );
    const batchImageStatsMap: Record<string, ImageSyncStats> =
      batchData.imageStatsByProduct &&
      typeof batchData.imageStatsByProduct === 'object' &&
      !Array.isArray(batchData.imageStatsByProduct)
        ? { ...(batchData.imageStatsByProduct as Record<string, ImageSyncStats>) }
        : {};
    let batchCategoriesCreated = 0;
    let lastItemError: string | null = null;
    let cancelledMidBatch = false;

    const pendingItems = items.filter((item) => {
      const pid = extractProductId(item);
      // Already succeeded products are never written twice on retries/resumes
      return !pid || !succeededIds.has(pid);
    });

    await runWithBoundedConcurrency(pendingItems, concurrency, async (item) => {
      if (cancelledMidBatch) return;
      heartbeat.assertOwned();

      // Re-check cancellation flag before writing item
      const cancelSnap = await jobRef.get();
      if (cancelSnap.data()?.cancelRequested === true) {
        cancelledMidBatch = true;
        return;
      }

      const ewityProductId = extractProductId(item);
      const productName = extractProductName(item);
      const localCounts: SyncCounts = {
        fetched: 0,
        created: 0,
        updated: 0,
        deactivated: 0,
        categoriesCreated: 0,
        failed: 0,
      };
      const localImageStats = createEmptyImageSyncStats();
      const localErrors: string[] = [];
      const localSeen = new Set<string>();

      try {
        await upsertFn(
          item,
          locationId,
          categoryCache,
          localCounts,
          localSeen,
          deps.db
            ? { db, errors: localErrors, imageStats: localImageStats }
            : { errors: localErrors, imageStats: localImageStats }
        );

        const resolvedId = ewityProductId || Array.from(localSeen)[0];
        if (!resolvedId) {
          throw new Error('Ewity product write succeeded without a valid product ID.');
        }

        succeededIds.add(resolvedId);
        if (localImageStats.productsProcessed > 0) {
          batchImageStatsMap[resolvedId] = localImageStats;
        }
        if (localCounts.created > 0) {
          createdIds.add(resolvedId);
          updatedIds.delete(resolvedId);
        } else {
          updatedIds.add(resolvedId);
          createdIds.delete(resolvedId);
        }
        batchCategoriesCreated += localCounts.categoriesCreated;

        // If this product previously failed, clear its failure doc
        if (failedIds.has(resolvedId)) {
          failedIds.delete(resolvedId);
          await jobRef
            .collection(SYNC_JOB_FAILURES_SUBCOLLECTION)
            .doc(toSafeFailureDocId(resolvedId))
            .delete()
            .catch(() => {});
        }
      } catch (err) {
        const failKey = ewityProductId || `missing_id_${productName || 'unknown'}`;
        const safeMessage = redactSensitiveText(
          err instanceof Error ? err.message : String(err)
        ).slice(0, 400);
        lastItemError = safeMessage;
        failedIds.add(failKey);

        const failDoc: SyncFailureRecord = {
          ewityProductId: failKey,
          productName,
          batchIndex: targetBatchIndex,
          error: safeMessage,
          attempts: prevAttempts,
          failedAt: new Date(nowFn()).toISOString(),
        };
        await jobRef
          .collection(SYNC_JOB_FAILURES_SUBCOLLECTION)
          .doc(toSafeFailureDocId(failKey))
          .set(failDoc);
      }
    });

    const batchCompletedAtIso = new Date(nowFn()).toISOString();
    const syncedCount = succeededIds.size;
    const failedCount = failedIds.size;
    const processedCount = Math.min(items.length, syncedCount + failedCount);
    const batchStatus: BatchStatsEntry['status'] = cancelledMidBatch
      ? 'pending'
      : failedCount === 0 && syncedCount >= items.length
        ? 'completed'
        : syncedCount > 0
          ? 'partial'
          : 'failed';

    const nextBatchImageStats = createEmptyImageSyncStats();
    const hasPerProductImageStats = Object.keys(batchImageStatsMap).length > 0;
    if (hasPerProductImageStats) {
      for (const perProduct of Object.values(batchImageStatsMap)) {
        mergeImageSyncStats(nextBatchImageStats, perProduct);
      }
    } else if (batchData.imageStats) {
      mergeImageSyncStats(nextBatchImageStats, prevBatchImageStats);
    }

    await batchRef.set(
      {
        status: batchStatus,
        succeededIds: Array.from(succeededIds),
        createdIds: Array.from(createdIds),
        updatedIds: Array.from(updatedIds),
        failedIds: Array.from(failedIds),
        ...(hasPerProductImageStats
          ? {
              imageStats: nextBatchImageStats,
              imageStatsByProduct: batchImageStatsMap,
            }
          : {}),
        attempts: prevAttempts,
        completedAt: cancelledMidBatch ? null : batchCompletedAtIso,
        updatedAt: batchCompletedAtIso,
      },
      { merge: true }
    );

    // Atomically recompute job counters strictly from batchStats (impossible to double-count)
    const updatedJobData = await db.runTransaction(async (tx) => {
      const snap = await tx.get(jobRef);
      const data = snap.data() || {};
      const statsMap: Record<string, BatchStatsEntry> = {
        ...((data.batchStats as Record<string, BatchStatsEntry>) || {}),
      };
      statsMap[String(targetBatchIndex)] = {
        processed: processedCount,
        synced: syncedCount,
        created: createdIds.size,
        updated: updatedIds.size,
        failed: failedCount,
        status: batchStatus,
        ...(hasPerProductImageStats ? { imageStats: nextBatchImageStats } : {}),
      };

      const totalProducts = Number(data.totalProducts || 0);
      const nextStatus: CatalogueSyncJobStatus =
        cancelledMidBatch || data.cancelRequested === true ? 'cancelled' : 'running';
      const progress = computeJobProgressFromBatchStats(totalProducts, statsMap, nextStatus);

      const patch: Record<string, unknown> = {
        status: nextStatus,
        batchStats: statsMap,
        ...(progress.imageStats ? { imageStats: progress.imageStats } : {}),
        processedProducts: progress.processedProducts,
        syncedProducts: progress.syncedProducts,
        createdProducts: progress.createdProducts,
        updatedProducts: progress.updatedProducts,
        failedProducts: progress.failedProducts,
        remainingProducts: progress.remainingProducts,
        progressPercentage: progress.progressPercentage,
        currentBatch: progress.completedBatches,
        categoriesCreated: Number(data.categoriesCreated || 0) + batchCategoriesCreated,
        ...(lastItemError ? { lastError: lastItemError } : {}),
        ...(nextStatus === 'cancelled'
          ? { completedAt: batchCompletedAtIso, leaseOwnerId: null, leaseExpiresAtMs: 0 }
          : {}),
        updatedAt: batchCompletedAtIso,
      };
      tx.set(jobRef, patch, { merge: true });
      return { ...data, ...patch };
    });

    const jobView = decorateJobView(params.jobId, updatedJobData, nowFn());

    if (jobView.status === 'cancelled') {
      await finalizeJobStatusAndLog(
        db,
        jobView,
        'cancelled',
        0,
        ['Catalogue sync cancelled by administrator.'],
        batchCompletedAtIso
      );
      return { job: jobView, enqueuedNext: false };
    }

    // Schedule next batch OR final reconciliation via durable Cloud Task
    const latestStats = (updatedJobData.batchStats as Record<string, BatchStatsEntry>) || {};
    const nextBatchIndex = findNextBatchIndex(
      latestStats,
      totalBatches,
      retryFailedOnly,
      targetBatchIndex + 1
    );

    heartbeat.assertOwned();
    if (nextBatchIndex >= 0) {
      await dispatcher.enqueueBatchTask({
        jobId: params.jobId,
        batchIndex: nextBatchIndex,
        retryFailedOnly,
        runGeneration: activeRunGen,
      });
    } else {
      await dispatcher.enqueueBatchTask({
        jobId: params.jobId,
        reconcileOnly: true,
        retryFailedOnly,
        runGeneration: activeRunGen,
      });
    }

    return { job: jobView, enqueuedNext: true };
  } catch (err) {
    if (err instanceof LeaseLostError) {
      const snap = await jobRef.get();
      return {
        job: decorateJobView(params.jobId, snap.data() || initialData, nowFn()),
        skipped: true,
        reason: err.message,
      };
    }

    const safeMsg = redactSensitiveText(
      err instanceof Error ? err.message : String(err)
    ).slice(0, 400);
    const errIso = new Date(nowFn()).toISOString();
    await jobRef
      .set(
        {
          status: 'failed',
          lastError: safeMsg,
          leaseOwnerId: null,
          leaseExpiresAtMs: 0,
          updatedAt: errIso,
        },
        { merge: true }
      )
      .catch(() => {});
    throw err;
  } finally {
    heartbeat.stop();
    await releaseFn(lockPath, workerOwner).catch(() => {});
  }
}

function findNextBatchIndex(
  batchStats: Record<string, BatchStatsEntry>,
  totalBatches: number,
  retryFailedOnly: boolean,
  startFrom: number = 0
): number {
  for (let i = Math.max(0, startFrom); i < totalBatches; i++) {
    const entry = batchStats[String(i)];
    if (!entry) return i;
    if (retryFailedOnly) {
      if (entry.status !== 'completed' || entry.failed > 0) return i;
    } else if (entry.status === 'pending') {
      return i;
    }
  }
  return -1;
}

/**
 * Executes the final missing-product reconciliation phase ONLY when ALL 7
 * strict completeness, count-consistency, zero-failure, ratio, and lease checks pass.
 * Never deletes any product.
 */
async function runFinalReconciliationPhase(ctx: {
  db: typeof adminDb;
  jobId: string;
  jobRef: ReturnType<ReturnType<typeof adminDb.collection>['doc']>;
  locationId: string;
  heartbeat: ReturnType<typeof startLeaseHeartbeat>;
  workerOwner: string;
  deps: CatalogueSyncJobDeps;
  nowFn: () => number;
}): Promise<{ job: CatalogueSyncJobRecord; enqueuedNext: false }> {
  const { db, jobId, jobRef, locationId, heartbeat, workerOwner, deps, nowFn } = ctx;
  const maxDeactivationRatio = deps.maxDeactivationRatio ?? getMaxDeactivationRatio();

  heartbeat.assertOwned();
  const jobSnap = await jobRef.get();
  const jobData = jobSnap.data() || {};
  const batchStats = (jobData.batchStats as Record<string, BatchStatsEntry>) || {};
  const totalBatches = Number(jobData.totalBatches || 0);
  const totalProducts = Number(jobData.totalProducts || 0);
  const expectedProductCount = Number(jobData.expectedProductCount ?? totalProducts);
  const fullCatalogueValidated = Boolean(jobData.fullCatalogueValidated);
  const catalogueValidationWarning = toStringOrNull(jobData.catalogueValidationWarning);
  const progress = computeJobProgressFromBatchStats(totalProducts, batchStats, 'running');

  // Gather every succeeded ewityProductId across all durable batch checkpoints
  const seenSucceededIds = new Set<string>();
  let incompleteBatchCount = 0;
  for (let i = 0; i < totalBatches; i++) {
    const entry = batchStats[String(i)];
    if (!entry || entry.status === 'pending') {
      incompleteBatchCount += 1;
    }
    const bSnap = await jobRef
      .collection(SYNC_JOB_BATCHES_SUBCOLLECTION)
      .doc(formatBatchDocId(i))
      .get();
    const bData = bSnap.data() || {};
    if (Array.isArray(bData.succeededIds)) {
      for (const id of bData.succeededIds) {
        if (typeof id === 'string' && id.trim()) seenSucceededIds.add(id.trim());
      }
    }
  }

  let deactivationBlockedReason: string | null = null;
  let deactivatedProducts = 0;
  const errors: string[] = [];
  if (catalogueValidationWarning) errors.push(catalogueValidationWarning);

  // Enforce all 7 strict safeguards before allowing ANY deactivation
  if (jobData.cancelRequested === true) {
    deactivationBlockedReason = 'Job was cancelled; skipping product deactivation.';
  } else if (incompleteBatchCount > 0) {
    deactivationBlockedReason = `Incomplete sync: ${incompleteBatchCount} batch(es) remain unprocessed; skipping product deactivation.`;
  } else if (!fullCatalogueValidated) {
    deactivationBlockedReason =
      catalogueValidationWarning ||
      'Full catalogue completeness could not be validated; skipping product deactivation for safety.';
  } else if (progress.failedProducts > 0) {
    deactivationBlockedReason = `Skipped product deactivation because ${progress.failedProducts} product(s) failed to sync.`;
  } else if (expectedProductCount !== totalProducts || seenSucceededIds.size !== totalProducts) {
    deactivationBlockedReason = `Product count mismatch (expected ${expectedProductCount}, snapshot ${totalProducts}, unique synced ${seenSucceededIds.size}); skipping product deactivation for safety.`;
  } else if (progress.syncedProducts !== totalProducts) {
    deactivationBlockedReason = `Not all expected products synced (${progress.syncedProducts}/${totalProducts}); skipping product deactivation for safety.`;
  }

  if (!deactivationBlockedReason) {
    heartbeat.assertOwned();
    const existingSyncedSnap = await db
      .collection('products')
      .where('ewityLocationId', '==', locationId)
      .get();

    const candidates: typeof existingSyncedSnap.docs = [];
    let activeSyncedCount = 0;

    for (const docSnap of existingSyncedSnap.docs) {
      const data = docSnap.data() || {};
      const ewityId = toStringOrNull(data.ewityProductId);
      if (!ewityId || data.isActive === false) continue;
      activeSyncedCount += 1;
      if (!seenSucceededIds.has(ewityId)) {
        candidates.push(docSnap);
      }
    }

    const ratio = activeSyncedCount > 0 ? candidates.length / activeSyncedCount : 0;
    if (candidates.length > 0 && ratio > maxDeactivationRatio) {
      deactivationBlockedReason =
        `Blocked mass product deactivation: ${candidates.length}/${activeSyncedCount} ` +
        `(${(ratio * 100).toFixed(1)}%) exceeds EWITY_MAX_DEACTIVATION_RATIO ` +
        `(${(maxDeactivationRatio * 100).toFixed(1)}%). All active products were preserved.`;
    } else if (candidates.length > 0) {
      for (const docSnap of candidates) {
        heartbeat.assertOwned();
        await docSnap.ref.set(
          {
            isActive: false,
            isAvailable: false,
            outOfStock: true,
            stockState: 'out_of_stock',
            lastSyncedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        deactivatedProducts += 1;
      }
    }
  }

  if (deactivationBlockedReason && !errors.includes(deactivationBlockedReason)) {
    errors.push(deactivationBlockedReason);
  }

  const completedAtIso = new Date(nowFn()).toISOString();
  const finalStatus: CatalogueSyncJobStatus =
    jobData.cancelRequested === true
      ? 'cancelled'
      : progress.failedProducts === 0 &&
          !deactivationBlockedReason &&
          incompleteBatchCount === 0 &&
          progress.syncedProducts === totalProducts
        ? 'completed'
        : progress.syncedProducts > 0 || totalProducts === 0
          ? 'partial'
          : 'failed';

  // Confirm lease ownership transactionally before persisting terminal state
  const finalizedData = await db.runTransaction(async (tx) => {
    const latest = await tx.get(jobRef);
    const data = latest.data() || {};
    if (data.leaseOwnerId && data.leaseOwnerId !== workerOwner) {
      throw new LeaseLostError(
        buildLocationLockPath(locationId),
        workerOwner,
        'Lease ownership changed before job finalization.'
      );
    }

    const finalProgress = computeJobProgressFromBatchStats(
      totalProducts,
      (data.batchStats as Record<string, BatchStatsEntry>) || batchStats,
      finalStatus
    );

    const patch: Record<string, unknown> = {
      status: finalStatus,
      ...(finalProgress.imageStats ? { imageStats: finalProgress.imageStats } : {}),
      processedProducts: finalProgress.processedProducts,
      syncedProducts: finalProgress.syncedProducts,
      createdProducts: finalProgress.createdProducts,
      updatedProducts: finalProgress.updatedProducts,
      failedProducts: finalProgress.failedProducts,
      remainingProducts: finalProgress.remainingProducts,
      progressPercentage: finalProgress.progressPercentage,
      currentBatch: finalProgress.completedBatches,
      deactivatedProducts,
      deactivationBlockedReason,
      lastError: errors.length > 0 ? errors[0] : null,
      leaseOwnerId: null,
      leaseExpiresAtMs: 0,
      completedAt: completedAtIso,
      updatedAt: completedAtIso,
    };

    tx.set(jobRef, patch, { merge: true });
    return { ...data, ...patch };
  });

  const jobView = decorateJobView(jobId, finalizedData, nowFn());
  await finalizeJobStatusAndLog(db, jobView, finalStatus, deactivatedProducts, errors, completedAtIso);
  return { job: jobView, enqueuedNext: false };
}

/**
 * Retrieves current durable job status plus optional failed-product details.
 */
export async function getSyncJobStatus(
  jobId: string,
  options: { includeFailures?: boolean; failureLimit?: number } = {},
  deps: CatalogueSyncJobDeps = {}
): Promise<CatalogueSyncJobRecord> {
  const db = deps.db || adminDb;
  const nowFn = deps.nowFn || Date.now;
  const jobRef = db.collection(SYNC_JOBS_COLLECTION).doc(jobId);
  const snap = await jobRef.get();
  if (!snap.exists) {
    throw new CatalogueSyncJobError(404, 'JOB_NOT_FOUND', `Sync job "${jobId}" not found.`);
  }

  let failures: SyncFailureRecord[] | undefined;
  if (options.includeFailures !== false) {
    const limit = Math.max(1, Math.min(200, options.failureLimit ?? 50));
    const failSnap = await jobRef
      .collection(SYNC_JOB_FAILURES_SUBCOLLECTION)
      .limit(limit)
      .get();
    failures = failSnap.docs.map((d) => d.data() as SyncFailureRecord);
  }

  return decorateJobView(jobId, snap.data() || {}, nowFn(), failures);
}

/**
 * Lists recent durable catalogue sync jobs (newest first, single-field index only).
 */
export async function listSyncJobHistory(
  limit: number = 25,
  deps: CatalogueSyncJobDeps = {}
): Promise<CatalogueSyncJobRecord[]> {
  const db = deps.db || adminDb;
  const nowFn = deps.nowFn || Date.now;
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const snap = await db
    .collection(SYNC_JOBS_COLLECTION)
    .orderBy('startedAt', 'desc')
    .limit(safeLimit)
    .get();

  return snap.docs.map((d) => decorateJobView(d.id, d.data() || {}, nowFn()));
}

/**
 * Resumes an eligible interrupted/failed/paused job (or retries strictly failed
 * products in a partial/failed job without repeating already-succeeded writes).
 */
export async function resumeCatalogueSyncJob(
  params: {
    jobId: string;
    actorUid: string;
    actorEmail?: string | null;
    retryFailedOnly?: boolean;
  },
  deps: CatalogueSyncJobDeps = {}
): Promise<CatalogueSyncJobRecord> {
  const db = deps.db || adminDb;
  const dispatcher = deps.dispatcher || defaultCloudTasksDispatcher;
  const nowFn = deps.nowFn || Date.now;

  if (!dispatcher.isConfigured()) {
    throw new DurableDispatchUnconfiguredError(dispatcher.getMissingVars());
  }

  const jobRef = db.collection(SYNC_JOBS_COLLECTION).doc(params.jobId);
  const retryFailedOnly = Boolean(params.retryFailedOnly);

  const updated = await db.runTransaction(async (tx) => {
    const snap = await tx.get(jobRef);
    if (!snap.exists) {
      throw new CatalogueSyncJobError(404, 'JOB_NOT_FOUND', `Sync job "${params.jobId}" not found.`);
    }
    const data = snap.data() || {};
    const status = data.status as CatalogueSyncJobStatus;
    const now = nowFn();
    const leaseExpiresAtMs = Number(data.leaseExpiresAtMs || 0);
    const leaseStillActive = status === 'running' && leaseExpiresAtMs > now;

    if (status === 'completed') {
      throw new CatalogueSyncJobError(409, 'JOB_ALREADY_COMPLETED', 'Completed sync jobs cannot be resumed.');
    }
    if (status === 'cancelled') {
      throw new CatalogueSyncJobError(409, 'JOB_CANCELLED', 'Cancelled sync jobs cannot be resumed. Start a new sync instead.');
    }
    if (status === 'queued' || leaseStillActive) {
      throw new CatalogueSyncJobError(409, 'JOB_ALREADY_ACTIVE', 'This sync job is already queued or actively running.');
    }

    const totalBatches = Number(data.totalBatches || 0);
    const batchStats = (data.batchStats as Record<string, BatchStatsEntry>) || {};
    const nextBatchIndex = findNextBatchIndex(batchStats, totalBatches, retryFailedOnly);
    const nextRunGen = Number(data.runGeneration || 1) + 1;
    const nowIso = new Date(now).toISOString();

    // Mark failed batches back to pending so the next worker re-attempts only unsucceeded items
    const nextStats: Record<string, BatchStatsEntry> = { ...batchStats };
    if (retryFailedOnly) {
      for (const [key, entry] of Object.entries(nextStats)) {
        if (entry.failed > 0 || entry.status === 'failed' || entry.status === 'partial') {
          nextStats[key] = { ...entry, status: 'pending' };
        }
      }
    }

    const patch: Record<string, unknown> = {
      status: 'queued',
      cancelRequested: false,
      retryFailedOnly,
      runGeneration: nextRunGen,
      batchStats: nextStats,
      leaseOwnerId: null,
      leaseExpiresAtMs: 0,
      completedAt: null,
      updatedAt: nowIso,
    };

    tx.set(jobRef, patch, { merge: true });
    return {
      data: { ...data, ...patch },
      nextBatchIndex: nextBatchIndex >= 0 ? nextBatchIndex : undefined,
      nextRunGen,
      totalBatches,
      locationId: String(data.locationId || ''),
    };
  });

  await db.doc(STATUS_DOC_PATH).set(
    {
      isRunning: true,
      activeJobId: params.jobId,
      onlineLocationId: updated.locationId,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  await dispatcher.enqueueBatchTask({
    jobId: params.jobId,
    batchIndex: updated.nextBatchIndex,
    reconcileOnly: updated.nextBatchIndex === undefined,
    retryFailedOnly,
    runGeneration: updated.nextRunGen,
  });

  return decorateJobView(params.jobId, updated.data, nowFn());
}

/**
 * Requests cancellation for a queued, paused, or actively running sync job.
 * Active workers observe `cancelRequested: true` at the next item/batch boundary
 * and exit cleanly without running missing-product reconciliation.
 */
export async function cancelCatalogueSyncJob(
  params: {
    jobId: string;
    actorUid: string;
    actorEmail?: string | null;
  },
  deps: CatalogueSyncJobDeps = {}
): Promise<CatalogueSyncJobRecord> {
  const db = deps.db || adminDb;
  const nowFn = deps.nowFn || Date.now;
  const jobRef = db.collection(SYNC_JOBS_COLLECTION).doc(params.jobId);

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(jobRef);
    if (!snap.exists) {
      throw new CatalogueSyncJobError(404, 'JOB_NOT_FOUND', `Sync job "${params.jobId}" not found.`);
    }
    const data = snap.data() || {};
    const status = data.status as CatalogueSyncJobStatus;
    if (status === 'completed' || status === 'cancelled' || status === 'partial' || status === 'failed') {
      return { data, immediateCancel: false, alreadyTerminal: true };
    }

    const now = nowFn();
    const nowIso = new Date(now).toISOString();
    const leaseExpiresAtMs = Number(data.leaseExpiresAtMs || 0);
    const hasLiveWorker = status === 'running' && leaseExpiresAtMs > now;

    if (hasLiveWorker) {
      const patch = {
        cancelRequested: true,
        updatedAt: nowIso,
      };
      tx.set(jobRef, patch, { merge: true });
      return { data: { ...data, ...patch }, immediateCancel: false, alreadyTerminal: false };
    }

    const patch = {
      cancelRequested: true,
      status: 'cancelled' as CatalogueSyncJobStatus,
      leaseOwnerId: null,
      leaseExpiresAtMs: 0,
      completedAt: nowIso,
      lastError: 'Catalogue sync cancelled by administrator.',
      updatedAt: nowIso,
    };
    tx.set(jobRef, patch, { merge: true });
    return { data: { ...data, ...patch }, immediateCancel: true, alreadyTerminal: false };
  });

  const jobView = decorateJobView(params.jobId, result.data, nowFn());

  if (result.immediateCancel) {
    await finalizeJobStatusAndLog(
      db,
      jobView,
      'cancelled',
      0,
      ['Catalogue sync cancelled by administrator.'],
      jobView.completedAt || new Date(nowFn()).toISOString()
    );
  }

  return jobView;
}
