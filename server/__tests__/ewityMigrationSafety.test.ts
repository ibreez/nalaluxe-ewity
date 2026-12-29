import test from 'node:test';
import assert from 'node:assert/strict';
import type { Firestore } from 'firebase-admin/firestore';

import { validateCartAuthoritative } from '../ewityOrderService.js';
import { getAdminOverview } from '../adminOverviewService.js';
import { EwityApiError, EwityClient, type EwityConfigStatus } from '../ewityClient.js';
import type { PaymentProviderConfigStatus } from '../payments/types.js';

interface MockDocRecord {
  id: string;
  data: Record<string, unknown>;
}

function createMockSnapshot(docs: MockDocRecord[]) {
  const mapped = docs.map((d) => ({
    id: d.id,
    exists: true as const,
    data: () => d.data,
  }));
  return {
    docs: mapped,
    size: mapped.length,
    empty: mapped.length === 0,
    forEach(cb: (doc: { id: string; exists: true; data: () => Record<string, unknown> }) => void) {
      for (const m of mapped) cb(m);
    },
  };
}

function createMockDb(collections: Record<string, MockDocRecord[]>): Firestore {
  const makeQuery = (name: string, max?: number) => {
    const getDocs = () => {
      const list = collections[name] || [];
      return typeof max === 'number' ? list.slice(0, max) : list;
    };
    const queryObj = {
      select: () => queryObj,
      orderBy: () => queryObj,
      limit: (n: number) => makeQuery(name, n),
      count: () => ({
        get: async () => ({
          data: () => ({ count: getDocs().length }),
        }),
      }),
      get: async () => createMockSnapshot(getDocs()),
    };
    return queryObj;
  };

  return {
    collection: (name: string) => ({
      ...makeQuery(name),
      doc: (id: string) => ({
        get: async () => {
          const found = (collections[name] || []).find((d) => d.id === id);
          if (!found) {
            return { id, exists: false, data: () => undefined };
          }
          return { id: found.id, exists: true, data: () => found.data };
        },
      }),
    }),
  } as unknown as Firestore;
}

const VALID_LOCAL_EWITY_CFG: EwityConfigStatus = {
  configured: true,
  webhookConfigured: true,
  baseUrl: 'https://api.ewitypos.com/platform-v1',
  hasToken: true,
  hasOnlineLocationId: true,
  onlineLocationId: 'loc_123',
  hasWebhookSecret: true,
  syncIntervalMinutes: 15,
  orderPollIntervalSeconds: 45,
  schedulerEnabled: false,
  missingVars: [],
};

const UNCONFIGURED_LOCAL_EWITY_CFG: EwityConfigStatus = {
  configured: false,
  webhookConfigured: false,
  baseUrl: 'https://api.ewitypos.com/platform-v1',
  hasToken: false,
  hasOnlineLocationId: false,
  onlineLocationId: null,
  hasWebhookSecret: false,
  syncIntervalMinutes: 15,
  orderPollIntervalSeconds: 45,
  schedulerEnabled: false,
  missingVars: ['EWITY_PLATFORM_TOKEN', 'EWITY_ONLINE_LOCATION_ID'],
};

const SAMPLE_PRODUCTS: MockDocRecord[] = [
  {
    id: 'prod_dress_1',
    data: {
      name: 'Silk Evening Dress',
      price: 1200,
      salePrice: 950,
      stock: 5,
      isActive: true,
      onlineEnabled: true,
      isAvailable: true,
      syncSource: 'ewity',
      ewityProductId: 'ew_prod_1',
      hasStockCount: true,
      variants: [
        {
          sku: 'SED-BLK-M',
          price: 980,
          stock: 3,
          hasStockCount: true,
          available: true,
          onlineEnabled: true,
          ewityVariantId: 'ew_var_m',
          attributes: { Color: 'Black', Size: 'M' },
        },
        {
          sku: 'SED-BLK-L',
          price: 980,
          stock: 0,
          hasStockCount: true,
          available: true,
          onlineEnabled: true,
          outOfStock: true,
          ewityVariantId: 'ew_var_l',
          attributes: { Color: 'Black', Size: 'L' },
        },
      ],
    },
  },
];

function createOverviewMockDb(): Firestore {
  const nowIso = new Date().toISOString();
  return createMockDb({
    orders: [
      {
        id: 'ord_1',
        data: {
          orderNumber: 'NL-1001',
          userId: 'user_1',
          userEmail: 'buyer@example.com',
          total: 980,
          status: 'Processing',
          fulfilmentType: 'delivery',
          paymentMethod: 'cod',
          paymentStatus: 'pending',
          ewityOrderId: 'ew_ord_1',
          ewitySyncStatus: 'synced',
          shippingAddress: { fullName: 'Amina Rasheed' },
          createdAt: nowIso,
        },
      },
      {
        id: 'ord_2',
        data: {
          orderNumber: 'NL-1002',
          userId: 'user_1',
          userEmail: 'buyer@example.com',
          total: 450,
          status: 'Delivered',
          fulfilmentType: 'pickup',
          paymentMethod: 'bank_transfer',
          paymentStatus: 'paid',
          ewitySyncStatus: 'failed',
          shippingAddress: { fullName: 'Amina Rasheed' },
          createdAt: nowIso,
        },
      },
    ],
    payments: [
      {
        id: 'pay_ord_1',
        data: {
          orderId: 'ord_1',
          provider: 'cod',
          amount: 980,
          status: 'pending',
          createdAt: nowIso,
        },
      },
      {
        id: 'pay_ord_2',
        data: {
          orderId: 'ord_2',
          provider: 'bank_transfer',
          providerReference: 'BT-001',
          amount: 450,
          status: 'successful',
          createdAt: nowIso,
        },
      },
    ],
    products: SAMPLE_PRODUCTS,
    categories: [{ id: 'cat_1', data: { name: 'Dresses' } }],
    users: [
      {
        id: 'user_1',
        data: { name: 'Amina Rasheed', email: 'buyer@example.com', role: 'customer', createdAt: nowIso },
      },
      {
        id: 'admin_1',
        data: { name: 'Admin', email: 'admin@example.com', role: 'admin', createdAt: nowIso },
      },
    ],
    schema_migrations: [],
    unique_constraints: [{ id: 'uc_1', data: {} }],
    ewity_sync_logs: [
      {
        id: 'log_1',
        data: { status: 'completed', completedAt: nowIso, createdAt: nowIso },
      },
    ],
    payment_reconciliations: [],
    audit_logs: [
      {
        id: 'aud_1',
        data: { action: 'order.created', target: 'orders/ord_1', actorEmail: 'buyer@example.com', createdAt: nowIso },
      },
    ],
  });
}

const MOCK_PAYMENT_CONFIGS: PaymentProviderConfigStatus[] = [
  {
    providerId: 'cod',
    label: 'Cash on Delivery',
    configured: true,
    enabled: true,
    available: true,
    environment: 'production',
    webhookConfigured: false,
    missingVars: [],
    statusMessage: 'Enabled',
  },
  {
    providerId: 'bml',
    label: 'BML Gateway',
    configured: false,
    enabled: false,
    available: false,
    environment: 'sandbox',
    webhookConfigured: false,
    missingVars: ['BML_API_KEY'],
    statusMessage: 'Awaiting credentials',
  },
];

test('1. Proxy mode cart validation never calls direct Ewity API or trusts local credentials', async () => {
  let ewityCalled = false;
  let configChecked = false;
  let locationChecked = false;

  const result = await validateCartAuthoritative(
    [
      {
        productId: 'prod_dress_1',
        quantity: 2,
        expectedPrice: 980,
        variant: { sku: 'SED-BLK-M' },
      },
    ],
    'delivery',
    {
      db: createMockDb({ products: SAMPLE_PRODUCTS }),
      getSyncModeFn: () => 'proxy',
      getLocationIdFn: async () => {
        locationChecked = true;
        return 'loc_stale_local';
      },
      getConfigStatusFn: () => {
        configChecked = true;
        return VALID_LOCAL_EWITY_CFG;
      },
      validateCartFn: async () => {
        ewityCalled = true;
        throw new Error('Direct Ewity API must never be called in proxy mode');
      },
    }
  );

  assert.equal(ewityCalled, false);
  assert.equal(configChecked, false);
  assert.equal(locationChecked, false);
  assert.equal(result.ok, true);
  assert.equal(result.source, 'firestore');
  assert.equal(result.ewityConfigured, false);
  assert.equal(result.blocking, false);
});

test('2. Proxy mode validates cart using Firestore product and variant data', async () => {
  const result = await validateCartAuthoritative(
    [
      {
        productId: 'prod_dress_1',
        quantity: 2,
        expectedPrice: 980,
        variant: { Color: 'Black', Size: 'M' },
      },
    ],
    'pickup',
    {
      db: createMockDb({ products: SAMPLE_PRODUCTS }),
      getSyncModeFn: () => 'proxy',
      validateCartFn: async () => {
        throw new Error('Unexpected Ewity call');
      },
    }
  );

  assert.equal(result.ok, true);
  assert.equal(result.source, 'firestore');
  assert.equal(result.subtotal, 1960);
  assert.equal(result.total, 1960);
  assert.equal(result.taxTotal, null);
  assert.equal(result.lines.length, 1);
  assert.equal(result.lines[0].variantId, 'ew_var_m');
  assert.equal(result.lines[0].currentPrice, 980);
  assert.equal(result.lines[0].available, true);
  assert.equal(result.lines[0].priceChanged, false);
  assert.equal(result.lines[0].error, null);
});

test('3. Proxy mode still detects price changes, insufficient stock, and unavailable variants', async () => {
  const db = createMockDb({ products: SAMPLE_PRODUCTS });
  const result = await validateCartAuthoritative(
    [
      // Price mismatch + sufficient stock
      {
        productId: 'prod_dress_1',
        quantity: 1,
        expectedPrice: 900,
        variant: { sku: 'SED-BLK-M' },
      },
      // Exceeds stock + out of stock
      {
        productId: 'prod_dress_1',
        quantity: 2,
        expectedPrice: 980,
        variant: { sku: 'SED-BLK-L' },
      },
      // Non-existent product
      {
        productId: 'prod_missing',
        quantity: 1,
      },
    ],
    'delivery',
    {
      db,
      getSyncModeFn: () => 'proxy',
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.source, 'firestore');
  assert.equal(result.ewityConfigured, false);
  assert.equal(result.blocking, true);
  assert.equal(result.lines[0].priceChanged, true);
  assert.ok(result.errors.some((e) => e.includes('updated from MVR 900.00 to MVR 980.00')));
  assert.equal(result.lines[1].available, false);
  assert.ok(result.errors.some((e) => e.includes('Silk Evening Dress') && e.toLowerCase().includes('out of stock')));
  assert.equal(result.lines[2].available, false);
  assert.ok(result.errors.some((e) => e.includes('no longer available')));
});

test('4. Owner mode retains direct Ewity cart validation behavior', async () => {
  let validateCalledWith: unknown = null;
  const result = await validateCartAuthoritative(
    [
      {
        productId: 'prod_dress_1',
        quantity: 1,
        expectedPrice: 980,
        variant: { sku: 'SED-BLK-M' },
      },
    ],
    'delivery',
    {
      db: createMockDb({ products: SAMPLE_PRODUCTS }),
      getSyncModeFn: () => 'owner',
      getLocationIdFn: async () => 'loc_owner_1',
      getConfigStatusFn: () => VALID_LOCAL_EWITY_CFG,
      validateCartFn: async (payload) => {
        validateCalledWith = payload;
        return {
          data: {
            subtotal: 980,
            total_tax: 78.4,
            total: 1058.4,
            lines: [{ variant_id: 'ew_var_m', unit_price: 980, available: true }],
          },
        };
      },
    }
  );

  assert.deepEqual(validateCalledWith, {
    online_location_id: 'loc_owner_1',
    fulfilment_type: 'delivery',
    lines: [{ variant_id: 'ew_var_m', unit_quantity: 1 }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.source, 'ewity');
  assert.equal(result.ewityConfigured, true);
  assert.equal(result.subtotal, 980);
  assert.equal(result.taxTotal, 78.4);
  assert.equal(result.total, 1058.4);
});

test('5. Standalone mode retains existing configured and unconfigured validation behavior', async () => {
  let calls = 0;
  const configuredRes = await validateCartAuthoritative(
    [{ productId: 'prod_dress_1', quantity: 1, expectedPrice: 980, variant: { sku: 'SED-BLK-M' } }],
    'delivery',
    {
      db: createMockDb({ products: SAMPLE_PRODUCTS }),
      getSyncModeFn: () => 'standalone',
      getLocationIdFn: async () => 'loc_dev',
      getConfigStatusFn: () => VALID_LOCAL_EWITY_CFG,
      validateCartFn: async () => {
        calls += 1;
        return {
          data: {
            subtotal: 980,
            total: 980,
            lines: [{ variant_id: 'ew_var_m', unit_price: 980, available: true }],
          },
        };
      },
    }
  );
  assert.equal(calls, 1);
  assert.equal(configuredRes.source, 'ewity');
  assert.equal(configuredRes.ewityConfigured, true);

  const unconfiguredRes = await validateCartAuthoritative(
    [{ productId: 'prod_dress_1', quantity: 1, expectedPrice: 980, variant: { sku: 'SED-BLK-M' } }],
    'delivery',
    {
      db: createMockDb({ products: SAMPLE_PRODUCTS }),
      getSyncModeFn: () => 'standalone',
      getLocationIdFn: async () => null,
      getConfigStatusFn: () => UNCONFIGURED_LOCAL_EWITY_CFG,
      validateCartFn: async () => {
        calls += 1;
        throw new Error('Should not call Ewity when unconfigured');
      },
    }
  );
  assert.equal(calls, 1);
  assert.equal(unconfiguredRes.source, 'firestore');
  assert.equal(unconfiguredRes.ewityConfigured, false);
  assert.equal(unconfiguredRes.ok, true);
});

test('6. Admin Overview in proxy mode ignores local credentials and reflects ewity-sync owner status', async () => {
  let localCfgCalled = false;
  const overview = await getAdminOverview(7, {
    actor: { uid: 'admin_1', email: 'admin@example.com' },
    deps: {
      db: createOverviewMockDb(),
      getSyncModeFn: () => 'proxy',
      getLocalConfigStatusFn: () => {
        localCfgCalled = true;
        return VALID_LOCAL_EWITY_CFG;
      },
      getOwnerStatusFn: async () => ({
        config: {
          configured: false,
          hasToken: false,
          hasOnlineLocationId: false,
          webhookConfigured: false,
        },
        status: {
          lastSyncStatus: 'partial',
          lastSuccessAt: '2026-12-24T01:00:00.000Z',
        },
      }),
      getPaymentProviderConfigsFn: async () => MOCK_PAYMENT_CONFIGS,
    },
  });

  assert.equal(localCfgCalled, false);
  assert.equal(overview.integrations.ewity.managedBy, 'ewity-sync');
  assert.equal(overview.integrations.ewity.serviceStatus, 'available');
  // Must NOT report local configured=true when owner service says false
  assert.equal(overview.integrations.ewity.configured, false);
  assert.equal(overview.integrations.ewity.hasToken, false);
  assert.equal(overview.integrations.ewity.lastSyncStatus, 'partial');
  assert.equal(overview.integrations.ewity.lastSyncAt, '2026-12-24T01:00:00.000Z');
  assert.equal(overview.integrations.ewity.failedOrdersCount, 1);
  // Unrelated KPIs intact
  assert.equal(overview.kpis.totalOrdersAllTime, 2);
  assert.equal(overview.inventory.totalProducts, 1);
  assert.equal(overview.payments.totalCount, 2);
});

test('7. Admin Overview stays healthy and preserves dashboard data when ewity-sync status is unavailable', async () => {
  const overviewOnError = await getAdminOverview(7, {
    actor: { uid: 'admin_1', email: 'admin@example.com' },
    deps: {
      db: createOverviewMockDb(),
      getSyncModeFn: () => 'proxy',
      getLocalConfigStatusFn: () => VALID_LOCAL_EWITY_CFG,
      getOwnerStatusFn: async () => {
        throw new Error('ECONNREFUSED Bearer super_secret_token');
      },
      getPaymentProviderConfigsFn: async () => MOCK_PAYMENT_CONFIGS,
    },
  });

  assert.equal(overviewOnError.integrations.ewity.managedBy, 'ewity-sync');
  assert.equal(overviewOnError.integrations.ewity.serviceStatus, 'unavailable');
  assert.equal(overviewOnError.integrations.ewity.configured, false);
  assert.equal(overviewOnError.integrations.ewity.hasToken, false);
  assert.equal(overviewOnError.integrations.ewity.hasLocationId, false);
  assert.equal(overviewOnError.integrations.ewity.webhookConfigured, false);
  assert.equal(overviewOnError.integrations.ewity.lastSyncStatus, 'completed');
  assert.ok(!JSON.stringify(overviewOnError).includes('super_secret_token'));
  // Normal KPIs, charts, orders, payments preserved
  assert.equal(overviewOnError.kpis.totalOrdersAllTime, 2);
  assert.equal(overviewOnError.chart.length, 7);
  assert.equal(overviewOnError.orders.ewitySynced, 1);
  assert.equal(overviewOnError.orders.ewityFailed, 1);
  assert.equal(overviewOnError.payments.unpaidCodCount, 1);
  assert.equal(overviewOnError.integrations.cod.enabled, true);

  // Timeout also degrades gracefully instead of blocking dashboard
  const overviewOnTimeout = await getAdminOverview(7, {
    deps: {
      db: createOverviewMockDb(),
      getSyncModeFn: () => 'proxy',
      getLocalConfigStatusFn: () => VALID_LOCAL_EWITY_CFG,
      ownerStatusTimeoutMs: 25,
      getOwnerStatusFn: async () => new Promise(() => undefined),
      getPaymentProviderConfigsFn: async () => MOCK_PAYMENT_CONFIGS,
    },
  });
  assert.equal(overviewOnTimeout.integrations.ewity.serviceStatus, 'unavailable');
  assert.equal(overviewOnTimeout.integrations.ewity.configured, false);
  assert.equal(overviewOnTimeout.kpis.totalOrdersAllTime, 2);
});

test('8. Owner mode Admin Overview retains actual local Ewity configuration status without calling proxy', async () => {
  let ownerStatusCalled = false;
  const overview = await getAdminOverview(7, {
    deps: {
      db: createOverviewMockDb(),
      getSyncModeFn: () => 'owner',
      getLocalConfigStatusFn: () => VALID_LOCAL_EWITY_CFG,
      getOwnerStatusFn: async () => {
        ownerStatusCalled = true;
        throw new Error('Must not call proxy in owner mode');
      },
      getPaymentProviderConfigsFn: async () => MOCK_PAYMENT_CONFIGS,
    },
  });

  assert.equal(ownerStatusCalled, false);
  assert.equal(overview.integrations.ewity.managedBy, 'local');
  assert.equal(overview.integrations.ewity.serviceStatus, 'available');
  assert.equal(overview.integrations.ewity.configured, true);
  assert.equal(overview.integrations.ewity.hasToken, true);
  assert.equal(overview.integrations.ewity.hasLocationId, true);
  assert.equal(overview.integrations.ewity.webhookConfigured, true);
  assert.equal(overview.integrations.ewity.lastSyncStatus, 'completed');
  assert.equal(overview.integrations.ewity.failedOrdersCount, 1);
});

test('9. EwityClient blocks direct requests in proxy mode and redacts secret tokens in error messages', async () => {
  const prevMode = process.env.EWITY_SYNC_MODE;
  const prevToken = process.env.EWITY_PLATFORM_TOKEN;
  const prevLoc = process.env.EWITY_ONLINE_LOCATION_ID;
  const prevFetch = globalThis.fetch;
  const fakeSecret = 'ewity_secret_leak_test_value_12345';
  let fetchCalled = false;

  try {
    process.env.EWITY_PLATFORM_TOKEN = fakeSecret;
    process.env.EWITY_ONLINE_LOCATION_ID = 'loc_1';
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response(
        JSON.stringify({ message: `Unauthorized token ${fakeSecret}` }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const client = new EwityClient();

    // Proxy mode must fail fast without calling fetch
    process.env.EWITY_SYNC_MODE = 'proxy';
    await assert.rejects(
      () => client.request('/stores', { method: 'GET', requireLocationId: false, maxRetries: 0 }),
      (err: unknown) => {
        assert.ok(err instanceof EwityApiError);
        assert.equal(err.status, 503);
        assert.ok(err.message.includes('proxy mode'));
        return true;
      }
    );
    assert.equal(fetchCalled, false);

    // Owner mode calls fetch and redacts leaked secret in EwityApiError.message
    process.env.EWITY_SYNC_MODE = 'owner';
    await assert.rejects(
      () => client.request('/stores', { method: 'GET', requireLocationId: false, maxRetries: 0 }),
      (err: unknown) => {
        assert.ok(err instanceof EwityApiError);
        assert.equal(err.status, 401);
        assert.ok(!err.message.includes(fakeSecret));
        assert.ok(err.message.includes('[REDACTED]'));
        return true;
      }
    );
    assert.equal(fetchCalled, true);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env.EWITY_SYNC_MODE;
    else process.env.EWITY_SYNC_MODE = prevMode;
    if (prevToken === undefined) delete process.env.EWITY_PLATFORM_TOKEN;
    else process.env.EWITY_PLATFORM_TOKEN = prevToken;
    if (prevLoc === undefined) delete process.env.EWITY_ONLINE_LOCATION_ID;
    else process.env.EWITY_ONLINE_LOCATION_ID = prevLoc;
  }
});
