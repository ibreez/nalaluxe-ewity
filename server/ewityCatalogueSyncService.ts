import { FieldValue } from 'firebase-admin/firestore';
import { adminDb, isPermissionDeniedError } from './firebaseAdmin.js';
import {
  ewityClient,
  EwityConfigError,
  getEwityConfig,
  getEwityConfigStatus,
} from './ewityClient.js';
import { slugify } from './validation.js';
import {
  claimOrGetUniqueConstraint,
  releaseUniqueConstraint,
} from './db/uniqueConstraints.js';

export type SyncType = 'full' | 'incremental' | 'webhook' | 'manual';

export interface SyncCounts {
  fetched: number;
  created: number;
  updated: number;
  deactivated: number;
  categoriesCreated: number;
  failed: number;
}

export interface SyncRunResult {
  logId: string;
  type: SyncType;
  locationId: string;
  status: 'completed' | 'partial' | 'failed';
  counts: SyncCounts;
  errors: string[];
  startedAt: string;
  completedAt: string;
}

const LOCK_DOC_PATH = 'integration_locks/ewity_catalogue_sync';
const STATUS_DOC_PATH = 'settings/ewity_status';
const CONFIG_DOC_PATH = 'settings/ewity_config';
const SYNC_LOGS_COLLECTION = 'ewity_sync_logs';
const LOCK_LEASE_MS = 2 * 60 * 1000; // 2 minutes (syncs complete in ~2–5s)

// Local in-memory guard to avoid redundant Firestore lock writes within the same process
let inProcessSyncRunning = false;

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toStringOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s.length > 0 ? s : null;
}

function extractImageUrl(raw: Record<string, unknown>): string | null {
  const candidates = [
    raw.image_url,
    raw.image,
    raw.thumbnail_url,
    Array.isArray(raw.images) ? raw.images[0] : null,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().startsWith('http')) {
      return c.trim();
    }
    if (c && typeof c === 'object' && 'url' in c) {
      const u = (c as { url?: unknown }).url;
      if (typeof u === 'string' && u.trim().startsWith('http')) {
        return u.trim();
      }
    }
  }
  return null;
}

function extractPrice(raw: Record<string, unknown>): number {
  const pricing = raw.pricing as Record<string, unknown> | undefined;
  const prices = raw.prices as Record<string, unknown> | undefined;
  return toFiniteNumber(
    raw.sales_price_with_tax ??
      raw.sales_price ??
      raw.selling_price ??
      raw.price ??
      pricing?.sales_price_with_tax ??
      pricing?.sales_price ??
      pricing?.selling_price ??
      pricing?.tax_inclusive ??
      pricing?.price ??
      prices?.sales_price_with_tax ??
      prices?.sales_price ??
      prices?.selling_price ??
      prices?.retail ??
      prices?.price,
    0
  );
}

function extractStockInfo(raw: Record<string, unknown>): {
  stock: number;
  hasStockCount: boolean;
} {
  const inventory =
    raw.inventory && typeof raw.inventory === 'object' && !Array.isArray(raw.inventory)
      ? (raw.inventory as Record<string, unknown>)
      : undefined;
  const rawStock =
    raw.stock_count ??
    raw.stock ??
    raw.count ??
    raw.quantity ??
    raw.stock_quantity ??
    raw.available_quantity ??
    raw.available_qty ??
    raw.inventory_quantity ??
    raw.on_hand ??
    raw.in_stock_qty ??
    inventory?.quantity ??
    inventory?.stock ??
    inventory?.stock_count ??
    inventory?.on_hand;

  if (rawStock === undefined || rawStock === null || rawStock === '') {
    return { stock: 0, hasStockCount: false };
  }
  const parsed = toFiniteNumber(rawStock, Number.NaN);
  if (!Number.isFinite(parsed)) {
    return { stock: 0, hasStockCount: false };
  }
  return { stock: Math.max(0, parsed), hasStockCount: true };
}

function extractStock(raw: Record<string, unknown>): number {
  return extractStockInfo(raw).stock;
}

function extractAvailability(raw: Record<string, unknown>): {
  available: boolean;
  outOfStock: boolean;
  isActive: boolean;
} {
  const isActive =
    raw.active === undefined
      ? raw.is_active === undefined
        ? true
        : Boolean(raw.is_active)
      : Boolean(raw.active);

  const outOfStock = Boolean(raw.out_of_stock);
  const available =
    raw.available === undefined ? isActive && !outOfStock : Boolean(raw.available);

  return { available, outOfStock, isActive };
}

function normalizeVariant(
  rawVariant: Record<string, unknown>,
  parentAttrNames?: { attr1: string | null; attr2: string | null; attr3: string | null }
) {
  const ewityVariantId = toStringOrNull(rawVariant.id ?? rawVariant.variant_id);
  const name = toStringOrNull(
    rawVariant.full_name ??
      rawVariant.product_name ??
      rawVariant.name ??
      rawVariant.title ??
      rawVariant.display_name
  );
  const sku =
    toStringOrNull(rawVariant.sku ?? rawVariant.code) ||
    (ewityVariantId ? `EWT-${ewityVariantId}` : '');
  const barcode = toStringOrNull(rawVariant.barcode);
  const price = extractPrice(rawVariant);
  const { stock, hasStockCount } = extractStockInfo(rawVariant);
  const { available, outOfStock } = extractAvailability(rawVariant);

  const rawAttrs = rawVariant.attributes;
  const attributes: Record<string, string> = {};
  if (rawAttrs && typeof rawAttrs === 'object' && !Array.isArray(rawAttrs)) {
    for (const [k, v] of Object.entries(rawAttrs)) {
      if (v !== undefined && v !== null && String(v).trim()) {
        attributes[k] = String(v).trim();
      }
    }
  } else {
    // Official Ewity platform-v1 variant schema uses attr_value_1..3 paired with product attr_name_1..3
    const pairs: Array<[string | null, string | null, string]> = [
      [parentAttrNames?.attr1 || null, toStringOrNull(rawVariant.attr_value_1), 'Option 1'],
      [parentAttrNames?.attr2 || null, toStringOrNull(rawVariant.attr_value_2), 'Option 2'],
      [parentAttrNames?.attr3 || null, toStringOrNull(rawVariant.attr_value_3), 'Option 3'],
    ];
    for (const [label, val, fallbackLabel] of pairs) {
      if (val) {
        attributes[label || fallbackLabel] = val;
      }
    }
    if (Object.keys(attributes).length === 0 && name && name !== 'Default') {
      attributes['Option'] = name;
    }
  }

  return {
    id: ewityVariantId || sku || slugify(name || 'default') || 'default',
    ewityVariantId,
    sku,
    barcode,
    price: price > 0 ? price : null,
    stock,
    hasStockCount,
    available,
    outOfStock,
    attributes,
    unit: toStringOrNull(
      rawVariant.unit ??
        (rawVariant.units as Record<string, unknown> | undefined)?.name
    ),
    taxes: Array.isArray(rawVariant.taxes) ? rawVariant.taxes : null,
  };
}

async function acquireLock(ownerId: string): Promise<boolean> {
  if (inProcessSyncRunning) return false;
  inProcessSyncRunning = true;

  const lockRef = adminDb.doc(LOCK_DOC_PATH);
  try {
    const acquired = await adminDb.runTransaction(async (tx) => {
      const snap = await tx.get(lockRef);
      const now = Date.now();
      if (snap.exists) {
        const data = snap.data() || {};
        const expiresAtMs =
          typeof data.expiresAtMs === 'number' ? data.expiresAtMs : 0;
        if (data.running === true && expiresAtMs > now) {
          return false;
        }
      }
      tx.set(lockRef, {
        running: true,
        ownerId,
        startedAtMs: now,
        expiresAtMs: now + LOCK_LEASE_MS,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return true;
    });

    if (!acquired) {
      inProcessSyncRunning = false;
    }
    return acquired;
  } catch (err) {
    inProcessSyncRunning = false;
    throw err;
  }
}

async function releaseLock() {
  inProcessSyncRunning = false;
  try {
    await adminDb.doc(LOCK_DOC_PATH).set(
      {
        running: false,
        expiresAtMs: 0,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  } catch (err) {
    console.warn('[EwitySync] Failed to release lock:', err);
  }
}

export async function getEffectiveOnlineLocationId(): Promise<string> {
  const envCfg = getEwityConfig();
  try {
    const snap = await adminDb.doc(CONFIG_DOC_PATH).get();
    const override = toStringOrNull(snap.data()?.selectedLocationId);
    if (override) return override;
  } catch (err) {
    if (!isPermissionDeniedError(err)) {
      console.warn('[EwitySync] Could not read ewity_config:', err);
    }
  }
  return envCfg.onlineLocationId;
}

async function ensureCategory(
  rawProduct: Record<string, unknown>,
  locationId: string,
  cache: Map<string, string>,
  counts: SyncCounts
): Promise<string> {
  const catObj = rawProduct.category as Record<string, unknown> | undefined;
  const ewityCategoryId = toStringOrNull(
    rawProduct.category_id ?? catObj?.id
  );
  const categoryName = toStringOrNull(
    rawProduct.category_name ??
      catObj?.name ??
      catObj?.title ??
      catObj?.category_name ??
      catObj?.display_name
  );

  if (!ewityCategoryId && !categoryName) {
    return 'uncategorized';
  }

  const cacheKey = ewityCategoryId
    ? `id:${ewityCategoryId}`
    : `name:${categoryName!.toLowerCase()}`;
  if (cache.has(cacheKey)) {
    return cache.get(cacheKey)!;
  }

  // Prefer stable ID mapping over name matching
  if (ewityCategoryId) {
    const byEwityId = await adminDb
      .collection('categories')
      .where('ewityCategoryId', '==', ewityCategoryId)
      .limit(1)
      .get();

    if (!byEwityId.empty) {
      const existingDoc = byEwityId.docs[0];
      const existingCat = existingDoc.data() || {};
      if (categoryName && existingCat.name !== categoryName) {
        const updateCat: Record<string, unknown> = {
          name: categoryName,
          ewityLocationId: locationId,
          lastSyncedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (
          typeof existingCat.slug !== 'string' ||
          existingCat.slug.startsWith('category-')
        ) {
          updateCat.slug = slugify(categoryName) || existingCat.slug;
        }
        await existingDoc.ref.set(updateCat, { merge: true });
      }
      cache.set(cacheKey, existingDoc.id);
      return existingDoc.id;
    }
  }

  // Create new category if none matched by Ewity ID (register unique constraint first when ID exists)
  const nameToUse = categoryName || `Category ${ewityCategoryId}`;
  const slug = slugify(nameToUse) || `category-${ewityCategoryId || Date.now()}`;
  const ref = adminDb.collection('categories').doc();

  if (ewityCategoryId) {
    const claim = await claimOrGetUniqueConstraint({
      scope: 'ewity_category',
      value: ewityCategoryId,
      targetCollection: 'categories',
      targetId: ref.id,
      allowExistingConflict: true,
    });
    if (!claim.claimed && claim.existingTargetId) {
      const targetRef = adminDb.collection('categories').doc(claim.existingTargetId);
      const targetSnap = await targetRef.get();
      if (targetSnap.exists) {
        const existingCat = targetSnap.data() || {};
        if (categoryName && existingCat.name !== categoryName) {
          const updateCat: Record<string, unknown> = {
            name: categoryName,
            ewityCategoryId,
            ewityLocationId: locationId,
            syncSource: 'ewity',
            lastSyncedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          };
          if (
            typeof existingCat.slug !== 'string' ||
            existingCat.slug.startsWith('category-')
          ) {
            updateCat.slug = slugify(categoryName) || existingCat.slug;
          }
          await targetRef.set(updateCat, { merge: true });
        } else if (!existingCat.ewityCategoryId) {
          await targetRef.set(
            {
              ewityCategoryId,
              ewityLocationId: locationId,
              syncSource: 'ewity',
              lastSyncedAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }
        cache.set(cacheKey, targetRef.id);
        return targetRef.id;
      }

      // Stale unique_constraints entry pointing to a deleted category doc — heal and re-claim
      await releaseUniqueConstraint('ewity_category', ewityCategoryId);
      await claimOrGetUniqueConstraint({
        scope: 'ewity_category',
        value: ewityCategoryId,
        targetCollection: 'categories',
        targetId: ref.id,
        allowExistingConflict: true,
      });
    }
  }

  await ref.set({
    name: nameToUse,
    slug,
    description: '',
    image: '',
    parentId: null,
    ewityCategoryId: ewityCategoryId || null,
    ewityLocationId: locationId,
    syncSource: 'ewity',
    lastSyncedAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });

  counts.categoriesCreated += 1;
  cache.set(cacheKey, ref.id);
  return ref.id;
}

async function upsertEwityProduct(
  rawProduct: Record<string, unknown>,
  locationId: string,
  categoryCache: Map<string, string>,
  counts: SyncCounts,
  seenEwityProductIds: Set<string>
) {
  const ewityProductId = toStringOrNull(rawProduct.id ?? rawProduct.product_id);
  if (!ewityProductId) {
    throw new Error('Skipped Ewity catalogue item missing product id.');
  }

  seenEwityProductIds.add(ewityProductId);

  const rawVariants = Array.isArray(rawProduct.variants)
    ? (rawProduct.variants as Array<Record<string, unknown>>)
    : [];
  const parentAttrNames = {
    attr1: toStringOrNull(rawProduct.attr_name_1),
    attr2: toStringOrNull(rawProduct.attr_name_2),
    attr3: toStringOrNull(rawProduct.attr_name_3),
  };
  const normalizedVariants = rawVariants.map((v) =>
    normalizeVariant(v, parentAttrNames)
  );

  const resolvedProductName =
    toStringOrNull(
      rawProduct.product_name ??
        rawProduct.name ??
        rawProduct.full_name ??
        rawProduct.title ??
        rawProduct.display_name ??
        (rawVariants[0]
          ? rawVariants[0].product_name ??
            rawVariants[0].name ??
            rawVariants[0].full_name ??
            rawVariants[0].title
          : null)
    );

  if (!resolvedProductName) {
    console.warn('[EwitySync] Product missing name field; raw keys:', Object.keys(rawProduct));
  }

  const name = resolvedProductName || `Unnamed Product (${ewityProductId})`;
  let basePrice = extractPrice(rawProduct);
  if (basePrice <= 0 && normalizedVariants.length > 0) {
    const positivePrices = normalizedVariants
      .map((v) => v.price)
      .filter((p): p is number => typeof p === 'number' && p > 0);
    if (positivePrices.length > 0) {
      basePrice = Math.min(...positivePrices);
    }
  }
  const { available, outOfStock, isActive } = extractAvailability(rawProduct);

  const productStockInfo = extractStockInfo(rawProduct);
  const variantsHaveStockCount = normalizedVariants.some((v) => v.hasStockCount);
  const hasStockCount =
    normalizedVariants.length > 0
      ? variantsHaveStockCount || productStockInfo.hasStockCount
      : productStockInfo.hasStockCount;
  const totalStock =
    normalizedVariants.length > 0
      ? variantsHaveStockCount
        ? normalizedVariants.reduce((sum, v) => sum + v.stock, 0)
        : productStockInfo.stock
      : productStockInfo.stock;

  const codes = (rawProduct.codes as Record<string, unknown> | undefined) || {};
  const sku = toStringOrNull(rawProduct.sku ?? codes.sku ?? normalizedVariants[0]?.sku);
  const barcode = toStringOrNull(
    rawProduct.barcode ?? codes.barcode ?? normalizedVariants[0]?.barcode
  );
  const brand = toStringOrNull(rawProduct.brand_name ?? rawProduct.brand);
  const unit = toStringOrNull(
    rawProduct.unit ??
      (rawProduct.units as Record<string, unknown> | undefined)?.name
  );
  const taxInfo = rawProduct.taxes ?? rawProduct.tax ?? null;
  const imageUrl = extractImageUrl(rawProduct);
  const categoryId = await ensureCategory(
    rawProduct,
    locationId,
    categoryCache,
    counts
  );

  // Match strictly by ewityProductId (never by name)
  const existingSnap = await adminDb
    .collection('products')
    .where('ewityProductId', '==', ewityProductId)
    .limit(1)
    .get();

  if (existingSnap.empty) {
    const newRef = adminDb.collection('products').doc();
    const claim = await claimOrGetUniqueConstraint({
      scope: 'ewity_product',
      value: ewityProductId,
      targetCollection: 'products',
      targetId: newRef.id,
      allowExistingConflict: true,
    });
    if (!claim.claimed && claim.existingTargetId) {
      // Canonical doc already mapped by unique_constraints (possibly missing ewityProductId/category
      // or deleted after a previous manual delete) — restore all Ewity-mastered fields cleanly.
      const canonicalRef = adminDb.collection('products').doc(claim.existingTargetId);
      const canonicalSnap = await canonicalRef.get();
      const canonicalData = canonicalSnap.exists ? canonicalSnap.data() || {} : {};
      const mergePayload: Record<string, unknown> = {
        name,
        price: basePrice,
        category:
          categoryId !== 'uncategorized'
            ? categoryId
            : canonicalData.category || 'uncategorized',
        stock: totalStock,
        hasStockCount,
        variants: normalizedVariants,
        sku,
        barcode,
        brand,
        unit,
        taxInfo,
        isActive,
        isAvailable: available,
        outOfStock,
        ewityProductId,
        ewityLocationId: locationId,
        syncSource: 'ewity',
        lastSyncedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (
        typeof canonicalData.slug !== 'string' ||
        canonicalData.slug.startsWith('unnamed-product-')
      ) {
        mergePayload.slug = slugify(name) || `product-${ewityProductId}`;
      }
      if (!canonicalSnap.exists) {
        mergePayload.description = toStringOrNull(rawProduct.description) || '';
        mergePayload.salePrice = null;
        mergePayload.images = imageUrl ? [{ url: imageUrl, color: null }] : [];
        mergePayload.isTrending = false;
        mergePayload.attributes = [];
        mergePayload.createdAt = FieldValue.serverTimestamp();
        await canonicalRef.set(mergePayload, { merge: true });
        counts.created += 1;
      } else {
        if (!canonicalData.description && rawProduct.description) {
          mergePayload.description = String(rawProduct.description);
        }
        if (
          imageUrl &&
          (!Array.isArray(canonicalData.images) || canonicalData.images.length === 0)
        ) {
          mergePayload.images = [{ url: imageUrl, color: null }];
        }
        await canonicalRef.set(mergePayload, { merge: true });
        counts.updated += 1;
      }
      return;
    }

    await newRef.set({
      name,
      slug: slugify(name) || `product-${ewityProductId}`,
      description: toStringOrNull(rawProduct.description) || '',
      price: basePrice,
      salePrice: null,
      category: categoryId,
      images: imageUrl ? [{ url: imageUrl, color: null }] : [],
      stock: totalStock,
      hasStockCount,
      isTrending: false,
      attributes: [],
      variants: normalizedVariants,
      sku,
      barcode,
      brand,
      unit,
      taxInfo,
      isActive,
      isAvailable: available,
      outOfStock,
      ewityProductId,
      ewityLocationId: locationId,
      syncSource: 'ewity',
      lastSyncedAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    counts.created += 1;
    return;
  }

  // Existing product: update Ewity-mastered fields while preserving website-only fields
  // (provenance, atelierArchive, isTrending, relatedProductIds, custom images if Ewity omits one,
  // existing slug/URL, custom description if already set on storefront)
  const existingDoc = existingSnap.docs[0];
  const existingData = existingDoc.data() || {};

  const updatePayload: Record<string, unknown> = {
    name,
    price: basePrice,
    category: categoryId !== 'uncategorized' ? categoryId : existingData.category || 'uncategorized',
    stock: totalStock,
    hasStockCount,
    variants: normalizedVariants,
    sku,
    barcode,
    brand,
    unit,
    taxInfo,
    isActive,
    isAvailable: available,
    outOfStock,
    ...(typeof existingData.slug !== 'string' ||
    existingData.slug.startsWith('unnamed-product-')
      ? { slug: slugify(name) || existingData.slug || `product-${ewityProductId}` }
      : {}),
    ewityProductId,
    ewityLocationId: locationId,
    syncSource: 'ewity',
    lastSyncedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };

  // Preserve custom storefront description if already authored
  if (!existingData.description && rawProduct.description) {
    updatePayload.description = String(rawProduct.description);
  }

  // Only populate image from Ewity if website product has no images yet
  if (
    imageUrl &&
    (!Array.isArray(existingData.images) || existingData.images.length === 0)
  ) {
    updatePayload.images = [{ url: imageUrl, color: null }];
  }

  await existingDoc.ref.set(updatePayload, { merge: true });
  counts.updated += 1;
}

export async function runFullCatalogueSync(
  syncType: SyncType = 'manual',
  triggeredBy: string = 'system',
  overrideLocationId?: string
): Promise<SyncRunResult> {
  const startedAt = new Date().toISOString();
  const locationId = (
    overrideLocationId || (await getEffectiveOnlineLocationId())
  ).trim();

  const status = getEwityConfigStatus(locationId);
  if (!status.configured) {
    throw new EwityConfigError(status.missingVars);
  }

  const lockOwner = `${syncType}:${triggeredBy}:${Date.now()}`;
  const acquired = await acquireLock(lockOwner);
  if (!acquired) {
    throw new Error('Another Ewity catalogue sync is already in progress.');
  }

  const logRef = adminDb.collection(SYNC_LOGS_COLLECTION).doc();
  const counts: SyncCounts = {
    fetched: 0,
    created: 0,
    updated: 0,
    deactivated: 0,
    categoriesCreated: 0,
    failed: 0,
  };
  const errors: string[] = [];
  const seenEwityProductIds = new Set<string>();
  const categoryCache = new Map<string, string>();

  try {
    await adminDb.doc(STATUS_DOC_PATH).set(
      {
        isRunning: true,
        lastRunStartedAt: FieldValue.serverTimestamp(),
        onlineLocationId: locationId,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    let currentPage = 1;
    let lastPage = 1;
    const MAX_PAGES = 200; // hard safety bound

    do {
      const pageRes = await ewityClient.getLocationCataloguePage(
        locationId,
        currentPage,
        100
      );
      const items = pageRes.data || [];
      counts.fetched += items.length;

      for (const item of items) {
        try {
          await upsertEwityProduct(
            item,
            locationId,
            categoryCache,
            counts,
            seenEwityProductIds
          );
        } catch (itemErr) {
          counts.failed += 1;
          const msg =
            itemErr instanceof Error ? itemErr.message : String(itemErr);
          if (errors.length < 50) errors.push(msg);
        }
      }

      lastPage =
        typeof pageRes.pagination?.lastPage === 'number' &&
        pageRes.pagination.lastPage >= 1
          ? Math.min(pageRes.pagination.lastPage, MAX_PAGES)
          : currentPage;
      currentPage += 1;
    } while (currentPage <= lastPage);

    // Reconciliation: mark previously Ewity-synced products for this location
    // that are no longer returned as inactive (never delete existing records).
    const existingSyncedSnap = await adminDb
      .collection('products')
      .where('ewityLocationId', '==', locationId)
      .get();

    for (const docSnap of existingSyncedSnap.docs) {
      const data = docSnap.data();
      const ewityId = toStringOrNull(data.ewityProductId);
      if (ewityId && !seenEwityProductIds.has(ewityId) && data.isActive !== false) {
        await docSnap.ref.set(
          {
            isActive: false,
            isAvailable: false,
            outOfStock: true,
            lastSyncedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        counts.deactivated += 1;
      }
    }

    const completedAt = new Date().toISOString();
    const runStatus: SyncRunResult['status'] =
      counts.failed > 0 ? 'partial' : 'completed';

    await logRef.set({
      type: syncType,
      triggeredBy,
      locationId,
      status: runStatus,
      counts,
      errors,
      startedAt,
      completedAt,
      createdAt: FieldValue.serverTimestamp(),
    });

    const intervalMs = getEwityConfig().syncIntervalMinutes * 60 * 1000;
    const nextScheduledSyncAt = new Date(Date.now() + intervalMs).toISOString();

    await adminDb.doc(STATUS_DOC_PATH).set(
      {
        isRunning: false,
        lastSyncStatus: runStatus,
        lastSuccessAt: FieldValue.serverTimestamp(),
        lastError: errors.length > 0 ? errors[0] : null,
        lastCounts: counts,
        onlineLocationId: locationId,
        nextScheduledSyncAt,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      logId: logRef.id,
      type: syncType,
      locationId,
      status: runStatus,
      counts,
      errors,
      startedAt,
      completedAt,
    };
  } catch (err) {
    const completedAt = new Date().toISOString();
    const errMsg = err instanceof Error ? err.message : String(err);
    errors.push(errMsg);

    await logRef
      .set({
        type: syncType,
        triggeredBy,
        locationId,
        status: 'failed',
        counts,
        errors,
        startedAt,
        completedAt,
        createdAt: FieldValue.serverTimestamp(),
      })
      .catch(() => {});

    await adminDb
      .doc(STATUS_DOC_PATH)
      .set(
        {
          isRunning: false,
          lastSyncStatus: 'failed',
          lastError: errMsg,
          lastCounts: counts,
          onlineLocationId: locationId,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      )
      .catch(() => {});

    throw err;
  } finally {
    await releaseLock();
  }
}

export async function runIncrementalVariantLookup(
  variantIds: Array<string | number>,
  triggeredBy: string = 'webhook',
  overrideLocationId?: string,
  options?: { deactivateMissing?: boolean }
): Promise<SyncRunResult> {
  const startedAt = new Date().toISOString();
  const locationId = (
    overrideLocationId || (await getEffectiveOnlineLocationId())
  ).trim();

  const status = getEwityConfigStatus(locationId);
  if (!status.configured) {
    throw new EwityConfigError(status.missingVars);
  }

  const lockOwner = `incremental:${triggeredBy}:${Date.now()}`;
  const acquired = await acquireLock(lockOwner);
  if (!acquired) {
    throw new Error('Another Ewity catalogue sync is already in progress.');
  }

  const logRef = adminDb.collection(SYNC_LOGS_COLLECTION).doc();
  const counts: SyncCounts = {
    fetched: 0,
    created: 0,
    updated: 0,
    deactivated: 0,
    categoriesCreated: 0,
    failed: 0,
  };
  const errors: string[] = [];
  const seenEwityProductIds = new Set<string>();
  const categoryCache = new Map<string, string>();
  const requestedVariantIds = Array.from(
    new Set(variantIds.map((v) => String(v).trim()).filter(Boolean))
  );

  try {
    const items = await ewityClient.lookupCatalogueVariants(locationId, requestedVariantIds);
    counts.fetched = items.length;
    const returnedVariantIds = new Set<string>();

    for (const item of items) {
      try {
        const pid = toStringOrNull(item.id ?? item.product_id);
        if (pid) returnedVariantIds.add(pid);
        if (Array.isArray(item.variants)) {
          for (const v of item.variants as Array<Record<string, unknown>>) {
            const vid = toStringOrNull(v?.id ?? v?.variant_id);
            if (vid) returnedVariantIds.add(vid);
          }
        }
        await upsertEwityProduct(
          item,
          locationId,
          categoryCache,
          counts,
          seenEwityProductIds
        );
      } catch (err) {
        counts.failed += 1;
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    // Per official Ewity catalogue.updated docs: requested variant_ids omitted from lookup were removed
    if (options?.deactivateMissing && requestedVariantIds.length > 0) {
      const missingVariantIds = new Set(
        requestedVariantIds.filter((vid) => !returnedVariantIds.has(vid))
      );
      if (missingVariantIds.size > 0) {
        const existingSnap = await adminDb
          .collection('products')
          .where('ewityLocationId', '==', locationId)
          .get();

        for (const docSnap of existingSnap.docs) {
          const data = docSnap.data() || {};
          const variants = Array.isArray(data.variants)
            ? (data.variants as Array<Record<string, unknown>>)
            : [];
          const ewityProductId = toStringOrNull(data.ewityProductId);

          if (variants.length > 0) {
            let changed = false;
            const nextVariants = variants.map((v) => {
              const vid = toStringOrNull(v.ewityVariantId ?? v.id);
              if (vid && missingVariantIds.has(vid) && (v.available !== false || v.outOfStock !== true)) {
                changed = true;
                return { ...v, available: false, outOfStock: true, stock: 0 };
              }
              return v;
            });

            if (changed) {
              const anyAvailable = nextVariants.some(
                (v) => v.available !== false && v.outOfStock !== true
              );
              await docSnap.ref.set(
                {
                  variants: nextVariants,
                  isActive: anyAvailable ? data.isActive !== false : false,
                  isAvailable: anyAvailable,
                  outOfStock: !anyAvailable,
                  ...(anyAvailable ? {} : { stock: 0 }),
                  lastSyncedAt: FieldValue.serverTimestamp(),
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
              counts.deactivated += anyAvailable ? 0 : 1;
            }
          } else if (
            ewityProductId &&
            missingVariantIds.has(ewityProductId) &&
            data.isActive !== false
          ) {
            await docSnap.ref.set(
              {
                isActive: false,
                isAvailable: false,
                outOfStock: true,
                stock: 0,
                lastSyncedAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            counts.deactivated += 1;
          }
        }
      }
    }

    const completedAt = new Date().toISOString();
    const runStatus: SyncRunResult['status'] =
      counts.failed > 0 ? 'partial' : 'completed';

    await logRef.set({
      type: 'webhook',
      triggeredBy,
      locationId,
      status: runStatus,
      counts,
      errors,
      startedAt,
      completedAt,
      createdAt: FieldValue.serverTimestamp(),
    });

    await adminDb.doc(STATUS_DOC_PATH).set(
      {
        isRunning: false,
        lastSyncStatus: runStatus,
        lastSuccessAt: FieldValue.serverTimestamp(),
        lastError: errors.length > 0 ? errors[0] : null,
        lastCounts: counts,
        onlineLocationId: locationId,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      logId: logRef.id,
      type: 'webhook',
      locationId,
      status: runStatus,
      counts,
      errors,
      startedAt,
      completedAt,
    };
  } finally {
    await releaseLock();
  }
}

export async function getSafeEwityDashboardState() {
  const effectiveLocationId = await getEffectiveOnlineLocationId();
  const configStatus = getEwityConfigStatus(effectiveLocationId);

  let statusDoc: Record<string, unknown> = {};
  let configDoc: Record<string, unknown> = {};
  let totalSyncedProducts = 0;
  let failedSyncCount = 0;
  let logs: Array<Record<string, unknown>> = [];
  let iamError: string | null = null;

  try {
    const [statusSnap, cfgSnap, syncedProductsCountSnap, failedLogsCountSnap, logsSnap] =
      await Promise.all([
        adminDb.doc(STATUS_DOC_PATH).get(),
        adminDb.doc(CONFIG_DOC_PATH).get(),
        adminDb
          .collection('products')
          .where('syncSource', '==', 'ewity')
          .count()
          .get(),
        adminDb
          .collection(SYNC_LOGS_COLLECTION)
          .where('status', '==', 'failed')
          .count()
          .get(),
        adminDb
          .collection(SYNC_LOGS_COLLECTION)
          .orderBy('createdAt', 'desc')
          .limit(25)
          .get(),
      ]);

    statusDoc = statusSnap.exists ? statusSnap.data() || {} : {};
    configDoc = cfgSnap.exists ? cfgSnap.data() || {} : {};
    totalSyncedProducts = syncedProductsCountSnap.data().count;
    failedSyncCount = failedLogsCountSnap.data().count;
    logs = logsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      iamError =
        'Server-side Firestore access is denied (7 PERMISSION_DENIED). Grant roles/datastore.user to the runtime service account in Google Cloud IAM.';
    } else {
      throw err;
    }
  }

  return {
    config: {
      ...configStatus,
      selectedLocationId:
        toStringOrNull(configDoc.selectedLocationId) ||
        configStatus.onlineLocationId,
      selectedLocationName: toStringOrNull(configDoc.selectedLocationName),
    },
    status: {
      isRunning: Boolean(statusDoc.isRunning),
      lastSyncStatus: statusDoc.lastSyncStatus || null,
      lastSuccessAt:
        (statusDoc.lastSuccessAt as { toDate?: () => Date } | undefined)?.toDate?.()
          ?.toISOString() || null,
      lastError: statusDoc.lastError || null,
      lastCounts: statusDoc.lastCounts || null,
      nextScheduledSyncAt: statusDoc.nextScheduledSyncAt || null,
      totalSyncedProducts,
      failedSyncCount,
    },
    logs,
    iamError,
  };
}
