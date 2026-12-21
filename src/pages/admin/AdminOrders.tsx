import { useState, useEffect } from 'react';
import { collection, query, orderBy, onSnapshot } from 'firebase/firestore';
import { db } from '../../firebase';
import {
  ShoppingBag,
  Loader2,
  ExternalLink,
  CreditCard,
  Banknote,
  Image as ImageIcon,
  Search,
  Clock,
  CheckCircle2,
  Truck,
  XCircle,
  RefreshCw,
  Send,
  X,
  AlertCircle,
  MapPin,
  Store,
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { Link } from 'react-router-dom';
import { sendShippingUpdate } from '../../services/emailService';
import { notifyPaymentVerified, notifyOrderShipped } from '../../services/telegramService';
import { authFetch } from '../../utils/apiClient';
import { EwityOrderSyncStatus, OrderStatusEvent } from '../../types';
import Pagination from '../../components/admin/Pagination';

interface Order {
  id: string;
  orderNumber?: string;
  userId: string;
  userEmail: string;
  total: number;
  subtotal?: number;
  discountAmount?: number;
  discountCode?: string | null;
  fulfilmentType?: 'delivery' | 'pickup';
  status: string;
  paymentMethod: string;
  paymentStatus?: string;
  paymentId?: string | null;
  paymentReference?: string | null;
  ewitySettlementStatus?: string;
  refundStatus?: string;
  receiptUrl?: string;
  telegramChatId?: string;
  shippingAddress?: {
    fullName?: string;
    phoneNumber?: string;
    streetAddress?: string;
    island?: string;
    boatName?: string | null;
    message?: string | null;
  };
  customerNotes?: string | null;
  ewityOrderId?: string | null;
  ewityOrderNumber?: string | null;
  ewityStatus?: string | null;
  ewityBillId?: string | null;
  ewitySyncStatus?: EwityOrderSyncStatus;
  ewitySyncError?: string | null;
  ewitySyncAttempts?: number;
  ewityLastSyncedAt?: any;
  statusHistory?: OrderStatusEvent[];
  createdAt: any;
  items: any[];
}

type OrderFilter = 'all' | 'delivery' | 'pickup' | 'ewity_failed';
type StatusFilter = 'all' | 'Processing' | 'Shipped' | 'Delivered' | 'Cancelled';
type PaymentFilter = 'all' | 'cod' | 'bank_transfer' | 'bml' | 'cod_unpaid';
type OrderSort = 'newest' | 'oldest' | 'total_desc' | 'total_asc';

function getEwitySyncBadge(status?: EwityOrderSyncStatus) {
  switch (status) {
    case 'synced':
      return { label: 'Synced', className: 'bg-emerald-50 text-emerald-700 border-emerald-100' };
    case 'pending_retry':
      return { label: 'Retry Pending', className: 'bg-amber-50 text-amber-700 border-amber-100' };
    case 'failed':
      return { label: 'Sync Failed', className: 'bg-red-50 text-red-700 border-red-100' };
    case 'pending':
      return { label: 'Syncing', className: 'bg-blue-50 text-blue-700 border-blue-100' };
    default:
      return { label: 'Not Configured', className: 'bg-zinc-100 text-zinc-500 border-zinc-200' };
  }
}

function isSafeReceiptUrl(rawUrl?: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('data:')) {
    return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export default function AdminOrders() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [updating, setUpdating] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [filter, setFilter] = useState<OrderFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [paymentFilter, setPaymentFilter] = useState<PaymentFilter>('all');
  const [sortBy, setSortBy] = useState<OrderSort>('newest');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [ewityActionBusy, setEwityActionBusy] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    const q = query(collection(db, 'orders'), orderBy('createdAt', 'desc'));
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const data = snapshot.docs.map((d) => ({ id: d.id, ...d.data() } as Order));
        setOrders(data);
        setLoadError(null);
        setLoading(false);
      },
      (err) => {
        console.error('Error loading orders:', err);
        setLoadError(err.message || 'Failed to subscribe to orders.');
        setLoading(false);
      }
    );
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    setPage(1);
  }, [searchTerm, filter, statusFilter, paymentFilter, sortBy]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selectedOrderId) setSelectedOrderId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedOrderId]);

  const selectedOrder = orders.find((o) => o.id === selectedOrderId) || null;

  const handleStatusUpdate = async (order: Order, newStatus: string) => {
    setUpdating(order.id);
    setActionMessage(null);
    try {
      if (newStatus === 'Cancelled') {
        const res = await authFetch(`/api/admin/orders/${order.id}/cancel`, {
          method: 'POST',
          body: JSON.stringify({ reason: 'Cancelled via Admin Orders dashboard.' }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Failed to cancel order.');
        setActionMessage({
          type: 'success',
          text: data.payment?.refundReviewRequired
            ? 'Order cancelled. Verified BML payment preserved and flagged for refund review.'
            : 'Order cancelled and linked payment updated.',
        });
        return;
      }

      const res = await authFetch(`/api/admin/orders/${order.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: newStatus }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to update order status.');
      }
      setActionMessage({
        type: 'success',
        text: `Order status updated to ${newStatus}.`,
      });

      if (newStatus === 'Shipped') {
        await sendShippingUpdate(order, order.userEmail);
        if (order.telegramChatId) {
          await notifyOrderShipped(order.id, order.telegramChatId);
        }
      }

      if (newStatus === 'Processing' && order.telegramChatId) {
        await notifyPaymentVerified(order.id, order.telegramChatId);
      }
    } catch (error) {
      console.error('Error updating order status:', error);
      setActionMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to update order status.',
      });
    } finally {
      setUpdating(null);
    }
  };

  const handleCollectCod = async (order: Order) => {
    const paymentId = order.paymentId || `pay_${order.id}`;
    setEwityActionBusy(order.id);
    setActionMessage(null);
    try {
      const res = await authFetch(`/api/admin/payments/${paymentId}/collect-cod`, {
        method: 'POST',
        body: JSON.stringify({
          amount: Number(order.total || 0),
          note: 'Cash collected confirmed from Admin Orders drawer.',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to reconcile COD collection.');
      }
      setActionMessage({
        type: data.ewitySettlementStatus === 'needs_manual_review' ? 'error' : 'success',
        text:
          data.ewitySettlementStatus === 'settled'
            ? 'COD collected and recorded in Ewity POS.'
            : `COD marked collected. ${data.settlementReason || 'Waiting for Ewity POS to accept the order before recording payment.'}`,
      });
    } catch (err) {
      setActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'COD reconciliation failed.',
      });
    } finally {
      setEwityActionBusy(null);
    }
  };

  const handleEwitySubmit = async (orderId: string) => {
    setEwityActionBusy(orderId);
    setActionMessage(null);
    try {
      const res = await authFetch(`/api/admin/orders/${orderId}/ewity-submit`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to push order to Ewity POS.');
      }
      if (data.syncStatus === 'failed' || data.syncStatus === 'pending_retry') {
        setActionMessage({
          type: 'error',
          text: data.error || `Ewity submission status: ${data.syncStatus}.`,
        });
      } else {
        setActionMessage({
          type: 'success',
          text: `Order submitted to Ewity POS (${data.ewityOrderNumber || data.ewityOrderId || 'synced'}).`,
        });
      }
    } catch (err) {
      setActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to submit order to Ewity.',
      });
    } finally {
      setEwityActionBusy(null);
    }
  };

  const handleEwityRefresh = async (orderId: string) => {
    setEwityActionBusy(orderId);
    setActionMessage(null);
    try {
      const res = await authFetch(`/api/admin/orders/${orderId}/ewity-sync`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to refresh status from Ewity POS.');
      }
      setActionMessage({
        type: 'success',
        text: `Synced status from Ewity: ${data.ewityStatus || 'updated'} (${data.websiteStatus || 'Processing'}).`,
      });
    } catch (err) {
      setActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to sync status from Ewity.',
      });
    } finally {
      setEwityActionBusy(null);
    }
  };

  const filteredOrders = orders
    .filter((o) => {
      const q = searchTerm.trim().toLowerCase();
      const matchesSearch =
        !q ||
        o.id.toLowerCase().includes(q) ||
        (o.orderNumber || '').toLowerCase().includes(q) ||
        (o.ewityOrderNumber || '').toLowerCase().includes(q) ||
        (o.userEmail || '').toLowerCase().includes(q) ||
        (o.shippingAddress?.fullName || '').toLowerCase().includes(q) ||
        (o.shippingAddress?.phoneNumber || '').toLowerCase().includes(q);

      if (!matchesSearch) return false;
      if (filter === 'delivery' && (o.fulfilmentType || 'delivery') !== 'delivery') return false;
      if (filter === 'pickup' && o.fulfilmentType !== 'pickup') return false;
      if (
        filter === 'ewity_failed' &&
        o.ewitySyncStatus !== 'failed' &&
        o.ewitySyncStatus !== 'pending_retry'
      ) {
        return false;
      }
      if (statusFilter !== 'all' && o.status !== statusFilter) return false;
      if (paymentFilter === 'cod_unpaid') {
        if (!(o.paymentMethod === 'cod' && (o.paymentStatus || 'pending') === 'pending')) return false;
      } else if (paymentFilter !== 'all' && o.paymentMethod !== paymentFilter) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (sortBy === 'total_desc') return Number(b.total || 0) - Number(a.total || 0);
      if (sortBy === 'total_asc') return Number(a.total || 0) - Number(b.total || 0);
      const aMs = a.createdAt?.toDate ? a.createdAt.toDate().getTime() : 0;
      const bMs = b.createdAt?.toDate ? b.createdAt.toDate().getTime() : 0;
      return sortBy === 'oldest' ? aMs - bMs : bMs - aMs;
    });

  const totalPages = Math.max(1, Math.ceil(filteredOrders.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginatedOrders = filteredOrders.slice((safePage - 1) * pageSize, safePage * pageSize);

  const orderSummary = {
    total: orders.length,
    processing: orders.filter((o) => o.status === 'Processing').length,
    unpaidCod: orders.filter(
      (o) => o.paymentMethod === 'cod' && (o.paymentStatus || 'pending') === 'pending' && o.status !== 'Cancelled'
    ).length,
    ewityIssues: orders.filter(
      (o) => o.ewitySyncStatus === 'failed' || o.ewitySyncStatus === 'pending_retry'
    ).length,
  };

  const getStatusIcon = (status: string) => {
    switch (status) {
      case 'Processing': return <Clock size={14} />;
      case 'Shipped': return <Truck size={14} />;
      case 'Delivered': return <CheckCircle2 size={14} />;
      case 'Cancelled': return <XCircle size={14} />;
      default: return null;
    }
  };

  const getStatusStyles = (status: string) => {
    switch (status) {
      case 'Delivered': return 'bg-emerald-50 text-emerald-600 border-emerald-100';
      case 'Shipped': return 'bg-blue-50 text-blue-600 border-blue-100';
      case 'Cancelled': return 'bg-red-50 text-red-600 border-red-100';
      default: return 'bg-orange-50 text-orange-600 border-orange-100';
    }
  };

  return (
    <div className="space-y-10 pb-10">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
        <div>
          <h1 className="text-4xl font-bold tracking-tight text-zinc-900">Orders</h1>
          <p className="text-zinc-500 mt-2 text-lg">
            Track website orders, fulfilment, payment status, and Ewity POS queue sync.
          </p>
        </div>
      </div>

      <AnimatePresence>
        {actionMessage && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className={`p-5 rounded-3xl border flex items-center justify-between gap-4 text-sm font-medium ${
              actionMessage.type === 'success'
                ? 'bg-emerald-50 border-emerald-100 text-emerald-800'
                : 'bg-red-50 border-red-100 text-red-800'
            }`}
          >
            <div className="flex items-center space-x-3">
              {actionMessage.type === 'success' ? (
                <CheckCircle2 size={18} className="flex-shrink-0" />
              ) : (
                <AlertCircle size={18} className="flex-shrink-0" />
              )}
              <span>{actionMessage.text}</span>
            </div>
            <button onClick={() => setActionMessage(null)} className="p-1 hover:opacity-70">
              <X size={16} />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Compact Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 tabular-nums">
        {[
          { label: 'Total Orders', value: orderSummary.total },
          { label: 'Processing', value: orderSummary.processing },
          { label: 'Unpaid COD', value: orderSummary.unpaidCod },
          { label: 'Ewity Sync Issues', value: orderSummary.ewityIssues, alert: orderSummary.ewityIssues > 0 },
        ].map((s) => (
          <div key={s.label} className="bg-white rounded-2xl border border-zinc-200 px-5 py-4">
            <p className="text-xs text-zinc-500">{s.label}</p>
            <p className={`text-2xl font-bold mt-1 ${s.alert ? 'text-red-700' : 'text-zinc-900'}`}>
              {s.value}
            </p>
          </div>
        ))}
      </div>

      {loadError && (
        <div role="alert" className="p-4 rounded-2xl border border-red-200 bg-red-50 text-red-800 text-sm flex items-center gap-3">
          <AlertCircle size={18} className="shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      <div className="bg-white rounded-[32px] border border-zinc-200 shadow-sm overflow-hidden">
        <div className="p-6 border-b border-zinc-100 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="relative w-full lg:w-96">
              <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-zinc-400" size={18} />
              <input
                type="search"
                aria-label="Search orders"
                placeholder="Search order #, Ewity ref, email, phone..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-11 pr-4 py-2.5 bg-zinc-50 border border-zinc-200 rounded-xl text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Filter by order status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
                className="px-3 py-2.5 bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
              >
                <option value="all">All Statuses</option>
                <option value="Processing">Processing</option>
                <option value="Shipped">Shipped</option>
                <option value="Delivered">Delivered</option>
                <option value="Cancelled">Cancelled</option>
              </select>

              <select
                aria-label="Filter by payment method"
                value={paymentFilter}
                onChange={(e) => setPaymentFilter(e.target.value as PaymentFilter)}
                className="px-3 py-2.5 bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
              >
                <option value="all">All Payments</option>
                <option value="cod">COD</option>
                <option value="cod_unpaid">Unpaid COD</option>
                <option value="bank_transfer">Bank Transfer</option>
                <option value="bml">BML Gateway</option>
              </select>

              <select
                aria-label="Sort orders"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as OrderSort)}
                className="px-3 py-2.5 bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
              >
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest first</option>
                <option value="total_desc">Highest total</option>
                <option value="total_asc">Lowest total</option>
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Fulfilment and sync filter">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'delivery', label: 'Delivery' },
                { id: 'pickup', label: 'Pickup' },
                { id: 'ewity_failed', label: 'Ewity Issues' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                aria-pressed={filter === tab.id}
                className={`px-3.5 py-2 rounded-xl text-xs font-semibold transition-colors border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20 ${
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
                <th className="px-8 py-6">Order</th>
                <th className="px-6 py-6">Customer</th>
                <th className="px-6 py-6">Payment</th>
                <th className="px-6 py-6">Ewity POS</th>
                <th className="px-6 py-6">Total</th>
                <th className="px-6 py-6">Status</th>
                <th className="px-8 py-6 text-right">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-50">
              {loading ? (
                [1, 2, 3, 4].map((i) => (
                  <tr key={i} className="animate-pulse">
                    <td className="px-8 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-28" /></td>
                    <td className="px-6 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-40" /></td>
                    <td className="px-6 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-28" /></td>
                    <td className="px-6 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-28" /></td>
                    <td className="px-6 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-20" /></td>
                    <td className="px-6 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-28" /></td>
                    <td className="px-8 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-10 ml-auto" /></td>
                  </tr>
                ))
              ) : paginatedOrders.length > 0 ? (
                paginatedOrders.map((order) => {
                  const syncBadge = getEwitySyncBadge(order.ewitySyncStatus);
                  return (
                    <tr key={order.id} className="group hover:bg-zinc-50/50 transition-all duration-200">
                      <td className="px-8 py-6">
                        <div className="flex flex-col">
                          <span className="text-sm font-bold font-mono text-zinc-900">
                            {order.orderNumber || `#${order.id.slice(-6).toUpperCase()}`}
                          </span>
                          <div className="flex items-center gap-2 mt-1">
                            <span className="text-[10px] text-zinc-400 font-bold uppercase tracking-wider">
                              {order.createdAt?.toDate ? order.createdAt.toDate().toLocaleDateString() : '—'}
                            </span>
                            <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 flex items-center gap-1">
                              {order.fulfilmentType === 'pickup' ? <Store size={10} /> : <MapPin size={10} />}
                              {order.fulfilmentType === 'pickup' ? 'Pickup' : 'Delivery'}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td className="px-6 py-6">
                        <div className="flex flex-col">
                          <span className="text-sm font-bold text-zinc-900">
                            {order.shippingAddress?.fullName || order.userEmail}
                          </span>
                          <span className="text-[11px] text-zinc-500 mt-0.5 truncate max-w-[180px]">
                            {order.userEmail}
                          </span>
                        </div>
                      </td>
                      <td className="px-6 py-6">
                        <div className="flex items-center space-x-3">
                          <div className={`p-2 rounded-xl border ${order.paymentMethod === 'bank_transfer' ? 'bg-purple-50 text-purple-600 border-purple-100' : order.paymentMethod === 'bml' ? 'bg-sky-50 text-sky-600 border-sky-100' : 'bg-orange-50 text-orange-600 border-orange-100'}`}>
                            {order.paymentMethod === 'cod' ? <Banknote size={15} /> : <CreditCard size={15} />}
                          </div>
                          <div className="flex flex-col">
                            <span className="text-[10px] font-bold uppercase tracking-widest text-zinc-900">
                              {order.paymentMethod === 'bank_transfer' ? 'Bank Transfer' : order.paymentMethod === 'bml' ? 'BML Gateway' : 'COD'}
                            </span>
                            <span className="text-[10px] uppercase tracking-wider text-zinc-400 mt-0.5">
                              {order.paymentStatus === 'pending' ? 'unpaid' : (order.paymentStatus || 'pending').replace(/_/g, ' ')}
                            </span>
                            {isSafeReceiptUrl(order.receiptUrl) && (
                              <a
                                href={order.receiptUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-[10px] font-bold text-blue-600 hover:underline flex items-center space-x-1 mt-0.5"
                              >
                                <ImageIcon size={10} />
                                <span>Receipt</span>
                              </a>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-6 py-6">
                        <div className="flex flex-col items-start gap-1">
                          <span className={`px-2.5 py-1 rounded-full border text-[10px] font-bold uppercase tracking-wider ${syncBadge.className}`}>
                            {syncBadge.label}
                          </span>
                          {order.ewityOrderNumber && (
                            <span className="text-[10px] font-mono text-zinc-600">
                              {order.ewityOrderNumber}
                            </span>
                          )}
                          {order.ewityStatus && (
                            <span className="text-[10px] text-zinc-400 uppercase tracking-wider">
                              POS: {order.ewityStatus}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-6 py-6">
                        <div className="flex flex-col">
                          <span className="text-sm font-bold text-zinc-900">
                            MVR {Number(order.total || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}
                          </span>
                          {order.discountCode && (
                            <span className="text-[10px] font-bold text-emerald-600 uppercase tracking-widest mt-0.5">
                              {order.discountCode} (-MVR {Number(order.discountAmount || 0).toFixed(2)})
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-6 py-6">
                        <div className="relative">
                          <div className={`flex items-center space-x-2 px-3 py-2 rounded-xl border text-[10px] font-bold uppercase tracking-widest ${getStatusStyles(order.status)}`}>
                            {getStatusIcon(order.status)}
                            <select
                              value={order.status}
                              onChange={(e) => handleStatusUpdate(order, e.target.value)}
                              disabled={updating === order.id}
                              className="bg-transparent border-none p-0 focus:ring-0 cursor-pointer disabled:cursor-not-allowed"
                            >
                              <option value="Processing">Processing</option>
                              <option value="Shipped">Shipped</option>
                              <option value="Delivered">Delivered</option>
                              <option value="Cancelled">Cancelled</option>
                            </select>
                          </div>
                          {updating === order.id && (
                            <div className="absolute inset-0 flex items-center justify-center bg-white/50 rounded-xl">
                              <Loader2 className="animate-spin text-zinc-400" size={14} />
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="px-8 py-6 text-right">
                        <button
                          onClick={() => setSelectedOrderId(order.id)}
                          className="p-3 bg-white border border-zinc-200 text-zinc-500 hover:text-zinc-900 hover:border-zinc-900 rounded-xl transition-all shadow-sm"
                          title="View Order Details"
                        >
                          <ExternalLink size={16} />
                        </button>
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr key="empty-orders">
                  <td colSpan={7} className="px-8 py-20 text-center">
                    <div className="flex flex-col items-center max-w-xs mx-auto">
                      <div className="w-20 h-20 bg-zinc-50 rounded-[32px] flex items-center justify-center text-zinc-200 mb-6">
                        <ShoppingBag size={40} />
                      </div>
                      <h3 className="text-xl font-bold text-zinc-900 mb-2">No orders found</h3>
                      <p className="text-zinc-500 text-sm">Try another filter or wait for new customer orders.</p>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          currentPage={safePage}
          totalItems={filteredOrders.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          itemLabel="orders"
        />
      </div>

      {/* Order Details Modal Drawer */}
      <AnimatePresence>
        {selectedOrder && (
          <div className="fixed inset-0 z-[100] flex items-center justify-end p-0 sm:p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setSelectedOrderId(null)}
              className="absolute inset-0 bg-zinc-900/40 backdrop-blur-sm"
            />
            <motion.div
              initial={{ opacity: 0, x: 40 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 40 }}
              className="relative bg-white h-full sm:h-[92vh] sm:rounded-[36px] shadow-2xl w-full max-w-xl flex flex-col overflow-hidden border border-zinc-200"
            >
              <div className="p-8 border-b border-zinc-100 flex items-start justify-between gap-4">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
                    Order Details
                  </p>
                  <h2 className="text-2xl font-bold font-mono text-zinc-900 mt-1">
                    {selectedOrder.orderNumber || `#${selectedOrder.id.slice(-6).toUpperCase()}`}
                  </h2>
                </div>
                <button
                  onClick={() => setSelectedOrderId(null)}
                  className="p-2.5 rounded-xl bg-zinc-100 text-zinc-500 hover:text-zinc-900"
                >
                  <X size={18} />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-8 space-y-8">
                {/* Ewity Integration Box */}
                <div className="p-5 bg-zinc-50 border border-zinc-200 rounded-3xl space-y-4">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-500">
                      Ewity POS Integration
                    </span>
                    <span
                      className={`px-2.5 py-1 rounded-full border text-[10px] font-bold uppercase tracking-wider ${
                        getEwitySyncBadge(selectedOrder.ewitySyncStatus).className
                      }`}
                    >
                      {getEwitySyncBadge(selectedOrder.ewitySyncStatus).label}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <div>
                      <p className="text-zinc-400">Ewity Order Ref</p>
                      <p className="font-mono font-bold text-zinc-900">
                        {selectedOrder.ewityOrderNumber || selectedOrder.ewityOrderId || '—'}
                      </p>
                    </div>
                    <div>
                      <p className="text-zinc-400">POS Status</p>
                      <p className="font-bold text-zinc-900 uppercase">
                        {selectedOrder.ewityStatus || '—'}
                      </p>
                    </div>
                    <div>
                      <p className="text-zinc-400">Bill ID</p>
                      <p className="font-mono text-zinc-700">{selectedOrder.ewityBillId || 'Not billed yet'}</p>
                    </div>
                    <div>
                      <p className="text-zinc-400">Sync Attempts</p>
                      <p className="font-bold text-zinc-900">{selectedOrder.ewitySyncAttempts ?? 0}</p>
                    </div>
                  </div>
                  {selectedOrder.ewitySyncError && (
                    <p className="text-xs font-mono text-red-700 bg-red-50 border border-red-100 rounded-2xl p-3 break-words">
                      {selectedOrder.ewitySyncError}
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2 pt-1">
                    {!selectedOrder.ewityOrderId ? (
                      <button
                        onClick={() => handleEwitySubmit(selectedOrder.id)}
                        disabled={ewityActionBusy === selectedOrder.id}
                        className="px-4 py-2.5 bg-zinc-900 text-white rounded-xl text-xs font-bold hover:bg-zinc-800 disabled:opacity-50 flex items-center space-x-2"
                      >
                        {ewityActionBusy === selectedOrder.id ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <Send size={14} />
                        )}
                        <span>Push to Ewity POS</span>
                      </button>
                    ) : (
                      <button
                        onClick={() => handleEwityRefresh(selectedOrder.id)}
                        disabled={ewityActionBusy === selectedOrder.id}
                        className="px-4 py-2.5 bg-zinc-900 text-white rounded-xl text-xs font-bold hover:bg-zinc-800 disabled:opacity-50 flex items-center space-x-2"
                      >
                        {ewityActionBusy === selectedOrder.id ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <RefreshCw size={14} />
                        )}
                        <span>Refresh Status from Ewity</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Payment & Reconciliation Box */}
                <div className="p-5 bg-zinc-50 border border-zinc-200 rounded-3xl space-y-4">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-500">
                      Payment & Settlement
                    </span>
                    <span className={`px-2.5 py-1 rounded-full border text-[10px] font-bold uppercase tracking-wider ${
                      selectedOrder.paymentStatus === 'successful' || selectedOrder.paymentStatus === 'paid'
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-100'
                        : selectedOrder.paymentStatus === 'cancelled' || selectedOrder.paymentStatus === 'failed'
                        ? 'bg-red-50 text-red-700 border-red-100'
                        : selectedOrder.paymentStatus === 'awaiting_ewity_settlement'
                        ? 'bg-blue-50 text-blue-700 border-blue-100'
                        : 'bg-amber-50 text-amber-700 border-amber-100'
                    }`}>
                      {selectedOrder.paymentStatus === 'pending'
                        ? 'Unpaid'
                        : (selectedOrder.paymentStatus || 'pending').replace(/_/g, ' ')}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <div>
                      <p className="text-zinc-400">Method</p>
                      <p className="font-bold text-zinc-900 uppercase">
                        {selectedOrder.paymentMethod === 'bank_transfer'
                          ? 'Bank Transfer'
                          : selectedOrder.paymentMethod === 'bml'
                          ? 'BML Gateway'
                          : 'Cash on Delivery'}
                      </p>
                    </div>
                    <div>
                      <p className="text-zinc-400">Reference</p>
                      <p className="font-mono text-zinc-800">{selectedOrder.paymentReference || '—'}</p>
                    </div>
                    <div>
                      <p className="text-zinc-400">Ewity Settlement</p>
                      <p className="font-bold text-zinc-900 capitalize">
                        {(selectedOrder.ewitySettlementStatus || 'pending').replace(/_/g, ' ')}
                      </p>
                    </div>
                    <div>
                      <p className="text-zinc-400">Refund Status</p>
                      <p className={`font-bold capitalize ${selectedOrder.refundStatus === 'review_required' ? 'text-red-600' : 'text-zinc-900'}`}>
                        {(selectedOrder.refundStatus || 'none').replace(/_/g, ' ')}
                      </p>
                    </div>
                  </div>
                  {isSafeReceiptUrl(selectedOrder.receiptUrl) && (
                    <div className="pt-2 border-t border-zinc-200/70 space-y-2">
                      <p className="text-[11px] font-semibold text-zinc-500">Uploaded Transfer Receipt</p>
                      <a
                        href={selectedOrder.receiptUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-2 text-xs font-semibold text-blue-700 hover:underline"
                      >
                        <ImageIcon size={14} /> Open receipt in new tab
                      </a>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    {selectedOrder.paymentMethod === 'cod' &&
                      selectedOrder.paymentStatus === 'pending' &&
                      selectedOrder.status !== 'Cancelled' && (
                        <button
                          type="button"
                          onClick={() => handleCollectCod(selectedOrder)}
                          disabled={ewityActionBusy === selectedOrder.id}
                          className="px-4 py-2.5 bg-emerald-600 text-white rounded-xl text-xs font-bold hover:bg-emerald-700 disabled:opacity-50 flex items-center space-x-2"
                        >
                          {ewityActionBusy === selectedOrder.id ? (
                            <Loader2 size={14} className="animate-spin" />
                          ) : (
                            <CheckCircle2 size={14} />
                          )}
                          <span>Mark COD Collected (MVR {Number(selectedOrder.total || 0).toFixed(2)})</span>
                        </button>
                      )}
                    <Link
                      to="/admin/payments"
                      className="text-xs font-semibold text-zinc-600 hover:text-zinc-900 hover:underline"
                    >
                      Open in Payments Console →
                    </Link>
                  </div>
                </div>

                {/* Customer & Shipping */}
                <div className="space-y-3">
                  <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
                    Customer & {selectedOrder.fulfilmentType === 'pickup' ? 'Pickup' : 'Delivery'}
                  </p>
                  <div className="p-5 bg-white border border-zinc-200 rounded-3xl space-y-2 text-sm">
                    <p className="font-bold text-zinc-900">{selectedOrder.shippingAddress?.fullName || '—'}</p>
                    <p className="text-zinc-600">{selectedOrder.userEmail}</p>
                    <p className="font-mono text-zinc-700">{selectedOrder.shippingAddress?.phoneNumber || '—'}</p>
                    <p className="text-zinc-600">
                      {selectedOrder.fulfilmentType === 'pickup'
                        ? 'Store Pickup'
                        : [
                            selectedOrder.shippingAddress?.streetAddress,
                            selectedOrder.shippingAddress?.island,
                            selectedOrder.shippingAddress?.boatName
                              ? `Boat: ${selectedOrder.shippingAddress.boatName}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(', ') || '—'}
                    </p>
                    {(selectedOrder.customerNotes || selectedOrder.shippingAddress?.message) && (
                      <p className="text-xs italic text-zinc-500 pt-2 border-t border-zinc-100">
                        Note: {selectedOrder.customerNotes || selectedOrder.shippingAddress?.message}
                      </p>
                    )}
                  </div>
                </div>

                {/* Items */}
                <div className="space-y-3">
                  <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
                    Items ({selectedOrder.items?.length || 0})
                  </p>
                  <div className="space-y-3">
                    {(selectedOrder.items || []).map((item, idx) => (
                      <div key={idx} className="flex items-center justify-between p-4 bg-zinc-50 rounded-2xl gap-4">
                        <div className="min-w-0">
                          <p className="text-sm font-bold text-zinc-900 truncate">{item.name}</p>
                          <p className="text-xs text-zinc-500">
                            Qty: {item.quantity} × MVR {Number(item.price || 0).toFixed(2)}
                            {item.ewityVariantId ? ` · Ewity #${item.ewityVariantId}` : ''}
                          </p>
                        </div>
                        <p className="text-sm font-bold text-zinc-900 flex-shrink-0">
                          MVR {(Number(item.price || 0) * Number(item.quantity || 0)).toFixed(2)}
                        </p>
                      </div>
                    ))}
                  </div>
                  <div className="flex justify-between items-center pt-3 border-t border-zinc-100">
                    <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">Total</span>
                    <span className="text-xl font-bold text-zinc-900">
                      MVR {Number(selectedOrder.total || 0).toFixed(2)}
                    </span>
                  </div>
                </div>

                {/* Status History */}
                {Array.isArray(selectedOrder.statusHistory) && selectedOrder.statusHistory.length > 0 && (
                  <div className="space-y-3">
                    <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
                      Status Timeline
                    </p>
                    <div className="space-y-2">
                      {selectedOrder.statusHistory.map((evt, idx) => (
                        <div key={idx} className="p-3 rounded-2xl border border-zinc-100 bg-zinc-50/70 text-xs flex justify-between gap-4">
                          <div>
                            <p className="font-bold text-zinc-900">
                              {evt.status}
                              {evt.ewityStatus ? ` (${evt.ewityStatus})` : ''}
                            </p>
                            {evt.note && <p className="text-zinc-500 mt-0.5">{evt.note}</p>}
                          </div>
                          <span className="text-[10px] text-zinc-400 whitespace-nowrap">
                            {new Date(evt.at).toLocaleString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
