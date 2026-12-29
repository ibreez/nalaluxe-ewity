export interface AttributeValue {
  name: string;
  hex?: string; // for color swatches
}

export interface Attribute {
  name: string; // e.g., "Color", "Size"
  values: AttributeValue[];
}

export interface Variant {
  id: string; // unique combination id
  ewityVariantId?: string | null;
  sku: string;
  barcode?: string | null;
  price?: number | null; // override base price
  stock: number;
  hasStockCount?: boolean;
  available?: boolean;
  onlineEnabled?: boolean | null;
  outOfStock?: boolean;
  isActive?: boolean;
  stockState?: 'in_stock' | 'out_of_stock' | 'unknown';
  unit?: string | null;
  taxes?: any[] | null;
  image?: string | null;
  images?: string[];
  attributes: Record<string, string>; // e.g., { "Color": "Navy", "Size": "M" }
}

export interface ProductImage {
  url: string;
  color?: string | null; // Optional: link to a specific color variant
  variantId?: string | null; // Optional: link to a specific Ewity variant ID
  source?: 'ewity' | 'custom';
}

export interface Product {
  id: string;
  name: string;
  slug?: string;
  description: string;
  price: number;
  salePrice?: number | null;
  isTrending?: boolean;
  category: string;
  images: (ProductImage | string)[];
  image?: string | null;
  imageSource?: 'ewity' | 'custom' | 'admin' | 'manual';
  ewityImages?: ProductImage[];
  ewityImageUrl?: string | null;
  createdAt?: any;
  updatedAt?: any;
  stock: number;
  hasStockCount?: boolean;
  stockState?: 'in_stock' | 'out_of_stock' | 'unknown';
  attributes?: Attribute[];
  variants?: Variant[];
  relatedProductIds?: string[];
  atelierArchive?: {
    technicalSpecs?: string;
    careInstructions?: string;
  };
  provenance?: {
    craftedIn?: string;
    delivery?: string;
    returns?: string;
    authenticity?: string;
  };
  // Ewity POS sync metadata (Phase 1)
  sku?: string | null;
  barcode?: string | null;
  brand?: string | null;
  unit?: string | null;
  taxInfo?: any | null;
  isActive?: boolean;
  onlineEnabled?: boolean | null;
  isAvailable?: boolean;
  outOfStock?: boolean;
  ewityProductId?: string | null;
  ewityLocationId?: string | null;
  syncSource?: 'ewity' | 'manual';
  lastSyncedAt?: any;
}

export interface Category {
  id: string;
  name: string;
  parentId?: string | null;
  image?: string;
  slug: string;
  description?: string;
  ewityCategoryId?: string | null;
  ewityLocationId?: string | null;
  syncSource?: 'ewity' | 'manual';
  lastSyncedAt?: any;
}

export type PaymentProviderId = 'cod' | 'bml' | 'bank_transfer';

export type OrderPaymentStatus =
  | 'pending'
  | 'initiated'
  | 'successful'
  | 'paid' // legacy alias retained for backwards compatibility
  | 'failed'
  | 'cancelled'
  | 'refunded'
  | 'partially_refunded'
  | 'awaiting_ewity_settlement';

export type EwitySettlementStatus =
  | 'not_applicable'
  | 'pending'
  | 'awaiting_ewity_settlement'
  | 'recording'
  | 'settled'
  | 'failed'
  | 'needs_manual_review';

export type BmlVerificationStatus =
  | 'not_applicable'
  | 'unverified'
  | 'pending_verification'
  | 'verified'
  | 'failed';

export type RefundStatus =
  | 'none'
  | 'review_required'
  | 'pending'
  | 'partially_refunded'
  | 'refunded'
  | 'failed';

export interface PaymentAuditEntry {
  action: string;
  previousStatus?: string | null;
  newStatus?: string | null;
  actorUid: string;
  actorEmail?: string | null;
  note?: string | null;
  metadata?: Record<string, unknown> | null;
  at: string;
}

export interface PaymentRefundRecord {
  refundId: string;
  amount: number;
  currency: string;
  reason?: string | null;
  providerReference?: string | null;
  status: 'pending' | 'completed' | 'failed';
  requestedBy: string;
  at: string;
}

export interface PaymentRecord {
  id: string;
  orderId: string;
  orderNumber: string;
  userId: string;
  userEmail?: string | null;
  provider: PaymentProviderId;
  providerReference?: string | null;
  amount: number;
  currency: string;
  status: OrderPaymentStatus;
  bmlVerificationStatus: BmlVerificationStatus;
  ewitySettlementStatus: EwitySettlementStatus;
  ewityRecorded: boolean;
  ewityBillId?: string | null;
  ewityPaymentRef?: string | null;
  ewitySettlementAttempts: number;
  ewitySettlementError?: string | null;
  refundStatus: RefundStatus;
  refundedAmount: number;
  refunds: PaymentRefundRecord[];
  collectedBy?: string | null;
  collectedAt?: string | null;
  collectionNote?: string | null;
  environment?: 'sandbox' | 'production' | null;
  idempotencyKey?: string | null;
  auditHistory: PaymentAuditEntry[];
  createdAt?: any;
  updatedAt?: any;
}

export interface PaymentMethodOption {
  id: PaymentProviderId;
  label: string;
  description: string;
  available: boolean;
  enabled: boolean;
  configured: boolean;
  environment?: 'sandbox' | 'production' | null;
  unavailableReason?: string | null;
}

export interface PaymentProviderConfigSummary {
  providerId: PaymentProviderId;
  label: string;
  enabled: boolean;
  configured: boolean;
  available: boolean;
  environment: 'sandbox' | 'production' | null;
  missingVars: string[];
  webhookConfigured: boolean;
  hasApiKey?: boolean;
  hasAppId?: boolean;
  hasMerchantId?: boolean;
  hasBaseUrl?: boolean;
  statusMessage: string;
}


export type EwityOrderSyncStatus =
  | 'not_configured'
  | 'pending'
  | 'submitting'
  | 'synced'
  | 'pending_retry'
  | 'needs_manual_review'
  | 'failed';

export type FulfilmentType = 'delivery' | 'pickup';

export interface OrderStatusEvent {
  status: string;
  ewityStatus?: string | null;
  source: 'website' | 'ewity_webhook' | 'ewity_poll' | 'admin';
  note?: string | null;
  at: string;
}

export interface EwityNotificationEntry {
  title?: string | null;
  message?: string | null;
  receivedAt: string;
}

export interface CartValidationLine {
  productId: string;
  variantId?: string | null;
  name: string;
  quantity: number;
  expectedPrice?: number | null;
  currentPrice: number;
  priceChanged: boolean;
  available: boolean;
  error?: string | null;
}

export interface CartValidationResult {
  ok: boolean;
  source: 'ewity' | 'firestore';
  ewityConfigured: boolean;
  blocking: boolean;
  subtotal: number;
  taxTotal?: number | null;
  total: number;
  errors: string[];
  lines: CartValidationLine[];
}

export interface EwitySyncCounts {
  fetched: number;
  created: number;
  updated: number;
  deactivated: number;
  categoriesCreated: number;
  failed: number;
}

export interface EwityImageSyncStats {
  productsProcessed: number;
  productsWithImagesReceived: number;
  productsImagesSaved: number;
  productsWithoutImages: number;
  productsWithInvalidUrls: number;
  imageSyncFailures: number;
  productsCustomImagesPreserved: number;
}

export interface EwitySyncLog {
  id: string;
  type: 'full' | 'incremental' | 'webhook' | 'manual';
  triggeredBy: string;
  locationId: string;
  status: 'completed' | 'partial' | 'failed';
  counts: EwitySyncCounts;
  imageStats?: EwityImageSyncStats;
  errors: string[];
  startedAt: string;
  completedAt: string;
}

export interface EwityDashboardState {
  config: {
    configured: boolean;
    webhookConfigured: boolean;
    baseUrl: string;
    hasToken: boolean;
    hasOnlineLocationId: boolean;
    onlineLocationId: string | null;
    hasWebhookSecret: boolean;
    syncIntervalMinutes: number;
    schedulerEnabled: boolean;
    missingVars: string[];
    selectedLocationId: string | null;
    selectedLocationName: string | null;
  };
  status: {
    isRunning: boolean;
    lastSyncStatus: 'completed' | 'partial' | 'failed' | null;
    lastSuccessAt: string | null;
    lastError: string | null;
    lastCounts: EwitySyncCounts | null;
    lastImageStats?: EwityImageSyncStats | null;
    nextScheduledSyncAt: string | null;
    totalSyncedProducts: number;
    failedSyncCount: number;
  };
  logs: EwitySyncLog[];
  iamError: string | null;
}

export type EwityCatalogueSyncJobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled';

export interface EwitySyncFailureRecord {
  ewityProductId: string;
  productName: string | null;
  batchIndex: number;
  error: string;
  attempts: number;
  failedAt: string;
}

export interface EwityCatalogueSyncPreview {
  locationId: string;
  locationName: string | null;
  storeName: string | null;
  expectedTotalProducts: number;
  completenessMode: 'full_catalogue' | 'paginated' | 'unvalidated';
  fullCatalogueValidated: boolean;
  validationWarning: string | null;
  batchSize: number;
  estimatedBatches: number;
  maxDeactivationRatio: number;
  dispatchConfigured: boolean;
  missingDispatchVars: string[];
  activeJobId: string | null;
  activeJobStatus: EwityCatalogueSyncJobStatus | null;
}

export interface EwityCatalogueSyncJob {
  jobId: string;
  locationId: string;
  locationName: string | null;
  storeName: string | null;
  status: EwityCatalogueSyncJobStatus;
  totalProducts: number;
  expectedProductCount: number;
  processedProducts: number;
  syncedProducts: number;
  createdProducts: number;
  updatedProducts: number;
  failedProducts: number;
  remainingProducts: number;
  deactivatedProducts: number;
  categoriesCreated: number;
  progressPercentage: number;
  currentBatch: number;
  totalBatches: number;
  batchSize: number;
  imageStats?: EwityImageSyncStats;
  completenessMode: 'full_catalogue' | 'paginated' | 'unvalidated';
  fullCatalogueValidated: boolean;
  catalogueValidationWarning: string | null;
  deactivationBlockedReason: string | null;
  cancelRequested: boolean;
  retryFailedOnly: boolean;
  runGeneration: number;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  lastError: string | null;
  triggeredBy: string;
  triggeredByEmail: string | null;
  durationMs?: number | null;
  stalled?: boolean;
  canResume?: boolean;
  canCancel?: boolean;
  canRetryFailed?: boolean;
  failures?: EwitySyncFailureRecord[];
}
