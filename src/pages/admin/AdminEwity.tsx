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
  Play,
  RotateCcw,
  Ban,
  Eye,
  XCircle,
  Image as ImageIcon,
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { authFetch } from '../../utils/apiClient';
import {
  EwityDashboardState,
  EwitySyncLog,
  EwityCatalogueSyncJob,
  EwityCatalogueSyncJobStatus,
  EwityCatalogueSyncPreview,
  EwitySyncFailureRecord,
} from '../../types';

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

const ACTIVE_JOB_STORAGE_KEY = 'nalaluxe_active_ewity_sync_job_id';

function isActiveJobStatus(status: EwityCatalogueSyncJobStatus | null | undefined): boolean {
  return status === 'queued' || status === 'running' || status === 'paused';
}

function formatDuration(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

function getJobBadgeClass(status: EwityCatalogueSyncJobStatus): string {
  switch (status) {
    case 'queued':
      return 'bg-zinc-100 text-zinc-700 border-zinc-200';
    case 'running':
      return 'bg-blue-50 text-blue-700 border-blue-200';
    case 'paused':
      return 'bg-amber-50 text-amber-700 border-amber-200';
    case 'completed':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'partial':
      return 'bg-amber-50 text-amber-700 border-amber-200';
    case 'failed':
      return 'bg-red-50 text-red-700 border-red-200';
    case 'cancelled':
      return 'bg-zinc-100 text-zinc-600 border-zinc-300';
    default:
      return 'bg-zinc-100 text-zinc-600 border-zinc-200';
  }
}

function getProgressBarClass(status: EwityCatalogueSyncJobStatus): string {
  switch (status) {
    case 'running':
      return 'bg-blue-600';
    case 'paused':
      return 'bg-amber-500';
    case 'completed':
      return 'bg-emerald-600';
    case 'partial':
      return 'bg-amber-500';
    case 'failed':
      return 'bg-red-600';
    case 'cancelled':
      return 'bg-zinc-500';
    case 'queued':
    default:
      return 'bg-zinc-400';
  }
}

function getJobStatusLabel(job: EwityCatalogueSyncJob): string {
  if (job.cancelRequested && isActiveJobStatus(job.status)) {
    return 'Cancellation requested…';
  }
  if (job.stalled && isActiveJobStatus(job.status)) {
    return 'Stalled — ready to resume';
  }
  switch (job.status) {
    case 'queued':
      return 'Queued';
    case 'running':
      return 'Synchronization in progress';
    case 'paused':
      return 'Paused';
    case 'completed':
      return 'Completed';
    case 'partial':
      return 'Completed with warnings';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    default:
      return job.status;
  }
}

function computeJobDurationMs(job: EwityCatalogueSyncJob): number | null {
  if (typeof job.durationMs === 'number' && Number.isFinite(job.durationMs)) {
    return job.durationMs;
  }
  const start = new Date(job.startedAt).getTime();
  const end = job.completedAt
    ? new Date(job.completedAt).getTime()
    : new Date(job.updatedAt).getTime();
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  return end - start;
}

function readStoredActiveJobId(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_JOB_STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

function writeStoredActiveJobId(jobId: string | null): void {
  try {
    if (jobId) {
      window.localStorage.setItem(ACTIVE_JOB_STORAGE_KEY, jobId);
    } else {
      window.localStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
    }
  } catch {
    // localStorage may be unavailable in restricted contexts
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

  const [syncMessage, setSyncMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Durable catalogue sync state
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewData, setPreviewData] = useState<EwityCatalogueSyncPreview | null>(null);
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);
  const [startingJob, setStartingJob] = useState(false);
  const [activeJobId, setActiveJobId] = useState<string | null>(() => readStoredActiveJobId());
  const [activeJob, setActiveJob] = useState<EwityCatalogueSyncJob | null>(null);
  const [jobActionBusy, setJobActionBusy] = useState<'cancel' | 'resume' | 'retry' | null>(null);
  const [jobHistory, setJobHistory] = useState<EwityCatalogueSyncJob[]>([]);
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [inspectedFailures, setInspectedFailures] = useState<Record<string, EwitySyncFailureRecord[]>>({});
  const [loadingFailuresFor, setLoadingFailuresFor] = useState<string | null>(null);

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

  const fetchJobHistory = useCallback(async () => {
    try {
      const res = await authFetch('/api/admin/integrations/ewity/sync/jobs?limit=20');
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      const jobs: EwityCatalogueSyncJob[] = Array.isArray(data.jobs) ? data.jobs : [];
      setJobHistory(jobs);

      // Restore an active job automatically even if localStorage was cleared
      const currentStored = readStoredActiveJobId();
      if (!currentStored) {
        const runningJob = jobs.find((j) => isActiveJobStatus(j.status));
        if (runningJob) {
          writeStoredActiveJobId(runningJob.jobId);
          setActiveJobId(runningJob.jobId);
          setActiveJob(runningJob);
        }
      }
    } catch {
      // Non-fatal: dashboard status remains visible
    }
  }, []);

  const fetchJobStatus = useCallback(async (jobId: string): Promise<EwityCatalogueSyncJob | null> => {
    try {
      const res = await authFetch(
        `/api/admin/integrations/ewity/sync/jobs/${encodeURIComponent(jobId)}`
      );
      if (res.status === 404) {
        writeStoredActiveJobId(null);
        setActiveJobId(null);
        setActiveJob(null);
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return null;
      const job = (data.job || data) as EwityCatalogueSyncJob;
      if (job && job.jobId) {
        setActiveJob(job);
        if (Array.isArray(job.failures)) {
          setInspectedFailures((prev) => ({ ...prev, [job.jobId]: job.failures! }));
        }
        return job;
      }
      return null;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    fetchStatus();
    fetchJobHistory();
  }, [fetchStatus, fetchJobHistory]);

  const activeJobStatus = activeJob?.status ?? null;
  useEffect(() => {
    if (!activeJobId) return;
    let cancelled = false;

    const loadOnce = async () => {
      const job = await fetchJobStatus(activeJobId);
      if (!cancelled && job && !isActiveJobStatus(job.status)) {
        fetchStatus();
        fetchJobHistory();
      }
    };
    loadOnce();

    if (activeJobStatus && !isActiveJobStatus(activeJobStatus)) {
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setInterval(async () => {
      const job = await fetchJobStatus(activeJobId);
      if (cancelled) return;
      if (job && !isActiveJobStatus(job.status)) {
        window.clearInterval(timer);
        fetchStatus();
        fetchJobHistory();
      }
    }, 3000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeJobId, activeJobStatus, fetchJobStatus, fetchStatus, fetchJobHistory]);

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

  const handleOpenSyncPreview = async () => {
    setPreviewLoading(true);
    setSyncMessage(null);
    try {
      const res = await authFetch('/api/admin/integrations/ewity/sync/preview', {
        method: 'POST',
        body: JSON.stringify({
          locationId: selectedLocationId.trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to preview catalogue synchronization.');
      }
      const preview = (data.preview || data) as EwityCatalogueSyncPreview;
      setPreviewData(preview);
      setConfirmModalOpen(true);
    } catch (err) {
      setSyncMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not load catalogue sync preview.',
      });
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleConfirmStartSync = async () => {
    if (!previewData) return;
    setStartingJob(true);
    setSyncMessage(null);
    try {
      const res = await authFetch('/api/admin/integrations/ewity/sync/jobs', {
        method: 'POST',
        body: JSON.stringify({
          locationId: previewData.locationId,
          confirmed: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data.code === 'SYNC_JOB_ALREADY_ACTIVE' && data.activeJobId) {
        const existingId = String(data.activeJobId);
        writeStoredActiveJobId(existingId);
        setActiveJobId(existingId);
        setConfirmModalOpen(false);
        setSyncMessage({
          type: 'error',
          text: data.error || 'A catalogue sync job is already active. Tracking the existing job.',
        });
        await fetchJobStatus(existingId);
        await fetchJobHistory();
        return;
      }
      if (!res.ok) {
        throw new Error(data.error || 'Failed to start catalogue synchronization job.');
      }
      const job = (data.job || data) as EwityCatalogueSyncJob;
      const newJobId = job.jobId || data.jobId;
      if (typeof newJobId === 'string' && newJobId) {
        writeStoredActiveJobId(newJobId);
        setActiveJobId(newJobId);
        setActiveJob(job.jobId ? job : null);
      }
      setConfirmModalOpen(false);
      setPreviewData(null);
      setSyncMessage({
        type: 'success',
        text: 'Catalogue synchronization queued and running in the background.',
      });
      await fetchJobHistory();
      if (typeof newJobId === 'string' && newJobId && !job.jobId) {
        await fetchJobStatus(newJobId);
      }
    } catch (err) {
      setSyncMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to start catalogue sync job.',
      });
    } finally {
      setStartingJob(false);
    }
  };

  const handleResumeJob = async (jobId: string, retryFailedOnly = false) => {
    setJobActionBusy(retryFailedOnly ? 'retry' : 'resume');
    setSyncMessage(null);
    try {
      const res = await authFetch(
        `/api/admin/integrations/ewity/sync/jobs/${encodeURIComponent(jobId)}/resume`,
        {
          method: 'POST',
          body: JSON.stringify({ retryFailedOnly }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to resume catalogue synchronization job.');
      }
      writeStoredActiveJobId(jobId);
      setActiveJobId(jobId);
      if (data.job && data.job.jobId) {
        setActiveJob(data.job as EwityCatalogueSyncJob);
      } else {
        await fetchJobStatus(jobId);
      }
      setSyncMessage({
        type: 'success',
        text: retryFailedOnly
          ? 'Retrying failed products in the background.'
          : 'Catalogue synchronization resumed in the background.',
      });
      await fetchJobHistory();
    } catch (err) {
      setSyncMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to resume sync job.',
      });
    } finally {
      setJobActionBusy(null);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    setJobActionBusy('cancel');
    setSyncMessage(null);
    try {
      const res = await authFetch(
        `/api/admin/integrations/ewity/sync/jobs/${encodeURIComponent(jobId)}/cancel`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to cancel catalogue synchronization job.');
      }
      if (data.job && data.job.jobId) {
        setActiveJob(data.job as EwityCatalogueSyncJob);
      } else {
        await fetchJobStatus(jobId);
      }
      setSyncMessage({
        type: 'success',
        text:
          data.job?.status === 'cancelled'
            ? 'Catalogue synchronization cancelled.'
            : 'Cancellation requested. The worker will stop cleanly after the current item.',
      });
      await fetchJobHistory();
    } catch (err) {
      setSyncMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to cancel sync job.',
      });
    } finally {
      setJobActionBusy(null);
    }
  };

  const handleInspectJobFailures = async (jobId: string) => {
    if (expandedJobId === jobId) {
      setExpandedJobId(null);
      return;
    }
    setExpandedJobId(jobId);
    setLoadingFailuresFor(jobId);
    try {
      const res = await authFetch(
        `/api/admin/integrations/ewity/sync/jobs/${encodeURIComponent(jobId)}`
      );
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const job = (data.job || data) as EwityCatalogueSyncJob;
        setInspectedFailures((prev) => ({
          ...prev,
          [jobId]: Array.isArray(job.failures) ? job.failures : [],
        }));
      }
    } catch {
      // keep existing state
    } finally {
      setLoadingFailuresFor(null);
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

  const hasActiveBackgroundJob = Boolean(activeJob && isActiveJobStatus(activeJob.status));
  const isSyncReady = Boolean(
    state &&
      state.config.hasToken &&
      (state.config.selectedLocationId || state.config.hasOnlineLocationId) &&
      !state.iamError &&
      !hasActiveBackgroundJob
  );

  const handleRefreshAll = () => {
    fetchStatus();
    fetchJobHistory();
    if (activeJobId) {
      fetchJobStatus(activeJobId);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-32">
        <Loader2 className="animate-spin text-zinc-400" size={32} />
      </div>
    );
  }

  const displayedJob = activeJob || jobHistory[0] || null;
  const clampedProgress = displayedJob
    ? Math.max(0, Math.min(100, Math.round(displayedJob.progressPercentage || 0)))
    : 0;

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
            Online Ordering Platform API (<span className="font-mono text-sm">platform-v1</span>) durable catalogue sync and webhook status.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <button
            onClick={handleRefreshAll}
            disabled={loading}
            className="px-5 py-3.5 bg-white border border-zinc-200 text-zinc-700 rounded-2xl font-bold text-sm hover:bg-zinc-50 transition-all flex items-center space-x-2"
          >
            <RefreshCw size={16} />
            <span>Refresh</span>
          </button>
          <button
            onClick={handleOpenSyncPreview}
            disabled={!isSyncReady || previewLoading}
            title={
              !state?.config.hasToken
                ? 'Configure EWITY_PLATFORM_TOKEN first'
                : state?.iamError
                ? 'Resolve server Firestore IAM permission first'
                : hasActiveBackgroundJob
                ? 'A catalogue synchronization job is currently active'
                : 'Preview and start durable catalogue sync'
            }
            className="px-7 py-3.5 bg-zinc-900 text-white rounded-2xl font-bold text-sm hover:bg-zinc-800 transition-all shadow-lg shadow-zinc-200 disabled:opacity-40 disabled:cursor-not-allowed flex items-center space-x-2"
          >
            {previewLoading || hasActiveBackgroundJob ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <RefreshCw size={16} />
            )}
            <span>
              {previewLoading
                ? 'Loading Preview...'
                : hasActiveBackgroundJob
                ? 'Sync in Progress'
                : 'Sync Now'}
            </span>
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

      {/* Dedicated Catalogue Synchronization Panel */}
      <div className="bg-white rounded-[40px] border border-zinc-200 p-8 shadow-sm space-y-6">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-xl font-bold text-zinc-900">Catalogue Synchronization</h2>
              {displayedJob && (
                <span
                  className={`inline-flex items-center space-x-1.5 px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider border ${getJobBadgeClass(
                    displayedJob.status
                  )}`}
                >
                  {displayedJob.status === 'running' && !displayedJob.stalled && (
                    <Loader2 size={11} className="animate-spin" />
                  )}
                  <span>{getJobStatusLabel(displayedJob)}</span>
                </span>
              )}
            </div>
            <p className="text-sm text-zinc-500">
              {displayedJob ? (
                <>
                  Store:{' '}
                  <span className="font-semibold text-zinc-800">
                    {displayedJob.storeName || 'Ewity POS'}
                  </span>
                  {' · '}Location:{' '}
                  <span className="font-semibold text-zinc-800">
                    {displayedJob.locationName || `Location ${displayedJob.locationId}`}
                  </span>{' '}
                  (<span className="font-mono text-xs">{displayedJob.locationId}</span>)
                  {' · '}Job: <span className="font-mono text-xs">{displayedJob.jobId}</span>
                </>
              ) : (
                'Durable, resumable background synchronization using Cloud Tasks and Firestore checkpoints.'
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {displayedJob?.canCancel && (
              <button
                type="button"
                onClick={() => handleCancelJob(displayedJob.jobId)}
                disabled={jobActionBusy !== null || displayedJob.cancelRequested}
                className="px-4 py-2.5 bg-white border border-red-200 text-red-700 hover:bg-red-50 rounded-2xl font-bold text-xs transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center space-x-1.5"
              >
                {jobActionBusy === 'cancel' ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Ban size={14} />
                )}
                <span>Cancel Sync</span>
              </button>
            )}

            {displayedJob?.canResume && (
              <button
                type="button"
                onClick={() => handleResumeJob(displayedJob.jobId, false)}
                disabled={jobActionBusy !== null}
                className="px-4 py-2.5 bg-amber-600 hover:bg-amber-700 text-white rounded-2xl font-bold text-xs transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center space-x-1.5"
              >
                {jobActionBusy === 'resume' ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Play size={14} />
                )}
                <span>Resume Sync</span>
              </button>
            )}

            {displayedJob?.canRetryFailed && (
              <button
                type="button"
                onClick={() => handleResumeJob(displayedJob.jobId, true)}
                disabled={jobActionBusy !== null}
                className="px-4 py-2.5 bg-zinc-900 hover:bg-zinc-800 text-white rounded-2xl font-bold text-xs transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center space-x-1.5"
              >
                {jobActionBusy === 'retry' ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <RotateCcw size={14} />
                )}
                <span>Retry Failed Products</span>
              </button>
            )}

            {!hasActiveBackgroundJob && (
              <button
                type="button"
                onClick={handleOpenSyncPreview}
                disabled={!isSyncReady || previewLoading}
                className="px-4 py-2.5 bg-zinc-900 hover:bg-zinc-800 text-white rounded-2xl font-bold text-xs transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center space-x-1.5"
              >
                {previewLoading ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <RefreshCw size={14} />
                )}
                <span>Preview / Start Sync</span>
              </button>
            )}
          </div>
        </div>

        {displayedJob ? (
          <>
            {/* Progress Bar */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-zinc-700">
                  {displayedJob.processedProducts} of {displayedJob.totalProducts} processed (
                  Batch {Math.min(displayedJob.currentBatch, displayedJob.totalBatches)} of{' '}
                  {displayedJob.totalBatches})
                </span>
                <span className="font-mono font-bold text-zinc-900">{clampedProgress}%</span>
              </div>
              <div
                role="progressbar"
                aria-valuenow={clampedProgress}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="Catalogue synchronization progress"
                className="w-full h-3 bg-zinc-100 rounded-full overflow-hidden border border-zinc-200/70"
              >
                <motion.div
                  initial={false}
                  animate={{ width: `${clampedProgress}%` }}
                  transition={{ duration: 0.35, ease: 'easeOut' }}
                  className={`h-full rounded-full ${getProgressBarClass(displayedJob.status)}`}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
                <span>
                  Started {formatDateTime(displayedJob.startedAt)}
                  {displayedJob.completedAt
                    ? ` · Completed ${formatDateTime(displayedJob.completedAt)}`
                    : ` · Updated ${formatDateTime(displayedJob.updatedAt)}`}
                </span>
                <span>
                  Duration: {formatDuration(computeJobDurationMs(displayedJob))} · Last Successful
                  Sync: {formatDateTime(state?.status.lastSuccessAt)}
                </span>
              </div>
            </div>

            {/* Metrics Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              {[
                { label: 'Total Products', value: displayedJob.totalProducts, tone: 'text-zinc-900' },
                { label: 'Successfully Synced', value: displayedJob.syncedProducts, tone: 'text-emerald-700' },
                { label: 'Newly Created', value: displayedJob.createdProducts, tone: 'text-zinc-900' },
                { label: 'Updated', value: displayedJob.updatedProducts, tone: 'text-blue-700' },
                {
                  label: 'Failed',
                  value: displayedJob.failedProducts,
                  tone: displayedJob.failedProducts > 0 ? 'text-red-600' : 'text-zinc-900',
                },
                { label: 'Not Yet Synced', value: displayedJob.remainingProducts, tone: 'text-zinc-700' },
              ].map((metric) => (
                <div
                  key={metric.label}
                  className="p-4 rounded-2xl bg-zinc-50 border border-zinc-100 space-y-1"
                >
                  <p className="text-[10px] font-bold uppercase tracking-[0.15em] text-zinc-400">
                    {metric.label}
                  </p>
                  <p className={`text-2xl font-bold tabular-nums ${metric.tone}`}>
                    {metric.value}
                  </p>
                </div>
              ))}
            </div>

            {/* Real Image Synchronization Diagnostics (shown only when recorded by backend) */}
            {(() => {
              const imgStats = displayedJob.imageStats || state?.status.lastImageStats || null;
              if (!imgStats) return null;
              return (
                <div className="p-5 rounded-3xl bg-zinc-50 border border-zinc-200/80 space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center space-x-2">
                      <ImageIcon size={15} className="text-zinc-500" />
                      <h3 className="text-xs font-bold uppercase tracking-[0.15em] text-zinc-700">
                        Product Image Sync Diagnostics
                      </h3>
                    </div>
                    <span className="text-[11px] text-zinc-500">
                      {imgStats.productsWithImagesReceived} / {imgStats.productsProcessed} with images from Ewity
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
                    {[
                      { label: 'Processed', value: imgStats.productsProcessed, tone: 'text-zinc-900' },
                      { label: 'From Ewity', value: imgStats.productsWithImagesReceived, tone: 'text-zinc-900' },
                      { label: 'Images Saved', value: imgStats.productsImagesSaved, tone: 'text-emerald-700' },
                      { label: 'Without Images', value: imgStats.productsWithoutImages, tone: 'text-zinc-600' },
                      {
                        label: 'Invalid URLs',
                        value: imgStats.productsWithInvalidUrls,
                        tone: imgStats.productsWithInvalidUrls > 0 ? 'text-amber-700' : 'text-zinc-600',
                      },
                      {
                        label: 'Image Failures',
                        value: imgStats.imageSyncFailures,
                        tone: imgStats.imageSyncFailures > 0 ? 'text-red-600' : 'text-zinc-600',
                      },
                      { label: 'Custom Preserved', value: imgStats.productsCustomImagesPreserved, tone: 'text-blue-700' },
                    ].map((stat) => (
                      <div
                        key={stat.label}
                        className="p-3 rounded-2xl bg-white border border-zinc-200/70 space-y-0.5"
                      >
                        <p className="text-[9px] font-bold uppercase tracking-[0.12em] text-zinc-400">
                          {stat.label}
                        </p>
                        <p className={`text-lg font-bold tabular-nums ${stat.tone}`}>
                          {stat.value}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            {/* Warnings / Errors / Safeguard Notices */}
            {(displayedJob.stalled ||
              displayedJob.lastError ||
              displayedJob.catalogueValidationWarning ||
              displayedJob.deactivationBlockedReason) && (
              <div className="space-y-2.5">
                {displayedJob.stalled && (
                  <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start space-x-2.5">
                    <AlertTriangle size={15} className="flex-shrink-0 mt-0.5 text-amber-600" />
                    <span>
                      This job appears stalled because its worker lease expired. Click{' '}
                      <strong>Resume Sync</strong> to safely continue from the next unprocessed
                      batch.
                    </span>
                  </div>
                )}
                {displayedJob.lastError && (
                  <div className="p-4 rounded-2xl bg-red-50 border border-red-100 text-red-800 text-xs flex items-start space-x-2.5">
                    <XCircle size={15} className="flex-shrink-0 mt-0.5 text-red-600" />
                    <span className="break-words">{displayedJob.lastError}</span>
                  </div>
                )}
                {displayedJob.catalogueValidationWarning && (
                  <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start space-x-2.5">
                    <AlertTriangle size={15} className="flex-shrink-0 mt-0.5 text-amber-600" />
                    <span>{displayedJob.catalogueValidationWarning}</span>
                  </div>
                )}
                {displayedJob.deactivationBlockedReason && (
                  <div className="p-4 rounded-2xl bg-zinc-50 border border-zinc-200 text-zinc-700 text-xs flex items-start space-x-2.5">
                    <ShieldAlert size={15} className="flex-shrink-0 mt-0.5 text-zinc-500" />
                    <span>
                      Missing-product reconciliation skipped for safety:{' '}
                      {displayedJob.deactivationBlockedReason}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Inline Failed Products Preview for Active Job */}
            {Array.isArray(inspectedFailures[displayedJob.jobId]) &&
              inspectedFailures[displayedJob.jobId].length > 0 && (
                <div className="p-5 rounded-3xl bg-red-50/60 border border-red-100 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold uppercase tracking-[0.15em] text-red-800">
                      Failed Products ({inspectedFailures[displayedJob.jobId].length})
                    </h3>
                    {displayedJob.canRetryFailed && (
                      <button
                        type="button"
                        onClick={() => handleResumeJob(displayedJob.jobId, true)}
                        disabled={jobActionBusy !== null}
                        className="text-xs font-bold text-red-700 hover:text-red-900 underline"
                      >
                        Retry Failed Only
                      </button>
                    )}
                  </div>
                  <div className="max-h-56 overflow-y-auto divide-y divide-red-100 rounded-2xl bg-white border border-red-100">
                    {inspectedFailures[displayedJob.jobId].map((failure) => (
                      <div
                        key={`${failure.ewityProductId}-${failure.batchIndex}`}
                        className="p-3 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <p className="font-semibold text-zinc-900 truncate">
                            {failure.productName || 'Unnamed product'}{' '}
                            <span className="font-mono text-[11px] text-zinc-500">
                              ({failure.ewityProductId})
                            </span>
                          </p>
                          <p className="text-red-700 font-mono text-[11px] break-words">
                            {failure.error}
                          </p>
                        </div>
                        <span className="flex-shrink-0 text-[10px] font-mono text-zinc-500">
                          Batch {failure.batchIndex + 1} · {failure.attempts} attempt
                          {failure.attempts === 1 ? '' : 's'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
          </>
        ) : (
          <div className="p-8 rounded-3xl bg-zinc-50 border border-dashed border-zinc-200 text-center space-y-2">
            <RefreshCw size={24} className="mx-auto text-zinc-300" />
            <p className="text-sm font-bold text-zinc-800">No durable sync jobs recorded yet</p>
            <p className="text-xs text-zinc-500 max-w-md mx-auto">
              Click <strong>Sync Now</strong> or <strong>Preview / Start Sync</strong> to fetch a
              read-only catalogue preview and confirm before starting a background job.
            </p>
          </div>
        )}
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

      {/* Durable Catalogue Sync Jobs History */}
      <div className="bg-white rounded-[40px] border border-zinc-200 shadow-sm overflow-hidden">
        <div className="p-8 border-b border-zinc-100 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-xl font-bold text-zinc-900">Durable Catalogue Sync Jobs</h2>
            <p className="text-sm text-zinc-500 mt-1">
              Resumable background catalogue jobs with per-batch checkpoints and failure inspection.
            </p>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 border-b border-zinc-50">
                <th className="px-6 py-4">Date / Time</th>
                <th className="px-6 py-4">Location</th>
                <th className="px-6 py-4">Total</th>
                <th className="px-6 py-4">Synced</th>
                <th className="px-6 py-4">Failed</th>
                <th className="px-6 py-4">Duration</th>
                <th className="px-6 py-4">Status</th>
                <th className="px-6 py-4">Error Summary</th>
                <th className="px-6 py-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-50">
              {jobHistory.length > 0 ? (
                jobHistory.map((job) => {
                  const isExpanded = expandedJobId === job.jobId;
                  const jobFailures = inspectedFailures[job.jobId];
                  const canInspect = job.failedProducts > 0 || Boolean(job.lastError);
                  return (
                    <tr key={job.jobId} className="group hover:bg-zinc-50/50 transition-colors align-top">
                      <td className="px-6 py-4 text-xs text-zinc-600 whitespace-nowrap">
                        <div>{formatDateTime(job.startedAt)}</div>
                        <div className="text-[10px] font-mono text-zinc-400 mt-0.5 truncate max-w-[140px]">
                          {job.jobId}
                        </div>
                      </td>
                      <td className="px-6 py-4 text-xs text-zinc-700">
                        <div className="font-semibold text-zinc-900">
                          {job.locationName || `Location ${job.locationId}`}
                        </div>
                        <div className="text-[10px] font-mono text-zinc-400">{job.locationId}</div>
                      </td>
                      <td className="px-6 py-4 text-sm font-bold text-zinc-900 tabular-nums">
                        {job.totalProducts}
                      </td>
                      <td className="px-6 py-4 text-sm font-bold text-emerald-700 tabular-nums">
                        {job.syncedProducts}
                      </td>
                      <td
                        className={`px-6 py-4 text-sm font-bold tabular-nums ${
                          job.failedProducts > 0 ? 'text-red-600' : 'text-zinc-500'
                        }`}
                      >
                        {job.failedProducts}
                      </td>
                      <td className="px-6 py-4 text-xs text-zinc-600 whitespace-nowrap tabular-nums">
                        {formatDuration(computeJobDurationMs(job))}
                      </td>
                      <td className="px-6 py-4">
                        <span
                          className={`inline-flex items-center px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider border ${getJobBadgeClass(
                            job.status
                          )}`}
                        >
                          {job.status}
                        </span>
                      </td>
                      <td className="px-6 py-4 text-xs text-zinc-600 max-w-xs">
                        {job.lastError ? (
                          <p className="text-red-700 line-clamp-2">{job.lastError}</p>
                        ) : job.deactivationBlockedReason ? (
                          <p className="text-amber-700 line-clamp-2">
                            {job.deactivationBlockedReason}
                          </p>
                        ) : (
                          <span className="text-zinc-300">—</span>
                        )}
                        {isExpanded && (
                          <div className="mt-3 p-3 bg-red-50 border border-red-100 rounded-xl space-y-2">
                            {loadingFailuresFor === job.jobId ? (
                              <div className="flex items-center space-x-2 text-xs text-red-700">
                                <Loader2 size={12} className="animate-spin" />
                                <span>Loading failure details…</span>
                              </div>
                            ) : Array.isArray(jobFailures) && jobFailures.length > 0 ? (
                              jobFailures.map((f) => (
                                <div
                                  key={`${f.ewityProductId}-${f.batchIndex}`}
                                  className="text-[11px] space-y-0.5 pb-2 last:pb-0 border-b last:border-b-0 border-red-100"
                                >
                                  <p className="font-semibold text-zinc-900">
                                    {f.productName || 'Unnamed product'} ({f.ewityProductId})
                                  </p>
                                  <p className="font-mono text-red-700 break-words">{f.error}</p>
                                  <p className="text-[10px] text-zinc-500">
                                    Batch {f.batchIndex + 1} · {f.attempts} attempt
                                    {f.attempts === 1 ? '' : 's'}
                                  </p>
                                </div>
                              ))
                            ) : (
                              <p className="text-[11px] text-zinc-600">
                                No per-product failure records found for this job.
                              </p>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-6 py-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          {canInspect && (
                            <button
                              type="button"
                              onClick={() => handleInspectJobFailures(job.jobId)}
                              className="inline-flex items-center space-x-1 text-xs font-bold text-zinc-700 hover:text-zinc-900"
                            >
                              <Eye size={13} />
                              <span>{isExpanded ? 'Hide' : 'Inspect'}</span>
                            </button>
                          )}
                          {job.canRetryFailed && (
                            <button
                              type="button"
                              onClick={() => handleResumeJob(job.jobId, true)}
                              disabled={jobActionBusy !== null}
                              className="inline-flex items-center space-x-1 text-xs font-bold text-red-600 hover:text-red-800 disabled:opacity-40"
                            >
                              <RotateCcw size={13} />
                              <span>Retry Failed</span>
                            </button>
                          )}
                          {job.canResume && (
                            <button
                              type="button"
                              onClick={() => handleResumeJob(job.jobId, false)}
                              disabled={jobActionBusy !== null}
                              className="inline-flex items-center space-x-1 text-xs font-bold text-amber-700 hover:text-amber-900 disabled:opacity-40"
                            >
                              <Play size={13} />
                              <span>Resume</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={9} className="px-8 py-12 text-center text-xs text-zinc-500">
                    No durable catalogue sync jobs yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Sync History Table (Legacy & Webhook Logs) */}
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

      {/* Confirmation Modal */}
      <AnimatePresence>
        {confirmModalOpen && previewData && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-900/50 backdrop-blur-sm p-4"
            onClick={() => !startingJob && setConfirmModalOpen(false)}
          >
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-labelledby="ewity-sync-confirm-title"
              initial={{ opacity: 0, scale: 0.96, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              className="bg-white rounded-[32px] border border-zinc-200 shadow-2xl max-w-lg w-full p-8 space-y-6"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="space-y-1">
                <h2
                  id="ewity-sync-confirm-title"
                  className="text-2xl font-bold text-zinc-900"
                >
                  Confirm Catalogue Synchronization
                </h2>
                <p className="text-sm text-zinc-500">
                  Review the target online location and safety details before starting the
                  background job.
                </p>
              </div>

              <div className="p-5 rounded-2xl bg-zinc-50 border border-zinc-100 space-y-2.5 text-sm">
                <div className="flex items-center justify-between gap-4">
                  <span className="text-zinc-500">Store Name</span>
                  <span className="font-semibold text-zinc-900 text-right">
                    {previewData.storeName || 'Ewity POS'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="text-zinc-500">Online Location</span>
                  <span className="font-semibold text-zinc-900 text-right">
                    {previewData.locationName || `Location ${previewData.locationId}`}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="text-zinc-500">Location ID</span>
                  <span className="font-mono font-bold text-zinc-900">
                    {previewData.locationId}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="text-zinc-500">Expected Products</span>
                  <span className="font-bold text-zinc-900 tabular-nums">
                    {previewData.expectedTotalProducts}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="text-zinc-500">Estimated Batches</span>
                  <span className="font-semibold text-zinc-900 tabular-nums">
                    {previewData.estimatedBatches} ({previewData.batchSize} max / batch)
                  </span>
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="text-zinc-500">Completeness Check</span>
                  <span className="font-semibold text-zinc-900">
                    {previewData.fullCatalogueValidated ? 'Validated' : 'Unvalidated (Safe Mode)'}
                  </span>
                </div>
              </div>

              <div className="space-y-2.5 text-xs text-zinc-600 leading-relaxed">
                <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 flex items-start space-x-2">
                  <AlertTriangle size={15} className="flex-shrink-0 mt-0.5 text-amber-600" />
                  <span>
                    Starting this sync will update product fields managed by Ewity (prices, stock,
                    categories, and variants where allowed) in batches.
                  </span>
                </div>
                <p>
                  <strong>Preserved fields:</strong> Custom NalaLuxe descriptions, custom images,
                  and website-only fields (provenance, archive flags, trending flags, and related
                  products) are preserved.
                </p>
                <p>
                  <strong>Safe reconciliation:</strong> Products missing from Ewity are only
                  deactivated after a fully validated, zero-failure sync passes the safety ratio
                  check. Products are <strong>never deleted</strong>.
                </p>
              </div>

              {!previewData.dispatchConfigured && (
                <div className="p-4 rounded-2xl bg-red-50 border border-red-200 text-red-800 text-xs space-y-1">
                  <p className="font-bold">Cloud Tasks dispatcher is not configured</p>
                  <p>
                    Missing server environment variables:{' '}
                    <span className="font-mono">
                      {previewData.missingDispatchVars.join(', ') || 'CLOUD_TASKS_*'}
                    </span>
                    . Configure Cloud Tasks before starting a durable sync job.
                  </p>
                </div>
              )}

              {previewData.validationWarning && (
                <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs">
                  {previewData.validationWarning}
                </div>
              )}

              {previewData.activeJobId && (
                <div className="p-4 rounded-2xl bg-blue-50 border border-blue-200 text-blue-900 text-xs flex items-center justify-between gap-3">
                  <span>
                    Active job detected:{' '}
                    <span className="font-mono">{previewData.activeJobId}</span> (
                    {previewData.activeJobStatus})
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      writeStoredActiveJobId(previewData.activeJobId);
                      setActiveJobId(previewData.activeJobId);
                      setConfirmModalOpen(false);
                    }}
                    className="font-bold underline flex-shrink-0"
                  >
                    Track Job
                  </button>
                </div>
              )}

              <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setConfirmModalOpen(false)}
                  disabled={startingJob}
                  className="px-5 py-3 bg-white border border-zinc-200 text-zinc-700 rounded-2xl font-bold text-sm hover:bg-zinc-50 transition-all disabled:opacity-40"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmStartSync}
                  disabled={
                    startingJob ||
                    !previewData.dispatchConfigured ||
                    Boolean(previewData.activeJobId)
                  }
                  className="px-6 py-3 bg-zinc-900 text-white rounded-2xl font-bold text-sm hover:bg-zinc-800 transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center space-x-2"
                >
                  {startingJob && <Loader2 size={15} className="animate-spin" />}
                  <span>Confirm and Start Catalogue Sync</span>
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
