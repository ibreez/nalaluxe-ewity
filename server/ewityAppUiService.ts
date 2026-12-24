import crypto from 'crypto';
import { adminDb } from './firebaseAdmin.js';
import {
  EwityConfigError,
  getEwityConfig,
  getEwityConfigStatus,
} from './ewityClient.js';
import {
  getEffectiveOnlineLocationId,
  runFullCatalogueSync,
} from './ewityCatalogueSyncService.js';
import {
  reconcilePendingEwityOrders,
  syncOrderWithEwity,
} from './ewityOrderService.js';
import { reconcileAwaitingEwityPayments } from './payments/paymentService.js';
import { isValidId } from './validation.js';

export type EwityTone = 'default' | 'info' | 'success' | 'warning' | 'danger';
export type EwityBannerTone = 'info' | 'success' | 'warning' | 'danger';

export interface EwityContextClaims {
  company?: {
    id?: string | number;
    name?: string;
    domain?: string;
  } | null;
  install?: {
    store_id?: string;
    external_account_id?: string | null;
  } | null;
  user?: {
    id?: string | number;
    name?: string;
  } | null;
  aud?: string;
  exp?: number;
  jti?: string;
}

function clamp(text: unknown, maxLen: number): string {
  const s = text === undefined || text === null ? '' : String(text).trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function formatMvr(value: unknown): string {
  const num = Number(value);
  const safe = Number.isFinite(num) ? num : 0;
  return `MVR ${safe.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function toIsoDisplay(raw: unknown): string {
  if (!raw) return '—';
  if (typeof raw === 'object' && raw !== null && 'toDate' in raw) {
    const d = (raw as { toDate: () => Date }).toDate();
    return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
  if (typeof raw === 'string') {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    }
    return clamp(raw, 40) || '—';
  }
  return '—';
}

function mapPosTone(statusRaw: unknown): EwityTone {
  const s = String(statusRaw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'completed' || s === 'delivered' || s === 'accepted') return 'success';
  if (s === 'on_delivery' || s === 'out_for_delivery' || s === 'ready' || s === 'ready_for_pickup' || s === 'preparing') {
    return 'info';
  }
  if (s === 'cancelled' || s === 'canceled' || s === 'rejected' || s === 'declined') {
    return 'danger';
  }
  return 'warning';
}

function mapPaymentTone(statusRaw: unknown, settlementRaw: unknown): EwityTone {
  const status = String(statusRaw || '').trim().toLowerCase();
  const settlement = String(settlementRaw || '').trim().toLowerCase();
  if (settlement === 'settled' || status === 'successful' || status === 'paid') return 'success';
  if (settlement === 'needs_manual_review' || status === 'failed' || status === 'cancelled') return 'danger';
  if (settlement === 'awaiting_ewity_settlement' || status === 'awaiting_ewity_settlement') return 'info';
  return 'warning';
}

function formatPaymentLabel(statusRaw: unknown, settlementRaw: unknown): string {
  const settlement = String(settlementRaw || '').trim().toLowerCase();
  if (settlement === 'settled') return 'Settled';
  if (settlement === 'awaiting_ewity_settlement') return 'Awaiting Ewity';
  if (settlement === 'needs_manual_review') return 'Needs Review';
  const status = String(statusRaw || 'pending').trim().replace(/_/g, ' ');
  return clamp(status.charAt(0).toUpperCase() + status.slice(1), 40);
}

/**
 * Verifies Ewity's short-lived HS256 `X-Ewity-Context` JWT using `EWITY_WEBHOOK_SECRET`.
 * Uses constant-time signature comparison and enforces `exp`.
 */
export function verifyEwityContextJwt(
  token: string | undefined,
  nowUnixSec: number = Math.floor(Date.now() / 1000)
): { ok: true; claims: EwityContextClaims } | { ok: false; reason: string } {
  const { webhookSecret } = getEwityConfig();
  if (!webhookSecret) {
    return { ok: false, reason: 'EWITY_WEBHOOK_SECRET is not configured on the server.' };
  }
  if (!token || !token.trim()) {
    return { ok: false, reason: 'Missing X-Ewity-Context header.' };
  }
  const parts = token.trim().split('.');
  if (parts.length !== 3) {
    return { ok: false, reason: 'Malformed X-Ewity-Context JWT.' };
  }
  const [headerB64, payloadB64, signatureB64] = parts;

  let header: { alg?: string };
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as { alg?: string };
  } catch {
    return { ok: false, reason: 'Invalid X-Ewity-Context JWT header.' };
  }
  if (header.alg !== 'HS256') {
    return { ok: false, reason: 'Unsupported X-Ewity-Context JWT algorithm.' };
  }

  const expectedSigB64 = crypto
    .createHmac('sha256', webhookSecret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');
  const providedBuf = Buffer.from(signatureB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSigB64, 'utf8');
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { ok: false, reason: 'Invalid X-Ewity-Context JWT signature.' };
  }

  let claims: EwityContextClaims;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as EwityContextClaims;
  } catch {
    return { ok: false, reason: 'Invalid X-Ewity-Context JWT payload.' };
  }

  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp < nowUnixSec - 5) {
    return { ok: false, reason: 'Expired X-Ewity-Context JWT.' };
  }

  return { ok: true, claims };
}

/**
 * Returns the top-level Ewity App UI page document (tabs-only per closed v1 schema).
 */
export function buildAppUiPageDocument() {
  return {
    version: 1,
    title: 'NalaLuxe Storefront',
    tabs: [
      { key: 'overview', label: 'Overview' },
      { key: 'orders', label: 'Orders' },
      { key: 'products', label: 'Products' },
    ],
  };
}

/**
 * Builds an async tab-content document (`version: 1`, `components` only — no `title`/`tabs`).
 */
export async function buildAppUiTabDocument(
  tabKey: string,
  claims?: EwityContextClaims | null
): Promise<{ version: 1; components: Array<Record<string, unknown>> }> {
  const effectiveLocationId = await getEffectiveOnlineLocationId().catch(() => '');
  const cfgStatus = getEwityConfigStatus(effectiveLocationId);

  if (tabKey === 'orders') {
    const ordersSnap = await adminDb
      .collection('orders')
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get();

    const rows = ordersSnap.docs
      .map((doc) => ({ id: doc.id, ...(doc.data() || {}) }) as Record<string, unknown>)
      .filter((o) => Boolean(o.ewityOrderId) || o.ewitySyncStatus === 'pending_retry')
      .slice(0, 40)
      .map((o) => {
        const posStatus = String(o.ewityStatus || o.ewitySyncStatus || 'pending');
        const payLabel = formatPaymentLabel(o.paymentStatus, o.ewitySettlementStatus);
        return {
          order_id: o.id,
          order_ref: clamp(o.ewityOrderNumber || o.ewityOrderId || '—', 40),
          order_number: clamp(o.orderNumber || `NL-${String(o.id).slice(-6).toUpperCase()}`, 40),
          total: formatMvr(o.total),
          pos_status: clamp(posStatus.replace(/[_-]+/g, ' '), 30),
          pos_tone: mapPosTone(posStatus),
          payment_status: payLabel,
          pay_tone: mapPaymentTone(o.paymentStatus, o.ewitySettlementStatus),
          bill_id: clamp(o.ewityBillId || '—', 40),
        };
      });

    return {
      version: 1,
      components: [
        {
          type: 'HeaderView',
          title: 'Online Orders',
          subtitle: 'Recent storefront orders linked with Ewity POS.',
          actions: [
            { type: 'app_action', action_id: 'poll_orders', label: 'Sync Orders', tone: 'info' },
            { type: 'refresh', label: 'Refresh' },
          ],
        },
        {
          type: 'Table',
          title: 'Recent Ewity Orders',
          columns: [
            { key: 'order_ref', label: 'POS Ref' },
            { key: 'order_number', label: 'Web Order' },
            { key: 'total', label: 'Total', align: 'right' },
            { key: 'pos_status', label: 'POS Status', tone_key: 'pos_tone' },
            { key: 'payment_status', label: 'Payment', tone_key: 'pay_tone' },
            { key: 'bill_id', label: 'Bill ID' },
          ],
          rows,
          empty_text: 'No Ewity-linked web orders yet.',
          row_action: {
            type: 'app_action',
            action_id: 'order_details',
          },
        },
      ],
    };
  }

  if (tabKey === 'products') {
    const productsSnap = await adminDb
      .collection('products')
      .where('syncSource', '==', 'ewity')
      .limit(100)
      .get();

    const rows = productsSnap.docs
      .map((doc) => ({ id: doc.id, ...(doc.data() || {}) }) as Record<string, unknown>)
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))
      .slice(0, 100)
      .map((p) => {
        const available = p.isActive !== false && p.isAvailable !== false && p.outOfStock !== true;
        const hasStockCount = p.hasStockCount === true;
        return {
          product_id: p.id,
          name: clamp(p.name || 'Unnamed Product', 80),
          price: formatMvr(p.price),
          availability: available ? 'Available' : 'Unavailable',
          avail_tone: (available ? 'success' : 'warning') as EwityTone,
          stock: hasStockCount ? Number(p.stock || 0) : 'Ewity Managed',
          sku: clamp(p.sku || '—', 40),
        };
      });

    return {
      version: 1,
      components: [
        {
          type: 'HeaderView',
          title: 'Synced Catalogue',
          subtitle: 'Products synchronized from your Ewity online location.',
          actions: [
            { type: 'app_action', action_id: 'sync_catalogue', label: 'Sync Catalogue', tone: 'info' },
            { type: 'refresh', label: 'Refresh' },
          ],
        },
        {
          type: 'Table',
          title: 'Ewity Products',
          columns: [
            { key: 'name', label: 'Product' },
            { key: 'price', label: 'Price', align: 'right' },
            { key: 'availability', label: 'Status', tone_key: 'avail_tone' },
            { key: 'stock', label: 'Stock', align: 'right' },
            { key: 'sku', label: 'SKU' },
          ],
          rows,
          empty_text: 'No Ewity products synced yet. Click Sync Catalogue to import.',
        },
      ],
    };
  }

  // Default: `overview` tab
  const [productsSnap, ordersSnap, awaitingSnap, statusSnap] = await Promise.all([
    adminDb.collection('products').where('syncSource', '==', 'ewity').get(),
    adminDb.collection('orders').where('ewitySyncStatus', '==', 'synced').get(),
    adminDb
      .collection('orders')
      .where('ewitySettlementStatus', '==', 'awaiting_ewity_settlement')
      .get(),
    adminDb.doc('settings/ewity_status').get(),
  ]);

  const activeProducts = productsSnap.docs.filter((d) => {
    const data = d.data() || {};
    return data.isActive !== false;
  }).length;

  const statusData = statusSnap.exists ? statusSnap.data() || {} : {};
  const lastSyncDisplay = toIsoDisplay(
    statusData.lastSuccessAt || statusData.lastSuccessfulSyncAt || statusData.lastRunCompletedAt
  );
  const companyLabel = clamp(
    claims?.company?.name || claims?.company?.domain || 'NalaLuxe',
    80
  );
  const awaitingCount = awaitingSnap.size;

  const bannerTone: EwityBannerTone = !cfgStatus.configured
    ? 'warning'
    : awaitingCount > 0
      ? 'info'
      : 'success';
  const bannerTitle = !cfgStatus.configured
    ? 'Storefront connection incomplete'
    : awaitingCount > 0
      ? `${awaitingCount} order(s) awaiting Ewity settlement`
      : 'Storefront sync is healthy';
  const bannerMessage = !cfgStatus.configured
    ? `Missing server environment variable(s): ${cfgStatus.missingVars.join(', ')}.`
    : awaitingCount > 0
      ? 'Orders pending acceptance or settlement will reconcile automatically via webhook and background polling.'
      : `Catalogue syncs every ${cfgStatus.syncIntervalMinutes} min and order statuses poll every ${cfgStatus.orderPollIntervalSeconds}s.`;

  return {
    version: 1,
    components: [
      {
        type: 'HeaderView',
        title: 'NalaLuxe Storefront',
        subtitle: clamp(
          `${companyLabel}${effectiveLocationId ? ` · Location ${effectiveLocationId}` : ''}`,
          120
        ),
        stats: [
          { label: 'Active Products', value: activeProducts, tone: 'info' },
          { label: 'Ewity Synced', value: productsSnap.size, tone: 'default' },
          { label: 'Synced Orders', value: ordersSnap.size, tone: 'default' },
          {
            label: 'Awaiting Settlement',
            value: awaitingCount,
            tone: awaitingCount > 0 ? 'warning' : 'success',
          },
        ],
        actions: [
          { type: 'app_action', action_id: 'sync_catalogue', label: 'Sync Catalogue', tone: 'info' },
          { type: 'app_action', action_id: 'poll_orders', label: 'Sync Orders' },
          { type: 'refresh', label: 'Refresh' },
        ],
      },
      {
        type: 'Banner',
        tone: bannerTone,
        title: clamp(bannerTitle, 120),
        message: clamp(bannerMessage, 500),
      },
      {
        type: 'DetailCard',
        title: 'Integration Status',
        columns: 2,
        items: [
          {
            label: 'Connection',
            value: cfgStatus.configured ? 'Connected' : 'Setup Required',
            tone: cfgStatus.configured ? 'success' : 'warning',
          },
          {
            label: 'Online Location ID',
            value: effectiveLocationId || 'Not set',
          },
          {
            label: 'Catalogue Sync Interval',
            value: `Every ${cfgStatus.syncIntervalMinutes} min`,
          },
          {
            label: 'Order Status Poll',
            value: `Every ${cfgStatus.orderPollIntervalSeconds}s`,
          },
          {
            label: 'Last Catalogue Sync',
            value: lastSyncDisplay,
          },
          {
            label: 'Webhook Verification',
            value: cfgStatus.webhookConfigured ? 'Enabled' : 'Not configured',
            tone: cfgStatus.webhookConfigured ? 'success' : 'warning',
          },
        ],
      },
    ],
  };
}

/**
 * Builds a components-only drill-down document for a single Ewity-linked order.
 */
async function buildOrderDetailsDocument(orderId: string) {
  const orderSnap = await adminDb.collection('orders').doc(orderId).get();
  if (!orderSnap.exists) {
    return null;
  }
  const o = (orderSnap.data() || {}) as Record<string, unknown>;
  const posStatus = String(o.ewityStatus || o.ewitySyncStatus || 'pending');
  const orderNumber = clamp(o.orderNumber || `NL-${orderId.slice(-6).toUpperCase()}`, 60);
  const posRef = clamp(o.ewityOrderNumber || o.ewityOrderId || '—', 60);
  const items = Array.isArray(o.items) ? (o.items as Array<Record<string, unknown>>) : [];

  const itemRows = items.slice(0, 50).map((it) => ({
    name: clamp(it.name || 'Item', 80),
    qty: Number(it.quantity || 1),
    price: formatMvr(it.price),
    line_total: formatMvr(Number(it.price || 0) * Number(it.quantity || 1)),
  }));

  return {
    version: 1,
    title: clamp(`Order ${posRef !== '—' ? posRef : orderNumber}`, 120),
    components: [
      {
        type: 'HeaderView',
        title: clamp(`Order ${posRef !== '—' ? posRef : orderNumber}`, 120),
        subtitle: clamp(`Web order #${orderNumber}`, 120),
        stats: [
          { label: 'Total', value: formatMvr(o.total), tone: 'info' },
          { label: 'POS Status', value: clamp(posStatus.replace(/[_-]+/g, ' '), 30), tone: mapPosTone(posStatus) },
          {
            label: 'Payment',
            value: formatPaymentLabel(o.paymentStatus, o.ewitySettlementStatus),
            tone: mapPaymentTone(o.paymentStatus, o.ewitySettlementStatus),
          },
        ],
        actions: [
          {
            type: 'app_action',
            action_id: 'refresh_order',
            label: 'Refresh Status',
            payload: { order_id: orderId },
            tone: 'info',
          },
          {
            type: 'app_action',
            action_id: 'back_to_orders',
            label: 'Back',
          },
        ],
      },
      {
        type: 'DetailCard',
        title: 'Order Summary',
        columns: 2,
        items: [
          { label: 'Web Order #', value: orderNumber },
          { label: 'Ewity POS Ref', value: posRef },
          { label: 'Fulfilment', value: clamp(String(o.fulfilmentType || 'delivery'), 30) },
          { label: 'Website Status', value: clamp(String(o.status || 'Processing'), 30) },
          { label: 'Bill ID', value: clamp(o.ewityBillId || '—', 60) },
          { label: 'Payment Method', value: clamp(String(o.paymentMethod || 'cod').toUpperCase(), 20) },
          { label: 'Last Synced', value: toIsoDisplay(o.ewityLastSyncedAt) },
          { label: 'Created', value: toIsoDisplay(o.createdAt) },
        ],
      },
      {
        type: 'Table',
        title: 'Items',
        columns: [
          { key: 'name', label: 'Item' },
          { key: 'qty', label: 'Qty', align: 'right' },
          { key: 'price', label: 'Unit Price', align: 'right' },
          { key: 'line_total', label: 'Subtotal', align: 'right' },
        ],
        rows: itemRows,
        empty_text: 'No line items found.',
      },
    ],
  };
}

/**
 * Handles POST actions submitted from inside the Ewity App UI window.
 */
export async function handleAppUiAction(params: {
  actionId: string;
  payload?: Record<string, unknown>;
  claims?: EwityContextClaims | null;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const actionId = params.actionId.trim();
  const payload = params.payload && typeof params.payload === 'object' ? params.payload : {};
  const actor = params.claims?.user?.id
    ? `ewity_app_ui:${String(params.claims.user.id)}`
    : 'ewity_app_ui';

  try {
    if (actionId === 'sync_catalogue') {
      const res = await runFullCatalogueSync('manual', actor);
      const c = res.counts;
      return {
        status: 200,
        body: {
          toast: {
            tone: 'success',
            message: clamp(
              `Synced ${c.fetched} products (${c.created} new, ${c.updated} updated).`,
              300
            ),
          },
          refresh: true,
        },
      };
    }

    if (actionId === 'poll_orders') {
      const [orderStats, paymentStats] = await Promise.all([
        reconcilePendingEwityOrders(),
        reconcileAwaitingEwityPayments(),
      ]);
      return {
        status: 200,
        body: {
          toast: {
            tone: 'success',
            message: clamp(
              `Checked ${orderStats.polled} order(s) (${orderStats.changed} updated, ${paymentStats.settled} settled).`,
              300
            ),
          },
          refresh: true,
        },
      };
    }

    if (actionId === 'back_to_orders') {
      return {
        status: 200,
        body: { refresh: true },
      };
    }

    if (actionId === 'order_details') {
      const orderId = typeof payload.order_id === 'string' ? payload.order_id.trim() : '';
      if (!isValidId(orderId)) {
        return { status: 422, body: { message: 'Missing or invalid order_id.' } };
      }
      const ui = await buildOrderDetailsDocument(orderId);
      if (!ui) {
        return { status: 422, body: { message: 'Order was not found.' } };
      }
      return { status: 200, body: { ui } };
    }

    if (actionId === 'refresh_order') {
      const orderId = typeof payload.order_id === 'string' ? payload.order_id.trim() : '';
      if (!isValidId(orderId)) {
        return { status: 422, body: { message: 'Missing or invalid order_id.' } };
      }
      const synced = await syncOrderWithEwity(orderId, actor);
      const ui = await buildOrderDetailsDocument(orderId);
      return {
        status: 200,
        body: {
          toast: {
            tone: 'success',
            message: clamp(
              `Refreshed from Ewity: ${synced.ewityStatus || 'pending'}${synced.ewityBillId ? ` · Bill ${synced.ewityBillId}` : ''}.`,
              300
            ),
          },
          ...(ui ? { ui } : { refresh: true }),
        },
      };
    }

    return {
      status: 422,
      body: { message: `Unsupported action "${clamp(actionId, 60)}".` },
    };
  } catch (err) {
    if (err instanceof EwityConfigError) {
      return { status: 422, body: { message: clamp(err.message, 300) } };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { status: 422, body: { message: clamp(msg || 'Action failed.', 300) } };
  }
}
