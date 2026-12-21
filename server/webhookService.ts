import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.js';
import { getEwityConfig } from './ewityClient.js';
import { runIncrementalVariantLookup } from './ewityCatalogueSyncService.js';
import { processEwityOrderWebhook } from './ewityOrderService.js';
import { verifyHmacSha256 } from './validation.js';

export type WebhookProvider = 'ewity' | 'bml';

export interface ProcessWebhookResult {
  duplicate: boolean;
  eventDocId: string;
  eventType: string;
  status: 'processed' | 'ignored' | 'failed';
  message?: string;
}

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
  // Official Ewity signed envelope format: t=<unix timestamp>,v1=<hex hmac_sha256(secret, "{t}.{raw_body}")>
  const match = trimmed.match(/^t=(\d+),v1=([0-9a-f]{64})$/i);
  if (match) {
    const [, timestampStr, providedSig] = match;
    const timestamp = Number(timestampStr);
    if (!Number.isFinite(timestamp) || Math.abs(nowUnixSec - timestamp) > 300) {
      return { ok: false, reason: 'Webhook signature timestamp outside 5-minute replay window.' };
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

  // Fallback for legacy raw-body HMAC-SHA256 signatures
  const valid = verifyHmacSha256(rawBody, webhookSecret, trimmed);
  return valid ? { ok: true } : { ok: false, reason: 'Invalid webhook signature.' };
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
  headers?: { eventType?: string; deliveryId?: string }
): Promise<{
  proceed: boolean;
  duplicate: boolean;
  eventDocId: string;
  eventType: string;
  reason?: string;
}> {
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
  const eventRef = adminDb.collection('webhook_events').doc(eventDocId);

  console.log(
    `[EwityWebhook] Incoming event=${eventType} id=${eventDocId}`,
    JSON.stringify(summary)
  );

  // Atomic idempotency check to prevent duplicate processing while allowing bounded retries of failed events
  const MAX_WEBHOOK_ATTEMPTS = 3;
  const claim = await adminDb.runTransaction(async (tx) => {
    const existing = await tx.get(eventRef);
    if (!existing.exists) {
      tx.set(eventRef, {
        provider: 'ewity',
        eventType,
        signatureVerified: true,
        payloadSummary: summary,
        processingStatus: 'received',
        attempts: 1,
        receivedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      return { proceed: true, retry: false, reason: '' };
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
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return { proceed: true, retry: true, reason: '' };
    }

    return {
      proceed: false,
      retry: false,
      reason:
        status === 'failed'
          ? 'Webhook retry limit reached; manual review required.'
          : 'Duplicate webhook delivery ignored.',
    };
  });

  return {
    proceed: claim.proceed,
    duplicate: !claim.proceed,
    eventDocId,
    eventType,
    reason: claim.reason || undefined,
  };
}

export async function processClaimedEwityWebhook(
  eventDocId: string,
  eventType: string,
  payload: Record<string, unknown>
): Promise<ProcessWebhookResult> {
  const eventRef = adminDb.collection('webhook_events').doc(eventDocId);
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
        for (const [locKey, variantIds] of groups.entries()) {
          const overrideLoc = locKey === '__default__' ? undefined : locKey;
          const res = await runIncrementalVariantLookup(
            variantIds,
            `webhook:${eventDocId}`,
            overrideLoc,
            { deactivateMissing: true }
          );
          summaries.push(
            `loc=${res.locationId}: ${res.counts.created}c/${res.counts.updated}u/${res.counts.deactivated}d`
          );
        }
        message = `Incremental catalogue sync complete (${summaries.join('; ')}).`;
      } else {
        const { runFullCatalogueSync } = await import('./ewityCatalogueSyncService.js');
        const res = await runFullCatalogueSync('webhook', `webhook:${eventDocId}`);
        message = `Full catalogue sync triggered (${res.counts.fetched} fetched).`;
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
      const { runFullCatalogueSync } = await import('./ewityCatalogueSyncService.js');
      const res = await runFullCatalogueSync('webhook', `webhook:${eventDocId}`, overrideLoc);
      message = `Store turned on — full catalogue sync complete (${res.counts.fetched} fetched).`;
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
