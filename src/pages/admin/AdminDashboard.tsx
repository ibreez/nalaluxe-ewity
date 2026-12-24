import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertCircle,
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  CreditCard,
  Database,
  DollarSign,
  Package,
  Percent,
  Plug,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  TrendingUp,
  Users,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { authFetch } from '../../utils/apiClient';

type RangeDays = 7 | 30 | 90;

interface OverviewData {
  rangeDays: RangeDays;
  generatedAt: string;
  kpis: {
    totalRevenueAllTime: number;
    periodRevenue: number;
    revenueChangePct: number | null;
    totalOrdersAllTime: number;
    periodOrders: number;
    ordersChangePct: number | null;
    averageOrderValue: number;
    totalCustomers: number;
    newUsersPeriod: number;
    usersChangePct: number | null;
    adminUsersCount: number;
  };
  chart: Array<{ key: string; name: string; revenue: number; orders: number }>;
  orders: {
    total: number;
    cancelled: number;
    byStatus: Record<string, number>;
    fulfilment: { delivery: number; pickup: number };
    ewitySynced: number;
    ewityFailed: number;
    recent: Array<{
      id: string;
      orderNumber: string;
      customerName: string;
      userEmail: string;
      total: number;
      status: string;
      paymentMethod: string;
      paymentStatus: string;
      fulfilmentType: string;
      createdAt: string | null;
    }>;
  };
  payments: {
    totalCount: number;
    collectedAmount: number;
    unpaidCodCount: number;
    unpaidCodAmount: number;
    collectedCodCount: number;
    awaitingEwitySettlementCount: number;
    refundReviewCount: number;
    byMethod: Record<string, { count: number; amount: number }>;
  };
  inventory: {
    totalProducts: number;
    totalCategories: number;
    inStockCount: number;
    lowStockCount: number;
    outOfStockCount: number;
    ewitySyncedProductsCount: number;
    lowStockItems: Array<{
      id: string;
      name: string;
      stock: number;
      price: number;
      imageUrl: string | null;
      category: string;
    }>;
  };
  customers: {
    total: number;
    admins: number;
    repeatBuyers: number;
    topCustomers: Array<{
      id: string;
      name: string;
      email: string;
      orders: number;
      spend: number;
    }>;
  };
  integrations: {
    ewity: {
      configured: boolean;
      hasToken: boolean;
      hasLocationId: boolean;
      webhookConfigured: boolean;
      lastSyncStatus: string | null;
      lastSyncAt: string | null;
      failedOrdersCount: number;
      managedBy?: 'ewity-sync' | 'local';
      serviceStatus?: 'available' | 'unavailable';
      statusMessage?: string | null;
    };
    bml: {
      configured: boolean;
      enabled: boolean;
      available: boolean;
      environment: string;
      statusMessage: string;
    };
    cod: {
      enabled: boolean;
      available: boolean;
    };
  };
  database: {
    healthy: boolean;
    totalIssues: number;
    pendingMigrations: number;
    uniqueConstraints: number;
    orphanedPaymentsCount: number;
    ordersMissingPaymentCount: number;
    recentReconciliationsCount: number;
  };
  recentAuditLogs: Array<{
    id: string;
    action: string;
    target: string;
    actorEmail: string | null;
    actorUid: string | null;
    createdAt: string | null;
  }>;
}

function formatMvr(value: number) {
  return `MVR ${Number(value || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDateTime(iso: string | null) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function statusTextTone(status: string) {
  switch (status) {
    case 'Delivered':
    case 'successful':
    case 'paid':
    case 'matched':
      return 'text-emerald-700';
    case 'Shipped':
    case 'awaiting_ewity_settlement':
      return 'text-blue-700';
    case 'Cancelled':
    case 'failed':
    case 'review_required':
      return 'text-red-700';
    default:
      return 'text-amber-700';
  }
}

export default function AdminDashboard() {
  const [rangeDays, setRangeDays] = useState<RangeDays>(7);
  const [chartMetric, setChartMetric] = useState<'revenue' | 'orders'>('revenue');
  const [data, setData] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadOverview = useCallback(async (days: RangeDays) => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch(`/api/admin/overview?days=${days}`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json.error || 'Failed to load dashboard overview.');
      }
      setData(json as OverviewData);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load store metrics.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOverview(rangeDays);
  }, [loadOverview, rangeDays]);

  const kpiCards = data
    ? [
        {
          label: `Revenue (${rangeDays}d)`,
          value: formatMvr(data.kpis.periodRevenue),
          subtext: `All-time: ${formatMvr(data.kpis.totalRevenueAllTime)}`,
          changePct: data.kpis.revenueChangePct,
          icon: DollarSign,
          primary: true,
        },
        {
          label: `Orders (${rangeDays}d)`,
          value: String(data.kpis.periodOrders),
          subtext: `${data.kpis.totalOrdersAllTime} total · ${data.orders.byStatus.Processing || 0} processing`,
          changePct: data.kpis.ordersChangePct,
          icon: ShoppingBag,
          primary: false,
        },
        {
          label: 'Average Order Value',
          value: formatMvr(data.kpis.averageOrderValue),
          subtext: `${data.orders.fulfilment.delivery} delivery · ${data.orders.fulfilment.pickup} pickup`,
          changePct: null,
          icon: TrendingUp,
          primary: false,
        },
        {
          label: 'Customers',
          value: String(data.kpis.totalCustomers),
          subtext: `${data.customers.repeatBuyers} repeat · ${data.kpis.adminUsersCount} admin`,
          changePct: data.kpis.usersChangePct,
          icon: Users,
          primary: false,
        },
      ]
    : [];

  return (
    <div className="space-y-8 pb-8">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-zinc-900">
            Dashboard
          </h1>
          <p className="text-sm sm:text-base text-zinc-500 mt-1">
            Live business overview across orders, payments, inventory, integrations, and data integrity.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div
            role="group"
            aria-label="Date range"
            className="inline-flex items-center p-1 bg-zinc-200/70 rounded-xl"
          >
            {([7, 30, 90] as const).map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setRangeDays(d)}
                aria-pressed={rangeDays === d}
                className={`px-3 py-1.5 min-h-[34px] text-xs font-semibold rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20 ${
                  rangeDays === d
                    ? 'bg-white text-zinc-900 shadow-sm'
                    : 'text-zinc-600 hover:text-zinc-900'
                }`}
              >
                {d}d
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => loadOverview(rangeDays)}
            disabled={loading}
            aria-label="Refresh dashboard metrics"
            className="inline-flex items-center gap-2 px-4 py-2 min-h-[42px] bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Error State */}
      {error && (
        <div
          role="alert"
          className="p-4 rounded-2xl border border-red-200 bg-red-50 text-red-800 text-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2.5">
            <AlertCircle size={18} className="shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => loadOverview(rangeDays)}
            className="px-3.5 py-1.5 rounded-xl bg-red-600 text-white text-xs font-semibold hover:bg-red-700 self-start sm:self-auto"
          >
            Retry
          </button>
        </div>
      )}

      {/* Loading Skeleton */}
      {loading && !data ? (
        <div className="space-y-6" aria-busy="true" aria-label="Loading dashboard metrics">
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-5">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="h-36 bg-white rounded-[28px] border border-zinc-200 animate-pulse" />
            ))}
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 h-96 bg-white rounded-[32px] border border-zinc-200 animate-pulse" />
            <div className="h-96 bg-white rounded-[32px] border border-zinc-200 animate-pulse" />
          </div>
        </div>
      ) : data ? (
        <>
          {/* KPI Row */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-5">
            {kpiCards.map((card) => (
              <div
                key={card.label}
                className={`p-6 rounded-[28px] flex flex-col justify-between ${
                  card.primary
                    ? 'bg-zinc-900 text-white'
                    : 'bg-white text-zinc-900 border border-zinc-200'
                }`}
              >
                <div className="flex items-start justify-between gap-2 mb-5">
                  <span
                    className={`text-xs font-semibold ${
                      card.primary ? 'text-zinc-300' : 'text-zinc-500'
                    }`}
                  >
                    {card.label}
                  </span>
                  <card.icon
                    size={18}
                    className={card.primary ? 'text-zinc-400 shrink-0' : 'text-zinc-400 shrink-0'}
                  />
                </div>
                <div>
                  <p className="text-2xl sm:text-3xl font-bold tracking-tight tabular-nums">
                    {card.value}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className={card.primary ? 'text-zinc-400' : 'text-zinc-500'}>
                      {card.subtext}
                    </span>
                    {card.changePct !== null && (
                      <span
                        className={`inline-flex items-center gap-0.5 font-semibold tabular-nums ${
                          card.changePct >= 0
                            ? card.primary
                              ? 'text-emerald-300'
                              : 'text-emerald-700'
                            : card.primary
                            ? 'text-red-300'
                            : 'text-red-700'
                        }`}
                      >
                        {card.changePct >= 0 ? (
                          <ArrowUpRight size={13} />
                        ) : (
                          <ArrowDownRight size={13} />
                        )}
                        {card.changePct >= 0 ? '+' : ''}
                        {card.changePct}%
                      </span>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Trend Chart + Operational Health */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Revenue / Orders Chart */}
            <section className="lg:col-span-2 bg-white p-6 sm:p-8 rounded-[32px] border border-zinc-200 flex flex-col">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6">
                <div>
                  <h2 className="text-lg font-bold text-zinc-900">
                    {chartMetric === 'revenue' ? 'Revenue Trend' : 'Order Volume'}
                  </h2>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    Excludes cancelled orders from revenue. Updated {formatDateTime(data.generatedAt)}.
                  </p>
                </div>
                <div
                  role="group"
                  aria-label="Chart metric"
                  className="inline-flex items-center p-1 bg-zinc-100 rounded-xl self-start"
                >
                  <button
                    type="button"
                    onClick={() => setChartMetric('revenue')}
                    aria-pressed={chartMetric === 'revenue'}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                      chartMetric === 'revenue'
                        ? 'bg-white text-zinc-900 shadow-sm'
                        : 'text-zinc-600 hover:text-zinc-900'
                    }`}
                  >
                    Revenue
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartMetric('orders')}
                    aria-pressed={chartMetric === 'orders'}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                      chartMetric === 'orders'
                        ? 'bg-white text-zinc-900 shadow-sm'
                        : 'text-zinc-600 hover:text-zinc-900'
                    }`}
                  >
                    Orders
                  </button>
                </div>
              </div>

              <div className="h-[300px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={data.chart}>
                    <defs>
                      <linearGradient id="adminChartFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#18181b" stopOpacity={0.12} />
                        <stop offset="95%" stopColor="#18181b" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f4f4f5" />
                    <XAxis
                      dataKey="name"
                      axisLine={false}
                      tickLine={false}
                      tick={{ fill: '#71717a', fontSize: 11, fontWeight: 500 }}
                      minTickGap={16}
                    />
                    <YAxis
                      axisLine={false}
                      tickLine={false}
                      tick={{ fill: '#71717a', fontSize: 11, fontWeight: 500 }}
                      allowDecimals={false}
                      tickFormatter={(v) => (chartMetric === 'revenue' ? `${v}` : `${v}`)}
                      width={48}
                    />
                    <Tooltip
                      formatter={(val: number) =>
                        chartMetric === 'revenue' ? [formatMvr(val), 'Revenue'] : [val, 'Orders']
                      }
                      contentStyle={{
                        backgroundColor: '#fff',
                        borderRadius: '14px',
                        border: '1px solid #e4e4e7',
                        fontSize: '12px',
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey={chartMetric}
                      stroke="#18181b"
                      strokeWidth={2.5}
                      fillOpacity={1}
                      fill="url(#adminChartFill)"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </section>

            {/* Payments & Quick Actions */}
            <section className="flex flex-col gap-6">
              <div className="bg-white p-6 rounded-[32px] border border-zinc-200 flex-1 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <h2 className="text-base font-bold text-zinc-900">Payments Summary</h2>
                    <Link
                      to="/admin/payments"
                      className="text-xs font-semibold text-zinc-500 hover:text-zinc-900 inline-flex items-center gap-1"
                    >
                      Manage <ArrowRight size={13} />
                    </Link>
                  </div>
                  <dl className="divide-y divide-zinc-100 text-sm">
                    <div className="py-2.5 flex justify-between gap-2">
                      <dt className="text-zinc-500">Unpaid COD</dt>
                      <dd className="font-semibold text-zinc-900 tabular-nums text-right">
                        {data.payments.unpaidCodCount} · {formatMvr(data.payments.unpaidCodAmount)}
                      </dd>
                    </div>
                    <div className="py-2.5 flex justify-between gap-2">
                      <dt className="text-zinc-500">Collected / Verified</dt>
                      <dd className="font-semibold text-emerald-700 tabular-nums">
                        {formatMvr(data.payments.collectedAmount)}
                      </dd>
                    </div>
                    <div className="py-2.5 flex justify-between gap-2">
                      <dt className="text-zinc-500">Awaiting Ewity bill</dt>
                      <dd className="font-semibold text-zinc-900 tabular-nums">
                        {data.payments.awaitingEwitySettlementCount}
                      </dd>
                    </div>
                    <div className="py-2.5 flex justify-between gap-2">
                      <dt className="text-zinc-500">Refund reviews</dt>
                      <dd
                        className={`font-semibold tabular-nums ${
                          data.payments.refundReviewCount > 0 ? 'text-red-700' : 'text-zinc-900'
                        }`}
                      >
                        {data.payments.refundReviewCount}
                      </dd>
                    </div>
                  </dl>
                </div>

                <div className="mt-5 pt-4 border-t border-zinc-100 text-xs text-zinc-500 flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
                  <span>COD: {data.payments.byMethod.cod?.count || 0}</span>
                  <span>Transfer: {data.payments.byMethod.bank_transfer?.count || 0}</span>
                  <span>BML: {data.payments.byMethod.bml?.count || 0}</span>
                </div>
              </div>

              <div className="bg-zinc-900 p-6 rounded-[32px] text-white">
                <h2 className="text-base font-bold mb-4">Quick Actions</h2>
                <div className="grid grid-cols-2 gap-3">
                  <Link
                    to="/admin/products/add"
                    className="bg-white/10 hover:bg-white/20 p-3.5 rounded-2xl transition-colors flex flex-col items-center gap-1.5 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
                  >
                    <Package size={18} />
                    <span className="text-xs font-semibold">Add Product</span>
                  </Link>
                  <Link
                    to="/admin/discounts"
                    className="bg-white/10 hover:bg-white/20 p-3.5 rounded-2xl transition-colors flex flex-col items-center gap-1.5 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
                  >
                    <Percent size={18} />
                    <span className="text-xs font-semibold">Discounts</span>
                  </Link>
                </div>
              </div>
            </section>
          </div>

          {/* Integration Status & Data Integrity Row */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {/* Ewity POS */}
            <section className="bg-white p-6 rounded-[28px] border border-zinc-200 flex flex-col justify-between gap-4">
              <div>
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-sm font-bold text-zinc-900 inline-flex items-center gap-2">
                    <Plug size={16} className="text-zinc-400" /> Ewity POS
                  </h2>
                  <span
                    className={`text-xs font-semibold ${
                      data.integrations.ewity.managedBy === 'ewity-sync' &&
                      data.integrations.ewity.serviceStatus === 'unavailable'
                        ? 'text-amber-700'
                        : data.integrations.ewity.configured
                        ? 'text-emerald-700'
                        : 'text-amber-700'
                    }`}
                  >
                    {data.integrations.ewity.managedBy === 'ewity-sync'
                      ? data.integrations.ewity.serviceStatus === 'unavailable'
                        ? 'ewity-sync unavailable'
                        : data.integrations.ewity.configured
                        ? 'Connected via ewity-sync'
                        : 'Awaiting setup (ewity-sync)'
                      : data.integrations.ewity.configured
                      ? 'Configured'
                      : 'Awaiting credentials'}
                  </span>
                </div>
                <p className="text-xs text-zinc-500 leading-relaxed">
                  {data.inventory.ewitySyncedProductsCount} synced products ·{' '}
                  {data.orders.ewitySynced} synced orders ·{' '}
                  {data.integrations.ewity.failedOrdersCount} failed
                </p>
                <p className="text-xs text-zinc-400 mt-1.5">
                  Last sync: {data.integrations.ewity.lastSyncStatus || 'None yet'}
                  {data.integrations.ewity.lastSyncAt
                    ? ` · ${formatDateTime(data.integrations.ewity.lastSyncAt)}`
                    : ''}
                </p>
                {data.integrations.ewity.managedBy === 'ewity-sync' &&
                  data.integrations.ewity.statusMessage && (
                    <p className="text-[11px] text-zinc-400 mt-1">
                      {data.integrations.ewity.statusMessage}
                    </p>
                  )}
              </div>
              <Link
                to="/admin/integrations/ewity"
                className="text-xs font-semibold text-zinc-900 hover:underline inline-flex items-center gap-1"
              >
                Open Ewity settings <ArrowRight size={13} />
              </Link>
            </section>

            {/* Bank of Maldives (BML) */}
            <section className="bg-white p-6 rounded-[28px] border border-zinc-200 flex flex-col justify-between gap-4">
              <div>
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-sm font-bold text-zinc-900 inline-flex items-center gap-2">
                    <CreditCard size={16} className="text-zinc-400" /> BML Gateway
                  </h2>
                  <span
                    className={`text-xs font-semibold ${
                      data.integrations.bml.available ? 'text-emerald-700' : 'text-zinc-500'
                    }`}
                  >
                    {data.integrations.bml.available
                      ? 'Active'
                      : data.integrations.bml.configured
                      ? 'Spec pending'
                      : 'Not configured'}
                  </span>
                </div>
                <p className="text-xs text-zinc-500 leading-relaxed">
                  {data.integrations.bml.statusMessage}
                </p>
                <p className="text-xs text-zinc-400 mt-1.5">
                  Environment: {data.integrations.bml.environment} · COD:{' '}
                  {data.integrations.cod.available ? 'Active' : 'Disabled'}
                </p>
              </div>
              <Link
                to="/admin/payments"
                className="text-xs font-semibold text-zinc-900 hover:underline inline-flex items-center gap-1"
              >
                Review payment providers <ArrowRight size={13} />
              </Link>
            </section>

            {/* Database Integrity */}
            <section className="bg-white p-6 rounded-[28px] border border-zinc-200 flex flex-col justify-between gap-4">
              <div>
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-sm font-bold text-zinc-900 inline-flex items-center gap-2">
                    <Database size={16} className="text-zinc-400" /> Data Integrity
                  </h2>
                  <span
                    className={`inline-flex items-center gap-1 text-xs font-semibold ${
                      data.database.healthy ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {data.database.healthy ? <ShieldCheck size={14} /> : <ShieldAlert size={14} />}
                    {data.database.healthy ? 'Healthy' : `${data.database.totalIssues} issues`}
                  </span>
                </div>
                <p className="text-xs text-zinc-500 leading-relaxed tabular-nums">
                  {data.database.uniqueConstraints} unique keys · {data.database.pendingMigrations} pending
                  migrations · {data.database.recentReconciliationsCount} recent reconciliations
                </p>
                <p className="text-xs text-zinc-400 mt-1.5 tabular-nums">
                  Orphaned payments: {data.database.orphanedPaymentsCount} · Missing payment docs:{' '}
                  {data.database.ordersMissingPaymentCount}
                </p>
              </div>
              <Link
                to="/admin/database"
                className="text-xs font-semibold text-zinc-900 hover:underline inline-flex items-center gap-1"
              >
                Open integrity console <ArrowRight size={13} />
              </Link>
            </section>
          </div>

          {/* Orders & Inventory Alerts */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Recent Orders */}
            <section className="lg:col-span-2 bg-white rounded-[32px] border border-zinc-200 overflow-hidden">
              <div className="px-6 py-5 border-b border-zinc-100 flex items-center justify-between">
                <div>
                  <h2 className="text-base font-bold text-zinc-900">Recent Orders</h2>
                  <p className="text-xs text-zinc-500 mt-0.5 tabular-nums">
                    {data.orders.byStatus.Processing || 0} processing ·{' '}
                    {data.orders.byStatus.Shipped || 0} shipped ·{' '}
                    {data.orders.byStatus.Delivered || 0} delivered ·{' '}
                    {data.orders.byStatus.Cancelled || 0} cancelled
                  </p>
                </div>
                <Link
                  to="/admin/orders"
                  className="text-xs font-semibold text-zinc-500 hover:text-zinc-900 inline-flex items-center gap-1"
                >
                  All orders <ArrowRight size={13} />
                </Link>
              </div>

              {data.orders.recent.length === 0 ? (
                <div className="p-10 text-center text-sm text-zinc-500">
                  No orders have been placed yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="text-[11px] font-semibold text-zinc-400 border-b border-zinc-100">
                        <th className="px-6 py-3">Order</th>
                        <th className="px-4 py-3">Customer</th>
                        <th className="px-4 py-3">Payment</th>
                        <th className="px-4 py-3">Status</th>
                        <th className="px-6 py-3 text-right">Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-100 text-sm">
                      {data.orders.recent.map((ord) => (
                        <tr key={ord.id} className="hover:bg-zinc-50/60 transition-colors">
                          <td className="px-6 py-3.5">
                            <span className="font-mono font-semibold text-zinc-900">
                              {ord.orderNumber}
                            </span>
                            <p className="text-[11px] text-zinc-400 mt-0.5">
                              {formatDateTime(ord.createdAt)} · {ord.fulfilmentType}
                            </p>
                          </td>
                          <td className="px-4 py-3.5">
                            <p className="font-medium text-zinc-900 truncate max-w-[160px]">
                              {ord.customerName}
                            </p>
                            <p className="text-[11px] text-zinc-500 truncate max-w-[160px]">
                              {ord.userEmail}
                            </p>
                          </td>
                          <td className="px-4 py-3.5 text-xs">
                            <span className="font-medium text-zinc-700 uppercase">
                              {ord.paymentMethod === 'bank_transfer' ? 'Transfer' : ord.paymentMethod}
                            </span>
                            <span className={`block mt-0.5 ${statusTextTone(ord.paymentStatus)}`}>
                              {ord.paymentStatus === 'pending'
                                ? 'Unpaid'
                                : ord.paymentStatus.replace(/_/g, ' ')}
                            </span>
                          </td>
                          <td className="px-4 py-3.5 text-xs font-semibold">
                            <span className={statusTextTone(ord.status)}>{ord.status}</span>
                          </td>
                          <td className="px-6 py-3.5 text-right font-semibold tabular-nums text-zinc-900 whitespace-nowrap">
                            {formatMvr(ord.total)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Inventory Health & Low Stock */}
            <section className="bg-white rounded-[32px] border border-zinc-200 p-6 flex flex-col">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h2 className="text-base font-bold text-zinc-900">Inventory Health</h2>
                  <p className="text-xs text-zinc-500 mt-0.5 tabular-nums">
                    {data.inventory.totalProducts} products · {data.inventory.totalCategories} categories
                  </p>
                </div>
                <Link
                  to="/admin/products"
                  className="text-xs font-semibold text-zinc-500 hover:text-zinc-900"
                >
                  View all
                </Link>
              </div>

              <div className="grid grid-cols-3 gap-2 pb-4 mb-4 border-b border-zinc-100 text-center tabular-nums">
                <div>
                  <p className="text-lg font-bold text-emerald-700">{data.inventory.inStockCount}</p>
                  <p className="text-[11px] text-zinc-500">In stock</p>
                </div>
                <div>
                  <p className="text-lg font-bold text-amber-700">{data.inventory.lowStockCount}</p>
                  <p className="text-[11px] text-zinc-500">Low (&lt;10)</p>
                </div>
                <div>
                  <p className="text-lg font-bold text-red-700">{data.inventory.outOfStockCount}</p>
                  <p className="text-[11px] text-zinc-500">Out</p>
                </div>
              </div>

              {data.inventory.lowStockItems.length === 0 ? (
                <p className="text-sm text-zinc-500 py-6 text-center">
                  All products are stocked above threshold.
                </p>
              ) : (
                <ul className="space-y-3">
                  {data.inventory.lowStockItems.map((item) => (
                    <li key={item.id}>
                      <Link
                        to={`/admin/products/edit/${item.id}`}
                        className="flex items-center justify-between gap-3 p-2 -mx-2 rounded-xl hover:bg-zinc-50 transition-colors"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-10 h-10 rounded-xl bg-zinc-100 overflow-hidden shrink-0 border border-zinc-200">
                            {item.imageUrl ? (
                              <img
                                src={item.imageUrl}
                                alt=""
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center text-zinc-400">
                                <Package size={16} />
                              </div>
                            )}
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-zinc-900 truncate">{item.name}</p>
                            <p className="text-xs text-zinc-500 tabular-nums">{formatMvr(item.price)}</p>
                          </div>
                        </div>
                        <span
                          className={`text-xs font-semibold tabular-nums shrink-0 ${
                            item.stock <= 0 ? 'text-red-700' : 'text-amber-700'
                          }`}
                        >
                          {item.stock <= 0 ? 'Out' : `${item.stock} left`}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>

          {/* Top Customers & Recent Admin Activity */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <section className="bg-white rounded-[32px] border border-zinc-200 p-6">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-base font-bold text-zinc-900">Top Customers</h2>
                <Link
                  to="/admin/users"
                  className="text-xs font-semibold text-zinc-500 hover:text-zinc-900 inline-flex items-center gap-1"
                >
                  All users <ArrowRight size={13} />
                </Link>
              </div>
              {data.customers.topCustomers.length === 0 ? (
                <p className="text-sm text-zinc-500 py-6 text-center">
                  No customer order activity yet.
                </p>
              ) : (
                <ul className="divide-y divide-zinc-100 text-sm">
                  {data.customers.topCustomers.map((c) => (
                    <li key={c.id} className="py-3 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-medium text-zinc-900 truncate">{c.name}</p>
                        <p className="text-xs text-zinc-500 truncate">
                          {c.email || 'Guest'} · {c.orders} {c.orders === 1 ? 'order' : 'orders'}
                        </p>
                      </div>
                      <span className="font-semibold text-zinc-900 tabular-nums whitespace-nowrap">
                        {formatMvr(c.spend)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="bg-white rounded-[32px] border border-zinc-200 p-6">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-base font-bold text-zinc-900">Recent Activity & Audit Log</h2>
                <Link
                  to="/admin/database"
                  className="text-xs font-semibold text-zinc-500 hover:text-zinc-900 inline-flex items-center gap-1"
                >
                  Full log <ArrowRight size={13} />
                </Link>
              </div>
              {data.recentAuditLogs.length === 0 ? (
                <p className="text-sm text-zinc-500 py-6 text-center">
                  No recent admin activity recorded.
                </p>
              ) : (
                <ul className="divide-y divide-zinc-100 text-xs">
                  {data.recentAuditLogs.slice(0, 6).map((log) => (
                    <li key={log.id} className="py-3 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-mono font-semibold text-zinc-900 truncate">
                          {log.action}
                        </p>
                        <p className="text-zinc-500 mt-0.5 truncate">
                          {log.target} · {log.actorEmail || log.actorUid || 'system'}
                        </p>
                      </div>
                      <span className="text-zinc-400 whitespace-nowrap tabular-nums shrink-0">
                        {formatDateTime(log.createdAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
}
