import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '../firebaseAdmin.js';

export type ReconciliationType =
  | 'cod_collection'
  | 'ewity_settlement'
  | 'refund_review'
  | 'discrepancy_check'
  | 'bml_verification';

export type ReconciliationStatus =
  | 'matched'
  | 'pending'
  | 'mismatch'
  | 'failed'
  | 'review_required';

export interface RecordReconciliationInput {
  orderId: string;
  orderNumber: string;
  paymentId: string;
  provider: 'cod' | 'bml' | 'bank_transfer';
  type: ReconciliationType;
  expectedAmount: number;
  actualAmount?: number | null;
  currency?: string;
  status: ReconciliationStatus;
  ewityOrderId?: string | null;
  ewityBillId?: string | null;
  reference?: string | null;
  actorUid: string;
  actorEmail?: string | null;
  note?: string | null;
}

/**
 * Appends an immutable record to `payment_reconciliations`.
 * Never throws to caller when used as a secondary audit trail after a committed payment state change.
 */
export async function recordPaymentReconciliation(
  input: RecordReconciliationInput
): Promise<string | null> {
  try {
    const ref = await adminDb.collection('payment_reconciliations').add({
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      paymentId: input.paymentId,
      provider: input.provider,
      type: input.type,
      expectedAmount: Number(input.expectedAmount.toFixed(2)),
      actualAmount:
        typeof input.actualAmount === 'number' && Number.isFinite(input.actualAmount)
          ? Number(input.actualAmount.toFixed(2))
          : null,
      currency: (input.currency || 'MVR').toUpperCase(),
      status: input.status,
      ewityOrderId: input.ewityOrderId || null,
      ewityBillId: input.ewityBillId || null,
      reference: input.reference ? input.reference.trim().slice(0, 120) : null,
      actorUid: input.actorUid,
      actorEmail: input.actorEmail || null,
      note: input.note ? input.note.trim().slice(0, 500) : null,
      createdAt: FieldValue.serverTimestamp(),
    });
    return ref.id;
  } catch (err) {
    console.warn('[ReconciliationService] Failed to record reconciliation entry:', err);
    return null;
  }
}
