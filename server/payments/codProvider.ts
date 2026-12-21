import {
  GetPaymentStatusInput,
  GetPaymentStatusResult,
  HandleWebhookInput,
  HandleWebhookResult,
  InitiatePaymentInput,
  InitiatePaymentResult,
  PaymentProvider,
  PaymentProviderConfigStatus,
  PaymentUnsupportedError,
  RefundPaymentInput,
  RefundPaymentResult,
  VerifyPaymentInput,
  VerifyPaymentResult,
} from './types.js';

/**
 * Cash on Delivery (COD) payment provider.
 * - Orders always begin with paymentStatus = 'pending' (unpaid).
 * - Never marks COD as paid automatically.
 * - Collection is confirmed explicitly via admin reconciliation (`reconcileCodPaymentCollection`).
 */
export class CodPaymentProvider implements PaymentProvider {
  readonly id = 'cod' as const;
  readonly label = 'Cash on Delivery';
  readonly description = 'Pay in cash when your order is delivered or picked up at the store.';

  isConfigured(): boolean {
    return true;
  }

  getConfigStatus(enabledOverride?: boolean): PaymentProviderConfigStatus {
    const enabled = enabledOverride !== undefined ? enabledOverride : true;
    return {
      providerId: this.id,
      label: this.label,
      configured: true,
      enabled,
      available: enabled,
      environment: null,
      missingVars: [],
      webhookConfigured: false,
      statusMessage: enabled
        ? 'Active — orders remain unpaid until cash collection is reconciled by staff.'
        : 'Disabled by administrator.',
    };
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentResult> {
    return {
      paymentId: input.paymentId,
      provider: this.id,
      status: 'pending',
      providerReference: `COD-${input.orderNumber}`,
      redirectUrl: null,
      instructions:
        'Please prepare MVR ' +
        input.amount.toFixed(2) +
        ' in cash upon delivery or store pickup. Your payment remains pending until collected.',
      environment: null,
    };
  }

  async verifyPayment(input: VerifyPaymentInput): Promise<VerifyPaymentResult> {
    // COD cannot be verified automatically by a customer request or redirect.
    // Only explicit admin collection reconciliation can mark a COD payment successful.
    return {
      verified: false,
      status: 'pending',
      bmlVerificationStatus: 'not_applicable',
      providerReference: input.providerReference || `COD-${input.orderNumber}`,
      amount: input.expectedAmount,
      currency: input.expectedCurrency,
      error: 'Cash on Delivery payments must be confirmed through admin collection reconciliation.',
    };
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusResult> {
    return {
      status: input.currentStatus,
      providerReference: input.providerReference || null,
      bmlVerificationStatus: 'not_applicable',
      rawStatus: input.currentStatus,
    };
  }

  async handleWebhook(_input: HandleWebhookInput): Promise<HandleWebhookResult> {
    throw new PaymentUnsupportedError(
      'Cash on Delivery does not support inbound payment webhooks.',
      'COD_WEBHOOK_UNSUPPORTED',
      400
    );
  }

  async refundPayment(_input: RefundPaymentInput): Promise<RefundPaymentResult> {
    throw new PaymentUnsupportedError(
      'Cash on Delivery refunds must be handled offline and recorded manually.',
      'COD_GATEWAY_REFUND_UNSUPPORTED',
      400
    );
  }
}

export const codPaymentProvider = new CodPaymentProvider();
