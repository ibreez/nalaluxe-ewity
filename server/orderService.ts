import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.js';
import { submitOrderToEwity } from './ewityOrderService.js';
import {
  ewitySyncProxyClient,
  isEwityProxyMode,
  redactSensitiveText,
} from './ewitySyncProxyClient.js';
import {
  assertPaymentMethodAllowedForCheckout,
  createOrderPaymentRecord,
} from './payments/paymentService.js';
import { PaymentProviderId } from './payments/types.js';
import {
  readUniqueConstraintInTx,
  writeUniqueConstraintInTx,
} from './db/uniqueConstraints.js';
import {
  isNonEmptyString,
  isPositiveInteger,
  isSafeReceiptUrl,
  isValidId,
  isValidMaldivesPhone,
} from './validation.js';
import {
  evaluateProductAvailability,
  evaluateVariantAvailability,
} from '../shared/productAvailability.js';

export interface CheckoutItemInput {
  productId: string;
  quantity: number;
  variant?: Record<string, unknown> | null;
}

export interface ShippingAddressInput {
  fullName: string;
  phoneNumber: string;
  streetAddress: string;
  island: string;
  boatName?: string | null;
  message?: string | null;
}

export interface CreateOrderInput {
  userId: string;
  userEmail: string | null;
  items: CheckoutItemInput[];
  paymentMethod: PaymentProviderId;
  fulfilmentType?: 'delivery' | 'pickup';
  discountCode?: string | null;
  receiptUrl?: string | null;
  shippingAddress: ShippingAddressInput;
  idempotencyKey?: string | null;
  saveAddressToProfile?: boolean;
}

export interface CreatedOrderResult {
  orderId: string;
  orderNumber: string;
  duplicate: boolean;
  total: number;
  subtotal: number;
  discountAmount: number;
  discountCode: string | null;
  fulfilmentType: 'delivery' | 'pickup';
  paymentMethod: PaymentProviderId;
  paymentStatus: string;
  paymentId: string | null;
  paymentReference: string | null;
  ewitySettlementStatus: string;
  status: string;
  ewityOrderId: string | null;
  ewityOrderNumber: string | null;
  ewityStatus: string | null;
  ewitySyncStatus: string;
  ewitySyncError: string | null;
  items: Array<{
    productId: string;
    ewityVariantId?: string | null;
    sku?: string | null;
    name: string;
    image: string;
    price: number;
    quantity: number;
    variant: Record<string, unknown> | null;
  }>;
}

function getPrimaryImage(images: unknown): string {
  if (!Array.isArray(images) || images.length === 0) return '';
  const first = images[0];
  if (typeof first === 'string') return first;
  if (first && typeof first === 'object' && 'url' in first) {
    const u = (first as { url?: unknown }).url;
    return typeof u === 'string' ? u : '';
  }
  return '';
}

function sanitizeVariant(variant: unknown): Record<string, unknown> | null {
  if (!variant || typeof variant !== 'object' || Array.isArray(variant)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(variant as Record<string, unknown>)) {
    if (v !== undefined) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Authoritative server-side order creation.
 * Re-reads product prices, stock, variants, and discounts from Firestore inside a transaction.
 * Never trusts prices, totals, discounts, payment status, or userId submitted by the client.
 */
export async function createServerOrder(
  input: CreateOrderInput
): Promise<CreatedOrderResult> {
  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 100) {
    throw new Error('Order must contain between 1 and 100 items.');
  }

  for (const item of input.items) {
    if (!isValidId(item.productId)) {
      throw new Error('Invalid product ID in order.');
    }
    if (!isPositiveInteger(item.quantity, 500)) {
      throw new Error('Invalid quantity in order.');
    }
  }

  if (
    input.paymentMethod !== 'cod' &&
    input.paymentMethod !== 'bank_transfer' &&
    input.paymentMethod !== 'bml'
  ) {
    throw new Error('Unsupported payment method.');
  }

  // Reject disabled or unconfigured payment methods (e.g., BML before official docs/creds).
  await assertPaymentMethodAllowedForCheckout(input.paymentMethod);

  const fulfilmentType: 'delivery' | 'pickup' =
    input.fulfilmentType === 'pickup' ? 'pickup' : 'delivery';

  if (
    !input.shippingAddress ||
    !isNonEmptyString(input.shippingAddress.fullName, 120) ||
    !isValidMaldivesPhone(input.shippingAddress.phoneNumber) ||
    (fulfilmentType === 'delivery' &&
      (!isNonEmptyString(input.shippingAddress.streetAddress, 300) ||
        !isNonEmptyString(input.shippingAddress.island, 120)))
  ) {
    throw new Error(
      fulfilmentType === 'pickup'
        ? 'Please provide your full name and a valid 7-digit Maldives mobile number for store pickup.'
        : 'Invalid or incomplete shipping address.'
    );
  }

  if (
    input.paymentMethod === 'bank_transfer' &&
    !isSafeReceiptUrl(input.receiptUrl, 900000)
  ) {
    throw new Error(
      'Valid payment receipt image (PNG, JPEG, WebP, GIF, or HTTPS link) is required for bank transfer orders.'
    );
  }

  const sanitizedIdempotencyKey =
    input.idempotencyKey && isValidId(input.idempotencyKey)
      ? `${input.userId}_${input.idempotencyKey}`
      : null;

  // Check idempotency before entering stock mutation transaction
  if (sanitizedIdempotencyKey) {
    const existingSnap = await adminDb
      .collection('orders')
      .where('idempotencyKey', '==', sanitizedIdempotencyKey)
      .limit(1)
      .get();

    if (!existingSnap.empty) {
      const d = existingSnap.docs[0].data();
      return {
        orderId: existingSnap.docs[0].id,
        orderNumber: String(d.orderNumber || `NL-${existingSnap.docs[0].id.slice(-6).toUpperCase()}`),
        duplicate: true,
        total: Number(d.total) || 0,
        subtotal: Number(d.subtotal) || 0,
        discountAmount: Number(d.discountAmount) || 0,
        discountCode: d.discountCode || null,
        fulfilmentType: d.fulfilmentType === 'pickup' ? 'pickup' : 'delivery',
        paymentMethod: d.paymentMethod,
        paymentStatus: d.paymentStatus || 'pending',
        paymentId: d.paymentId || `pay_${existingSnap.docs[0].id}`,
        paymentReference: d.paymentReference || null,
        ewitySettlementStatus: d.ewitySettlementStatus || 'pending',
        status: d.status || 'Processing',
        ewityOrderId: d.ewityOrderId || null,
        ewityOrderNumber: d.ewityOrderNumber || null,
        ewityStatus: d.ewityStatus || null,
        ewitySyncStatus: d.ewitySyncStatus || 'not_configured',
        ewitySyncError: d.ewitySyncError || null,
        items: Array.isArray(d.items) ? d.items : [],
      };
    }
  }

  const normalizedCode = input.discountCode
    ? input.discountCode.trim().toUpperCase().slice(0, 50)
    : null;

  let discountDocId: string | null = null;
  if (normalizedCode) {
    const discountQuery = await adminDb
      .collection('discountCodes')
      .where('code', '==', normalizedCode)
      .limit(1)
      .get();
    if (discountQuery.empty) {
      throw new Error('Invalid discount code.');
    }
    discountDocId = discountQuery.docs[0].id;
  }

  const sanitizedShipping = {
    fullName: input.shippingAddress.fullName.trim(),
    phoneNumber: input.shippingAddress.phoneNumber.trim(),
    streetAddress:
      fulfilmentType === 'pickup'
        ? (input.shippingAddress.streetAddress || 'Store Pickup').trim().slice(0, 300)
        : input.shippingAddress.streetAddress.trim(),
    island:
      fulfilmentType === 'pickup'
        ? (input.shippingAddress.island || 'Male').trim().slice(0, 120)
        : input.shippingAddress.island.trim(),
    boatName: input.shippingAddress.boatName
      ? String(input.shippingAddress.boatName).trim().slice(0, 120)
      : null,
    message: input.shippingAddress.message
      ? String(input.shippingAddress.message).trim().slice(0, 1000)
      : null,
  };

  const created = await adminDb.runTransaction(async (tx) => {
    // Atomic idempotency check BEFORE any reads/writes so concurrent checkout retries cannot race
    if (sanitizedIdempotencyKey) {
      const existingConstraint = await readUniqueConstraintInTx(
        tx,
        'order_idempotency',
        sanitizedIdempotencyKey
      );
      if (existingConstraint.exists && existingConstraint.targetId) {
        const dupSnap = await tx.get(
          adminDb.collection('orders').doc(existingConstraint.targetId)
        );
        if (dupSnap.exists) {
          const d = dupSnap.data() || {};
          return {
            orderId: dupSnap.id,
            orderNumber: String(d.orderNumber || `NL-${dupSnap.id.slice(-6).toUpperCase()}`),
            duplicate: true,
            total: Number(d.total) || 0,
            subtotal: Number(d.subtotal) || 0,
            discountAmount: Number(d.discountAmount) || 0,
            discountCode: (d.discountCode as string | null) || null,
            fulfilmentType: (d.fulfilmentType === 'pickup' ? 'pickup' : 'delivery') as 'delivery' | 'pickup',
            paymentMethod: (d.paymentMethod as PaymentProviderId) || input.paymentMethod,
            paymentStatus: String(d.paymentStatus || 'pending'),
            paymentId: (d.paymentId as string | null) || `pay_${dupSnap.id}`,
            paymentReference: (d.paymentReference as string | null) || null,
            ewitySettlementStatus: String(d.ewitySettlementStatus || 'pending'),
            status: String(d.status || 'Processing'),
            ewityOrderId: (d.ewityOrderId as string | null) || null,
            ewityOrderNumber: (d.ewityOrderNumber as string | null) || null,
            ewityStatus: (d.ewityStatus as string | null) || null,
            ewitySyncStatus: String(d.ewitySyncStatus || 'not_configured'),
            ewitySyncError: (d.ewitySyncError as string | null) || null,
            items: Array.isArray(d.items) ? (d.items as CreatedOrderResult['items']) : [],
          };
        }
      }
    }

    const uniqueProductIds = Array.from(new Set(input.items.map((i) => i.productId)));
    const productRefs = uniqueProductIds.map((id) =>
      adminDb.collection('products').doc(id)
    );
    const productSnaps = await Promise.all(productRefs.map((ref) => tx.get(ref)));

    const productMap = new Map<
      string,
      { ref: FirebaseFirestore.DocumentReference; data: Record<string, unknown> }
    >();
    productSnaps.forEach((snap, idx) => {
      if (!snap.exists) {
        throw new Error('One or more products no longer exist.');
      }
      productMap.set(uniqueProductIds[idx], {
        ref: snap.ref,
        data: (snap.data() || {}) as Record<string, unknown>,
      });
    });

    const discountRef = discountDocId
      ? adminDb.collection('discountCodes').doc(discountDocId)
      : null;
    const discountSnap = discountRef ? await tx.get(discountRef) : null;

    let subtotal = 0;
    const orderItems: CreatedOrderResult['items'] = [];

    for (const item of input.items) {
      const entry = productMap.get(item.productId)!;
      const pData = entry.data;
      const productName = String(pData.name || 'Product');
      const productEval = evaluateProductAvailability(pData, item.quantity);

      if (
        productEval.status === 'inactive' ||
        productEval.status === 'online_disabled' ||
        productEval.status === 'eligibility_unknown'
      ) {
        throw new Error(`${productName}: ${productEval.reason || 'currently unavailable.'}`);
      }

      const baseSalePrice =
        typeof pData.salePrice === 'number' && pData.salePrice > 0
          ? pData.salePrice
          : null;
      const basePrice = baseSalePrice ?? (Number(pData.price) || 0);
      let unitPrice = basePrice;

      const rawVariants = Array.isArray(pData.variants)
        ? (pData.variants as Array<Record<string, unknown>>).map((v) => ({ ...v }))
        : null;

      let matchedEwityVariantId: string | null = null;
      let matchedSku: string | null =
        typeof pData.sku === 'string' && pData.sku.trim() ? pData.sku.trim() : null;

      if (item.variant && rawVariants && rawVariants.length > 0) {
        const reqVariant = item.variant;
        const vIndex = rawVariants.findIndex((v) => {
          if (reqVariant.sku && v.sku === reqVariant.sku) return true;
          const vAttrs = v.attributes as Record<string, unknown> | undefined;
          if (!vAttrs) return false;
          return Object.entries(vAttrs).every(
            ([k, val]) => reqVariant[k] === val
          );
        });

        if (vIndex === -1) {
          throw new Error(`Selected variant not found for ${productName}.`);
        }

        const matchedVariant = rawVariants[vIndex];
        matchedEwityVariantId =
          matchedVariant.ewityVariantId !== undefined && matchedVariant.ewityVariantId !== null
            ? String(matchedVariant.ewityVariantId).trim() || null
            : null;
        if (typeof matchedVariant.sku === 'string' && matchedVariant.sku.trim()) {
          matchedSku = matchedVariant.sku.trim();
        }

        const varEval = evaluateVariantAvailability(pData, matchedVariant, item.quantity);
        if (!varEval.purchasable) {
          throw new Error(`${productName}: ${varEval.reason || 'currently out of stock.'}`);
        }

        if (
          typeof matchedVariant.price === 'number' &&
          matchedVariant.price > 0
        ) {
          unitPrice = matchedVariant.price;
        }

        if (varEval.tracksNumericStock && varEval.numericStock !== null) {
          const nextVariantStock = varEval.numericStock - item.quantity;
          matchedVariant.stock = nextVariantStock;
          if (nextVariantStock <= 0) {
            matchedVariant.outOfStock = true;
            matchedVariant.stockState = 'out_of_stock';
            matchedVariant.available = false;
          }
          pData.variants = rawVariants;
          pData.stock = rawVariants.reduce(
            (sum, v) => sum + (Number(v.stock) || 0),
            0
          );
          pData.__stockModified = true;
        }
      } else {
        if (!productEval.purchasable) {
          throw new Error(`${productName}: ${productEval.reason || 'currently out of stock.'}`);
        }
        if (productEval.tracksNumericStock && productEval.numericStock !== null) {
          pData.stock = productEval.numericStock - item.quantity;
          pData.__stockModified = true;
        }
        if (rawVariants && rawVariants.length === 1) {
          matchedEwityVariantId =
            rawVariants[0].ewityVariantId !== undefined && rawVariants[0].ewityVariantId !== null
              ? String(rawVariants[0].ewityVariantId).trim() || null
              : null;
        }
      }

      if (unitPrice < 0 || !Number.isFinite(unitPrice)) {
        throw new Error(`Invalid price configured for ${String(pData.name || 'product')}.`);
      }

      subtotal += unitPrice * item.quantity;

      orderItems.push({
        productId: item.productId,
        ewityVariantId: matchedEwityVariantId,
        sku: matchedSku,
        name: String(pData.name || 'Unknown Product'),
        image: getPrimaryImage(pData.images),
        price: unitPrice,
        quantity: item.quantity,
        variant: sanitizeVariant(item.variant),
      });
    }

    let discountAmount = 0;
    let appliedCode: string | null = null;

    if (discountRef && discountSnap) {
      if (!discountSnap.exists) {
        throw new Error('Discount code no longer exists.');
      }
      const dData = discountSnap.data() || {};
      const nowMs = Timestamp.now().toMillis();
      const startMs = dData.startDate?.toMillis ? dData.startDate.toMillis() : 0;
      const endMs = dData.endDate?.toMillis ? dData.endDate.toMillis() : Infinity;

      if (!dData.isActive) {
        throw new Error('Discount code is no longer active.');
      }
      if (nowMs < startMs || nowMs > endMs) {
        throw new Error('Discount code has expired or is not yet valid.');
      }
      if (
        typeof dData.usageLimit === 'number' &&
        dData.usageLimit > 0 &&
        (Number(dData.usageCount) || 0) >= dData.usageLimit
      ) {
        throw new Error('Discount code usage limit reached.');
      }
      if (
        typeof dData.minOrderAmount === 'number' &&
        subtotal < dData.minOrderAmount
      ) {
        throw new Error(
          `Minimum order amount of MVR ${dData.minOrderAmount} required for this code.`
        );
      }

      discountAmount =
        dData.type === 'percentage'
          ? subtotal * ((Number(dData.value) || 0) / 100)
          : Number(dData.value) || 0;
      discountAmount = Math.min(subtotal, Math.max(0, discountAmount));
      appliedCode = String(dData.code || normalizedCode);

      tx.update(discountRef, {
        usageCount: FieldValue.increment(1),
      });
    }

    const total = Math.max(0, Number((subtotal - discountAmount).toFixed(2)));
    const roundedSubtotal = Number(subtotal.toFixed(2));
    const roundedDiscount = Number(discountAmount.toFixed(2));

    for (const entry of productMap.values()) {
      if (!entry.data.__stockModified) continue;
      const postEval = evaluateProductAvailability(entry.data, 1);
      tx.update(entry.ref, {
        stock: Number(entry.data.stock) || 0,
        variants: entry.data.variants || null,
        outOfStock: postEval.stockState === 'out_of_stock',
        stockState: postEval.stockState,
        isAvailable: postEval.purchasable,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }

    const orderRef = adminDb.collection('orders').doc();
    const orderNumber = `NL-${orderRef.id.slice(-6).toUpperCase()}`;

    tx.set(orderRef, {
      orderNumber,
      userId: input.userId,
      userEmail: input.userEmail,
      items: orderItems,
      total,
      subtotal: roundedSubtotal,
      discountAmount: roundedDiscount,
      discountCode: appliedCode,
      currency: 'MVR',
      fulfilmentType,
      status: 'Processing',
      paymentMethod: input.paymentMethod,
      paymentStatus: 'pending',
      receiptUrl:
        input.paymentMethod === 'bank_transfer' ? input.receiptUrl || null : null,
      shippingAddress: sanitizedShipping,
      customerNotes: sanitizedShipping.message,
      idempotencyKey: sanitizedIdempotencyKey,
      ewityOrderId: null,
      ewityOrderNumber: null,
      ewityStatus: null,
      ewitySyncStatus: 'not_configured',
      ewitySyncAttempts: 0,
      ewitySyncError: null,
      statusHistory: [
        {
          status: 'Processing',
          ewityStatus: null,
          source: 'website',
          note: `Order placed via website (${fulfilmentType})`,
          at: new Date().toISOString(),
        },
      ],
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    if (sanitizedIdempotencyKey) {
      writeUniqueConstraintInTx(tx, {
        scope: 'order_idempotency',
        value: sanitizedIdempotencyKey,
        targetCollection: 'orders',
        targetId: orderRef.id,
      });
    }

    if (input.saveAddressToProfile && fulfilmentType === 'delivery') {
      const userRef = adminDb.collection('users').doc(input.userId);
      tx.set(userRef, { address: sanitizedShipping }, { merge: true });
    }

    return {
      orderId: orderRef.id,
      orderNumber,
      duplicate: false,
      total,
      subtotal: roundedSubtotal,
      discountAmount: roundedDiscount,
      discountCode: appliedCode,
      fulfilmentType,
      paymentMethod: input.paymentMethod,
      paymentStatus: 'pending',
      paymentId: `pay_${orderRef.id}`,
      paymentReference: null,
      ewitySettlementStatus:
        input.paymentMethod === 'bank_transfer' ? 'not_applicable' : 'pending',
      status: 'Processing',
      ewityOrderId: null,
      ewityOrderNumber: null,
      ewityStatus: null,
      ewitySyncStatus: 'not_configured',
      ewitySyncError: null,
      items: orderItems,
    };
  });

  if (created.duplicate) {
    return created;
  }

  // Create linked payment record in `payments` collection (COD always stays pending/unpaid).
  const paymentRecord = await createOrderPaymentRecord({
    orderId: created.orderId,
    orderNumber: created.orderNumber,
    userId: input.userId,
    userEmail: input.userEmail,
    provider: input.paymentMethod,
    amount: created.total,
    currency: 'MVR',
    idempotencyKey: sanitizedIdempotencyKey,
    actorUid: input.userId,
  });

  // Submit to Ewity POS right after local order creation commits.
  // In proxy mode, delegate over OIDC to ewity-sync so nalaluxe holds no Ewity credentials.
  // Never discards the customer's local order if Ewity/ewity-sync is unconfigured or temporarily unreachable.
  const ewityResult = isEwityProxyMode()
    ? await ewitySyncProxyClient
        .submitOrder(created.orderId, { uid: 'checkout', email: null })
        .then((res) => ({
          syncStatus: String(res.syncStatus || 'failed'),
          ewityOrderId: (res.ewityOrderId as string | null | undefined) ?? null,
          ewityOrderNumber: (res.ewityOrderNumber as string | null | undefined) ?? null,
          ewityStatus: (res.ewityStatus as string | null | undefined) ?? null,
          error: typeof res.error === 'string' ? redactSensitiveText(res.error) : null,
        }))
        .catch((err) => ({
          syncStatus: 'failed' as const,
          ewityOrderId: null,
          ewityOrderNumber: null,
          ewityStatus: null,
          error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
        }))
    : await submitOrderToEwity(created.orderId, 'checkout').catch((err) => ({
        syncStatus: 'failed' as const,
        ewityOrderId: null,
        ewityOrderNumber: null,
        ewityStatus: null,
        error: err instanceof Error ? err.message : String(err),
      }));

  return {
    ...created,
    paymentId: paymentRecord.paymentId,
    paymentReference: paymentRecord.providerReference,
    paymentStatus: paymentRecord.status,
    ewitySettlementStatus: paymentRecord.ewitySettlementStatus,
    ewityOrderId: ewityResult.ewityOrderId,
    ewityOrderNumber: ewityResult.ewityOrderNumber,
    ewityStatus: ewityResult.ewityStatus,
    ewitySyncStatus: ewityResult.syncStatus,
    ewitySyncError: ewityResult.error || null,
  };
}
