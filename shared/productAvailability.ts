export type OnlineEligibilityState = 'enabled' | 'disabled' | 'unknown' | 'not_applicable';

export type StockAvailabilityState = 'in_stock' | 'out_of_stock' | 'unknown';

export type EffectiveAvailabilityStatus =
  | 'available'
  | 'out_of_stock'
  | 'online_disabled'
  | 'eligibility_unknown'
  | 'inactive';

export interface VariantAvailabilityLike {
  id?: string | null;
  ewityVariantId?: string | null;
  sku?: string | null;
  stock?: unknown;
  hasStockCount?: unknown;
  available?: unknown;
  onlineEnabled?: unknown;
  outOfStock?: unknown;
  isActive?: unknown;
  stockState?: StockAvailabilityState | null;
}

export interface ProductAvailabilityLike {
  syncSource?: string | null;
  isActive?: unknown;
  onlineEnabled?: unknown;
  isAvailable?: unknown;
  outOfStock?: unknown;
  stock?: unknown;
  hasStockCount?: unknown;
  stockState?: StockAvailabilityState | null;
  variants?: ReadonlyArray<VariantAvailabilityLike> | null;
}

export interface EvaluatedAvailability {
  status: EffectiveAvailabilityStatus;
  onlineEligibility: OnlineEligibilityState;
  stockState: StockAvailabilityState;
  tracksNumericStock: boolean;
  numericStock: number | null;
  visibleOnStorefront: boolean;
  purchasable: boolean;
  reason: string | null;
}

/**
 * Strictly parses explicit boolean representations from external APIs.
 * Accepts booleans, numeric 1/0, and case-insensitive trimmed "true"/"false"/"1"/"0".
 * Returns null for undefined, null, empty strings, or unrecognized values.
 */
export function parseExplicitBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
    return null;
  }
  return null;
}

function toFiniteNumberOrNull(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function isEwityProduct(product: ProductAvailabilityLike | null | undefined): boolean {
  return product?.syncSource === 'ewity';
}

/**
 * Returns the explicit online-platform eligibility state for a product.
 * - Manual (non-Ewity) products return 'not_applicable'.
 * - Ewity products MUST have an explicit onlineEnabled: true to return 'enabled'.
 * - Missing, null, or unrecognized eligibility on Ewity products fails closed as 'unknown'.
 */
export function getProductOnlineEligibility(
  product: ProductAvailabilityLike | null | undefined
): OnlineEligibilityState {
  if (!product) return 'unknown';
  if (!isEwityProduct(product)) return 'not_applicable';

  const parsed = parseExplicitBoolean(product.onlineEnabled);
  if (parsed === true) return 'enabled';
  if (parsed === false) return 'disabled';
  return 'unknown';
}

/**
 * Evaluates numeric stock vs explicit out-of-stock flag without inventing zero stock
 * when Ewity does not supply a numeric quantity.
 */
export function evaluateStockState(
  entity: {
    stock?: unknown;
    hasStockCount?: unknown;
    outOfStock?: unknown;
  },
  tracksNumericStock: boolean
): {
  stockState: StockAvailabilityState;
  numericStock: number | null;
  explicitlyOutOfStock: boolean;
} {
  const parsedOutOfStock = parseExplicitBoolean(entity.outOfStock);
  // Treat unrecognized non-null/non-undefined outOfStock values as out of stock (fail closed).
  const unrecognizedOutOfStock =
    entity.outOfStock !== undefined &&
    entity.outOfStock !== null &&
    parsedOutOfStock === null;
  const explicitlyOutOfStock = parsedOutOfStock === true || unrecognizedOutOfStock;
  const numericStock = tracksNumericStock ? toFiniteNumberOrNull(entity.stock) : null;

  if (explicitlyOutOfStock) {
    return {
      stockState: 'out_of_stock',
      numericStock,
      explicitlyOutOfStock: true,
    };
  }

  if (tracksNumericStock) {
    if (numericStock === null || numericStock <= 0) {
      return {
        stockState: 'out_of_stock',
        numericStock,
        explicitlyOutOfStock: false,
      };
    }
    return {
      stockState: 'in_stock',
      numericStock,
      explicitlyOutOfStock: false,
    };
  }

  return {
    stockState: 'unknown',
    numericStock: null,
    explicitlyOutOfStock: false,
  };
}

/**
 * Evaluates a specific variant in the context of its parent product.
 */
export function evaluateVariantAvailability(
  product: ProductAvailabilityLike | null | undefined,
  variant: VariantAvailabilityLike | null | undefined,
  requestedQty: number = 1
): EvaluatedAvailability {
  const qty = Number.isFinite(requestedQty) && requestedQty > 0 ? requestedQty : 1;
  if (!product || !variant) {
    return {
      status: 'inactive',
      onlineEligibility: 'unknown',
      stockState: 'out_of_stock',
      tracksNumericStock: false,
      numericStock: null,
      visibleOnStorefront: false,
      purchasable: false,
      reason: 'Selected variant is unavailable.',
    };
  }

  const ewity = isEwityProduct(product);
  const parentEligibility = getProductOnlineEligibility(product);

  let variantEligibility: OnlineEligibilityState = parentEligibility;
  if (ewity) {
    if (parentEligibility !== 'enabled') {
      variantEligibility = parentEligibility;
    } else if (variant.onlineEnabled !== undefined) {
      const parsedVarOnline = parseExplicitBoolean(variant.onlineEnabled);
      variantEligibility =
        parsedVarOnline === true ? 'enabled' : parsedVarOnline === false ? 'disabled' : 'unknown';
    } else if (variant.available === false) {
      variantEligibility = 'disabled';
    }
  }

  const parentActive = product.isActive !== false;
  const variantActive = variant.isActive !== false;
  const tracksNumericStock = !ewity || variant.hasStockCount === true;
  const parentOutOfStock = parseExplicitBoolean(product.outOfStock) === true ||
    (product.outOfStock !== undefined &&
      product.outOfStock !== null &&
      parseExplicitBoolean(product.outOfStock) === null);

  const stockEval = evaluateStockState(
    {
      stock: variant.stock,
      hasStockCount: variant.hasStockCount,
      outOfStock: parentOutOfStock ? true : variant.outOfStock,
    },
    tracksNumericStock
  );

  // Lifecycle inactive
  if (!parentActive || !variantActive) {
    return {
      status: 'inactive',
      onlineEligibility: variantEligibility,
      stockState: stockEval.stockState,
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: false,
      purchasable: false,
      reason: 'This item is no longer active.',
    };
  }

  // Online-platform eligibility (Ewity-synced only)
  if (variantEligibility === 'disabled') {
    return {
      status: 'online_disabled',
      onlineEligibility: 'disabled',
      stockState: stockEval.stockState,
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: false,
      purchasable: false,
      reason: 'This item is disabled for online sales.',
    };
  }

  if (variantEligibility === 'unknown') {
    return {
      status: 'eligibility_unknown',
      onlineEligibility: 'unknown',
      stockState: stockEval.stockState,
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: false,
      purchasable: false,
      reason: 'Online eligibility could not be verified for this item.',
    };
  }

  // Manual legacy safeguard: explicit isAvailable === false on non-Ewity products
  if (!ewity && product.isAvailable === false) {
    return {
      status: 'inactive',
      onlineEligibility: variantEligibility,
      stockState: stockEval.stockState,
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: false,
      purchasable: false,
      reason: 'This item is currently unavailable.',
    };
  }

  // Stock availability (online-enabled items remain visible even when out of stock)
  if (stockEval.stockState === 'out_of_stock') {
    return {
      status: 'out_of_stock',
      onlineEligibility: variantEligibility,
      stockState: 'out_of_stock',
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: true,
      purchasable: false,
      reason:
        tracksNumericStock && stockEval.numericStock !== null && stockEval.numericStock > 0
          ? `Only ${stockEval.numericStock} available.`
          : 'Currently out of stock.',
    };
  }

  if (tracksNumericStock && (stockEval.numericStock === null || stockEval.numericStock < qty)) {
    return {
      status: stockEval.numericStock === null || stockEval.numericStock <= 0 ? 'out_of_stock' : 'available',
      onlineEligibility: variantEligibility,
      stockState: stockEval.numericStock === null || stockEval.numericStock <= 0 ? 'out_of_stock' : 'in_stock',
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: true,
      purchasable: false,
      reason: `Insufficient stock (${stockEval.numericStock ?? 0} available).`,
    };
  }

  return {
    status: 'available',
    onlineEligibility: variantEligibility,
    stockState: stockEval.stockState,
    tracksNumericStock,
    numericStock: stockEval.numericStock,
    visibleOnStorefront: true,
    purchasable: true,
    reason: null,
  };
}

/**
 * Evaluates product-level visibility and purchasability across storefront,
 * admin, cart validation, and server-side checkout.
 */
export function evaluateProductAvailability(
  product: ProductAvailabilityLike | null | undefined,
  requestedQty: number = 1
): EvaluatedAvailability {
  const qty = Number.isFinite(requestedQty) && requestedQty > 0 ? requestedQty : 1;
  if (!product) {
    return {
      status: 'inactive',
      onlineEligibility: 'unknown',
      stockState: 'out_of_stock',
      tracksNumericStock: false,
      numericStock: null,
      visibleOnStorefront: false,
      purchasable: false,
      reason: 'Product is unavailable.',
    };
  }

  const ewity = isEwityProduct(product);
  const onlineEligibility = getProductOnlineEligibility(product);
  const isActive = product.isActive !== false;
  const variants = Array.isArray(product.variants) ? product.variants : [];
  const tracksNumericStock = !ewity || product.hasStockCount === true;
  const stockEval = evaluateStockState(product, tracksNumericStock);

  if (!isActive) {
    return {
      status: 'inactive',
      onlineEligibility,
      stockState: stockEval.stockState,
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: false,
      purchasable: false,
      reason: 'This product is no longer active.',
    };
  }

  if (onlineEligibility === 'disabled') {
    return {
      status: 'online_disabled',
      onlineEligibility: 'disabled',
      stockState: stockEval.stockState,
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: false,
      purchasable: false,
      reason: 'This product is disabled for online sales.',
    };
  }

  if (onlineEligibility === 'unknown') {
    return {
      status: 'eligibility_unknown',
      onlineEligibility: 'unknown',
      stockState: stockEval.stockState,
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: false,
      purchasable: false,
      reason: 'Online eligibility could not be verified for this product.',
    };
  }

  if (!ewity && product.isAvailable === false) {
    return {
      status: 'inactive',
      onlineEligibility,
      stockState: stockEval.stockState,
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: false,
      purchasable: false,
      reason: 'This product is currently unavailable.',
    };
  }

  // Explicit parent-level outOfStock always wins over positive stock or variants.
  if (stockEval.explicitlyOutOfStock) {
    return {
      status: 'out_of_stock',
      onlineEligibility,
      stockState: 'out_of_stock',
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: true,
      purchasable: false,
      reason: 'Currently out of stock.',
    };
  }

  // Multi-variant products: visible if product itself is eligible & active;
  // purchasable if at least one variant is purchasable for requestedQty.
  if (variants.length > 0) {
    const variantEvals = variants.map((v) => evaluateVariantAvailability(product, v, qty));
    const anyPurchasable = variantEvals.some((ev) => ev.purchasable);
    const anyInStock = variantEvals.some((ev) => ev.stockState === 'in_stock');
    const anyUnknownStock = variantEvals.some((ev) => ev.stockState === 'unknown');
    const resolvedStockState: StockAvailabilityState = anyInStock
      ? 'in_stock'
      : anyUnknownStock && anyPurchasable
        ? 'unknown'
        : 'out_of_stock';

    return {
      status: anyPurchasable ? 'available' : 'out_of_stock',
      onlineEligibility,
      stockState: resolvedStockState,
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: true,
      purchasable: anyPurchasable,
      reason: anyPurchasable ? null : 'Currently out of stock.',
    };
  }

  if (stockEval.stockState === 'out_of_stock') {
    return {
      status: 'out_of_stock',
      onlineEligibility,
      stockState: 'out_of_stock',
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: true,
      purchasable: false,
      reason: 'Currently out of stock.',
    };
  }

  if (tracksNumericStock && (stockEval.numericStock === null || stockEval.numericStock < qty)) {
    return {
      status: stockEval.numericStock === null || stockEval.numericStock <= 0 ? 'out_of_stock' : 'available',
      onlineEligibility,
      stockState: stockEval.numericStock === null || stockEval.numericStock <= 0 ? 'out_of_stock' : 'in_stock',
      tracksNumericStock,
      numericStock: stockEval.numericStock,
      visibleOnStorefront: true,
      purchasable: false,
      reason: `Insufficient stock (${stockEval.numericStock ?? 0} available).`,
    };
  }

  return {
    status: 'available',
    onlineEligibility,
    stockState: stockEval.stockState,
    tracksNumericStock,
    numericStock: stockEval.numericStock,
    visibleOnStorefront: true,
    purchasable: true,
    reason: null,
  };
}

export function isProductVisibleOnStorefront(
  product: ProductAvailabilityLike | null | undefined
): boolean {
  return evaluateProductAvailability(product).visibleOnStorefront;
}

export function isProductPurchasable(
  product: ProductAvailabilityLike | null | undefined,
  variant?: VariantAvailabilityLike | null,
  requestedQty: number = 1
): boolean {
  return variant
    ? evaluateVariantAvailability(product, variant, requestedQty).purchasable
    : evaluateProductAvailability(product, requestedQty).purchasable;
}
