import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyImageSyncStats,
  extractProductImages,
  normalizeAndValidateImageUrl,
  upsertEwityProduct,
  type ImageSyncStats,
  type SyncCounts,
} from '../ewityCatalogueSyncService.js';
import { inspectEwityCatalogueResponseShape } from '../ewityClient.js';
import {
  computeJobProgressFromBatchStats,
  processCatalogueSyncBatch,
  startCatalogueSyncJob,
  type CatalogueSyncJobDeps,
} from '../ewityCatalogueSyncJobService.js';
import {
  getAllProductImages,
  getProductImageUrl,
  getVariantImageUrl,
  isSafeImageUrl,
} from '../../src/utils/productUtils.js';
import type { Product } from '../../src/types.js';

// Lightweight in-memory Firestore double matching server/ewityCatalogueSyncService expectations
class FakeDocSnapshot {
  constructor(
    public id: string,
    private _data: Record<string, unknown> | undefined,
    public ref: FakeDocRef
  ) {}
  get exists() {
    return this._data !== undefined;
  }
  data() {
    return this._data ? structuredClone(this._data) : undefined;
  }
}

class FakeDocRef {
  constructor(
    private db: FakeFirestore,
    public path: string
  ) {}
  get id() {
    const parts = this.path.split('/');
    return parts[parts.length - 1];
  }
  async get() {
    return new FakeDocSnapshot(this.id, this.db.store.get(this.path), this);
  }
  async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
    if (opts?.merge) {
      const prev = this.db.store.get(this.path) || {};
      this.db.store.set(this.path, structuredClone({ ...prev, ...data }));
    } else {
      this.db.store.set(this.path, structuredClone(data));
    }
  }
  async delete() {
    this.db.store.delete(this.path);
  }
  collection(name: string) {
    return new FakeCollectionRef(this.db, `${this.path}/${name}`);
  }
}

class FakeQuery {
  constructor(
    private db: FakeFirestore,
    private prefix: string,
    private filters: Array<{ field: string; op: string; value: unknown }> = [],
    private maxCount?: number
  ) {}
  where(field: string, op: string, value: unknown) {
    return new FakeQuery(this.db, this.prefix, [...this.filters, { field, op, value }], this.maxCount);
  }
  limit(n: number) {
    return new FakeQuery(this.db, this.prefix, this.filters, n);
  }
  orderBy() {
    return this;
  }
  async get() {
    const depth = this.prefix.split('/').length + 1;
    const docs: FakeDocSnapshot[] = [];
    for (const [path, val] of this.db.store.entries()) {
      if (!path.startsWith(`${this.prefix}/`)) continue;
      if (path.split('/').length !== depth) continue;
      const match = this.filters.every((f) => {
        if (f.op === '==') return val[f.field] === f.value;
        return false;
      });
      if (match) {
        const ref = new FakeDocRef(this.db, path);
        docs.push(new FakeDocSnapshot(ref.id, val, ref));
      }
    }
    const sliced = this.maxCount !== undefined ? docs.slice(0, this.maxCount) : docs;
    return { empty: sliced.length === 0, docs: sliced, size: sliced.length };
  }
}

class FakeCollectionRef extends FakeQuery {
  private colDb: FakeFirestore;
  private colPath: string;
  constructor(db: FakeFirestore, path: string) {
    super(db, path);
    this.colDb = db;
    this.colPath = path;
  }
  doc(id?: string) {
    const finalId = id || `auto_${++this.colDb.seq}`;
    return new FakeDocRef(this.colDb, `${this.colPath}/${finalId}`);
  }
}

class FakeFirestore {
  store = new Map<string, Record<string, unknown>>();
  seq = 0;
  doc(path: string) {
    return new FakeDocRef(this, path);
  }
  collection(path: string) {
    return new FakeCollectionRef(this, path);
  }
  async runTransaction<T>(fn: (tx: { get: (r: FakeDocRef) => Promise<FakeDocSnapshot>; set: (r: FakeDocRef, d: Record<string, unknown>, o?: { merge?: boolean }) => void }) => Promise<T>): Promise<T> {
    const tx = {
      get: (r: FakeDocRef) => r.get(),
      set: (r: FakeDocRef, d: Record<string, unknown>, o?: { merge?: boolean }) => {
        if (o?.merge) {
          const prev = this.store.get(r.path) || {};
          this.store.set(r.path, structuredClone({ ...prev, ...d }));
        } else {
          this.store.set(r.path, structuredClone(d));
        }
      },
    };
    return fn(tx);
  }
}

function emptyCounts(): SyncCounts {
  return { fetched: 0, created: 0, updated: 0, deactivated: 0, categoriesCreated: 0, failed: 0 };
}

test('1. extracts single Ewity thumbnail image (documented primary field)', () => {
  const result = extractProductImages({
    id: 'p1',
    name: 'Silk Scarf',
    thumbnail: 'https://cdn.ewity.com/products/silk-scarf-thumb.jpg',
  });
  assert.equal(result.primaryImageUrl, 'https://cdn.ewity.com/products/silk-scarf-thumb.jpg');
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].source, 'ewity');
  assert.equal(result.invalidCount, 0);
});

test('2. extracts multiple gallery images preserving primary-first ordering and nested object shapes', () => {
  const result = extractProductImages({
    id: 'p2',
    thumbnail: 'https://cdn.ewity.com/p2/primary.jpg',
    images: [
      { original: 'https://cdn.ewity.com/p2/gallery-1.jpg', color: 'Ivory' },
      'https://cdn.ewity.com/p2/gallery-2.jpg',
      { url: 'https://cdn.ewity.com/p2/gallery-3.jpg' },
      { secure_url: 'https://cdn.ewity.com/p2/gallery-4.jpg' },
    ],
  });
  assert.deepEqual(
    result.images.map((i) => i.url),
    [
      'https://cdn.ewity.com/p2/primary.jpg',
      'https://cdn.ewity.com/p2/gallery-1.jpg',
      'https://cdn.ewity.com/p2/gallery-2.jpg',
      'https://cdn.ewity.com/p2/gallery-3.jpg',
      'https://cdn.ewity.com/p2/gallery-4.jpg',
    ]
  );
  assert.equal(result.images[1].color, 'Ivory');
});

test('3. extracts variant-specific images and persists them on variants and gallery', async () => {
  const db = new FakeFirestore();
  const counts = emptyCounts();
  const imageStats = createEmptyImageSyncStats();
  await upsertEwityProduct(
    {
      id: 'p_variants',
      product_name: 'Leather Tote',
      price: 1200,
      attr_name_1: 'Color',
      thumbnail: 'https://cdn.ewity.com/tote/main.jpg',
      variants: [
        {
          id: 'v_red',
          attr_value_1: 'Crimson',
          price: 1200,
          stock: 4,
          thumbnail: 'https://cdn.ewity.com/tote/red.jpg',
        },
        {
          id: 'v_black',
          attr_value_1: 'Onyx',
          price: 1250,
          stock: 3,
          images: [{ url: 'https://cdn.ewity.com/tote/black-1.jpg' }, 'https://cdn.ewity.com/tote/black-2.jpg'],
        },
      ],
    },
    '2334',
    new Map(),
    counts,
    new Set(),
    { db: db as any, errors: [], imageStats }
  );

  const snap = await db.collection('products').where('ewityProductId', '==', 'p_variants').get();
  assert.equal(snap.size, 1);
  const saved = snap.docs[0].data()!;
  assert.equal(saved.image, 'https://cdn.ewity.com/tote/main.jpg');
  assert.equal(saved.imageSource, 'ewity');
  assert.equal((saved.images as Array<Record<string, unknown>>).length, 4);
  const savedVariants = saved.variants as Array<{ id: string; image?: string; images?: string[] }>;
  assert.equal(savedVariants[0].image, 'https://cdn.ewity.com/tote/red.jpg');
  assert.deepEqual(savedVariants[1].images, [
    'https://cdn.ewity.com/tote/black-1.jpg',
    'https://cdn.ewity.com/tote/black-2.jpg',
  ]);
  assert.equal(imageStats.productsImagesSaved, 1);
  assert.equal(imageStats.productsWithImagesReceived, 1);
});

test('4. handles products with no images safely without failing or deactivating', async () => {
  const db = new FakeFirestore();
  const counts = emptyCounts();
  const imageStats = createEmptyImageSyncStats();
  await upsertEwityProduct(
    { id: 'p_empty_img', product_name: 'No Image Piece', price: 250, stock: 5, active: true },
    '2334',
    new Map(),
    counts,
    new Set(),
    { db: db as any, errors: [], imageStats }
  );

  const snap = await db.collection('products').where('ewityProductId', '==', 'p_empty_img').get();
  const saved = snap.docs[0].data()!;
  assert.equal(saved.isActive, true);
  assert.deepEqual(saved.images, []);
  assert.equal(saved.image, null);
  assert.equal(imageStats.productsProcessed, 1);
  assert.equal(imageStats.productsWithoutImages, 1);
  assert.equal(imageStats.productsImagesSaved, 0);
  assert.equal(imageStats.imageSyncFailures, 0);
});

test('5. rejects null, empty, malformed, unsafe-scheme, credentialed, and private/localhost URLs', () => {
  assert.deepEqual(normalizeAndValidateImageUrl(null), { url: null, invalid: false });
  assert.deepEqual(normalizeAndValidateImageUrl('   '), { url: null, invalid: false });
  assert.equal(normalizeAndValidateImageUrl('javascript:alert(1)').invalid, true);
  assert.equal(normalizeAndValidateImageUrl('data:image/png;base64,abc').invalid, true);
  assert.equal(normalizeAndValidateImageUrl('http://localhost/img.jpg').invalid, true);
  assert.equal(normalizeAndValidateImageUrl('http://127.0.0.1/img.jpg').invalid, true);
  assert.equal(normalizeAndValidateImageUrl('http://169.254.169.254/latest/meta-data').invalid, true);
  assert.equal(normalizeAndValidateImageUrl('https://user:pass@cdn.ewity.com/a.jpg').invalid, true);
  assert.equal(normalizeAndValidateImageUrl('not a valid url').invalid, true);
  assert.equal(normalizeAndValidateImageUrl('https://cdn.ewity.com/').invalid, true);
  assert.equal(
    normalizeAndValidateImageUrl('//cdn.ewity.com/assets/item.webp').url,
    'https://cdn.ewity.com/assets/item.webp'
  );

  const extracted = extractProductImages({
    id: 'p_mixed',
    thumbnail: 'javascript:evil()',
    images: ['not-a-url', null, '', 'https://cdn.ewity.com/valid.jpg'],
  });
  assert.deepEqual(extracted.images.map((i) => i.url), ['https://cdn.ewity.com/valid.jpg']);
  assert.equal(extracted.invalidCount, 2);
});

test('6. deduplicates duplicate image URLs across thumbnail, images[], and variants', () => {
  const extracted = extractProductImages({
    id: 'p_dup',
    attr_name_1: 'Color',
    thumbnail: 'https://cdn.ewity.com/dup/a.jpg',
    images: [
      'https://cdn.ewity.com/dup/a.jpg',
      'https://cdn.ewity.com/dup/b.jpg',
      { url: 'https://cdn.ewity.com/dup/b.jpg' },
    ],
    variants: [
      { id: 'v1', attr_value_1: 'Sand', thumbnail: 'https://cdn.ewity.com/dup/b.jpg' },
    ],
  });
  assert.deepEqual(extracted.images.map((i) => i.url), [
    'https://cdn.ewity.com/dup/a.jpg',
    'https://cdn.ewity.com/dup/b.jpg',
  ]);
  // Enriched existing entry with variant color and variantId
  assert.equal(extracted.images[1].color, 'Sand');
  assert.equal(extracted.images[1].variantId, 'v1');
});

test('7. strictly preserves custom/admin images and legacy untagged images while recording ewityImages', async () => {
  const db = new FakeFirestore();
  await db.doc('products/custom_1').set({
    name: 'Editorial Bag',
    ewityProductId: 'ew_custom',
    ewityLocationId: '2334',
    image: 'https://cdn.nalaluxe.com/editorial-hero.jpg',
    images: [{ url: 'https://cdn.nalaluxe.com/editorial-hero.jpg', color: null, source: 'custom' }],
    imageSource: 'custom',
    price: 500,
    isActive: true,
  });
  await db.doc('products/legacy_1').set({
    name: 'Legacy Piece',
    ewityProductId: 'ew_legacy',
    ewityLocationId: '2334',
    images: [{ url: 'https://cdn.nalaluxe.com/legacy-manual.jpg', color: null }],
    price: 300,
    isActive: true,
  });

  const counts = emptyCounts();
  const imageStats = createEmptyImageSyncStats();
  await upsertEwityProduct(
    { id: 'ew_custom', product_name: 'Editorial Bag', price: 500, thumbnail: 'https://cdn.ewity.com/pos-bag.jpg' },
    '2334',
    new Map(),
    counts,
    new Set(),
    { db: db as any, errors: [], imageStats }
  );
  await upsertEwityProduct(
    { id: 'ew_legacy', product_name: 'Legacy Piece', price: 300, thumbnail: 'https://cdn.ewity.com/pos-legacy.jpg' },
    '2334',
    new Map(),
    counts,
    new Set(),
    { db: db as any, errors: [], imageStats }
  );

  const customSaved = (await db.doc('products/custom_1').get()).data()!;
  assert.equal(customSaved.image, 'https://cdn.nalaluxe.com/editorial-hero.jpg');
  assert.equal(customSaved.ewityImageUrl, 'https://cdn.ewity.com/pos-bag.jpg');
  assert.equal((customSaved.ewityImages as Array<{ url: string }>)[0].url, 'https://cdn.ewity.com/pos-bag.jpg');

  const legacySaved = (await db.doc('products/legacy_1').get()).data()!;
  assert.equal((legacySaved.images as Array<{ url: string }>)[0].url, 'https://cdn.nalaluxe.com/legacy-manual.jpg');
  assert.equal(legacySaved.ewityImageUrl, 'https://cdn.ewity.com/pos-legacy.jpg');
  assert.equal(imageStats.productsCustomImagesPreserved, 2);
});

test('8. updates Ewity-managed product when Ewity provides new images', async () => {
  const db = new FakeFirestore();
  await db.doc('products/ew_managed').set({
    name: 'Synced Vase',
    ewityProductId: 'ew_vase',
    ewityLocationId: '2334',
    image: 'https://cdn.ewity.com/old-vase.jpg',
    images: [{ url: 'https://cdn.ewity.com/old-vase.jpg', color: null, source: 'ewity' }],
    imageSource: 'ewity',
    price: 400,
    isActive: true,
  });

  const counts = emptyCounts();
  const imageStats = createEmptyImageSyncStats();
  await upsertEwityProduct(
    {
      id: 'ew_vase',
      product_name: 'Synced Vase',
      price: 400,
      thumbnail: 'https://cdn.ewity.com/new-vase-1.jpg?v=2&sig=abc123',
      images: ['https://cdn.ewity.com/new-vase-2.jpg?v=2'],
    },
    '2334',
    new Map(),
    counts,
    new Set(),
    { db: db as any, errors: [], imageStats }
  );

  const saved = (await db.doc('products/ew_managed').get()).data()!;
  // Query strings preserved intact!
  assert.equal(saved.image, 'https://cdn.ewity.com/new-vase-1.jpg?v=2&sig=abc123');
  assert.deepEqual(
    (saved.images as Array<{ url: string }>).map((i) => i.url),
    [
      'https://cdn.ewity.com/new-vase-1.jpg?v=2&sig=abc123',
      'https://cdn.ewity.com/new-vase-2.jpg?v=2',
    ]
  );
  assert.equal(imageStats.productsImagesSaved, 1);
});

test('9. preserves existing product and variant images when Ewity sends empty image fields', async () => {
  const db = new FakeFirestore();
  await db.doc('products/ew_keep').set({
    name: 'Ceramic Bowl',
    ewityProductId: 'ew_bowl',
    ewityLocationId: '2334',
    image: 'https://cdn.ewity.com/bowl-hero.jpg',
    images: [{ url: 'https://cdn.ewity.com/bowl-hero.jpg', color: null, source: 'ewity' }],
    imageSource: 'ewity',
    price: 180,
    variants: [
      { id: 'vb1', ewityVariantId: 'vb1', sku: 'B1', price: 180, stock: 2, image: 'https://cdn.ewity.com/bowl-v1.jpg', images: ['https://cdn.ewity.com/bowl-v1.jpg'] },
    ],
    isActive: true,
  });

  const counts = emptyCounts();
  const imageStats = createEmptyImageSyncStats();
  await upsertEwityProduct(
    {
      id: 'ew_bowl',
      product_name: 'Ceramic Bowl',
      price: 180,
      thumbnail: '',
      images: [],
      variants: [{ id: 'vb1', sku: 'B1', price: 180, stock: 5 }],
    },
    '2334',
    new Map(),
    counts,
    new Set(),
    { db: db as any, errors: [], imageStats }
  );

  const saved = (await db.doc('products/ew_keep').get()).data()!;
  assert.equal(saved.image, 'https://cdn.ewity.com/bowl-hero.jpg');
  assert.equal((saved.variants as Array<{ image?: string }>)[0].image, 'https://cdn.ewity.com/bowl-v1.jpg');
  assert.equal(imageStats.productsCustomImagesPreserved, 1);
  assert.equal(imageStats.productsWithoutImages, 1);
});

test('10. inspectEwityCatalogueResponseShape summarizes image field names without leaking URLs', () => {
  const secretTokenUrl = 'https://cdn.ewity.com/private/secret-token-xyz123.jpg?sig=supersecret';
  const shape = inspectEwityCatalogueResponseShape(
    {
      data: {
        categories: [{ id: 'c1', name: 'Home' }],
        products: [
          {
            id: 'p1',
            name: 'Lamp',
            thumbnail: secretTokenUrl,
            images: [{ url: secretTokenUrl, id: 99 }],
            variants: [{ id: 'v1', thumbnail: secretTokenUrl }],
          },
        ],
      },
    },
    null,
    1
  );

  const serialized = JSON.stringify(shape);
  assert.equal(serialized.includes('supersecret'), false);
  assert.equal(serialized.includes('secret-token-xyz123'), false);
  assert.equal(shape.imageFieldSummary?.productsWithAnyImageField, 1);
  assert.equal(shape.imageFieldSummary?.productFieldPresence.thumbnail, 1);
  assert.equal(shape.imageFieldSummary?.productFieldPresence.images, 1);
  assert.equal(shape.imageFieldSummary?.variantFieldPresence.thumbnail, 1);
  assert.deepEqual(shape.imageFieldSummary?.imageObjectKeys, ['id', 'url']);
});

test('11. storefront image helpers resolve primary, legacy, variant switching, and safe fallbacks', () => {
  assert.equal(isSafeImageUrl('javascript:alert(1)'), '');
  assert.equal(isSafeImageUrl('/assets/default-product.jpg'), '/assets/default-product.jpg');
  assert.equal(isSafeImageUrl('//cdn.ewity.com/a.jpg'), 'https://cdn.ewity.com/a.jpg');

  const product: Product = {
    id: 'prod_1',
    name: 'Linen Dress',
    description: '',
    price: 900,
    category: 'dresses',
    stock: 10,
    images: [
      'javascript:bad()',
      { url: 'https://cdn.ewity.com/dress/main.jpg', color: 'Ivory' },
      { url: 'https://cdn.ewity.com/dress/olive.jpg', color: 'Olive', variantId: 'var_olive' },
    ],
    variants: [
      { id: 'var_ivory', sku: 'LD-I', stock: 5, attributes: { Color: 'Ivory' } },
      {
        id: 'var_olive',
        ewityVariantId: 'var_olive',
        sku: 'LD-O',
        stock: 5,
        attributes: { Color: 'Olive' },
        image: 'https://cdn.ewity.com/dress/olive.jpg',
      },
    ],
  };

  assert.equal(getProductImageUrl(product), 'https://cdn.ewity.com/dress/main.jpg');
  assert.equal(getProductImageUrl(product, 1), 'https://cdn.ewity.com/dress/olive.jpg');
  assert.equal(
    getVariantImageUrl(product, product.variants![1], { Color: 'Olive' }),
    'https://cdn.ewity.com/dress/olive.jpg'
  );
  assert.equal(
    getVariantImageUrl(product, null, { Color: 'olive' }),
    'https://cdn.ewity.com/dress/olive.jpg'
  );
  assert.equal(getAllProductImages(product).length, 2);

  // Legacy single-image fallback
  const legacyProduct = {
    id: 'legacy_p',
    name: 'Old Item',
    description: '',
    price: 100,
    category: 'c',
    stock: 1,
    images: [],
    imageUrl: 'https://cdn.nalaluxe.com/legacy.jpg',
  } as unknown as Product;
  assert.equal(getProductImageUrl(legacyProduct), 'https://cdn.nalaluxe.com/legacy.jpg');
  assert.equal(getProductImageUrl({ ...legacyProduct, imageUrl: '' } as unknown as Product), '');
});

test('12. durable catalogue sync job aggregates imageStats idempotently without double-counting', async () => {
  const db = new FakeFirestore();
  const tasks: Array<{ jobId: string; batchIndex?: number; reconcileOnly?: boolean; runGeneration?: number }> = [];
  const leases = new Map<string, string>();
  const products = [
    { id: 'img_1', product_name: 'With Thumb', price: 100, thumbnail: 'https://cdn.ewity.com/1.jpg' },
    { id: 'img_2', product_name: 'Without Img', price: 150 },
    { id: 'img_3', product_name: 'With Bad Url', price: 200, thumbnail: 'not-a-url' },
  ];

  const deps: CatalogueSyncJobDeps = {
    db: db as any,
    batchSize: 10,
    concurrency: 2,
    getEffectiveLocationIdFn: async () => '2334',
    listStoresFn: async () => [{ id: 's1', name: 'NalaLuxe', online_locations: [{ id: '2334', name: 'Online' }] }],
    getLocationCataloguePageFn: async () => ({
      data: products,
      fullCatalogueValidation: {
        endpoint: '/platform-v1/locations/2334/catalogue',
        isFullCatalogueEndpoint: true,
        valid: true,
        malformed: false,
        empty: false,
        categoryCount: 1,
        productCount: products.length,
        flattenedItemCount: products.length,
        hasPaginationIndicators: false,
      },
    }),
    dispatcher: {
      isConfigured: () => true,
      getMissingVars: () => [],
      enqueueBatchTask: async (payload) => {
        tasks.push(payload);
        return { taskName: `task_${tasks.length}` };
      },
    },
    acquireLeaseFn: async (path, owner, ms) => {
      if (leases.has(path) && leases.get(path) !== owner) {
        return { acquired: false, ownerId: leases.get(path)!, expiresAtMs: Date.now() + ms };
      }
      leases.set(path, owner);
      return { acquired: true, ownerId: owner, expiresAtMs: Date.now() + ms };
    },
    renewLeaseFn: async (path, owner, ms) => ({
      acquired: leases.get(path) === owner,
      ownerId: owner,
      expiresAtMs: Date.now() + ms,
    }),
    releaseLeaseFn: async (path, owner) => {
      if (leases.get(path) === owner) leases.delete(path);
      return true;
    },
  };

  const started = await startCatalogueSyncJob(
    { actorUid: 'admin_1', locationId: '2334', confirmed: true },
    deps
  );

  // Execute batch 0
  await processCatalogueSyncBatch({ jobId: started.jobId, batchIndex: 0, runGeneration: 1 }, deps);
  // Execute duplicate batch 0 (must be skipped & NOT double-count imageStats!)
  const dup = await processCatalogueSyncBatch({ jobId: started.jobId, batchIndex: 0, runGeneration: 1 }, deps);
  assert.equal(dup.skipped, true);

  // Execute final reconciliation
  const final = await processCatalogueSyncBatch({ jobId: started.jobId, reconcileOnly: true, runGeneration: 1 }, deps);
  assert.equal(final.job.status, 'completed');
  assert.deepEqual(final.job.imageStats, {
    productsProcessed: 3,
    productsWithImagesReceived: 1,
    productsImagesSaved: 1,
    productsWithoutImages: 2,
    productsWithInvalidUrls: 1,
    imageSyncFailures: 0,
    productsCustomImagesPreserved: 0,
  });

  // Verify pure aggregation helper matches
  const agg = computeJobProgressFromBatchStats(3, final.job.batchStats, 'completed');
  assert.deepEqual(agg.imageStats, final.job.imageStats);

  // Verify summary log & status doc persisted lastImageStats
  const statusDoc = (await db.doc('settings/ewity_status').get()).data()!;
  assert.deepEqual(statusDoc.lastImageStats as ImageSyncStats, final.job.imageStats);
  const logDoc = (await db.doc(`ewity_sync_logs/${started.jobId}`).get()).data()!;
  assert.deepEqual(logDoc.imageStats as ImageSyncStats, final.job.imageStats);
});
