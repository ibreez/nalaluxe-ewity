import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '../firebaseAdmin.js';
import {
  ewityClient,
  EwityApiError,
  EwityConfigError,
  EwityOrderApiResponse,
  extractEwityBillId,
  extractEwityPaymentState,
  getEwityConfigStatus,
  isEwityOrderAcceptedOrProgressed,
} from '../ewityClient.js';
import {
  ewitySyncProxyClient,
  isEwityProxyMode,
  redactSensitiveText,
} from '../ewitySyncProxyClient.js';
import { codPaymentProvider } from './codProvider.js';
import { bankTransferPaymentProvider } from './bankTransferProvider.js';
import { bmlPaymentProvider } from './bmlProvider.js';
import {
  BmlVerificationStatus,
  EwitySettlementStatus,
  PaymentAuditEntry,
  PaymentConfigError,
  PaymentProvider,
  PaymentProviderConfigStatus,
  PaymentProviderId,
  PaymentStatus,
  PaymentUnsupportedError,
  PaymentValidationError,
  RefundStatus,
} from './types.js';
import { recordPaymentReconciliation } from '../db/reconciliationService.js';
import { claimOrGetUniqueConstraint } from '../db/uniqueConstraints.js';

const PROVIDERS: Record<PaymentProviderId, PaymentProvider> = {
  cod: codPaymentProvider,
  bank_transfer: bankTransferPaymentProvider,
  bml: bmlPaymentProvider,
};

const SETTLEMENT_LOCK_STALE_MS = 2 * 60 * 1000;
export const DEFAULT_MAX_EWITY_SETTLEMENT_ATTEMPTS = 5;

/**
 * Returns the configurable maximum automatic retry count for payments in
 * `awaiting_ewity_settlement`. Defaults to 5 (bounded between 1 and 50).
 */
export function getMaxEwitySettlementAttempts(rawValue?: string): number {
  const raw = rawValue !== undefined ? rawValue : process.env.EWITY_MAX_SETTLEMENT_RETRIES;
  if (raw === undefined || raw === null || raw.trim() === '') {
    return DEFAULT_MAX_EWITY_SETTLEMENT_ATTEMPTS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_MAX_EWITY_SETTLEMENT_ATTEMPTS;
  }
  return Math.min(50, Math.floor(parsed));
}

export interface EwityPaymentDeps {
  db?: typeof adminDb;
  recordFn?: (ewityOrderId: string, payload: { amount: number; ref?: string }) => Promise<unknown>;
  refreshOrderFn?: (ewityOrderId: string) => Promise<EwityOrderApiResponse>;
  isEwityConfiguredFn?: () => boolean;
  allowRetryAfterManualReview?: boolean;
  maxSettlementAttempts?: number;
  nowFn?: () => number;
  recordReconciliationFn?: typeof recordPaymentReconciliation;
  writeAuditLogFn?: typeof writePaymentAuditLog;
}

export function getPaymentProvider(providerId: PaymentProviderId): PaymentProvider {
  const provider = PROVIDERS[providerId];
  if (!provider) {
    throw new PaymentValidationError(`Unsupported payment provider: ${String(providerId)}.`);
  }
  return provider;
}

export function isSupportedPaymentMethod(value: unknown): value is PaymentProviderId {
  return value === 'cod' || value === 'bank_transfer' || value === 'bml';
}

async function getStoredProviderToggleMap(): Promise<Record<string, { enabled?: boolean }>> {
  try {
    const snap = await adminDb.collection('payment_configs').get();
    const map: Record<string, { enabled?: boolean }> = {};
    snap.forEach((doc) => {
      map[doc.id] = (doc.data() || {}) as { enabled?: boolean };
    });
    return map;
  } catch {
    return {};
  }
}

async function writePaymentAuditLog(
  actorUid: string,
  actorEmail: string | null,
  action: string,
  target: string,
  metadata?: Record<string, unknown>
) {
  try {
    await adminDb.collection('audit_logs').add({
      actorUid,
      actorEmail,
      action,
      target,
      metadata: metadata || {},
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.warn('[PaymentService] Failed to write audit log:', action, err);
  }
}

export async function getAllProviderConfigStatuses(): Promise<PaymentProviderConfigStatus[]> {
  const toggles = await getStoredProviderToggleMap();
  return (['cod', 'bank_transfer', 'bml'] as PaymentProviderId[]).map((id) => {
    const override = toggles[id]?.enabled;
    return PROVIDERS[id].getConfigStatus(override);
  });
}

/**
 * Safe public payment methods list for Checkout UI.
 * Never exposes API keys, tokens, webhook secrets, or merchant IDs.
 * BML is returned with `available: false` until official credentials & specs are wired.
 */
export async function listAvailablePaymentMethods() {
  const statuses = await getAllProviderConfigStatuses();
  return statuses.map((s) => ({
    id: s.providerId,
    label: s.label,
    description: PROVIDERS[s.providerId].description,
    available: s.available,
    enabled: s.enabled,
    configured: s.configured,
    environment: s.environment,
    unavailableReason: s.available ? null : s.statusMessage,
  }));
}

export async function assertPaymentMethodAllowedForCheckout(
  method: PaymentProviderId
): Promise<void> {
  const statuses = await getAllProviderConfigStatuses();
  const status = statuses.find((s) => s.providerId === method);
  if (!status || !status.available) {
    throw new PaymentConfigError(
      status?.statusMessage || `Payment method "${method}" is not available right now.`,
      method === 'bml' ? 'BML_NOT_AVAILABLE' : 'PAYMENT_METHOD_UNAVAILABLE',
      status?.missingVars || [],
      method === 'bml' ? 503 : 400
    );
  }
}

export async function adminUpdatePaymentConfig(params: {
  providerId: PaymentProviderId;
  enabled: boolean;
  actorUid: string;
  actorEmail: string | null;
}): Promise<PaymentProviderConfigStatus> {
  const provider = getPaymentProvider(params.providerId);

  if (params.providerId === 'bml' && params.enabled && !provider.isConfigured()) {
    throw new PaymentConfigError(
      'Cannot enable Bank of Maldives (BML) gateway until all required BML environment variables are configured.',
      'BML_NOT_CONFIGURED',
      provider.getConfigStatus().missingVars,
      400
    );
  }

  const currentStatus = provider.getConfigStatus(params.enabled);
  await adminDb
    .collection('payment_configs')
    .doc(params.providerId)
    .set(
      {
        providerId: params.providerId,
        enabled: Boolean(params.enabled),
        ...(currentStatus.environment ? { environment: currentStatus.environment } : {}),
        updatedBy: params.actorUid,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

  await writePaymentAuditLog(
    params.actorUid,
    params.actorEmail,
    'payment.config.updated',
    `payment_configs/${params.providerId}`,
    { enabled: Boolean(params.enabled), environment: currentStatus.environment }
  );

  return currentStatus;
}

/**
 * Creates a linked `payments/{paymentId}` record when an order is placed.
 * Deterministic doc ID when `idempotencyKey` is absent prevents duplicates per order.
 */
export async function createOrderPaymentRecord(params: {
  orderId: string;
  orderNumber: string;
  userId: string;
  userEmail: string | null;
  provider: PaymentProviderId;
  amount: number;
  currency?: string;
  idempotencyKey?: string | null;
  actorUid?: string;
}): Promise<{
  paymentId: string;
  providerReference: string;
  status: PaymentStatus;
  ewitySettlementStatus: EwitySettlementStatus;
}> {
  const currency = (params.currency || 'MVR').toUpperCase();
  const provider = getPaymentProvider(params.provider);
  const paymentId = `pay_${params.orderId}`;
  const paymentRef = adminDb.collection('payments').doc(paymentId);
  const orderRef = adminDb.collection('orders').doc(params.orderId);

  const existing = await paymentRef.get();
  if (existing.exists) {
    const d = existing.data() || {};
    return {
      paymentId,
      providerReference: String(d.providerReference || `${params.provider.toUpperCase()}-${params.orderNumber}`),
      status: (d.status as PaymentStatus) || 'pending',
      ewitySettlementStatus: (d.ewitySettlementStatus as EwitySettlementStatus) || 'pending',
    };
  }

  const initResult = await provider.initiatePayment({
    paymentId,
    orderId: params.orderId,
    orderNumber: params.orderNumber,
    userId: params.userId,
    userEmail: params.userEmail,
    amount: params.amount,
    currency,
    idempotencyKey: params.idempotencyKey || null,
  });

  const initialBmlStatus: BmlVerificationStatus =
    params.provider === 'bml' ? 'pending_verification' : 'not_applicable';

  const initialSettlementStatus: EwitySettlementStatus =
    params.provider === 'bank_transfer' ? 'not_applicable' : 'pending';

  const auditEntry: PaymentAuditEntry = {
    action: 'payment.created',
    previousStatus: null,
    newStatus: initResult.status,
    actorUid: params.actorUid || params.userId,
    actorEmail: params.userEmail,
    note:
      params.provider === 'cod'
        ? 'COD payment created in pending (unpaid) state. Awaiting delivery/pickup cash collection.'
        : params.provider === 'bank_transfer'
        ? 'Bank transfer payment record created with attached receipt.'
        : 'BML payment initiated.',
    metadata: { amount: params.amount, currency, provider: params.provider },
    at: new Date().toISOString(),
  };

  const batch = adminDb.batch();
  batch.set(paymentRef, {
    orderId: params.orderId,
    orderNumber: params.orderNumber,
    userId: params.userId,
    userEmail: params.userEmail,
    provider: params.provider,
    providerReference: initResult.providerReference,
    amount: Number(params.amount.toFixed(2)),
    currency,
    status: initResult.status,
    bmlVerificationStatus: initialBmlStatus,
    ewitySettlementStatus: initialSettlementStatus,
    ewityRecorded: false,
    ewityBillId: null,
    ewityPaymentRef: null,
    ewitySettlementAttempts: 0,
    ewitySettlementError: null,
    refundStatus: 'none' as RefundStatus,
    refundedAmount: 0,
    refunds: [],
    collectedBy: null,
    collectedAt: null,
    collectionNote: null,
    environment: initResult.environment,
    idempotencyKey: params.idempotencyKey || null,
    auditHistory: [auditEntry],
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });

  batch.set(
    orderRef,
    {
      paymentId,
      paymentReference: initResult.providerReference,
      paymentStatus: initResult.status,
      ewitySettlementStatus: initialSettlementStatus,
      refundStatus: 'none',
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  await batch.commit();

  return {
    paymentId,
    providerReference: initResult.providerReference || `${params.provider.toUpperCase()}-${params.orderNumber}`,
    status: initResult.status,
    ewitySettlementStatus: initialSettlementStatus,
  };
}

/**
 * Checks whether an order is eligible for Ewity payment recording (`POST /orders/{id}/payment`).
 * Ewity MUST have created the order AND accepted/progressed (or billed) it before payment can be recorded.
 */
export function isOrderEligibleForEwityPayment(orderData: Record<string, unknown>): {
  eligible: boolean;
  reason?: string;
} {
  const ewityOrderId = String(orderData.ewityOrderId || '').trim();
  if (!ewityOrderId) {
    return { eligible: false, reason: 'Order has not been submitted to Ewity POS yet.' };
  }

  const orderStatus = String(orderData.status || '').trim();
  const ewityStatus = String(orderData.ewityStatus || '').trim().toLowerCase();
  if (
    orderStatus === 'Cancelled' ||
    ewityStatus === 'cancelled' ||
    ewityStatus === 'canceled' ||
    ewityStatus === 'rejected' ||
    ewityStatus === 'declined'
  ) {
    return { eligible: false, reason: 'Cannot record payment for a cancelled/rejected Ewity order.' };
  }

  const billId = String(orderData.ewityBillId || '').trim() || extractEwityBillId(orderData);
  if (billId) {
    return { eligible: true };
  }

  // Some Ewity POS orders transition to accepted / on-delivery / completed without
  // returning bill_id on GET /orders/{id}. Allow Ewity's payment endpoint to confirm
  // instead of permanently blocking settled/completed orders locally.
  if (isEwityOrderAcceptedOrProgressed(ewityStatus)) {
    return { eligible: true };
  }

  return {
    eligible: false,
    reason: `Waiting for Ewity POS to accept the order before recording payment (status: ${ewityStatus || 'pending'}).`,
  };
}

/**
 * Safely records a verified/collected payment in Ewity POS (`POST /orders/{id}/payment`).
 *
 * CRITICAL SAFETY GUARANTEES:
 * - Never calls Ewity while order is still pending, cancelled, or rejected.
 * - Refreshes live order status/bill_id from Ewity POS before checking eligibility.
 * - Never double-records: guarded by a Firestore transaction lock (`recording`) and `ewityRecorded: true`.
 * - If payment succeeded before Ewity accepts the order, parks as `awaiting_ewity_settlement`.
 * - Ambiguous 5xx/network errors transition to `needs_manual_review` instead of blind retry
 *   because Ewity's payment recording endpoint is non-idempotent.
 */
export async function recordPaymentInEwity(
  paymentId: string,
  triggeredBy: string = 'system',
  deps?: EwityPaymentDeps
): Promise<{
  settled: boolean;
  skipped?: boolean;
  ewitySettlementStatus: EwitySettlementStatus;
  reason?: string;
  alreadyPaidInEwity?: boolean;
}> {
  const db = deps?.db || adminDb;
  const nowFn = deps?.nowFn || Date.now;
  const maxAttempts = deps?.maxSettlementAttempts ?? getMaxEwitySettlementAttempts();
  const paymentRef = db.collection('payments').doc(paymentId);
  const recordFn = deps?.recordFn || ewityClient.recordOrderPayment.bind(ewityClient);
  const refreshOrderFn =
    deps?.refreshOrderFn || (!deps?.recordFn ? ewityClient.getOrder.bind(ewityClient) : undefined);
  const isConfigured = deps?.isEwityConfiguredFn
    ? deps.isEwityConfiguredFn()
    : getEwityConfigStatus().configured;
  const recordReconciliation = deps?.recordReconciliationFn || recordPaymentReconciliation;
  const writeAudit = deps?.writeAuditLogFn || writePaymentAuditLog;

  // Phase 0: Best-effort live refresh from Ewity POS to inspect authoritative
  // status, bill_id, and whether Ewity already reports this order as paid.
  if (isConfigured && refreshOrderFn) {
    try {
      const paySnap = await paymentRef.get();
      if (paySnap.exists) {
        const payData = paySnap.data() || {};
        const orderId = String(payData.orderId || '').trim();
        const alreadySettled =
          payData.ewityRecorded === true || payData.ewitySettlementStatus === 'settled';
        const lockStartedMs = Number(payData.ewitySettlementLockAtMs || 0);
        const lockActive =
          payData.ewitySettlementStatus === 'recording' &&
          nowFn() - lockStartedMs < SETTLEMENT_LOCK_STALE_MS;
        const blockedByManualReview =
          payData.ewitySettlementStatus === 'needs_manual_review' &&
          !deps?.allowRetryAfterManualReview;

        if (orderId && !alreadySettled && !lockActive && !blockedByManualReview) {
          const orderRef = db.collection('orders').doc(orderId);
          const orderSnap = await orderRef.get();
          if (orderSnap.exists) {
            const orderData = orderSnap.data() || {};
            const ewityOrderId = String(orderData.ewityOrderId || '').trim();
            const existingBillId =
              String(orderData.ewityBillId || '').trim() || extractEwityBillId(orderData);
            const existingStatus = String(orderData.ewityStatus || '').trim();
            if (ewityOrderId) {
              const liveRes = await refreshOrderFn(ewityOrderId);
              const liveData = ((liveRes?.data || liveRes) || {}) as Record<string, unknown>;
              const freshStatusRaw = liveData.status;
              const freshStatus =
                freshStatusRaw !== undefined &&
                freshStatusRaw !== null &&
                String(freshStatusRaw).trim()
                  ? String(freshStatusRaw).trim()
                  : existingStatus;
              const freshBillId = extractEwityBillId(liveData);
              const paymentState = extractEwityPaymentState(
                liveData,
                Number(payData.amount || orderData.total || 0)
              );

              const patch: Record<string, unknown> = {
                ewityLastSyncedAt: FieldValue.serverTimestamp(),
              };
              if (freshStatus && freshStatus !== existingStatus) {
                patch.ewityStatus = freshStatus;
              }
              if (freshBillId && freshBillId !== existingBillId) {
                patch.ewityBillId = freshBillId;
              }
              await orderRef.set(patch, { merge: true });

              // Short-circuit: NEVER call non-idempotent POST /orders/{id}/payment
              // if Ewity POS already reports the order as paid/settled.
              if (paymentState.isPaid) {
                await markOrderPaymentSettledFromEwity(
                  {
                    orderId,
                    ewityOrderId,
                    ewityBillId: freshBillId || existingBillId || null,
                    ewityStatus: freshStatus || existingStatus || null,
                    source: triggeredBy,
                    paidAmount: paymentState.paidAmount,
                  },
                  { db, recordReconciliationFn: recordReconciliation }
                );
                console.log(
                  `[PaymentService] Skipped Ewity payment submission for payment=${paymentId} (order=${orderId}): Ewity POS already reports it paid.`
                );
                return {
                  settled: true,
                  skipped: true,
                  alreadyPaidInEwity: true,
                  ewitySettlementStatus: 'settled',
                  reason: 'Order is already marked paid in Ewity POS; skipped duplicate payment submission.',
                };
              }
            }
          }
        }
      }
    } catch (refreshErr) {
      console.warn(
        '[PaymentService] Live Ewity order refresh before settlement skipped:',
        refreshErr instanceof Error ? refreshErr.message : refreshErr
      );
    }
  }

  // Phase 1: Atomically validate eligibility, retry limits, and acquire the non-idempotent recording lock
  const lockOutcome = await db.runTransaction(async (tx) => {
    const now = nowFn();
    const paySnap = await tx.get(paymentRef);
    if (!paySnap.exists) {
      throw new PaymentValidationError('Payment record not found.', 'PAYMENT_NOT_FOUND', 404);
    }
    const payData = paySnap.data() || {};
    const orderId = String(payData.orderId || '');
    const orderRef = db.collection('orders').doc(orderId);
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      throw new PaymentValidationError('Linked order not found.', 'ORDER_NOT_FOUND', 404);
    }
    const orderData = orderSnap.data() || {};
    const existingHistory = Array.isArray(payData.auditHistory) ? payData.auditHistory : [];
    const currentAttempts = Number(payData.ewitySettlementAttempts || 0);
    const currentSettlementStatus = String(payData.ewitySettlementStatus || 'pending');
    const payStatus = String(payData.status || '');

    if (payData.ewityRecorded === true || currentSettlementStatus === 'settled') {
      return {
        action: 'skip' as const,
        status: 'settled' as EwitySettlementStatus,
        reason: 'Payment already recorded in Ewity.',
      };
    }

    const payableState =
      payStatus === 'successful' || payStatus === 'paid' || payStatus === 'awaiting_ewity_settlement';
    if (!payableState) {
      return {
        action: 'skip' as const,
        status: (currentSettlementStatus as EwitySettlementStatus) || 'pending',
        reason: `Payment status "${payStatus}" is not eligible for Ewity settlement.`,
      };
    }

    // Refuse automatic retries on payments flagged for manual review to avoid duplicate charges
    if (currentSettlementStatus === 'needs_manual_review' && !deps?.allowRetryAfterManualReview) {
      return {
        action: 'skip' as const,
        status: 'needs_manual_review' as EwitySettlementStatus,
        reason: 'Settlement requires manual review in Ewity POS before retrying.',
      };
    }

    // Check active recording lock to prevent duplicate non-idempotent POST /orders/{id}/payment calls
    const lockStartedMs = Number(payData.ewitySettlementLockAtMs || 0);
    if (currentSettlementStatus === 'recording') {
      if (now - lockStartedMs < SETTLEMENT_LOCK_STALE_MS) {
        return {
          action: 'skip' as const,
          status: 'recording' as EwitySettlementStatus,
          reason: 'Ewity settlement is already in progress.',
        };
      }
      if (!deps?.allowRetryAfterManualReview) {
        const staleReason =
          'Previous Ewity payment submission lock expired with an unknown outcome. Verify in Ewity POS before retrying.';
        const entry: PaymentAuditEntry = {
          action: 'ewity.settlement.stale_lock_manual_review',
          previousStatus: payStatus,
          newStatus: 'awaiting_ewity_settlement',
          actorUid: triggeredBy,
          note: staleReason,
          at: new Date(now).toISOString(),
        };
        tx.set(
          paymentRef,
          {
            status: 'awaiting_ewity_settlement',
            ewitySettlementStatus: 'needs_manual_review',
            ewitySettlementError: staleReason,
            ewitySettlementLockAtMs: null,
            auditHistory: [...existingHistory.slice(-49), entry],
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        tx.set(
          orderRef,
          {
            paymentStatus: 'awaiting_ewity_settlement',
            ewitySettlementStatus: 'needs_manual_review',
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        return {
          action: 'manual_review' as const,
          status: 'needs_manual_review' as EwitySettlementStatus,
          reason: staleReason,
          orderId,
          orderNumber: String(payData.orderNumber || orderData.orderNumber || orderId),
          provider: (payData.provider as PaymentProviderId) || 'cod',
          amount: Number(payData.amount || 0),
          currency: String(payData.currency || 'MVR'),
          ewityOrderId: String(orderData.ewityOrderId || ''),
          ewityBillId: String(orderData.ewityBillId || '').trim() || null,
          providerRef: String(payData.providerReference || payData.orderNumber || paymentId),
        };
      }
    }

    // Enforce bounded retry limit for awaiting_ewity_settlement so orders never loop indefinitely
    if (!deps?.allowRetryAfterManualReview && currentAttempts >= maxAttempts) {
      const limitReason = `Reached maximum Ewity settlement retry limit (${currentAttempts}/${maxAttempts}). Moved to manual review.`;
      const entry: PaymentAuditEntry = {
        action: 'ewity.settlement.max_retries_reached',
        previousStatus: payStatus,
        newStatus: 'awaiting_ewity_settlement',
        actorUid: triggeredBy,
        note: limitReason,
        metadata: { attempts: currentAttempts, maxAttempts },
        at: new Date(now).toISOString(),
      };
      tx.set(
        paymentRef,
        {
          status: 'awaiting_ewity_settlement',
          ewitySettlementStatus: 'needs_manual_review',
          ewitySettlementError: limitReason,
          ewitySettlementLockAtMs: null,
          auditHistory: [...existingHistory.slice(-49), entry],
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      tx.set(
        orderRef,
        {
          paymentStatus: 'awaiting_ewity_settlement',
          ewitySettlementStatus: 'needs_manual_review',
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return {
        action: 'manual_review' as const,
        status: 'needs_manual_review' as EwitySettlementStatus,
        reason: limitReason,
        orderId,
        orderNumber: String(payData.orderNumber || orderData.orderNumber || orderId),
        provider: (payData.provider as PaymentProviderId) || 'cod',
        amount: Number(payData.amount || 0),
        currency: String(payData.currency || 'MVR'),
        ewityOrderId: String(orderData.ewityOrderId || ''),
        ewityBillId: String(orderData.ewityBillId || '').trim() || null,
        providerRef: String(payData.providerReference || payData.orderNumber || paymentId),
      };
    }

    const eligibility = isOrderEligibleForEwityPayment(orderData);
    if (!eligibility.eligible) {
      const nextAttempts = currentAttempts + 1;
      const exhausted = !deps?.allowRetryAfterManualReview && nextAttempts >= maxAttempts;
      const nextSettlementStatus: EwitySettlementStatus = exhausted
        ? 'needs_manual_review'
        : 'awaiting_ewity_settlement';
      const nextPayStatus: PaymentStatus =
        payStatus === 'successful' || payStatus === 'paid'
          ? 'awaiting_ewity_settlement'
          : (payStatus as PaymentStatus);
      const noteText = exhausted
        ? `${eligibility.reason || 'Awaiting Ewity order acceptance.'} Reached maximum settlement retries (${nextAttempts}/${maxAttempts}).`
        : eligibility.reason || 'Awaiting Ewity order acceptance and bill generation.';
      const entry: PaymentAuditEntry = {
        action: exhausted ? 'ewity.settlement.max_retries_reached' : 'ewity.settlement.awaiting_bill',
        previousStatus: payStatus,
        newStatus: nextPayStatus,
        actorUid: triggeredBy,
        note: noteText,
        metadata: { attempts: nextAttempts, maxAttempts },
        at: new Date(now).toISOString(),
      };
      tx.set(
        paymentRef,
        {
          status: nextPayStatus,
          ewitySettlementStatus: nextSettlementStatus,
          ewitySettlementAttempts: nextAttempts,
          ewitySettlementError: noteText,
          ewitySettlementLockAtMs: null,
          auditHistory: [...existingHistory.slice(-49), entry],
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      tx.set(
        orderRef,
        {
          paymentStatus: nextPayStatus,
          ewitySettlementStatus: nextSettlementStatus,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      if (exhausted) {
        return {
          action: 'manual_review' as const,
          status: 'needs_manual_review' as EwitySettlementStatus,
          reason: noteText,
          orderId,
          orderNumber: String(payData.orderNumber || orderData.orderNumber || orderId),
          provider: (payData.provider as PaymentProviderId) || 'cod',
          amount: Number(payData.amount || 0),
          currency: String(payData.currency || 'MVR'),
          ewityOrderId: String(orderData.ewityOrderId || ''),
          ewityBillId: String(orderData.ewityBillId || '').trim() || null,
          providerRef: String(payData.providerReference || payData.orderNumber || paymentId),
        };
      }
      return {
        action: 'awaiting' as const,
        status: 'awaiting_ewity_settlement' as EwitySettlementStatus,
        reason: noteText,
      };
    }

    if (!isConfigured) {
      const reason = 'Ewity API credentials are not configured yet; settlement deferred until connected.';
      const entry: PaymentAuditEntry = {
        action: 'ewity.settlement.deferred_unconfigured',
        previousStatus: payStatus,
        newStatus: 'awaiting_ewity_settlement',
        actorUid: triggeredBy,
        note: reason,
        at: new Date(now).toISOString(),
      };
      tx.set(
        paymentRef,
        {
          status: 'awaiting_ewity_settlement',
          ewitySettlementStatus: 'awaiting_ewity_settlement',
          ewityBillId: String(orderData.ewityBillId || ''),
          ewitySettlementError: reason,
          auditHistory: [...existingHistory.slice(-49), entry],
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      tx.set(
        orderRef,
        {
          paymentStatus: 'awaiting_ewity_settlement',
          ewitySettlementStatus: 'awaiting_ewity_settlement',
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return {
        action: 'awaiting' as const,
        status: 'awaiting_ewity_settlement' as EwitySettlementStatus,
        reason,
      };
    }

    const nextAttempts = currentAttempts + 1;
    tx.set(
      paymentRef,
      {
        ewitySettlementStatus: 'recording',
        ewitySettlementLockAtMs: now,
        ewityBillId: String(orderData.ewityBillId || ''),
        ewitySettlementAttempts: nextAttempts,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      action: 'proceed' as const,
      orderId,
      orderNumber: String(payData.orderNumber || orderData.orderNumber || orderId),
      provider: (payData.provider as PaymentProviderId) || 'cod',
      orderRef,
      ewityOrderId: String(orderData.ewityOrderId),
      ewityBillId: String(orderData.ewityBillId || '').trim(),
      ewityStatus: String(orderData.ewityStatus || '').trim(),
      amount: Number(payData.amount || 0),
      currency: String(payData.currency || 'MVR'),
      providerRef: String(payData.providerReference || payData.orderNumber || paymentId),
      previousPayStatus: payStatus,
      attempts: nextAttempts,
      manualRetry: Boolean(deps?.allowRetryAfterManualReview && currentSettlementStatus === 'needs_manual_review'),
    };
  });

  if (lockOutcome.action === 'skip') {
    return {
      settled: lockOutcome.status === 'settled',
      skipped: true,
      ewitySettlementStatus: lockOutcome.status,
      reason: lockOutcome.reason,
    };
  }
  if (lockOutcome.action === 'awaiting') {
    return {
      settled: false,
      ewitySettlementStatus: 'awaiting_ewity_settlement',
      reason: lockOutcome.reason,
    };
  }
  if (lockOutcome.action === 'manual_review') {
    if (!deps?.db || deps?.recordReconciliationFn) {
      await recordReconciliation({
        orderId: lockOutcome.orderId,
        orderNumber: lockOutcome.orderNumber,
        paymentId,
        provider: lockOutcome.provider,
        type: 'ewity_settlement',
        expectedAmount: lockOutcome.amount,
        actualAmount: null,
        currency: lockOutcome.currency,
        status: 'review_required',
        ewityOrderId: lockOutcome.ewityOrderId || null,
        ewityBillId: lockOutcome.ewityBillId,
        reference: lockOutcome.providerRef,
        actorUid: triggeredBy,
        note: lockOutcome.reason,
      }).catch(() => {});
    }
    return {
      settled: false,
      ewitySettlementStatus: 'needs_manual_review',
      reason: lockOutcome.reason,
    };
  }

  // Phase 2: Invoke documented non-idempotent POST /orders/{id}/payment outside transaction
  try {
    await recordFn(lockOutcome.ewityOrderId, {
      amount: lockOutcome.amount,
      ref: lockOutcome.providerRef,
    });

    await db.runTransaction(async (tx) => {
      const latestPaySnap = await tx.get(paymentRef);
      const latestPayData = latestPaySnap.exists ? latestPaySnap.data() || {} : {};
      const latestHistory = Array.isArray(latestPayData.auditHistory)
        ? latestPayData.auditHistory
        : [];
      const settledEntry: PaymentAuditEntry = {
        action: 'ewity.settlement.succeeded',
        previousStatus: lockOutcome.previousPayStatus,
        newStatus: 'successful',
        actorUid: triggeredBy,
        note: lockOutcome.ewityBillId
          ? `Payment recorded in Ewity POS order ${lockOutcome.ewityOrderId} (bill ${lockOutcome.ewityBillId}).`
          : `Payment recorded in Ewity POS order ${lockOutcome.ewityOrderId} (status: ${lockOutcome.ewityStatus || 'accepted'}).`,
        metadata: {
          ewityOrderId: lockOutcome.ewityOrderId,
          ewityBillId: lockOutcome.ewityBillId || null,
          ewityStatus: lockOutcome.ewityStatus || null,
          amount: lockOutcome.amount,
          ref: lockOutcome.providerRef,
          attempt: lockOutcome.attempts,
          ...(lockOutcome.manualRetry ? { manualRetry: true } : {}),
        },
        at: new Date(nowFn()).toISOString(),
      };
      tx.set(
        paymentRef,
        {
          status: 'successful',
          ewityRecorded: true,
          ewitySettlementStatus: 'settled',
          ewityPaymentRef: lockOutcome.providerRef,
          ewitySettlementError: null,
          ewitySettlementLockAtMs: null,
          ewitySettledAt: FieldValue.serverTimestamp(),
          auditHistory: [...latestHistory.slice(-49), settledEntry],
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      tx.set(
        lockOutcome.orderRef,
        {
          paymentStatus: 'successful',
          ewitySettlementStatus: 'settled',
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });

    if (!deps?.db || deps?.writeAuditLogFn) {
      await writeAudit(triggeredBy, null, 'ewity.payment.settled', `payments/${paymentId}`, {
        orderId: lockOutcome.orderId,
        ewityOrderId: lockOutcome.ewityOrderId,
        ewityBillId: lockOutcome.ewityBillId || null,
      }).catch(() => {});
    }

    if (!deps?.db || deps?.recordReconciliationFn) {
      await recordReconciliation({
        orderId: lockOutcome.orderId,
        orderNumber: lockOutcome.orderNumber,
        paymentId,
        provider: lockOutcome.provider,
        type: 'ewity_settlement',
        expectedAmount: lockOutcome.amount,
        actualAmount: lockOutcome.amount,
        currency: lockOutcome.currency,
        status: 'matched',
        ewityOrderId: lockOutcome.ewityOrderId,
        ewityBillId: lockOutcome.ewityBillId || null,
        reference: lockOutcome.providerRef,
        actorUid: triggeredBy,
        note: 'Payment recorded and confirmed in Ewity POS.',
      }).catch(() => {});
    }

    return { settled: true, ewitySettlementStatus: 'settled' };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    // Ambiguous 5xx/408/timeout/network errors MUST NOT be blindly retried because POST /orders/{id}/payment is non-idempotent
    const isAmbiguous =
      err instanceof EwityApiError
        ? err.status >= 500 || err.status === 504 || err.status === 408
        : !(err instanceof EwityConfigError);
    const limitReached = !deps?.allowRetryAfterManualReview && lockOutcome.attempts >= maxAttempts;
    const needsManualReview = isAmbiguous || limitReached;
    const nextSettlementStatus: EwitySettlementStatus = needsManualReview
      ? 'needs_manual_review'
      : 'awaiting_ewity_settlement';

    const noteText = isAmbiguous
      ? `Ambiguous Ewity response (${errMsg}). Verify in Ewity POS before retrying to prevent duplicate payment.`
      : limitReached
        ? `Ewity rejected payment recording (${errMsg}) and reached maximum retry limit (${lockOutcome.attempts}/${maxAttempts}).`
        : `Ewity rejected payment recording: ${errMsg}`;

    await db.runTransaction(async (tx) => {
      const latestPaySnap = await tx.get(paymentRef);
      const latestPayData = latestPaySnap.exists ? latestPaySnap.data() || {} : {};
      // Never downgrade if another path (e.g. webhook) confirmed settlement concurrently
      if (latestPayData.ewityRecorded === true || latestPayData.ewitySettlementStatus === 'settled') {
        return;
      }
      const latestHistory = Array.isArray(latestPayData.auditHistory)
        ? latestPayData.auditHistory
        : [];
      const failEntry: PaymentAuditEntry = {
        action: isAmbiguous
          ? 'ewity.settlement.needs_manual_review'
          : limitReached
            ? 'ewity.settlement.max_retries_reached'
            : 'ewity.settlement.failed',
        previousStatus: lockOutcome.previousPayStatus,
        newStatus: 'awaiting_ewity_settlement',
        actorUid: triggeredBy,
        note: noteText,
        metadata: { attempts: lockOutcome.attempts, maxAttempts },
        at: new Date(nowFn()).toISOString(),
      };
      tx.set(
        paymentRef,
        {
          status: 'awaiting_ewity_settlement',
          ewitySettlementStatus: nextSettlementStatus,
          ewitySettlementError: errMsg,
          ewitySettlementLockAtMs: null,
          auditHistory: [...latestHistory.slice(-49), failEntry],
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      tx.set(
        lockOutcome.orderRef,
        {
          paymentStatus: 'awaiting_ewity_settlement',
          ewitySettlementStatus: nextSettlementStatus,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });

    if (!deps?.db || deps?.recordReconciliationFn) {
      await recordReconciliation({
        orderId: lockOutcome.orderId,
        orderNumber: lockOutcome.orderNumber,
        paymentId,
        provider: lockOutcome.provider,
        type: 'ewity_settlement',
        expectedAmount: lockOutcome.amount,
        actualAmount: null,
        currency: lockOutcome.currency,
        status: needsManualReview ? 'review_required' : 'failed',
        ewityOrderId: lockOutcome.ewityOrderId,
        ewityBillId: lockOutcome.ewityBillId || null,
        reference: lockOutcome.providerRef,
        actorUid: triggeredBy,
        note: noteText,
      }).catch(() => {});
    }

    return {
      settled: false,
      ewitySettlementStatus: nextSettlementStatus,
      reason: errMsg,
    };
  }
}

/**
 * Explicit admin reconciliation action for Cash on Delivery collection.
 * COD payments are NEVER marked paid automatically.
 */
export async function reconcileCodPaymentCollection(params: {
  paymentId: string;
  collectedAmount: number;
  actorUid: string;
  actorEmail: string | null;
  reference?: string | null;
  note?: string | null;
}): Promise<{
  paymentId: string;
  orderId: string;
  status: PaymentStatus;
  ewitySettlementStatus: EwitySettlementStatus;
  settlementReason?: string;
}> {
  const paymentRef = adminDb.collection('payments').doc(params.paymentId);
  const txResult = await adminDb.runTransaction(async (tx) => {
    const paySnap = await tx.get(paymentRef);
    if (!paySnap.exists) {
      throw new PaymentValidationError('Payment record not found.', 'PAYMENT_NOT_FOUND', 404);
    }
    const payData = paySnap.data() || {};
    if (payData.provider !== 'cod') {
      throw new PaymentValidationError(
        'Only Cash on Delivery (COD) payments can be reconciled via cash collection. Unverified BML payments cannot be manually marked successful.',
        'INVALID_PROVIDER_FOR_COD_COLLECTION',
        400
      );
    }

    const currentStatus = String(payData.status || 'pending');
    if (currentStatus === 'cancelled') {
      throw new PaymentValidationError(
        'Cannot collect payment on a cancelled COD order.',
        'PAYMENT_CANCELLED',
        400
      );
    }
    if (currentStatus === 'successful' || currentStatus === 'paid' || currentStatus === 'awaiting_ewity_settlement') {
      throw new PaymentValidationError(
        'This COD payment has already been marked collected.',
        'PAYMENT_ALREADY_COLLECTED',
        409
      );
    }

    const expectedAmount = Number(payData.amount || 0);
    if (
      !Number.isFinite(params.collectedAmount) ||
      Math.abs(params.collectedAmount - expectedAmount) > 0.01
    ) {
      throw new PaymentValidationError(
        `Collected amount (MVR ${params.collectedAmount.toFixed(2)}) must match order amount (MVR ${expectedAmount.toFixed(2)}).`,
        'AMOUNT_MISMATCH',
        400
      );
    }

    const orderId = String(payData.orderId || '');
    const orderRef = adminDb.collection('orders').doc(orderId);
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      throw new PaymentValidationError('Linked order not found.', 'ORDER_NOT_FOUND', 404);
    }
    const orderData = orderSnap.data() || {};
    if (orderData.status === 'Cancelled') {
      throw new PaymentValidationError(
        'Cannot collect payment for a cancelled order.',
        'ORDER_CANCELLED',
        400
      );
    }

    const collectedAt = new Date().toISOString();
    const cleanRef = params.reference ? params.reference.trim().slice(0, 120) : null;
    const cleanNote = params.note ? params.note.trim().slice(0, 500) : null;
    const existingHistory = Array.isArray(payData.auditHistory) ? payData.auditHistory : [];

    const entry: PaymentAuditEntry = {
      action: 'cod.collected',
      previousStatus: currentStatus,
      newStatus: 'successful',
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      note: cleanNote || 'Cash payment collected and reconciled by admin.',
      metadata: {
        collectedAmount: Number(params.collectedAmount.toFixed(2)),
        reference: cleanRef,
      },
      at: collectedAt,
    };

    tx.set(
      paymentRef,
      {
        status: 'successful',
        providerReference: cleanRef || payData.providerReference,
        collectedBy: params.actorEmail || params.actorUid,
        collectedAt,
        collectionNote: cleanNote,
        auditHistory: [...existingHistory.slice(-49), entry],
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    tx.set(
      orderRef,
      {
        paymentStatus: 'successful',
        paymentReference: cleanRef || payData.providerReference,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      orderId,
      orderNumber: String(payData.orderNumber || orderData.orderNumber || orderId),
      currency: String(payData.currency || 'MVR'),
      reference: cleanRef || String(payData.providerReference || ''),
    };
  });

  if (txResult.reference) {
    await claimOrGetUniqueConstraint({
      scope: 'payment_ref',
      value: `cod:${txResult.reference}`,
      targetCollection: 'payments',
      targetId: params.paymentId,
      allowExistingConflict: true,
    }).catch(() => {});
  }

  await writePaymentAuditLog(
    params.actorUid,
    params.actorEmail,
    'payment.cod.collected',
    `payments/${params.paymentId}`,
    { orderId: txResult.orderId, collectedAmount: params.collectedAmount }
  );

  await recordPaymentReconciliation({
    orderId: txResult.orderId,
    orderNumber: txResult.orderNumber,
    paymentId: params.paymentId,
    provider: 'cod',
    type: 'cod_collection',
    expectedAmount: params.collectedAmount,
    actualAmount: params.collectedAmount,
    currency: txResult.currency,
    status: 'matched',
    reference: txResult.reference || null,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    note: params.note || 'Cash payment collected and reconciled by admin.',
  });

  // Immediately attempt Ewity settlement ONLY if Ewity order is accepted & billed.
  // In proxy mode, delegate over OIDC to ewity-sync so nalaluxe holds no Ewity credentials.
  // If Ewity has not accepted/billed yet or ewity-sync is unreachable, keep COD collected safely as awaiting_ewity_settlement.
  const settlement = isEwityProxyMode()
    ? await ewitySyncProxyClient
        .settlePayment(
          params.paymentId,
          {},
          { uid: params.actorUid, email: params.actorEmail }
        )
        .then((res) => ({
          settled: Boolean(res.settled),
          ewitySettlementStatus: String(
            res.ewitySettlementStatus || 'awaiting_ewity_settlement'
          ) as EwitySettlementStatus,
          reason:
            typeof res.reason === 'string'
              ? redactSensitiveText(res.reason)
              : undefined,
        }))
        .catch((err) => ({
          settled: false,
          ewitySettlementStatus: 'awaiting_ewity_settlement' as EwitySettlementStatus,
          reason: redactSensitiveText(
            err instanceof Error
              ? err.message
              : 'ewity-sync is temporarily unavailable; settlement will retry.'
          ),
        }))
    : await recordPaymentInEwity(params.paymentId, params.actorUid);

  return {
    paymentId: params.paymentId,
    orderId: txResult.orderId,
    status: settlement.settled ? 'successful' : 'awaiting_ewity_settlement',
    ewitySettlementStatus: settlement.ewitySettlementStatus,
    settlementReason: settlement.reason,
  };
}

/**
 * Handles payment state cleanly when an order is cancelled.
 * - Unpaid COD / pending orders transition to `cancelled`.
 * - Already successful BML payments are NEVER silently discarded — flagged for refund review.
 */
export async function handleOrderCancelledPayment(
  orderId: string,
  actorUid: string,
  actorEmail: string | null = null,
  reason?: string | null
): Promise<{ handled: boolean; status?: PaymentStatus; refundReviewRequired?: boolean }> {
  const paymentId = `pay_${orderId}`;
  const paymentRef = adminDb.collection('payments').doc(paymentId);
  const orderRef = adminDb.collection('orders').doc(orderId);

  const outcome = await adminDb.runTransaction(async (tx) => {
    const paySnap = await tx.get(paymentRef);
    if (!paySnap.exists) {
      return { handled: false };
    }
    const payData = paySnap.data() || {};
    const currentStatus = String(payData.status || 'pending');
    const existingHistory = Array.isArray(payData.auditHistory) ? payData.auditHistory : [];

    const alreadyPaid =
      currentStatus === 'successful' ||
      currentStatus === 'paid' ||
      currentStatus === 'awaiting_ewity_settlement';

    if (alreadyPaid && payData.provider === 'bml') {
      const entry: PaymentAuditEntry = {
        action: 'order.cancelled_paid_bml_review',
        previousStatus: currentStatus,
        newStatus: currentStatus,
        actorUid,
        actorEmail,
        note:
          reason ||
          'Order was cancelled after a verified BML payment. Payment preserved and flagged for official refund review.',
        at: new Date().toISOString(),
      };
      tx.set(
        paymentRef,
        {
          refundStatus: 'review_required',
          auditHistory: [...existingHistory.slice(-49), entry],
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      tx.set(
        orderRef,
        {
          refundStatus: 'review_required',
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return {
        handled: true,
        status: currentStatus as PaymentStatus,
        refundReviewRequired: true,
        orderNumber: String(payData.orderNumber || orderId),
        provider: (payData.provider as 'cod' | 'bml' | 'bank_transfer') || 'bml',
        amount: Number(payData.amount || 0),
        currency: String(payData.currency || 'MVR'),
        reference: (payData.providerReference as string) || null,
      };
    }

    if (currentStatus === 'cancelled' || currentStatus === 'refunded') {
      return { handled: true, status: currentStatus as PaymentStatus, refundReviewRequired: false };
    }

    const entry: PaymentAuditEntry = {
      action: 'payment.cancelled',
      previousStatus: currentStatus,
      newStatus: 'cancelled',
      actorUid,
      actorEmail,
      note: reason || 'Payment cancelled because the order was cancelled.',
      at: new Date().toISOString(),
    };

    tx.set(
      paymentRef,
      {
        status: 'cancelled',
        ewitySettlementStatus: 'not_applicable',
        auditHistory: [...existingHistory.slice(-49), entry],
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    tx.set(
      orderRef,
      {
        paymentStatus: 'cancelled',
        ewitySettlementStatus: 'not_applicable',
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return { handled: true, status: 'cancelled' as PaymentStatus, refundReviewRequired: false };
  });

  if (outcome.handled) {
    await writePaymentAuditLog(
      actorUid,
      actorEmail,
      outcome.refundReviewRequired ? 'payment.bml.refund_review_required' : 'payment.cancelled',
      `payments/${paymentId}`,
      { orderId, reason: reason || null }
    );

    if (outcome.refundReviewRequired) {
      await recordPaymentReconciliation({
        orderId,
        orderNumber: outcome.orderNumber || orderId,
        paymentId,
        provider: outcome.provider || 'bml',
        type: 'refund_review',
        expectedAmount: outcome.amount || 0,
        actualAmount: outcome.amount || 0,
        currency: outcome.currency || 'MVR',
        status: 'review_required',
        reference: outcome.reference || null,
        actorUid,
        actorEmail,
        note:
          reason ||
          'Order was cancelled after a verified BML payment. Payment preserved and flagged for official refund review.',
      });
    }
  }

  return {
    handled: outcome.handled,
    status: outcome.status,
    refundReviewRequired: outcome.refundReviewRequired,
  };
}

/**
 * Marks an order's existing payment record as settled when Ewity POS itself
 * already reports the order as paid/settled. Never creates duplicate payment records
 * and never calls non-idempotent POST /orders/{id}/payment.
 */
export async function markOrderPaymentSettledFromEwity(
  params: {
    orderId: string;
    ewityOrderId: string;
    ewityBillId?: string | null;
    ewityStatus?: string | null;
    source: string;
    paidAmount?: number | null;
  },
  deps?: {
    db?: typeof adminDb;
    recordReconciliationFn?: typeof recordPaymentReconciliation;
  }
): Promise<{ updated: boolean; skipped?: boolean; paymentId?: string }> {
  const db = deps?.db || adminDb;
  const recordReconciliation = deps?.recordReconciliationFn || recordPaymentReconciliation;
  const orderRef = db.collection('orders').doc(params.orderId);
  const outcome = await db.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      return { updated: false as const, skipped: true };
    }
    const orderData = orderSnap.data() || {};
    const paymentId = String(orderData.paymentId || `pay_${params.orderId}`).trim();
    const paymentRef = db.collection('payments').doc(paymentId);
    const paySnap = await tx.get(paymentRef);

    const billId = params.ewityBillId ? String(params.ewityBillId).trim() : null;
    const orderPatch: Record<string, unknown> = {
      paymentStatus: 'successful',
      ewitySettlementStatus: 'settled',
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (billId) orderPatch.ewityBillId = billId;

    if (!paySnap.exists) {
      // Do NOT create a duplicate/orphan payment record if none exists.
      tx.set(orderRef, orderPatch, { merge: true });
      return { updated: true as const, paymentId, created: false, orderData };
    }

    const payData = paySnap.data() || {};
    const payStatus = String(payData.status || '');
    if (payStatus === 'cancelled' || payStatus === 'refunded' || payStatus === 'partially_refunded') {
      return { updated: false as const, skipped: true };
    }

    if (
      payData.ewityRecorded === true &&
      payData.ewitySettlementStatus === 'settled' &&
      (!billId || String(payData.ewityBillId || '').trim() === billId)
    ) {
      return { updated: false as const, skipped: true };
    }

    const existingHistory = Array.isArray(payData.auditHistory) ? payData.auditHistory : [];
    const entry: PaymentAuditEntry = {
      action: 'ewity.settlement.confirmed_from_pos',
      previousStatus: payStatus,
      newStatus: 'successful',
      actorUid: params.source,
      note: billId
        ? `Confirmed paid in Ewity POS order ${params.ewityOrderId} (bill ${billId}).`
        : `Confirmed paid in Ewity POS order ${params.ewityOrderId} (status: ${params.ewityStatus || 'completed'}).`,
      metadata: {
        ewityOrderId: params.ewityOrderId,
        ewityBillId: billId,
        ewityStatus: params.ewityStatus || null,
        paidAmount: params.paidAmount ?? null,
      },
      at: new Date().toISOString(),
    };

    const payPatch: Record<string, unknown> = {
      status: 'successful',
      ewityRecorded: true,
      ewitySettlementStatus: 'settled',
      ewitySettlementError: null,
      ewitySettlementLockAtMs: null,
      ewitySettledAt: FieldValue.serverTimestamp(),
      auditHistory: [...existingHistory.slice(-49), entry],
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (billId) payPatch.ewityBillId = billId;

    tx.set(paymentRef, payPatch, { merge: true });
    tx.set(orderRef, orderPatch, { merge: true });

    return {
      updated: true as const,
      paymentId,
      orderNumber: String(payData.orderNumber || orderData.orderNumber || params.orderId),
      provider: (payData.provider as PaymentProviderId) || 'cod',
      amount: Number(payData.amount || orderData.total || 0),
      currency: String(payData.currency || orderData.currency || 'MVR'),
      reference: String(payData.providerReference || payData.orderNumber || paymentId),
      created: false,
    };
  });

  if (
    outcome.updated &&
    'orderNumber' in outcome &&
    outcome.orderNumber &&
    (!deps?.db || deps?.recordReconciliationFn)
  ) {
    await recordReconciliation({
      orderId: params.orderId,
      orderNumber: outcome.orderNumber,
      paymentId: outcome.paymentId!,
      provider: outcome.provider,
      type: 'ewity_settlement',
      expectedAmount: outcome.amount,
      actualAmount: params.paidAmount ?? outcome.amount,
      currency: outcome.currency,
      status: 'matched',
      ewityOrderId: params.ewityOrderId,
      ewityBillId: params.ewityBillId || null,
      reference: outcome.reference,
      actorUid: params.source,
      note: 'Settlement synced from authoritative Ewity POS order state (already marked paid).',
    }).catch(() => {});
  }

  return {
    updated: outcome.updated,
    skipped: 'skipped' in outcome ? outcome.skipped : false,
    paymentId: 'paymentId' in outcome ? outcome.paymentId : undefined,
  };
}

/**
 * Retries Ewity settlement for verified/collected payments waiting on Ewity order acceptance/billing.
 */
export async function reconcileAwaitingEwityPayments(
  specificOrderId?: string,
  deps?: EwityPaymentDeps
): Promise<{ checked: number; settled: number; manualReview: number }> {
  const isConfigured = deps?.isEwityConfiguredFn
    ? deps.isEwityConfiguredFn()
    : getEwityConfigStatus().configured;
  if (!isConfigured) {
    return { checked: 0, settled: 0, manualReview: 0 };
  }

  const db = deps?.db || adminDb;
  const snap = specificOrderId
    ? await db
        .collection('payments')
        .where('orderId', '==', specificOrderId)
        .where('ewitySettlementStatus', '==', 'awaiting_ewity_settlement')
        .limit(5)
        .get()
    : await db
        .collection('payments')
        .where('ewitySettlementStatus', '==', 'awaiting_ewity_settlement')
        .limit(20)
        .get();

  let checked = 0;
  let settled = 0;
  let manualReview = 0;
  for (const doc of snap.docs) {
    checked += 1;
    const res = await recordPaymentInEwity(doc.id, 'ewity_reconciler', deps);
    if (res.settled) settled += 1;
    if (res.ewitySettlementStatus === 'needs_manual_review') manualReview += 1;
  }

  return { checked, settled, manualReview };
}

export async function initiateOrderPaymentForUser(params: {
  orderId: string;
  userId: string;
  userEmail: string | null;
  isAdmin: boolean;
  providerId?: PaymentProviderId;
  returnUrl?: string | null;
  cancelUrl?: string | null;
}) {
  const orderSnap = await adminDb.collection('orders').doc(params.orderId).get();
  if (!orderSnap.exists) {
    throw new PaymentValidationError('Order not found.', 'ORDER_NOT_FOUND', 404);
  }
  const order = orderSnap.data() || {};
  if (!params.isAdmin && order.userId !== params.userId) {
    throw new PaymentValidationError('Not authorized for this order.', 'FORBIDDEN', 403);
  }

  const method = (params.providerId || order.paymentMethod || 'cod') as PaymentProviderId;
  await assertPaymentMethodAllowedForCheckout(method);

  const paymentId = String(order.paymentId || `pay_${params.orderId}`);
  const provider = getPaymentProvider(method);
  const result = await provider.initiatePayment({
    paymentId,
    orderId: params.orderId,
    orderNumber: String(order.orderNumber || `NL-${params.orderId.slice(-6).toUpperCase()}`),
    userId: String(order.userId),
    userEmail: (order.userEmail as string) || params.userEmail,
    amount: Number(order.total || 0),
    currency: String(order.currency || 'MVR'),
    returnUrl: params.returnUrl || null,
    cancelUrl: params.cancelUrl || null,
  });

  return result;
}

export async function verifyOrderPaymentForUser(params: {
  orderId: string;
  userId: string;
  isAdmin: boolean;
  providerReference?: string | null;
  payload?: Record<string, unknown> | null;
}) {
  const orderSnap = await adminDb.collection('orders').doc(params.orderId).get();
  if (!orderSnap.exists) {
    throw new PaymentValidationError('Order not found.', 'ORDER_NOT_FOUND', 404);
  }
  const order = orderSnap.data() || {};
  if (!params.isAdmin && order.userId !== params.userId) {
    throw new PaymentValidationError('Not authorized for this order.', 'FORBIDDEN', 403);
  }

  const paymentId = String(order.paymentId || `pay_${params.orderId}`);
  const method = (order.paymentMethod || 'cod') as PaymentProviderId;
  const provider = getPaymentProvider(method);

  return provider.verifyPayment({
    paymentId,
    orderId: params.orderId,
    orderNumber: String(order.orderNumber || `NL-${params.orderId.slice(-6).toUpperCase()}`),
    expectedAmount: Number(order.total || 0),
    expectedCurrency: String(order.currency || 'MVR'),
    providerReference: params.providerReference || (order.paymentReference as string) || null,
    payload: params.payload || null,
  });
}

export async function getPaymentStatusForUser(params: {
  paymentId: string;
  userId: string;
  isAdmin: boolean;
}) {
  const snap = await adminDb.collection('payments').doc(params.paymentId).get();
  if (!snap.exists) {
    throw new PaymentValidationError('Payment not found.', 'PAYMENT_NOT_FOUND', 404);
  }
  const d = snap.data() || {};
  if (!params.isAdmin && d.userId !== params.userId) {
    throw new PaymentValidationError('Not authorized to view this payment.', 'FORBIDDEN', 403);
  }

  return {
    id: snap.id,
    orderId: d.orderId,
    orderNumber: d.orderNumber,
    provider: d.provider,
    providerReference: d.providerReference || null,
    amount: Number(d.amount || 0),
    currency: d.currency || 'MVR',
    status: d.status,
    bmlVerificationStatus: d.bmlVerificationStatus || 'not_applicable',
    ewitySettlementStatus: d.ewitySettlementStatus || 'pending',
    refundStatus: d.refundStatus || 'none',
    updatedAt: d.updatedAt?.toDate ? d.updatedAt.toDate().toISOString() : null,
  };
}

/**
 * Deduplicated, signature-verified inbound BML webhook processor.
 */
export async function processBmlWebhookEvent(
  rawBody: Buffer,
  headers: Record<string, string | undefined>,
  payload: Record<string, unknown>
) {
  const webhookResult = await bmlPaymentProvider.handleWebhook({
    rawBody,
    headers,
    payload,
  });

  const digest = crypto.createHash('sha256').update(rawBody).digest('hex');
  const eventId = `bml_${(webhookResult.deliveryId || digest).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 100)}`;
  const eventRef = adminDb.collection('webhook_events').doc(eventId);

  const alreadySeen = await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(eventRef);
    if (snap.exists) return true;
    tx.set(eventRef, {
      provider: 'bml',
      eventType: webhookResult.eventType,
      signatureVerified: true,
      processingStatus: 'received',
      attempts: 1,
      receivedAt: FieldValue.serverTimestamp(),
    });
    return false;
  });

  if (alreadySeen) {
    return { duplicate: true, eventId };
  }

  await eventRef.set(
    { processingStatus: 'processed', processedAt: FieldValue.serverTimestamp() },
    { merge: true }
  );

  return { duplicate: false, eventId, result: webhookResult };
}

export async function refundOrderPayment(params: {
  paymentId: string;
  amount: number;
  reason?: string | null;
  actorUid: string;
  actorEmail: string | null;
}) {
  const paySnap = await adminDb.collection('payments').doc(params.paymentId).get();
  if (!paySnap.exists) {
    throw new PaymentValidationError('Payment record not found.', 'PAYMENT_NOT_FOUND', 404);
  }
  const d = paySnap.data() || {};
  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    throw new PaymentValidationError('Refund amount must be greater than zero.');
  }
  const maxRefundable = Number(d.amount || 0) - Number(d.refundedAmount || 0);
  if (params.amount > maxRefundable + 0.001) {
    throw new PaymentValidationError(
      `Refund amount exceeds remaining refundable balance (MVR ${Math.max(0, maxRefundable).toFixed(2)}).`
    );
  }

  const provider = getPaymentProvider(d.provider as PaymentProviderId);
  const result = await provider.refundPayment({
    paymentId: params.paymentId,
    orderId: String(d.orderId || ''),
    providerReference: (d.providerReference as string) || null,
    amount: params.amount,
    currency: String(d.currency || 'MVR'),
    reason: params.reason || null,
    requestedBy: params.actorUid,
  });

  if (!result) {
    throw new PaymentUnsupportedError('Refund is not supported by this provider.');
  }

  await writePaymentAuditLog(
    params.actorUid,
    params.actorEmail,
    'payment.refund.requested',
    `payments/${params.paymentId}`,
    { amount: params.amount, status: result.status }
  );

  return result;
}

export async function getAdminPaymentsDashboard() {
  const [configs, paymentsSnap] = await Promise.all([
    getAllProviderConfigStatuses(),
    adminDb.collection('payments').orderBy('createdAt', 'desc').limit(150).get(),
  ]);

  const payments = paymentsSnap.docs.map((doc) => {
    const d = doc.data() || {};
    return {
      id: doc.id,
      orderId: d.orderId,
      orderNumber: d.orderNumber || `NL-${String(d.orderId || '').slice(-6).toUpperCase()}`,
      userId: d.userId,
      userEmail: d.userEmail || null,
      provider: d.provider,
      providerReference: d.providerReference || null,
      amount: Number(d.amount || 0),
      currency: d.currency || 'MVR',
      status: d.status || 'pending',
      bmlVerificationStatus: d.bmlVerificationStatus || 'not_applicable',
      ewitySettlementStatus: d.ewitySettlementStatus || 'pending',
      ewityRecorded: Boolean(d.ewityRecorded),
      ewityBillId: d.ewityBillId || null,
      ewityPaymentRef: d.ewityPaymentRef || null,
      ewitySettlementAttempts: Number(d.ewitySettlementAttempts || 0),
      ewitySettlementError: d.ewitySettlementError || null,
      refundStatus: d.refundStatus || 'none',
      refundedAmount: Number(d.refundedAmount || 0),
      refunds: Array.isArray(d.refunds) ? d.refunds : [],
      collectedBy: d.collectedBy || null,
      collectedAt: d.collectedAt || null,
      collectionNote: d.collectionNote || null,
      environment: d.environment || null,
      auditHistory: Array.isArray(d.auditHistory) ? d.auditHistory : [],
      createdAt: d.createdAt?.toDate ? d.createdAt.toDate().toISOString() : null,
      updatedAt: d.updatedAt?.toDate ? d.updatedAt.toDate().toISOString() : null,
    };
  });

  const summary = {
    totalCount: payments.length,
    unpaidCodCount: payments.filter((p) => p.provider === 'cod' && p.status === 'pending').length,
    unpaidCodAmount: payments
      .filter((p) => p.provider === 'cod' && p.status === 'pending')
      .reduce((acc, p) => acc + p.amount, 0),
    collectedCodCount: payments.filter(
      (p) =>
        p.provider === 'cod' &&
        (p.status === 'successful' || p.status === 'paid' || p.status === 'awaiting_ewity_settlement')
    ).length,
    awaitingEwitySettlementCount: payments.filter(
      (p) =>
        p.ewitySettlementStatus === 'awaiting_ewity_settlement' ||
        p.ewitySettlementStatus === 'needs_manual_review'
    ).length,
    refundReviewCount: payments.filter((p) => p.refundStatus === 'review_required').length,
  };

  return { configs, payments, summary };
}
