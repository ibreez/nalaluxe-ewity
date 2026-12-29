import { Product, ProductImage, Variant } from '../types';

/**
 * Validates that an image URL is safe for browser rendering.
 * Allows https://, http://, protocol-relative //host/... (normalized to https:),
 * and safe single-slash relative asset paths (e.g. /assets/default-product.jpg).
 * Rejects javascript:, data:, vbscript:, malformed URLs, and whitespace-only values.
 */
export function isSafeImageUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) return '';

  // Allow safe local relative paths like /assets/default-product.jpg
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }

  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * Returns a deduplicated, primary-first array of all valid image entries for a product,
 * falling back cleanly across images[], legacy single-image fields, ewityImages, and
 * variant-level image fields.
 */
export function getAllProductImages(
  product: Product | undefined | null,
  options?: { exclude?: Record<string, boolean> }
): ProductImage[] {
  if (!product) return [];
  const excluded = options?.exclude;
  const seen = new Set<string>();
  const result: ProductImage[] = [];

  const pushEntry = (
    rawUrl: unknown,
    meta?: { color?: string | null; variantId?: string | null; source?: 'ewity' | 'custom' }
  ) => {
    const safeUrl = isSafeImageUrl(rawUrl);
    if (!safeUrl) return;
    if (excluded && excluded[safeUrl]) return;
    if (seen.has(safeUrl)) {
      if (meta?.color || meta?.variantId) {
        const existing = result.find((img) => img.url === safeUrl);
        if (existing) {
          if (!existing.color && meta.color) existing.color = meta.color;
          if (!existing.variantId && meta.variantId) existing.variantId = meta.variantId;
        }
      }
      return;
    }
    seen.add(safeUrl);
    result.push({
      url: safeUrl,
      color: meta?.color ?? null,
      ...(meta?.variantId ? { variantId: meta.variantId } : {}),
      ...(meta?.source ? { source: meta.source } : {}),
    });
  };

  const rawList = Array.isArray(product.images) ? product.images : [];
  for (const img of rawList) {
    if (typeof img === 'string') {
      pushEntry(img);
    } else if (img && typeof img === 'object') {
      pushEntry(img.url, {
        color: img.color ?? null,
        variantId: img.variantId ?? null,
        source: img.source,
      });
    }
  }

  // Fallback to legacy single-image fields and ewityImages when images[] yields nothing valid
  if (result.length === 0) {
    const legacy = product as unknown as Record<string, unknown>;
    for (const key of ['image', 'imageUrl', 'image_url', 'thumbnail', 'ewityImageUrl'] as const) {
      pushEntry(legacy[key]);
    }
    if (Array.isArray(product.ewityImages)) {
      for (const img of product.ewityImages) {
        if (typeof img === 'string') {
          pushEntry(img, { source: 'ewity' });
        } else if (img && typeof img === 'object') {
          pushEntry(img.url, {
            color: img.color ?? null,
            variantId: img.variantId ?? null,
            source: 'ewity',
          });
        }
      }
    }
  }

  // Include any variant-specific images not already present in the gallery
  if (Array.isArray(product.variants)) {
    for (const v of product.variants) {
      if (!v) continue;
      const vColor =
        v.attributes && typeof v.attributes === 'object'
          ? Object.entries(v.attributes).find(([k]) => /colou?r/i.test(k))?.[1] || null
          : null;
      const vId = v.ewityVariantId || v.id || null;
      if (v.image) {
        pushEntry(v.image, { color: vColor, variantId: vId, source: 'ewity' });
      }
      if (Array.isArray(v.images)) {
        for (const vImg of v.images) {
          pushEntry(vImg, { color: vColor, variantId: vId, source: 'ewity' });
        }
      }
    }
  }

  return result;
}

/**
 * Returns the primary (index = 0) or nth valid, safe image URL for a product.
 * Falls back to empty string when no valid image exists so callers render their placeholder.
 */
export function getProductImageUrl(
  product: Product | undefined | null,
  index: number = 0
): string {
  const images = getAllProductImages(product);
  if (images.length === 0) return '';
  if (index >= 0 && index < images.length) {
    return images[index].url;
  }
  return '';
}

/**
 * Selects the best matching image URL for a selected variant / attributes combination,
 * prioritizing variantId match, variant.image / variant.images, then matching color tag,
 * and falling back to the primary product image.
 */
export function getVariantImageUrl(
  product: Product | undefined | null,
  selectedVariant?: Variant | null,
  selectedAttributes?: Record<string, string>
): string {
  if (!product) return '';
  const all = getAllProductImages(product);

  if (selectedVariant) {
    const varIds = new Set(
      [selectedVariant.ewityVariantId, selectedVariant.id]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    );
    const byVariantId = all.find((img) => img.variantId && varIds.has(img.variantId));
    if (byVariantId) return byVariantId.url;

    const direct = isSafeImageUrl(selectedVariant.image);
    if (direct) return direct;
    if (Array.isArray(selectedVariant.images)) {
      for (const entry of selectedVariant.images) {
        const safe = isSafeImageUrl(entry);
        if (safe) return safe;
      }
    }
  }

  if (selectedAttributes) {
    const colorVal = Object.entries(selectedAttributes).find(([k]) => /colou?r/i.test(k))?.[1];
    if (colorVal) {
      const normalizedColor = colorVal.trim().toLowerCase();
      const byColor = all.find(
        (img) => img.color && img.color.trim().toLowerCase() === normalizedColor
      );
      if (byColor) return byColor.url;
    }
  }

  return all[0]?.url || '';
}

export function normalizeProductImages(images: (ProductImage | string)[] | undefined): ProductImage[] {
  if (!images) return [];
  return images.map((img) => (typeof img === 'string' ? { url: img } : img));
}

export {
  evaluateProductAvailability,
  evaluateStockState,
  evaluateVariantAvailability,
  getProductOnlineEligibility,
  isEwityProduct,
  isProductPurchasable,
  isProductVisibleOnStorefront,
  parseExplicitBoolean,
} from '../../shared/productAvailability';
export type {
  EffectiveAvailabilityStatus,
  EvaluatedAvailability,
  OnlineEligibilityState,
  ProductAvailabilityLike,
  StockAvailabilityState,
  VariantAvailabilityLike,
} from '../../shared/productAvailability';
