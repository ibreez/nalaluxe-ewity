import { getEwitySyncMode, redactSensitiveText } from './ewitySyncProxyClient.js';

export interface EwityConfig {
  baseUrl: string;
  token: string;
  onlineLocationId: string;
  webhookSecret: string;
  syncIntervalMinutes: number;
  orderPollIntervalSeconds: number;
  schedulerEnabled: boolean;
}

export interface EwityConfigStatus {
  configured: boolean;
  webhookConfigured: boolean;
  baseUrl: string;
  hasToken: boolean;
  hasOnlineLocationId: boolean;
  onlineLocationId: string | null;
  hasWebhookSecret: boolean;
  syncIntervalMinutes: number;
  orderPollIntervalSeconds: number;
  schedulerEnabled: boolean;
  missingVars: string[];
}

export class EwityConfigError extends Error {
  code = 'EWITY_NOT_CONFIGURED';
  missingVars: string[];
  constructor(missingVars: string[]) {
    super(
      `Ewity API is not configured. Missing environment variable(s): ${missingVars.join(', ')}`
    );
    this.name = 'EwityConfigError';
    this.missingVars = missingVars;
  }
}

export class EwityApiError extends Error {
  code = 'EWITY_API_ERROR';
  status: number;
  retryable: boolean;
  details?: unknown;
  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'EwityApiError';
    this.status = status;
    this.retryable = status === 429 || (status >= 500 && status <= 599);
    this.details = details;
  }
}

export function getEwityConfig(): EwityConfig {
  const baseUrl = (
    process.env.EWITY_API_BASE_URL || 'https://api.ewitypos.com/platform-v1'
  )
    .trim()
    .replace(/\/+$/, '');
  const token = (process.env.EWITY_PLATFORM_TOKEN || '').trim();
  const onlineLocationId = (process.env.EWITY_ONLINE_LOCATION_ID || '').trim();
  const webhookSecret = (process.env.EWITY_WEBHOOK_SECRET || '').trim();

  const rawInterval = Number(process.env.EWITY_SYNC_INTERVAL_MINUTES || '15');
  const syncIntervalMinutes =
    Number.isFinite(rawInterval) && rawInterval >= 5 && rawInterval <= 1440
      ? Math.round(rawInterval)
      : 15;

  const rawPollSeconds = Number(process.env.EWITY_ORDER_POLL_INTERVAL_SECONDS || '45');
  const orderPollIntervalSeconds =
    Number.isFinite(rawPollSeconds) && rawPollSeconds >= 15 && rawPollSeconds <= 300
      ? Math.round(rawPollSeconds)
      : 45;

  // Strict opt-in: only the literal string "true" enables the background scheduler.
  const schedulerEnabled = process.env.EWITY_ENABLE_SCHEDULER === 'true';

  return {
    baseUrl,
    token,
    onlineLocationId,
    webhookSecret,
    syncIntervalMinutes,
    orderPollIntervalSeconds,
    schedulerEnabled,
  };
}

export function getEwityConfigStatus(overrideLocationId?: string): EwityConfigStatus {
  const cfg = getEwityConfig();
  const effectiveLocationId = (overrideLocationId || cfg.onlineLocationId || '').trim();
  const missingVars: string[] = [];

  if (!cfg.baseUrl) missingVars.push('EWITY_API_BASE_URL');
  if (!cfg.token) missingVars.push('EWITY_PLATFORM_TOKEN');
  if (!effectiveLocationId) missingVars.push('EWITY_ONLINE_LOCATION_ID');

  return {
    configured: missingVars.length === 0,
    webhookConfigured: cfg.webhookSecret.length > 0,
    baseUrl: cfg.baseUrl,
    hasToken: cfg.token.length > 0,
    hasOnlineLocationId: effectiveLocationId.length > 0,
    onlineLocationId: effectiveLocationId || null,
    hasWebhookSecret: cfg.webhookSecret.length > 0,
    syncIntervalMinutes: cfg.syncIntervalMinutes,
    orderPollIntervalSeconds: cfg.orderPollIntervalSeconds,
    schedulerEnabled: cfg.schedulerEnabled,
    missingVars,
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const EWITY_DEFAULT_MAX_RETRIES = 3;
export const EWITY_HARD_MAX_RETRIES = 5;
export const EWITY_BASE_RETRY_DELAY_MS = 1_000;
export const EWITY_MAX_BACKOFF_BASE_MS = 15_000;
export const EWITY_MAX_RETRY_DELAY_MS = 30_000;

/**
 * Parses an HTTP `Retry-After` header supporting both RFC 9110 numeric
 * delay-seconds and HTTP-date formats. Returns `null` for missing, negative,
 * or invalid header values so callers fall back to jittered exponential backoff.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  maxDelayMs: number = EWITY_MAX_RETRY_DELAY_MS
): number | null {
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(Math.round(seconds * 1000), maxDelayMs);
  }

  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const deltaMs = Math.max(0, parsedDateMs - nowMs);
    return Math.min(Math.round(deltaMs), maxDelayMs);
  }

  return null;
}

/**
 * Computes retry delay in milliseconds. Honors valid `Retry-After` headers
 * (numeric or HTTP-date, capped at `maxDelayMs`); otherwise applies equal
 * jitter strictly within `[0.5 * base, 1.0 * base]` to reduce retry storms.
 */
export function computeRetryDelayMs(params: {
  attempt: number;
  retryAfterHeader?: string | null;
  nowMs?: number;
  randomFn?: () => number;
  maxDelayMs?: number;
}): number {
  const maxDelayMs = params.maxDelayMs ?? EWITY_MAX_RETRY_DELAY_MS;
  const retryAfterMs = parseRetryAfterMs(params.retryAfterHeader, params.nowMs, maxDelayMs);
  if (retryAfterMs !== null) {
    return retryAfterMs;
  }

  const safeAttempt = Math.max(0, Math.floor(params.attempt));
  const baseMs = Math.min(
    EWITY_BASE_RETRY_DELAY_MS * Math.pow(2, safeAttempt),
    EWITY_MAX_BACKOFF_BASE_MS,
    maxDelayMs
  );
  const rawRand = (params.randomFn || Math.random)();
  const clampedRand = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5;
  const jittered = Math.round(baseMs * (0.5 + 0.5 * clampedRand));
  return Math.min(jittered, maxDelayMs);
}

export interface EwityRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  timeoutMs?: number;
  maxRetries?: number;
  requireLocationId?: boolean;
  overrideLocationId?: string;
  randomFn?: () => number;
}

function extractEwityErrorDetail(payload: unknown): string | null {
  if (!payload) return null;
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    return trimmed ? trimmed.slice(0, 300) : null;
  }
  if (typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    const direct =
      obj.message ?? obj.error ?? obj.detail ?? obj.description;
    if (typeof direct === 'string' && direct.trim()) {
      return direct.trim().slice(0, 300);
    }
    if (direct && typeof direct === 'object') {
      const nestedMsg = (direct as Record<string, unknown>).message;
      if (typeof nestedMsg === 'string' && nestedMsg.trim()) {
        return nestedMsg.trim().slice(0, 300);
      }
    }
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      const parts = obj.errors
        .slice(0, 3)
        .map((e) => {
          if (typeof e === 'string') return e.trim();
          if (e && typeof e === 'object') {
            const msg = (e as Record<string, unknown>).message;
            if (typeof msg === 'string') return msg.trim();
          }
          return '';
        })
        .filter(Boolean);
      if (parts.length > 0) return parts.join('; ').slice(0, 300);
    }
  }
  return null;
}

function pickNonEmptyString(
  obj: Record<string, unknown>,
  keys: string[]
): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function flattenEwityCatalogueItems(
  payload: unknown
): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (!payload || typeof payload !== 'object') return [];

  const root = payload as Record<string, unknown>;
  if (Array.isArray(root.data)) {
    return root.data.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }

  const container =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;

  // Build category lookup map first because Ewity platform-v1 /locations/{id}/catalogue
  // returns sibling arrays: { data: { categories: [...], products: [...] } }
  const categoryMap = new Map<string, { id: string; name: string | null; parentId: string | null }>();
  const registerCategoryTree = (cats: unknown, parentId: string | null = null) => {
    if (!Array.isArray(cats)) return;
    for (const c of cats) {
      if (!c || typeof c !== 'object') continue;
      const cat = c as Record<string, unknown>;
      const rawId = cat.id ?? cat.category_id;
      const id = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';
      const name = pickNonEmptyString(cat, ['name', 'title', 'category_name', 'display_name', 'label']);
      const explicitParent =
        cat.category_id !== undefined && cat.category_id !== null && cat.id !== undefined
          ? String(cat.category_id).trim() || null
          : parentId;
      if (id) {
        const existing = categoryMap.get(id);
        categoryMap.set(id, {
          id,
          name: name || existing?.name || null,
          parentId: explicitParent ?? existing?.parentId ?? null,
        });
      }
      registerCategoryTree(cat.subcategories, id || parentId);
      registerCategoryTree(cat.children, id || parentId);
      registerCategoryTree(cat.categories, id || parentId);
    }
  };
  registerCategoryTree(container.categories);

  const collected: Array<Record<string, unknown>> = [];
  const seenIds = new Set<string>();

  const pushProduct = (
    raw: unknown,
    catMeta?: { id?: unknown; name?: unknown }
  ) => {
    if (!raw || typeof raw !== 'object') return;
    const prod = raw as Record<string, unknown>;
    const pid = prod.id ?? prod.product_id;
    const key = pid !== undefined && pid !== null ? String(pid).trim() : '';
    if (key) {
      if (seenIds.has(key)) return;
      seenIds.add(key);
    }
    const enriched: Record<string, unknown> = { ...prod };

    // Resolve category_id from product, nested object, or parent category
    const nestedCat =
      enriched.category && typeof enriched.category === 'object'
        ? (enriched.category as Record<string, unknown>)
        : null;
    const resolvedCatIdRaw =
      enriched.category_id ?? nestedCat?.id ?? catMeta?.id ?? null;
    const resolvedCatId =
      resolvedCatIdRaw !== undefined && resolvedCatIdRaw !== null
        ? String(resolvedCatIdRaw).trim()
        : '';

    if (resolvedCatId && (enriched.category_id === undefined || enriched.category_id === null)) {
      enriched.category_id = resolvedCatId;
    }

    const existingCatName =
      pickNonEmptyString(enriched, ['category_name']) ??
      (nestedCat
        ? pickNonEmptyString(nestedCat, ['name', 'title', 'category_name', 'display_name'])
        : null);

    if (!existingCatName) {
      const fromMap = resolvedCatId ? categoryMap.get(resolvedCatId)?.name : null;
      const fromParent =
        typeof catMeta?.name === 'string' && catMeta.name.trim()
          ? catMeta.name.trim()
          : null;
      const resolvedName = fromMap || fromParent;
      if (resolvedName) {
        enriched.category_name = resolvedName;
      }
    }

    collected.push(enriched);
  };

  const walkCategoriesForProducts = (cats: unknown) => {
    if (!Array.isArray(cats)) return;
    for (const c of cats) {
      if (!c || typeof c !== 'object') continue;
      const cat = c as Record<string, unknown>;
      const catName = pickNonEmptyString(cat, ['name', 'title', 'category_name', 'display_name', 'label']);
      const catMeta = { id: cat.id ?? cat.category_id, name: catName };
      if (Array.isArray(cat.products)) {
        for (const p of cat.products) pushProduct(p, catMeta);
      }
      if (Array.isArray(cat.items)) {
        for (const p of cat.items) pushProduct(p, catMeta);
      }
      walkCategoriesForProducts(cat.subcategories);
      walkCategoriesForProducts(cat.children);
      walkCategoriesForProducts(cat.categories);
    }
  };

  if (Array.isArray(container.products)) {
    for (const p of container.products) pushProduct(p);
  }
  if (Array.isArray(container.items)) {
    for (const p of container.items) pushProduct(p);
  }
  walkCategoriesForProducts(container.categories);

  return collected;
}

type PaginationScalarSummary = number | boolean | 'present' | 'empty' | 'null';

export interface EwityCatalogueResponseShape {
  topLevelKeys: string[];
  dataType: 'array' | 'object' | 'null' | 'other';
  dataKeys: string[];
  dataArrayLength: number | null;
  categoryCount: number | null;
  productCount: number | null;
  flattenedItemCount: number;
  paginationCandidates: Array<{
    path: string;
    type: 'array' | 'object' | 'null' | 'other';
    fields?: Record<string, PaginationScalarSummary>;
  }>;
  topLevelScalarPagination: Record<string, PaginationScalarSummary>;
  paginationHeaders: Record<
    string,
    number | 'present' | { present: true; hasRelNext: boolean; hasRelLast: boolean }
  >;
  imageFieldSummary?: {
    sampledProducts: number;
    productsWithAnyImageField: number;
    productFieldPresence: Record<string, number>;
    sampledVariants: number;
    variantsWithAnyImageField: number;
    variantFieldPresence: Record<string, number>;
    imageObjectKeys: string[];
  };
}

const PAGINATION_CONTAINER_KEYS = [
  'pagination',
  'meta',
  'paging',
  'cursor',
  'page_info',
  'pageInfo',
  'links',
] as const;

const PAGINATION_SCALAR_KEYS = new Set<string>([
  'total',
  'totalCount',
  'total_items',
  'pageSize',
  'page_size',
  'per_page',
  'perPage',
  'limit',
  'current',
  'currentPage',
  'current_page',
  'page',
  'lastPage',
  'last_page',
  'totalPages',
  'total_pages',
  'hasMore',
  'has_more',
  'nextPage',
  'next_page',
  'next_page_url',
]);

const PAGINATION_HEADER_ALLOWLIST = [
  'x-total-count',
  'x-total',
  'x-total-pages',
  'x-page',
  'x-per-page',
  'x-next-page',
  'x-pagination-total',
  'x-pagination-page',
  'x-pagination-pages',
  'x-pagination-per-page',
  'x-pagination',
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function summarizePaginationScalar(value: unknown): PaginationScalarSummary | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  if (value === null) return 'null';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 'empty';
    if (trimmed.toLowerCase() === 'null') return 'null';
    return 'present';
  }
  return undefined;
}

function extractAllowlistedPaginationFields(
  obj: Record<string, unknown>
): Record<string, PaginationScalarSummary> {
  const fields: Record<string, PaginationScalarSummary> = {};
  for (const key of Object.keys(obj).sort()) {
    if (!PAGINATION_SCALAR_KEYS.has(key)) continue;
    const summary = summarizePaginationScalar(obj[key]);
    if (summary !== undefined) {
      fields[key] = summary;
    }
  }
  return fields;
}

/**
 * Produces a strictly sanitized, secret-free structural summary of an Ewity catalogue
 * HTTP response so pagination metadata can be diagnosed without logging payload data,
 * tokens, URLs, product attributes, or arbitrary header values.
 */
export function inspectEwityCatalogueResponseShape(
  payload: unknown,
  headers: Headers | null | undefined,
  flattenedItemCount: number
): EwityCatalogueResponseShape {
  const root = isPlainRecord(payload) ? payload : null;
  const topLevelKeys = root ? Object.keys(root).sort().slice(0, 25) : [];

  const dataVal = root ? root.data : undefined;
  let dataType: EwityCatalogueResponseShape['dataType'] = 'other';
  if (dataVal === null) dataType = 'null';
  else if (Array.isArray(dataVal)) dataType = 'array';
  else if (isPlainRecord(dataVal)) dataType = 'object';

  const dataObj = dataType === 'object' ? (dataVal as Record<string, unknown>) : null;
  const dataKeys = dataObj ? Object.keys(dataObj).sort().slice(0, 25) : [];
  const dataArrayLength = Array.isArray(dataVal) ? dataVal.length : null;

  const categoryCount =
    dataObj && Array.isArray(dataObj.categories)
      ? dataObj.categories.length
      : root && Array.isArray(root.categories)
        ? root.categories.length
        : null;

  const productCount =
    dataObj && Array.isArray(dataObj.products)
      ? dataObj.products.length
      : root && Array.isArray(root.products)
        ? root.products.length
        : null;

  const paginationCandidates: EwityCatalogueResponseShape['paginationCandidates'] = [];
  const inspectCandidateContainer = (container: Record<string, unknown> | null, prefix: string) => {
    if (!container) return;
    for (const key of PAGINATION_CONTAINER_KEYS) {
      if (!(key in container) || container[key] === undefined) continue;
      const val = container[key];
      const path = prefix ? `${prefix}.${key}` : key;
      if (val === null) {
        paginationCandidates.push({ path, type: 'null' });
      } else if (Array.isArray(val)) {
        paginationCandidates.push({ path, type: 'array' });
      } else if (isPlainRecord(val)) {
        paginationCandidates.push({
          path,
          type: 'object',
          fields: extractAllowlistedPaginationFields(val),
        });
      } else {
        paginationCandidates.push({ path, type: 'other' });
      }
    }
  };

  inspectCandidateContainer(root, '');
  inspectCandidateContainer(dataObj, 'data');

  const topLevelScalarPagination = root ? extractAllowlistedPaginationFields(root) : {};

  const paginationHeaders: EwityCatalogueResponseShape['paginationHeaders'] = {};
  if (headers) {
    const headerEntries: Array<
      [string, number | 'present' | { present: true; hasRelNext: boolean; hasRelLast: boolean }]
    > = [];

    const linkValue = headers.get('link');
    if (linkValue !== null && linkValue.trim().length > 0) {
      headerEntries.push([
        'link',
        {
          present: true,
          hasRelNext: /rel\s*=\s*"?next"?/i.test(linkValue),
          hasRelLast: /rel\s*=\s*"?last"?/i.test(linkValue),
        },
      ]);
    }

    for (const name of PAGINATION_HEADER_ALLOWLIST) {
      const value = headers.get(name);
      if (value === null) continue;
      const trimmed = value.trim();
      if (!trimmed) continue;
      headerEntries.push([name, /^\d+$/.test(trimmed) ? Number(trimmed) : 'present']);
    }

    headerEntries.sort(([a], [b]) => a.localeCompare(b));
    for (const [k, v] of headerEntries) {
      paginationHeaders[k] = v;
    }
  }

  // Strictly sanitized image field-key presence summary (field names & counts only — never URLs)
  const IMAGE_FIELD_NAMES = [
    'thumbnail',
    'thumbnail_url',
    'image',
    'image_url',
    'images',
    'main_image',
    'primary_image',
    'featured_image',
    'photo',
    'photos',
    'picture',
    'gallery',
    'media',
  ] as const;
  const flattenedForImages = flattenEwityCatalogueItems(payload);
  const productFieldPresence: Record<string, number> = {};
  const variantFieldPresence: Record<string, number> = {};
  const imageObjectKeysSet = new Set<string>();
  let productsWithAnyImageField = 0;
  let sampledVariants = 0;
  let variantsWithAnyImageField = 0;

  const inspectImageEntryKeys = (val: unknown) => {
    const items = Array.isArray(val) ? val : [val];
    for (const entry of items) {
      if (isPlainRecord(entry)) {
        for (const k of Object.keys(entry).slice(0, 20)) {
          imageObjectKeysSet.add(k);
        }
      }
    }
  };

  for (const prod of flattenedForImages.slice(0, 250)) {
    let prodHasAny = false;
    for (const key of IMAGE_FIELD_NAMES) {
      if (!(key in prod) || prod[key] === undefined || prod[key] === null) continue;
      const val = prod[key];
      const hasContent = Array.isArray(val)
        ? val.length > 0
        : typeof val === 'string'
          ? val.trim().length > 0
          : isPlainRecord(val);
      if (!hasContent) continue;
      prodHasAny = true;
      productFieldPresence[key] = (productFieldPresence[key] || 0) + 1;
      inspectImageEntryKeys(val);
    }
    if (prodHasAny) productsWithAnyImageField += 1;

    if (Array.isArray(prod.variants)) {
      for (const rawVar of prod.variants) {
        if (!isPlainRecord(rawVar)) continue;
        sampledVariants += 1;
        let varHasAny = false;
        for (const key of IMAGE_FIELD_NAMES) {
          if (!(key in rawVar) || rawVar[key] === undefined || rawVar[key] === null) continue;
          const val = rawVar[key];
          const hasContent = Array.isArray(val)
            ? val.length > 0
            : typeof val === 'string'
              ? val.trim().length > 0
              : isPlainRecord(val);
          if (!hasContent) continue;
          varHasAny = true;
          variantFieldPresence[key] = (variantFieldPresence[key] || 0) + 1;
          inspectImageEntryKeys(val);
        }
        if (varHasAny) variantsWithAnyImageField += 1;
      }
    }
  }

  return {
    topLevelKeys,
    dataType,
    dataKeys,
    dataArrayLength,
    categoryCount,
    productCount,
    flattenedItemCount,
    paginationCandidates,
    topLevelScalarPagination,
    paginationHeaders,
    imageFieldSummary: {
      sampledProducts: Math.min(flattenedForImages.length, 250),
      productsWithAnyImageField,
      productFieldPresence,
      sampledVariants,
      variantsWithAnyImageField,
      variantFieldPresence,
      imageObjectKeys: Array.from(imageObjectKeysSet).sort().slice(0, 25),
    },
  };
}

export const EWITY_FULL_CATALOGUE_ENDPOINT_PATTERN =
  /^\/platform-v1\/locations\/[^/]+\/catalogue$/;

export function isEwityFullCatalogueEndpointPath(pathname: string): boolean {
  const normalized = pathname.trim().replace(/\/+$/, '');
  return EWITY_FULL_CATALOGUE_ENDPOINT_PATTERN.test(normalized);
}

export interface EwityFullCatalogueValidation {
  endpoint: string;
  isFullCatalogueEndpoint: true;
  valid: boolean;
  malformed: boolean;
  empty: boolean;
  categoryCount: number;
  productCount: number;
  flattenedItemCount: number;
  hasPaginationIndicators: boolean;
  reason?: string;
}

function toNonEmptyIdentifier(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function hasValidProductName(prod: Record<string, unknown>): boolean {
  const directName = pickNonEmptyString(prod, [
    'product_name',
    'name',
    'full_name',
    'title',
    'display_name',
  ]);
  if (directName) return true;

  if (Array.isArray(prod.variants) && prod.variants.length > 0 && isPlainRecord(prod.variants[0])) {
    const variantName = pickNonEmptyString(prod.variants[0], [
      'product_name',
      'name',
      'full_name',
      'title',
    ]);
    if (variantName) return true;
  }
  return false;
}

/**
 * Validates the documented non-paginated Ewity full-catalogue response for
 * GET /platform-v1/locations/{locationId}/catalogue:
 *   { data: { categories: [...], products: [...] } }
 *
 * Refuses to establish completeness if pagination metadata/headers are present,
 * if the endpoint path does not match the documented full-catalogue route,
 * if any category/product record is structurally invalid, or if the flattened
 * item count disagrees with the validated unique product records.
 * Error messages never include raw product, category, token, or customer data.
 */
export function validateEwityFullCatalogueResponse(
  payload: unknown,
  headers: Headers | null | undefined,
  flattenedItemCount: number,
  endpointPathname: string
): EwityFullCatalogueValidation {
  const normalizedEndpoint = endpointPathname.trim().replace(/\/+$/, '');
  const baseFailure = (
    reason: string,
    opts?: Partial<EwityFullCatalogueValidation>
  ): EwityFullCatalogueValidation => ({
    endpoint: normalizedEndpoint,
    isFullCatalogueEndpoint: true,
    valid: false,
    malformed: opts?.malformed ?? true,
    empty: opts?.empty ?? true,
    categoryCount: opts?.categoryCount ?? 0,
    productCount: opts?.productCount ?? 0,
    flattenedItemCount,
    hasPaginationIndicators: opts?.hasPaginationIndicators ?? false,
    reason,
  });

  if (!isEwityFullCatalogueEndpointPath(normalizedEndpoint)) {
    return baseFailure(
      'Endpoint is not the documented full-catalogue endpoint; pagination validation is required.',
      { malformed: false }
    );
  }

  if (!isPlainRecord(payload)) {
    return baseFailure('Malformed full-catalogue response: expected an object payload.');
  }

  if (payload.success === false) {
    return baseFailure(
      'Full-catalogue response reported success=false; skipping product deactivation.'
    );
  }

  const shape = inspectEwityCatalogueResponseShape(payload, headers, flattenedItemCount);
  const hasPaginationIndicators =
    shape.paginationCandidates.length > 0 ||
    Object.keys(shape.topLevelScalarPagination).length > 0 ||
    Object.keys(shape.paginationHeaders).length > 0 ||
    (payload.pagination !== undefined && payload.pagination !== null);

  if (hasPaginationIndicators) {
    return baseFailure(
      'Pagination metadata or headers detected on full-catalogue endpoint; falling back to strict pagination validation.',
      { malformed: false, empty: flattenedItemCount === 0, hasPaginationIndicators: true }
    );
  }

  if (!isPlainRecord(payload.data)) {
    return baseFailure(
      'Malformed full-catalogue response: expected data to be a plain object.'
    );
  }

  const dataObj = payload.data;
  if (!Array.isArray(dataObj.categories)) {
    return baseFailure(
      'Malformed full-catalogue response: missing or invalid data.categories array.'
    );
  }

  if (!Array.isArray(dataObj.products)) {
    return baseFailure(
      'Malformed full-catalogue response: missing or invalid data.products array.'
    );
  }

  if (dataObj.items !== undefined && dataObj.items !== null && !Array.isArray(dataObj.items)) {
    return baseFailure(
      'Malformed full-catalogue response: invalid data.items field (expected array).'
    );
  }

  let categoryCount = 0;
  const uniqueProductIds = new Set<string>();
  const topLevelProductIds = new Set<string>();

  const validateProductEntry = (
    entry: unknown,
    index: number,
    scope: 'data.products' | 'data.items' | 'category'
  ): string | null => {
    if (!isPlainRecord(entry)) {
      return `Invalid product entry in ${scope} at index ${index}: expected an object.`;
    }
    const productId = toNonEmptyIdentifier(entry.id ?? entry.product_id);
    if (!productId) {
      return `Invalid product entry in ${scope} at index ${index}: missing non-empty id.`;
    }
    if (entry.variants !== undefined && entry.variants !== null) {
      if (!Array.isArray(entry.variants)) {
        return `Invalid product entry in ${scope} at index ${index}: variants must be an array.`;
      }
      for (let vIdx = 0; vIdx < entry.variants.length; vIdx++) {
        if (!isPlainRecord(entry.variants[vIdx])) {
          return `Invalid product entry in ${scope} at index ${index}: variant at index ${vIdx} must be an object.`;
        }
      }
    }
    if (!hasValidProductName(entry)) {
      return `Invalid product entry in ${scope} at index ${index}: missing non-empty product name.`;
    }
    if (scope === 'data.products') {
      if (topLevelProductIds.has(productId)) {
        return `Invalid full-catalogue response: duplicate product id detected at index ${index}.`;
      }
      topLevelProductIds.add(productId);
    }
    uniqueProductIds.add(productId);
    return null;
  };

  const validateCategoryList = (
    categories: unknown[],
    depth: number = 0
  ): string | null => {
    if (depth > 20) {
      return 'Malformed full-catalogue response: category nesting exceeded maximum depth.';
    }
    for (let i = 0; i < categories.length; i++) {
      const cat = categories[i];
      if (!isPlainRecord(cat)) {
        return `Invalid category entry at index ${i}: expected an object.`;
      }
      const catId = toNonEmptyIdentifier(cat.id ?? cat.category_id);
      const catName = pickNonEmptyString(cat, [
        'name',
        'title',
        'category_name',
        'display_name',
        'label',
      ]);
      if (!catId || !catName) {
        return `Invalid category entry at index ${i}: missing non-empty id or name.`;
      }
      categoryCount += 1;

      for (const productKey of ['products', 'items'] as const) {
        const nestedProducts = cat[productKey];
        if (nestedProducts !== undefined && nestedProducts !== null) {
          if (!Array.isArray(nestedProducts)) {
            return `Invalid category entry at index ${i}: ${productKey} must be an array.`;
          }
          for (let pIdx = 0; pIdx < nestedProducts.length; pIdx++) {
            const err = validateProductEntry(nestedProducts[pIdx], pIdx, 'category');
            if (err) return err;
          }
        }
      }

      for (const childKey of ['subcategories', 'children', 'categories'] as const) {
        const nestedCats = cat[childKey];
        if (nestedCats !== undefined && nestedCats !== null) {
          if (!Array.isArray(nestedCats)) {
            return `Invalid category entry at index ${i}: ${childKey} must be an array.`;
          }
          const err = validateCategoryList(nestedCats, depth + 1);
          if (err) return err;
        }
      }
    }
    return null;
  };

  for (let i = 0; i < dataObj.products.length; i++) {
    const err = validateProductEntry(dataObj.products[i], i, 'data.products');
    if (err) {
      return baseFailure(err, { empty: dataObj.products.length === 0 });
    }
  }

  if (Array.isArray(dataObj.items)) {
    for (let i = 0; i < dataObj.items.length; i++) {
      const err = validateProductEntry(dataObj.items[i], i, 'data.items');
      if (err) {
        return baseFailure(err, { empty: uniqueProductIds.size === 0 });
      }
    }
  }

  const categoryErr = validateCategoryList(dataObj.categories);
  if (categoryErr) {
    return baseFailure(categoryErr, {
      categoryCount,
      productCount: uniqueProductIds.size,
      empty: uniqueProductIds.size === 0,
    });
  }

  if (
    flattenedItemCount !== uniqueProductIds.size ||
    dataObj.products.length > flattenedItemCount
  ) {
    return baseFailure(
      `Full-catalogue product count mismatch: validated ${uniqueProductIds.size} unique product(s) but flattened ${flattenedItemCount}. Skipping product deactivation.`,
      {
        categoryCount,
        productCount: uniqueProductIds.size,
        empty: uniqueProductIds.size === 0,
      }
    );
  }

  return {
    endpoint: normalizedEndpoint,
    isFullCatalogueEndpoint: true,
    valid: true,
    malformed: false,
    empty: uniqueProductIds.size === 0,
    categoryCount,
    productCount: uniqueProductIds.size,
    flattenedItemCount,
    hasPaginationIndicators: false,
  };
}

export interface EwityOnlineLocation {
  id?: string | number;
  online_location_id?: string | number;
  name?: string;
  is_online?: boolean;
  active?: boolean;
  [key: string]: unknown;
}

export interface EwityStore {
  id?: string | number;
  name?: string;
  online_location_id?: string | number;
  online_locations?: EwityOnlineLocation[];
  locations?: EwityOnlineLocation[];
  [key: string]: unknown;
}

export interface EwityPaginatedResponse<T> {
  data: T[];
  pagination?: {
    total?: number;
    pageSize?: number;
    current?: number;
    lastPage?: number;
  };
  fullCatalogueValidation?: EwityFullCatalogueValidation;
  [key: string]: unknown;
}

/**
 * Authoritative server-side HTTP client for Ewity Online Ordering Platform API (platform-v1).
 * Never exposes EWITY_PLATFORM_TOKEN to the frontend and never returns fabricated/mock data.
 */
export class EwityClient {
  private readonly defaultTimeoutMs = 15000;
  private readonly defaultMaxRetries = 3;

  private assertConfigured(opts?: {
    requireLocationId?: boolean;
    overrideLocationId?: string;
  }): EwityConfig & { effectiveLocationId: string } {
    const cfg = getEwityConfig();
    const effectiveLocationId = (
      opts?.overrideLocationId ||
      cfg.onlineLocationId ||
      ''
    ).trim();

    const missing: string[] = [];
    if (!cfg.baseUrl) missing.push('EWITY_API_BASE_URL');
    if (!cfg.token) missing.push('EWITY_PLATFORM_TOKEN');
    if (opts?.requireLocationId && !effectiveLocationId) {
      missing.push('EWITY_ONLINE_LOCATION_ID');
    }

    if (missing.length > 0) {
      throw new EwityConfigError(missing);
    }

    return { ...cfg, effectiveLocationId };
  }

  async request<T>(
    endpointPath: string,
    options: EwityRequestOptions = {}
  ): Promise<T> {
    const { payload } = await this.requestWithMeta<T>(endpointPath, options);
    return payload;
  }

  private async requestWithMeta<T>(
    endpointPath: string,
    options: EwityRequestOptions = {}
  ): Promise<{ payload: T; headers: Headers; pathname: string }> {
    if (getEwitySyncMode() === 'proxy') {
      throw new EwityApiError(
        'Direct Ewity API calls are disabled in proxy mode; route requests through ewity-sync.',
        503
      );
    }

    const cfg = this.assertConfigured({
      requireLocationId: options.requireLocationId,
      overrideLocationId: options.overrideLocationId,
    });

    const method = options.method || 'GET';
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const requestedRetries = options.maxRetries ?? this.defaultMaxRetries;
    const maxRetries = Math.max(
      0,
      Math.min(
        Number.isFinite(requestedRetries) ? Math.floor(requestedRetries) : EWITY_DEFAULT_MAX_RETRIES,
        EWITY_HARD_MAX_RETRIES
      )
    );

    const cleanPath = endpointPath.startsWith('/')
      ? endpointPath
      : `/${endpointPath}`;
    const url = new URL(`${cfg.baseUrl}${cleanPath}`);

    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== null) {
          url.searchParams.set(k, String(v));
        }
      }
    }

    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(url.toString(), {
          method,
          headers: {
            Authorization: `Bearer ${cfg.token}`,
            Accept: 'application/json',
            ...(options.body !== undefined
              ? { 'Content-Type': 'application/json' }
              : {}),
          },
          body:
            options.body !== undefined
              ? JSON.stringify(options.body)
              : undefined,
          signal: controller.signal,
        });

        clearTimeout(timer);

        const contentType = res.headers.get('content-type') || '';
        const payload = contentType.includes('application/json')
          ? await res.json().catch(() => null)
          : await res.text().catch(() => null);

        if (res.ok) {
          return { payload: payload as T, headers: res.headers, pathname: url.pathname };
        }

        const rawDetail = extractEwityErrorDetail(payload);
        const detail = rawDetail ? redactSensitiveText(rawDetail) : null;
        const apiErr = new EwityApiError(
          detail
            ? `Ewity API ${method} ${cleanPath} failed with HTTP ${res.status}: ${detail}`
            : `Ewity API ${method} ${cleanPath} failed with HTTP ${res.status}`,
          res.status,
          payload
        );

        if (!apiErr.retryable || attempt === maxRetries) {
          console.warn(
            `[EwityClient] Request failed: ${method} ${cleanPath} status=${res.status} attempt=${attempt + 1}${detail ? ` detail=${JSON.stringify(detail)}` : ''}`
          );
          throw apiErr;
        }

        // Respect Retry-After header (numeric or HTTP-date); otherwise use equal-jitter backoff
        const retryAfterHeader = res.headers.get('retry-after');
        const delayMs = computeRetryDelayMs({
          attempt,
          retryAfterHeader,
          randomFn: options.randomFn,
        });

        console.warn('[EwityClient] Transient error, retrying', {
          method,
          path: cleanPath,
          status: res.status,
          attempt: attempt + 1,
          delayMs,
        });
        await sleep(delayMs);
        lastError = apiErr;
      } catch (err) {
        clearTimeout(timer);
        lastError = err;

        if (err instanceof EwityApiError) {
          throw err;
        }

        if (attempt === maxRetries) {
          const message =
            err instanceof Error && err.name === 'AbortError'
              ? `Ewity API ${method} ${cleanPath} timed out after ${timeoutMs}ms`
              : err instanceof Error
              ? err.message
              : 'Ewity API network error';
          throw new EwityApiError(message, 504);
        }

        const delayMs = computeRetryDelayMs({
          attempt,
          randomFn: options.randomFn,
        });
        console.warn('[EwityClient] Network/timeout error, retrying', {
          method,
          path: cleanPath,
          attempt: attempt + 1,
          delayMs,
        });
        await sleep(delayMs);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new EwityApiError('Ewity API request failed after retries', 502);
  }

  /**
   * GET /stores — List connected merchant stores and online locations.
   */
  async listStores(): Promise<EwityStore[]> {
    const res = await this.request<EwityPaginatedResponse<EwityStore> | EwityStore[]>(
      '/stores',
      { method: 'GET', requireLocationId: false }
    );
    if (Array.isArray(res)) return res;
    if (res && Array.isArray(res.data)) return res.data;
    return [];
  }

  /**
   * GET /locations/{id}/catalogue — Retrieve full catalogue (or paginated page) for an online location.
   * Official platform-v1 docs return the full catalogue without requiring page/pageSize query params,
   * so we omit them on page 1 to avoid strict HTTP 400 validation errors.
   */
  async getLocationCataloguePage(
    locationId: string,
    page: number = 1,
    pageSize: number = 100
  ): Promise<EwityPaginatedResponse<Record<string, unknown>>> {
    const safeLocationId = encodeURIComponent(locationId);
    const { payload: res, headers, pathname } = await this.requestWithMeta<
      EwityPaginatedResponse<Record<string, unknown>>
    >(`/locations/${safeLocationId}/catalogue`, {
      method: 'GET',
      ...(page > 1 ? { query: { page, pageSize } } : {}),
      requireLocationId: true,
      overrideLocationId: locationId,
    });

    const items = flattenEwityCatalogueItems(res);
    const shape = inspectEwityCatalogueResponseShape(res, headers, items.length);
    console.info(
      '[EwityClient] Catalogue response shape',
      JSON.stringify({ locationId, page, ...shape })
    );

    const pagination =
      res && typeof res === 'object' && !Array.isArray(res) && res.pagination
        ? res.pagination
        : undefined;

    let fullCatalogueValidation: EwityFullCatalogueValidation | undefined;
    if (page === 1 && !pagination && isEwityFullCatalogueEndpointPath(pathname)) {
      const candidate = validateEwityFullCatalogueResponse(
        res,
        headers,
        items.length,
        pathname
      );
      if (!candidate.hasPaginationIndicators) {
        fullCatalogueValidation = candidate;
      }
    }

    return {
      ...(res && typeof res === 'object' && !Array.isArray(res) ? res : {}),
      data: items,
      pagination,
      ...(fullCatalogueValidation ? { fullCatalogueValidation } : {}),
    };
  }

  /**
   * POST /locations/{id}/catalogue/lookup — Fetch incremental updates for up to 500 variant IDs per call.
   */
  async lookupCatalogueVariants(
    locationId: string,
    variantIds: Array<string | number>
  ): Promise<Array<Record<string, unknown>>> {
    const uniqueIds = Array.from(
      new Set(variantIds.map((id) => String(id).trim()).filter(Boolean))
    );
    if (uniqueIds.length === 0) return [];

    const results: Array<Record<string, unknown>> = [];
    const safeLocationId = encodeURIComponent(locationId);
    const CHUNK_SIZE = 500;

    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
      const res = await this.request<
        | EwityPaginatedResponse<Record<string, unknown>>
        | Array<Record<string, unknown>>
      >(`/locations/${safeLocationId}/catalogue/lookup`, {
        method: 'POST',
        body: { variant_ids: chunk },
        requireLocationId: true,
        overrideLocationId: locationId,
      });

      const flattened = flattenEwityCatalogueItems(res);
      results.push(...flattened);
    }

    return results;
  }

  /**
   * Verify connectivity and credentials via GET /stores.
   */
  async testConnection(): Promise<{
    ok: boolean;
    storeCount: number;
    stores: EwityStore[];
  }> {
    const stores = await this.listStores();
    return {
      ok: true,
      storeCount: stores.length,
      stores,
    };
  }

  /**
   * POST /validate — Validate cart items, variants, quantities, pricing, taxes, and fees
   * against Ewity's real-time online location inventory.
   * Official docs: https://ewity-api.readme.io/reference/validatecart
   */
  async validateCart(
    payload: EwityValidateCartRequest
  ): Promise<EwityValidateCartResponse> {
    return this.request<EwityValidateCartResponse>('/validate', {
      method: 'POST',
      body: payload,
      requireLocationId: true,
      overrideLocationId: payload.online_location_id,
    });
  }

  /**
   * POST /orders — Submit a validated platform order into the merchant's Ewity POS queue.
   * Starts in "pending" status with no bill until accepted by staff in Ewity POS.
   * Official docs: https://ewity-api.readme.io/reference/createorder
   */
  async createOrder(
    payload: EwityCreateOrderRequest
  ): Promise<EwityOrderApiResponse> {
    return this.request<EwityOrderApiResponse>('/orders', {
      method: 'POST',
      body: payload,
      requireLocationId: true,
      overrideLocationId: payload.online_location_id,
      // Never auto-retry order creation: POST /orders is non-idempotent and timeout/5xx
      // may occur after Ewity already created the order.
      maxRetries: 0,
    });
  }

  /**
   * GET /orders/{id} — Retrieve current Ewity order details, status, and bill state.
   */
  async getOrder(ewityOrderId: string): Promise<EwityOrderApiResponse> {
    const safeId = encodeURIComponent(String(ewityOrderId).trim());
    return this.request<EwityOrderApiResponse>(`/orders/${safeId}`, {
      method: 'GET',
      requireLocationId: false,
    });
  }

  /**
   * POST /orders/{id}/status — Request an order status transition on Ewity.
   */
  async changeOrderStatus(
    ewityOrderId: string,
    status: string,
    reason?: string
  ): Promise<EwityOrderApiResponse> {
    const safeId = encodeURIComponent(String(ewityOrderId).trim());
    const body: Record<string, unknown> = { status };
    if (reason) body.reason = reason;
    return this.request<EwityOrderApiResponse>(`/orders/${safeId}/status`, {
      method: 'POST',
      body,
      requireLocationId: false,
    });
  }

  /**
   * POST /orders/{id}/payment — Record a verified payment against an accepted, billed Ewity order.
   * IMPORTANT:
   * - Ewity requires the order to be accepted and have a generated bill before recording payment.
   * - This endpoint is NOT idempotent on Ewity's side; callers MUST guard with a Firestore
   *   transaction lock and `ewityRecorded` flag, and we set `maxRetries: 0` to prevent duplicates.
   */
  async recordOrderPayment(
    ewityOrderId: string,
    payload: { amount: number; ref?: string }
  ): Promise<EwityOrderApiResponse> {
    const safeId = encodeURIComponent(String(ewityOrderId).trim());
    const body: { amount: number; ref?: string } = {
      amount: Number(payload.amount.toFixed(2)),
    };
    if (payload.ref && payload.ref.trim()) {
      body.ref = payload.ref.trim().slice(0, 120);
    }
    return this.request<EwityOrderApiResponse>(`/orders/${safeId}/payment`, {
      method: 'POST',
      body,
      requireLocationId: false,
      maxRetries: 0,
    });
  }
}

export interface EwityOrderLineInput {
  variant_id: string;
  unit_quantity: number;
  modifiers?: string[];
  notes?: string;
}

export interface EwityOrderFeeInput {
  name: string;
  amount: number;
}

export interface EwityValidateCartRequest {
  online_location_id: string;
  fulfilment_type: 'delivery' | 'pickup';
  lines: EwityOrderLineInput[];
  fees?: EwityOrderFeeInput[];
}

export interface EwityValidateCartLineResult {
  variant_id?: string | number;
  unit_quantity?: number;
  price?: number;
  unit_price?: number;
  total?: number;
  tax?: number;
  error?: string | null;
  [key: string]: unknown;
}

export interface EwityValidateCartResponse {
  data?: {
    total?: number;
    subtotal?: number;
    total_tax?: number;
    fees?: EwityOrderFeeInput[];
    errors?: Array<string | { message?: string; code?: string }>;
    lines?: EwityValidateCartLineResult[];
    [key: string]: unknown;
  };
  errors?: Array<string | { message?: string; code?: string }>;
  [key: string]: unknown;
}

export interface EwityCreateOrderRequest {
  online_location_id: string;
  fulfilment_type: 'delivery' | 'pickup';
  customer: {
    mobile: string;
    name?: string;
    email?: string;
    address?: {
      type: string;
      text: string;
    };
  };
  lines: EwityOrderLineInput[];
  fees?: EwityOrderFeeInput[];
  customer_notes?: string;
}

export interface EwityOrderApiResponse {
  data?: {
    id?: string | number;
    order_number?: string | number;
    number?: string | number;
    status?: string;
    bill_id?: string | number | null;
    bill?: { id?: string | number | null } | null;
    total?: number;
    total_tax?: number;
    payment_method?: string | null;
    [key: string]: unknown;
  };
  id?: string | number;
  order_number?: string | number;
  status?: string;
  [key: string]: unknown;
}

const ACCEPTED_OR_PROGRESSED_EWITY_STATUSES = new Set([
  'accepted',
  'acknowledged',
  'preparing',
  'in_progress',
  'ready',
  'ready_for_pickup',
  'dispatched',
  'shipped',
  'on_delivery',
  'out_for_delivery',
  'completed',
  'delivered',
  'review_requested',
]);

function nonEmptyStr(val: unknown): string | null {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s.length > 0 ? s : null;
}

/**
 * Normalizes and checks whether an Ewity order status indicates the merchant
 * has already accepted the order (meaning a bill should exist in Ewity POS).
 */
export function isEwityOrderAcceptedOrProgressed(
  ewityStatus: string | null | undefined
): boolean {
  const normalized = (ewityStatus || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ACCEPTED_OR_PROGRESSED_EWITY_STATUSES.has(normalized);
}

/**
 * Extracts a bill identifier from any standard Ewity order/webhook payload shape.
 */
export function extractEwityBillId(
  data: Record<string, unknown> | null | undefined
): string | null {
  if (!data || typeof data !== 'object') return null;

  const billObj =
    data.bill && typeof data.bill === 'object'
      ? (data.bill as Record<string, unknown>)
      : null;
  const extraObj =
    data.extra && typeof data.extra === 'object'
      ? (data.extra as Record<string, unknown>)
      : null;
  const billsArr = Array.isArray(data.bills) ? data.bills : null;
  const firstBill =
    billsArr && billsArr.length > 0 && billsArr[0] && typeof billsArr[0] === 'object'
      ? (billsArr[0] as Record<string, unknown>)
      : null;
  const orderObj =
    data.order && typeof data.order === 'object'
      ? (data.order as Record<string, unknown>)
      : null;
  const orderBillObj =
    orderObj?.bill && typeof orderObj.bill === 'object'
      ? (orderObj.bill as Record<string, unknown>)
      : null;

  return (
    nonEmptyStr(data.bill_id) ||
    nonEmptyStr(data.billId) ||
    nonEmptyStr(data.bill_number) ||
    nonEmptyStr(data.invoice_id) ||
    nonEmptyStr(billObj?.id) ||
    nonEmptyStr(billObj?.bill_id) ||
    nonEmptyStr(billObj?.number) ||
    nonEmptyStr(extraObj?.bill_id) ||
    nonEmptyStr(extraObj?.billId) ||
    nonEmptyStr(firstBill?.id) ||
    nonEmptyStr(firstBill?.bill_id) ||
    nonEmptyStr(orderObj?.bill_id) ||
    nonEmptyStr(orderBillObj?.id) ||
    null
  );
}

/**
 * Inspects an Ewity order payload to determine whether Ewity POS already
 * considers the order paid/settled (without guessing on ambiguous fields).
 */
export function extractEwityPaymentState(
  data: Record<string, unknown> | null | undefined,
  fallbackTotal?: number
): { isPaid: boolean; paymentStatus: string | null; paidAmount: number | null } {
  if (!data || typeof data !== 'object') {
    return { isPaid: false, paymentStatus: null, paidAmount: null };
  }

  const billObj =
    data.bill && typeof data.bill === 'object'
      ? (data.bill as Record<string, unknown>)
      : null;

  const rawPayStatus =
    nonEmptyStr(data.payment_status) ||
    nonEmptyStr(data.paymentStatus) ||
    nonEmptyStr(billObj?.payment_status) ||
    nonEmptyStr(billObj?.status) ||
    null;
  const normalizedPayStatus = rawPayStatus
    ? rawPayStatus.toLowerCase().replace(/[\s-]+/g, '_')
    : '';

  const totalRaw = data.total ?? billObj?.total ?? fallbackTotal;
  const total = typeof totalRaw === 'number' ? totalRaw : Number(totalRaw);
  const hasPositiveTotal = Number.isFinite(total) && total > 0;

  let paidAmount: number | null = null;
  const directPaidRaw = data.paid_amount ?? data.amount_paid ?? billObj?.paid_amount;
  if (directPaidRaw !== undefined && directPaidRaw !== null && Number.isFinite(Number(directPaidRaw))) {
    paidAmount = Number(directPaidRaw);
  } else if (Array.isArray(data.payments) && data.payments.length > 0) {
    const sum = data.payments.reduce((acc: number, entry: unknown) => {
      if (!entry || typeof entry !== 'object') return acc;
      const amt = Number((entry as Record<string, unknown>).amount ?? 0);
      return Number.isFinite(amt) ? acc + amt : acc;
    }, 0);
    if (sum > 0) paidAmount = sum;
  }

  const balanceRaw = data.balance_due ?? data.balance ?? billObj?.balance_due ?? billObj?.balance;
  const balanceZero =
    balanceRaw !== undefined &&
    balanceRaw !== null &&
    String(balanceRaw).trim() !== '' &&
    Number.isFinite(Number(balanceRaw)) &&
    Number(balanceRaw) <= 0.01;

  const explicitlyPaid =
    data.paid === true ||
    data.is_paid === true ||
    billObj?.paid === true ||
    billObj?.is_paid === true ||
    normalizedPayStatus === 'paid' ||
    normalizedPayStatus === 'settled' ||
    normalizedPayStatus === 'fully_paid';

  const paidByAmounts =
    hasPositiveTotal &&
    ((paidAmount !== null && paidAmount + 0.01 >= total) ||
      (balanceZero && (paidAmount === null || paidAmount > 0)));

  return {
    isPaid: explicitlyPaid || paidByAmounts,
    paymentStatus: rawPayStatus,
    paidAmount,
  };
}

export const ewityClient = new EwityClient();
