import { GoogleAuth } from 'google-auth-library';
import {
  EWITY_ACTOR_EMAIL_HEADER,
  EWITY_ACTOR_UID_HEADER,
  EwityActorContext,
  normalizeAudienceUrl,
} from './ewitySyncAuth.js';
import { stripHeaderNewlines } from './validation.js';

export type EwitySyncMode = 'owner' | 'proxy' | 'standalone';

export const DEFAULT_EWITY_SYNC_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;

export class EwitySyncProxyError extends Error {
  status: number;
  code: string;
  body?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    body?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'EwitySyncProxyError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export interface EwitySyncProxyDeps {
  getServiceUrlFn?: () => string | null;
  getAudienceFn?: () => string | null;
  getTimeoutMsFn?: () => number;
  getIdTokenFn?: (audience: string) => Promise<string>;
  fetchFn?: typeof fetch;
}

export function getEwitySyncServiceUrl(): string | null {
  const raw = normalizeAudienceUrl(process.env.EWITY_SYNC_SERVICE_URL);
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const isHttps = parsed.protocol === 'https:';
    const isLoopbackHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    if (!isHttps && !isLoopbackHttp) {
      return null;
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/**
 * Resolves the current runtime role for this shared codebase:
 * - "owner": ewity-sync service (owns Ewity credentials, webhooks, App UI, scheduler, and internal API).
 * - "proxy": nalaluxe storefront service (delegates Ewity operations to EWITY_SYNC_SERVICE_URL over OIDC).
 * - "standalone": local dev / single-service mode when neither EWITY_SYNC_MODE nor EWITY_SYNC_SERVICE_URL is set.
 */
export function getEwitySyncMode(): EwitySyncMode {
  const explicit = (process.env.EWITY_SYNC_MODE || '').trim().toLowerCase();
  if (explicit === 'owner') return 'owner';
  if (explicit === 'proxy') return 'proxy';
  if (getEwitySyncServiceUrl()) return 'proxy';
  return 'standalone';
}

export function isEwityProxyMode(): boolean {
  return getEwitySyncMode() === 'proxy';
}

export function isEwityOwnerMode(): boolean {
  return getEwitySyncMode() === 'owner';
}

export function getEwitySyncTimeoutMs(): number {
  const raw = Number(process.env.EWITY_SYNC_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_EWITY_SYNC_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(raw)));
}

/**
 * Redacts potential secrets, bearer tokens, and JWT-shaped strings before returning errors or logging.
 */
export function redactSensitiveText(input: string): string {
  if (!input) return '';
  let out = input;
  const secretValues = [
    process.env.EWITY_PLATFORM_TOKEN,
    process.env.EWITY_WEBHOOK_SECRET,
    process.env.GEMINI_API_KEY,
    process.env.BML_API_KEY,
    process.env.BML_WEBHOOK_SECRET,
  ];
  for (const secret of secretValues) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      out = out.split(trimmed).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');
  out = out.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED_JWT]');
  return out;
}

function sanitizeJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (/token|secret|authorization|password|credential/i.test(k)) {
      continue;
    }
    if (typeof v === 'string') {
      safe[k] = redactSensitiveText(v);
    } else {
      safe[k] = v;
    }
  }
  return safe;
}

const defaultGoogleAuth = new GoogleAuth();

async function fetchCloudRunIdToken(audience: string): Promise<string> {
  const client = await defaultGoogleAuth.getIdTokenClient(audience);
  const headers = await client.getRequestHeaders(audience);
  let authHeader: string | null = null;
  if (headers instanceof Headers) {
    authHeader = headers.get('authorization');
  } else if (headers && typeof headers === 'object') {
    const record = headers as Record<string, string | undefined>;
    authHeader = record.Authorization || record.authorization || null;
  }
  const match = authHeader?.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    throw new Error('Metadata server returned an empty OIDC identity token.');
  }
  return match[1];
}

function normalizeHttpStatus(status: number): number {
  if (Number.isInteger(status) && status >= 400 && status <= 599) {
    return status;
  }
  return 502;
}

export interface EwitySyncProxyClient {
  getStatus(actor?: EwityActorContext): Promise<Record<string, unknown>>;
  getStores(actor?: EwityActorContext): Promise<Record<string, unknown>>;
  saveConfig(
    payload: { selectedLocationId: string | null; selectedLocationName: string | null },
    actor: EwityActorContext
  ): Promise<Record<string, unknown>>;
  triggerSync(
    payload: { locationId?: string },
    actor: EwityActorContext
  ): Promise<Record<string, unknown>>;
  submitOrder(orderId: string, actor: EwityActorContext): Promise<Record<string, unknown>>;
  syncOrder(orderId: string, actor: EwityActorContext): Promise<Record<string, unknown>>;
  settlePayment(
    paymentId: string,
    payload: { confirmManualRetry?: boolean },
    actor: EwityActorContext
  ): Promise<Record<string, unknown>>;
  generateConnectionCode(actor: EwityActorContext): Promise<Record<string, unknown>>;
  previewCatalogueSync(
    payload: { locationId?: string },
    actor: EwityActorContext
  ): Promise<Record<string, unknown>>;
  startCatalogueSyncJob(
    payload: { locationId?: string; confirmed: boolean },
    actor: EwityActorContext
  ): Promise<Record<string, unknown>>;
  getCatalogueSyncJob(
    jobId: string,
    actor: EwityActorContext
  ): Promise<Record<string, unknown>>;
  listCatalogueSyncJobs(
    limit: number,
    actor: EwityActorContext
  ): Promise<Record<string, unknown>>;
  resumeCatalogueSyncJob(
    jobId: string,
    payload: { retryFailedOnly?: boolean },
    actor: EwityActorContext
  ): Promise<Record<string, unknown>>;
  cancelCatalogueSyncJob(
    jobId: string,
    actor: EwityActorContext
  ): Promise<Record<string, unknown>>;
}

export function createEwitySyncProxyClient(
  deps: EwitySyncProxyDeps = {}
): EwitySyncProxyClient {
  const getServiceUrlFn = deps.getServiceUrlFn || getEwitySyncServiceUrl;
  const getAudienceFn =
    deps.getAudienceFn ||
    (() => normalizeAudienceUrl(process.env.EWITY_SYNC_AUDIENCE) || getServiceUrlFn());
  const getTimeoutMsFn = deps.getTimeoutMsFn || getEwitySyncTimeoutMs;
  const getIdTokenFn = deps.getIdTokenFn || fetchCloudRunIdToken;
  const fetchFn = deps.fetchFn || fetch;

  async function request(
    method: 'GET' | 'POST',
    internalPath: string,
    body?: Record<string, unknown>,
    actor?: EwityActorContext
  ): Promise<Record<string, unknown>> {
    const baseUrl = getServiceUrlFn();
    if (!baseUrl) {
      throw new EwitySyncProxyError(
        503,
        'EWITY_SYNC_UNCONFIGURED',
        'EWITY_SYNC_SERVICE_URL is not configured on this service.'
      );
    }

    const audience = getAudienceFn() || baseUrl;
    let idToken: string;
    try {
      idToken = await getIdTokenFn(audience);
    } catch {
      throw new EwitySyncProxyError(
        502,
        'EWITY_SYNC_AUTH_FAILED',
        'Failed to acquire a service identity token for ewity-sync.'
      );
    }

    const targetUrl = `${baseUrl}${internalPath}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${idToken}`,
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (actor?.uid) {
      headers[EWITY_ACTOR_UID_HEADER] = stripHeaderNewlines(actor.uid).slice(0, 128);
    }
    if (actor?.email) {
      headers[EWITY_ACTOR_EMAIL_HEADER] = stripHeaderNewlines(actor.email).slice(0, 254);
    }

    const controller = new AbortController();
    const timeoutMs = getTimeoutMsFn();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchFn(targetUrl, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const rawText = await response.text();
      let parsed: Record<string, unknown> | undefined;
      if (rawText) {
        try {
          parsed = sanitizeJsonRecord(JSON.parse(rawText));
        } catch {
          parsed = undefined;
        }
      }

      if (!response.ok) {
        const status = normalizeHttpStatus(response.status);
        const safeCode =
          typeof parsed?.code === 'string' && parsed.code.trim()
            ? parsed.code.trim().slice(0, 64)
            : 'EWITY_SYNC_UPSTREAM_ERROR';
        const safeMessage =
          typeof parsed?.error === 'string' && parsed.error.trim()
            ? redactSensitiveText(parsed.error.trim()).slice(0, 400)
            : typeof parsed?.message === 'string' && parsed.message.trim()
            ? redactSensitiveText(parsed.message.trim()).slice(0, 400)
            : `ewity-sync returned HTTP ${status}.`;
        throw new EwitySyncProxyError(status, safeCode, safeMessage, parsed);
      }

      return parsed || {};
    } catch (err) {
      if (err instanceof EwitySyncProxyError) {
        throw err;
      }
      if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
        throw new EwitySyncProxyError(
          504,
          'EWITY_SYNC_TIMEOUT',
          'Timed out waiting for ewity-sync to respond.'
        );
      }
      throw new EwitySyncProxyError(
        502,
        'EWITY_SYNC_UNREACHABLE',
        'Unable to reach the ewity-sync service.'
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    getStatus: (actor) => request('GET', '/api/internal/ewity/status', undefined, actor),
    getStores: (actor) => request('GET', '/api/internal/ewity/stores', undefined, actor),
    saveConfig: (payload, actor) =>
      request('POST', '/api/internal/ewity/config', payload, actor),
    triggerSync: (payload, actor) =>
      request('POST', '/api/internal/ewity/sync', payload, actor),
    submitOrder: (orderId, actor) =>
      request(
        'POST',
        `/api/internal/ewity/orders/${encodeURIComponent(orderId)}/submit`,
        {},
        actor
      ),
    syncOrder: (orderId, actor) =>
      request(
        'POST',
        `/api/internal/ewity/orders/${encodeURIComponent(orderId)}/sync`,
        {},
        actor
      ),
    settlePayment: (paymentId, payload, actor) =>
      request(
        'POST',
        `/api/internal/ewity/payments/${encodeURIComponent(paymentId)}/settle`,
        payload,
        actor
      ),
    generateConnectionCode: (actor) =>
      request('POST', '/api/internal/ewity/connection-code', {}, actor),
    previewCatalogueSync: (payload, actor) =>
      request('POST', '/api/internal/ewity/catalogue-sync/preview', payload, actor),
    startCatalogueSyncJob: (payload, actor) =>
      request('POST', '/api/internal/ewity/catalogue-sync/jobs', payload, actor),
    getCatalogueSyncJob: (jobId, actor) =>
      request(
        'GET',
        `/api/internal/ewity/catalogue-sync/jobs/${encodeURIComponent(jobId)}`,
        undefined,
        actor
      ),
    listCatalogueSyncJobs: (limit, actor) =>
      request(
        'GET',
        `/api/internal/ewity/catalogue-sync/jobs?limit=${encodeURIComponent(String(limit))}`,
        undefined,
        actor
      ),
    resumeCatalogueSyncJob: (jobId, payload, actor) =>
      request(
        'POST',
        `/api/internal/ewity/catalogue-sync/jobs/${encodeURIComponent(jobId)}/resume`,
        payload,
        actor
      ),
    cancelCatalogueSyncJob: (jobId, actor) =>
      request(
        'POST',
        `/api/internal/ewity/catalogue-sync/jobs/${encodeURIComponent(jobId)}/cancel`,
        {},
        actor
      ),
  };
}

export const ewitySyncProxyClient = createEwitySyncProxyClient();
