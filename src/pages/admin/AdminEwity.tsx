import { useState, useEffect, useCallback } from 'react';
import {
  RefreshCw,
  Plug,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Clock,
  Package,
  Copy,
  Check,
  ShieldAlert,
  Loader2,
  ChevronDown,
  ChevronUp,
  Store,
  Save,
  Webhook,
  Activity,
  KeyRound,
  ShieldCheck,
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { authFetch } from '../../utils/apiClient';
import { EwityDashboardState, EwitySyncLog } from '../../types';

interface StoreOption {
  id: string;
  name: string;
}

interface RawEwityLocation {
  id?: string | number;
  online_location_id?: string | number;
  name?: string;
  is_online?: boolean;
  active?: boolean;
}

interface RawEwityStore {
  id?: string | number;
  name?: string;
  online_location_id?: string | number;
  online_locations?: RawEwityLocation[];
  locations?: RawEwityLocation[];
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function extractStoreOptions(stores: RawEwityStore[]): StoreOption[] {
  const options: StoreOption[] = [];
  const seen = new Set<string>();

  for (const store of stores) {
    const nested =
      Array.isArray(store.online_locations) && store.online_locations.length > 0
        ? store.online_locations
        : Array.isArray(store.locations) && store.locations.length > 0
        ? store.locations
        : null;

    if (nested) {
      for (const loc of nested) {
        const locId = String(loc.online_location_id ?? loc.id ?? '').trim();
        if (!locId || seen.has(locId)) continue;
        seen.add(locId);
        const label =
          [store.name, loc.name].filter(Boolean).join(' — ') ||
          `Online Location ${locId}`;
        options.push({
          id: locId,
          name: `${label} (${locId})`,
        });
      }
    } else if (store.online_location_id !== undefined && store.online_location_id !== null) {
      const locId = String(store.online_location_id).trim();
      if (!locId || seen.has(locId)) continue;
      seen.add(locId);
      options.push({
        id: locId,
        name: store.name ? `${store.name} (${locId})` : `Online Location ${locId}`,
      });
    }
  }

  return options;
}

function getSyncBadgeClass(status: EwitySyncLog['status'] | null) {
  switch (status) {
    case 'completed':
      return 'bg-emerald-50 text-emerald-700 border-emerald-100';
    case 'partial':
      return 'bg-amber-50 text-amber-700 border-amber-100';
    case 'failed':
      return 'bg-red-50 text-red-700 border-red-100';
    default:
      return 'bg-zinc-100 text-zinc-600 border-zinc-200';
  }
}

export default function AdminEwity() {
  const [state, setState] = useState<EwityDashboardState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [testingStores, setTestingStores] = useState(false);
  const [stores, setStores] = useState<StoreOption[]>([]);
  const [selectedLocationId, setSelectedLocationId] = useState('');
  const [storeMessage, setStoreMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);

  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null);

  const [generatingCode, setGeneratingCode] = useState(false);
  const [connectCode, setConnectCode] = useState<{
    code: string;
    expiresAt: string;
    expiresInSeconds: number;
    externalAccountId?: string;
  } | null>(null);
  const [connectCodeError, setConnectCodeError] = useState<string | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0);

  const ewitySyncBaseUrl = 'https://ewity-sync-xowxsgulkq-as.a.run.app';
  const webhookUrl = `${ewitySyncBaseUrl}/api/webhooks/ewity`;
  const connectUrl = `${ewitySyncBaseUrl}/api/integrations/ewity/connect`;
  const appUiUrl = `${ewitySyncBaseUrl}/api/integrations/ewity/app-ui`;

  const fetchStatus = useCallback(async () => {
    try {
      setLoadError(null);
      const res = await authFetch('/api/admin/integrations/ewity/status');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to load Ewity integration status.');
      }
      setState(data as EwityDashboardState);
      setSelectedLocationId(
        (prev) =>
          prev ||
          data?.config?.selectedLocationId ||
          data?.config?.onlineLocationId ||
          ''
      );
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load Ewity status.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  const activeCodeExpiresAt = connectCode?.expiresAt ?? '';
  useEffect(() => {
    if (!activeCodeExpiresAt) {
      setRemainingSeconds(0);
      return;
    }
    const expiresMs = new Date(activeCodeExpiresAt).getTime();
    if (Number.isNaN(expiresMs)) {
      setRemainingSeconds(0);
      return;
    }
    const updateRemaining = () => {
      const secs = Math.max(0, Math.floor((expiresMs - Date.now()) / 1000));
      setRemainingSeconds(secs);
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 1000);
    return () => window.clearInterval(timer);
  }, [activeCodeExpiresAt]);

  const handleLoadStores = async () => {
    setTestingStores(true);
    setStoreMessage(null);
    try {
      const res = await authFetch('/api/admin/integrations/ewity/stores');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to connect to Ewity API.');
      }
      const extracted = extractStoreOptions(Array.isArray(data.stores) ? data.stores : []);
      setStores(extracted);
      if (extracted.length > 0) {
        const matchesExisting = extracted.some((s) => s.id === selectedLocationId);
        if (!matchesExisting) {
          setSelectedLocationId(extracted[0].id);
        }
      }
      setStoreMessage({
        type: extracted.length > 0 ? 'success' : 'error',
        text:
          extracted.length > 0
            ? `Connected to Ewity API. Found ${extracted.length} online location${extracted.length === 1 ? '' : 's'}.`
            : 'Connected to Ewity API, but no online locations were returned. Enable Online Ordering on a location in Ewity POS and try again.',
      });
    } catch (err) {
      setStoreMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Connection test failed.',
      });
    } finally {
      setTestingStores(false);
    }
  };

  const handleSaveLocation = async () => {
    const trimmedId = selectedLocationId.trim();
    if (!trimmedId) {
      setStoreMessage({ type: 'error', text: 'Please select or enter an online location ID.' });
      return;
    }

    setSavingConfig(true);
    setStoreMessage(null);
    try {
      const matched = stores.find((s) => s.id === trimmedId);
      const res = await authFetch('/api/admin/integrations/ewity/config', {
        method: 'POST',
        body: JSON.stringify({
          selectedLocationId: trimmedId,
          selectedLocationName: matched?.name || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to save online location.');
      }
      setStoreMessage({ type: 'success', text: 'Online location saved.' });
      await fetchStatus();
    } catch (err) {
      setStoreMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save configuration.',
      });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleManualSync = async () => {
    setSyncing(true);
    setSyncMessage(null);
    try {
      const res = await authFetch('/api/admin/integrations/ewity/sync', {
        method: 'POST',
        body: JSON.stringify({
          locationId: selectedLocationId.trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Catalogue sync failed.');
      }
      const c = data.counts || {};
      setSyncMessage({
        type: data.status === 'failed' ? 'error' : 'success',
        text: `Sync ${data.status}: ${c.fetched ?? 0} fetched, ${c.created ?? 0} created, ${c.updated ?? 0} updated, ${c.deactivated ?? 0} deactivated${c.failed ? `, ${c.failed} failed` : ''}.`,
      });
      await fetchStatus();
    } catch (err) {
      setSyncMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Catalogue sync failed.',
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      // Clipboard may be blocked in certain iframe contexts
    }
  };

  const handleGenerateConnectCode = async () => {
    setGeneratingCode(true);
    setConnectCodeError(null);
    try {
      const res = await authFetch('/api/admin/integrations/ewity/connection-code', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to generate connection code.');
      }
      if (typeof data.code !== 'string' || typeof data.expiresAt !== 'string') {
        throw new Error('Unexpected response while generating connection code.');
      }
      setConnectCode({
        code: data.code,
        expiresAt: data.expiresAt,
        expiresInSeconds:
          typeof data.expiresInSeconds === 'number' ? data.expiresInSeconds : 600,
        externalAccountId:
          typeof data.externalAccountId === 'string' ? data.externalAccountId : undefined,
      });
    } catch (err) {
      setConnectCodeError(
        err instanceof Error ? err.message : 'Unable to generate connection code.'
      );
    } finally {
      setGeneratingCode(false);
    }
  };

  const formatCountdown = (totalSeconds: number) => {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  };

  const isConnectCodeExpired = Boolean(connectCode) && remainingSeconds <= 0;

  const checklist = state
    ? [
        {
          name: 'EWITY_API_BASE_URL',
          label: 'Platform API Base URL',
          ok: Boolean(state.config.baseUrl),
          detail: state.config.baseUrl,
          required: true,
        },
        {
          name: 'EWITY_PLATFORM_TOKEN',
          label: 'Platform Bearer Token',
          ok: state.config.hasToken,
          detail: state.config.hasToken ? 'Configured (server-side)' : 'Missing environment variable',
          required: true,
        },
        {
          name: 'EWITY_ONLINE_LOCATION_ID',
          label: 'Online Location ID',
          ok: Boolean(state.config.selectedLocationId || state.config.hasOnlineLocationId),
          detail:
            state.config.selectedLocationName ||
            state.config.selectedLocationId ||
            state.config.onlineLocationId ||
            'Not selected yet',
          required: true,
        },
        {
          name: 'EWITY_WEBHOOK_SECRET',
          label: 'Webhook Signing Secret',
          ok: state.config.hasWebhookSecret,
          detail: state.config.hasWebhookSecret
            ? 'Configured (HMAC-SHA256 verified)'
            : 'Required for real-time webhook updates',
          required: false,
        },
      ]
    : [];

  const isSyncReady = Boolean(
    state &&
      state.config.hasToken &&
      (state.config.selectedLocationId || state.config.hasOnlineLocationId) &&
      !state.iamError &&
      !state.status.isRunning
  );

  if (loading) {
    return (
      <div className="flex items-center justify-center py-32">
        <Loader2 className="animate-spin text-zinc-400" size={32} />
      </div>
    );
  }

  return (
    <div className="space-y-10 pb-12">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
        <div>
          <div className="flex items-center space-x-3 mb-2">
            <div className="w-10 h-10 bg-zinc-900 text-white rounded-2xl flex items-center justify-center">
              <Plug size={20} />
            </div>
            <h1 className="text-4xl font-bold tracking-tight text-zinc-900">Ewity POS</h1>
          </div>
          <p className="text-zinc-500 text-lg">
            Online Ordering Platform API (<span className="font-mono text-sm">platform-v1</span>) catalogue sync and webhook status.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <button
            onClick={fetchStatus}
            disabled={loading}
            className="px-5 py-3.5 bg-white border border-zinc-200 text-zinc-700 rounded-2xl font-bold text-sm hover:bg-zinc-50 transition-all flex items-center space-x-2"
          >
            <RefreshCw size={16} />
            <span>Refresh</span>
          </button>
          <button
            onClick={handleManualSync}
            disabled={!isSyncReady || syncing}
            title={
              !state?.config.hasToken
                ? 'Configure EWITY_PLATFORM_TOKEN first'
                : state?.iamError
                ? 'Resolve server Firestore IAM permission first'
                : 'Run full catalogue sync'
            }
            className="px-7 py-3.5 bg-zinc-900 text-white rounded-2xl font-bold text-sm hover:bg-zinc-800 transition-all shadow-lg shadow-zinc-200 disabled:opacity-40 disabled:cursor-not-allowed flex items-center space-x-2"
          >
            {syncing || state?.status.isRunning ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <RefreshCw size={16} />
            )}
            <span>{syncing || state?.status.isRunning ? 'Syncing...' : 'Sync Now'}</span>
          </button>
        </div>
      </div>

      {/* Load error */}
      {loadError && (
        <div className="p-6 bg-red-50 border border-red-100 rounded-3xl flex items-start space-x-4 text-red-800">
          <AlertCircle className="flex-shrink-0 mt-0.5" size={20} />
          <div>
            <p className="font-bold text-sm">Could not load integration status</p>
            <p className="text-sm text-red-700 mt-1">{loadError}</p>
          </div>
        </div>
      )}

      {/* IAM Permission Banner */}
      {state?.iamError && (
        <motion.div
          initial={{ opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          className="p-6 bg-amber-50 border border-amber-200 rounded-3xl flex items-start space-x-4 text-amber-900"
        >
          <ShieldAlert className="flex-shrink-0 mt-0.5 text-amber-600" size={22} />
          <div className="space-y-1">
            <p className="font-bold text-sm">Server-side Firestore permission required</p>
            <p className="text-sm text-amber-800 leading-relaxed">
              The backend service account needs the <span className="font-mono font-semibold">roles/datastore.user</span> IAM role on this Google Cloud project before catalogue sync logs, saved location settings, and server-side checkout can run.
            </p>
            <p className="text-xs font-mono text-amber-700 pt-1">{state.iamError}</p>
          </div>
        </motion.div>
      )}

      {/* Sync Result Message */}
      <AnimatePresence>
        {syncMessage && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className={`p-5 rounded-3xl border flex items-center space-x-3 text-sm font-medium ${
              syncMessage.type === 'success'
                ? 'bg-emerald-50 border-emerald-100 text-emerald-800'
                : 'bg-red-50 border-red-100 text-red-800'
            }`}
          >
            {syncMessage.type === 'success' ? (
              <CheckCircle2 size={18} className="flex-shrink-0" />
            ) : (
              <AlertCircle size={18} className="flex-shrink-0" />
            )}
            <span>{syncMessage.text}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        <div className="bg-white rounded-[32px] border border-zinc-200 p-7 shadow-sm space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
              Connection
            </span>
            <Activity size={16} className="text-zinc-400" />
          </div>
          <div className="flex items-center space-x-2">
            <span
              className={`w-2.5 h-2.5 rounded-full ${
                state?.config.configured ? 'bg-emerald-500' : 'bg-amber-400'
              }`}
            />
            <span className="text-xl font-bold text-zinc-900">
              {state?.config.configured ? 'Ready' : 'Awaiting Setup'}
            </span>
          </div>
          <p className="text-xs text-zinc-500">
            {state?.config.configured
              ? 'Server credentials present'
              : `${state?.config.missingVars.length ?? 0} env var${state?.config.missingVars.length === 1 ? '' : 's'} missing`}
          </p>
        </div>

        <div className="bg-white rounded-[32px] border border-zinc-200 p-7 shadow-sm space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
              Last Successful Sync
            </span>
            <CheckCircle2 size={16} className="text-zinc-400" />
          </div>
          <p className="text-xl font-bold text-zinc-900">
            {formatDateTime(state?.status.lastSuccessAt)}
          </p>
          <p className="text-xs text-zinc-500">
            {state?.status.lastSyncStatus
              ? `Last status: ${state.status.lastSyncStatus}`
              : 'No sync runs recorded yet'}
          </p>
        </div>

        <div className="bg-white rounded-[32px] border border-zinc-200 p-7 shadow-sm space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
              Next Scheduled Sync
            </span>
            <Clock size={16} className="text-zinc-400" />
          </div>
          <p className="text-xl font-bold text-zinc-900">
            {state?.config.schedulerEnabled
              ? state.config.configured
                ? formatDateTime(state.status.nextScheduledSyncAt)
                : 'Paused'
              : 'Disabled'}
          </p>
          <p className="text-xs text-zinc-500">
            Interval: every {state?.config.syncIntervalMinutes ?? 15} min
          </p>
        </div>

        <div className="bg-white rounded-[32px] border border-zinc-200 p-7 shadow-sm space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
              Synced Products
            </span>
            <Package size={16} className="text-zinc-400" />
          </div>
          <p className="text-xl font-bold text-zinc-900">
            {state?.status.totalSyncedProducts ?? 0}
          </p>
          <p className="text-xs text-zinc-500">
            {state?.status.failedSyncCount ?? 0} failed run{state?.status.failedSyncCount === 1 ? '' : 's'}
          </p>
        </div>
      </div>

      {/* Configuration Checklist & Online Location */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        {/* Environment Checklist */}
        <div className="bg-white rounded-[40px] border border-zinc-200 p-8 shadow-sm space-y-6">
          <div>
            <h2 className="text-xl font-bold text-zinc-900">Configuration Checklist</h2>
            <p className="text-sm text-zinc-500 mt-1">
              Secrets are read exclusively from server-side environment variables and are never shown here.
            </p>
          </div>

          <div className="space-y-3">
            {checklist.map((item) => (
              <div
                key={item.name}
                className="flex items-start justify-between p-4 rounded-2xl bg-zinc-50 border border-zinc-100 gap-4"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center space-x-2">
                    <span className="font-mono text-xs font-bold text-zinc-900 truncate">
                      {item.name}
                    </span>
                    {!item.required && (
                      <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                        Webhook
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-zinc-500 truncate">{item.detail}</p>
                </div>
                {item.ok ? (
                  <span className="flex-shrink-0 inline-flex items-center space-x-1 px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 text-[10px] font-bold uppercase tracking-wider border border-emerald-100">
                    <CheckCircle2 size={12} />
                    <span>Set</span>
                  </span>
                ) : (
                  <span className="flex-shrink-0 inline-flex items-center space-x-1 px-2.5 py-1 rounded-full bg-amber-50 text-amber-700 text-[10px] font-bold uppercase tracking-wider border border-amber-100">
                    <AlertTriangle size={12} />
                    <span>Missing</span>
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Online Location Selection */}
        <div className="bg-white rounded-[40px] border border-zinc-200 p-8 shadow-sm space-y-6 flex flex-col justify-between">
          <div className="space-y-5">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-xl font-bold text-zinc-900">Online Location</h2>
                <p className="text-sm text-zinc-500 mt-1">
                  Test your Ewity token and choose which online location feeds the storefront catalogue.
                </p>
              </div>
              <div className="p-3 bg-zinc-50 rounded-2xl border border-zinc-100 text-zinc-500">
                <Store size={20} />
              </div>
            </div>

            <button
              type="button"
              onClick={handleLoadStores}
              disabled={testingStores || !state?.config.hasToken}
              className="w-full py-3.5 px-5 bg-zinc-100 hover:bg-zinc-200 text-zinc-900 rounded-2xl font-bold text-sm transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center space-x-2"
            >
              {testingStores ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Plug size={16} />
              )}
              <span>{testingStores ? 'Connecting...' : 'Test Connection / Load Stores'}</span>
            </button>

            <div className="space-y-2">
              <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
                Selected Location ID
              </label>
              {stores.length > 0 ? (
                <select
                  value={selectedLocationId}
                  onChange={(e) => setSelectedLocationId(e.target.value)}
                  className="w-full px-4 py-3.5 bg-zinc-50 border border-zinc-200 rounded-2xl text-sm font-medium text-zinc-900 focus:outline-none focus:ring-2 focus:ring-zinc-900/10"
                >
                  <option value="">Select an Ewity location...</option>
                  {stores.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} — {s.id}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={selectedLocationId}
                  onChange={(e) => setSelectedLocationId(e.target.value)}
                  placeholder="Enter online location ID (or load stores above)"
                  className="w-full px-4 py-3.5 bg-zinc-50 border border-zinc-200 rounded-2xl text-sm font-mono text-zinc-900 focus:outline-none focus:ring-2 focus:ring-zinc-900/10"
                />
              )}
              {state?.config.selectedLocationId && (
                <p className="text-xs text-zinc-400">
                  Saved override: <span className="font-mono text-zinc-600">{state.config.selectedLocationId}</span>
                </p>
              )}
            </div>

            {storeMessage && (
              <div
                className={`p-4 rounded-2xl border text-xs font-medium flex items-start space-x-2 ${
                  storeMessage.type === 'success'
                    ? 'bg-emerald-50 border-emerald-100 text-emerald-800'
                    : 'bg-red-50 border-red-100 text-red-800'
                }`}
              >
                {storeMessage.type === 'success' ? (
                  <CheckCircle2 size={14} className="mt-0.5 flex-shrink-0" />
                ) : (
                  <AlertCircle size={14} className="mt-0.5 flex-shrink-0" />
                )}
                <span>{storeMessage.text}</span>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={handleSaveLocation}
            disabled={savingConfig || !selectedLocationId.trim() || Boolean(state?.iamError)}
            className="mt-6 w-full py-3.5 px-6 bg-zinc-900 text-white rounded-2xl font-bold text-sm hover:bg-zinc-800 transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center space-x-2"
          >
            {savingConfig ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
            <span>Save Online Location</span>
          </button>
        </div>
      </div>

      {/* Connect Ewity POS Account */}
      <div className="bg-white rounded-[40px] border border-zinc-200 p-8 shadow-sm space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center space-x-2.5">
              <div className="p-2 bg-zinc-900 text-white rounded-xl">
                <KeyRound size={16} />
              </div>
              <h2 className="text-xl font-bold text-zinc-900">Connect Ewity POS Account</h2>
            </div>
            <p className="text-sm text-zinc-500">
              Generate a secure, single-use pairing code to link your Ewity POS app installation to NalaLuxe.
            </p>
          </div>
          <button
            type="button"
            onClick={handleGenerateConnectCode}
            disabled={generatingCode || Boolean(state?.iamError)}
            className="flex-shrink-0 px-6 py-3 bg-zinc-900 text-white rounded-2xl font-bold text-sm hover:bg-zinc-800 transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center space-x-2"
          >
            {generatingCode ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <KeyRound size={16} />
            )}
            <span>
              {generatingCode
                ? 'Generating...'
                : connectCode
                ? 'Generate New Code'
                : 'Generate Connection Code'}
            </span>
          </button>
        </div>

        <ol className="grid grid-cols-1 md:grid-cols-5 gap-3">
          {[
            'Click Generate Connection Code to issue a one-time code.',
            'Copy the generated code with the Copy button.',
            'Open the NalaLuxe app install screen inside Ewity POS.',
            'Paste it into the NalaLuxe Connection Code field and submit.',
            'Verify the account links cleanly before the 10-minute timer ends.',
          ].map((stepText, idx) => (
            <li
              key={idx}
              className="p-4 rounded-2xl bg-zinc-50 border border-zinc-100 space-y-1.5"
            >
              <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-zinc-900 text-white text-[11px] font-bold">
                {idx + 1}
              </span>
              <p className="text-xs text-zinc-700 leading-relaxed">{stepText}</p>
            </li>
          ))}
        </ol>

        {connectCodeError && (
          <div className="p-4 rounded-2xl bg-red-50 border border-red-100 text-red-800 text-xs font-medium flex items-start space-x-2">
            <AlertCircle size={15} className="flex-shrink-0 mt-0.5" />
            <span>{connectCodeError}</span>
          </div>
        )}

        <AnimatePresence>
          {connectCode && (
            <motion.div
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              className={`p-6 rounded-3xl border space-y-4 ${
                isConnectCodeExpired
                  ? 'bg-amber-50 border-amber-200'
                  : 'bg-zinc-50 border-zinc-200'
              }`}
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-500 flex items-center space-x-1.5">
                    <ShieldCheck size={13} />
                    <span>One-Time Pairing Code</span>
                  </span>
                  <p
                    className={`font-mono text-2xl sm:text-3xl font-bold tracking-wider break-all ${
                      isConnectCodeExpired ? 'text-zinc-400 line-through' : 'text-zinc-900'
                    }`}
                  >
                    {connectCode.code}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => handleCopy('pairing_code', connectCode.code)}
                  disabled={isConnectCodeExpired}
                  className="flex-shrink-0 px-5 py-3 bg-white border border-zinc-200 text-zinc-900 rounded-2xl font-bold text-xs hover:bg-zinc-100 transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center space-x-2"
                >
                  {copiedKey === 'pairing_code' ? (
                    <>
                      <Check size={15} className="text-emerald-600" />
                      <span className="text-emerald-600">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy size={15} />
                      <span>Copy Code</span>
                    </>
                  )}
                </button>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-3 border-t border-zinc-200/70 text-xs">
                <div className="flex items-center space-x-2">
                  <span
                    className={`inline-flex items-center space-x-1 px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider border ${
                      isConnectCodeExpired
                        ? 'bg-red-50 text-red-700 border-red-200'
                        : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    }`}
                  >
                    <Clock size={12} />
                    <span>
                      {isConnectCodeExpired
                        ? 'Expired'
                        : `Expires in ${formatCountdown(remainingSeconds)}`}
                    </span>
                  </span>
                  <span className="text-zinc-500">
                    {isConnectCodeExpired
                      ? 'Generate a new code to connect.'
                      : `Valid until ${formatDateTime(connectCode.expiresAt)}`}
                  </span>
                </div>
                <span className="text-amber-700 font-medium">
                  Single-use · 10-minute lifetime · Shown once
                </span>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <p className="text-xs text-zinc-500">
          For security, only a cryptographic hash of each pairing code is stored on the server. Leaving or refreshing this page clears the displayed code—simply generate a new code if needed. Generating a new code never invalidates codes issued by other administrators.
        </p>
      </div>

      {/* Webhook & Connect Endpoints */}
      <div className="bg-white rounded-[40px] border border-zinc-200 p-8 shadow-sm space-y-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-xl font-bold text-zinc-900">Webhook & Connect Endpoints</h2>
            <p className="text-sm text-zinc-500 mt-1">
              Register these HTTPS URLs in your Ewity platform app settings. Webhooks and App UI verify <span className="font-mono text-xs">X-Ewity-Signature</span> via HMAC-SHA256; the Connect endpoint authenticates with Bearer <span className="font-mono text-xs">EWITY_PLATFORM_TOKEN</span>.
            </p>
          </div>
          <span
            className={`flex-shrink-0 px-3 py-1.5 rounded-full text-[10px] font-bold uppercase tracking-wider border ${
              state?.config.webhookConfigured
                ? 'bg-emerald-50 text-emerald-700 border-emerald-100'
                : 'bg-zinc-100 text-zinc-500 border-zinc-200'
            }`}
          >
            {state?.config.webhookConfigured ? 'Secret Verified' : 'Secret Missing'}
          </span>
        </div>

        <div className="p-4 rounded-2xl bg-zinc-50 border border-zinc-200 flex items-start space-x-3">
          <CheckCircle2 size={18} className="text-emerald-600 flex-shrink-0 mt-0.5" />
          <div className="text-xs text-zinc-700 space-y-1">
            <p className="font-bold text-zinc-900">Hosted on dedicated <span className="font-mono">ewity-sync</span> service</p>
            <p>
              Register the <span className="font-mono">ewity-sync</span> HTTPS endpoints below in your Ewity platform app settings. All admin actions on this page continue to use authenticated same-origin requests.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {[
            { key: 'app_ui', label: 'App UI URL', value: appUiUrl },
            { key: 'webhook', label: 'Webhook URL', value: webhookUrl },
            { key: 'connect', label: 'App Connect URL', value: connectUrl },
          ].map((endpoint) => (
            <div
              key={endpoint.key}
              className="p-4 rounded-2xl bg-zinc-50 border border-zinc-100 space-y-2"
            >
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 flex items-center space-x-1.5">
                  <Webhook size={12} />
                  <span>{endpoint.label}</span>
                </span>
                <button
                  type="button"
                  onClick={() => handleCopy(endpoint.key, endpoint.value)}
                  className="text-xs font-bold text-zinc-600 hover:text-zinc-900 flex items-center space-x-1"
                >
                  {copiedKey === endpoint.key ? (
                    <>
                      <Check size={13} className="text-emerald-600" />
                      <span className="text-emerald-600">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy size={13} />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
              <p className="font-mono text-xs text-zinc-800 break-all">{endpoint.value}</p>
            </div>
          ))}
        </div>
      </div>

      {/* Sync History Table */}
      <div className="bg-white rounded-[40px] border border-zinc-200 shadow-sm overflow-hidden">
        <div className="p-8 border-b border-zinc-100 flex items-center justify-between">
          <div>
            <h2 className="text-xl font-bold text-zinc-900">Sync History</h2>
            <p className="text-sm text-zinc-500 mt-1">
              Recent full, scheduled, manual, and webhook catalogue runs.
            </p>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 border-b border-zinc-50">
                <th className="px-8 py-5">Type</th>
                <th className="px-8 py-5">Status</th>
                <th className="px-8 py-5">Fetched</th>
                <th className="px-8 py-5">Created / Updated</th>
                <th className="px-8 py-5">Deactivated / Failed</th>
                <th className="px-8 py-5">Completed</th>
                <th className="px-8 py-5 text-right">Errors</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-50">
              {state?.logs && state.logs.length > 0 ? (
                state.logs.map((log) => {
                  const isExpanded = expandedLogId === log.id;
                  const hasErrors = Array.isArray(log.errors) && log.errors.length > 0;
                  return (
                    <tr key={log.id} className="group hover:bg-zinc-50/50 transition-colors align-top">
                      <td className="px-8 py-5">
                        <div className="flex flex-col">
                          <span className="text-xs font-bold uppercase tracking-wider text-zinc-900">
                            {log.type}
                          </span>
                          <span className="text-[10px] text-zinc-400 font-mono mt-0.5">
                            {log.locationId || '—'}
                          </span>
                        </div>
                      </td>
                      <td className="px-8 py-5">
                        <span
                          className={`inline-flex items-center px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider border ${getSyncBadgeClass(
                            log.status
                          )}`}
                        >
                          {log.status}
                        </span>
                      </td>
                      <td className="px-8 py-5 text-sm font-bold text-zinc-900">
                        {log.counts?.fetched ?? 0}
                      </td>
                      <td className="px-8 py-5 text-sm text-zinc-700">
                        <span className="font-bold text-emerald-700">{log.counts?.created ?? 0}</span>
                        {' / '}
                        <span className="font-bold text-zinc-900">{log.counts?.updated ?? 0}</span>
                      </td>
                      <td className="px-8 py-5 text-sm text-zinc-700">
                        <span>{log.counts?.deactivated ?? 0}</span>
                        {' / '}
                        <span className={log.counts?.failed ? 'font-bold text-red-600' : ''}>
                          {log.counts?.failed ?? 0}
                        </span>
                      </td>
                      <td className="px-8 py-5 text-xs text-zinc-500 whitespace-nowrap">
                        {formatDateTime(log.completedAt || log.startedAt)}
                      </td>
                      <td className="px-8 py-5 text-right">
                        {hasErrors ? (
                          <div className="flex flex-col items-end space-y-2">
                            <button
                              type="button"
                              onClick={() => setExpandedLogId(isExpanded ? null : log.id)}
                              className="inline-flex items-center space-x-1 text-xs font-bold text-red-600 hover:text-red-700"
                            >
                              <span>{log.errors.length} error{log.errors.length === 1 ? '' : 's'}</span>
                              {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                            </button>
                            {isExpanded && (
                              <div className="text-left max-w-md p-3 bg-red-50 border border-red-100 rounded-xl space-y-1">
                                {log.errors.map((errText, idx) => (
                                  <p key={idx} className="text-[11px] font-mono text-red-700 break-words">
                                    {errText}
                                  </p>
                                ))}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-zinc-300">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={7} className="px-8 py-16 text-center">
                    <div className="flex flex-col items-center max-w-sm mx-auto space-y-2">
                      <RefreshCw size={28} className="text-zinc-200 mb-1" />
                      <p className="text-sm font-bold text-zinc-900">No sync runs yet</p>
                      <p className="text-xs text-zinc-500">
                        Once Ewity API credentials and Firestore permissions are configured, sync logs will appear here.
                      </p>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
