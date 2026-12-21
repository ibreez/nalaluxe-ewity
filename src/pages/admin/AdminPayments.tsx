import { Fragment, useEffect, useState } from 'react';
import { collection, limit, onSnapshot, orderBy, query } from 'firebase/firestore';
import {
  AlertCircle,
  Banknote,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CreditCard,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { db } from '../../firebase';
import { authFetch } from '../../utils/apiClient';
import { PaymentProviderConfigSummary, PaymentRecord } from '../../types';
import Pagination from '../../components/admin/Pagination';

interface PaymentsSummary {
  totalCount: number;
  unpaidCodCount: number;
  unpaidCodAmount: number;
  collectedCodCount: number;
  awaitingEwitySettlementCount: number;
  refundReviewCount: number;
}

type PaymentFilter = 'all' | 'cod_unpaid' | 'awaiting_ewity' | 'refund_review' | 'bml';
type PaymentSort = 'newest' | 'oldest' | 'amount_desc' | 'amount_asc';

function badgeForStatus(status: string) {
  switch (status) {
    case 'successful':
    case 'paid':
    case 'settled':
      return 'bg-emerald-50 text-emerald-700 border-emerald-100';
    case 'awaiting_ewity_settlement':
    case 'recording':
    case 'pending_verification':
      return 'bg-blue-50 text-blue-700 border-blue-100';
    case 'failed':
    case 'cancelled':
    case 'needs_manual_review':
    case 'review_required':
      return 'bg-red-50 text-red-700 border-red-100';
    default:
      return 'bg-amber-50 text-amber-700 border-amber-100';
  }
}

export default function AdminPayments() {
  const [configs, setConfigs] = useState<PaymentProviderConfigSummary[]>([]);
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [summary, setSummary] = useState<PaymentsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<PaymentFilter>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [sortBy, setSortBy] = useState<PaymentSort>('newest');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadDashboard = async () => {
    setLoading(true);
    try {
      const res = await authFetch('/api/admin/payments');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to load payments dashboard.');
      }
      setConfigs(Array.isArray(data.configs) ? data.configs : []);
      setPayments(Array.isArray(data.payments) ? data.payments : []);
      setSummary(data.summary || null);
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to load payment records.',
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDashboard();
  }, []);

  useEffect(() => {
    const q = query(
      collection(db, 'payments'),
      orderBy('createdAt', 'desc'),
      limit(150)
    );
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const livePayments: PaymentRecord[] = snapshot.docs.map((docSnap) => {
          const d = docSnap.data() || {};
          return {
            id: docSnap.id,
            orderId: d.orderId,
            orderNumber: d.orderNumber || `NL-${String(d.orderId || '').slice(-6).toUpperCase()}`,
            userId: d.userId,
            userEmail: d.userEmail || null,
            provider: d.provider,
            providerReference: d.providerReference || null,
            amount: Number(d.amount || 0),
            currency: d.currency || 'MVR',
            status: d.status || 'pending',
            bmlVerificationStatus: d.bmlVerificationStatus || 'not_applicable',
            ewitySettlementStatus: d.ewitySettlementStatus || 'pending',
            ewityRecorded: Boolean(d.ewityRecorded),
            ewityBillId: d.ewityBillId || null,
            ewityPaymentRef: d.ewityPaymentRef || null,
            ewitySettlementAttempts: Number(d.ewitySettlementAttempts || 0),
            ewitySettlementError: d.ewitySettlementError || null,
            refundStatus: d.refundStatus || 'none',
            refundedAmount: Number(d.refundedAmount || 0),
            refunds: Array.isArray(d.refunds) ? d.refunds : [],
            collectedBy: d.collectedBy || null,
            collectedAt: d.collectedAt || null,
            collectionNote: d.collectionNote || null,
            environment: d.environment || null,
            auditHistory: Array.isArray(d.auditHistory) ? d.auditHistory : [],
            createdAt: d.createdAt?.toDate ? d.createdAt.toDate().toISOString() : null,
            updatedAt: d.updatedAt?.toDate ? d.updatedAt.toDate().toISOString() : null,
          };
        });
        setPayments(livePayments);
        setSummary({
          totalCount: livePayments.length,
          unpaidCodCount: livePayments.filter((p) => p.provider === 'cod' && p.status === 'pending').length,
          unpaidCodAmount: livePayments
            .filter((p) => p.provider === 'cod' && p.status === 'pending')
            .reduce((acc, p) => acc + p.amount, 0),
          collectedCodCount: livePayments.filter(
            (p) =>
              p.provider === 'cod' &&
              (p.status === 'successful' || p.status === 'paid' || p.status === 'awaiting_ewity_settlement')
          ).length,
          awaitingEwitySettlementCount: livePayments.filter(
            (p) =>
              p.ewitySettlementStatus === 'awaiting_ewity_settlement' ||
              p.ewitySettlementStatus === 'needs_manual_review'
          ).length,
          refundReviewCount: livePayments.filter((p) => p.refundStatus === 'review_required').length,
        });
        setLoading(false);
      },
      (err) => {
        console.warn('[AdminPayments] Real-time listener unavailable:', err.message);
      }
    );
    return () => unsubscribe();
  }, []);

  const handleToggleProvider = async (cfg: PaymentProviderConfigSummary) => {
    setBusyId(`cfg_${cfg.providerId}`);
    setBanner(null);
    try {
      const res = await authFetch('/api/admin/payments/config', {
        method: 'POST',
        body: JSON.stringify({ providerId: cfg.providerId, enabled: !cfg.enabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to update provider setting.');
      setBanner({
        type: 'success',
        text: `${cfg.label} ${!cfg.enabled ? 'enabled' : 'disabled'}.`,
      });
      await loadDashboard();
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to update provider.',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleCollectCod = async (p: PaymentRecord) => {
    setBusyId(p.id);
    setBanner(null);
    try {
      const res = await authFetch(`/api/admin/payments/${p.id}/collect-cod`, {
        method: 'POST',
        body: JSON.stringify({
          amount: p.amount,
          note: 'Cash collected confirmed in Admin Payments console.',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to confirm COD collection.');
      setBanner({
        type: data.ewitySettlementStatus === 'needs_manual_review' ? 'error' : 'success',
        text:
          data.ewitySettlementStatus === 'settled'
            ? `COD collected for ${p.orderNumber} and settled in Ewity POS.`
            : `COD collected for ${p.orderNumber}. ${data.settlementReason || 'Waiting for Ewity POS to accept the order before recording payment.'}`,
      });
      await loadDashboard();
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'COD collection failed.',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleRetryEwitySettlement = async (p: PaymentRecord) => {
    setBusyId(`settle_${p.id}`);
    setBanner(null);
    try {
      const res = await authFetch(`/api/admin/payments/${p.id}/settle-ewity`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Ewity settlement request failed.');
      const isPendingAcceptance =
        !data.settled && data.ewitySettlementStatus === 'awaiting_ewity_settlement';
      setBanner({
        type: data.settled || isPendingAcceptance ? 'success' : 'error',
        text: data.settled
          ? `Payment recorded in Ewity POS for ${p.orderNumber}.`
          : data.reason || `Settlement status: ${data.ewitySettlementStatus}.`,
      });
      await loadDashboard();
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to retry Ewity settlement.',
      });
    } finally {
      setBusyId(null);
    }
  };

  useEffect(() => {
    setPage(1);
  }, [filter, searchTerm, sortBy]);

  const filteredPayments = payments
    .filter((p) => {
      const q = searchTerm.trim().toLowerCase();
      if (q) {
        const hay = [p.id, p.orderNumber, p.providerReference || '', p.userEmail || '', p.ewityBillId || '']
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (filter === 'cod_unpaid') return p.provider === 'cod' && p.status === 'pending';
      if (filter === 'awaiting_ewity') {
        return (
          p.ewitySettlementStatus === 'awaiting_ewity_settlement' ||
          p.ewitySettlementStatus === 'needs_manual_review'
        );
      }
      if (filter === 'refund_review') return p.refundStatus === 'review_required';
      if (filter === 'bml') return p.provider === 'bml';
      return true;
    })
    .sort((a, b) => {
      if (sortBy === 'amount_desc') return b.amount - a.amount;
      if (sortBy === 'amount_asc') return a.amount - b.amount;
      const aMs = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const bMs = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return sortBy === 'oldest' ? aMs - bMs : bMs - aMs;
    });

  const totalPages = Math.max(1, Math.ceil(filteredPayments.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginatedPayments = filteredPayments.slice((safePage - 1) * pageSize, safePage * pageSize);

  return (
    <div className="space-y-10 pb-10">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
        <div>
          <h1 className="text-4xl font-bold tracking-tight text-zinc-900">Payments & Reconciliation</h1>
          <p className="text-zinc-500 mt-2 text-lg">
            Manage COD collection, Bank of Maldives readiness, Ewity bill settlement, and audit logs.
          </p>
        </div>
        <button
          onClick={loadDashboard}
          disabled={loading}
          className="px-6 py-3 bg-zinc-900 text-white rounded-2xl text-sm font-bold hover:bg-zinc-800 disabled:opacity-50 flex items-center space-x-2 self-start"
        >
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
          <span>Refresh</span>
        </button>
      </div>

      <AnimatePresence>
        {banner && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className={`p-5 rounded-3xl border flex items-center justify-between gap-4 text-sm font-medium ${
              banner.type === 'success'
                ? 'bg-emerald-50 border-emerald-100 text-emerald-800'
                : 'bg-red-50 border-red-100 text-red-800'
            }`}
          >
            <div className="flex items-center space-x-3">
              {banner.type === 'success' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
              <span>{banner.text}</span>
            </div>
            <button onClick={() => setBanner(null)} className="p-1 hover:opacity-70">
              <X size={16} />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Summary KPIs */}
      {summary && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
          <div className="bg-white rounded-[32px] border border-zinc-200 p-7 shadow-sm">
            <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">Unpaid COD</p>
            <p className="text-3xl font-bold text-zinc-900 mt-2">{summary.unpaidCodCount}</p>
            <p className="text-xs text-zinc-500 mt-1">
              MVR {summary.unpaidCodAmount.toLocaleString(undefined, { minimumFractionDigits: 2 })} pending
            </p>
          </div>
          <div className="bg-white rounded-[32px] border border-zinc-200 p-7 shadow-sm">
            <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">Collected COD</p>
            <p className="text-3xl font-bold text-emerald-600 mt-2">{summary.collectedCodCount}</p>
            <p className="text-xs text-zinc-500 mt-1">Confirmed by staff</p>
          </div>
          <div className="bg-white rounded-[32px] border border-zinc-200 p-7 shadow-sm">
            <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">Awaiting Ewity</p>
            <p className="text-3xl font-bold text-blue-600 mt-2">{summary.awaitingEwitySettlementCount}</p>
            <p className="text-xs text-zinc-500 mt-1">Deferred until bill generated</p>
          </div>
          <div className="bg-white rounded-[32px] border border-zinc-200 p-7 shadow-sm">
            <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">Refund Reviews</p>
            <p className="text-3xl font-bold text-red-600 mt-2">{summary.refundReviewCount}</p>
            <p className="text-xs text-zinc-500 mt-1">Cancelled paid transactions</p>
          </div>
        </div>
      )}

      {/* Provider Configuration Status Cards (No Secrets Displayed) */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {configs.map((cfg) => {
          const Icon = cfg.providerId === 'cod' ? Banknote : CreditCard;
          return (
            <div key={cfg.providerId} className="bg-white rounded-[32px] border border-zinc-200 p-7 shadow-sm flex flex-col justify-between space-y-5">
              <div className="space-y-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center space-x-3">
                    <div className="p-3 bg-zinc-100 rounded-2xl text-zinc-800">
                      <Icon size={20} />
                    </div>
                    <div>
                      <h3 className="font-bold text-zinc-900">{cfg.label}</h3>
                      {cfg.environment && (
                        <p className="text-[10px] font-bold uppercase tracking-widest text-zinc-400">
                          Env: {cfg.environment}
                        </p>
                      )}
                    </div>
                  </div>
                  <span
                    className={`px-3 py-1 rounded-full border text-[10px] font-bold uppercase tracking-wider ${
                      cfg.available
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-100'
                        : 'bg-zinc-100 text-zinc-600 border-zinc-200'
                    }`}
                  >
                    {cfg.available ? 'Active' : cfg.configured ? 'Spec Pending' : 'Not Configured'}
                  </span>
                </div>

                <p className="text-xs text-zinc-600 leading-relaxed">{cfg.statusMessage}</p>

                {cfg.missingVars.length > 0 && (
                  <div className="p-3 bg-zinc-50 border border-zinc-100 rounded-2xl">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 mb-1.5">
                      Missing Server Env Vars
                    </p>
                    <p className="text-[11px] font-mono text-zinc-700 break-words">
                      {cfg.missingVars.join(', ')}
                    </p>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between pt-4 border-t border-zinc-100">
                <span className="text-[11px] font-bold uppercase tracking-wider text-zinc-400">
                  {cfg.enabled ? 'Enabled' : 'Disabled'}
                </span>
                <button
                  onClick={() => handleToggleProvider(cfg)}
                  disabled={busyId === `cfg_${cfg.providerId}` || (cfg.providerId === 'bml' && !cfg.configured)}
                  className="px-4 py-2 rounded-xl border border-zinc-200 text-xs font-bold text-zinc-800 hover:bg-zinc-50 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {cfg.enabled ? 'Disable' : 'Enable'}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Policy Notice */}
      <div className="p-5 bg-zinc-900 text-white rounded-3xl flex items-start space-x-4 text-xs leading-relaxed">
        <ShieldCheck size={20} className="flex-shrink-0 text-emerald-400 mt-0.5" />
        <p className="text-zinc-200">
          <strong className="text-white">Payment Integrity Policy:</strong> Cash on Delivery orders stay{' '}
          <span className="font-mono">pending</span> (unpaid) until explicitly reconciled. Unverified Bank of
          Maldives (BML) transactions cannot be manually marked successful, and payments are never recorded in
          Ewity POS before Ewity accepts the order and generates a bill.
        </p>
      </div>

      {/* Transactions Table */}
      <div className="bg-white rounded-[32px] border border-zinc-200 shadow-sm overflow-hidden">
        <div className="p-6 border-b border-zinc-100 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <h2 className="text-lg font-bold text-zinc-900">Payment Transactions</h2>
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
              <div className="relative w-full sm:w-72">
                <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 text-zinc-400" size={16} />
                <input
                  type="search"
                  aria-label="Search payments"
                  placeholder="Order #, ref, email, bill ID..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="w-full pl-10 pr-4 py-2 bg-zinc-50 border border-zinc-200 rounded-xl text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
                />
              </div>
              <select
                aria-label="Sort payments"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as PaymentSort)}
                className="px-3 py-2 bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
              >
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest first</option>
                <option value="amount_desc">Highest amount</option>
                <option value="amount_asc">Lowest amount</option>
              </select>
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter payments">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'cod_unpaid', label: 'Unpaid COD' },
                { id: 'awaiting_ewity', label: 'Awaiting Ewity' },
                { id: 'refund_review', label: 'Refund Review' },
                { id: 'bml', label: 'BML' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                aria-pressed={filter === tab.id}
                className={`px-3.5 py-2 rounded-xl text-xs font-semibold border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20 ${
                  filter === tab.id
                    ? 'bg-zinc-900 text-white border-zinc-900'
                    : 'bg-white text-zinc-600 border-zinc-200 hover:bg-zinc-50'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 border-b border-zinc-50">
                <th className="px-8 py-5">Order / Ref</th>
                <th className="px-6 py-5">Method</th>
                <th className="px-6 py-5">Amount</th>
                <th className="px-6 py-5">Payment Status</th>
                <th className="px-6 py-5">BML Verify</th>
                <th className="px-6 py-5">Ewity Settlement</th>
                <th className="px-6 py-5">Refund</th>
                <th className="px-8 py-5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-50">
              {loading ? (
                <tr>
                  <td colSpan={8} className="px-8 py-14 text-center text-zinc-400">
                    <Loader2 size={24} className="animate-spin mx-auto" />
                  </td>
                </tr>
              ) : filteredPayments.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-8 py-14 text-center text-zinc-500 text-sm">
                    No payment transactions match this filter yet.
                  </td>
                </tr>
              ) : (
                paginatedPayments.map((p) => {
                  const isExpanded = expandedId === p.id;
                  return (
                    <Fragment key={p.id}>
                      <tr className="hover:bg-zinc-50/50 transition-colors">
                        <td className="px-8 py-5">
                          <div className="flex flex-col">
                            <span className="text-sm font-bold font-mono text-zinc-900">{p.orderNumber}</span>
                            <span className="text-[11px] font-mono text-zinc-500">{p.providerReference || p.id}</span>
                            <span className="text-[10px] text-zinc-400 mt-0.5">
                              {p.createdAt ? new Date(p.createdAt).toLocaleString() : '—'}
                            </span>
                          </div>
                        </td>
                        <td className="px-6 py-5 text-xs font-bold uppercase tracking-wider text-zinc-700">
                          {p.provider === 'bank_transfer' ? 'Bank Transfer' : p.provider === 'bml' ? 'BML' : 'COD'}
                        </td>
                        <td className="px-6 py-5 text-sm font-bold text-zinc-900 whitespace-nowrap">
                          {p.currency} {p.amount.toFixed(2)}
                        </td>
                        <td className="px-6 py-5">
                          <span className={`px-2.5 py-1 rounded-full border text-[10px] font-bold uppercase tracking-wider whitespace-nowrap ${badgeForStatus(p.status)}`}>
                            {p.status === 'pending' ? 'unpaid' : p.status.replace(/_/g, ' ')}
                          </span>
                        </td>
                        <td className="px-6 py-5 text-xs text-zinc-600 capitalize">
                          {p.bmlVerificationStatus.replace(/_/g, ' ')}
                        </td>
                        <td className="px-6 py-5">
                          <div className="flex flex-col items-start gap-1">
                            <span className={`px-2.5 py-1 rounded-full border text-[10px] font-bold uppercase tracking-wider whitespace-nowrap ${badgeForStatus(p.ewitySettlementStatus)}`}>
                              {p.ewitySettlementStatus.replace(/_/g, ' ')}
                            </span>
                            {p.ewitySettlementError && (
                              <span
                                className={`text-[10px] max-w-[200px] truncate ${
                                  p.ewitySettlementStatus === 'awaiting_ewity_settlement'
                                    ? 'text-blue-700'
                                    : 'text-red-600'
                                }`}
                                title={p.ewitySettlementError}
                              >
                                {p.ewitySettlementError}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-6 py-5">
                          <span className={`px-2.5 py-1 rounded-full border text-[10px] font-bold uppercase tracking-wider whitespace-nowrap ${badgeForStatus(p.refundStatus)}`}>
                            {p.refundStatus.replace(/_/g, ' ')}
                          </span>
                        </td>
                        <td className="px-8 py-5 text-right">
                          <div className="flex items-center justify-end gap-2">
                            {p.provider === 'cod' && p.status === 'pending' && (
                              <button
                                onClick={() => handleCollectCod(p)}
                                disabled={busyId === p.id}
                                className="px-3 py-1.5 bg-emerald-600 text-white rounded-xl text-[11px] font-bold hover:bg-emerald-700 disabled:opacity-50"
                              >
                                Collect COD
                              </button>
                            )}
                            {(p.ewitySettlementStatus === 'awaiting_ewity_settlement' ||
                              p.ewitySettlementStatus === 'needs_manual_review') && (
                              <button
                                onClick={() => handleRetryEwitySettlement(p)}
                                disabled={busyId === `settle_${p.id}`}
                                className="px-3 py-1.5 bg-zinc-900 text-white rounded-xl text-[11px] font-bold hover:bg-zinc-800 disabled:opacity-50"
                              >
                                Settle Ewity
                              </button>
                            )}
                            <button
                              onClick={() => setExpandedId(isExpanded ? null : p.id)}
                              className="p-2 border border-zinc-200 rounded-xl text-zinc-500 hover:text-zinc-900"
                              title="Toggle Audit History"
                            >
                              {isExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                            </button>
                          </div>
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr key={`${p.id}_audit`} className="bg-zinc-50/70">
                          <td colSpan={8} className="px-8 py-5">
                            <div className="space-y-4">
                              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs bg-white border border-zinc-200 rounded-2xl p-4 tabular-nums">
                                <div>
                                  <p className="text-zinc-400">Customer</p>
                                  <p className="font-medium text-zinc-900 truncate mt-0.5">{p.userEmail || '—'}</p>
                                </div>
                                <div>
                                  <p className="text-zinc-400">Ewity Bill / Attempts</p>
                                  <p className="font-mono text-zinc-900 mt-0.5">
                                    {p.ewityBillId || 'Not billed'} · {p.ewitySettlementAttempts ?? 0} tries
                                  </p>
                                </div>
                                <div>
                                  <p className="text-zinc-400">Collected By</p>
                                  <p className="font-medium text-zinc-900 truncate mt-0.5">
                                    {p.collectedBy || 'Not collected'}
                                  </p>
                                </div>
                                <div>
                                  <p className="text-zinc-400">Refunded Amount</p>
                                  <p className="font-semibold text-zinc-900 mt-0.5">
                                    {p.currency} {Number(p.refundedAmount || 0).toFixed(2)}
                                  </p>
                                </div>
                              </div>
                              <p className="text-[11px] font-semibold text-zinc-500">
                                Payment Audit History ({p.auditHistory?.length || 0})
                              </p>
                              {p.ewitySettlementError && (
                                <div
                                  className={`p-3 border rounded-2xl text-xs ${
                                    p.ewitySettlementStatus === 'awaiting_ewity_settlement'
                                      ? 'bg-blue-50 border-blue-100 text-blue-800'
                                      : 'bg-red-50 border-red-100 text-red-700 font-mono'
                                  }`}
                                >
                                  {p.ewitySettlementStatus === 'awaiting_ewity_settlement'
                                    ? `Settlement Pending: ${p.ewitySettlementError}`
                                    : `Reconciliation Error: ${p.ewitySettlementError}`}
                                </div>
                              )}
                              <div className="space-y-2">
                                {(p.auditHistory || []).map((entry, idx) => (
                                  <div
                                    key={idx}
                                    className="p-3 bg-white border border-zinc-200 rounded-2xl flex flex-wrap justify-between gap-2 text-xs"
                                  >
                                    <div>
                                      <span className="font-bold font-mono text-zinc-900">{entry.action}</span>
                                      {entry.previousStatus && entry.newStatus && (
                                        <span className="text-zinc-400 ml-2">
                                          {entry.previousStatus} → {entry.newStatus}
                                        </span>
                                      )}
                                      {entry.note && <p className="text-zinc-600 mt-0.5">{entry.note}</p>}
                                      <p className="text-[10px] text-zinc-400 mt-0.5">
                                        Actor: {entry.actorEmail || entry.actorUid}
                                      </p>
                                    </div>
                                    <span className="text-[10px] text-zinc-400 whitespace-nowrap">
                                      {new Date(entry.at).toLocaleString()}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          currentPage={safePage}
          totalItems={filteredPayments.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          itemLabel="payments"
        />
      </div>
    </div>
  );
}
