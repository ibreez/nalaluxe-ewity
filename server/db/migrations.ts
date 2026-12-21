import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '../firebaseAdmin.js';
import { claimOrGetUniqueConstraint } from './uniqueConstraints.js';

export interface MigrationDefinition {
  version: string;
  name: string;
  description: string;
  run: (dryRun: boolean) => Promise<Record<string, number | string>>;
}

export interface MigrationRunResult {
  dryRun: boolean;
  applied: Array<{ version: string; name: string; stats: Record<string, number | string> }>;
  skipped: string[];
  failed: Array<{ version: string; error: string }>;
}

const MIGRATIONS_COLLECTION = 'schema_migrations';

/**
 * Backward-compatible, idempotent Firestore migrations.
 * - Never deletes existing products, categories, customers, orders, or payments.
 * - Never overwrites custom website data or marks unpaid COD orders as paid.
 * - Safe to re-run and supports dryRun preview.
 */
export const PHASE4_MIGRATIONS: MigrationDefinition[] = [
  {
    version: '001_phase4_product_category_ewity_fields',
    name: 'Normalize Ewity product/category mapping fields & register unique constraints',
    description:
      'Backfills missing syncSource, isActive, isAvailable, ewityProductId/ewityCategoryId fields on existing products & categories and indexes non-null Ewity IDs in unique_constraints.',
    async run(dryRun: boolean) {
      let productsChecked = 0;
      let productsUpdated = 0;
      let productConstraints = 0;
      let productConflicts = 0;
      let categoriesChecked = 0;
      let categoriesUpdated = 0;
      let categoryConstraints = 0;
      let categoryConflicts = 0;

      const prodSnap = await adminDb.collection('products').get();
      for (const doc of prodSnap.docs) {
        productsChecked += 1;
        const d = doc.data() || {};
        const patch: Record<string, unknown> = {};
        if (d.syncSource === undefined) patch.syncSource = d.ewityProductId ? 'ewity' : 'manual';
        if (d.isActive === undefined) patch.isActive = true;
        if (d.isAvailable === undefined) patch.isAvailable = d.isActive !== false && d.outOfStock !== true;
        if (d.ewityProductId === undefined) patch.ewityProductId = null;

        if (Object.keys(patch).length > 0) {
          productsUpdated += 1;
          if (!dryRun) {
            await doc.ref.set({ ...patch, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
          }
        }

        const ewityProdId =
          typeof d.ewityProductId === 'string' && d.ewityProductId.trim()
            ? d.ewityProductId.trim()
            : null;
        if (ewityProdId) {
          productConstraints += 1;
          if (!dryRun) {
            const res = await claimOrGetUniqueConstraint({
              scope: 'ewity_product',
              value: ewityProdId,
              targetCollection: 'products',
              targetId: doc.id,
              allowExistingConflict: true,
            });
            if (!res.claimed) productConflicts += 1;
          }
        }
      }

      const catSnap = await adminDb.collection('categories').get();
      for (const doc of catSnap.docs) {
        categoriesChecked += 1;
        const d = doc.data() || {};
        const patch: Record<string, unknown> = {};
        if (d.syncSource === undefined) patch.syncSource = d.ewityCategoryId ? 'ewity' : 'manual';
        if (d.ewityCategoryId === undefined) patch.ewityCategoryId = null;

        if (Object.keys(patch).length > 0) {
          categoriesUpdated += 1;
          if (!dryRun) {
            await doc.ref.set({ ...patch, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
          }
        }

        const ewityCatId =
          typeof d.ewityCategoryId === 'string' && d.ewityCategoryId.trim()
            ? d.ewityCategoryId.trim()
            : null;
        if (ewityCatId) {
          categoryConstraints += 1;
          if (!dryRun) {
            const res = await claimOrGetUniqueConstraint({
              scope: 'ewity_category',
              value: ewityCatId,
              targetCollection: 'categories',
              targetId: doc.id,
              allowExistingConflict: true,
            });
            if (!res.claimed) categoryConflicts += 1;
          }
        }
      }

      return {
        productsChecked,
        productsUpdated,
        productConstraints,
        productConflicts,
        categoriesChecked,
        categoriesUpdated,
        categoryConstraints,
        categoryConflicts,
      };
    },
  },
  {
    version: '002_phase4_order_payment_backfill',
    name: 'Backfill Phase 3/4 order fields, missing payment records, and order unique constraints',
    description:
      'Adds missing orderNumber, currency, fulfilmentType, ewitySyncStatus, ewitySettlementStatus, refundStatus, and linked payments/pay_{orderId} docs for legacy orders while preserving existing payment statuses.',
    async run(dryRun: boolean) {
      let ordersChecked = 0;
      let ordersUpdated = 0;
      let paymentsBackfilled = 0;
      let orderConstraints = 0;
      let orderConflicts = 0;

      const ordersSnap = await adminDb.collection('orders').get();
      for (const doc of ordersSnap.docs) {
        ordersChecked += 1;
        const d = doc.data() || {};
        const orderNumber =
          typeof d.orderNumber === 'string' && d.orderNumber.trim()
            ? d.orderNumber.trim()
            : `NL-${doc.id.slice(-6).toUpperCase()}`;
        const paymentId =
          typeof d.paymentId === 'string' && d.paymentId.trim()
            ? d.paymentId.trim()
            : `pay_${doc.id}`;
        const provider =
          d.paymentMethod === 'bank_transfer' || d.paymentMethod === 'bml'
            ? d.paymentMethod
            : 'cod';
        const status =
          typeof d.paymentStatus === 'string' && d.paymentStatus.trim()
            ? d.paymentStatus.trim()
            : 'pending';
        const defaultSettlement =
          provider === 'bank_transfer' ? 'not_applicable' : status === 'cancelled' ? 'not_applicable' : 'pending';

        const patch: Record<string, unknown> = {};
        if (!d.orderNumber) patch.orderNumber = orderNumber;
        if (!d.currency) patch.currency = 'MVR';
        if (!d.fulfilmentType) patch.fulfilmentType = 'delivery';
        if (!d.ewitySyncStatus) patch.ewitySyncStatus = d.ewityOrderId ? 'synced' : 'not_configured';
        if (!d.ewitySettlementStatus) patch.ewitySettlementStatus = defaultSettlement;
        if (!d.refundStatus) patch.refundStatus = 'none';
        if (!d.paymentId) patch.paymentId = paymentId;

        if (Object.keys(patch).length > 0) {
          ordersUpdated += 1;
          if (!dryRun) {
            await doc.ref.set({ ...patch, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
          }
        }

        const payRef = adminDb.collection('payments').doc(paymentId);
        const paySnap = await payRef.get();
        if (!paySnap.exists) {
          paymentsBackfilled += 1;
          if (!dryRun) {
            await payRef.set({
              orderId: doc.id,
              orderNumber,
              userId: d.userId || 'unknown',
              userEmail: d.userEmail || null,
              provider,
              providerReference: d.paymentReference || `${provider.toUpperCase()}-${orderNumber}`,
              amount: Number(d.total || 0),
              currency: String(d.currency || 'MVR').toUpperCase(),
              status,
              bmlVerificationStatus: provider === 'bml' ? 'unverified' : 'not_applicable',
              ewitySettlementStatus: String(d.ewitySettlementStatus || defaultSettlement),
              ewityRecorded: false,
              ewityBillId: d.ewityBillId || null,
              ewityPaymentRef: null,
              ewitySettlementAttempts: 0,
              ewitySettlementError: null,
              refundStatus: String(d.refundStatus || 'none'),
              refundedAmount: 0,
              refunds: [],
              auditHistory: [
                {
                  action: 'migration.payment_backfilled',
                  previousStatus: null,
                  newStatus: status,
                  actorUid: 'schema_migration_002',
                  note: 'Backfilled payment record from legacy order without altering payment status.',
                  at: new Date().toISOString(),
                },
              ],
              createdAt: d.createdAt || FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
        }

        if (typeof d.idempotencyKey === 'string' && d.idempotencyKey.trim()) {
          orderConstraints += 1;
          if (!dryRun) {
            const res = await claimOrGetUniqueConstraint({
              scope: 'order_idempotency',
              value: d.idempotencyKey.trim(),
              targetCollection: 'orders',
              targetId: doc.id,
              allowExistingConflict: true,
            });
            if (!res.claimed) orderConflicts += 1;
          }
        }

        if (typeof d.ewityOrderId === 'string' && d.ewityOrderId.trim()) {
          orderConstraints += 1;
          if (!dryRun) {
            const res = await claimOrGetUniqueConstraint({
              scope: 'ewity_order',
              value: d.ewityOrderId.trim(),
              targetCollection: 'orders',
              targetId: doc.id,
              allowExistingConflict: true,
            });
            if (!res.claimed) orderConflicts += 1;
          }
        }
      }

      return {
        ordersChecked,
        ordersUpdated,
        paymentsBackfilled,
        orderConstraints,
        orderConflicts,
      };
    },
  },
  {
    version: '003_phase4_payment_configs_seed',
    name: 'Ensure baseline non-secret payment_configs documents exist',
    description:
      'Seeds payment_configs for cod (enabled), bank_transfer (enabled), and bml (disabled until official docs/credentials). Never overwrites existing admin toggles.',
    async run(dryRun: boolean) {
      let created = 0;
      let existing = 0;
      const defaults: Array<{ id: string; enabled: boolean; environment?: string }> = [
        { id: 'cod', enabled: true },
        { id: 'bank_transfer', enabled: true },
        { id: 'bml', enabled: false, environment: 'sandbox' },
      ];

      for (const item of defaults) {
        const ref = adminDb.collection('payment_configs').doc(item.id);
        const snap = await ref.get();
        if (snap.exists) {
          existing += 1;
          continue;
        }
        created += 1;
        if (!dryRun) {
          await ref.set({
            providerId: item.id,
            enabled: item.enabled,
            ...(item.environment ? { environment: item.environment } : {}),
            updatedBy: 'schema_migration_003',
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      }

      return { created, existing };
    },
  },
];

export async function runPendingMigrations(params: {
  actorUid: string;
  actorEmail?: string | null;
  dryRun?: boolean;
}): Promise<MigrationRunResult> {
  const dryRun = Boolean(params.dryRun);
  const appliedSnap = await adminDb.collection(MIGRATIONS_COLLECTION).get();
  const alreadyApplied = new Set<string>();
  appliedSnap.forEach((d) => {
    if (d.data()?.status === 'applied') alreadyApplied.add(d.id);
  });

  const result: MigrationRunResult = {
    dryRun,
    applied: [],
    skipped: [],
    failed: [],
  };

  for (const migration of PHASE4_MIGRATIONS) {
    if (alreadyApplied.has(migration.version)) {
      result.skipped.push(migration.version);
      continue;
    }

    try {
      const stats = await migration.run(dryRun);
      if (!dryRun) {
        await adminDb
          .collection(MIGRATIONS_COLLECTION)
          .doc(migration.version)
          .set({
            version: migration.version,
            name: migration.name,
            description: migration.description,
            status: 'applied',
            appliedBy: params.actorEmail || params.actorUid,
            stats,
            appliedAt: FieldValue.serverTimestamp(),
          });
      }
      result.applied.push({ version: migration.version, name: migration.name, stats });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      result.failed.push({ version: migration.version, error: msg });
      if (!dryRun) {
        await adminDb
          .collection(MIGRATIONS_COLLECTION)
          .doc(migration.version)
          .set({
            version: migration.version,
            name: migration.name,
            description: migration.description,
            status: 'failed',
            appliedBy: params.actorEmail || params.actorUid,
            error: msg,
            appliedAt: FieldValue.serverTimestamp(),
          });
      }
    }
  }

  if (!dryRun) {
    await adminDb
      .collection('audit_logs')
      .add({
        actorUid: params.actorUid,
        actorEmail: params.actorEmail || null,
        action: 'database.migrations.executed',
        target: 'schema_migrations',
        metadata: {
          appliedCount: result.applied.length,
          skippedCount: result.skipped.length,
          failedCount: result.failed.length,
          versions: result.applied.map((a) => a.version),
        },
        createdAt: FieldValue.serverTimestamp(),
      })
      .catch(() => {});
  }

  return result;
}
