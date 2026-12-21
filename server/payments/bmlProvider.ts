import crypto from 'crypto';
import { safeEqual } from '../validation.js';
import {
  GetPaymentStatusInput,
  GetPaymentStatusResult,
  HandleWebhookInput,
  HandleWebhookResult,
  InitiatePaymentInput,
  InitiatePaymentResult,
  PaymentConfigError,
  PaymentProvider,
  PaymentProviderConfigStatus,
  PaymentSignatureError,
  PaymentUnsupportedError,
  PaymentValidationError,
  RefundPaymentInput,
  RefundPaymentResult,
  VerifyPaymentInput,
  VerifyPaymentResult,
} from './types.js';

export interface BmlEnvConfig {
  enabledByEnv: boolean;
  environment: 'sandbox' | 'production';
  baseUrl: string;
  apiKey: string;
  appId: string;
  merchantId: string;
  webhookSecret: string;
  missingVars: string[];
}

/**
 * Reads BML configuration strictly from server-side environment variables.
 * Supports separate sandbox and production URLs without inventing official BML endpoints.
 */
export function getBmlEnvConfig(): BmlEnvConfig {
  const rawEnv = (process.env.BML_ENVIRONMENT || 'sandbox').trim().toLowerCase();
  const environment: 'sandbox' | 'production' =
    rawEnv === 'production' ? 'production' : 'sandbox';

  const envSpecificUrl =
    environment === 'production'
      ? (process.env.BML_PRODUCTION_API_BASE_URL || '').trim()
      : (process.env.BML_SANDBOX_API_BASE_URL || '').trim();

  const baseUrl = (envSpecificUrl || (process.env.BML_API_BASE_URL || '').trim()).replace(
    /\/+$/,
    ''
  );
  const apiKey = (process.env.BML_API_KEY || '').trim();
  const appId = (process.env.BML_APP_ID || '').trim();
  const merchantId = (process.env.BML_MERCHANT_ID || '').trim();
  const webhookSecret = (process.env.BML_WEBHOOK_SECRET || '').trim();
  const enabledByEnv = (process.env.BML_ENABLED || '').trim().toLowerCase() === 'true';

  const missingVars: string[] = [];
  if (!baseUrl) {
    missingVars.push(
      environment === 'production' ? 'BML_PRODUCTION_API_BASE_URL' : 'BML_SANDBOX_API_BASE_URL'
    );
  }
  if (!apiKey) missingVars.push('BML_API_KEY');
  if (!appId) missingVars.push('BML_APP_ID');
  if (!merchantId) missingVars.push('BML_MERCHANT_ID');
  if (!webhookSecret) missingVars.push('BML_WEBHOOK_SECRET');

  return {
    enabledByEnv,
    environment,
    baseUrl,
    apiKey,
    appId,
    merchantId,
    webhookSecret,
    missingVars,
  };
}

/**
 * Constant-time HMAC-SHA256 verification helper for BML webhooks once the
 * official header name, digest format, and signing scheme are confirmed from BML docs.
 */
export function verifyBmlHmacSignature(
  rawBody: Buffer,
  providedSignature: string | undefined,
  secret: string
): { ok: boolean; reason?: string } {
  if (!secret) {
    return { ok: false, reason: 'BML webhook secret is not configured.' };
  }
  if (!providedSignature || !providedSignature.trim()) {
    return { ok: false, reason: 'Missing BML webhook signature header.' };
  }
  const normalized = providedSignature.trim().replace(/^sha256=/i, '');
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  if (!safeEqual(normalized.toLowerCase(), expectedHex.toLowerCase())) {
    return { ok: false, reason: 'BML webhook signature mismatch.' };
  }
  return { ok: true };
}

/**
 * Authoritative validation guard comparing gateway-returned values against our
 * stored Firestore order/payment record. Never trusts client redirects.
 */
export function validateBmlTransactionMatch(params: {
  expectedOrderRef: string;
  actualOrderRef: string | null | undefined;
  expectedAmount: number;
  actualAmount: number | null | undefined;
  expectedCurrency: string;
  actualCurrency: string | null | undefined;
}): { ok: boolean; reason?: string } {
  const expRef = params.expectedOrderRef.trim();
  const actRef = (params.actualOrderRef || '').trim();
  if (!actRef || expRef !== actRef) {
    return {
      ok: false,
      reason: `Order reference mismatch (expected ${expRef}, received ${actRef || 'empty'}).`,
    };
  }

  if (
    typeof params.actualAmount !== 'number' ||
    !Number.isFinite(params.actualAmount) ||
    Math.abs(params.actualAmount - params.expectedAmount) > 0.01
  ) {
    return {
      ok: false,
      reason: `Payment amount mismatch (expected ${params.expectedAmount.toFixed(2)}, received ${String(params.actualAmount)}).`,
    };
  }

  const expCur = params.expectedCurrency.trim().toUpperCase();
  const actCur = (params.actualCurrency || '').trim().toUpperCase();
  if (!actCur || expCur !== actCur) {
    return {
      ok: false,
      reason: `Currency mismatch (expected ${expCur}, received ${actCur || 'empty'}).`,
    };
  }

  return { ok: true };
}

/**
 * Bank of Maldives (BML) Payment Gateway provider.
 *
 * IMPORTANT:
 * Official BML merchant API documentation and credentials are NOT yet supplied.
 * - ZERO BML endpoints are invented.
 * - ZERO API request/response schemas are fabricated.
 * - ZERO live payment successes are simulated.
 * - Never exposes credentials to the frontend.
 *
 * Once official BML merchant docs and sandbox credentials are provided, plug in the
 * exact API calls inside initiatePayment, verifyPayment, getPaymentStatus, handleWebhook,
 * and refundPayment (if supported by BML).
 */
export class BmlPaymentProvider implements PaymentProvider {
  readonly id = 'bml' as const;
  readonly label = 'Bank of Maldives (BML)';
  readonly description = 'Pay securely with your Bank of Maldives card or digital wallet.';

  isConfigured(): boolean {
    return getBmlEnvConfig().missingVars.length === 0;
  }

  getConfigStatus(enabledOverride?: boolean): PaymentProviderConfigStatus {
    const cfg = getBmlEnvConfig();
    const configured = cfg.missingVars.length === 0;
    const enabled = enabledOverride !== undefined ? enabledOverride : cfg.enabledByEnv;
    // BML is NEVER exposed as active unless official credentials are present AND enabled.
    const available = false; // Flipped true only after official BML adapter endpoints are wired AND configured && enabled.

    let statusMessage: string;
    if (!configured) {
      statusMessage = `Awaiting official BML merchant documentation & credentials (${cfg.missingVars.join(', ')}).`;
    } else if (!enabled) {
      statusMessage = 'Credentials detected, but BML gateway is disabled in configuration.';
    } else {
      statusMessage =
        'Environment variables present, awaiting official BML API adapter implementation (endpoints/signing spec not yet supplied).';
    }

    return {
      providerId: this.id,
      label: this.label,
      configured,
      enabled,
      available,
      environment: cfg.environment,
      missingVars: cfg.missingVars,
      webhookConfigured: cfg.webhookSecret.length > 0,
      hasApiKey: cfg.apiKey.length > 0,
      hasAppId: cfg.appId.length > 0,
      hasMerchantId: cfg.merchantId.length > 0,
      hasBaseUrl: cfg.baseUrl.length > 0,
      statusMessage,
    };
  }

  private assertReady(): BmlEnvConfig {
    const cfg = getBmlEnvConfig();
    if (cfg.missingVars.length > 0) {
      throw new PaymentConfigError(
        `BML payment gateway is not configured. Missing environment variable(s): ${cfg.missingVars.join(', ')}.`,
        'BML_NOT_CONFIGURED',
        cfg.missingVars,
        503
      );
    }
    if (!cfg.enabledByEnv) {
      throw new PaymentConfigError(
        'BML payment gateway is currently disabled.',
        'BML_DISABLED',
        [],
        503
      );
    }
    throw new PaymentUnsupportedError(
      'BML gateway API endpoints and request/response specifications have not been supplied yet. Supply official BML merchant API documentation to activate live transactions.',
      'BML_SPEC_REQUIRED',
      501
    );
  }

  async initiatePayment(_input: InitiatePaymentInput): Promise<InitiatePaymentResult> {
    this.assertReady();
    throw new PaymentConfigError('BML payment initiation is unavailable.', 'BML_NOT_CONFIGURED');
  }

  async verifyPayment(_input: VerifyPaymentInput): Promise<VerifyPaymentResult> {
    this.assertReady();
    throw new PaymentConfigError('BML payment verification is unavailable.', 'BML_NOT_CONFIGURED');
  }

  async getPaymentStatus(_input: GetPaymentStatusInput): Promise<GetPaymentStatusResult> {
    this.assertReady();
    throw new PaymentConfigError('BML payment status lookup is unavailable.', 'BML_NOT_CONFIGURED');
  }

  async handleWebhook(input: HandleWebhookInput): Promise<HandleWebhookResult> {
    const cfg = getBmlEnvConfig();
    if (!cfg.webhookSecret) {
      throw new PaymentConfigError(
        'BML webhook endpoint is not configured yet (BML_WEBHOOK_SECRET missing).',
        'BML_WEBHOOK_NOT_CONFIGURED',
        ['BML_WEBHOOK_SECRET'],
        503
      );
    }

    const sigHeader =
      input.headers['x-bml-signature'] ||
      input.headers['x-signature'] ||
      undefined;
    const verification = verifyBmlHmacSignature(
      input.rawBody,
      sigHeader,
      cfg.webhookSecret
    );
    if (!verification.ok) {
      throw new PaymentSignatureError(verification.reason);
    }

    throw new PaymentValidationError(
      'Official BML webhook payload schema has not been supplied yet; event was rejected safely without updating payment state.',
      'BML_WEBHOOK_SPEC_REQUIRED',
      501
    );
  }

  async refundPayment(_input: RefundPaymentInput): Promise<RefundPaymentResult> {
    this.assertReady();
    throw new PaymentUnsupportedError(
      'BML refunds are unavailable until official BML refund API specifications are supplied.',
      'BML_REFUND_SPEC_REQUIRED',
      501
    );
  }
}

export const bmlPaymentProvider = new BmlPaymentProvider();
