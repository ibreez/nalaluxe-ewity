export type PaymentProviderId = 'cod' | 'bml' | 'bank_transfer';

export type PaymentStatus =
  | 'pending'
  | 'initiated'
  | 'successful'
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

export interface PaymentProviderConfigStatus {
  providerId: PaymentProviderId;
  label: string;
  configured: boolean;
  enabled: boolean;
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

export interface InitiatePaymentInput {
  paymentId: string;
  orderId: string;
  orderNumber: string;
  userId: string;
  userEmail: string | null;
  amount: number;
  currency: string;
  returnUrl?: string | null;
  cancelUrl?: string | null;
  idempotencyKey?: string | null;
}

export interface InitiatePaymentResult {
  paymentId: string;
  provider: PaymentProviderId;
  status: PaymentStatus;
  providerReference: string | null;
  redirectUrl: string | null;
  instructions: string;
  environment: 'sandbox' | 'production' | null;
}

export interface VerifyPaymentInput {
  paymentId: string;
  orderId: string;
  orderNumber: string;
  expectedAmount: number;
  expectedCurrency: string;
  providerReference?: string | null;
  payload?: Record<string, unknown> | null;
}

export interface VerifyPaymentResult {
  verified: boolean;
  status: PaymentStatus;
  bmlVerificationStatus: BmlVerificationStatus;
  providerReference: string | null;
  amount: number | null;
  currency: string | null;
  error?: string | null;
}

export interface GetPaymentStatusInput {
  paymentId: string;
  orderId: string;
  providerReference?: string | null;
  currentStatus: PaymentStatus;
}

export interface GetPaymentStatusResult {
  status: PaymentStatus;
  providerReference: string | null;
  bmlVerificationStatus: BmlVerificationStatus;
  rawStatus?: string | null;
}

export interface HandleWebhookInput {
  rawBody: Buffer;
  headers: Record<string, string | undefined>;
  payload: Record<string, unknown>;
}

export interface HandleWebhookResult {
  handled: boolean;
  eventType: string;
  deliveryId: string | null;
  providerReference: string | null;
  orderReference: string | null;
  status: PaymentStatus | null;
  amount: number | null;
  currency: string | null;
  message?: string;
}

export interface RefundPaymentInput {
  paymentId: string;
  orderId: string;
  providerReference: string | null;
  amount: number;
  currency: string;
  reason?: string | null;
  requestedBy: string;
}

export interface RefundPaymentResult {
  refundId: string;
  status: 'pending' | 'completed' | 'failed';
  providerReference: string | null;
  amount: number;
  currency: string;
  message?: string;
}

export class PaymentConfigError extends Error {
  code: string;
  missingVars: string[];
  status: number;
  constructor(message: string, code = 'PAYMENT_NOT_CONFIGURED', missingVars: string[] = [], status = 503) {
    super(message);
    this.name = 'PaymentConfigError';
    this.code = code;
    this.missingVars = missingVars;
    this.status = status;
  }
}

export class PaymentValidationError extends Error {
  code: string;
  status: number;
  constructor(message: string, code = 'PAYMENT_VALIDATION_ERROR', status = 400) {
    super(message);
    this.name = 'PaymentValidationError';
    this.code = code;
    this.status = status;
  }
}

export class PaymentUnsupportedError extends Error {
  code: string;
  status: number;
  constructor(message: string, code = 'PAYMENT_OPERATION_UNSUPPORTED', status = 501) {
    super(message);
    this.name = 'PaymentUnsupportedError';
    this.code = code;
    this.status = status;
  }
}

export class PaymentSignatureError extends Error {
  code = 'INVALID_WEBHOOK_SIGNATURE';
  status = 401;
  constructor(message = 'Invalid payment webhook signature.') {
    super(message);
    this.name = 'PaymentSignatureError';
  }
}

/**
 * Common provider interface so COD, Bank Transfer, BML, and future gateways
 * can be swapped or added without modifying checkout or order fulfillment logic.
 */
export interface PaymentProvider {
  readonly id: PaymentProviderId;
  readonly label: string;
  readonly description: string;
  isConfigured(): boolean;
  getConfigStatus(enabledOverride?: boolean): PaymentProviderConfigStatus;
  initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentResult>;
  verifyPayment(input: VerifyPaymentInput): Promise<VerifyPaymentResult>;
  getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusResult>;
  handleWebhook(input: HandleWebhookInput): Promise<HandleWebhookResult>;
  refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult>;
}
