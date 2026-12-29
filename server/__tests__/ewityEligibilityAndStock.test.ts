import assert from 'node:assert/strict';
import test from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import {
  evaluateProductAvailability,
  evaluateVariantAvailability,
  isProductPurchasable,
  isProductVisibleOnStorefront,
  parseExplicitBoolean,
} from '../../shared/productAvailability.js';
import {
  extractAvailability,
  extractStockInfo,
  runIncrementalVariantLookup,
  upsertEwityProduct,
} from '../ewityCatalogueSyncService.js';
import { validateCartAuthoritative } from '../ewityOrderService.js';

function createInMemoryFirestore(seed: Record<string, Record<string, unknown>> = {}) {
  const store = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(seed)) {
    store.set(k, structuredClone(v));
  }
  let autoId = 1;

  function matchesFilters(
    data: Record<string, unknown>,
    filters: Array<{ field: string; op: string; value: unknown }>
  ) {
    return filters.every((f) => {
      const actual = data[f.field];
      if (f.op === '==') return actual === f.value;
      return false;
    });
  }

  function makeDocRef(path: string) {
    return {
      id: path.split('/').pop() || '',
      path,
      async get() {
        const data = store.get(path);
        return {
          id: path.split('/').pop() || '',
          ref: makeDocRef(path),
          exists: data !== undefined,
          data: () => (data !== undefined ? structuredClone(data) : undefined),
        };
      },
      async set(payload: Record<string, unknown>, opts?: { merge?: boolean }) {
        const prev = opts?.merge ? store.get(path) || {} : {};
        store.set(path, { ...prev, ...structuredClone(payload) });
      },
      async update(payload: Record<string, unknown>) {
        const prev = store.get(path) || {};
        store.set(path, { ...prev, ...structuredClone(payload) });
      },
    };
  }

  function makeQuery(
    collName: string,
    filters: Array<{ field: string; op: string; value: unknown }> = [],
    max?: number
  ) {
    return {
      where(field: string, op: string, value: unknown) {
        return makeQuery(collName, [...filters, { field, op, value }], max);
      },
      limit(n: number) {
        return makeQuery(collName, filters, n);
      },
      async get() {
        const prefix = `${collName}/`;
        const docs = Array.from(store.entries())
          .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
          .filter(([, data]) => matchesFilters(data, filters))
          .slice(0, max)
          .map(([path, data]) => ({
            id: path.split('/').pop() || '',
            ref: makeDocRef(path),
            exists: true,
            data: () => structuredClone(data),
          }));
        return {
          empty: docs.length === 0,
          size: docs.length,
          docs,
        };
      },
    };
  }

  const db = {
    doc(path: string) {
      return makeDocRef(path);
    },
    collection(name: string) {
      return {
        doc(id?: string) {
          const docId = id || `auto_${autoId++}`;
          return makeDocRef(`${name}/${docId}`);
        },
        where(field: string, op: string, value: unknown) {
          return makeQuery(name, [{ field, op, value }]);
        },
        limit(n: number) {
          return makeQuery(name, [], n);
        },
        async get() {
          return makeQuery(name).get();
        },
      };
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        async get(ref: ReturnType<typeof makeDocRef>) {
          return ref.get();
        },
        set(ref: ReturnType<typeof makeDocRef>, payload: Record<string, unknown>, opts?: { merge?: boolean }) {
          return ref.set(payload, opts);
        },
        update(ref: ReturnType<typeof makeDocRef>, payload: Record<string, unknown>) {
          return ref.update(payload);
        },
      };
      return fn(tx);
    },
  };

  return { db: db as unknown as Firestore, store };
}

test('parseExplicitBoolean parses strict booleans, 1/0, and string literals without guessing', () => {
  assert.equal(parseExplicitBoolean(true), true);
  assert.equal(parseExplicitBoolean(false), false);
  assert.equal(parseExplicitBoolean(1), true);
  assert.equal(parseExplicitBoolean(0), false);
  assert.equal(parseExplicitBoolean('true'), true);
  assert.equal(parseExplicitBoolean(' TRUE '), true);
  assert.equal(parseExplicitBoolean('1'), true);
  assert.equal(parseExplicitBoolean('false'), false);
  assert.equal(parseExplicitBoolean(' False '), false);
  assert.equal(parseExplicitBoolean('0'), false);

  assert.equal(parseExplicitBoolean(undefined), null);
  assert.equal(parseExplicitBoolean(null), null);
  assert.equal(parseExplicitBoolean(''), null);
  assert.equal(parseExplicitBoolean('   '), null);
  assert.equal(parseExplicitBoolean('yes'), null);
  assert.equal(parseExplicitBoolean('no'), null);
  assert.equal(parseExplicitBoolean('maybe'), null);
  assert.equal(parseExplicitBoolean(2), null);
  assert.equal(parseExplicitBoolean(-1), null);
  assert.equal(parseExplicitBoolean({}), null);
});

test('extractStockInfo preserves negative numbers and distinguishes missing/malformed stock from zero', () => {
  assert.deepEqual(extractStockInfo({ stock: 5 }), {
    stock: 5,
    hasStockCount: true,
    stockState: 'in_stock',
  });
  assert.deepEqual(extractStockInfo({ stock: 0 }), {
    stock: 0,
    hasStockCount: true,
    stockState: 'out_of_stock',
  });
  assert.deepEqual(extractStockInfo({ stock: -3 }), {
    stock: -3,
    hasStockCount: true,
    stockState: 'out_of_stock',
  });
  assert.deepEqual(extractStockInfo({ stock: '-7' }), {
    stock: -7,
    hasStockCount: true,
    stockState: 'out_of_stock',
  });
  assert.deepEqual(extractStockInfo({}), {
    stock: 0,
    hasStockCount: false,
    stockState: 'unknown',
  });
  assert.deepEqual(extractStockInfo({ stock: '   ' }), {
    stock: 0,
    hasStockCount: false,
    stockState: 'unknown',
  });
  assert.deepEqual(extractStockInfo({ stock: 'not-a-number' }), {
    stock: 0,
    hasStockCount: false,
    stockState: 'unknown',
  });
});

test('extractAvailability enforces business matrix and fails closed on missing or conflicting flags', () => {
  // Enabled + positive stock
  assert.deepEqual(extractAvailability({ available: true, out_of_stock: false, stock: 5 }), {
    available: true,
    onlineEnabled: true,
    outOfStock: false,
    explicitlyOutOfStock: false,
    isActive: true,
    stockState: 'in_stock',
  });

  // Enabled + zero stock -> out of stock, still onlineEnabled
  assert.deepEqual(extractAvailability({ available: true, out_of_stock: false, stock: 0 }), {
    available: false,
    onlineEnabled: true,
    outOfStock: true,
    explicitlyOutOfStock: false,
    isActive: true,
    stockState: 'out_of_stock',
  });

  // Enabled + negative stock -> out of stock, still onlineEnabled
  assert.deepEqual(extractAvailability({ available: true, out_of_stock: false, stock: -2 }), {
    available: false,
    onlineEnabled: true,
    outOfStock: true,
    explicitlyOutOfStock: false,
    isActive: true,
    stockState: 'out_of_stock',
  });

  // Conflicting flags: available: true MUST NOT override out_of_stock: true
  assert.deepEqual(extractAvailability({ available: true, out_of_stock: true, stock: 12 }), {
    available: false,
    onlineEnabled: true,
    outOfStock: true,
    explicitlyOutOfStock: true,
    isActive: true,
    stockState: 'out_of_stock',
  });

  // String "false" must disable online eligibility
  assert.deepEqual(extractAvailability({ available: 'false', out_of_stock: '0', stock: 5 }), {
    available: false,
    onlineEnabled: false,
    outOfStock: false,
    explicitlyOutOfStock: false,
    isActive: true,
    stockState: 'in_stock',
  });

  // Missing available MUST fail closed even when active: true / is_active: true
  assert.deepEqual(extractAvailability({ active: true, is_active: true, stock: 10 }), {
    available: false,
    onlineEnabled: null,
    outOfStock: false,
    explicitlyOutOfStock: false,
    isActive: true,
    stockState: 'in_stock',
  });

  // Unrecognized available string MUST fail closed
  assert.deepEqual(extractAvailability({ available: 'enabled', stock: 10 }), {
    available: false,
    onlineEnabled: null,
    outOfStock: false,
    explicitlyOutOfStock: false,
    isActive: true,
    stockState: 'in_stock',
  });

  // Unrecognized out_of_stock MUST fail closed
  assert.deepEqual(extractAvailability({ available: true, out_of_stock: 'unknown' }), {
    available: false,
    onlineEnabled: true,
    outOfStock: true,
    explicitlyOutOfStock: true,
    isActive: true,
    stockState: 'out_of_stock',
  });

  // Untracked numeric stock with explicit available: true and out_of_stock: false stays buyable with unknown stockState
  assert.deepEqual(extractAvailability({ available: true, out_of_stock: false }), {
    available: true,
    onlineEnabled: true,
    outOfStock: false,
    explicitlyOutOfStock: false,
    isActive: true,
    stockState: 'unknown',
  });
});

test('upsertEwityProduct handles stock transitions 5 -> 0 -> -2 -> 3 and eligibility enabled -> disabled -> unknown -> enabled', async () => {
  const { db, store } = createInMemoryFirestore();
  const seenIds = new Set<string>();
  const categoryCache = new Map<string, string>();
  const counts = {
    fetched: 0,
    created: 0,
    updated: 0,
    deactivated: 0,
    categoriesCreated: 0,
    failed: 0,
  };

  const getProductDoc = () => {
    for (const [k, v] of store.entries()) {
      if (k.startsWith('products/') && v.ewityProductId === 'ew_100') return v;
    }
    return undefined;
  };

  // Stock = 5, enabled
  await upsertEwityProduct(
    { id: 'ew_100', name: 'Silk Scarf', price: 350, available: true, out_of_stock: false, stock: 5 },
    'loc_1',
    categoryCache,
    counts,
    seenIds,
    { db }
  );
  let doc = getProductDoc()!;
  assert.equal(doc.onlineEnabled, true);
  assert.equal(doc.isActive, true);
  assert.equal(doc.isAvailable, true);
  assert.equal(doc.outOfStock, false);
  assert.equal(doc.stock, 5);
  assert.equal(doc.hasStockCount, true);
  assert.equal(doc.stockState, 'in_stock');

  // Stock = 0, still online-enabled (must remain visible, not purchasable)
  await upsertEwityProduct(
    { id: 'ew_100', name: 'Silk Scarf', price: 350, available: true, out_of_stock: false, stock: 0 },
    'loc_1',
    categoryCache,
    counts,
    seenIds,
    { db }
  );
  doc = getProductDoc()!;
  assert.equal(doc.onlineEnabled, true);
  assert.equal(doc.isActive, true);
  assert.equal(doc.isAvailable, false);
  assert.equal(doc.outOfStock, true);
  assert.equal(doc.stock, 0);
  assert.equal(doc.stockState, 'out_of_stock');
  assert.equal(isProductVisibleOnStorefront(doc), true);
  assert.equal(isProductPurchasable(doc), false);

  // Stock = -2, still online-enabled (negative preserved, visible, not purchasable)
  await upsertEwityProduct(
    { id: 'ew_100', name: 'Silk Scarf', price: 350, available: true, out_of_stock: false, stock: -2 },
    'loc_1',
    categoryCache,
    counts,
    seenIds,
    { db }
  );
  doc = getProductDoc()!;
  assert.equal(doc.stock, -2);
  assert.equal(doc.outOfStock, true);
  assert.equal(doc.isAvailable, false);
  assert.equal(isProductVisibleOnStorefront(doc), true);
  assert.equal(isProductPurchasable(doc), false);

  // Stock = 3, restored
  await upsertEwityProduct(
    { id: 'ew_100', name: 'Silk Scarf', price: 350, available: true, out_of_stock: false, stock: 3 },
    'loc_1',
    categoryCache,
    counts,
    seenIds,
    { db }
  );
  doc = getProductDoc()!;
  assert.equal(doc.stock, 3);
  assert.equal(doc.outOfStock, false);
  assert.equal(doc.isAvailable, true);
  assert.equal(doc.stockState, 'in_stock');

  // Online disabled even with stock = 3
  await upsertEwityProduct(
    { id: 'ew_100', name: 'Silk Scarf', price: 350, available: false, out_of_stock: false, stock: 3 },
    'loc_1',
    categoryCache,
    counts,
    seenIds,
    { db }
  );
  doc = getProductDoc()!;
  assert.equal(doc.onlineEnabled, false);
  assert.equal(doc.isAvailable, false);
  assert.equal(isProductVisibleOnStorefront(doc), false);
  assert.equal(isProductPurchasable(doc), false);

  // Re-sync omitting available MUST fail closed (must not keep old enabled state)
  await upsertEwityProduct(
    { id: 'ew_100', name: 'Silk Scarf', price: 350, active: true, stock: 3 },
    'loc_1',
    categoryCache,
    counts,
    seenIds,
    { db }
  );
  doc = getProductDoc()!;
  assert.equal(doc.onlineEnabled, null);
  assert.equal(doc.isAvailable, false);
  assert.equal(isProductVisibleOnStorefront(doc), false);
  assert.equal(isProductPurchasable(doc), false);

  // Re-enabled explicitly
  await upsertEwityProduct(
    { id: 'ew_100', name: 'Silk Scarf', price: 350, available: true, out_of_stock: false, stock: 3 },
    'loc_1',
    categoryCache,
    counts,
    seenIds,
    { db }
  );
  doc = getProductDoc()!;
  assert.equal(doc.onlineEnabled, true);
  assert.equal(doc.isAvailable, true);
  assert.equal(isProductVisibleOnStorefront(doc), true);
  assert.equal(isProductPurchasable(doc), true);
});

test('upsertEwityProduct handles multi-variant parent/variant stock and out_of_stock precedence', async () => {
  const { db, store } = createInMemoryFirestore();
  const seenIds = new Set<string>();
  const categoryCache = new Map<string, string>();
  const counts = {
    fetched: 0,
    created: 0,
    updated: 0,
    deactivated: 0,
    categoriesCreated: 0,
    failed: 0,
  };

  await upsertEwityProduct(
    {
      id: 'ew_mv_1',
      name: 'Linen Tunic',
      price: 500,
      available: true,
      out_of_stock: true,
      variants: [
        { id: 'v1', sku: 'LT-S', price: 500, stock: 4, available: true, out_of_stock: false },
        { id: 'v2', sku: 'LT-M', price: 500, stock: 0, available: true, out_of_stock: false },
      ],
    },
    'loc_1',
    categoryCache,
    counts,
    seenIds,
    { db }
  );

  const doc = Array.from(store.values()).find((v) => v.ewityProductId === 'ew_mv_1')!;
  // Parent out_of_stock: true wins even though variant v1 has stock: 4
  assert.equal(doc.outOfStock, true);
  assert.equal(doc.isAvailable, false);
  assert.equal(doc.stockState, 'out_of_stock');
  assert.equal(isProductVisibleOnStorefront(doc), true);
  assert.equal(isProductPurchasable(doc), false);

  const variants = doc.variants as Array<Record<string, unknown>>;
  assert.equal(evaluateVariantAvailability(doc, variants[0], 1).purchasable, false);
});

test('Shared availability evaluator distinguishes Ewity fail-closed rules from manual products', () => {
  // Manual product without onlineEnabled works normally
  const manualOk = evaluateProductAvailability({
    syncSource: 'manual',
    isActive: true,
    stock: 4,
  });
  assert.equal(manualOk.onlineEligibility, 'not_applicable');
  assert.equal(manualOk.visibleOnStorefront, true);
  assert.equal(manualOk.purchasable, true);

  const manualZero = evaluateProductAvailability({
    syncSource: 'manual',
    isActive: true,
    stock: 0,
  });
  assert.equal(manualZero.status, 'out_of_stock');
  assert.equal(manualZero.visibleOnStorefront, true);
  assert.equal(manualZero.purchasable, false);

  // Ewity product with missing onlineEnabled fails closed
  const ewityUnknown = evaluateProductAvailability({
    syncSource: 'ewity',
    isActive: true,
    isAvailable: true,
    outOfStock: false,
    stock: 10,
    hasStockCount: true,
  });
  assert.equal(ewityUnknown.status, 'eligibility_unknown');
  assert.equal(ewityUnknown.visibleOnStorefront, false);
  assert.equal(ewityUnknown.purchasable, false);

  // Ewity product with onlineEnabled: true, hasStockCount: true, stock: 0 stays visible but NOT purchasable
  const ewityZero = evaluateProductAvailability({
    syncSource: 'ewity',
    isActive: true,
    onlineEnabled: true,
    isAvailable: true,
    outOfStock: false,
    stock: 0,
    hasStockCount: true,
  });
  assert.equal(ewityZero.status, 'out_of_stock');
  assert.equal(ewityZero.visibleOnStorefront, true);
  assert.equal(ewityZero.purchasable, false);
});

test('validateCartAuthoritative never lets Ewity /validate clear a local eligibility or stock rejection', async () => {
  const { db } = createInMemoryFirestore({
    'products/p_disabled': {
      name: 'Disabled Shawl',
      price: 400,
      syncSource: 'ewity',
      isActive: true,
      onlineEnabled: false,
      isAvailable: false,
      outOfStock: false,
      stock: 5,
      hasStockCount: true,
      variants: [
        {
          ewityVariantId: 'var_dis_1',
          sku: 'DS-1',
          price: 400,
          stock: 5,
          hasStockCount: true,
          onlineEnabled: false,
          available: false,
          outOfStock: false,
          attributes: { Color: 'Ivory' },
        },
      ],
    },
    'products/p_parent_oos': {
      name: 'OOS Gown',
      price: 1200,
      syncSource: 'ewity',
      isActive: true,
      onlineEnabled: true,
      isAvailable: false,
      outOfStock: true,
      stock: 0,
      hasStockCount: true,
      variants: [
        {
          ewityVariantId: 'var_oos_1',
          sku: 'OG-1',
          price: 1200,
          stock: 3,
          hasStockCount: true,
          onlineEnabled: true,
          available: true,
          outOfStock: false,
          attributes: { Size: 'M' },
        },
      ],
    },
  });

  // Ewity returns lines with NO error and available: true — local rejections MUST stay blocked!
  const result = await validateCartAuthoritative(
    [
      { productId: 'p_disabled', quantity: 1, expectedPrice: 400, variant: { sku: 'DS-1' } },
      { productId: 'p_parent_oos', quantity: 1, expectedPrice: 1200, variant: { sku: 'OG-1' } },
    ],
    'delivery',
    {
      db,
      getSyncModeFn: () => 'owner',
      getConfigStatusFn: () => ({
        configured: true,
        webhookConfigured: true,
        baseUrl: 'https://ewity.example',
        hasToken: true,
        hasOnlineLocationId: true,
        onlineLocationId: 'loc_1',
        hasWebhookSecret: true,
        syncIntervalMinutes: 15,
        orderPollIntervalSeconds: 45,
        schedulerEnabled: false,
        missingVars: [],
      }),
      getLocationIdFn: async () => 'loc_1',
      validateCartFn: async () => ({
        data: {
          subtotal: 1600,
          total: 1600,
          lines: [
            { variant_id: 'var_dis_1', unit_price: 400, available: true, out_of_stock: false },
            { variant_id: 'var_oos_1', unit_price: 1200, available: true, out_of_stock: false },
          ],
        },
      }),
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.blocking, true);
  assert.equal(result.lines[0].available, false);
  assert.equal(result.lines[1].available, false);
});

test('validateCartAuthoritative preserves local evaluation when Ewity /validate omits availability flags', async () => {
  const { db } = createInMemoryFirestore({
    'products/p_unknown': {
      name: 'Unverified Ring',
      price: 800,
      syncSource: 'ewity',
      isActive: true,
      onlineEnabled: null,
      isAvailable: false,
      outOfStock: false,
      stock: 5,
      hasStockCount: true,
      variants: [
        {
          ewityVariantId: 'var_unk_1',
          sku: 'UR-1',
          price: 800,
          stock: 5,
          hasStockCount: true,
          attributes: {},
        },
      ],
    },
  });

  const result = await validateCartAuthoritative(
    [{ productId: 'p_unknown', quantity: 1, expectedPrice: 800 }],
    'delivery',
    {
      db,
      getSyncModeFn: () => 'owner',
      getConfigStatusFn: () => ({
        configured: true,
        webhookConfigured: true,
        baseUrl: 'https://ewity.example',
        hasToken: true,
        hasOnlineLocationId: true,
        onlineLocationId: 'loc_1',
        hasWebhookSecret: true,
        syncIntervalMinutes: 15,
        orderPollIntervalSeconds: 45,
        schedulerEnabled: false,
        missingVars: [],
      }),
      getLocationIdFn: async () => 'loc_1',
      validateCartFn: async () => ({
        data: {
          subtotal: 800,
          total: 800,
          lines: [{ variant_id: 'var_unk_1', unit_price: 800 }],
        },
      }),
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.blocking, true);
  assert.equal(result.lines[0].available, false);
});

test('runIncrementalCatalogueSync keeps online-enabled parent visible when remaining variant is out of stock', async () => {
  const { db, store } = createInMemoryFirestore({
    'products/p_inc': {
      ewityProductId: 'ew_inc_1',
      ewityLocationId: 'loc_1',
      syncSource: 'ewity',
      name: 'Silk Kurti',
      price: 900,
      isActive: true,
      onlineEnabled: true,
      isAvailable: true,
      outOfStock: false,
      stock: 3,
      hasStockCount: true,
      variants: [
        {
          id: 'v_missing',
          ewityVariantId: 'v_missing',
          sku: 'SK-S',
          price: 900,
          stock: 3,
          hasStockCount: true,
          available: true,
          onlineEnabled: true,
          outOfStock: false,
          isActive: true,
          attributes: { Size: 'S' },
        },
        {
          id: 'v_oos',
          ewityVariantId: 'v_oos',
          sku: 'SK-M',
          price: 900,
          stock: 0,
          hasStockCount: true,
          available: false,
          onlineEnabled: true,
          outOfStock: true,
          isActive: true,
          attributes: { Size: 'M' },
        },
      ],
    },
  });

  await runIncrementalVariantLookup(
    ['v_missing'],
    'webhook',
    'loc_1',
    { deactivateMissing: true },
    {
      db,
      skipLockCheck: true,
      getEffectiveLocationIdFn: async () => 'loc_1',
      acquireLeaseFn: async () => ({ acquired: true, ownerId: 'test', leaseUntilMs: Date.now() + 60000 }),
      renewLeaseFn: async () => ({ acquired: true, ownerId: 'test', leaseUntilMs: Date.now() + 60000 }),
      releaseLeaseFn: async () => true,
      lookupCatalogueVariantsFn: async () => [],
    }
  );

  const updated = store.get('products/p_inc')!;
  const updatedVariants = updated.variants as Array<Record<string, unknown>>;
  assert.equal(updatedVariants[0].onlineEnabled, false);
  assert.equal(updatedVariants[0].available, false);
  assert.equal(updatedVariants[0].outOfStock, true);
  assert.equal(updatedVariants[0].stockState, 'out_of_stock');

  // Remaining variant v_oos is online-enabled but out of stock -> parent stays onlineEnabled & visible
  assert.equal(updated.onlineEnabled, true);
  assert.equal(updated.isActive, true);
  assert.equal(updated.isAvailable, false);
  assert.equal(updated.outOfStock, true);
  assert.equal(updated.stockState, 'out_of_stock');
  assert.equal(isProductVisibleOnStorefront(updated), true);
  assert.equal(isProductPurchasable(updated), false);
});

test('Shared availability policy enforces checkout rules across Ewity and manual products', () => {
  const disabled = evaluateProductAvailability(
    {
      syncSource: 'ewity',
      isActive: true,
      onlineEnabled: false,
      isAvailable: false,
      outOfStock: false,
      stock: 10,
      hasStockCount: true,
    },
    1
  );
  assert.equal(disabled.purchasable, false);
  assert.equal(disabled.status, 'online_disabled');

  const unknown = evaluateProductAvailability(
    {
      syncSource: 'ewity',
      isActive: true,
      isAvailable: true,
      outOfStock: false,
      stock: 10,
      hasStockCount: true,
    },
    1
  );
  assert.equal(unknown.purchasable, false);
  assert.equal(unknown.status, 'eligibility_unknown');

  const negative = evaluateProductAvailability(
    {
      syncSource: 'ewity',
      isActive: true,
      onlineEnabled: true,
      isAvailable: false,
      outOfStock: false,
      stock: -2,
      hasStockCount: true,
    },
    1
  );
  assert.equal(negative.purchasable, false);
  assert.equal(negative.visibleOnStorefront, true);
  assert.equal(negative.status, 'out_of_stock');

  const untrackedOk = evaluateProductAvailability(
    {
      syncSource: 'ewity',
      isActive: true,
      onlineEnabled: true,
      isAvailable: true,
      outOfStock: false,
      stock: 0,
      hasStockCount: false,
    },
    2
  );
  assert.equal(untrackedOk.purchasable, true);
  assert.equal(untrackedOk.tracksNumericStock, false);
  assert.equal(untrackedOk.stockState, 'unknown');

  const manualOk = evaluateProductAvailability(
    {
      syncSource: 'manual',
      isActive: true,
      stock: 3,
    },
    2
  );
  assert.equal(manualOk.purchasable, true);
  assert.equal(manualOk.tracksNumericStock, true);
  assert.equal(manualOk.numericStock, 3);

  const manualInsufficient = evaluateProductAvailability(
    {
      syncSource: 'manual',
      isActive: true,
      stock: 1,
    },
    2
  );
  assert.equal(manualInsufficient.purchasable, false);
});

test('runIncrementalVariantLookup preserves negative tracked stock when remaining variant stays online-enabled', async () => {
  const { db, store } = createInMemoryFirestore({
    'products/p_inc_neg': {
      ewityProductId: 'ew_inc_neg',
      ewityLocationId: 'loc_1',
      syncSource: 'ewity',
      name: 'Embroidered Kaftan',
      price: 1500,
      isActive: true,
      onlineEnabled: true,
      isAvailable: true,
      outOfStock: false,
      stock: 1,
      hasStockCount: true,
      variants: [
        {
          id: 'v_removed',
          ewityVariantId: 'v_removed',
          sku: 'EK-S',
          price: 1500,
          stock: 3,
          hasStockCount: true,
          available: true,
          onlineEnabled: true,
          outOfStock: false,
          isActive: true,
          attributes: { Size: 'S' },
        },
        {
          id: 'v_neg',
          ewityVariantId: 'v_neg',
          sku: 'EK-L',
          price: 1500,
          stock: -2,
          hasStockCount: true,
          available: false,
          onlineEnabled: true,
          outOfStock: true,
          isActive: true,
          attributes: { Size: 'L' },
        },
      ],
    },
  });

  await runIncrementalVariantLookup(
    ['v_removed'],
    'webhook',
    'loc_1',
    { deactivateMissing: true },
    {
      db,
      skipLockCheck: true,
      getEffectiveLocationIdFn: async () => 'loc_1',
      acquireLeaseFn: async () => ({ acquired: true, ownerId: 'test', leaseUntilMs: Date.now() + 60000 }),
      renewLeaseFn: async () => ({ acquired: true, ownerId: 'test', leaseUntilMs: Date.now() + 60000 }),
      releaseLeaseFn: async () => true,
      lookupCatalogueVariantsFn: async () => [],
    }
  );

  const updated = store.get('products/p_inc_neg')!;
  assert.equal(updated.onlineEnabled, true);
  assert.equal(updated.isActive, true);
  assert.equal(updated.isAvailable, false);
  assert.equal(updated.outOfStock, true);
  assert.equal(updated.stockState, 'out_of_stock');
  assert.equal(updated.stock, -2);
  assert.equal(isProductVisibleOnStorefront(updated), true);
  assert.equal(isProductPurchasable(updated), false);
});

