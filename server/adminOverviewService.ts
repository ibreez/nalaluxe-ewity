import { adminDb } from './firebaseAdmin.js';
import { getEwityConfigStatus } from './ewityClient.js';
import {
  EwitySyncMode,
  ewitySyncProxyClient,
  getEwitySyncMode,
  redactSensitiveText,
} from './ewitySyncProxyClient.js';
import type { EwityActorContext } from './ewitySyncAuth.js';
import { getAllProviderConfigStatuses } from './payments/paymentService.js';
import { PHASE4_MIGRATIONS } from './db/migrations.js';

export type OverviewRangeDays = 7 | 30 | 90;

export interface AdminOverviewDeps {
  db?: typeof adminDb;
  getSyncModeFn?: () => EwitySyncMode;
  getLocalConfigStatusFn?: typeof getEwityConfigStatus;
  getOwnerStatusFn?: (actor?: EwityActorContext) => Promise<Record<string, unknown>>;
  getPaymentProviderConfigsFn?: typeof getAllProviderConfigStatuses;
  ownerStatusTimeoutMs?: number;
}

export interface AdminOverviewOptions {
  actor?: EwityActorContext;
  deps?: AdminOverviewDeps;
}

const DEFAULT_OWNER_STATUS_TIMEOUT_MS = 5_000;

interface OverviewEwityIntegrationStatus {
  configured: boolean;
  hasToken: boolean;
  hasLocationId: boolean;
  webhookConfigured: boolean;
  lastSyncStatus: string | null;
  lastSyncAt: string | null;
  failedOrdersCount: number;
  managedBy: 'ewity-sync' | 'local';
  serviceStatus: 'available' | 'unavailable';
  statusMessage: string | null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('ewity-sync status check timed out.');
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function resolveOverviewEwityStatus(params: {
  syncMode: EwitySyncMode;
  localLastSyncStatus: string | null;
  localLastSyncAt: string | null;
  failedOrdersCount: number;
  actor?: EwityActorContext;
  getLocalConfigStatusFn: typeof getEwityConfigStatus;
  getOwnerStatusFn: (actor?: EwityActorContext) => Promise<Record<string, unknown>>;
  timeoutMs: number;
}): Promise<OverviewEwityIntegrationStatus> {
  if (params.syncMode === 'proxy') {
    try {
      const rawState = await withTimeout(
        params.getOwnerStatusFn(params.actor),
        params.timeoutMs
      );
      const ownerConfig =
        rawState?.config && typeof rawState.config === 'object'
          ? (rawState.config as Record<string, unknown>)
          : {};
      const ownerStatus =
        rawState?.status && typeof rawState.status === 'object'
          ? (rawState.status as Record<string, unknown>)
          : {};
      const hasConfigPayload =
        Object.keys(ownerConfig).length > 0 && typeof ownerConfig.configured === 'boolean';

      if (!hasConfigPayload) {
        return {
          configured: false,
          hasToken: false,
          hasLocationId: false,
          webhookConfigured: false,
          lastSyncStatus: params.localLastSyncStatus,
          lastSyncAt: params.localLastSyncAt,
          failedOrdersCount: params.failedOrdersCount,
          managedBy: 'ewity-sync',
          serviceStatus: 'unavailable',
          statusMessage:
            'Managed by ewity-sync service (owner status response unavailable).',
        };
      }

      const configured = Boolean(ownerConfig.configured);
      return {
        configured,
        hasToken: Boolean(ownerConfig.hasToken),
        hasLocationId: Boolean(ownerConfig.hasOnlineLocationId || ownerConfig.selectedLocationId),
        webhookConfigured: Boolean(ownerConfig.webhookConfigured),
        lastSyncStatus:
          typeof ownerStatus.lastSyncStatus === 'string'
            ? ownerStatus.lastSyncStatus
            : params.localLastSyncStatus,
        lastSyncAt:
          typeof ownerStatus.lastSuccessAt === 'string'
            ? ownerStatus.lastSuccessAt
            : params.localLastSyncAt,
        failedOrdersCount: params.failedOrdersCount,
        managedBy: 'ewity-sync',
        serviceStatus: 'available',
        statusMessage: configured
          ? 'Managed by ewity-sync service.'
          : 'Managed by ewity-sync service (awaiting configuration).',
      };
    } catch (err) {
      const safeDetail = err instanceof Error ? redactSensitiveText(err.message) : '';
      return {
        configured: false,
        hasToken: false,
        hasLocationId: false,
        webhookConfigured: false,
        lastSyncStatus: params.localLastSyncStatus,
        lastSyncAt: params.localLastSyncAt,
        failedOrdersCount: params.failedOrdersCount,
        managedBy: 'ewity-sync',
        serviceStatus: 'unavailable',
        statusMessage: safeDetail
          ? 'Managed by ewity-sync service (live status temporarily unavailable).'
          : 'Managed by ewity-sync service (status unavailable).',
      };
    }
  }

  const ewityCfg = params.getLocalConfigStatusFn();
  return {
    configured: ewityCfg.configured,
    hasToken: ewityCfg.hasToken,
    hasLocationId: ewityCfg.hasOnlineLocationId,
    webhookConfigured: ewityCfg.webhookConfigured,
    lastSyncStatus: params.localLastSyncStatus,
    lastSyncAt: params.localLastSyncAt,
    failedOrdersCount: params.failedOrdersCount,
    managedBy: 'local',
    serviceStatus: 'available',
    statusMessage: null,
  };
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'object' && value !== null && 'toDate' in value && typeof (value as { toDate: () => Date }).toDate === 'function') {
    const d = (value as { toDate: () => Date }).toDate();
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function dayKey(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dayLabel(d: Date, days: OverviewRangeDays): string {
  return d.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: days <= 7 ? 'short' : 'short',
    timeZone: 'UTC',
  });
}

function pctChange(current: number, previous: number): number | null {
  if (previous <= 0) return current > 0 ? null : 0;
  return Number((((current - previous) / previous) * 100).toFixed(1));
}

function findDuplicateCount(values: string[]): number {
  const counts = new Map<string, number>();
  for (const raw of values) {
    const k = raw.trim();
    if (!k) continue;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  let dupGroups = 0;
  for (const c of counts.values()) {
    if (c > 1) dupGroups += 1;
  }
  return dupGroups;
}

/**
 * Computes a complete, live server-side admin dashboard overview directly
 * from existing Firestore collections without mutating any records or exposing secrets.
 */
export async function getAdminOverview(rawDays: unknown, options: AdminOverviewOptions = {}) {
  const days: OverviewRangeDays =
    Number(rawDays) === 30 ? 30 : Number(rawDays) === 90 ? 90 : 7;

  const db = options.deps?.db || adminDb;
  const syncMode = (options.deps?.getSyncModeFn || getEwitySyncMode)();
  const getLocalConfigStatusFn =
    options.deps?.getLocalConfigStatusFn || getEwityConfigStatus;
  const getOwnerStatusFn =
    options.deps?.getOwnerStatusFn ||
    ((actor) => ewitySyncProxyClient.getStatus(actor));
  const getPaymentProviderConfigsFn =
    options.deps?.getPaymentProviderConfigsFn || getAllProviderConfigStatuses;
  const ownerStatusTimeoutMs =
    options.deps?.ownerStatusTimeoutMs ?? DEFAULT_OWNER_STATUS_TIMEOUT_MS;

  const now = new Date();
  const startOfTodayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const rangeStartMs = startOfTodayUtc - (days - 1) * 86_400_000;
  const prevRangeStartMs = rangeStartMs - days * 86_400_000;

  const [
    ordersSnap,
    paymentsSnap,
    productsSnap,
    categoriesCountSnap,
    usersSnap,
    migrationsSnap,
    constraintsCountSnap,
    ewityLogsSnap,
    reconciliationsSnap,
    auditLogsSnap,
    paymentConfigs,
  ] = await Promise.all([
    db
      .collection('orders')
      .select(
        'orderNumber',
        'userId',
        'userEmail',
        'total',
        'status',
        'fulfilmentType',
        'paymentMethod',
        'paymentStatus',
        'ewityOrderId',
        'ewitySyncStatus',
        'ewitySettlementStatus',
        'refundStatus',
        'idempotencyKey',
        'shippingAddress',
        'createdAt'
      )
      .get(),
    db
      .collection('payments')
      .select(
        'orderId',
        'provider',
        'providerReference',
        'amount',
        'status',
        'ewitySettlementStatus',
        'refundStatus',
        'createdAt'
      )
      .get(),
    db
      .collection('products')
      .select('name', 'stock', 'price', 'category', 'images', 'imageUrl', 'ewityProductId', 'syncSource', 'isActive', 'variants')
      .get(),
    db.collection('categories').count().get(),
    db.collection('users').select('name', 'email', 'role', 'createdAt').get(),
    db.collection('schema_migrations').get(),
    db.collection('unique_constraints').count().get(),
    db.collection('ewity_sync_logs').orderBy('createdAt', 'desc').limit(1).get(),
    db.collection('payment_reconciliations').orderBy('createdAt', 'desc').limit(5).get(),
    db.collection('audit_logs').orderBy('createdAt', 'desc').limit(10).get(),
    getPaymentProviderConfigsFn(),
  ]);

  // --- Orders & Revenue Trend ---
  const buckets = new Map<string, { key: string; name: string; revenue: number; orders: number }>();
  for (let i = 0; i < days; i += 1) {
    const d = new Date(rangeStartMs + i * 86_400_000);
    const k = dayKey(d);
    buckets.set(k, { key: k, name: dayLabel(d, days), revenue: 0, orders: 0 });
  }

  let totalRevenueAllTime = 0;
  let periodRevenue = 0;
  let prevPeriodRevenue = 0;
  let periodOrders = 0;
  let prevPeriodOrders = 0;
  let cancelledOrders = 0;
  let ewityFailedOrders = 0;
  let ewitySyncedOrders = 0;
  const orderStatusCounts: Record<string, number> = {
    Processing: 0,
    Shipped: 0,
    Delivered: 0,
    Cancelled: 0,
  };
  const fulfilmentCounts = { delivery: 0, pickup: 0 };
  const orderIdSet = new Set<string>();
  const orderIdempotencyKeys: string[] = [];
  const orderEwityIds: string[] = [];
  const recentOrdersRaw: Array<{
    id: string;
    orderNumber: string;
    customerName: string;
    userEmail: string;
    total: number;
    status: string;
    paymentMethod: string;
    paymentStatus: string;
    fulfilmentType: string;
    createdAtMs: number;
    createdAt: string | null;
  }> = [];
  const customerStats = new Map<string, { orders: number; spend: number; email: string; name: string }>();

  ordersSnap.forEach((doc) => {
    orderIdSet.add(doc.id);
    const d = doc.data() || {};
    const total = Number(d.total || 0);
    const status = String(d.status || 'Processing');
    const createdDate = toDate(d.createdAt);
    const createdMs = createdDate ? createdDate.getTime() : 0;
    const isCancelled = status === 'Cancelled';

    if (typeof d.idempotencyKey === 'string' && d.idempotencyKey.trim()) {
      orderIdempotencyKeys.push(d.idempotencyKey);
    }
    if (typeof d.ewityOrderId === 'string' && d.ewityOrderId.trim()) {
      orderEwityIds.push(d.ewityOrderId);
    }

    orderStatusCounts[status] = (orderStatusCounts[status] || 0) + 1;
    if (isCancelled) cancelledOrders += 1;
    else totalRevenueAllTime += total;

    if (d.fulfilmentType === 'pickup') fulfilmentCounts.pickup += 1;
    else fulfilmentCounts.delivery += 1;

    if (
      d.ewitySyncStatus === 'failed' ||
      d.ewitySyncStatus === 'pending_retry' ||
      d.ewitySyncStatus === 'needs_manual_review'
    ) {
      ewityFailedOrders += 1;
    } else if (d.ewitySyncStatus === 'synced') {
      ewitySyncedOrders += 1;
    }

    if (createdDate && createdMs >= rangeStartMs) {
      periodOrders += 1;
      if (!isCancelled) periodRevenue += total;
      const b = buckets.get(dayKey(createdDate));
      if (b) {
        b.orders += 1;
        if (!isCancelled) b.revenue = Number((b.revenue + total).toFixed(2));
      }
    } else if (createdDate && createdMs >= prevRangeStartMs && createdMs < rangeStartMs) {
      prevPeriodOrders += 1;
      if (!isCancelled) prevPeriodRevenue += total;
    }

    const uid = String(d.userId || d.userEmail || 'guest');
    const email = String(d.userEmail || '');
    const name = String(d.shippingAddress?.fullName || email || 'Customer');
    const cs = customerStats.get(uid) || { orders: 0, spend: 0, email, name };
    cs.orders += 1;
    if (!isCancelled) cs.spend += total;
    if (!cs.email && email) cs.email = email;
    if (cs.name === 'Customer' && name) cs.name = name;
    customerStats.set(uid, cs);

    recentOrdersRaw.push({
      id: doc.id,
      orderNumber: String(d.orderNumber || `NL-${doc.id.slice(-6).toUpperCase()}`),
      customerName: name,
      userEmail: email,
      total,
      status,
      paymentMethod: String(d.paymentMethod || 'cod'),
      paymentStatus: String(d.paymentStatus || 'pending'),
      fulfilmentType: d.fulfilmentType === 'pickup' ? 'pickup' : 'delivery',
      createdAtMs: createdMs,
      createdAt: createdDate ? createdDate.toISOString() : null,
    });
  });

  const nonCancelledPeriodOrders = Math.max(
    0,
    periodOrders -
      ordersSnap.docs.filter((doc) => {
        const d = doc.data() || {};
        const dt = toDate(d.createdAt);
        return dt && dt.getTime() >= rangeStartMs && d.status === 'Cancelled';
      }).length
  );
  const averageOrderValue =
    nonCancelledPeriodOrders > 0
      ? Number((periodRevenue / nonCancelledPeriodOrders).toFixed(2))
      : ordersSnap.size - cancelledOrders > 0
      ? Number((totalRevenueAllTime / (ordersSnap.size - cancelledOrders)).toFixed(2))
      : 0;

  // --- Payments Summary & Reconciliation Integrity ---
  const paymentOrderIds = new Set<string>();
  const paymentRefs: string[] = [];
  let orphanedPaymentsCount = 0;
  let unpaidCodCount = 0;
  let unpaidCodAmount = 0;
  let collectedCodCount = 0;
  let collectedAmount = 0;
  let awaitingEwitySettlementCount = 0;
  let refundReviewCount = 0;
  const methodBreakdown: Record<string, { count: number; amount: number }> = {
    cod: { count: 0, amount: 0 },
    bank_transfer: { count: 0, amount: 0 },
    bml: { count: 0, amount: 0 },
  };

  paymentsSnap.forEach((doc) => {
    const d = doc.data() || {};
    const ordId = String(d.orderId || '');
    paymentOrderIds.add(ordId);
    if (!ordId || !orderIdSet.has(ordId)) orphanedPaymentsCount += 1;

    const provider = String(d.provider || 'cod');
    const amount = Number(d.amount || 0);
    const status = String(d.status || 'pending');
    const settlement = String(d.ewitySettlementStatus || 'pending');
    const refund = String(d.refundStatus || 'none');

    if (typeof d.providerReference === 'string' && d.providerReference.trim()) {
      paymentRefs.push(`${provider}:${d.providerReference}`);
    }

    if (!methodBreakdown[provider]) methodBreakdown[provider] = { count: 0, amount: 0 };
    methodBreakdown[provider].count += 1;
    if (status !== 'cancelled') methodBreakdown[provider].amount += amount;

    if (provider === 'cod' && status === 'pending') {
      unpaidCodCount += 1;
      unpaidCodAmount += amount;
    }
    if (
      provider === 'cod' &&
      (status === 'successful' || status === 'paid' || status === 'awaiting_ewity_settlement')
    ) {
      collectedCodCount += 1;
    }
    if (status === 'successful' || status === 'paid') {
      collectedAmount += amount;
    }
    if (settlement === 'awaiting_ewity_settlement' || settlement === 'needs_manual_review') {
      awaitingEwitySettlementCount += 1;
    }
    if (refund === 'review_required') {
      refundReviewCount += 1;
    }
  });

  let ordersMissingPaymentCount = 0;
  orderIdSet.forEach((id) => {
    if (!paymentOrderIds.has(id)) ordersMissingPaymentCount += 1;
  });

  // --- Products & Inventory ---
  const prodEwityIds: string[] = [];
  let inStockCount = 0;
  let lowStockCount = 0;
  let outOfStockCount = 0;
  let ewitySyncedProductsCount = 0;
  const lowStockItems: Array<{
    id: string;
    name: string;
    stock: number;
    price: number;
    imageUrl: string | null;
    category: string;
  }> = [];

  productsSnap.forEach((doc) => {
    const d = doc.data() || {};
    const stock = Number(d.stock || 0);
    if (typeof d.ewityProductId === 'string' && d.ewityProductId.trim()) {
      prodEwityIds.push(d.ewityProductId);
    }
    if (d.syncSource === 'ewity' || d.ewityProductId) {
      ewitySyncedProductsCount += 1;
    }
    if (stock <= 0) outOfStockCount += 1;
    else if (stock < 10) lowStockCount += 1;
    else inStockCount += 1;

    if (stock < 10) {
      const images = Array.isArray(d.images) ? d.images : [];
      lowStockItems.push({
        id: doc.id,
        name: String(d.name || 'Unnamed Product'),
        stock,
        price: Number(d.price || 0),
        imageUrl: typeof d.imageUrl === 'string' ? d.imageUrl : typeof images[0] === 'string' ? images[0] : null,
        category: String(d.category || ''),
      });
    }
  });
  lowStockItems.sort((a, b) => a.stock - b.stock);

  // --- Customers ---
  let adminUsersCount = 0;
  let newUsersPeriod = 0;
  let prevNewUsersPeriod = 0;
  usersSnap.forEach((doc) => {
    const d = doc.data() || {};
    if (d.role === 'admin') adminUsersCount += 1;
    const dt = toDate(d.createdAt);
    if (dt && dt.getTime() >= rangeStartMs) newUsersPeriod += 1;
    else if (dt && dt.getTime() >= prevRangeStartMs && dt.getTime() < rangeStartMs) {
      prevNewUsersPeriod += 1;
    }
  });

  const topCustomers = Array.from(customerStats.entries())
    .map(([id, s]) => ({
      id,
      name: s.name,
      email: s.email,
      orders: s.orders,
      spend: Number(s.spend.toFixed(2)),
    }))
    .sort((a, b) => b.spend - a.spend)
    .slice(0, 5);

  // --- Database Integrity Summary ---
  const appliedMigrationIds = new Set<string>();
  migrationsSnap.forEach((doc) => {
    if (doc.data()?.status === 'applied') appliedMigrationIds.add(doc.id);
  });
  const pendingMigrations = PHASE4_MIGRATIONS.filter(
    (m) => !appliedMigrationIds.has(m.version)
  ).length;
  const totalIssues =
    findDuplicateCount(prodEwityIds) +
    findDuplicateCount(orderEwityIds) +
    findDuplicateCount(orderIdempotencyKeys) +
    findDuplicateCount(paymentRefs) +
    orphanedPaymentsCount +
    ordersMissingPaymentCount;

  // --- Integrations Status (Zero Secrets) ---
  const lastSyncDoc = ewityLogsSnap.empty ? null : ewityLogsSnap.docs[0].data();
  const ewityOverviewStatus = await resolveOverviewEwityStatus({
    syncMode,
    localLastSyncStatus: lastSyncDoc?.status || null,
    localLastSyncAt:
      toDate(lastSyncDoc?.completedAt || lastSyncDoc?.createdAt)?.toISOString() || null,
    failedOrdersCount: ewityFailedOrders,
    actor: options.actor,
    getLocalConfigStatusFn,
    getOwnerStatusFn,
    timeoutMs: ownerStatusTimeoutMs,
  });
  const bmlCfg = paymentConfigs.find((c) => c.providerId === 'bml') || null;
  const codCfg = paymentConfigs.find((c) => c.providerId === 'cod') || null;

  return {
    rangeDays: days,
    generatedAt: new Date().toISOString(),
    kpis: {
      totalRevenueAllTime: Number(totalRevenueAllTime.toFixed(2)),
      periodRevenue: Number(periodRevenue.toFixed(2)),
      revenueChangePct: pctChange(periodRevenue, prevPeriodRevenue),
      totalOrdersAllTime: ordersSnap.size,
      periodOrders,
      ordersChangePct: pctChange(periodOrders, prevPeriodOrders),
      averageOrderValue,
      totalCustomers: usersSnap.size,
      newUsersPeriod,
      usersChangePct: pctChange(newUsersPeriod, prevNewUsersPeriod),
      adminUsersCount,
    },
    chart: Array.from(buckets.values()),
    orders: {
      total: ordersSnap.size,
      cancelled: cancelledOrders,
      byStatus: orderStatusCounts,
      fulfilment: fulfilmentCounts,
      ewitySynced: ewitySyncedOrders,
      ewityFailed: ewityFailedOrders,
      recent: recentOrdersRaw
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .slice(0, 6)
        .map(({ createdAtMs: _ignore, ...rest }) => rest),
    },
    payments: {
      totalCount: paymentsSnap.size,
      collectedAmount: Number(collectedAmount.toFixed(2)),
      unpaidCodCount,
      unpaidCodAmount: Number(unpaidCodAmount.toFixed(2)),
      collectedCodCount,
      awaitingEwitySettlementCount,
      refundReviewCount,
      byMethod: methodBreakdown,
    },
    inventory: {
      totalProducts: productsSnap.size,
      totalCategories: categoriesCountSnap.data().count,
      inStockCount,
      lowStockCount,
      outOfStockCount,
      ewitySyncedProductsCount,
      lowStockItems: lowStockItems.slice(0, 5),
    },
    customers: {
      total: usersSnap.size,
      admins: adminUsersCount,
      repeatBuyers: Array.from(customerStats.values()).filter((c) => c.orders > 1).length,
      topCustomers,
    },
    integrations: {
      ewity: ewityOverviewStatus,
      bml: {
        configured: Boolean(bmlCfg?.configured),
        enabled: Boolean(bmlCfg?.enabled),
        available: Boolean(bmlCfg?.available),
        environment: bmlCfg?.environment || 'sandbox',
        statusMessage: bmlCfg?.statusMessage || 'Awaiting official BML merchant credentials and documentation.',
      },
      cod: {
        enabled: Boolean(codCfg?.enabled ?? true),
        available: Boolean(codCfg?.available ?? true),
      },
    },
    database: {
      healthy: totalIssues === 0,
      totalIssues,
      pendingMigrations,
      uniqueConstraints: constraintsCountSnap.data().count,
      orphanedPaymentsCount,
      ordersMissingPaymentCount,
      recentReconciliationsCount: reconciliationsSnap.size,
      recentReconciliations: reconciliationsSnap.docs.map((doc) => {
        const d = doc.data() || {};
        return {
          id: doc.id,
          orderNumber: String(d.orderNumber || d.orderId || ''),
          type: String(d.type || ''),
          provider: String(d.provider || ''),
          status: String(d.status || ''),
          expectedAmount: Number(d.expectedAmount || 0),
          actualAmount:
            typeof d.actualAmount === 'number' ? Number(d.actualAmount) : null,
          currency: String(d.currency || 'MVR'),
          createdAt: toDate(d.createdAt)?.toISOString() || null,
        };
      }),
    },
    recentAuditLogs: auditLogsSnap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        id: doc.id,
        action: String(d.action || ''),
        target: String(d.target || ''),
        actorEmail: typeof d.actorEmail === 'string' ? d.actorEmail : null,
        actorUid: typeof d.actorUid === 'string' ? d.actorUid : null,
        createdAt: toDate(d.createdAt)?.toISOString() || null,
      };
    }),
  };
}

/**
 * Returns admin-only enriched customer summaries with order count & total spend.
 */
export async function getAdminUsersWithSummaries() {
  const [usersSnap, ordersSnap] = await Promise.all([
    adminDb.collection('users').get(),
    adminDb.collection('orders').select('userId', 'total', 'status', 'createdAt').get(),
  ]);

  const orderAgg = new Map<string, { orderCount: number; totalSpent: number; lastOrderAtMs: number }>();
  ordersSnap.forEach((doc) => {
    const d = doc.data() || {};
    const uid = String(d.userId || '');
    if (!uid) return;
    const dt = toDate(d.createdAt);
    const ms = dt ? dt.getTime() : 0;
    const prev = orderAgg.get(uid) || { orderCount: 0, totalSpent: 0, lastOrderAtMs: 0 };
    prev.orderCount += 1;
    if (d.status !== 'Cancelled') prev.totalSpent += Number(d.total || 0);
    if (ms > prev.lastOrderAtMs) prev.lastOrderAtMs = ms;
    orderAgg.set(uid, prev);
  });

  const users = usersSnap.docs.map((doc) => {
    const d = doc.data() || {};
    const agg = orderAgg.get(doc.id) || { orderCount: 0, totalSpent: 0, lastOrderAtMs: 0 };
    const createdDate = toDate(d.createdAt);
    return {
      uid: doc.id,
      name: String(d.name || d.displayName || ''),
      email: String(d.email || ''),
      role: d.role === 'admin' ? 'admin' : 'customer',
      createdAt: createdDate ? createdDate.toISOString() : null,
      orderCount: agg.orderCount,
      totalSpent: Number(agg.totalSpent.toFixed(2)),
      lastOrderAt: agg.lastOrderAtMs > 0 ? new Date(agg.lastOrderAtMs).toISOString() : null,
    };
  });

  return { users };
}
