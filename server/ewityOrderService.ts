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
  syncStatus: 'not_configured' | 'synced' | 'pending_retry' | 'failed';
  ewityOrderId: string | null;
  ewityOrderNumber: string | null;
  ewityStatus: string | null;
  ewityBillId?: string | null;
  ewityPaid?: boolean;
  changed?: boolean;
  websiteStatus?: WebsiteOrderStatus;
  error?: string | null;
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

/**
 * Authoritative pre-checkout cart validation.
 * - Uses Ewity POST /validate when credentials + location + Ewity variant IDs are available.
 * - Otherwise validates authoritatively against Firestore products/variants/stock/prices.
 * - Never fabricates mock Ewity API responses.
 */
export async function validateCartAuthoritative(
  items: ValidateCartItemInput[],
  fulfilmentType: 'delivery' | 'pickup' = 'delivery'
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

  const locationId = await getEffectiveOnlineLocationId();
  const cfgStatus = getEwityConfigStatus(locationId);

  const lines: CartValidationLineOutput[] = [];
  const errors: string[] = [];
  const ewityLines: EwityOrderLineInput[] = [];
  const ewityLineIndexByVariant = new Map<string, number>();

  let subtotal = 0;
  let allMappedToEwity = true;

  for (const item of items) {
    const productSnap = await adminDb.collection('products').doc(item.productId).get();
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
    let available = pData.isActive !== false && pData.isAvailable !== false;
    let variantId: string | null = null;
    let lineError: string | null = null;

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
        const vStock = Number(matched.stock) || 0;
        const tracksNumericStock =
          pData.syncSource !== 'ewity' || matched.hasStockCount === true;
        if (
          matched.available === false ||
          matched.outOfStock === true ||
          (tracksNumericStock && vStock < item.quantity)
        ) {
          available = false;
          lineError = tracksNumericStock
            ? `Insufficient stock for ${productName} (${vStock} available).`
            : `${productName} is currently out of stock.`;
        }
      }
    } else {
      const stock = Number(pData.stock) || 0;
      const tracksNumericStock =
        pData.syncSource !== 'ewity' || pData.hasStockCount === true;
      if (pData.outOfStock === true || (tracksNumericStock && stock < item.quantity)) {
        available = false;
        lineError = tracksNumericStock
          ? `Insufficient stock for ${productName} (${stock} available).`
          : `${productName} is currently out of stock.`;
      }
      if (rawVariants.length === 1) {
        variantId = toStringOrNull(rawVariants[0].ewityVariantId);
      }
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

  // If Ewity is configured and all cart lines are mapped to Ewity variant IDs,
  // validate authoritatively against POST /validate.
  if (cfgStatus.configured && allMappedToEwity && ewityLines.length > 0) {
    try {
      const ewityRes = await ewityClient.validateCart({
        online_location_id: locationId,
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
          if (retErr) {
            target.available = false;
            target.error = retErr;
            ewityErrors.push(`${target.name}: ${retErr}`);
          } else if (retLine.available === false || retLine.out_of_stock === true) {
            target.available = false;
            target.error = `${target.name} is currently out of stock.`;
            ewityErrors.push(target.error);
          } else {
            target.available = true;
            target.error = null;
          }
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
    ewityConfigured: cfgStatus.configured,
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
  triggeredBy: string = 'checkout'
): Promise<EwityOrderSyncResult> {
  const orderRef = adminDb.collection('orders').doc(orderId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists) {
    throw new Error('Order not found.');
  }

  const order = orderSnap.data() || {};
  const existingEwityOrderId = toStringOrNull(order.ewityOrderId);
  if (existingEwityOrderId) {
    return {
      orderId,
      syncStatus: 'synced',
      ewityOrderId: existingEwityOrderId,
      ewityOrderNumber: toStringOrNull(order.ewityOrderNumber),
      ewityStatus: toStringOrNull(order.ewityStatus),
      websiteStatus: (order.status as WebsiteOrderStatus) || 'Processing',
      error: null,
    };
  }

  const locationId = await getEffectiveOnlineLocationId();
  const cfgStatus = getEwityConfigStatus(locationId);
  if (!cfgStatus.configured) {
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
        ewitySyncAttempts: FieldValue.increment(1),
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

  try {
    const apiRes = await ewityClient.createOrder(payload);
    const data = apiRes.data || apiRes;
    const ewityOrderId = toStringOrNull(data.id);
    const ewityOrderNumber =
      toStringOrNull((data as Record<string, unknown>).order_number) ||
      toStringOrNull((data as Record<string, unknown>).number) ||
      ewityOrderId;
    const ewityStatus = toStringOrNull(data.status) || 'pending';
    const websiteStatus = mapEwityStatusToWebsiteStatus(ewityStatus);
    const billId = extractEwityBillId(data as Record<string, unknown>);

    const statusEvent = {
      status: websiteStatus,
      ewityStatus,
      source: 'website',
      note: `Submitted to Ewity POS (${ewityOrderNumber || ewityOrderId || 'ID pending'}) by ${triggeredBy}`,
      at: new Date().toISOString(),
    };

    const existingHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];

    if (ewityOrderId) {
      await claimOrGetUniqueConstraint({
        scope: 'ewity_order',
        value: ewityOrderId,
        targetCollection: 'orders',
        targetId: orderId,
        allowExistingConflict: true,
      }).catch(() => {});
    }

    await orderRef.set(
      {
        ewityOrderId,
        ewityOrderNumber,
        ewityLocationId: locationId,
        ewityStatus,
        ewityBillId: billId,
        ewitySyncStatus: 'synced',
        ewitySyncError: null,
        ewitySyncAttempts: FieldValue.increment(1),
        ewityLastSyncedAt: FieldValue.serverTimestamp(),
        status: websiteStatus,
        statusHistory: [...existingHistory, statusEvent],
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      orderId,
      syncStatus: 'synced',
      ewityOrderId,
      ewityOrderNumber,
      ewityStatus,
      websiteStatus,
      error: null,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const retryable = err instanceof EwityApiError && err.retryable;
    const nextSyncStatus = retryable ? 'pending_retry' : 'failed';

    await orderRef.set(
      {
        ewitySyncStatus: nextSyncStatus,
        ewitySyncError: errMsg,
        ewitySyncAttempts: FieldValue.increment(1),
        ewityLastSyncedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    await adminDb
      .collection('audit_logs')
      .add({
        actorUid: triggeredBy,
        action: 'ewity.order.submit_failed',
        target: `orders/${orderId}`,
        metadata: { error: errMsg, retryable },
        createdAt: FieldValue.serverTimestamp(),
      })
      .catch(() => {});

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
 * and sends customer notifications only when status actually transitions.
 */
async function applyEwityOrderStatusUpdate(
  orderRef: FirebaseFirestore.DocumentReference,
  orderData: Record<string, unknown>,
  ewityStatus: string,
  source: 'ewity_webhook' | 'ewity_poll',
  billId?: string | null,
  note?: string | null,
  ewityPayment?: { isPaid: boolean; paymentStatus: string | null; paidAmount: number | null }
): Promise<{ changed: boolean; websiteStatus: WebsiteOrderStatus }> {
  const previousEwityStatus = toStringOrNull(orderData.ewityStatus);
  const previousBillId = toStringOrNull(orderData.ewityBillId);
  const previousWebsiteStatus = (orderData.status as WebsiteOrderStatus) || 'Processing';
  const nextWebsiteStatus = mapEwityStatusToWebsiteStatus(ewityStatus);
  const statusChanged =
    previousEwityStatus !== ewityStatus || previousWebsiteStatus !== nextWebsiteStatus;
  const billChanged = Boolean(billId && billId !== previousBillId);
  const changed = statusChanged || billChanged;

  const updates: Record<string, unknown> = {
    ewityStatus,
    ewityLastSyncedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (billId) updates.ewityBillId = billId;
  if (ewityPayment?.paymentStatus) updates.ewityPaymentStatus = ewityPayment.paymentStatus;

  if (statusChanged) {
    const existingHistory = Array.isArray(orderData.statusHistory)
      ? orderData.statusHistory
      : [];
    updates.status = nextWebsiteStatus;
    updates.statusHistory = [
      ...existingHistory,
      {
        status: nextWebsiteStatus,
        ewityStatus,
        source,
        note: note || `Status updated to ${ewityStatus} via ${source.replace('_', ' ')}`,
        at: new Date().toISOString(),
      },
    ];
  }

  await orderRef.set(updates, { merge: true });

  if (nextWebsiteStatus === 'Cancelled' && previousWebsiteStatus !== 'Cancelled') {
    await handleOrderCancelledPayment(
      orderRef.id,
      source,
      null,
      `Order cancelled via ${source} (${ewityStatus}).`
    ).catch((err) => {
      console.warn(
        '[EwityOrderService] Failed to update payment on cancelled order:',
        err instanceof Error ? err.message : err
      );
    });
  } else if (ewityPayment?.isPaid) {
    // Ewity POS already reports this order as paid/settled — sync local records without creating duplicates
    // and without calling non-idempotent POST /orders/{id}/payment.
    const ewityOrderId = toStringOrNull(orderData.ewityOrderId) || orderRef.id;
    await markOrderPaymentSettledFromEwity({
      orderId: orderRef.id,
      ewityOrderId,
      ewityBillId: billId || previousBillId,
      ewityStatus,
      source,
      paidAmount: ewityPayment.paidAmount,
    }).catch((err) => {
      console.warn(
        '[EwityOrderService] Failed to sync Ewity-confirmed paid state:',
        err instanceof Error ? err.message : err
      );
    });
  } else if (billId || isEwityOrderAcceptedOrProgressed(ewityStatus)) {
    // Attempt deferred Ewity payment recording once the order has been accepted/progressed or billed.
    await reconcileAwaitingEwityPayments(orderRef.id).catch((err) => {
      console.warn(
        '[EwityOrderService] Failed to reconcile awaiting Ewity payment:',
        err instanceof Error ? err.message : err
      );
    });
  }

  if (statusChanged) {
    await sendStatusNotificationIfConfigured(orderRef.id, orderData, ewityStatus, nextWebsiteStatus);
  }

  return { changed, websiteStatus: nextWebsiteStatus };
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

  const { changed, websiteStatus } = await applyEwityOrderStatusUpdate(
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
    ewityStatus,
    ewityBillId: billId,
    ewityPaid: ewityPayment.isPaid,
    changed,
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
export async function reconcilePendingEwityOrders(): Promise<{
  retried: number;
  polled: number;
  changed: number;
}> {
  const cfg = getEwityConfigStatus(await getEffectiveOnlineLocationId());
  if (!cfg.configured) return { retried: 0, polled: 0, changed: 0 };

  let retried = 0;
  let polled = 0;
  let changed = 0;

  // Retry submissions marked pending_retry (bounded to 10 per tick)
  const retrySnap = await adminDb
    .collection('orders')
    .where('ewitySyncStatus', '==', 'pending_retry')
    .limit(10)
    .get();

  for (const docSnap of retrySnap.docs) {
    const attempts = Number(docSnap.data().ewitySyncAttempts) || 0;
    if (attempts >= 5) continue;
    await submitOrderToEwity(docSnap.id, 'scheduler_retry').catch(() => {});
    retried += 1;
  }

  // Poll active synced orders across Processing/Shipped, pending/accepted POS statuses,
  // and synced orders still awaiting Ewity settlement.
  const [activeSnap, awaitingSnap, posActiveSnap] = await Promise.all([
    adminDb
      .collection('orders')
      .where('ewitySyncStatus', '==', 'synced')
      .where('status', 'in', ['Processing', 'Shipped'])
      .limit(20)
      .get(),
    adminDb
      .collection('orders')
      .where('ewitySyncStatus', '==', 'synced')
      .where('ewitySettlementStatus', '==', 'awaiting_ewity_settlement')
      .limit(15)
      .get(),
    adminDb
      .collection('orders')
      .where('ewitySyncStatus', '==', 'synced')
      .where('ewityStatus', 'in', ['pending', 'accepted', 'PENDING', 'ACCEPTED'])
      .limit(15)
      .get(),
  ]);

  const pollIds = new Set<string>();
  for (const docSnap of [...activeSnap.docs, ...awaitingSnap.docs, ...posActiveSnap.docs]) {
    if (pollIds.has(docSnap.id)) continue;
    pollIds.add(docSnap.id);
    try {
      const res = await syncOrderWithEwity(docSnap.id, 'scheduler_poll');
      polled += 1;
      if (res.changed) changed += 1;
    } catch {
      polled += 1;
    }
  }

  return { retried, polled, changed };
}
