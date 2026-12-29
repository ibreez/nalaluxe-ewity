import { FieldValue } from 'firebase-admin/firestore';
import { adminDb, isPermissionDeniedError } from './firebaseAdmin.js';
import {
  ewityClient,
  EwityConfigError,
  EwityFullCatalogueValidation,
  getEwityConfig,
  getEwityConfigStatus,
  isEwityFullCatalogueEndpointPath,
} from './ewityClient.js';
import { slugify } from './validation.js';
import {
  claimOrGetUniqueConstraint,
  releaseUniqueConstraint,
  UniqueConstraintDbLike,
} from './db/uniqueConstraints.js';
import {
  acquireDistributedLease,
  buildLeaseOwnerId,
  LeaseLostError,
  releaseDistributedLease,
  renewDistributedLease,
  startLeaseHeartbeat,
} from './db/distributedLease.js';
import {
  parseExplicitBoolean,
  StockAvailabilityState,
} from '../shared/productAvailability.js';

export type SyncType = 'full' | 'incremental' | 'webhook' | 'manual';

export interface SyncCounts {
  fetched: number;
  created: number;
  updated: number;
  deactivated: number;
  categoriesCreated: number;
  failed: number;
}

export interface ImageSyncStats {
  productsProcessed: number;
  productsWithImagesReceived: number;
  productsImagesSaved: number;
  productsWithoutImages: number;
  productsWithInvalidUrls: number;
  imageSyncFailures: number;
  productsCustomImagesPreserved: number;
}

export function createEmptyImageSyncStats(): ImageSyncStats {
  return {
    productsProcessed: 0,
    productsWithImagesReceived: 0,
    productsImagesSaved: 0,
    productsWithoutImages: 0,
    productsWithInvalidUrls: 0,
    imageSyncFailures: 0,
    productsCustomImagesPreserved: 0,
  };
}

export function mergeImageSyncStats(
  target: ImageSyncStats,
  delta: Partial<ImageSyncStats> | null | undefined
): ImageSyncStats {
  if (!delta) return target;
  target.productsProcessed += Math.max(0, Number(delta.productsProcessed || 0));
  target.productsWithImagesReceived += Math.max(0, Number(delta.productsWithImagesReceived || 0));
  target.productsImagesSaved += Math.max(0, Number(delta.productsImagesSaved || 0));
  target.productsWithoutImages += Math.max(0, Number(delta.productsWithoutImages || 0));
  target.productsWithInvalidUrls += Math.max(0, Number(delta.productsWithInvalidUrls || 0));
  target.imageSyncFailures += Math.max(0, Number(delta.imageSyncFailures || 0));
  target.productsCustomImagesPreserved += Math.max(
    0,
    Number(delta.productsCustomImagesPreserved || 0)
  );
  return target;
}

export interface SyncRunResult {
  logId: string;
  type: SyncType;
  locationId: string;
  status: 'completed' | 'partial' | 'failed';
  counts: SyncCounts;
  imageStats?: ImageSyncStats;
  errors: string[];
  startedAt: string;
  completedAt: string;
}

const LOCK_DOC_PATH = 'integration_locks/ewity_catalogue_sync';
const STATUS_DOC_PATH = 'settings/ewity_status';
const CONFIG_DOC_PATH = 'settings/ewity_config';
const SYNC_LOGS_COLLECTION = 'ewity_sync_logs';
const LOCK_LEASE_MS = 2 * 60 * 1000; // 2 minutes base lease, renewed via heartbeat
const DEFAULT_MAX_DEACTIVATION_RATIO = 0.5;

// Local in-memory guard to avoid redundant Firestore lock writes within the same process
let inProcessSyncRunning = false;

/**
 * Returns the configurable maximum fraction (0 < ratio <= 1) of active Ewity-synced
 * products that a single full catalogue sync may deactivate. Defaults to 0.5 (50%).
 */
export function getMaxDeactivationRatio(): number {
  const raw = process.env.EWITY_MAX_DEACTIVATION_RATIO;
  if (raw === undefined || raw === null || raw.trim() === '') {
    return DEFAULT_MAX_DEACTIVATION_RATIO;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
    return DEFAULT_MAX_DEACTIVATION_RATIO;
  }
  return parsed;
}

export interface CataloguePageValidation {
  malformed: boolean;
  empty: boolean;
  lastPage: number;
  hasExplicitPagination: boolean;
  paginationComplete: boolean;
  completenessMode?: 'paginated' | 'full_catalogue';
  fullCatalogueValidated?: boolean;
  expectedProductCount?: number;
  reason?: string;
}

/**
 * Validates a single page returned by Ewity's catalogue endpoint and determines
 * whether completeness is unambiguously established:
 * - For the documented non-paginated full-catalogue endpoint
 *   `/platform-v1/locations/{locationId}/catalogue` (page 1, no pagination
 *   metadata/headers), accepts the endpoint-specific structural validation result.
 * - For all other endpoints, pages, or paginated responses, requires strict
 *   pagination metadata confirming every page was fetched.
 */
export function validateCataloguePageResponse(
  pageRes: unknown,
  currentPage: number,
  pageSize: number = 100,
  totalFetchedSoFar: number = 0
): CataloguePageValidation {
  if (!pageRes || typeof pageRes !== 'object' || Array.isArray(pageRes)) {
    return {
      malformed: true,
      empty: true,
      lastPage: currentPage,
      hasExplicitPagination: false,
      paginationComplete: false,
      reason: 'Malformed catalogue response: expected an object payload.',
    };
  }

  const record = pageRes as Record<string, unknown>;
  if (!Array.isArray(record.data)) {
    return {
      malformed: true,
      empty: true,
      lastPage: currentPage,
      hasExplicitPagination: false,
      paginationComplete: false,
      reason: 'Malformed catalogue response: missing data array.',
    };
  }

  const items = record.data;

  // Endpoint-specific completeness path strictly limited to page 1 of the
  // documented non-paginated full-catalogue endpoint with zero pagination indicators.
  const fullCatRaw = record.fullCatalogueValidation;
  const hasExplicitPaginationObject =
    record.pagination !== undefined && record.pagination !== null;
  if (
    currentPage === 1 &&
    !hasExplicitPaginationObject &&
    fullCatRaw &&
    typeof fullCatRaw === 'object' &&
    !Array.isArray(fullCatRaw)
  ) {
    const fc = fullCatRaw as Partial<EwityFullCatalogueValidation>;
    const endpointMatches =
      fc.isFullCatalogueEndpoint === true &&
      typeof fc.endpoint === 'string' &&
      isEwityFullCatalogueEndpointPath(fc.endpoint);

    if (endpointMatches && !fc.hasPaginationIndicators) {
      if (fc.valid === true && !fc.malformed) {
        const countMatches =
          typeof fc.productCount === 'number' &&
          Number.isFinite(fc.productCount) &&
          fc.productCount >= 0 &&
          fc.flattenedItemCount === items.length &&
          fc.productCount === items.length;

        if (!countMatches) {
          return {
            malformed: true,
            empty: items.length === 0,
            lastPage: currentPage,
            hasExplicitPagination: false,
            paginationComplete: false,
            completenessMode: 'full_catalogue',
            fullCatalogueValidated: false,
            reason:
              'Full-catalogue product count mismatch between validated metadata and flattened items; skipping product deactivation for safety.',
          };
        }

        return {
          malformed: false,
          empty: items.length === 0,
          lastPage: 1,
          hasExplicitPagination: false,
          paginationComplete: true,
          completenessMode: 'full_catalogue',
          fullCatalogueValidated: true,
          expectedProductCount: fc.productCount,
        };
      }

      return {
        malformed: Boolean(fc.malformed),
        empty: items.length === 0,
        lastPage: currentPage,
        hasExplicitPagination: false,
        paginationComplete: false,
        completenessMode: 'full_catalogue',
        fullCatalogueValidated: false,
        reason:
          fc.reason ||
          'Full-catalogue structural validation failed; skipping product deactivation for safety.',
      };
    }
  }
  if (items.length === 0) {
    return {
      malformed: false,
      empty: true,
      lastPage: currentPage,
      hasExplicitPagination: Boolean(record.pagination && typeof record.pagination === 'object'),
      paginationComplete: false,
      reason:
        currentPage === 1
          ? 'Empty catalogue response received; skipping product deactivation for safety.'
          : 'Unexpected empty catalogue page mid-pagination; skipping product deactivation for safety.',
    };
  }

  const paginationRaw = record.pagination;
  if (!paginationRaw || typeof paginationRaw !== 'object' || Array.isArray(paginationRaw)) {
    return {
      malformed: false,
      empty: false,
      lastPage: currentPage,
      hasExplicitPagination: false,
      paginationComplete: false,
      reason:
        items.length >= pageSize
          ? `Missing pagination metadata on full page (${items.length} items); catalogue may be truncated. Skipping product deactivation.`
          : 'Missing pagination metadata; skipping product deactivation for safety.',
    };
  }

  const pagination = paginationRaw as Record<string, unknown>;
  const rawLastPage =
    pagination.lastPage ??
    pagination.last_page ??
    pagination.totalPages ??
    pagination.total_pages;
  const rawTotal = pagination.total ?? pagination.totalCount ?? pagination.total_items;
  const hasMoreFlag = pagination.hasMore ?? pagination.has_more;
  const nextPageUrl = pagination.nextPage ?? pagination.next_page ?? pagination.next_page_url;
  const hasNextLink =
    nextPageUrl !== undefined &&
    nextPageUrl !== null &&
    String(nextPageUrl).trim() !== '' &&
    String(nextPageUrl).trim().toLowerCase() !== 'null';

  if (typeof rawLastPage === 'number' && Number.isFinite(rawLastPage) && rawLastPage >= 1) {
    const resolvedLastPage = Math.floor(rawLastPage);
    if (resolvedLastPage < currentPage) {
      return {
        malformed: false,
        empty: false,
        lastPage: currentPage,
        hasExplicitPagination: true,
        paginationComplete: false,
        reason: `Ambiguous pagination metadata: lastPage (${resolvedLastPage}) < currentPage (${currentPage}). Skipping product deactivation.`,
      };
    }
    if (currentPage === resolvedLastPage && (hasMoreFlag === true || hasNextLink)) {
      return {
        malformed: false,
        empty: false,
        lastPage: resolvedLastPage,
        hasExplicitPagination: true,
        paginationComplete: false,
        reason: 'Ambiguous pagination metadata: last page reports more pages available. Skipping product deactivation.',
      };
    }
    if (
      currentPage === resolvedLastPage &&
      typeof rawTotal === 'number' &&
      Number.isFinite(rawTotal) &&
      totalFetchedSoFar + items.length < rawTotal
    ) {
      return {
        malformed: false,
        empty: false,
        lastPage: resolvedLastPage,
        hasExplicitPagination: true,
        paginationComplete: false,
        reason: `Partial catalogue response: fetched ${totalFetchedSoFar + items.length} of ${rawTotal} reported items. Skipping product deactivation.`,
      };
    }
    return {
      malformed: false,
      empty: false,
      lastPage: resolvedLastPage,
      hasExplicitPagination: true,
      paginationComplete: currentPage >= resolvedLastPage && hasMoreFlag !== true && !hasNextLink,
    };
  }

  if (hasMoreFlag === false && !hasNextLink) {
    if (
      typeof rawTotal === 'number' &&
      Number.isFinite(rawTotal) &&
      totalFetchedSoFar + items.length < rawTotal
    ) {
      return {
        malformed: false,
        empty: false,
        lastPage: currentPage,
        hasExplicitPagination: true,
        paginationComplete: false,
        reason: `Partial catalogue response: fetched ${totalFetchedSoFar + items.length} of ${rawTotal} reported items. Skipping product deactivation.`,
      };
    }
    return {
      malformed: false,
      empty: false,
      lastPage: currentPage,
      hasExplicitPagination: true,
      paginationComplete: true,
    };
  }

  if (typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal >= 0) {
    const isComplete = totalFetchedSoFar + items.length >= rawTotal && hasMoreFlag !== true && !hasNextLink;
    return {
      malformed: false,
      empty: false,
      lastPage: isComplete ? currentPage : currentPage + 1,
      hasExplicitPagination: true,
      paginationComplete: isComplete,
      ...(isComplete
        ? {}
        : {
            reason: `Ambiguous pagination metadata: fetched ${totalFetchedSoFar + items.length} of ${rawTotal} with no lastPage. Skipping product deactivation.`,
          }),
    };
  }

  return {
    malformed: false,
    empty: false,
    lastPage: currentPage,
    hasExplicitPagination: true,
    paginationComplete: false,
    reason: 'Ambiguous pagination metadata: missing valid lastPage/totalPages/hasMore. Skipping product deactivation.',
  };
}

function mergePreservedVariantPrices(
  incomingVariants: Array<Record<string, unknown>>,
  existingVariantsRaw: unknown
): Array<Record<string, unknown>> {
  if (!Array.isArray(existingVariantsRaw) || existingVariantsRaw.length === 0) {
    return incomingVariants;
  }
  const existingPriceById = new Map<string, number>();
  const existingImagesById = new Map<string, { image: string | null; images: string[] }>();
  for (const v of existingVariantsRaw) {
    if (!v || typeof v !== 'object') continue;
    const rec = v as Record<string, unknown>;
    const key = toStringOrNull(rec.ewityVariantId ?? rec.id);
    if (!key) continue;
    const price = toFiniteNumber(rec.price, 0);
    if (price > 0) {
      existingPriceById.set(key, price);
    }
    const existingList: string[] = [];
    const seen = new Set<string>();
    const addExisting = (raw: unknown) => {
      const checked = normalizeAndValidateImageUrl(raw);
      if (checked.url && !seen.has(checked.url)) {
        seen.add(checked.url);
        existingList.push(checked.url);
      }
    };
    if (rec.image) addExisting(rec.image);
    if (Array.isArray(rec.images)) {
      for (const entry of rec.images) addExisting(entry);
    }
    if (existingList.length > 0) {
      existingImagesById.set(key, {
        image: existingList[0],
        images: existingList,
      });
    }
  }
  return incomingVariants.map((v) => {
    const key = toStringOrNull(v.ewityVariantId ?? v.id);
    let next = v;
    const incomingPrice = toFiniteNumber(v.price, 0);
    if (incomingPrice <= 0 && key && existingPriceById.has(key)) {
      next = { ...next, price: existingPriceById.get(key)! };
    }
    const incomingImages = Array.isArray(v.images) ? v.images.filter(Boolean) : [];
    const hasIncomingImage = Boolean(v.image) || incomingImages.length > 0;
    if (!hasIncomingImage && key && existingImagesById.has(key)) {
      const saved = existingImagesById.get(key)!;
      next = { ...next, image: saved.image, images: saved.images };
    }
    return next;
  });
}

function resolveSafeProductPrice(
  incomingPrice: number,
  existingPriceRaw: unknown,
  ewityProductId: string,
  errors?: string[]
): number {
  if (incomingPrice > 0) return incomingPrice;
  const existingPrice = toFiniteNumber(existingPriceRaw, 0);
  if (existingPrice > 0) {
    if (errors && errors.length < 50) {
      errors.push(
        `Product ${ewityProductId} returned missing/zero price; preserved existing price ${existingPrice}.`
      );
    }
    return existingPrice;
  }
  return incomingPrice;
}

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

export interface NormalizedProductImage {
  url: string;
  color: string | null;
  variantId?: string | null;
  source?: 'ewity' | 'custom';
}

export interface ExtractedProductImages {
  images: NormalizedProductImage[];
  primaryImageUrl: string | null;
  receivedCount: number;
  invalidCount: number;
  variantImagesByKey: Map<string, string[]>;
}

const IMAGE_OBJECT_URL_KEYS = [
  'url',
  'src',
  'path',
  'full',
  'original',
  'large',
  'medium',
  'small',
  'thumbnail',
  'thumbnail_url',
  'image_url',
  'image',
  'secure_url',
  'link',
  'file_url',
  'public_url',
] as const;

const PRODUCT_PRIMARY_IMAGE_KEYS = [
  'thumbnail',
  'image_url',
  'image',
  'thumbnail_url',
  'main_image',
  'primary_image',
  'featured_image',
  'photo',
  'picture',
  'media',
] as const;

const PRODUCT_GALLERY_IMAGE_KEYS = ['images', 'gallery', 'photos'] as const;

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  if (/^(fc|fd|fe80)/i.test(host)) return true;
  return false;
}

/**
 * Validates and normalizes an external image URL returned by Ewity POS.
 * Allows strictly http/https URLs (normalizing protocol-relative `//host/...` to https).
 * Rejects malformed strings, javascript:/data:/file: schemes, credentials, control chars,
 * and loopback/private/link-local hosts.
 */
export function normalizeAndValidateImageUrl(raw: unknown): {
  url: string | null;
  invalid: boolean;
} {
  if (raw === undefined || raw === null) {
    return { url: null, invalid: false };
  }
  if (typeof raw !== 'string') {
    return { url: null, invalid: true };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { url: null, invalid: false };
  }
  // Reject ASCII control characters / embedded whitespace inside URL
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
    return { url: null, invalid: true };
  }

  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { url: null, invalid: true };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { url: null, invalid: true };
  }
  if (!parsed.hostname || !parsed.hostname.includes('.')) {
    return { url: null, invalid: true };
  }
  if (parsed.username || parsed.password) {
    return { url: null, invalid: true };
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    return { url: null, invalid: true };
  }

  // Reject bare origins without a resource path or query
  if ((!parsed.pathname || parsed.pathname === '/') && !parsed.search) {
    return { url: null, invalid: true };
  }

  return { url: parsed.toString(), invalid: false };
}

function collectCandidateUrls(
  raw: unknown,
  out: Array<{ rawUrl: unknown; color: string | null }>,
  inheritedColor: string | null = null,
  depth: number = 0
): void {
  if (raw === undefined || raw === null || depth > 3) return;
  if (typeof raw === 'string') {
    if (raw.trim().length > 0) {
      out.push({ rawUrl: raw, color: inheritedColor });
    }
    return;
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      collectCandidateUrls(entry, out, inheritedColor, depth + 1);
    }
    return;
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const objColor =
      toStringOrNull(obj.color ?? obj.colour ?? obj.variant_color) || inheritedColor;
    let foundNestedKey = false;
    for (const key of IMAGE_OBJECT_URL_KEYS) {
      if (key in obj && obj[key] !== undefined && obj[key] !== null) {
        const val = obj[key];
        if (typeof val === 'string') {
          if (val.trim().length > 0) {
            out.push({ rawUrl: val, color: objColor });
            foundNestedKey = true;
          }
          // Prefer highest-priority valid string URL field per object (e.g., original over small)
          break;
        }
        if (typeof val === 'object') {
          collectCandidateUrls(val, out, objColor, depth + 1);
          foundNestedKey = true;
        }
      }
    }
    if (!foundNestedKey && Array.isArray(obj.images)) {
      collectCandidateUrls(obj.images, out, objColor, depth + 1);
    }
    return;
  }
  // Unexpected non-null primitive (e.g., number/boolean) inside an image field
  out.push({ rawUrl: raw, color: inheritedColor });
}

function extractVariantColor(
  rawVariant: Record<string, unknown>,
  parentAttrNames?: { attr1: string | null; attr2: string | null; attr3: string | null }
): string | null {
  const attrs = rawVariant.attributes;
  if (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) {
    for (const [k, v] of Object.entries(attrs as Record<string, unknown>)) {
      if (/colou?r/i.test(k)) {
        const c = toStringOrNull(v);
        if (c) return c;
      }
    }
  }
  const attrPairs: Array<[string | null | undefined, unknown]> = [
    [parentAttrNames?.attr1, rawVariant.attr_value_1],
    [parentAttrNames?.attr2, rawVariant.attr_value_2],
    [parentAttrNames?.attr3, rawVariant.attr_value_3],
  ];
  for (const [label, val] of attrPairs) {
    if (label && /colou?r/i.test(label)) {
      const c = toStringOrNull(val);
      if (c) return c;
    }
  }
  return toStringOrNull(rawVariant.color ?? rawVariant.colour);
}

/**
 * Extracts primary product image, additional gallery images, and variant-specific images
 * from an Ewity Platform API product payload. Preserves primary-first ordering,
 * deduplicates normalized URLs, and handles missing/null/malformed values safely.
 */
export function extractProductImages(
  rawProduct: Record<string, unknown>,
  rawVariants: Array<Record<string, unknown>> = [],
  parentAttrNames?: { attr1: string | null; attr2: string | null; attr3: string | null }
): ExtractedProductImages {
  const seenUrls = new Set<string>();
  const images: NormalizedProductImage[] = [];
  const variantImagesByKey = new Map<string, string[]>();
  let invalidCount = 0;

  const pushValidated = (
    rawCandidate: unknown,
    meta: { color: string | null; variantId?: string | null },
    variantBucket?: string[]
  ) => {
    const checked = normalizeAndValidateImageUrl(rawCandidate);
    if (!checked.url) {
      if (checked.invalid) invalidCount += 1;
      return;
    }
    if (variantBucket && !variantBucket.includes(checked.url)) {
      variantBucket.push(checked.url);
    }
    if (seenUrls.has(checked.url)) {
      // If an earlier gallery entry lacked color/variantId, enrich it gently
      if (meta.color || meta.variantId) {
        const existing = images.find((img) => img.url === checked.url);
        if (existing) {
          if (!existing.color && meta.color) existing.color = meta.color;
          if (!existing.variantId && meta.variantId) existing.variantId = meta.variantId;
        }
      }
      return;
    }
    seenUrls.add(checked.url);
    images.push({
      url: checked.url,
      color: meta.color,
      ...(meta.variantId ? { variantId: meta.variantId } : {}),
      source: 'ewity',
    });
  };

  // 1. Product primary image fields first (Ewity API documents `thumbnail` as primary)
  const productCandidates: Array<{ rawUrl: unknown; color: string | null }> = [];
  for (const key of PRODUCT_PRIMARY_IMAGE_KEYS) {
    if (key in rawProduct) {
      collectCandidateUrls(rawProduct[key], productCandidates, null);
    }
  }
  // 2. Additional product gallery arrays
  for (const key of PRODUCT_GALLERY_IMAGE_KEYS) {
    if (key in rawProduct) {
      collectCandidateUrls(rawProduct[key], productCandidates, null);
    }
  }
  for (const c of productCandidates) {
    pushValidated(c.rawUrl, { color: c.color });
  }

  // 3. Variant-level images (thumbnail, images[], image_url, image, etc.)
  const variantsToInspect =
    rawVariants.length > 0
      ? rawVariants
      : Array.isArray(rawProduct.variants)
        ? (rawProduct.variants as Array<Record<string, unknown>>)
        : [];

  const effectiveAttrNames = parentAttrNames || {
    attr1: toStringOrNull(rawProduct.attr_name_1),
    attr2: toStringOrNull(rawProduct.attr_name_2),
    attr3: toStringOrNull(rawProduct.attr_name_3),
  };

  for (const rawVar of variantsToInspect) {
    if (!rawVar || typeof rawVar !== 'object') continue;
    const varId = toStringOrNull(rawVar.id ?? rawVar.variant_id);
    const varColor = extractVariantColor(rawVar, effectiveAttrNames);
    const varCandidates: Array<{ rawUrl: unknown; color: string | null }> = [];
    for (const key of PRODUCT_PRIMARY_IMAGE_KEYS) {
      if (key in rawVar) {
        collectCandidateUrls(rawVar[key], varCandidates, varColor);
      }
    }
    for (const key of PRODUCT_GALLERY_IMAGE_KEYS) {
      if (key in rawVar) {
        collectCandidateUrls(rawVar[key], varCandidates, varColor);
      }
    }
    const bucket: string[] = [];
    for (const c of varCandidates) {
      pushValidated(c.rawUrl, { color: c.color, variantId: varId }, bucket);
    }
    if (varId && bucket.length > 0) {
      variantImagesByKey.set(varId, bucket);
    }
  }

  return {
    images,
    primaryImageUrl: images.length > 0 ? images[0].url : null,
    receivedCount: images.length,
    invalidCount,
    variantImagesByKey,
  };
}

function hasValidExistingImages(existingImagesRaw: unknown): boolean {
  if (!Array.isArray(existingImagesRaw) || existingImagesRaw.length === 0) return false;
  return existingImagesRaw.some((entry) => {
    if (typeof entry === 'string') return Boolean(normalizeAndValidateImageUrl(entry).url);
    if (entry && typeof entry === 'object' && 'url' in entry) {
      return Boolean(normalizeAndValidateImageUrl((entry as { url?: unknown }).url).url);
    }
    return false;
  });
}

export function isCustomImageSource(existingData: Record<string, unknown>): boolean {
  const src = toStringOrNull(existingData.imageSource)?.toLowerCase();
  if (src === 'custom' || src === 'admin' || src === 'manual') return true;
  if (existingData.hasCustomImages === true) return true;
  return false;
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

export function extractStockInfo(raw: Record<string, unknown>): {
  stock: number;
  hasStockCount: boolean;
  stockState: StockAvailabilityState;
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

  if (
    rawStock === undefined ||
    rawStock === null ||
    (typeof rawStock === 'string' && rawStock.trim() === '')
  ) {
    return { stock: 0, hasStockCount: false, stockState: 'unknown' };
  }
  const parsed = toFiniteNumber(rawStock, Number.NaN);
  if (!Number.isFinite(parsed)) {
    return { stock: 0, hasStockCount: false, stockState: 'unknown' };
  }
  return {
    stock: parsed,
    hasStockCount: true,
    stockState: parsed > 0 ? 'in_stock' : 'out_of_stock',
  };
}

function extractStock(raw: Record<string, unknown>): number {
  return extractStockInfo(raw).stock;
}

export function extractAvailability(
  raw: Record<string, unknown>,
  stockInfo?: { stock: number; hasStockCount: boolean },
  fallbackOnlineEnabled?: boolean | null
): {
  available: boolean;
  onlineEnabled: boolean | null;
  outOfStock: boolean;
  explicitlyOutOfStock: boolean;
  isActive: boolean;
  stockState: StockAvailabilityState;
} {
  let isActive = true;
  if ('active' in raw && raw.active !== undefined) {
    const parsedActive = parseExplicitBoolean(raw.active);
    isActive = parsedActive !== null ? parsedActive : false;
  } else if ('is_active' in raw && raw.is_active !== undefined) {
    const parsedIsActive = parseExplicitBoolean(raw.is_active);
    isActive = parsedIsActive !== null ? parsedIsActive : false;
  }

  // Online-platform eligibility is strictly derived from Ewity's `available` field.
  // Missing, null, or unrecognized values fail closed as `null` (unknown) — never assumed true.
  let onlineEnabled: boolean | null = null;
  if ('available' in raw && raw.available !== undefined) {
    onlineEnabled = parseExplicitBoolean(raw.available);
  } else if (fallbackOnlineEnabled !== undefined) {
    onlineEnabled = fallbackOnlineEnabled;
  }

  const hasOutOfStockField =
    'out_of_stock' in raw && raw.out_of_stock !== undefined && raw.out_of_stock !== null;
  const parsedOutOfStock = hasOutOfStockField ? parseExplicitBoolean(raw.out_of_stock) : null;
  const unrecognizedOutOfStock = hasOutOfStockField && parsedOutOfStock === null;
  const explicitlyOutOfStock = parsedOutOfStock === true || unrecognizedOutOfStock;

  const resolvedStock = stockInfo ?? extractStockInfo(raw);
  const stockDepleted = resolvedStock.hasStockCount && resolvedStock.stock <= 0;
  const outOfStock = explicitlyOutOfStock || stockDepleted;
  const stockState: StockAvailabilityState = outOfStock
    ? 'out_of_stock'
    : resolvedStock.hasStockCount
      ? 'in_stock'
      : 'unknown';

  // Effective buyability: active lifecycle + explicitly enabled online + not out of stock.
  // `available: true` in Ewity never overrides `out_of_stock: true` or depleted tracked stock.
  const available = isActive && onlineEnabled === true && !outOfStock;

  return {
    available,
    onlineEnabled,
    outOfStock,
    explicitlyOutOfStock,
    isActive,
    stockState,
  };
}

function normalizeVariant(
  rawVariant: Record<string, unknown>,
  parentAttrNames?: { attr1: string | null; attr2: string | null; attr3: string | null },
  parentOnlineEnabled?: boolean | null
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
  const stockInfo = extractStockInfo(rawVariant);
  const { stock, hasStockCount } = stockInfo;
  const {
    available,
    onlineEnabled,
    outOfStock,
    isActive,
    stockState,
  } = extractAvailability(rawVariant, stockInfo, parentOnlineEnabled);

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

  // Preserve normalized variant-level images when supplied by Ewity
  const rawVariantImageCandidates: Array<{ rawUrl: unknown; color: string | null }> = [];
  for (const key of PRODUCT_PRIMARY_IMAGE_KEYS) {
    if (key in rawVariant) {
      collectCandidateUrls(rawVariant[key], rawVariantImageCandidates, null);
    }
  }
  for (const key of PRODUCT_GALLERY_IMAGE_KEYS) {
    if (key in rawVariant) {
      collectCandidateUrls(rawVariant[key], rawVariantImageCandidates, null);
    }
  }
  const variantImages: string[] = [];
  const seenVarUrls = new Set<string>();
  for (const candidate of rawVariantImageCandidates) {
    const checked = normalizeAndValidateImageUrl(candidate.rawUrl);
    if (checked.url && !seenVarUrls.has(checked.url)) {
      seenVarUrls.add(checked.url);
      variantImages.push(checked.url);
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
    stockState,
    available,
    onlineEnabled,
    outOfStock,
    isActive,
    attributes,
    unit: toStringOrNull(
      rawVariant.unit ??
        (rawVariant.units as Record<string, unknown> | undefined)?.name
    ),
    taxes: Array.isArray(rawVariant.taxes) ? rawVariant.taxes : null,
    ...(variantImages.length > 0
      ? { image: variantImages[0], images: variantImages }
      : {}),
  };
}

async function acquireLock(
  ownerId: string,
  deps?: {
    acquireFn?: (docPath: string, ownerId: string, leaseMs: number) => Promise<{ acquired: boolean }>;
  }
): Promise<boolean> {
  if (inProcessSyncRunning) return false;
  inProcessSyncRunning = true;

  try {
    const acquireFn = deps?.acquireFn || acquireDistributedLease;
    const res = await acquireFn(LOCK_DOC_PATH, ownerId, LOCK_LEASE_MS);
    if (!res.acquired) {
      inProcessSyncRunning = false;
    }
    return res.acquired;
  } catch (err) {
    inProcessSyncRunning = false;
    throw err;
  }
}

async function releaseLock(
  ownerId: string,
  deps?: {
    releaseFn?: (docPath: string, ownerId: string) => Promise<boolean>;
  }
) {
  inProcessSyncRunning = false;
  try {
    const releaseFn = deps?.releaseFn || releaseDistributedLease;
    await releaseFn(LOCK_DOC_PATH, ownerId);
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

/**
 * Builds a deterministic, Ewity-scoped category identity key used when
 * `ewityCategoryId` is absent. Scoped strictly by `locationId`, optional
 * parent category identifier, and exact whitespace-collapsed lowercase name so:
 * - Repeated/concurrent syncs for the same category converge on one record.
 * - Similar names (e.g. "Serums" vs "Serum Sets") remain separate.
 * - Categories from different locations or parents remain separate.
 * - Manual storefront categories are never matched.
 */
export function buildEwityCategoryIdentity(
  rawProduct: Record<string, unknown>,
  locationId: string
): {
  ewityCategoryId: string | null;
  categoryName: string | null;
  parentCategoryKey: string;
  stableKey: string | null;
  constraintValue: string | null;
} {
  const catObj =
    rawProduct.category && typeof rawProduct.category === 'object'
      ? (rawProduct.category as Record<string, unknown>)
      : undefined;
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
  const rawParent = toStringOrNull(
    catObj?.parent_id ??
      catObj?.parentId ??
      rawProduct.parent_category_id ??
      rawProduct.parentCategoryId
  );
  const parentCategoryKey = rawParent ? rawParent.toLowerCase() : 'root';
  const normalizedLocation = locationId.trim().toLowerCase() || 'default';

  if (ewityCategoryId) {
    return {
      ewityCategoryId,
      categoryName,
      parentCategoryKey,
      stableKey: null,
      constraintValue: ewityCategoryId,
    };
  }

  if (!categoryName) {
    return {
      ewityCategoryId: null,
      categoryName: null,
      parentCategoryKey,
      stableKey: null,
      constraintValue: null,
    };
  }

  const normalizedName = categoryName.replace(/\s+/g, ' ').trim().toLowerCase();
  const stableKey = `${normalizedLocation}|${parentCategoryKey}|${normalizedName}`;
  return {
    ewityCategoryId: null,
    categoryName,
    parentCategoryKey,
    stableKey,
    constraintValue: `lockey:${stableKey}`,
  };
}

export async function ensureCategory(
  rawProduct: Record<string, unknown>,
  locationId: string,
  cache: Map<string, string>,
  counts: SyncCounts,
  options?: { db?: typeof adminDb }
): Promise<string> {
  const db = options?.db || adminDb;
  const constraintDb = db as unknown as UniqueConstraintDbLike;
  const { ewityCategoryId, categoryName, stableKey, constraintValue } =
    buildEwityCategoryIdentity(rawProduct, locationId);

  if (!ewityCategoryId && !stableKey) {
    return 'uncategorized';
  }

  const cacheKey = ewityCategoryId ? `id:${ewityCategoryId}` : `key:${stableKey!}`;
  if (cache.has(cacheKey)) {
    return cache.get(cacheKey)!;
  }

  // Prefer stable Ewity category ID mapping
  if (ewityCategoryId) {
    const byEwityId = await db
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
  } else if (stableKey) {
    // Match strictly by deterministic Ewity-scoped key (never manual categories or weak names)
    const byKey = await db
      .collection('categories')
      .where('ewityCategoryKey', '==', stableKey)
      .limit(1)
      .get();

    if (!byKey.empty) {
      const existingDoc = byKey.docs[0];
      cache.set(cacheKey, existingDoc.id);
      return existingDoc.id;
    }
  }

  // Create new category atomically guarded by unique_constraints
  const nameToUse = categoryName || `Category ${ewityCategoryId}`;
  const slug = slugify(nameToUse) || `category-${ewityCategoryId || Date.now()}`;
  const ref = db.collection('categories').doc();

  if (constraintValue) {
    const claim = await claimOrGetUniqueConstraint({
      scope: 'ewity_category',
      value: constraintValue,
      targetCollection: 'categories',
      targetId: ref.id,
      allowExistingConflict: true,
      db: constraintDb,
    });
    if (!claim.claimed && claim.existingTargetId) {
      const targetRef = db.collection('categories').doc(claim.existingTargetId);
      const targetSnap = await targetRef.get();
      if (targetSnap.exists) {
        const existingCat = targetSnap.data() || {};
        if (ewityCategoryId && categoryName && existingCat.name !== categoryName) {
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
        } else if (ewityCategoryId && !existingCat.ewityCategoryId) {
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
      await releaseUniqueConstraint('ewity_category', constraintValue, constraintDb);
      const reclaimed = await claimOrGetUniqueConstraint({
        scope: 'ewity_category',
        value: constraintValue,
        targetCollection: 'categories',
        targetId: ref.id,
        allowExistingConflict: true,
        db: constraintDb,
      });
      if (!reclaimed.claimed && reclaimed.existingTargetId) {
        cache.set(cacheKey, reclaimed.existingTargetId);
        return reclaimed.existingTargetId;
      }
    }
  }

  await ref.set({
    name: nameToUse,
    slug,
    description: '',
    image: '',
    parentId: null,
    ewityCategoryId: ewityCategoryId || null,
    ...(stableKey ? { ewityCategoryKey: stableKey } : {}),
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

export interface CatalogueSyncDeps {
  db?: typeof adminDb;
  getLocationCataloguePageFn?: typeof ewityClient.getLocationCataloguePage;
  lookupCatalogueVariantsFn?: typeof ewityClient.lookupCatalogueVariants;
  getEffectiveLocationIdFn?: () => Promise<string>;
  acquireLeaseFn?: typeof acquireDistributedLease;
  renewLeaseFn?: typeof renewDistributedLease;
  releaseLeaseFn?: typeof releaseDistributedLease;
  maxDeactivationRatio?: number;
  heartbeatIntervalMs?: number;
  leaseMs?: number;
  skipLockCheck?: boolean;
}

export async function upsertEwityProduct(
  rawProduct: Record<string, unknown>,
  locationId: string,
  categoryCache: Map<string, string>,
  counts: SyncCounts,
  seenEwityProductIds: Set<string>,
  options?: {
    db?: typeof adminDb;
    errors?: string[];
    imageStats?: ImageSyncStats;
  }
) {
  const db = options?.db || adminDb;
  const ewityProductId = toStringOrNull(rawProduct.id ?? rawProduct.product_id);
  if (!ewityProductId) {
    throw new Error('Skipped Ewity catalogue item missing product id.');
  }

  seenEwityProductIds.add(ewityProductId);

  const productStockInfo = extractStockInfo(rawProduct);
  const productAvailability = extractAvailability(rawProduct, productStockInfo);

  const rawVariants = Array.isArray(rawProduct.variants)
    ? (rawProduct.variants as Array<Record<string, unknown>>)
    : [];
  const parentAttrNames = {
    attr1: toStringOrNull(rawProduct.attr_name_1),
    attr2: toStringOrNull(rawProduct.attr_name_2),
    attr3: toStringOrNull(rawProduct.attr_name_3),
  };
  const normalizedVariants = rawVariants.map((v) =>
    normalizeVariant(v, parentAttrNames, productAvailability.onlineEnabled)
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

  const variantsHaveStockCount = normalizedVariants.some((v) => v.hasStockCount);
  const hasStockCount =
    normalizedVariants.length > 0
      ? variantsHaveStockCount || productStockInfo.hasStockCount
      : productStockInfo.hasStockCount;
  const totalStock =
    normalizedVariants.length > 0
      ? variantsHaveStockCount
        ? normalizedVariants
            .filter((v) => v.hasStockCount)
            .reduce((sum, v) => sum + v.stock, 0)
        : productStockInfo.stock
      : productStockInfo.stock;

  const isActive = productAvailability.isActive;
  const onlineEnabled = productAvailability.onlineEnabled;
  const eligibleActiveVariants = normalizedVariants.filter(
    (v) => v.isActive && v.onlineEnabled === true
  );
  const outOfStock =
    normalizedVariants.length > 0
      ? productAvailability.explicitlyOutOfStock
        ? true
        : eligibleActiveVariants.some((v) => !v.outOfStock)
          ? false
          : eligibleActiveVariants.length > 0 || normalizedVariants.every((v) => v.outOfStock)
            ? true
            : productAvailability.outOfStock
      : productAvailability.outOfStock;
  const stockState: StockAvailabilityState = outOfStock
    ? 'out_of_stock'
    : normalizedVariants.length > 0
      ? normalizedVariants.some((v) => v.stockState === 'in_stock')
        ? 'in_stock'
        : productStockInfo.hasStockCount
          ? productStockInfo.stockState
          : 'unknown'
      : productAvailability.stockState;
  const available =
    isActive &&
    onlineEnabled === true &&
    !outOfStock &&
    (normalizedVariants.length === 0 || normalizedVariants.some((v) => v.available));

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
  const imageStats = options?.imageStats;
  let extractedImages: ExtractedProductImages = {
    images: [],
    primaryImageUrl: null,
    receivedCount: 0,
    invalidCount: 0,
    variantImagesByKey: new Map(),
  };
  try {
    extractedImages = extractProductImages(rawProduct, rawVariants, parentAttrNames);
  } catch (imgErr) {
    if (imageStats) imageStats.imageSyncFailures += 1;
    if (options?.errors && options.errors.length < 50) {
      options.errors.push(
        `Product ${ewityProductId} image extraction error: ${
          imgErr instanceof Error ? imgErr.message : String(imgErr)
        }`
      );
    }
  }
  if (imageStats) {
    imageStats.productsProcessed += 1;
    if (extractedImages.receivedCount > 0) {
      imageStats.productsWithImagesReceived += 1;
    } else {
      imageStats.productsWithoutImages += 1;
    }
    if (extractedImages.invalidCount > 0) {
      imageStats.productsWithInvalidUrls += 1;
    }
  }

  const normalizedImageDocs = extractedImages.images.map((img) => ({
    url: img.url,
    color: img.color ?? null,
    ...(img.variantId ? { variantId: img.variantId } : {}),
    source: 'ewity' as const,
  }));
  const primaryImageUrl = extractedImages.primaryImageUrl;
  const categoryId = options?.db
    ? 'uncategorized'
    : await ensureCategory(rawProduct, locationId, categoryCache, counts);

  // Match strictly by ewityProductId (never by name)
  const existingSnap = await db
    .collection('products')
    .where('ewityProductId', '==', ewityProductId)
    .limit(1)
    .get();

  if (existingSnap.empty) {
    const newRef = db.collection('products').doc();
    const claim = options?.db
      ? { claimed: true as const, existingTargetId: undefined }
      : await claimOrGetUniqueConstraint({
          scope: 'ewity_product',
          value: ewityProductId,
          targetCollection: 'products',
          targetId: newRef.id,
          allowExistingConflict: true,
        });
    if (!claim.claimed && claim.existingTargetId) {
      // Canonical doc already mapped by unique_constraints (possibly missing ewityProductId/category
      // or deleted after a previous manual delete) — restore all Ewity-mastered fields cleanly.
      const canonicalRef = db.collection('products').doc(claim.existingTargetId);
      const canonicalSnap = await canonicalRef.get();
      const canonicalData = canonicalSnap.exists ? canonicalSnap.data() || {} : {};
      const safeCanonicalPrice = resolveSafeProductPrice(
        basePrice,
        canonicalData.price,
        ewityProductId,
        options?.errors
      );
      const safeCanonicalVariants = mergePreservedVariantPrices(
        normalizedVariants,
        canonicalData.variants
      );
      const mergePayload: Record<string, unknown> = {
        name,
        price: safeCanonicalPrice,
        category:
          categoryId !== 'uncategorized'
            ? categoryId
            : canonicalData.category || 'uncategorized',
        stock: totalStock,
        hasStockCount,
        stockState,
        variants: safeCanonicalVariants,
        sku,
        barcode,
        brand,
        unit,
        taxInfo,
        isActive,
        onlineEnabled,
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
        mergePayload.images = normalizedImageDocs;
        mergePayload.image = primaryImageUrl;
        mergePayload.ewityImages = normalizedImageDocs;
        mergePayload.ewityImageUrl = primaryImageUrl;
        if (normalizedImageDocs.length > 0) {
          mergePayload.imageSource = 'ewity';
          if (imageStats) imageStats.productsImagesSaved += 1;
        }
        mergePayload.isTrending = false;
        mergePayload.attributes = [];
        mergePayload.createdAt = FieldValue.serverTimestamp();
        await canonicalRef.set(mergePayload, { merge: true });
        counts.created += 1;
      } else {
        if (!canonicalData.description && rawProduct.description) {
          mergePayload.description = String(rawProduct.description);
        }
        const canonicalHasValidImages = hasValidExistingImages(canonicalData.images);
        const canonicalIsCustom = isCustomImageSource(canonicalData);
        const canonicalIsEwityManaged = canonicalData.imageSource === 'ewity';

        if (normalizedImageDocs.length > 0) {
          mergePayload.ewityImages = normalizedImageDocs;
          mergePayload.ewityImageUrl = primaryImageUrl;
          if (!canonicalIsCustom && (!canonicalHasValidImages || canonicalIsEwityManaged)) {
            mergePayload.images = normalizedImageDocs;
            mergePayload.image = primaryImageUrl;
            mergePayload.imageSource = 'ewity';
            if (imageStats) imageStats.productsImagesSaved += 1;
          } else if (imageStats) {
            imageStats.productsCustomImagesPreserved += 1;
          }
        } else if (canonicalHasValidImages && imageStats) {
          imageStats.productsCustomImagesPreserved += 1;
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
      images: normalizedImageDocs,
      image: primaryImageUrl,
      ewityImages: normalizedImageDocs,
      ewityImageUrl: primaryImageUrl,
      ...(normalizedImageDocs.length > 0 ? { imageSource: 'ewity' } : {}),
      stock: totalStock,
      hasStockCount,
      stockState,
      isTrending: false,
      attributes: [],
      variants: normalizedVariants,
      sku,
      barcode,
      brand,
      unit,
      taxInfo,
      isActive,
      onlineEnabled,
      isAvailable: available,
      outOfStock,
      ewityProductId,
      ewityLocationId: locationId,
      syncSource: 'ewity',
      lastSyncedAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (normalizedImageDocs.length > 0 && imageStats) {
      imageStats.productsImagesSaved += 1;
    }
    counts.created += 1;
    return;
  }

  // Existing product: update Ewity-mastered fields while preserving website-only fields
  // (provenance, atelierArchive, isTrending, relatedProductIds, custom images if Ewity omits one,
  // existing slug/URL, custom description if already set on storefront)
  const existingDoc = existingSnap.docs[0];
  const existingData = existingDoc.data() || {};
  const safePrice = resolveSafeProductPrice(
    basePrice,
    existingData.price,
    ewityProductId,
    options?.errors
  );
  const safeVariants = mergePreservedVariantPrices(
    normalizedVariants,
    existingData.variants
  );

  const updatePayload: Record<string, unknown> = {
    name,
    price: safePrice,
    category: categoryId !== 'uncategorized' ? categoryId : existingData.category || 'uncategorized',
    stock: totalStock,
    hasStockCount,
    stockState,
    variants: safeVariants,
    sku,
    barcode,
    brand,
    unit,
    taxInfo,
    isActive,
    onlineEnabled,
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

  // Strict image preservation & Ewity image refresh:
  // - Always store latest valid Ewity images under ewityImages/ewityImageUrl.
  // - Preserve existing custom/admin images (imageSource: 'admin' | 'custom' | 'manual' or hasCustomImages).
  // - Preserve existing valid images whenever Ewity returns no usable image.
  // - For legacy products with valid images and no imageSource tag, preserve conservatively
  //   so manually curated storefront photography is never overwritten.
  // - Refresh storefront images/image when empty OR explicitly managed by Ewity (imageSource: 'ewity').
  const existingHasValidImages = hasValidExistingImages(existingData.images);
  const existingIsCustom = isCustomImageSource(existingData);
  const existingIsEwityManaged = existingData.imageSource === 'ewity';

  if (normalizedImageDocs.length > 0) {
    updatePayload.ewityImages = normalizedImageDocs;
    updatePayload.ewityImageUrl = primaryImageUrl;
    if (!existingIsCustom && (!existingHasValidImages || existingIsEwityManaged)) {
      updatePayload.images = normalizedImageDocs;
      updatePayload.image = primaryImageUrl;
      updatePayload.imageSource = 'ewity';
      if (imageStats) imageStats.productsImagesSaved += 1;
    } else if (imageStats) {
      imageStats.productsCustomImagesPreserved += 1;
    }
  } else if (existingHasValidImages && imageStats) {
    imageStats.productsCustomImagesPreserved += 1;
  }

  await existingDoc.ref.set(updatePayload, { merge: true });
  counts.updated += 1;
}

export async function runFullCatalogueSync(
  syncType: SyncType = 'manual',
  triggeredBy: string = 'system',
  overrideLocationId?: string,
  deps?: CatalogueSyncDeps
): Promise<SyncRunResult> {
  const db = deps?.db || adminDb;
  const startedAt = new Date().toISOString();
  const resolveLocationId = deps?.getEffectiveLocationIdFn || getEffectiveOnlineLocationId;
  const locationId = (
    overrideLocationId || (await resolveLocationId())
  ).trim();

  if (!deps?.db) {
    const status = getEwityConfigStatus(locationId);
    if (!status.configured) {
      throw new EwityConfigError(status.missingVars);
    }
  }

  const leaseMs = deps?.leaseMs ?? LOCK_LEASE_MS;
  const lockOwner = buildLeaseOwnerId(`${syncType}:${triggeredBy}`);
  let lockHeld = false;
  if (!deps?.skipLockCheck) {
    const acquired = await acquireLock(lockOwner, {
      acquireFn: deps?.acquireLeaseFn
        ? (docPath, ownerId) => deps.acquireLeaseFn!(docPath, ownerId, leaseMs)
        : undefined,
    });
    if (!acquired) {
      throw new Error('Another Ewity catalogue sync is already in progress.');
    }
    lockHeld = true;
  }

  const heartbeat = lockHeld
    ? startLeaseHeartbeat({
        docPath: LOCK_DOC_PATH,
        ownerId: lockOwner,
        leaseMs,
        intervalMs: deps?.heartbeatIntervalMs,
        renewFn: deps?.renewLeaseFn,
        onLost: (reason) => {
          console.error('[EwitySync] Lease lost during catalogue sync:', reason);
        },
      })
    : null;

  const logRef = db.collection(SYNC_LOGS_COLLECTION).doc();
  const counts: SyncCounts = {
    fetched: 0,
    created: 0,
    updated: 0,
    deactivated: 0,
    categoriesCreated: 0,
    failed: 0,
  };
  const imageStats = createEmptyImageSyncStats();
  const errors: string[] = [];
  const seenEwityProductIds = new Set<string>();
  const categoryCache = new Map<string, string>();
  const maxDeactivationRatio = deps?.maxDeactivationRatio ?? getMaxDeactivationRatio();
  const getPageFn =
    deps?.getLocationCataloguePageFn ||
    ewityClient.getLocationCataloguePage.bind(ewityClient);
  let leaseLost = false;
  let deactivationBlockedReason: string | null = null;

  try {
    await db.doc(STATUS_DOC_PATH).set(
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
    const PAGE_SIZE = 100;
    const MAX_PAGES = 200; // hard safety bound
    let paginationComplete = false;
    let fullCatalogueValidated = false;
    let expectedFullCatalogueCount: number | null = null;
    let abortedDueToInvalidPage = false;

    do {
      heartbeat?.assertOwned();
      const pageRes = await getPageFn(locationId, currentPage, PAGE_SIZE);
      const validation = validateCataloguePageResponse(
        pageRes,
        currentPage,
        PAGE_SIZE,
        counts.fetched
      );

      if (validation.malformed) {
        abortedDueToInvalidPage = true;
        paginationComplete = false;
        deactivationBlockedReason =
          validation.reason || 'Malformed catalogue response; aborting reconciliation.';
        if (errors.length < 50) errors.push(deactivationBlockedReason);
        break;
      }

      if (validation.empty) {
        if (validation.fullCatalogueValidated && validation.paginationComplete) {
          fullCatalogueValidated = true;
          expectedFullCatalogueCount = 0;
          paginationComplete = true;
          lastPage = currentPage;
          break;
        }
        paginationComplete = false;
        deactivationBlockedReason =
          validation.reason || 'Empty catalogue response; skipping product deactivation.';
        if (errors.length < 50) errors.push(deactivationBlockedReason);
        break;
      }

      const items = pageRes.data || [];
      counts.fetched += items.length;

      for (const item of items) {
        heartbeat?.assertOwned();
        try {
          await upsertEwityProduct(
            item,
            locationId,
            categoryCache,
            counts,
            seenEwityProductIds,
            deps?.db ? { db, errors, imageStats } : { errors, imageStats }
          );
        } catch (itemErr) {
          counts.failed += 1;
          const msg =
            itemErr instanceof Error ? itemErr.message : String(itemErr);
          if (errors.length < 50) errors.push(msg);
        }
      }

      if (validation.paginationComplete) {
        paginationComplete = true;
        if (validation.fullCatalogueValidated) {
          fullCatalogueValidated = true;
          expectedFullCatalogueCount = validation.expectedProductCount ?? items.length;
        }
        lastPage = currentPage;
        break;
      }

      if (!validation.hasExplicitPagination || validation.reason) {
        paginationComplete = false;
        deactivationBlockedReason =
          validation.reason ||
          'Missing or ambiguous pagination metadata; skipping product deactivation.';
        if (errors.length < 50) errors.push(deactivationBlockedReason);
        if (validation.lastPage <= currentPage) {
          break;
        }
      }

      lastPage = Math.min(validation.lastPage, MAX_PAGES);
      if (currentPage >= MAX_PAGES && validation.lastPage > MAX_PAGES) {
        paginationComplete = false;
        deactivationBlockedReason = `Catalogue exceeded MAX_PAGES (${MAX_PAGES}); skipping product deactivation.`;
        if (errors.length < 50) errors.push(deactivationBlockedReason);
        break;
      }

      currentPage += 1;
    } while (currentPage <= lastPage);

    heartbeat?.assertOwned();

    const fullCatalogueCountsConsistent =
      fullCatalogueValidated &&
      expectedFullCatalogueCount !== null &&
      counts.fetched === expectedFullCatalogueCount &&
      seenEwityProductIds.size === counts.fetched;

    if (
      fullCatalogueValidated &&
      !fullCatalogueCountsConsistent &&
      counts.failed === 0 &&
      !deactivationBlockedReason
    ) {
      const mismatchMsg =
        `Full-catalogue product count mismatch after processing: expected ${expectedFullCatalogueCount}, ` +
        `fetched ${counts.fetched}, processed ${seenEwityProductIds.size}. Skipping product deactivation for safety.`;
      deactivationBlockedReason = mismatchMsg;
      if (errors.length < 50) errors.push(mismatchMsg);
    }

    // Reconciliation: mark previously Ewity-synced products for this location
    // that are no longer returned as inactive (never delete existing records).
    // Strictly guarded against empty (unless validated full-catalogue), partial,
    // malformed, or ambiguous pagination results and mass-deactivation spikes
    // exceeding EWITY_MAX_DEACTIVATION_RATIO.
    const hasValidatedCount = fullCatalogueValidated
      ? fullCatalogueCountsConsistent
      : counts.fetched > 0 && seenEwityProductIds.size > 0;

    const canReconcileDeactivations =
      !abortedDueToInvalidPage &&
      paginationComplete &&
      counts.failed === 0 &&
      hasValidatedCount &&
      !deactivationBlockedReason;

    if (canReconcileDeactivations) {
      const existingSyncedSnap = await db
        .collection('products')
        .where('ewityLocationId', '==', locationId)
        .get();

      const candidatesToDeactivate: typeof existingSyncedSnap.docs = [];
      let activeSyncedCount = 0;

      for (const docSnap of existingSyncedSnap.docs) {
        const data = docSnap.data();
        const ewityId = toStringOrNull(data.ewityProductId);
        if (!ewityId || data.isActive === false) continue;
        activeSyncedCount += 1;
        if (!seenEwityProductIds.has(ewityId)) {
          candidatesToDeactivate.push(docSnap);
        }
      }

      const deactivationRatio =
        activeSyncedCount > 0
          ? candidatesToDeactivate.length / activeSyncedCount
          : 0;

      if (
        candidatesToDeactivate.length > 0 &&
        deactivationRatio > maxDeactivationRatio
      ) {
        const thresholdMsg =
          `Blocked mass product deactivation: ${candidatesToDeactivate.length}/${activeSyncedCount} ` +
          `(${(deactivationRatio * 100).toFixed(1)}%) exceeds EWITY_MAX_DEACTIVATION_RATIO ` +
          `(${(maxDeactivationRatio * 100).toFixed(1)}%). All active products were preserved.`;
        console.warn('[EwitySync]', thresholdMsg);
        deactivationBlockedReason = thresholdMsg;
        if (errors.length < 50) errors.push(thresholdMsg);
      } else {
        for (const docSnap of candidatesToDeactivate) {
          heartbeat?.assertOwned();
          await docSnap.ref.set(
            {
              isActive: false,
              isAvailable: false,
              outOfStock: true,
              stockState: 'out_of_stock',
              lastSyncedAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          counts.deactivated += 1;
        }
      }
    } else if (!deactivationBlockedReason && counts.failed > 0) {
      const msg = `Skipped product deactivation because ${counts.failed} item(s) failed to sync.`;
      deactivationBlockedReason = msg;
      if (errors.length < 50) errors.push(msg);
    }

    const completedAt = new Date().toISOString();
    const runStatus: SyncRunResult['status'] =
      abortedDueToInvalidPage
        ? 'failed'
        : counts.failed > 0 || Boolean(deactivationBlockedReason) || errors.length > 0
          ? 'partial'
          : 'completed';

    await logRef.set({
      type: syncType,
      triggeredBy,
      locationId,
      status: runStatus,
      counts,
      imageStats,
      errors,
      startedAt,
      completedAt,
      createdAt: FieldValue.serverTimestamp(),
    });

    const intervalMs = getEwityConfig().syncIntervalMinutes * 60 * 1000;
    const nextScheduledSyncAt = new Date(Date.now() + intervalMs).toISOString();

    await db.doc(STATUS_DOC_PATH).set(
      {
        isRunning: false,
        lastSyncStatus: runStatus,
        ...(runStatus !== 'failed' ? { lastSuccessAt: FieldValue.serverTimestamp() } : {}),
        lastError: errors.length > 0 ? errors[0] : null,
        lastCounts: counts,
        lastImageStats: imageStats,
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
      imageStats,
      errors,
      startedAt,
      completedAt,
    };
  } catch (err) {
    if (err instanceof LeaseLostError) {
      leaseLost = true;
    }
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
        imageStats,
        errors,
        startedAt,
        completedAt,
        createdAt: FieldValue.serverTimestamp(),
      })
      .catch(() => {});

    // Never overwrite isRunning=false if another instance/revision owns the lock now
    if (!leaseLost) {
      await db
        .doc(STATUS_DOC_PATH)
        .set(
          {
            isRunning: false,
            lastSyncStatus: 'failed',
            lastError: errMsg,
            lastCounts: counts,
            lastImageStats: imageStats,
            onlineLocationId: locationId,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        )
        .catch(() => {});
    }

    throw err;
  } finally {
    heartbeat?.stop();
    if (lockHeld) {
      await releaseLock(lockOwner, { releaseFn: deps?.releaseLeaseFn });
    }
  }
}

export async function runIncrementalVariantLookup(
  variantIds: Array<string | number>,
  triggeredBy: string = 'webhook',
  overrideLocationId?: string,
  options?: { deactivateMissing?: boolean },
  deps?: CatalogueSyncDeps
): Promise<SyncRunResult> {
  const db = deps?.db || adminDb;
  const startedAt = new Date().toISOString();
  const resolveLocationId = deps?.getEffectiveLocationIdFn || getEffectiveOnlineLocationId;
  const locationId = (
    overrideLocationId || (await resolveLocationId())
  ).trim();

  if (!deps?.db) {
    const status = getEwityConfigStatus(locationId);
    if (!status.configured) {
      throw new EwityConfigError(status.missingVars);
    }
  }

  const leaseMs = deps?.leaseMs ?? LOCK_LEASE_MS;
  const lockOwner = buildLeaseOwnerId(`incremental:${triggeredBy}`);
  const acquired = await acquireLock(lockOwner, {
    acquireFn: deps?.acquireLeaseFn
      ? (docPath, ownerId) => deps.acquireLeaseFn!(docPath, ownerId, leaseMs)
      : undefined,
  });
  if (!acquired) {
    throw new Error('Another Ewity catalogue sync is already in progress.');
  }

  const heartbeat = startLeaseHeartbeat({
    docPath: LOCK_DOC_PATH,
    ownerId: lockOwner,
    leaseMs,
    intervalMs: deps?.heartbeatIntervalMs,
    renewFn: deps?.renewLeaseFn,
    onLost: (reason) => {
      console.error('[EwitySync] Lease lost during incremental lookup:', reason);
    },
  });

  const logRef = db.collection(SYNC_LOGS_COLLECTION).doc();
  const counts: SyncCounts = {
    fetched: 0,
    created: 0,
    updated: 0,
    deactivated: 0,
    categoriesCreated: 0,
    failed: 0,
  };
  const imageStats = createEmptyImageSyncStats();
  const errors: string[] = [];
  const seenEwityProductIds = new Set<string>();
  const categoryCache = new Map<string, string>();
  const requestedVariantIds = Array.from(
    new Set(variantIds.map((v) => String(v).trim()).filter(Boolean))
  );
  const lookupFn =
    deps?.lookupCatalogueVariantsFn ||
    ewityClient.lookupCatalogueVariants.bind(ewityClient);

  try {
    heartbeat.assertOwned();
    const items = await lookupFn(locationId, requestedVariantIds);
    counts.fetched = items.length;
    const returnedVariantIds = new Set<string>();

    for (const item of items) {
      heartbeat.assertOwned();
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
          seenEwityProductIds,
          deps?.db ? { db, errors, imageStats } : { errors, imageStats }
        );
      } catch (err) {
        counts.failed += 1;
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    // Per official Ewity catalogue.updated docs: requested variant_ids omitted from lookup were removed
    if (options?.deactivateMissing && requestedVariantIds.length > 0 && counts.failed === 0) {
      heartbeat.assertOwned();
      const missingVariantIds = new Set(
        requestedVariantIds.filter((vid) => !returnedVariantIds.has(vid))
      );
      if (missingVariantIds.size > 0) {
        const existingSnap = await db
          .collection('products')
          .where('ewityLocationId', '==', locationId)
          .get();

        for (const docSnap of existingSnap.docs) {
          heartbeat.assertOwned();
          const data = docSnap.data() || {};
          const variants = Array.isArray(data.variants)
            ? (data.variants as Array<Record<string, unknown>>)
            : [];
          const ewityProductId = toStringOrNull(data.ewityProductId);

          if (variants.length > 0) {
            let changed = false;
            const nextVariants = variants.map((v) => {
              const vid = toStringOrNull(v.ewityVariantId ?? v.id);
              if (
                vid &&
                missingVariantIds.has(vid) &&
                (v.available !== false ||
                  v.onlineEnabled !== false ||
                  v.outOfStock !== true ||
                  v.stockState !== 'out_of_stock')
              ) {
                changed = true;
                return {
                  ...v,
                  available: false,
                  onlineEnabled: false,
                  outOfStock: true,
                  stock: 0,
                  stockState: 'out_of_stock',
                };
              }
              return v;
            });

            if (changed) {
              const parentOnlineEnabled = parseExplicitBoolean(data.onlineEnabled);
              const anyOnlineEnabled =
                parentOnlineEnabled === true &&
                nextVariants.some((v) => {
                  const vActive = v.isActive !== false;
                  const vOnline =
                    v.onlineEnabled !== undefined
                      ? parseExplicitBoolean(v.onlineEnabled) === true
                      : parentOnlineEnabled === true && v.available !== false;
                  return vActive && vOnline;
                });
              const anyAvailable =
                anyOnlineEnabled &&
                nextVariants.some((v) => {
                  const vActive = v.isActive !== false;
                  const vOnline =
                    v.onlineEnabled !== undefined
                      ? parseExplicitBoolean(v.onlineEnabled) === true
                      : parentOnlineEnabled === true && v.available !== false;
                  const vNotOutOfStock = v.outOfStock !== true;
                  const vHasStock =
                    v.hasStockCount !== true ||
                    (typeof v.stock === 'number' && Number.isFinite(v.stock) && v.stock > 0);
                  return vActive && vOnline && vNotOutOfStock && vHasStock;
                });
              const anyTrackedPositive = nextVariants.some(
                (v) =>
                  v.hasStockCount === true &&
                  typeof v.stock === 'number' &&
                  Number.isFinite(v.stock) &&
                  v.stock > 0
              );
              const anyTrackedStock = nextVariants.some(
                (v) =>
                  v.hasStockCount === true &&
                  typeof v.stock === 'number' &&
                  Number.isFinite(v.stock)
              );
              const remainingTrackedStock = anyTrackedStock
                ? nextVariants
                    .filter(
                      (v) =>
                        v.hasStockCount === true &&
                        typeof v.stock === 'number' &&
                        Number.isFinite(v.stock)
                    )
                    .reduce((sum, v) => sum + Number(v.stock), 0)
                : 0;
              await docSnap.ref.set(
                {
                  variants: nextVariants,
                  isActive: anyOnlineEnabled ? data.isActive !== false : false,
                  onlineEnabled: anyOnlineEnabled
                    ? true
                    : parentOnlineEnabled === null
                      ? null
                      : false,
                  isAvailable: anyAvailable,
                  outOfStock: !anyAvailable,
                  stockState: anyAvailable
                    ? anyTrackedPositive
                      ? 'in_stock'
                      : 'unknown'
                    : 'out_of_stock',
                  ...(anyAvailable
                    ? {}
                    : anyOnlineEnabled && anyTrackedStock
                      ? { stock: remainingTrackedStock }
                      : { stock: 0 }),
                  lastSyncedAt: FieldValue.serverTimestamp(),
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
              counts.deactivated += anyOnlineEnabled ? 0 : 1;
            }
          } else if (
            ewityProductId &&
            missingVariantIds.has(ewityProductId) &&
            data.isActive !== false
          ) {
            await docSnap.ref.set(
              {
                isActive: false,
                onlineEnabled: false,
                isAvailable: false,
                outOfStock: true,
                stock: 0,
                stockState: 'out_of_stock',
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
      counts.failed > 0 || errors.length > 0 ? 'partial' : 'completed';

    await logRef.set({
      type: 'webhook',
      triggeredBy,
      locationId,
      status: runStatus,
      counts,
      imageStats,
      errors,
      startedAt,
      completedAt,
      createdAt: FieldValue.serverTimestamp(),
    });

    await db.doc(STATUS_DOC_PATH).set(
      {
        isRunning: false,
        lastSyncStatus: runStatus,
        lastSuccessAt: FieldValue.serverTimestamp(),
        lastError: errors.length > 0 ? errors[0] : null,
        lastCounts: counts,
        lastImageStats: imageStats,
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
      imageStats,
      errors,
      startedAt,
      completedAt,
    };
  } finally {
    heartbeat.stop();
    await releaseLock(lockOwner, { releaseFn: deps?.releaseLeaseFn });
  }
}

/**
 * Safely detects and clears a stale `settings/ewity_status.isRunning: true` flag
 * left behind by an uncatchable hard crash (e.g. SIGKILL/OOM).
 * NEVER overrides an active distributed lease.
 */
export async function reconcileStaleSyncStatus(deps?: {
  db?: typeof adminDb;
  nowFn?: () => number;
}): Promise<{ cleared: boolean; isRunning: boolean }> {
  const db = deps?.db || adminDb;
  const nowFn = deps?.nowFn || Date.now;
  const statusRef = db.doc(STATUS_DOC_PATH);
  const lockRef = db.doc(LOCK_DOC_PATH);

  return db.runTransaction(async (tx) => {
    const [statusSnap, lockSnap] = await Promise.all([
      tx.get(statusRef),
      tx.get(lockRef),
    ]);
    if (!statusSnap.exists) {
      return { cleared: false, isRunning: false };
    }
    const statusData = statusSnap.data() || {};
    if (statusData.isRunning !== true) {
      return { cleared: false, isRunning: false };
    }

    const now = nowFn();
    const lockData = lockSnap.exists ? lockSnap.data() || {} : {};
    const expiresAtMs = typeof lockData.expiresAtMs === 'number' ? lockData.expiresAtMs : 0;
    const leaseActive = lockData.running === true && expiresAtMs > now;
    if (leaseActive) {
      return { cleared: false, isRunning: true };
    }

    tx.set(
      statusRef,
      {
        isRunning: false,
        lastSyncStatus: 'failed',
        lastError:
          statusData.lastError ||
          'Previous sync stopped unexpectedly (expired lease cleared automatically).',
        staleClearedAtMs: now,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return { cleared: true, isRunning: false };
  });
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
    await reconcileStaleSyncStatus().catch((err) => {
      if (!isPermissionDeniedError(err)) {
        console.warn('[EwitySync] Could not reconcile stale sync status:', err);
      }
    });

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
      lastImageStats: statusDoc.lastImageStats || null,
      nextScheduledSyncAt: statusDoc.nextScheduledSyncAt || null,
      totalSyncedProducts,
      failedSyncCount,
    },
    logs,
    iamError,
  };
}
