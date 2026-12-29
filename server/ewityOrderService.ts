import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.js';
import {
  EwityApiError,
  EwityConfigError,
  EwityCreateOrderRequest,
  EwityOrderLineInput,
  ewityClient,
  extractEwityBillId,
  extractEwityPaymentState,
  getEwityConfigStatus,
  isEwityOrderAcceptedOrProgressed,
} from './ewityClient.js';
import { getEffectiveOnlineLocationId } from './ewityCatalogueSyncService.js';
import { EwitySyncMode, getEwitySyncMode } from './ewitySyncProxyClient.js';
import {
  escapeMarkdownV2,
  sendServerTelegramMessage,
} from './telegramServerService.js';
import {
  handleOrderCancelledPayment,
  markOrderPaymentSettledFromEwity,
  reconcileAwaitingEwityPayments,
} from './payments/paymentService.js';
import { claimOrGetUniqueConstraint } from './db/uniqueConstraints.js';
import { escapeHtml, stripHeaderNewlines } from './validation.js';
import {
  evaluateProductAvailability,
  evaluateVariantAvailability,
  parseExplicitBoolean,
} from '../shared/productAvailability.js';

export type WebsiteOrderStatus = 'Processing' | 'Shipped' | 'Delivered' | 'Cancelled';

export interface ValidateCartItemInput {
  productId: string;
  quantity: number;
  expectedPrice?: number | null;
  variant?: Record<string, unknown> | null;
}

export interface CartValidationLineOutput {
  productId: string;
  variantId: string | null;
  name: string;
  quantity: number;
  expectedPrice: number | null;
  currentPrice: number;
  priceChanged: boolean;
  available: boolean;
  error: string | null;
}

export interface CartValidationOutput {
  ok: boolean;
  source: 'ewity' | 'firestore';
  ewityConfigured: boolean;
  blocking: boolean;
  subtotal: number;
  taxTotal: number | null;
  total: number;
  errors: string[];
  lines: CartValidationLineOutput[];
}

export interface EwityOrderSyncResult {
  orderId: string;
  syncStatus:
    | 'not_configured'
    | 'submitting'
    | 'synced'
    | 'pending_retry'
    | 'needs_manual_review'
    | 'failed';
  ewityOrderId: string | null;
  ewityOrderNumber: string | null;
  ewityStatus: string | null;
  ewityBillId?: string | null;
  ewityPaid?: boolean;
  changed?: boolean;
  regressed?: boolean;
  websiteStatus?: WebsiteOrderStatus;
  error?: string | null;
}

const SUBMIT_LOCK_STALE_MS = 2 * 60 * 1000;

function normalizeEwityStatusKey(ewityStatus: string | null | undefined): string {
  return (ewityStatus || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

export function getWebsiteStatusRank(status: WebsiteOrderStatus | string | null | undefined): number {
  switch (status) {
    case 'Processing':
      return 1;
    case 'Shipped':
      return 2;
    case 'Delivered':
      return 3;
    case 'Cancelled':
      return 4;
    default:
      return 1;
  }
}

export function getEwityStatusRank(ewityStatus: string | null | undefined): number {
  const s = normalizeEwityStatusKey(ewityStatus);
  if (!s || s === 'pending') return 10;
  if (s === 'acknowledged') return 15;
  if (s === 'accepted') return 20;
  if (s === 'preparing' || s === 'in_preparation') return 25;
  if (s === 'ready' || s === 'ready_for_pickup') return 30;
  if (s === 'dispatched' || s === 'shipped' || s === 'on_delivery' || s === 'out_for_delivery') {
    return 40;
  }
  if (s === 'completed' || s === 'delivered' || s === 'review_requested') return 50;
  if (s === 'cancelled' || s === 'canceled' || s === 'rejected' || s === 'declined') return 90;
  return 10;
}

export function isTerminalWebsiteStatus(status: WebsiteOrderStatus | string | null | undefined): boolean {
  return status === 'Delivered' || status === 'Cancelled';
}

export function isTerminalEwityStatus(ewityStatus: string | null | undefined): boolean {
  const rank = getEwityStatusRank(ewityStatus);
  return rank === 50 || rank === 90;
}

/**
 * Evaluates whether transitioning an order from its current (website, ewity) status
 * to a candidate (website, ewity) status is strictly forward-only / non-regressive.
 */
export function evaluateOrderStatusTransition(params: {
  previousWebsiteStatus: WebsiteOrderStatus;
  previousEwityStatus: string | null;
  nextWebsiteStatus: WebsiteOrderStatus;
  nextEwityStatus: string;
}): {
  allowed: boolean;
  regressed: boolean;
  effectiveWebsiteStatus: WebsiteOrderStatus;
  effectiveEwityStatus: string;
} {
  const prevWeb = params.previousWebsiteStatus;
  const nextWeb = params.nextWebsiteStatus;
  const prevEw = params.previousEwityStatus;
  const nextEw = params.nextEwityStatus;

  const prevWebRank = getWebsiteStatusRank(prevWeb);
  const nextWebRank = getWebsiteStatusRank(nextWeb);
  const prevEwRank = prevEw ? getEwityStatusRank(prevEw) : 0;
  const nextEwRank = getEwityStatusRank(nextEw);

  // Never move out of terminal website states (Delivered <-> Cancelled or backwards)
  if (isTerminalWebsiteStatus(prevWeb) && nextWeb !== prevWeb) {
    return {
      allowed: false,
      regressed: true,
      effectiveWebsiteStatus: prevWeb,
      effectiveEwityStatus: prevEw || nextEw,
    };
  }

  // Never regress website status (e.g., Shipped -> Processing)
  if (nextWebRank < prevWebRank) {
    return {
      allowed: false,
      regressed: true,
      effectiveWebsiteStatus: prevWeb,
      effectiveEwityStatus: prevEw || nextEw,
    };
  }

  // Never move out of terminal Ewity states (e.g., completed -> accepted, cancelled -> completed)
  if (prevEw && isTerminalEwityStatus(prevEw) && nextEwRank !== prevEwRank) {
    return {
      allowed: false,
      regressed: true,
      effectiveWebsiteStatus: prevWeb,
      effectiveEwityStatus: prevEw,
    };
  }

  // Never regress Ewity status rank (e.g., on_delivery -> accepted, accepted -> pending)
  if (prevEw && nextEwRank < prevEwRank) {
    return {
      allowed: false,
      regressed: true,
      effectiveWebsiteStatus: prevWeb,
      effectiveEwityStatus: prevEw,
    };
  }

  return {
    allowed: true,
    regressed: false,
    effectiveWebsiteStatus: nextWeb,
    effectiveEwityStatus: nextEw,
  };
}

export function isAmbiguousOrderCreationError(err: unknown): boolean {
  if (err instanceof EwityConfigError) return false;
  if (err instanceof EwityApiError) {
    // 429 means rate-limited before acceptance; other 4xx (except 408 timeout) mean rejected.
    if (err.status === 408) return true;
    return err.status >= 500;
  }
  // Network/socket/abort errors where upstream acceptance is unknown are always ambiguous.
  return true;
}

export interface SubmitOrderDeps {
  db?: typeof adminDb;
  createOrderFn?: typeof ewityClient.createOrder;
  getEffectiveLocationIdFn?: () => Promise<string>;
  nowFn?: () => number;
  allowRetryAfterManualReview?: boolean;
  skipConfigCheck?: boolean;
}

export interface ApplyOrderStatusDeps {
  db?: typeof adminDb;
  skipSideEffects?: boolean;
}

export interface ReconcileOrdersDeps {
  db?: typeof adminDb;
  assertLeaseOwned?: () => void;
  submitOrderFn?: (orderId: string, triggeredBy: string) => Promise<EwityOrderSyncResult>;
  syncOrderFn?: (orderId: string, triggeredBy: string) => Promise<EwityOrderSyncResult>;
  getEffectiveLocationIdFn?: () => Promise<string>;
  skipConfigCheck?: boolean;
}

function toStringOrNull(val: unknown): string | null {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s.length > 0 ? s : null;
}

function formatErrorEntry(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message?: unknown }).message || 'Validation error');
  }
  return 'Validation error';
}

/**
 * Maps raw Ewity order status values to the existing NalaLuxe website order statuses.
 * Raw Ewity statuses are always stored verbatim in `ewityStatus`; no Ewity statuses are invented.
 */
export function mapEwityStatusToWebsiteStatus(
  ewityStatus: string | null | undefined
): WebsiteOrderStatus {
  const normalized = (ewityStatus || '').trim().toLowerCase().replace(/[\s-]+/g, '_');

  if (
    normalized === 'cancelled' ||
    normalized === 'canceled' ||
    normalized === 'rejected' ||
    normalized === 'declined'
  ) {
    return 'Cancelled';
  }

  if (normalized === 'completed' || normalized === 'delivered') {
    return 'Delivered';
  }

  if (
    normalized === 'on_delivery' ||
    normalized === 'out_for_delivery' ||
    normalized === 'dispatched' ||
    normalized === 'shipped' ||
    normalized === 'ready_for_pickup' ||
    normalized === 'ready'
  ) {
    return 'Shipped';
  }

  // pending, acknowledged, accepted, preparing, review_requested, etc.
  return 'Processing';
}

async function sendStatusNotificationIfConfigured(
  orderId: string,
  orderData: Record<string, unknown>,
  ewityStatus: string,
  websiteStatus: WebsiteOrderStatus
) {
  const orderNumber =
    toStringOrNull(orderData.orderNumber) || `NL-${orderId.slice(-6).toUpperCase()}`;
  const ewityRef = toStringOrNull(orderData.ewityOrderNumber) || toStringOrNull(orderData.ewityOrderId);
  const telegramChatId = toStringOrNull(orderData.telegramChatId);

  if (telegramChatId) {
    const label = ewityStatus.replace(/[_-]+/g, ' ');
    const prettyLabel = label.charAt(0).toUpperCase() + label.slice(1);
    const lines = [
      `*Order Status Update*`,
      `Order: \\#${escapeMarkdownV2(orderNumber)}`,
      ewityRef ? `POS Ref: ${escapeMarkdownV2(ewityRef)}` : null,
      `Status: ${escapeMarkdownV2(prettyLabel)} \\(${escapeMarkdownV2(websiteStatus)}\\)`,
    ].filter(Boolean);

    await sendServerTelegramMessage(lines.join('\n'), telegramChatId).catch((err) => {
      console.warn(
        '[EwityOrderService] Failed to send Telegram status update:',
        err instanceof Error ? err.message : err
      );
    });
  }

  // Reuse existing SMTP configuration if enabled and order transitions to Shipped or Cancelled/Delivered
  const recipientEmail = toStringOrNull(orderData.userEmail);
  if (!recipientEmail || !recipientEmail.includes('@')) return;

  try {
    const settingsSnap = await adminDb.doc('settings/email').get();
    if (!settingsSnap.exists) return;
    const settings = settingsSnap.data() || {};
    if (!settings.smtpHost || !settings.smtpUser || !settings.smtpPass) return;

    const shouldSend =
      (websiteStatus === 'Shipped' && settings.shippingUpdateEnabled) ||
      websiteStatus === 'Cancelled' ||
      websiteStatus === 'Delivered';

    if (!shouldSend) return;

    const nodemailer = (await import('nodemailer')).default;
    const transporter = nodemailer.createTransport({
      host: settings.smtpHost,
      port: Number(settings.smtpPort) || 587,
      secure: Number(settings.smtpPort) === 465,
      auth: {
        user: settings.smtpUser,
        pass: settings.smtpPass,
      },
    });

    const prettyStatus = ewityStatus.replace(/[_-]+/g, ' ');
    const safeOrderNumber = escapeHtml(orderNumber);
    const safeEwityRef = ewityRef ? escapeHtml(ewityRef) : '';
    const safePrettyStatus = escapeHtml(prettyStatus);
    const safeFromName = stripHeaderNewlines(settings.fromName || 'NalaLuxe', 120).replace(/"/g, '');
    const safeFromEmail = stripHeaderNewlines(settings.fromEmail || settings.smtpUser, 200);
    await transporter.sendMail({
      from: `"${safeFromName}" <${safeFromEmail}>`,
      to: recipientEmail,
      subject: stripHeaderNewlines(
        `Order #${orderNumber} Update — ${prettyStatus.charAt(0).toUpperCase() + prettyStatus.slice(1)}`,
        180
      ),
      html: `
        <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:24px;border:1px solid #eee;border-radius:12px;">
          <h2 style="margin-top:0;">Order Update</h2>
          <p>Your order <strong>#${safeOrderNumber}</strong>${safeEwityRef ? ` (POS ref: ${safeEwityRef})` : ''} has been updated to:</p>
          <p style="font-size:18px;font-weight:bold;text-transform:capitalize;">${safePrettyStatus}</p>
          <p style="color:#666;font-size:13px;">Thank you for shopping with NalaLuxe.</p>
        </div>
      `,
    });
  } catch (err) {
    console.warn(
      '[EwityOrderService] Failed to send email status update:',
      err instanceof Error ? err.message : err
    );
  }
}

export interface ValidateCartDeps {
  db?: typeof adminDb;
  getSyncModeFn?: () => EwitySyncMode;
  getLocationIdFn?: () => Promise<string | null>;
  getConfigStatusFn?: typeof getEwityConfigStatus;
  validateCartFn?: typeof ewityClient.validateCart;
}

/**
 * Authoritative pre-checkout cart validation.
 * - In `proxy` mode (NalaLuxe storefront), ALWAYS validates against Firestore products,
 *   variants, stock, and prices — never calls Ewity directly or treats local credentials as valid.
 * - In `owner` and `standalone` modes, uses Ewity POST /validate when credentials + location +
 *   Ewity variant IDs are available; otherwise validates authoritatively against Firestore.
 * - Never fabricates mock Ewity API responses.
 */
export async function validateCartAuthoritative(
  items: ValidateCartItemInput[],
  fulfilmentType: 'delivery' | 'pickup' = 'delivery',
  deps?: ValidateCartDeps
): Promise<CartValidationOutput> {
  if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
    return {
      ok: false,
      source: 'firestore',
      ewityConfigured: false,
      blocking: true,
      subtotal: 0,
      taxTotal: null,
      total: 0,
      errors: ['Cart must contain between 1 and 100 items.'],
      lines: [],
    };
  }

  const db = deps?.db || adminDb;
  const syncMode = (deps?.getSyncModeFn || getEwitySyncMode)();
  const isProxyMode = syncMode === 'proxy';

  let locationId: string | null = null;
  let cfgStatus: { configured: boolean } = { configured: false };
  if (!isProxyMode) {
    locationId = await (deps?.getLocationIdFn || getEffectiveOnlineLocationId)();
    cfgStatus = (deps?.getConfigStatusFn || getEwityConfigStatus)(locationId);
  }

  const lines: CartValidationLineOutput[] = [];
  const errors: string[] = [];
  const ewityLines: EwityOrderLineInput[] = [];
  const ewityLineIndexByVariant = new Map<string, number>();
  const localRejectedIndices = new Set<number>();

  let subtotal = 0;
  let allMappedToEwity = true;

  for (const item of items) {
    const productSnap = await db.collection('products').doc(item.productId).get();
    if (!productSnap.exists) {
      errors.push(`A product in your bag is no longer available.`);
      lines.push({
        productId: item.productId,
        variantId: null,
        name: 'Unavailable item',
        quantity: item.quantity,
        expectedPrice: item.expectedPrice ?? null,
        currentPrice: 0,
        priceChanged: false,
        available: false,
        error: 'Product no longer exists.',
      });
      allMappedToEwity = false;
      continue;
    }

    const pData = productSnap.data() || {};
    const productName = String(pData.name || 'Product');
    const baseSale =
      typeof pData.salePrice === 'number' && pData.salePrice > 0 ? pData.salePrice : null;
    let currentPrice = baseSale ?? (Number(pData.price) || 0);
    const productEval = evaluateProductAvailability(pData, item.quantity);
    let available = productEval.purchasable;
    let variantId: string | null = null;
    let lineError: string | null = productEval.reason
      ? `${productName}: ${productEval.reason}`
      : null;

    const rawVariants = Array.isArray(pData.variants)
      ? (pData.variants as Array<Record<string, unknown>>)
      : [];

    if (item.variant && rawVariants.length > 0) {
      const reqVar = item.variant;
      const matched = rawVariants.find((v) => {
        if (reqVar.sku && v.sku === reqVar.sku) return true;
        const attrs = v.attributes as Record<string, unknown> | undefined;
        if (!attrs) return false;
        return Object.entries(attrs).every(([k, val]) => reqVar[k] === val);
      });

      if (!matched) {
        available = false;
        lineError = `Selected variant is no longer available for ${productName}.`;
      } else {
        variantId = toStringOrNull(matched.ewityVariantId);
        if (typeof matched.price === 'number' && matched.price > 0) {
          currentPrice = matched.price;
        }
        const varEval = evaluateVariantAvailability(pData, matched, item.quantity);
        available = varEval.purchasable;
        lineError = varEval.reason ? `${productName}: ${varEval.reason}` : null;
      }
    } else if (rawVariants.length === 1) {
      variantId = toStringOrNull(rawVariants[0].ewityVariantId);
    }

    if (!available) {
      localRejectedIndices.add(lines.length);
    }

    if (!variantId) {
      allMappedToEwity = false;
    } else {
      ewityLineIndexByVariant.set(variantId, lines.length);
      ewityLines.push({
        variant_id: variantId,
        unit_quantity: item.quantity,
      });
    }

    const expectedPrice =
      typeof item.expectedPrice === 'number' && Number.isFinite(item.expectedPrice)
        ? item.expectedPrice
        : null;
    const priceChanged =
      expectedPrice !== null && Math.abs(expectedPrice - currentPrice) > 0.01;

    if (!available && !lineError) {
      lineError = `${productName} is currently unavailable.`;
    }
    if (lineError) errors.push(lineError);
    if (priceChanged) {
      errors.push(
        `Price for ${productName} updated from MVR ${expectedPrice.toFixed(2)} to MVR ${currentPrice.toFixed(2)}.`
      );
    }

    subtotal += currentPrice * item.quantity;
    lines.push({
      productId: item.productId,
      variantId,
      name: productName,
      quantity: item.quantity,
      expectedPrice,
      currentPrice: Number(currentPrice.toFixed(2)),
      priceChanged,
      available,
      error: lineError,
    });
  }

  // If not in proxy mode and Ewity is configured with all lines mapped to Ewity variant IDs,
  // validate authoritatively against POST /validate.
  if (!isProxyMode && cfgStatus.configured && allMappedToEwity && ewityLines.length > 0) {
    try {
      const validateCartFn = deps?.validateCartFn || ewityClient.validateCart.bind(ewityClient);
      const ewityRes = await validateCartFn({
        online_location_id: locationId || '',
        fulfilment_type: fulfilmentType,
        lines: ewityLines,
      });

      const data = ewityRes.data || ewityRes;
      const topErrors = [
        ...(Array.isArray(data.errors) ? data.errors : []),
        ...(Array.isArray(ewityRes.errors) ? ewityRes.errors : []),
      ].map(formatErrorEntry);

      const ewityErrors: string[] = [...topErrors];
      const returnedLines = Array.isArray((data as Record<string, unknown>).lines)
        ? ((data as Record<string, unknown>).lines as Array<Record<string, unknown>>)
        : [];

      let ewitySubtotal = 0;
      for (const retLine of returnedLines) {
        const retVariantId = toStringOrNull(retLine.variant_id);
        const lineIdx = retVariantId ? ewityLineIndexByVariant.get(retVariantId) : undefined;
        const unitPrice = Number(retLine.unit_price ?? retLine.price);
        const retErr = toStringOrNull(retLine.error);

        if (lineIdx !== undefined && lines[lineIdx]) {
          const target = lines[lineIdx];
          if (Number.isFinite(unitPrice) && unitPrice >= 0) {
            target.currentPrice = Number(unitPrice.toFixed(2));
            if (
              target.expectedPrice !== null &&
              Math.abs(target.expectedPrice - target.currentPrice) > 0.01
            ) {
              target.priceChanged = true;
              ewityErrors.push(
                `Price for ${target.name} updated to MVR ${target.currentPrice.toFixed(2)}.`
              );
            }
          }
          const hasRetAvailableField =
            'available' in retLine && retLine.available !== undefined && retLine.available !== null;
          const retAvailable = hasRetAvailableField
            ? parseExplicitBoolean(retLine.available)
            : null;
          const hasRetOutOfStockField =
            'out_of_stock' in retLine &&
            retLine.out_of_stock !== undefined &&
            retLine.out_of_stock !== null;
          const retOutOfStock = hasRetOutOfStockField
            ? parseExplicitBoolean(retLine.out_of_stock)
            : null;
          const unrecognizedFlag =
            (hasRetAvailableField && retAvailable === null) ||
            (hasRetOutOfStockField && retOutOfStock === null);
          const wasLocallyRejected = localRejectedIndices.has(lineIdx);

          if (retErr) {
            target.available = false;
            target.error = retErr;
            ewityErrors.push(`${target.name}: ${retErr}`);
          } else if (retAvailable === false || retOutOfStock === true || unrecognizedFlag) {
            target.available = false;
            target.error = `${target.name} is currently out of stock.`;
            ewityErrors.push(target.error);
          } else if (wasLocallyRejected) {
            // Never let an Ewity /validate line without an explicit error clear a local
            // eligibility/out-of-stock/stock rejection.
            target.available = false;
            const preservedError = target.error || `${target.name} is currently unavailable.`;
            target.error = preservedError;
            ewityErrors.push(preservedError);
          } else if (retAvailable === true) {
            target.available = true;
            target.error = null;
          }
          // When Ewity omits both `available` and `out_of_stock` without an error,
          // preserve the prior local evaluation rather than blindly forcing available = true.
          ewitySubtotal += target.currentPrice * target.quantity;
        } else if (retErr) {
          ewityErrors.push(retErr);
        }
      }

      const finalSubtotal =
        typeof (data as Record<string, unknown>).subtotal === 'number'
          ? Number((data as Record<string, unknown>).subtotal)
          : ewitySubtotal > 0
          ? Number(ewitySubtotal.toFixed(2))
          : Number(subtotal.toFixed(2));
      const taxTotal =
        typeof (data as Record<string, unknown>).total_tax === 'number'
          ? Number((data as Record<string, unknown>).total_tax)
          : null;
      const finalTotal =
        typeof (data as Record<string, unknown>).total === 'number'
          ? Number((data as Record<string, unknown>).total)
          : Number((finalSubtotal + (taxTotal || 0)).toFixed(2));

      const hasBlocking =
        ewityErrors.length > 0 || lines.some((l) => !l.available || l.priceChanged);

      return {
        ok: !hasBlocking,
        source: 'ewity',
        ewityConfigured: true,
        blocking: hasBlocking,
        subtotal: finalSubtotal,
        taxTotal,
        total: finalTotal,
        errors: Array.from(new Set(ewityErrors)),
        lines,
      };
    } catch (err) {
      if (err instanceof EwityConfigError) {
        // Fall through to local Firestore validation result below
      } else {
        const msg =
          err instanceof Error
            ? err.message
            : 'Unable to validate cart with Ewity POS right now.';
        return {
          ok: false,
          source: 'ewity',
          ewityConfigured: true,
          blocking: true,
          subtotal: Number(subtotal.toFixed(2)),
          taxTotal: null,
          total: Number(subtotal.toFixed(2)),
          errors: [msg],
          lines,
        };
      }
    }
  }

  const roundedSubtotal = Number(subtotal.toFixed(2));
  const hasBlocking = errors.length > 0 || lines.some((l) => !l.available || l.priceChanged);

  return {
    ok: !hasBlocking,
    source: 'firestore',
    ewityConfigured: isProxyMode ? false : cfgStatus.configured,
    blocking: hasBlocking,
    subtotal: roundedSubtotal,
    taxTotal: null,
    total: roundedSubtotal,
    errors: Array.from(new Set(errors)),
    lines,
  };
}

/**
 * Submits an existing local Firestore order to Ewity POS (`POST /orders`).
 * Idempotent: skips submission if `ewityOrderId` is already recorded on the order.
 * Does not fail silently — errors are stored on the order and logged to `audit_logs`.
 */
export async function submitOrderToEwity(
  orderId: string,
  triggeredBy: string = 'checkout',
  deps?: SubmitOrderDeps
): Promise<EwityOrderSyncResult> {
  const db = deps?.db || adminDb;
  const nowFn = deps?.nowFn || Date.now;
  const orderRef = db.collection('orders').doc(orderId);
  const submitOwnerId = `${triggeredBy}:${process.pid}:${nowFn()}:${Math.random().toString(36).slice(2, 8)}`;

  // Phase 1: Atomically inspect state and claim the non-idempotent POST /orders lock.
  const claim = await db.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      throw new Error('Order not found.');
    }

    const order = orderSnap.data() || {};
    const existingEwityOrderId = toStringOrNull(order.ewityOrderId);
    if (existingEwityOrderId) {
      return {
        action: 'already_synced' as const,
        order,
        ewityOrderId: existingEwityOrderId,
      };
    }

    const currentSyncStatus = String(order.ewitySyncStatus || '');
    if (
      currentSyncStatus === 'needs_manual_review' &&
      !deps?.allowRetryAfterManualReview
    ) {
      return {
        action: 'manual_review' as const,
        order,
        error:
          toStringOrNull(order.ewitySyncError) ||
          'Previous Ewity submission had an ambiguous outcome. Reconcile in Ewity POS before retrying.',
      };
    }

    if (currentSyncStatus === 'submitting') {
      const lockStartedMs = Number(order.ewitySubmitLockAtMs || 0);
      const ageMs = nowFn() - lockStartedMs;
      if (lockStartedMs > 0 && ageMs < SUBMIT_LOCK_STALE_MS) {
        return {
          action: 'in_progress' as const,
          order,
        };
      }

      // Stale 'submitting' lock means a prior process died mid-POST /orders.
      // Never blindly resubmit — mark needs_manual_review so staff can verify in Ewity POS.
      const staleError =
        'Previous Ewity order submission did not finish cleanly. Verify in Ewity POS before retrying to prevent duplicate orders.';
      tx.set(
        orderRef,
        {
          ewitySyncStatus: 'needs_manual_review',
          ewitySyncError: staleError,
          ewitySubmitLockAtMs: null,
          ewitySubmitOwnerId: null,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return {
        action: 'manual_review' as const,
        order,
        error: staleError,
      };
    }

    tx.set(
      orderRef,
      {
        ewitySyncStatus: 'submitting',
        ewitySubmitLockAtMs: nowFn(),
        ewitySubmitOwnerId: submitOwnerId,
        ewitySyncAttempts: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      action: 'proceed' as const,
      order,
    };
  });

  if (claim.action === 'already_synced') {
    return {
      orderId,
      syncStatus: 'synced',
      ewityOrderId: claim.ewityOrderId,
      ewityOrderNumber: toStringOrNull(claim.order.ewityOrderNumber),
      ewityStatus: toStringOrNull(claim.order.ewityStatus),
      websiteStatus: (claim.order.status as WebsiteOrderStatus) || 'Processing',
      error: null,
    };
  }

  if (claim.action === 'in_progress') {
    return {
      orderId,
      syncStatus: 'submitting',
      ewityOrderId: null,
      ewityOrderNumber: null,
      ewityStatus: null,
      websiteStatus: (claim.order.status as WebsiteOrderStatus) || 'Processing',
      error: 'Order submission to Ewity POS is already in progress.',
    };
  }

  if (claim.action === 'manual_review') {
    return {
      orderId,
      syncStatus: 'needs_manual_review',
      ewityOrderId: null,
      ewityOrderNumber: null,
      ewityStatus: null,
      websiteStatus: (claim.order.status as WebsiteOrderStatus) || 'Processing',
      error: claim.error,
    };
  }

  const order = claim.order;
  const resolveLocationId = deps?.getEffectiveLocationIdFn || getEffectiveOnlineLocationId;
  const locationId = await resolveLocationId();
  if (!deps?.skipConfigCheck) {
    const cfgStatus = getEwityConfigStatus(locationId);
    if (!cfgStatus.configured) {
      await orderRef.set(
        {
          ewitySyncStatus: 'not_configured',
          ewitySubmitLockAtMs: null,
          ewitySubmitOwnerId: null,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return {
        orderId,
        syncStatus: 'not_configured',
        ewityOrderId: null,
        ewityOrderNumber: null,
        ewityStatus: null,
        websiteStatus: (order.status as WebsiteOrderStatus) || 'Processing',
        error: null,
      };
    }
  }

  const rawItems = Array.isArray(order.items)
    ? (order.items as Array<Record<string, unknown>>)
    : [];
  const ewityLines: EwityOrderLineInput[] = [];
  const unmappedItems: string[] = [];

  for (const item of rawItems) {
    const varObj = (item.variant as Record<string, unknown> | null) || null;
    const variantId =
      toStringOrNull(item.ewityVariantId) ||
      toStringOrNull(varObj?.ewityVariantId);
    const qty = Number(item.quantity) || 0;

    if (!variantId) {
      unmappedItems.push(String(item.name || item.productId || 'Unknown item'));
      continue;
    }
    ewityLines.push({
      variant_id: variantId,
      unit_quantity: qty,
    });
  }

  if (unmappedItems.length > 0 || ewityLines.length === 0) {
    const errMsg = `Order cannot be submitted to Ewity until all items are mapped to Ewity variant IDs. Unmapped: ${unmappedItems.join(', ') || 'none'}.`;
    await orderRef.set(
      {
        ewitySyncStatus: 'failed',
        ewitySyncError: errMsg,
        ewitySubmitLockAtMs: null,
        ewitySubmitOwnerId: null,
        ewityLastSyncedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return {
      orderId,
      syncStatus: 'failed',
      ewityOrderId: null,
      ewityOrderNumber: null,
      ewityStatus: null,
      error: errMsg,
    };
  }

  const shipping = (order.shippingAddress as Record<string, unknown>) || {};
  const fulfilmentType: 'delivery' | 'pickup' =
    order.fulfilmentType === 'pickup' ? 'pickup' : 'delivery';
  const addressParts = [
    toStringOrNull(shipping.streetAddress),
    toStringOrNull(shipping.island),
    shipping.boatName ? `Boat: ${String(shipping.boatName).trim()}` : null,
  ].filter(Boolean);

  const notesParts = [
    `Web Order: ${String(order.orderNumber || orderId)}`,
    order.paymentMethod ? `Payment: ${String(order.paymentMethod)}` : null,
    toStringOrNull(order.customerNotes) || toStringOrNull(shipping.message),
  ].filter(Boolean);

  const payload: EwityCreateOrderRequest = {
    online_location_id: locationId,
    fulfilment_type: fulfilmentType,
    customer: {
      mobile: String(shipping.phoneNumber || '').trim(),
      name: toStringOrNull(shipping.fullName) || undefined,
      email: toStringOrNull(order.userEmail) || undefined,
      ...(fulfilmentType === 'delivery' && addressParts.length > 0
        ? {
            address: {
              type: 'delivery',
              text: addressParts.join(', '),
            },
          }
        : {}),
    },
    lines: ewityLines,
    customer_notes: notesParts.join(' | ').slice(0, 1000),
  };

  const createOrderFn =
    deps?.createOrderFn || ewityClient.createOrder.bind(ewityClient);

  try {
    const apiRes = await createOrderFn(payload);
    const data = apiRes.data || apiRes;
    const ewityOrderId = toStringOrNull(data.id);
    const ewityOrderNumber =
      toStringOrNull((data as Record<string, unknown>).order_number) ||
      toStringOrNull((data as Record<string, unknown>).number) ||
      ewityOrderId;
    const ewityStatus = toStringOrNull(data.status) || 'pending';
    const candidateWebsiteStatus = mapEwityStatusToWebsiteStatus(ewityStatus);
    const billId = extractEwityBillId(data as Record<string, unknown>);

    if (ewityOrderId && !deps?.db) {
      await claimOrGetUniqueConstraint({
        scope: 'ewity_order',
        value: ewityOrderId,
        targetCollection: 'orders',
        targetId: orderId,
        allowExistingConflict: true,
      }).catch(() => {});
    }

    const finalWebsiteStatus = await db.runTransaction(async (tx) => {
      const freshSnap = await tx.get(orderRef);
      const freshData = freshSnap.exists ? freshSnap.data() || {} : order;
      const previousWebsiteStatus = (freshData.status as WebsiteOrderStatus) || 'Processing';
      const previousEwityStatus = toStringOrNull(freshData.ewityStatus);
      const transition = evaluateOrderStatusTransition({
        previousWebsiteStatus,
        previousEwityStatus,
        nextWebsiteStatus: candidateWebsiteStatus,
        nextEwityStatus: ewityStatus,
      });
      const existingHistory = Array.isArray(freshData.statusHistory)
        ? freshData.statusHistory
        : [];
      const statusEvent = {
        status: transition.effectiveWebsiteStatus,
        ewityStatus: transition.effectiveEwityStatus,
        source: 'website',
        note: `Submitted to Ewity POS (${ewityOrderNumber || ewityOrderId || 'ID pending'}) by ${triggeredBy}`,
        at: new Date().toISOString(),
      };

      tx.set(
        orderRef,
        {
          ewityOrderId,
          ewityOrderNumber,
          ewityLocationId: locationId,
          ewityStatus: transition.effectiveEwityStatus,
          ewityBillId: billId || toStringOrNull(freshData.ewityBillId),
          ewitySyncStatus: 'synced',
          ewitySyncError: null,
          ewitySubmitLockAtMs: null,
          ewitySubmitOwnerId: null,
          ewityLastSyncedAt: FieldValue.serverTimestamp(),
          status: transition.effectiveWebsiteStatus,
          statusHistory: [...existingHistory, statusEvent],
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return {
        websiteStatus: transition.effectiveWebsiteStatus,
        ewityStatus: transition.effectiveEwityStatus,
      };
    });

    return {
      orderId,
      syncStatus: 'synced',
      ewityOrderId,
      ewityOrderNumber,
      ewityStatus: finalWebsiteStatus.ewityStatus,
      websiteStatus: finalWebsiteStatus.websiteStatus,
      error: null,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const ambiguous = isAmbiguousOrderCreationError(err);
    const rateLimited = err instanceof EwityApiError && err.status === 429;
    const nextSyncStatus: EwityOrderSyncResult['syncStatus'] = ambiguous
      ? 'needs_manual_review'
      : rateLimited
        ? 'pending_retry'
        : 'failed';

    await orderRef.set(
      {
        ewitySyncStatus: nextSyncStatus,
        ewitySyncError: errMsg,
        ewitySubmitLockAtMs: null,
        ewitySubmitOwnerId: null,
        ewityLastSyncedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    if (!deps?.db) {
      await adminDb
        .collection('audit_logs')
        .add({
          actorUid: triggeredBy,
          action: ambiguous
            ? 'ewity.order.submit_needs_manual_review'
            : 'ewity.order.submit_failed',
          target: `orders/${orderId}`,
          metadata: { error: errMsg, ambiguous, rateLimited },
          createdAt: FieldValue.serverTimestamp(),
        })
        .catch(() => {});
    }

    return {
      orderId,
      syncStatus: nextSyncStatus,
      ewityOrderId: null,
      ewityOrderNumber: null,
      ewityStatus: null,
      error: errMsg,
    };
  }
}

/**
 * Applies a verified Ewity order status update (from webhook or polling) to the local order
 * inside a Firestore transaction, enforcing forward-only status transitions and ensuring
 * customer notifications fire only when the committed state actually transitions.
 */
export async function applyEwityOrderStatusUpdate(
  orderRef: FirebaseFirestore.DocumentReference,
  _staleOrderData: Record<string, unknown>,
  ewityStatus: string,
  source: 'ewity_webhook' | 'ewity_poll',
  billId?: string | null,
  note?: string | null,
  ewityPayment?: { isPaid: boolean; paymentStatus: string | null; paidAmount: number | null },
  deps?: ApplyOrderStatusDeps
): Promise<{ changed: boolean; regressed: boolean; websiteStatus: WebsiteOrderStatus; ewityStatus: string }> {
  const db = deps?.db || adminDb;
  const candidateWebsiteStatus = mapEwityStatusToWebsiteStatus(ewityStatus);

  const txResult = await db.runTransaction(async (tx) => {
    const freshSnap = await tx.get(orderRef);
    if (!freshSnap.exists) {
      throw new Error('Order not found.');
    }
    const freshData = freshSnap.data() || {};
    const previousEwityStatus = toStringOrNull(freshData.ewityStatus);
    const previousBillId = toStringOrNull(freshData.ewityBillId);
    const previousWebsiteStatus = (freshData.status as WebsiteOrderStatus) || 'Processing';

    const transition = evaluateOrderStatusTransition({
      previousWebsiteStatus,
      previousEwityStatus,
      nextWebsiteStatus: candidateWebsiteStatus,
      nextEwityStatus: ewityStatus,
    });

    const statusChanged =
      transition.allowed &&
      (previousEwityStatus !== transition.effectiveEwityStatus ||
        previousWebsiteStatus !== transition.effectiveWebsiteStatus);
    const billChanged = Boolean(billId && billId !== previousBillId);
    const changed = statusChanged || billChanged;

    const updates: Record<string, unknown> = {
      ewityLastSyncedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (transition.allowed) {
      updates.ewityStatus = transition.effectiveEwityStatus;
    }
    if (billId) updates.ewityBillId = billId;
    if (ewityPayment?.paymentStatus) updates.ewityPaymentStatus = ewityPayment.paymentStatus;

    if (statusChanged) {
      const existingHistory = Array.isArray(freshData.statusHistory)
        ? freshData.statusHistory
        : [];
      updates.status = transition.effectiveWebsiteStatus;
      updates.statusHistory = [
        ...existingHistory,
        {
          status: transition.effectiveWebsiteStatus,
          ewityStatus: transition.effectiveEwityStatus,
          source,
          note:
            note ||
            `Status updated to ${transition.effectiveEwityStatus} via ${source.replace('_', ' ')}`,
          at: new Date().toISOString(),
        },
      ];
    }

    tx.set(orderRef, updates, { merge: true });

    return {
      changed,
      statusChanged,
      regressed: transition.regressed,
      previousWebsiteStatus,
      previousBillId,
      websiteStatus: transition.effectiveWebsiteStatus,
      ewityStatus: transition.effectiveEwityStatus,
      freshData,
    };
  });

  if (txResult.regressed) {
    console.warn(
      `[EwityOrderService] Blocked backwards status transition on order ${orderRef.id}: ` +
        `attempted ewity=${ewityStatus} (${candidateWebsiteStatus}) from ` +
        `ewity=${txResult.freshData.ewityStatus || 'none'} (${txResult.previousWebsiteStatus}).`
    );
  }

  if (!deps?.skipSideEffects) {
    if (
      txResult.statusChanged &&
      txResult.websiteStatus === 'Cancelled' &&
      txResult.previousWebsiteStatus !== 'Cancelled'
    ) {
      await handleOrderCancelledPayment(
        orderRef.id,
        source,
        null,
        `Order cancelled via ${source} (${txResult.ewityStatus}).`
      ).catch((err) => {
        console.warn(
          '[EwityOrderService] Failed to update payment on cancelled order:',
          err instanceof Error ? err.message : err
        );
      });
    } else if (ewityPayment?.isPaid) {
      // Ewity POS already reports this order as paid/settled — sync local records without creating duplicates
      // and without calling non-idempotent POST /orders/{id}/payment.
      const ewityOrderId = toStringOrNull(txResult.freshData.ewityOrderId) || orderRef.id;
      await markOrderPaymentSettledFromEwity({
        orderId: orderRef.id,
        ewityOrderId,
        ewityBillId: billId || txResult.previousBillId,
        ewityStatus: txResult.ewityStatus,
        source,
        paidAmount: ewityPayment.paidAmount,
      }).catch((err) => {
        console.warn(
          '[EwityOrderService] Failed to sync Ewity-confirmed paid state:',
          err instanceof Error ? err.message : err
        );
      });
    } else if (billId || isEwityOrderAcceptedOrProgressed(txResult.ewityStatus)) {
      // Attempt deferred Ewity payment recording once the order has been accepted/progressed or billed.
      await reconcileAwaitingEwityPayments(orderRef.id).catch((err) => {
        console.warn(
          '[EwityOrderService] Failed to reconcile awaiting Ewity payment:',
          err instanceof Error ? err.message : err
        );
      });
    }

    if (txResult.statusChanged) {
      await sendStatusNotificationIfConfigured(
        orderRef.id,
        txResult.freshData,
        txResult.ewityStatus,
        txResult.websiteStatus
      );
    }
  }

  return {
    changed: txResult.changed,
    regressed: txResult.regressed,
    websiteStatus: txResult.websiteStatus,
    ewityStatus: txResult.ewityStatus,
  };
}

/**
 * Reusable authoritative Ewity order sync used by the manual "Refresh Status from Ewity" button,
 * the instant Ewity webhook handler, and the background order poller.
 */
export async function syncOrderWithEwity(
  orderId: string,
  triggeredBy: string = 'admin'
): Promise<EwityOrderSyncResult> {
  const orderRef = adminDb.collection('orders').doc(orderId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists) {
    throw new Error('Order not found.');
  }

  const orderData = orderSnap.data() || {};
  const ewityOrderId = toStringOrNull(orderData.ewityOrderId);
  if (!ewityOrderId) {
    throw new Error('This order has not been submitted to Ewity yet.');
  }

  const apiRes = await ewityClient.getOrder(ewityOrderId);
  const data = (apiRes.data || apiRes) as Record<string, unknown>;
  const ewityStatus =
    toStringOrNull(data.status) || toStringOrNull(orderData.ewityStatus) || 'pending';
  const billId = extractEwityBillId(data) || toStringOrNull(orderData.ewityBillId);
  const ewityOrderNumber =
    toStringOrNull(data.order_number) ||
    toStringOrNull(data.number) ||
    toStringOrNull(orderData.ewityOrderNumber);
  const ewityPayment = extractEwityPaymentState(data, Number(orderData.total || 0));

  const source: 'ewity_webhook' | 'ewity_poll' = triggeredBy.includes('webhook')
    ? 'ewity_webhook'
    : 'ewity_poll';

  const { changed, regressed, websiteStatus, ewityStatus: effectiveEwityStatus } =
    await applyEwityOrderStatusUpdate(
      orderRef,
      orderData,
      ewityStatus,
      source,
      billId,
      null,
      ewityPayment
    );

  if (ewityOrderNumber && ewityOrderNumber !== toStringOrNull(orderData.ewityOrderNumber)) {
    await orderRef.set({ ewityOrderNumber }, { merge: true }).catch(() => {});
  }

  return {
    orderId,
    syncStatus: 'synced',
    ewityOrderId,
    ewityOrderNumber,
    ewityStatus: effectiveEwityStatus,
    ewityBillId: billId,
    ewityPaid: ewityPayment.isPaid,
    changed,
    regressed,
    websiteStatus,
    error: null,
  };
}

// Backward-compatible alias for existing callers
export const syncOrderStatusFromEwity = syncOrderWithEwity;

/**
 * Matches a local Firestore order document from an incoming Ewity webhook payload
 * by Ewity Order ID or Ewity Order Ref / Number (e.g., `OD/2046/4`).
 */
async function findLocalOrderForWebhook(data: Record<string, unknown>) {
  const orderObj =
    data.order && typeof data.order === 'object'
      ? (data.order as Record<string, unknown>)
      : undefined;

  const ewityOrderId =
    toStringOrNull(data.order_id) ||
    toStringOrNull(data.id) ||
    toStringOrNull(orderObj?.id);

  if (ewityOrderId) {
    const byId = await adminDb
      .collection('orders')
      .where('ewityOrderId', '==', ewityOrderId)
      .limit(1)
      .get();
    if (!byId.empty) {
      return { doc: byId.docs[0], matchedBy: `ewityOrderId=${ewityOrderId}` };
    }
  }

  const ewityOrderRef =
    toStringOrNull(data.order_number) ||
    toStringOrNull(data.order_ref) ||
    toStringOrNull(data.ref) ||
    toStringOrNull(data.reference) ||
    toStringOrNull(data.number) ||
    toStringOrNull(orderObj?.order_number) ||
    toStringOrNull(orderObj?.number);

  if (ewityOrderRef) {
    const byRef = await adminDb
      .collection('orders')
      .where('ewityOrderNumber', '==', ewityOrderRef)
      .limit(1)
      .get();
    if (!byRef.empty) {
      return { doc: byRef.docs[0], matchedBy: `ewityOrderNumber=${ewityOrderRef}` };
    }
  }

  return null;
}

/**
 * Handles verified Ewity order webhook events (`order.status_changed`, `order.notification`, `order.review_reminder`).
 * Pulls authoritative latest state from Ewity via `syncOrderWithEwity(orderId)`.
 */
export async function processEwityOrderWebhook(
  eventType: string,
  payload: Record<string, unknown>
): Promise<{ handled: boolean; message?: string }> {
  const data = (payload.data as Record<string, unknown> | undefined) || payload;
  const matched = await findLocalOrderForWebhook(data);

  if (!matched) {
    console.log(
      `[EwityWebhook] No local order matched event=${eventType}`,
      JSON.stringify({
        order_id: data.order_id ?? data.id ?? null,
        order_number: data.order_number ?? data.order_ref ?? data.ref ?? data.number ?? null,
      })
    );
    return {
      handled: false,
      message: 'No local order matched the webhook Ewity order ID or order reference.',
    };
  }

  const { doc: orderDoc, matchedBy } = matched;
  const orderData = orderDoc.data() || {};
  const normalizedEvent = eventType.trim().toLowerCase();

  if (
    normalizedEvent === 'order.status_changed' ||
    normalizedEvent === 'order_status_changed' ||
    normalizedEvent === 'orderstatuschanged'
  ) {
    console.log(`[EwityWebhook] Matched order ${orderDoc.id} (${matchedBy}) — syncing authoritative state from Ewity.`);
    try {
      const synced = await syncOrderWithEwity(orderDoc.id, 'ewity_webhook');
      return {
        handled: true,
        message: `Synced order ${orderDoc.id} (${matchedBy}) → ewity=${synced.ewityStatus}, website=${synced.websiteStatus}, bill=${synced.ewityBillId || 'none'}.`,
      };
    } catch (syncErr) {
      // Fallback: apply payload status/bill_id so transient GET errors don't drop the event
      const newStatus =
        toStringOrNull(data.status) ||
        toStringOrNull(data.new_status) ||
        toStringOrNull((data.order as Record<string, unknown> | undefined)?.status);
      if (!newStatus) {
        console.warn(
          `[EwityWebhook] Authoritative sync failed for ${orderDoc.id} and payload lacked status:`,
          syncErr instanceof Error ? syncErr.message : syncErr
        );
        return { handled: false, message: 'Failed to sync order from Ewity and no fallback status provided.' };
      }
      const billId = extractEwityBillId(data);
      const ewityPayment = extractEwityPaymentState(data, Number(orderData.total || 0));
      await applyEwityOrderStatusUpdate(
        orderDoc.ref,
        orderData,
        newStatus,
        'ewity_webhook',
        billId,
        null,
        ewityPayment
      );
      return { handled: true, message: `Updated order ${orderDoc.id} to ${newStatus} (payload fallback).` };
    }
  }

  if (
    normalizedEvent === 'order.notification' ||
    normalizedEvent === 'order_notification' ||
    normalizedEvent === 'ordernotification'
  ) {
    const title = toStringOrNull(data.title);
    const message = toStringOrNull(data.message);
    const existing = Array.isArray(orderData.ewityNotifications)
      ? orderData.ewityNotifications
      : [];

    await orderDoc.ref.set(
      {
        ewityNotifications: [
          ...existing.slice(-24),
          {
            title,
            message,
            receivedAt: new Date().toISOString(),
          },
        ],
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    const chatId = toStringOrNull(orderData.telegramChatId);
    if (chatId && (title || message)) {
      await sendServerTelegramMessage(
        [title ? `*${escapeMarkdownV2(title)}*` : null, message ? escapeMarkdownV2(message) : null]
          .filter(Boolean)
          .join('\n'),
        chatId
      ).catch(() => {});
    }

    return { handled: true, message: `Recorded notification for order ${orderDoc.id}.` };
  }

  if (
    normalizedEvent === 'order.review_reminder' ||
    normalizedEvent === 'order_review_reminder' ||
    normalizedEvent === 'reviewrequestedreminder'
  ) {
    await orderDoc.ref.set(
      {
        ewityReviewReminderAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return { handled: true, message: `Recorded review reminder for order ${orderDoc.id}.` };
  }

  return { handled: false, message: `Unhandled order event type: ${eventType}` };
}

/**
 * Polling fallback for active Ewity-linked orders and retryable failed submissions.
 * Checks PENDING, ACCEPTED, Processing, Shipped, and awaiting_ewity_settlement orders.
 */
export async function reconcilePendingEwityOrders(
  deps?: ReconcileOrdersDeps
): Promise<{
  retried: number;
  polled: number;
  changed: number;
}> {
  const db = deps?.db || adminDb;
  const resolveLocationId = deps?.getEffectiveLocationIdFn || getEffectiveOnlineLocationId;
  if (!deps?.skipConfigCheck) {
    const cfg = getEwityConfigStatus(await resolveLocationId());
    if (!cfg.configured) return { retried: 0, polled: 0, changed: 0 };
  }

  const submitFn = deps?.submitOrderFn || ((id: string, by: string) => submitOrderToEwity(id, by));
  const syncFn = deps?.syncOrderFn || ((id: string, by: string) => syncOrderWithEwity(id, by));

  let retried = 0;
  let polled = 0;
  let changed = 0;

  deps?.assertLeaseOwned?.();

  // Retry ONLY explicitly safe rate-limited submissions (never `needs_manual_review` or `submitting`).
  const retrySnap = await db
    .collection('orders')
    .where('ewitySyncStatus', '==', 'pending_retry')
    .limit(10)
    .get();

  for (const docSnap of retrySnap.docs) {
    deps?.assertLeaseOwned?.();
    const attempts = Number(docSnap.data().ewitySyncAttempts) || 0;
    if (attempts >= 5) continue;
    try {
      const res = await submitFn(docSnap.id, 'scheduler_retry');
      if (res.syncStatus === 'synced') {
        retried += 1;
      }
    } catch (err) {
      console.warn(
        `[EwityOrderService] Retry submission warning for ${docSnap.id}:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  deps?.assertLeaseOwned?.();

  // Poll active synced orders across Processing/Shipped, pending/accepted POS statuses,
  // and synced orders still awaiting Ewity settlement.
  // All three query shapes have matching composite indexes in firestore.indexes.json.
  const [activeSnap, awaitingSnap, posActiveSnap] = await Promise.all([
    db
      .collection('orders')
      .where('ewitySyncStatus', '==', 'synced')
      .where('status', 'in', ['Processing', 'Shipped'])
      .limit(20)
      .get(),
    db
      .collection('orders')
      .where('ewitySyncStatus', '==', 'synced')
      .where('ewitySettlementStatus', '==', 'awaiting_ewity_settlement')
      .limit(15)
      .get(),
    db
      .collection('orders')
      .where('ewitySyncStatus', '==', 'synced')
      .where('ewityStatus', 'in', ['pending', 'accepted', 'PENDING', 'ACCEPTED'])
      .limit(15)
      .get(),
  ]);

  const pollIds = new Set<string>();
  for (const docSnap of [...activeSnap.docs, ...awaitingSnap.docs, ...posActiveSnap.docs]) {
    deps?.assertLeaseOwned?.();
    if (pollIds.has(docSnap.id)) continue;
    pollIds.add(docSnap.id);
    try {
      const res = await syncFn(docSnap.id, 'scheduler_poll');
      polled += 1;
      if (res.changed) changed += 1;
    } catch (err) {
      polled += 1;
      console.warn(
        `[EwityOrderService] Poll warning for order ${docSnap.id}:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  return { retried, polled, changed };
}
