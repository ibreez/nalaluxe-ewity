import crypto from 'crypto';
import { FieldValue, Transaction } from 'firebase-admin/firestore';
import { adminDb } from '../firebaseAdmin.js';

export type UniqueConstraintScope =
  | 'order_idempotency'
  | 'ewity_product'
  | 'ewity_category'
  | 'ewity_order'
  | 'payment_ref';

export class UniqueConstraintError extends Error {
  code = 'UNIQUE_CONSTRAINT_VIOLATION';
  status = 409;
  scope: UniqueConstraintScope;
  value: string;
  existingTargetId: string;

  constructor(
    scope: UniqueConstraintScope,
    value: string,
    existingTargetId: string
  ) {
    super(
      `Duplicate ${scope} value "${value}" already mapped to ${existingTargetId}.`
    );
    this.name = 'UniqueConstraintError';
    this.scope = scope;
    this.value = value;
    this.existingTargetId = existingTargetId;
  }
}

export function buildConstraintDocId(
  scope: UniqueConstraintScope,
  rawValue: string
): string {
  const normalized = rawValue.trim().toLowerCase();
  const digest = crypto.createHash('sha256').update(`${scope}:${normalized}`).digest('hex');
  return `${scope}__${digest.slice(0, 40)}`;
}

export function getConstraintRef(scope: UniqueConstraintScope, rawValue: string) {
  return adminDb
    .collection('unique_constraints')
    .doc(buildConstraintDocId(scope, rawValue));
}

/**
 * Checks and claims a unique key atomically inside an existing Firestore Transaction.
 * - If unclaimed: reserves it for (targetCollection, targetId).
 * - If already claimed by the same (targetCollection, targetId): idempotent no-op.
 * - If claimed by a DIFFERENT document: returns `{ claimed: false, existingTargetId }`.
 *
 * NOTE: Caller must invoke `readUniqueConstraintInTx` BEFORE any writes in the transaction.
 */
export async function readUniqueConstraintInTx(
  tx: Transaction,
  scope: UniqueConstraintScope,
  rawValue: string
): Promise<{ exists: boolean; targetCollection: string | null; targetId: string | null }> {
  const ref = getConstraintRef(scope, rawValue);
  const snap = await tx.get(ref);
  if (!snap.exists) {
    return { exists: false, targetCollection: null, targetId: null };
  }
  const d = snap.data() || {};
  return {
    exists: true,
    targetCollection: typeof d.targetCollection === 'string' ? d.targetCollection : null,
    targetId: typeof d.targetId === 'string' ? d.targetId : null,
  };
}

export function writeUniqueConstraintInTx(
  tx: Transaction,
  params: {
    scope: UniqueConstraintScope;
    value: string;
    targetCollection: string;
    targetId: string;
  }
) {
  const ref = getConstraintRef(params.scope, params.value);
  tx.set(ref, {
    scope: params.scope,
    value: params.value.trim(),
    targetCollection: params.targetCollection,
    targetId: params.targetId,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
}

/**
 * Standalone transactional claim helper for external IDs (products, categories, orders, payment refs).
 * Returns the canonical targetId (existing or newly claimed).
 */
export async function claimOrGetUniqueConstraint(params: {
  scope: UniqueConstraintScope;
  value: string;
  targetCollection: string;
  targetId: string;
  allowExistingConflict?: boolean;
}): Promise<{ claimed: boolean; targetId: string; existingTargetId: string | null }> {
  const cleanVal = params.value.trim();
  if (!cleanVal) {
    throw new Error(`Cannot register empty unique constraint for scope ${params.scope}.`);
  }

  return adminDb.runTransaction(async (tx) => {
    const existing = await readUniqueConstraintInTx(tx, params.scope, cleanVal);
    if (existing.exists && existing.targetId) {
      if (existing.targetId === params.targetId) {
        return { claimed: true, targetId: params.targetId, existingTargetId: existing.targetId };
      }
      if (params.allowExistingConflict) {
        return { claimed: false, targetId: existing.targetId, existingTargetId: existing.targetId };
      }
      throw new UniqueConstraintError(params.scope, cleanVal, existing.targetId);
    }

    writeUniqueConstraintInTx(tx, {
      scope: params.scope,
      value: cleanVal,
      targetCollection: params.targetCollection,
      targetId: params.targetId,
    });
    return { claimed: true, targetId: params.targetId, existingTargetId: null };
  });
}

export async function releaseUniqueConstraint(
  scope: UniqueConstraintScope,
  rawValue: string
): Promise<void> {
  if (!rawValue || !rawValue.trim()) return;
  await getConstraintRef(scope, rawValue).delete().catch(() => {});
}
