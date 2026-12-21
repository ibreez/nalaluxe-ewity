import { adminDb } from '../firebaseAdmin.js';
import { PHASE4_MIGRATIONS } from './migrations.js';

function findDuplicates(entries: Array<{ key: string; id: string }>) {
  const map = new Map<string, string[]>();
  for (const e of entries) {
    const k = e.key.trim();
    if (!k) continue;
    const list = map.get(k) || [];
    list.push(e.id);
    map.set(k, list);
  }
  const dups: Array<{ value: string; ids: string[] }> = [];
  for (const [value, ids] of map.entries()) {
    if (ids.length > 1) dups.push({ value, ids });
  }
  return dups;
}

/**
 * Runs a comprehensive read-only Firestore data integrity audit across
 * products, categories, orders, payments, unique_constraints, migrations,
 * reconciliations, and audit logs.
 */
export async function getDatabaseIntegrityReport() {
  const [
    productsSnap,
    categoriesSnap,
    ordersSnap,
    paymentsSnap,
    migrationsSnap,
    constraintsCountSnap,
    reconciliationsSnap,
    auditLogsSnap,
  ] = await Promise.all([
    adminDb.collection('products').select('ewityProductId', 'syncSource', 'isActive').get(),
    adminDb.collection('categories').select('ewityCategoryId', 'syncSource').get(),
    adminDb
      .collection('orders')
      .select('orderNumber', 'idempotencyKey', 'ewityOrderId', 'paymentId', 'paymentMethod', 'paymentStatus')
      .get(),
    adminDb.collection('payments').select('orderId', 'provider', 'providerReference', 'status').get(),
    adminDb.collection('schema_migrations').get(),
    adminDb.collection('unique_constraints').count().get(),
    adminDb.collection('payment_reconciliations').orderBy('createdAt', 'desc').limit(25).get(),
    adminDb.collection('audit_logs').orderBy('createdAt', 'desc').limit(25).get(),
  ]);

  const prodEwityKeys: Array<{ key: string; id: string }> = [];
  let productsMissingEwityField = 0;
  productsSnap.forEach((doc) => {
    const d = doc.data() || {};
    if (d.ewityProductId === undefined) productsMissingEwityField += 1;
    if (typeof d.ewityProductId === 'string' && d.ewityProductId.trim()) {
      prodEwityKeys.push({ key: d.ewityProductId, id: doc.id });
    }
  });

  const catEwityKeys: Array<{ key: string; id: string }> = [];
  categoriesSnap.forEach((doc) => {
    const d = doc.data() || {};
    if (typeof d.ewityCategoryId === 'string' && d.ewityCategoryId.trim()) {
      catEwityKeys.push({ key: d.ewityCategoryId, id: doc.id });
    }
  });

  const orderIds = new Set<string>();
  const orderIdempotencyKeys: Array<{ key: string; id: string }> = [];
  const orderEwityKeys: Array<{ key: string; id: string }> = [];
  ordersSnap.forEach((doc) => {
    orderIds.add(doc.id);
    const d = doc.data() || {};
    if (typeof d.idempotencyKey === 'string' && d.idempotencyKey.trim()) {
      orderIdempotencyKeys.push({ key: d.idempotencyKey, id: doc.id });
    }
    if (typeof d.ewityOrderId === 'string' && d.ewityOrderId.trim()) {
      orderEwityKeys.push({ key: d.ewityOrderId, id: doc.id });
    }
  });

  const paymentOrderIds = new Set<string>();
  const orphanedPayments: string[] = [];
  const paymentRefs: Array<{ key: string; id: string }> = [];
  paymentsSnap.forEach((doc) => {
    const d = doc.data() || {};
    const ordId = String(d.orderId || '');
    paymentOrderIds.add(ordId);
    if (!ordId || !orderIds.has(ordId)) {
      orphanedPayments.push(doc.id);
    }
    if (typeof d.providerReference === 'string' && d.providerReference.trim()) {
      paymentRefs.push({ key: `${d.provider}:${d.providerReference}`, id: doc.id });
    }
  });

  const ordersMissingPaymentRecord: string[] = [];
  orderIds.forEach((ordId) => {
    if (!paymentOrderIds.has(ordId)) {
      ordersMissingPaymentRecord.push(ordId);
    }
  });

  const duplicateEwityProducts = findDuplicates(prodEwityKeys);
  const duplicateEwityCategories = findDuplicates(catEwityKeys);
  const duplicateEwityOrders = findDuplicates(orderEwityKeys);
  const duplicateIdempotencyKeys = findDuplicates(orderIdempotencyKeys);
  const duplicatePaymentRefs = findDuplicates(paymentRefs);

  const appliedMap = new Map<string, Record<string, unknown>>();
  migrationsSnap.forEach((doc) => {
    const d = doc.data() || {};
    appliedMap.set(doc.id, {
      version: doc.id,
      status: d.status || 'unknown',
      appliedBy: d.appliedBy || null,
      stats: d.stats || {},
      appliedAt: d.appliedAt?.toDate ? d.appliedAt.toDate().toISOString() : null,
    });
  });

  const migrations = PHASE4_MIGRATIONS.map((m) => {
    const applied = appliedMap.get(m.version);
    return {
      version: m.version,
      name: m.name,
      description: m.description,
      status: applied ? String(applied.status) : 'pending',
      appliedBy: applied ? (applied.appliedBy as string | null) : null,
      stats: applied ? (applied.stats as Record<string, unknown>) : null,
      appliedAt: applied ? (applied.appliedAt as string | null) : null,
    };
  });

  const totalIssues =
    duplicateEwityProducts.length +
    duplicateEwityCategories.length +
    duplicateEwityOrders.length +
    duplicateIdempotencyKeys.length +
    duplicatePaymentRefs.length +
    orphanedPayments.length +
    ordersMissingPaymentRecord.length;

  return {
    healthy: totalIssues === 0,
    totalIssues,
    counts: {
      products: productsSnap.size,
      categories: categoriesSnap.size,
      orders: ordersSnap.size,
      payments: paymentsSnap.size,
      uniqueConstraints: constraintsCountSnap.data().count,
      pendingMigrations: migrations.filter((m) => m.status !== 'applied').length,
      productsMissingEwityField,
    },
    issues: {
      duplicateEwityProducts,
      duplicateEwityCategories,
      duplicateEwityOrders,
      duplicateIdempotencyKeys,
      duplicatePaymentRefs,
      orphanedPayments,
      ordersMissingPaymentRecord,
    },
    migrations,
    reconciliations: reconciliationsSnap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        id: doc.id,
        ...d,
        createdAt: d.createdAt?.toDate ? d.createdAt.toDate().toISOString() : null,
      };
    }),
    auditLogs: auditLogsSnap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        id: doc.id,
        ...d,
        createdAt: d.createdAt?.toDate ? d.createdAt.toDate().toISOString() : null,
      };
    }),
  };
}
