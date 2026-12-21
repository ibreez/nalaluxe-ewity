import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Database,
  FileClock,
  GitBranch,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { authFetch } from '../../utils/apiClient';

interface DuplicateIssue {
  value: string;
  ids: string[];
}

interface MigrationRow {
  version: string;
  name: string;
  description: string;
  status: string;
  appliedBy: string | null;
  stats: Record<string, unknown> | null;
  appliedAt: string | null;
}

interface ReconciliationRow {
  id: string;
  orderId: string;
  orderNumber: string;
  paymentId: string;
  provider: string;
  type: string;
  expectedAmount: number;
  actualAmount: number | null;
  currency: string;
  status: string;
  reference?: string | null;
  note?: string | null;
  actorEmail?: string | null;
  actorUid?: string | null;
  createdAt: string | null;
}

interface AuditLogRow {
  id: string;
  action: string;
  target: string;
  actorEmail?: string | null;
  actorUid?: string | null;
  metadata?: Record<string, unknown>;
  createdAt: string | null;
}

interface IntegrityReport {
  healthy: boolean;
  totalIssues: number;
  counts: {
    products: number;
    categories: number;
    orders: number;
    payments: number;
    uniqueConstraints: number;
    pendingMigrations: number;
    productsMissingEwityField: number;
  };
  issues: {
    duplicateEwityProducts: DuplicateIssue[];
    duplicateEwityCategories: DuplicateIssue[];
    duplicateEwityOrders: DuplicateIssue[];
    duplicateIdempotencyKeys: DuplicateIssue[];
    duplicatePaymentRefs: DuplicateIssue[];
    orphanedPayments: string[];
    ordersMissingPaymentRecord: string[];
  };
  migrations: MigrationRow[];
  reconciliations: ReconciliationRow[];
  auditLogs: AuditLogRow[];
}

interface MigrationRunResult {
  dryRun: boolean;
  applied: Array<{ version: string; name: string; stats: Record<string, number | string> }>;
  skipped: string[];
  failed: Array<{ version: string; error: string }>;
}

function statusPillClass(status: string) {
  switch (status) {
    case 'applied':
    case 'matched':
      return 'bg-emerald-50 text-emerald-700 border-emerald-100';
    case 'pending':
      return 'bg-amber-50 text-amber-700 border-amber-100';
    case 'review_required':
    case 'mismatch':
    case 'failed':
      return 'bg-red-50 text-red-700 border-red-100';
    default:
      return 'bg-zinc-100 text-zinc-700 border-zinc-200';
  }
}

function formatDate(iso: string | null) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatStats(stats: Record<string, unknown> | null | undefined) {
  if (!stats) return '—';
  const entries = Object.entries(stats);
  if (entries.length === 0) return '—';
  return entries.map(([k, v]) => `${k}: ${String(v)}`).join(' · ');
}

export default function AdminDatabase() {
  const [report, setReport] = useState<IntegrityReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [runningMigration, setRunningMigration] = useState<'dry' | 'apply' | null>(null);
  const [migrationPreview, setMigrationPreview] = useState<MigrationRunResult | null>(null);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadReport = async () => {
    setLoading(true);
    try {
      const res = await authFetch('/api/admin/database/integrity');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to load database integrity report.');
      }
      setReport(data as IntegrityReport);
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to audit Firestore integrity.',
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadReport();
  }, []);

  const handleRunMigrations = async (dryRun: boolean) => {
    setRunningMigration(dryRun ? 'dry' : 'apply');
    setBanner(null);
    try {
      const res = await authFetch('/api/admin/database/migrate', {
        method: 'POST',
        body: JSON.stringify({ dryRun }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Migration execution failed.');
      }
      const result = data as MigrationRunResult;
      setMigrationPreview(result);

      if (result.failed.length > 0) {
        setBanner({
          type: 'error',
          text: `${result.failed.length} migration(s) failed during ${dryRun ? 'dry run' : 'execution'}. Review details below.`,
        });
      } else if (dryRun) {
        setBanner({
          type: 'success',
          text: `Dry run complete: ${result.applied.length} pending migration(s) previewed, ${result.skipped.length} already applied.`,
        });
      } else {
        setBanner({
          type: 'success',
          text: `Applied ${result.applied.length} migration(s), skipped ${result.skipped.length} already applied.`,
        });
      }

      if (!dryRun) {
        await loadReport();
      }
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to run migrations.',
      });
    } finally {
      setRunningMigration(null);
    }
  };

  const issueBreakdown = report
    ? [
        { label: 'Duplicate Ewity Product IDs', count: report.issues.duplicateEwityProducts.length, detail: report.issues.duplicateEwityProducts },
        { label: 'Duplicate Ewity Category IDs', count: report.issues.duplicateEwityCategories.length, detail: report.issues.duplicateEwityCategories },
        { label: 'Duplicate Ewity Order IDs', count: report.issues.duplicateEwityOrders.length, detail: report.issues.duplicateEwityOrders },
        { label: 'Duplicate Order Idempotency Keys', count: report.issues.duplicateIdempotencyKeys.length, detail: report.issues.duplicateIdempotencyKeys },
        { label: 'Duplicate Payment References', count: report.issues.duplicatePaymentRefs.length, detail: report.issues.duplicatePaymentRefs },
        { label: 'Orphaned Payment Records', count: report.issues.orphanedPayments.length, detail: report.issues.orphanedPayments },
        { label: 'Orders Missing Payment Record', count: report.issues.ordersMissingPaymentRecord.length, detail: report.issues.ordersMissingPaymentRecord },
      ]
    : [];

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-zinc-900">Data Integrity</h1>
          <p className="text-sm text-zinc-500 mt-1">
            Firestore schema migrations, uniqueness constraints, payment reconciliation ledger, and audit history.
          </p>
        </div>
        <div className="flex items-center gap-3">
          {report && (
            <span
              className={`inline-flex items-center gap-2 px-4 py-2 rounded-full text-xs font-bold uppercase tracking-wider border ${
                report.healthy
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-red-50 text-red-700 border-red-200'
              }`}
            >
              {report.healthy ? <ShieldCheck size={14} /> : <ShieldAlert size={14} />}
              {report.healthy ? 'Healthy' : `${report.totalIssues} Issues Detected`}
            </span>
          )}
          <button
            onClick={loadReport}
            disabled={loading}
            className="inline-flex items-center gap-2 px-4 py-2.5 bg-white border border-zinc-200 rounded-2xl text-sm font-semibold text-zinc-700 hover:bg-zinc-50 transition-all disabled:opacity-50"
          >
            <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
            Re-run Audit
          </button>
        </div>
      </div>

      {/* Feedback Banner */}
      <AnimatePresence>
        {banner && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className={`flex items-center justify-between p-4 rounded-2xl border text-sm font-medium ${
              banner.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-red-50 border-red-200 text-red-800'
            }`}
          >
            <div className="flex items-center gap-3">
              {banner.type === 'success' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
              <span>{banner.text}</span>
            </div>
            <button onClick={() => setBanner(null)} className="p-1 hover:opacity-70">
              <X size={16} />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {loading && !report ? (
        <div className="bg-white rounded-[32px] border border-zinc-200 p-20 flex flex-col items-center justify-center text-zinc-500">
          <Loader2 size={28} className="animate-spin mb-3" />
          <p className="text-sm font-medium">Auditing Firestore collections and constraints...</p>
        </div>
      ) : report ? (
        <>
          {/* KPI Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-6 gap-4">
            {[
              { label: 'Products', value: report.counts.products, icon: Layers },
              { label: 'Orders', value: report.counts.orders, icon: Database },
              { label: 'Payments', value: report.counts.payments, icon: ShieldCheck },
              { label: 'Unique Keys', value: report.counts.uniqueConstraints, icon: GitBranch },
              { label: 'Pending Migrations', value: report.counts.pendingMigrations, icon: FileClock },
              {
                label: 'Issues Found',
                value: report.totalIssues,
                icon: report.totalIssues === 0 ? CheckCircle2 : ShieldAlert,
                highlight: report.totalIssues > 0 ? 'text-red-600' : 'text-emerald-600',
              },
            ].map((kpi) => (
              <div
                key={kpi.label}
                className="bg-white rounded-[28px] border border-zinc-200 p-5 flex flex-col justify-between shadow-sm"
              >
                <div className="flex items-center justify-between text-zinc-400 mb-3">
                  <span className="text-[11px] font-bold uppercase tracking-wider">{kpi.label}</span>
                  <kpi.icon size={16} />
                </div>
                <span className={`text-2xl font-bold tracking-tight ${kpi.highlight || 'text-zinc-900'}`}>
                  {kpi.value}
                </span>
              </div>
            ))}
          </div>

          {/* Duplicate & Orphan Check Breakdown */}
          <div className="bg-white rounded-[32px] border border-zinc-200 p-8 shadow-sm">
            <div className="flex items-center justify-between mb-6">
              <div>
                <h2 className="text-lg font-bold text-zinc-900">Constraint & Reference Checks</h2>
                <p className="text-xs text-zinc-500 mt-1">
                  Detects duplicate external mappings, idempotency collisions, orphaned payments, and missing payment docs.
                </p>
              </div>
              {report.counts.productsMissingEwityField > 0 && (
                <span className="px-3 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-700 border border-amber-100">
                  {report.counts.productsMissingEwityField} product(s) pending schema backfill
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {issueBreakdown.map((item) => (
                <div
                  key={item.label}
                  className={`p-4 rounded-2xl border flex items-center justify-between ${
                    item.count === 0
                      ? 'bg-zinc-50/70 border-zinc-200 text-zinc-700'
                      : 'bg-red-50 border-red-200 text-red-800'
                  }`}
                >
                  <span className="text-xs font-semibold">{item.label}</span>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${
                      item.count === 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-red-200 text-red-900'
                    }`}
                  >
                    {item.count}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Schema Migrations */}
          <div className="bg-white rounded-[32px] border border-zinc-200 p-8 shadow-sm space-y-6">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <h2 className="text-lg font-bold text-zinc-900">Schema Migrations</h2>
                <p className="text-xs text-zinc-500 mt-1">
                  Idempotent, non-destructive migrations tracked in <span className="font-mono">schema_migrations</span>. Never deletes data or auto-marks COD paid.
                </p>
              </div>
              <div className="flex items-center gap-3">
                <button
                  onClick={() => handleRunMigrations(true)}
                  disabled={runningMigration !== null}
                  className="inline-flex items-center gap-2 px-4 py-2.5 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 rounded-2xl text-xs font-bold transition-all disabled:opacity-50"
                >
                  {runningMigration === 'dry' ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                  Dry Run
                </button>
                <button
                  onClick={() => handleRunMigrations(false)}
                  disabled={runningMigration !== null || report.counts.pendingMigrations === 0}
                  className="inline-flex items-center gap-2 px-4 py-2.5 bg-zinc-900 hover:bg-zinc-800 text-white rounded-2xl text-xs font-bold transition-all disabled:opacity-40"
                >
                  {runningMigration === 'apply' ? <Loader2 size={14} className="animate-spin" /> : <Database size={14} />}
                  Apply Pending Migrations
                </button>
              </div>
            </div>

            {migrationPreview && (
              <div className="p-4 rounded-2xl bg-zinc-50 border border-zinc-200 text-xs space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-zinc-900">
                    Last {migrationPreview.dryRun ? 'Dry Run Preview' : 'Migration Run'}
                  </span>
                  <button
                    onClick={() => setMigrationPreview(null)}
                    className="text-zinc-400 hover:text-zinc-700"
                  >
                    <X size={14} />
                  </button>
                </div>
                {migrationPreview.applied.length > 0 ? (
                  <ul className="space-y-1 text-zinc-700">
                    {migrationPreview.applied.map((a) => (
                      <li key={a.version}>
                        <span className="font-mono font-semibold">{a.version}</span> — {formatStats(a.stats)}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-zinc-500">All migrations are already applied.</p>
                )}
                {migrationPreview.failed.length > 0 && (
                  <ul className="space-y-1 text-red-700">
                    {migrationPreview.failed.map((f) => (
                      <li key={f.version}>
                        <span className="font-mono font-semibold">{f.version}</span>: {f.error}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-zinc-100 text-[11px] font-bold text-zinc-400 uppercase tracking-wider">
                    <th className="pb-3 pr-4">Version</th>
                    <th className="pb-3 pr-4">Migration</th>
                    <th className="pb-3 pr-4">Status</th>
                    <th className="pb-3 pr-4">Stats</th>
                    <th className="pb-3">Applied</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 text-sm">
                  {report.migrations.map((m) => (
                    <tr key={m.version} className="align-top">
                      <td className="py-4 pr-4 font-mono text-xs text-zinc-600 whitespace-nowrap">{m.version}</td>
                      <td className="py-4 pr-4">
                        <p className="font-semibold text-zinc-900">{m.name}</p>
                        <p className="text-xs text-zinc-500 mt-0.5 max-w-md">{m.description}</p>
                      </td>
                      <td className="py-4 pr-4 whitespace-nowrap">
                        <span
                          className={`inline-flex px-2.5 py-1 rounded-full text-[11px] font-bold uppercase border ${statusPillClass(
                            m.status
                          )}`}
                        >
                          {m.status}
                        </span>
                      </td>
                      <td className="py-4 pr-4 text-xs text-zinc-600">{formatStats(m.stats)}</td>
                      <td className="py-4 text-xs text-zinc-500 whitespace-nowrap">
                        <div>{formatDate(m.appliedAt)}</div>
                        {m.appliedBy && <div className="text-[11px] text-zinc-400">{m.appliedBy}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Payment Reconciliations Ledger */}
          <div className="bg-white rounded-[32px] border border-zinc-200 p-8 shadow-sm space-y-5">
            <div>
              <h2 className="text-lg font-bold text-zinc-900">Payment Reconciliation Ledger</h2>
              <p className="text-xs text-zinc-500 mt-1">
                Immutable log of COD collections, Ewity POS settlements, and refund reviews (latest 25 entries).
              </p>
            </div>
            {report.reconciliations.length === 0 ? (
              <p className="text-sm text-zinc-400 py-8 text-center">No reconciliation entries recorded yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-zinc-100 text-[11px] font-bold text-zinc-400 uppercase tracking-wider">
                      <th className="pb-3 pr-4">Order</th>
                      <th className="pb-3 pr-4">Type</th>
                      <th className="pb-3 pr-4">Provider</th>
                      <th className="pb-3 pr-4">Expected / Actual</th>
                      <th className="pb-3 pr-4">Status</th>
                      <th className="pb-3 pr-4">Note</th>
                      <th className="pb-3">Recorded</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-100 text-xs">
                    {report.reconciliations.map((rec) => (
                      <tr key={rec.id} className="align-top">
                        <td className="py-3 pr-4 font-mono font-semibold text-zinc-900 whitespace-nowrap">
                          {rec.orderNumber}
                        </td>
                        <td className="py-3 pr-4 text-zinc-700 whitespace-nowrap">{rec.type}</td>
                        <td className="py-3 pr-4 uppercase text-zinc-600 whitespace-nowrap">{rec.provider}</td>
                        <td className="py-3 pr-4 text-zinc-800 whitespace-nowrap">
                          {rec.currency} {Number(rec.expectedAmount || 0).toFixed(2)} /{' '}
                          {rec.actualAmount === null || rec.actualAmount === undefined
                            ? '—'
                            : `${rec.currency} ${Number(rec.actualAmount).toFixed(2)}`}
                        </td>
                        <td className="py-3 pr-4 whitespace-nowrap">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${statusPillClass(
                              rec.status
                            )}`}
                          >
                            {rec.status}
                          </span>
                        </td>
                        <td className="py-3 pr-4 text-zinc-500 max-w-xs">{rec.note || '—'}</td>
                        <td className="py-3 text-zinc-500 whitespace-nowrap">{formatDate(rec.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Audit Logs */}
          <div className="bg-white rounded-[32px] border border-zinc-200 p-8 shadow-sm space-y-5">
            <div>
              <h2 className="text-lg font-bold text-zinc-900">Recent Audit Logs</h2>
              <p className="text-xs text-zinc-500 mt-1">
                Administrative and automated system events recorded in <span className="font-mono">audit_logs</span> (latest 25 entries).
              </p>
            </div>
            {report.auditLogs.length === 0 ? (
              <p className="text-sm text-zinc-400 py-8 text-center">No audit events recorded yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-zinc-100 text-[11px] font-bold text-zinc-400 uppercase tracking-wider">
                      <th className="pb-3 pr-4">Action</th>
                      <th className="pb-3 pr-4">Target</th>
                      <th className="pb-3 pr-4">Actor</th>
                      <th className="pb-3">Timestamp</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-100 text-xs">
                    {report.auditLogs.map((log) => (
                      <tr key={log.id}>
                        <td className="py-3 pr-4 font-mono font-semibold text-zinc-900 whitespace-nowrap">
                          {log.action}
                        </td>
                        <td className="py-3 pr-4 font-mono text-zinc-600 whitespace-nowrap">{log.target}</td>
                        <td className="py-3 pr-4 text-zinc-600 whitespace-nowrap">
                          {log.actorEmail || log.actorUid || 'system'}
                        </td>
                        <td className="py-3 text-zinc-500 whitespace-nowrap">{formatDate(log.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
