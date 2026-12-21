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
 * Adapter preserving the existing manual bank transfer + receipt upload workflow.
 * Does not disrupt existing checkout or verification behavior.
 */
export class BankTransferPaymentProvider implements PaymentProvider {
  readonly id = 'bank_transfer' as const;
  readonly label = 'Bank Transfer';
  readonly description = 'Transfer funds directly and upload your transfer slip for verification.';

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
        ? 'Active — uses existing receipt upload verification workflow.'
        : 'Disabled by administrator.',
    };
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentResult> {
    return {
      paymentId: input.paymentId,
      provider: this.id,
      status: 'pending',
      providerReference: `BT-${input.orderNumber}`,
      redirectUrl: null,
      instructions:
        'Your bank transfer receipt has been attached and is awaiting manual confirmation.',
      environment: null,
    };
  }

  async verifyPayment(input: VerifyPaymentInput): Promise<VerifyPaymentResult> {
    return {
      verified: false,
      status: 'pending',
      bmlVerificationStatus: 'not_applicable',
      providerReference: input.providerReference || `BT-${input.orderNumber}`,
      amount: input.expectedAmount,
      currency: input.expectedCurrency,
      error: 'Bank transfer receipts require staff verification before settlement.',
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
      'Manual bank transfers do not support automated webhooks.',
      'BANK_TRANSFER_WEBHOOK_UNSUPPORTED',
      400
    );
  }

  async refundPayment(_input: RefundPaymentInput): Promise<RefundPaymentResult> {
    throw new PaymentUnsupportedError(
      'Bank transfer refunds must be processed manually outside the website.',
      'BANK_TRANSFER_GATEWAY_REFUND_UNSUPPORTED',
      400
    );
  }
}

export const bankTransferPaymentProvider = new BankTransferPaymentProvider();
