import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EwityClient,
  isEwityFullCatalogueEndpointPath,
  validateEwityFullCatalogueResponse,
} from '../ewityClient.js';
import {
  runFullCatalogueSync,
  validateCataloguePageResponse,
} from '../ewityCatalogueSyncService.js';

type DocData = Record<string, unknown>;

function createFakeFirestore(seed?: Record<string, DocData>) {
  const store = new Map<string, DocData>();
  let autoIdCounter = 0;

  if (seed) {
    for (const [docPath, data] of Object.entries(seed)) {
      store.set(docPath, structuredClone(data));
    }
  }

  const makeSnap = (docPath: string) => {
    const parts = docPath.split('/');
    const id = parts[parts.length - 1];
    const data = store.get(docPath);
    return {
      id,
      ref: makeDocRef(docPath),
      exists: data !== undefined,
      data: () => (data ? structuredClone(data) : undefined),
    };
  };

  const makeDocRef = (docPath: string) => ({
    path: docPath,
    id: docPath.split('/').pop() || '',
    async get() {
      return makeSnap(docPath);
    },
    async set(data: DocData, opts?: { merge?: boolean }) {
      const base = opts?.merge ? store.get(docPath) || {} : {};
      store.set(docPath, { ...base, ...data });
    },
  });

  const makeQuery = (collectionName: string, filters: Array<{ field: string; op: string; value: unknown }> = [], maxDocs?: number) => ({
    where(field: string, op: string, value: unknown) {
      return makeQuery(collectionName, [...filters, { field, op, value }], maxDocs);
    },
    limit(n: number) {
      return makeQuery(collectionName, filters, n);
    },
    async get() {
      const prefix = `${collectionName}/`;
      const matched = [];
      for (const [docPath, data] of store.entries()) {
        if (!docPath.startsWith(prefix)) continue;
        const ok = filters.every((f) => f.op === '==' && data[f.field] === f.value);
        if (ok) matched.push(makeSnap(docPath));
      }
      const docs = maxDocs !== undefined ? matched.slice(0, maxDocs) : matched;
      return { empty: docs.length === 0, size: docs.length, docs };
    },
  });

  return {
    store,
    doc: (docPath: string) => makeDocRef(docPath),
    collection: (name: string) => ({
      doc: (id?: string) => makeDocRef(`${name}/${id || `auto_${++autoIdCounter}`}`),
      where: (field: string, op: string, value: unknown) =>
        makeQuery(name, [{ field, op, value }]),
      limit: (n: number) => makeQuery(name, [], n),
      get: () => makeQuery(name).get(),
    }),
  };
}

function buildLocation2046Fixture() {
  const categories = Array.from({ length: 6 }, (_, i) => ({
    id: `cat_${i + 1}`,
    name: `Category ${i + 1}`,
  }));
  const products = Array.from({ length: 11 }, (_, i) => ({
    id: `ew_${i + 1}`,
    name: `Product ${i + 1}`,
    category_id: `cat_${(i % 6) + 1}`,
    price: 100 + i * 10,
    active: true,
    variants: [{ id: `var_${i + 1}`, name: 'Default', price: 100 + i * 10, stock: 5 }],
  }));
  return {
    data: {
      categories,
      products,
    },
  };
}

async function withMockedEwityFetch<T>(
  payload: unknown,
  headers: Record<string, string>,
  fn: (infoLogs: string[]) => Promise<T>,
  baseUrl: string = 'https://api.ewitypos.com/platform-v1'
): Promise<T> {
  const prevFetch = globalThis.fetch;
  const prevBase = process.env.EWITY_API_BASE_URL;
  const prevToken = process.env.EWITY_PLATFORM_TOKEN;
  const prevLoc = process.env.EWITY_ONLINE_LOCATION_ID;
  const prevMode = process.env.EWITY_SYNC_MODE;
  const prevInfo = console.info;
  const infoLogs: string[] = [];

  try {
    process.env.EWITY_API_BASE_URL = baseUrl;
    process.env.EWITY_PLATFORM_TOKEN = 'phase_b_mock_token';
    process.env.EWITY_ONLINE_LOCATION_ID = '2046';
    process.env.EWITY_SYNC_MODE = 'owner';
    console.info = (...args: unknown[]) => {
      infoLogs.push(args.map(String).join(' '));
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json', ...headers },
      })) as typeof fetch;

    return await fn(infoLogs);
  } finally {
    globalThis.fetch = prevFetch;
    console.info = prevInfo;
    if (prevBase === undefined) delete process.env.EWITY_API_BASE_URL;
    else process.env.EWITY_API_BASE_URL = prevBase;
    if (prevToken === undefined) delete process.env.EWITY_PLATFORM_TOKEN;
    else process.env.EWITY_PLATFORM_TOKEN = prevToken;
    if (prevLoc === undefined) delete process.env.EWITY_ONLINE_LOCATION_ID;
    else process.env.EWITY_ONLINE_LOCATION_ID = prevLoc;
    if (prevMode === undefined) delete process.env.EWITY_SYNC_MODE;
    else process.env.EWITY_SYNC_MODE = prevMode;
  }
}

const FULL_ENDPOINT = '/platform-v1/locations/2046/catalogue';

test('isEwityFullCatalogueEndpointPath matches only /platform-v1/locations/{id}/catalogue', () => {
  assert.equal(isEwityFullCatalogueEndpointPath('/platform-v1/locations/2046/catalogue'), true);
  assert.equal(isEwityFullCatalogueEndpointPath('/platform-v1/locations/2046/catalogue/'), true);
  assert.equal(isEwityFullCatalogueEndpointPath('/apps-v1/products/locations/2046'), false);
  assert.equal(isEwityFullCatalogueEndpointPath('/platform-v1/locations/2046/catalogue/lookup'), false);
  assert.equal(isEwityFullCatalogueEndpointPath('/locations/2046/catalogue'), false);
});

test('Valid full-catalogue response with 6 categories and 11 products and no pagination passes completeness validation', async () => {
  const fixture = buildLocation2046Fixture();

  await withMockedEwityFetch(fixture, {}, async (infoLogs) => {
    const client = new EwityClient();
    const page = await client.getLocationCataloguePage('2046', 1, 100);

    assert.equal(page.pagination, undefined);
    assert.equal(page.data.length, 11);
    assert.equal(page.fullCatalogueValidation?.isFullCatalogueEndpoint, true);
    assert.equal(page.fullCatalogueValidation?.valid, true);
    assert.equal(page.fullCatalogueValidation?.malformed, false);
    assert.equal(page.fullCatalogueValidation?.empty, false);
    assert.equal(page.fullCatalogueValidation?.categoryCount, 6);
    assert.equal(page.fullCatalogueValidation?.productCount, 11);
    assert.equal(page.fullCatalogueValidation?.flattenedItemCount, 11);

    const validation = validateCataloguePageResponse(page, 1, 100, 0);
    assert.equal(validation.malformed, false);
    assert.equal(validation.empty, false);
    assert.equal(validation.paginationComplete, true);
    assert.equal(validation.completenessMode, 'full_catalogue');
    assert.equal(validation.fullCatalogueValidated, true);
    assert.equal(validation.expectedProductCount, 11);
    assert.equal(validation.reason, undefined);

    // Phase A diagnostic log stays intact and leak-free
    const diagLine = infoLogs.find((l) => l.includes('[EwityClient] Catalogue response shape'));
    assert.ok(diagLine);
    assert.ok(!diagLine.includes('Product 1'));
    assert.ok(!diagLine.includes('phase_b_mock_token'));
  });
});

test('Valid full-catalogue response with empty product array completes cleanly when store has no active products', async () => {
  const fixture = {
    data: {
      categories: [{ id: 'cat_1', name: 'Empty Category' }],
      products: [],
    },
  };

  await withMockedEwityFetch(fixture, {}, async () => {
    const client = new EwityClient();
    const fakeDb = createFakeFirestore();

    const res = await runFullCatalogueSync('manual', 'test', '2046', {
      db: fakeDb as never,
      skipLockCheck: true,
      getLocationCataloguePageFn: client.getLocationCataloguePage.bind(client),
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.counts.fetched, 0);
    assert.equal(res.counts.deactivated, 0);
    assert.equal(res.counts.failed, 0);
    assert.deepEqual(res.errors, []);
  });
});

test('Valid full-catalogue response with empty product array still blocks mass deactivation when active products exist', async () => {
  const fixture = {
    data: {
      categories: [],
      products: [],
    },
  };

  await withMockedEwityFetch(fixture, {}, async () => {
    const client = new EwityClient();
    const fakeDb = createFakeFirestore({
      'products/p1': { ewityProductId: 'ew_1', ewityLocationId: '2046', isActive: true, price: 200 },
      'products/p2': { ewityProductId: 'ew_2', ewityLocationId: '2046', isActive: true, price: 300 },
    });

    const res = await runFullCatalogueSync('manual', 'test', '2046', {
      db: fakeDb as never,
      skipLockCheck: true,
      maxDeactivationRatio: 0.5,
      getLocationCataloguePageFn: client.getLocationCataloguePage.bind(client),
    });

    assert.equal(res.status, 'partial');
    assert.equal(res.counts.deactivated, 0);
    assert.equal(fakeDb.store.get('products/p1')?.isActive, true);
    assert.equal(fakeDb.store.get('products/p2')?.isActive, true);
    assert.ok(res.errors.some((e) => /blocked mass product deactivation/i.test(e)));
  });
});

test('Missing categories fails full-catalogue validation and blocks deactivation', async () => {
  const payload = { data: { products: [{ id: 'ew_1', name: 'Item 1' }] } };
  const result = validateEwityFullCatalogueResponse(payload, null, 1, FULL_ENDPOINT);
  assert.equal(result.valid, false);
  assert.equal(result.malformed, true);
  assert.ok(/categories/i.test(result.reason || ''));

  const pageCheck = validateCataloguePageResponse(
    { data: [{ id: 'ew_1', name: 'Item 1' }], fullCatalogueValidation: result },
    1,
    100,
    0
  );
  assert.equal(pageCheck.malformed, true);
  assert.equal(pageCheck.paginationComplete, false);
});

test('Missing products fails full-catalogue validation and blocks deactivation', () => {
  const payload = { data: { categories: [{ id: 'cat_1', name: 'Cat 1' }] } };
  const result = validateEwityFullCatalogueResponse(payload, null, 0, FULL_ENDPOINT);
  assert.equal(result.valid, false);
  assert.equal(result.malformed, true);
  assert.ok(/products/i.test(result.reason || ''));
});

test('Wrong data type fails full-catalogue validation', () => {
  for (const badPayload of [
    { data: [] },
    { data: null },
    { data: 'not-an-object' },
    null,
    [],
  ]) {
    const result = validateEwityFullCatalogueResponse(badPayload, null, 0, FULL_ENDPOINT);
    assert.equal(result.valid, false);
    assert.equal(result.malformed, true);
  }
});

test('Invalid category entries fail full-catalogue validation without leaking raw data', () => {
  const badCategories = [
    { data: { categories: [null], products: [] } },
    { data: { categories: [{ name: 'Secret Missing Id' }], products: [] } },
    { data: { categories: [{ id: 'cat_1' }], products: [] } },
    { data: { categories: [{ id: 'cat_1', name: 'Cat', subcategories: 'invalid' }], products: [] } },
  ];

  for (const payload of badCategories) {
    const result = validateEwityFullCatalogueResponse(payload, null, 0, FULL_ENDPOINT);
    assert.equal(result.valid, false);
    assert.equal(result.malformed, true);
    assert.ok(/category/i.test(result.reason || ''));
    assert.ok(!String(result.reason || '').includes('Secret Missing Id'));
  }
});

test('Invalid product entries fail full-catalogue validation without leaking raw data', () => {
  const cases: Array<{ payload: unknown; flattened: number }> = [
    { payload: { data: { categories: [], products: ['not-an-object'] } }, flattened: 0 },
    { payload: { data: { categories: [], products: [{ name: 'Secret No ID' }] } }, flattened: 1 },
    { payload: { data: { categories: [], products: [{ id: 'ew_1' }] } }, flattened: 1 },
    {
      payload: {
        data: {
          categories: [],
          products: [
            { id: 'ew_1', name: 'Dup A' },
            { id: 'ew_1', name: 'Dup B' },
          ],
        },
      },
      flattened: 1,
    },
    {
      payload: {
        data: {
          categories: [],
          products: [{ id: 'ew_1', name: 'Bad Variants', variants: 'oops' }],
        },
      },
      flattened: 1,
    },
    {
      payload: {
        data: {
          categories: [],
          products: [{ id: 'ew_1', name: 'Valid Item' }],
        },
      },
      flattened: 2, // count mismatch
    },
  ];

  for (const { payload, flattened } of cases) {
    const result = validateEwityFullCatalogueResponse(payload, null, flattened, FULL_ENDPOINT);
    assert.equal(result.valid, false);
    assert.equal(result.malformed, true);
    assert.ok(!String(result.reason || '').includes('Secret No ID'));
    assert.ok(!String(result.reason || '').includes('Dup A'));
  }
});

test('Unexpected response structure and non-full-catalogue endpoints fail full-catalogue validation', () => {
  const unexpectedPayloads = [
    { unexpected: true },
    { categories: [{ id: 'c1', name: 'C1' }], products: [{ id: 'p1', name: 'P1' }] },
    { data: { categories: [], products: [] }, success: false },
  ];

  for (const payload of unexpectedPayloads) {
    const result = validateEwityFullCatalogueResponse(payload, null, 0, FULL_ENDPOINT);
    assert.equal(result.valid, false);
    assert.equal(result.malformed, true);
  }

  // Wrong endpoint path cannot use full-catalogue completeness bypass
  const wrongEndpointResult = validateEwityFullCatalogueResponse(
    buildLocation2046Fixture(),
    null,
    11,
    '/apps-v1/products/locations/2046'
  );
  assert.equal(wrongEndpointResult.valid, false);
  assert.equal(wrongEndpointResult.malformed, false);

  // Even if forged onto pageRes, validateCataloguePageResponse refuses wrong endpoint
  const pageCheck = validateCataloguePageResponse(
    {
      data: [{ id: 'ew_1', name: 'Item 1' }],
      fullCatalogueValidation: {
        ...wrongEndpointResult,
        valid: true,
        malformed: false,
        productCount: 1,
        flattenedItemCount: 1,
        hasPaginationIndicators: false,
      },
    },
    1,
    100,
    0
  );
  assert.equal(pageCheck.paginationComplete, false);
  assert.ok(/missing pagination/i.test(pageCheck.reason || ''));
});

test('Existing paginated response behavior remains unchanged', () => {
  const page1 = validateCataloguePageResponse(
    {
      data: [{ id: 'ew_1', name: 'Item 1' }],
      pagination: { current: 1, lastPage: 2, total: 2 },
    },
    1,
    100,
    0
  );
  assert.equal(page1.paginationComplete, false);
  assert.equal(page1.hasExplicitPagination, true);
  assert.equal(page1.lastPage, 2);

  const page2 = validateCataloguePageResponse(
    {
      data: [{ id: 'ew_2', name: 'Item 2' }],
      pagination: { current: 2, lastPage: 2, total: 2 },
    },
    2,
    100,
    1
  );
  assert.equal(page2.paginationComplete, true);
  assert.equal(page2.hasExplicitPagination, true);
});

test('Missing pagination on non-full-catalogue endpoint response still skips deactivation', async () => {
  const fakeDb = createFakeFirestore({
    'products/p1': { ewityProductId: 'ew_1', ewityLocationId: '2046', isActive: true, price: 100 },
    'products/p2': { ewityProductId: 'ew_2', ewityLocationId: '2046', isActive: true, price: 200 },
  });

  await withMockedEwityFetch(
    buildLocation2046Fixture(),
    {},
    async () => {
      const client = new EwityClient();
      const res = await runFullCatalogueSync('manual', 'test', '2046', {
        db: fakeDb as never,
        skipLockCheck: true,
        getLocationCataloguePageFn: client.getLocationCataloguePage.bind(client),
      });

      assert.equal(res.status, 'partial');
      assert.equal(res.counts.deactivated, 0);
      assert.equal(fakeDb.store.get('products/p2')?.isActive, true);
      assert.ok(res.errors.some((e) => /missing pagination/i.test(e)));
    },
    'https://api.ewitypos.com/apps-v1'
  );
});

test('Mapping or processing error during full-catalogue sync prevents deactivation', async () => {
  const fixture = {
    data: {
      categories: [{ id: 'cat_1', name: 'Cat 1' }],
      products: [
        { id: 'ew_1', name: 'Product 1', price: 100, active: true },
        { id: 'ew_2', name: 'Product 2', price: 150, active: true },
      ],
    },
  };

  await withMockedEwityFetch(fixture, {}, async () => {
    const client = new EwityClient();
    const fakeDb = createFakeFirestore({
      'products/p1': { ewityProductId: 'ew_1', ewityLocationId: '2046', isActive: true, price: 100 },
      'products/p2': { ewityProductId: 'ew_2', ewityLocationId: '2046', isActive: true, price: 150 },
      'products/p3': { ewityProductId: 'ew_removed', ewityLocationId: '2046', isActive: true, price: 200 },
    });

    // Inject a processing failure on the second product upsert
    const origCollection = fakeDb.collection.bind(fakeDb);
    let productQueries = 0;
    const wrapQuery = (q: ReturnType<ReturnType<typeof origCollection>['where']>) => {
      const origGet = q.get.bind(q);
      const origLimit = q.limit.bind(q);
      q.get = async () => {
        productQueries += 1;
        if (productQueries === 2) {
          throw new Error('Simulated Firestore write/mapping error');
        }
        return origGet();
      };
      q.limit = (n: number) => wrapQuery(origLimit(n));
      return q;
    };
    fakeDb.collection = (name: string) => {
      const col = origCollection(name);
      if (name === 'products') {
        const origWhere = col.where.bind(col);
        col.where = (field: string, op: string, value: unknown) =>
          wrapQuery(origWhere(field, op, value));
      }
      return col;
    };

    const res = await runFullCatalogueSync('manual', 'test', '2046', {
      db: fakeDb as never,
      skipLockCheck: true,
      getLocationCataloguePageFn: client.getLocationCataloguePage.bind(client),
    });

    assert.equal(res.status, 'partial');
    assert.equal(res.counts.failed, 1);
    assert.equal(res.counts.deactivated, 0);
    assert.equal(fakeDb.store.get('products/p3')?.isActive, true);
    assert.ok(res.errors.some((e) => /skipped product deactivation/i.test(e)));
  });
});

test('Successful validated full-catalogue sync completes and deactivates genuinely removed product', async () => {
  const fixture = buildLocation2046Fixture(); // ew_1 .. ew_11
  const seed: Record<string, DocData> = {};
  for (let i = 1; i <= 11; i++) {
    seed[`products/p${i}`] = {
      ewityProductId: `ew_${i}`,
      ewityLocationId: '2046',
      isActive: true,
      isAvailable: true,
      price: 100,
    };
  }
  // 1 genuinely removed product (1/12 = 8.3% <= 50% threshold)
  seed['products/p_removed'] = {
    ewityProductId: 'ew_999_removed',
    ewityLocationId: '2046',
    isActive: true,
    isAvailable: true,
    price: 250,
  };

  const fakeDb = createFakeFirestore(seed);

  await withMockedEwityFetch(fixture, {}, async () => {
    const client = new EwityClient();
    const res = await runFullCatalogueSync('manual', 'test', '2046', {
      db: fakeDb as never,
      skipLockCheck: true,
      maxDeactivationRatio: 0.5,
      getLocationCataloguePageFn: client.getLocationCataloguePage.bind(client),
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.counts.fetched, 11);
    assert.equal(res.counts.updated, 11);
    assert.equal(res.counts.created, 0);
    assert.equal(res.counts.failed, 0);
    assert.equal(res.counts.deactivated, 1);
    assert.deepEqual(res.errors, []);

    assert.equal(fakeDb.store.get('products/p1')?.isActive, true);
    assert.equal(fakeDb.store.get('products/p11')?.isActive, true);
    assert.equal(fakeDb.store.get('products/p_removed')?.isActive, false);
    assert.equal(fakeDb.store.get('products/p_removed')?.isAvailable, false);
    assert.equal(fakeDb.store.get('products/p_removed')?.outOfStock, true);
  });
});

test('Full-catalogue sync blocks deactivation on malformed response and preserves all products', async () => {
  const fakeDb = createFakeFirestore({
    'products/p1': { ewityProductId: 'ew_1', ewityLocationId: '2046', isActive: true, price: 100 },
  });

  await withMockedEwityFetch(
    { data: { categories: [{ id: 'c1', name: 'C1' }] } }, // missing products array
    {},
    async () => {
      const client = new EwityClient();
      const res = await runFullCatalogueSync('manual', 'test', '2046', {
        db: fakeDb as never,
        skipLockCheck: true,
        getLocationCataloguePageFn: client.getLocationCataloguePage.bind(client),
      });

      assert.equal(res.status, 'failed');
      assert.equal(res.counts.deactivated, 0);
      assert.equal(fakeDb.store.get('products/p1')?.isActive, true);
      assert.ok(res.errors.some((e) => /products/i.test(e)));
    }
  );
});
