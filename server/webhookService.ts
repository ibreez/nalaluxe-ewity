import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.js';
import { getEwityConfig } from './ewityClient.js';
import { runIncrementalVariantLookup } from './ewityCatalogueSyncService.js';
import { processEwityOrderWebhook } from './ewityOrderService.js';

export type WebhookProvider = 'ewity' | 'bml';

export interface ProcessWebhookResult {
  duplicate: boolean;
  eventDocId: string;
  eventType: string;
  status: 'processed' | 'deferred' | 'ignored' | 'failed';
  message?: string;
}

export const STALE_RECEIVED_WEBHOOK_MS = 5 * 60 * 1000;
export const MAX_WEBHOOK_ATTEMPTS = 3;
export const PENDING_RESYNC_DOC_PATH = 'settings/ewity_pending_resync';

export interface WebhookDbLike {
  collection(name: string): {
    doc(id: string): unknown;
  };
  doc(path: string): unknown;
  runTransaction<T>(fn: (tx: {
    get(ref: unknown): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
    set(ref: unknown, data: Record<string, unknown>, options?: { merge?: boolean }): unknown;
  }) => Promise<T>): Promise<T>;
}

function isSyncLockContentionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.toLowerCase().includes('already in progress');
}

function extractTimestampMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (
    value &&
    typeof value === 'object' &&
    'toMillis' in value &&
    typeof (value as { toMillis?: unknown }).toMillis === 'function'
  ) {
    return (value as { toMillis: () => number }).toMillis();
  }
  return 0;
}

/**
 * Persists a deferred catalogue resync request when a webhook arrives while the
 * catalogue sync lease is occupied, so updates are never lost.
 */
export async function queuePendingCatalogueResync(params: {
  fullSync?: boolean;
  locationId?: string | null;
  variantIds?: string[];
  eventDocId: string;
  db?: WebhookDbLike;
  nowFn?: () => number;
}): Promise<void> {
  const db = (params.db || adminDb) as WebhookDbLike;
  const now = (params.nowFn || Date.now)();
  const ref = db.doc(PENDING_RESYNC_DOC_PATH);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.exists ? snap.data() || {} : {};
    const existingVariants = Array.isArray(existing.variantIds)
      ? existing.variantIds.map((v) => String(v).trim()).filter(Boolean)
      : [];
    const incomingVariants = Array.isArray(params.variantIds)
      ? params.variantIds.map((v) => String(v).trim()).filter(Boolean)
      : [];
    const mergedVariants = Array.from(new Set([...existingVariants, ...incomingVariants]));
    const needsFull =
      Boolean(existing.fullSync) ||
      Boolean(params.fullSync) ||
      mergedVariants.length > 500 ||
      incomingVariants.length === 0;

    tx.set(
      ref,
      {
        pending: true,
        fullSync: needsFull,
        locationId: params.locationId || (typeof existing.locationId === 'string' ? existing.locationId : null),
        variantIds: needsFull ? [] : mergedVariants,
        lastEventDocId: params.eventDocId,
        queuedAtMs: now,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  });
}

/**
 * Atomically claims and executes any deferred catalogue resync queued by webhooks
 * while a previous catalogue sync held the lease. Re-queues safely if still locked.
 */
export async function drainPendingCatalogueResync(deps?: {
  db?: WebhookDbLike;
  runFullSyncFn?: (overrideLocationId?: string) => Promise<unknown>;
  runIncrementalFn?: (variantIds: string[], overrideLocationId?: string) => Promise<unknown>;
  nowFn?: () => number;
}): Promise<{ ran: boolean; mode?: 'full' | 'incremental'; requeued?: boolean }> {
  const db = (deps?.db || adminDb) as WebhookDbLike;
  const ref = db.doc(PENDING_RESYNC_DOC_PATH);

  const pending = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const data = snap.data() || {};
    if (data.pending !== true) return null;

    tx.set(
      ref,
      {
        pending: false,
        fullSync: false,
        variantIds: [],
        claimedAtMs: (deps?.nowFn || Date.now)(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      fullSync: Boolean(data.fullSync),
      locationId: typeof data.locationId === 'string' && data.locationId.trim() ? data.locationId.trim() : undefined,
      variantIds: Array.isArray(data.variantIds)
        ? data.variantIds.map((v) => String(v).trim()).filter(Boolean)
        : [],
      lastEventDocId: typeof data.lastEventDocId === 'string' ? data.lastEventDocId : 'deferred_resync',
    };
  });

  if (!pending) return { ran: false };

  try {
    if (pending.fullSync || pending.variantIds.length === 0) {
      if (deps?.runFullSyncFn) {
        await deps.runFullSyncFn(pending.locationId);
      } else {
        const { runFullCatalogueSync } = await import('./ewityCatalogueSyncService.js');
        await runFullCatalogueSync('webhook', `deferred:${pending.lastEventDocId}`, pending.locationId);
      }
      return { ran: true, mode: 'full' };
    }

    if (deps?.runIncrementalFn) {
      await deps.runIncrementalFn(pending.variantIds, pending.locationId);
    } else {
      await runIncrementalVariantLookup(
        pending.variantIds,
        `deferred:${pending.lastEventDocId}`,
        pending.locationId,
        { deactivateMissing: true }
      );
    }
    return { ran: true, mode: 'incremental' };
  } catch (err) {
    if (isSyncLockContentionError(err)) {
      await queuePendingCatalogueResync({
        fullSync: pending.fullSync,
        locationId: pending.locationId || null,
        variantIds: pending.variantIds,
        eventDocId: pending.lastEventDocId,
        db,
        nowFn: deps?.nowFn,
      });
      return { ran: false, requeued: true };
    }
    // Re-queue on unexpected transient failure so queued webhook updates aren't dropped
    await queuePendingCatalogueResync({
      fullSync: pending.fullSync,
      locationId: pending.locationId || null,
      variantIds: pending.variantIds,
      eventDocId: pending.lastEventDocId,
      db,
      nowFn: deps?.nowFn,
    }).catch(() => {});
    throw err;
  }
}

export const EWITY_WEBHOOK_REPLAY_WINDOW_SEC = 300;

/**
 * Verifies Ewity's documented timestamped HMAC-SHA256 signature header:
 *   `t=<unix_seconds>,v1=<64-char-hex-hmac-sha256(secret, "{t}.{raw_body}")>`
 *
 * Strictly enforces the 5-minute replay window (both past and future) and
 * timing-safe comparison. Legacy unsigned-timestamp raw-body signatures are
 * rejected because they bypass replay protection.
 */
export function verifyEwityWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  nowUnixSec: number = Math.floor(Date.now() / 1000)
): { ok: boolean; reason?: string } {
  const { webhookSecret } = getEwityConfig();
  if (!webhookSecret) {
    return {
      ok: false,
      reason: 'EWITY_WEBHOOK_SECRET is not configured on the server.',
    };
  }
  if (!signatureHeader || !signatureHeader.trim()) {
    return { ok: false, reason: 'Missing X-Ewity-Signature header.' };
  }

  const trimmed = signatureHeader.trim();
  const match = trimmed.match(/^t=(\d+),v1=([0-9a-f]{64})$/i);
  if (!match) {
    if (!/(?:^|,)\s*t=/.test(trimmed)) {
      return {
        ok: false,
        reason: 'Missing webhook signature timestamp; expected format t=<unix>,v1=<hex>.',
      };
    }
    return {
      ok: false,
      reason: 'Malformed X-Ewity-Signature header; expected format t=<unix>,v1=<hex>.',
    };
  }

  const [, timestampStr, providedSig] = match;
  const timestamp = Number(timestampStr);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    return { ok: false, reason: 'Invalid webhook signature timestamp.' };
  }

  const ageSec = nowUnixSec - timestamp;
  if (ageSec > EWITY_WEBHOOK_REPLAY_WINDOW_SEC) {
    return { ok: false, reason: 'Webhook signature timestamp expired (outside 5-minute replay window).' };
  }
  if (ageSec < -EWITY_WEBHOOK_REPLAY_WINDOW_SEC) {
    return { ok: false, reason: 'Webhook signature timestamp is too far in the future (outside 5-minute tolerance).' };
  }

  const signedPayload = Buffer.concat([
    Buffer.from(`${timestampStr}.`, 'utf8'),
    rawBody,
  ]);
  const expectedHex = crypto
    .createHmac('sha256', webhookSecret)
    .update(signedPayload)
    .digest('hex');
  const providedBuf = Buffer.from(providedSig.toLowerCase(), 'utf8');
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'utf8');
  const ok =
    providedBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(providedBuf, expectedBuf);
  return ok ? { ok: true } : { ok: false, reason: 'Invalid webhook signature.' };
}

function groupCatalogueWebhookItemsByLocation(
  payload: Record<string, unknown>
): Map<string, string[]> {
  const data = (payload.data as Record<string, unknown> | undefined) || payload;
  const groups = new Map<string, Set<string>>();

  const addItem = (locationIdRaw: unknown, variantIdRaw: unknown) => {
    const variantId =
      variantIdRaw !== undefined && variantIdRaw !== null
        ? String(variantIdRaw).trim()
        : '';
    if (!variantId) return;
    const locId =
      locationIdRaw !== undefined && locationIdRaw !== null
        ? String(locationIdRaw).trim()
        : '';
    const key = locId || '__default__';
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key)!.add(variantId);
  };

  // Official Ewity catalogue.updated format: data.items[{ online_location_id, product_id, variant_id }]
  if (Array.isArray(data.items)) {
    for (const entry of data.items) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Record<string, unknown>;
      addItem(
        item.online_location_id ?? item.location_id ?? data.online_location_id ?? data.location_id,
        item.variant_id ?? item.id
      );
    }
  }

  // Legacy / flat format: data.variant_ids[]
  if (Array.isArray(data.variant_ids)) {
    const defaultLoc = data.online_location_id ?? data.location_id ?? null;
    for (const vid of data.variant_ids) {
      addItem(defaultLoc, vid);
    }
  }

  const result = new Map<string, string[]>();
  for (const [loc, set] of groups.entries()) {
    result.set(loc, Array.from(set));
  }
  return result;
}

function deriveEventId(
  provider: WebhookProvider,
  rawBody: Buffer,
  explicitEventId?: unknown
): string {
  if (typeof explicitEventId === 'string' && explicitEventId.trim().length > 0) {
    return `${provider}_${explicitEventId.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100)}`;
  }
  const hash = crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 32);
  return `${provider}_sha256_${hash}`;
}

function summarizeWebhookPayload(payload: Record<string, unknown>) {
  const data = (payload.data as Record<string, unknown> | undefined) || payload;
  const orderObj =
    data.order && typeof data.order === 'object'
      ? (data.order as Record<string, unknown>)
      : undefined;
  return {
    event: payload.event ?? payload.type ?? null,
    id: payload.id ?? payload.event_id ?? null,
    order_id: data.order_id ?? data.id ?? orderObj?.id ?? null,
    order_number:
      data.order_number ?? data.order_ref ?? data.ref ?? data.number ?? orderObj?.order_number ?? null,
    status: data.status ?? data.new_status ?? orderObj?.status ?? null,
    bill_id: data.bill_id ?? (data.bill as Record<string, unknown> | undefined)?.id ?? null,
    item_count: Array.isArray(data.items) ? data.items.length : undefined,
  };
}

export async function claimEwityWebhook(
  rawBody: Buffer,
  payload: Record<string, unknown>,
  headers?: { eventType?: string; deliveryId?: string },
  deps?: { db?: WebhookDbLike; nowFn?: () => number; staleReceivedMs?: number }
): Promise<{
  proceed: boolean;
  duplicate: boolean;
  recovered?: boolean;
  eventDocId: string;
  eventType: string;
  reason?: string;
}> {
  const db = (deps?.db || adminDb) as WebhookDbLike;
  const nowFn = deps?.nowFn || Date.now;
  const staleReceivedMs = deps?.staleReceivedMs ?? STALE_RECEIVED_WEBHOOK_MS;

  const eventType = String(
    headers?.eventType ?? payload.event ?? payload.type ?? 'unknown'
  )
    .trim()
    .slice(0, 120);
  const eventDocId = deriveEventId(
    'ewity',
    rawBody,
    headers?.deliveryId ?? payload.id ?? payload.event_id
  );
  const summary = summarizeWebhookPayload(payload);
  const eventRef = db.collection('webhook_events').doc(eventDocId);

  console.log(
    `[EwityWebhook] Incoming event=${eventType} id=${eventDocId}`,
    JSON.stringify(summary)
  );

  // Atomic idempotency check allowing bounded retries of failed events AND
  // recovery of events left stuck in `received` after a crash/interruption.
  const claim = await db.runTransaction(async (tx) => {
    const existing = await tx.get(eventRef);
    const now = nowFn();
    if (!existing.exists) {
      tx.set(eventRef, {
        provider: 'ewity',
        eventType,
        signatureVerified: true,
        payloadSummary: summary,
        processingStatus: 'received',
        attempts: 1,
        receivedAtMs: now,
        updatedAtMs: now,
        receivedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      return { proceed: true, retry: false, recovered: false, reason: '' };
    }

    const data = existing.data() || {};
    const status = String(data.processingStatus || '');
    const attempts = Number(data.attempts) || 1;
    if (status === 'failed' && attempts < MAX_WEBHOOK_ATTEMPTS) {
      tx.set(
        eventRef,
        {
          processingStatus: 'received',
          attempts: attempts + 1,
          updatedAtMs: now,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return { proceed: true, retry: true, recovered: false, reason: '' };
    }

    if (status === 'received' && attempts < MAX_WEBHOOK_ATTEMPTS) {
      const lastMs =
        extractTimestampMs(data.updatedAtMs) ||
        extractTimestampMs(data.receivedAtMs) ||
        extractTimestampMs(data.updatedAt) ||
        extractTimestampMs(data.receivedAt);
      if (lastMs > 0 && now - lastMs >= staleReceivedMs) {
        tx.set(
          eventRef,
          {
            processingStatus: 'received',
            attempts: attempts + 1,
            recoveredFromStaleAtMs: now,
            updatedAtMs: now,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        return { proceed: true, retry: true, recovered: true, reason: '' };
      }
    }

    return {
      proceed: false,
      retry: false,
      recovered: false,
      reason:
        status === 'failed'
          ? 'Webhook retry limit reached; manual review required.'
          : status === 'received'
            ? 'Webhook delivery is already being processed.'
            : 'Duplicate webhook delivery ignored.',
    };
  });

  return {
    proceed: claim.proceed,
    duplicate: !claim.proceed,
    recovered: claim.recovered,
    eventDocId,
    eventType,
    reason: claim.reason || undefined,
  };
}

export async function processClaimedEwityWebhook(
  eventDocId: string,
  eventType: string,
  payload: Record<string, unknown>,
  deps?: {
    db?: WebhookDbLike;
    runIncrementalFn?: (variantIds: string[], overrideLocationId?: string) => Promise<{ locationId: string; counts: { created: number; updated: number; deactivated: number } }>;
    runFullSyncFn?: (overrideLocationId?: string) => Promise<{ counts: { fetched: number } }>;
    nowFn?: () => number;
  }
): Promise<ProcessWebhookResult> {
  const db = (deps?.db || adminDb) as WebhookDbLike;
  const eventRef = db.collection('webhook_events').doc(eventDocId) as FirebaseFirestore.DocumentReference;
  try {
    let message: string | undefined;
    const normalizedEvent = eventType.trim().toLowerCase();

    if (
      normalizedEvent === 'catalogue.updated' ||
      normalizedEvent === 'catalogue_updated' ||
      normalizedEvent === 'catalogueupdated'
    ) {
      const groups = groupCatalogueWebhookItemsByLocation(payload);
      if (groups.size > 0) {
        const summaries: string[] = [];
        let deferredCount = 0;
        for (const [locKey, variantIds] of groups.entries()) {
          const overrideLoc = locKey === '__default__' ? undefined : locKey;
          try {
            const res = deps?.runIncrementalFn
              ? await deps.runIncrementalFn(variantIds, overrideLoc)
              : await runIncrementalVariantLookup(
                  variantIds,
                  `webhook:${eventDocId}`,
                  overrideLoc,
                  { deactivateMissing: true }
                );
            summaries.push(
              `loc=${res.locationId}: ${res.counts.created}c/${res.counts.updated}u/${res.counts.deactivated}d`
            );
          } catch (syncErr) {
            if (isSyncLockContentionError(syncErr)) {
              await queuePendingCatalogueResync({
                fullSync: false,
                locationId: overrideLoc || null,
                variantIds,
                eventDocId,
                db,
                nowFn: deps?.nowFn,
              });
              deferredCount += 1;
              summaries.push(`loc=${overrideLoc || 'default'}: queued(${variantIds.length})`);
            } else {
              throw syncErr;
            }
          }
        }
        if (deferredCount > 0) {
          const deferredMsg = `Catalogue sync lease occupied; queued resync (${summaries.join('; ')}).`;
          await eventRef.set(
            {
              processingStatus: 'deferred_resync',
              resultMessage: deferredMsg,
              updatedAtMs: (deps?.nowFn || Date.now)(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          return {
            duplicate: false,
            eventDocId,
            eventType,
            status: 'deferred',
            message: deferredMsg,
          };
        }
        message = `Incremental catalogue sync complete (${summaries.join('; ')}).`;
      } else {
        try {
          const res = deps?.runFullSyncFn
            ? await deps.runFullSyncFn(undefined)
            : await (await import('./ewityCatalogueSyncService.js')).runFullCatalogueSync(
                'webhook',
                `webhook:${eventDocId}`
              );
          message = `Full catalogue sync triggered (${res.counts.fetched} fetched).`;
        } catch (syncErr) {
          if (isSyncLockContentionError(syncErr)) {
            await queuePendingCatalogueResync({
              fullSync: true,
              eventDocId,
              db,
              nowFn: deps?.nowFn,
            });
            const deferredMsg =
              'Catalogue sync lease occupied; queued full catalogue resync for after active sync completes.';
            await eventRef.set(
              {
                processingStatus: 'deferred_resync',
                resultMessage: deferredMsg,
                updatedAtMs: (deps?.nowFn || Date.now)(),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            return {
              duplicate: false,
              eventDocId,
              eventType,
              status: 'deferred',
              message: deferredMsg,
            };
          }
          throw syncErr;
        }
      }
    } else if (
      normalizedEvent === 'store.turned_on' ||
      normalizedEvent === 'store_turned_on' ||
      normalizedEvent === 'storeturnedon'
    ) {
      const data = (payload.data as Record<string, unknown> | undefined) || payload;
      const locIdRaw = data.online_location_id ?? data.location_id ?? data.id;
      const overrideLoc =
        locIdRaw !== undefined && locIdRaw !== null && String(locIdRaw).trim()
          ? String(locIdRaw).trim()
          : undefined;
      try {
        const res = deps?.runFullSyncFn
          ? await deps.runFullSyncFn(overrideLoc)
          : await (await import('./ewityCatalogueSyncService.js')).runFullCatalogueSync(
              'webhook',
              `webhook:${eventDocId}`,
              overrideLoc
            );
        message = `Store turned on — full catalogue sync complete (${res.counts.fetched} fetched).`;
      } catch (syncErr) {
        if (isSyncLockContentionError(syncErr)) {
          await queuePendingCatalogueResync({
            fullSync: true,
            locationId: overrideLoc || null,
            eventDocId,
            db,
            nowFn: deps?.nowFn,
          });
          const deferredMsg =
            'Catalogue sync lease occupied; queued store.turned_on full resync.';
          await eventRef.set(
            {
              processingStatus: 'deferred_resync',
              resultMessage: deferredMsg,
              updatedAtMs: (deps?.nowFn || Date.now)(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          return {
            duplicate: false,
            eventDocId,
            eventType,
            status: 'deferred',
            message: deferredMsg,
          };
        }
        throw syncErr;
      }
    } else if (
      normalizedEvent === 'order.status_changed' ||
      normalizedEvent === 'order_status_changed' ||
      normalizedEvent === 'orderstatuschanged' ||
      normalizedEvent === 'order.notification' ||
      normalizedEvent === 'order_notification' ||
      normalizedEvent === 'ordernotification' ||
      normalizedEvent === 'order.review_reminder' ||
      normalizedEvent === 'order_review_reminder' ||
      normalizedEvent === 'reviewrequestedreminder'
    ) {
      const result = await processEwityOrderWebhook(eventType, payload);
      message = result.message;
    } else {
      message = `Unhandled Ewity webhook event: ${eventType}`;
    }

    await eventRef.set(
      {
        processingStatus: 'processed',
        resultMessage: message || null,
        updatedAtMs: (deps?.nowFn || Date.now)(),
        processedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    if (message) {
      console.log(`[EwityWebhook] Processed ${eventType} (${eventDocId}): ${message}`);
    }

    return {
      duplicate: false,
      eventDocId,
      eventType,
      status: 'processed',
      message,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[EwityWebhook] Failed processing ${eventType} (${eventDocId}):`, msg);
    await eventRef.set(
      {
        processingStatus: 'failed',
        lastError: msg,
        updatedAtMs: (deps?.nowFn || Date.now)(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return {
      duplicate: false,
      eventDocId,
      eventType,
      status: 'failed',
      message: msg,
    };
  }
}

export async function recordAndProcessEwityWebhook(
  rawBody: Buffer,
  payload: Record<string, unknown>,
  headers?: { eventType?: string; deliveryId?: string }
): Promise<ProcessWebhookResult> {
  const claim = await claimEwityWebhook(rawBody, payload, headers);
  if (!claim.proceed) {
    return {
      duplicate: true,
      eventDocId: claim.eventDocId,
      eventType: claim.eventType,
      status: 'ignored',
      message: claim.reason,
    };
  }
  return processClaimedEwityWebhook(claim.eventDocId, claim.eventType, payload);
}
