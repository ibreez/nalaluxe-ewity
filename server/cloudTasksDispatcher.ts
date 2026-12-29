import { GoogleAuth } from 'google-auth-library';
import { normalizeAudienceUrl } from './ewitySyncAuth.js';
import { redactSensitiveText } from './ewitySyncProxyClient.js';

export interface CloudTasksConfig {
  project: string;
  location: string;
  queue: string;
  serviceAccountEmail: string;
  targetBaseUrl: string;
  audience: string;
  missingVars: string[];
}

export class DurableDispatchUnconfiguredError extends Error {
  status = 503;
  code = 'DURABLE_DISPATCH_UNCONFIGURED';
  missingVars: string[];

  constructor(missingVars: string[]) {
    super(
      `Durable background sync dispatch (Cloud Tasks) is not configured. Missing environment variable(s): ${missingVars.join(', ')}`
    );
    this.name = 'DurableDispatchUnconfiguredError';
    this.missingVars = missingVars;
  }
}

export interface CatalogueBatchTaskPayload {
  jobId: string;
  batchIndex?: number;
  retryFailedOnly?: boolean;
  reconcileOnly?: boolean;
  runGeneration?: number;
}

export interface CatalogueTaskDispatcher {
  isConfigured(): boolean;
  getMissingVars(): string[];
  enqueueBatchTask(payload: CatalogueBatchTaskPayload): Promise<{ taskName: string }>;
}

export function getCloudTasksConfig(): CloudTasksConfig {
  const project = (
    process.env.CLOUD_TASKS_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    ''
  ).trim();
  const location = (process.env.CLOUD_TASKS_LOCATION || '').trim();
  const queue = (process.env.CLOUD_TASKS_QUEUE || '').trim();
  const serviceAccountEmail = (
    process.env.EWITY_TASKS_SERVICE_ACCOUNT_EMAIL || ''
  ).trim();
  const targetBaseUrl =
    normalizeAudienceUrl(process.env.EWITY_SYNC_SELF_URL) ||
    normalizeAudienceUrl(process.env.EWITY_SYNC_SERVICE_URL) ||
    normalizeAudienceUrl(process.env.EWITY_SYNC_AUDIENCE) ||
    '';
  const audience =
    normalizeAudienceUrl(process.env.EWITY_SYNC_AUDIENCE) || targetBaseUrl;

  const missingVars: string[] = [];
  if (!project) missingVars.push('CLOUD_TASKS_PROJECT');
  if (!location) missingVars.push('CLOUD_TASKS_LOCATION');
  if (!queue) missingVars.push('CLOUD_TASKS_QUEUE');
  if (!serviceAccountEmail) missingVars.push('EWITY_TASKS_SERVICE_ACCOUNT_EMAIL');
  if (!targetBaseUrl) missingVars.push('EWITY_SYNC_AUDIENCE');

  return {
    project,
    location,
    queue,
    serviceAccountEmail,
    targetBaseUrl,
    audience,
    missingVars,
  };
}

export interface CloudTasksDispatcherDeps {
  getConfigFn?: () => CloudTasksConfig;
  getAccessTokenFn?: () => Promise<string>;
  fetchFn?: typeof fetch;
}

const defaultAuth = new GoogleAuth({
  scopes: ['https://www.googleapis.com/auth/cloud-platform'],
});

async function fetchDefaultAccessToken(): Promise<string> {
  const client = await defaultAuth.getClient();
  const tokenRes = await client.getAccessToken();
  const token = typeof tokenRes === 'string' ? tokenRes : tokenRes?.token;
  if (!token) {
    throw new Error('Failed to obtain Google Cloud access token for Cloud Tasks.');
  }
  return token;
}

/**
 * Dispatches durable, OIDC-authenticated HTTP batch tasks via Google Cloud Tasks REST API v2.
 * Fails closed when required configuration is missing — never falls back to in-memory
 * queues, setTimeout, or fire-and-forget promises.
 */
export function createCloudTasksDispatcher(
  deps: CloudTasksDispatcherDeps = {}
): CatalogueTaskDispatcher {
  const getConfigFn = deps.getConfigFn || getCloudTasksConfig;
  const getAccessTokenFn = deps.getAccessTokenFn || fetchDefaultAccessToken;
  const fetchFn = deps.fetchFn || fetch;

  return {
    isConfigured() {
      return getConfigFn().missingVars.length === 0;
    },

    getMissingVars() {
      return getConfigFn().missingVars;
    },

    async enqueueBatchTask(
      payload: CatalogueBatchTaskPayload
    ): Promise<{ taskName: string }> {
      const cfg = getConfigFn();
      if (cfg.missingVars.length > 0) {
        throw new DurableDispatchUnconfiguredError(cfg.missingVars);
      }

      const accessToken = await getAccessTokenFn();
      const parent = `projects/${encodeURIComponent(cfg.project)}/locations/${encodeURIComponent(cfg.location)}/queues/${encodeURIComponent(cfg.queue)}`;
      const endpoint = `https://cloudtasks.googleapis.com/v2/${parent}/tasks`;
      const targetUrl = `${cfg.targetBaseUrl}/api/internal/ewity/catalogue-sync/jobs/${encodeURIComponent(payload.jobId)}/run-batch`;

      const encodedBody = Buffer.from(
        JSON.stringify({
          batchIndex: payload.batchIndex,
          retryFailedOnly: Boolean(payload.retryFailedOnly),
          reconcileOnly: Boolean(payload.reconcileOnly),
          runGeneration: payload.runGeneration ?? 1,
        }),
        'utf8'
      ).toString('base64');

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            task: {
              httpRequest: {
                httpMethod: 'POST',
                url: targetUrl,
                headers: {
                  'Content-Type': 'application/json',
                },
                body: encodedBody,
                oidcToken: {
                  serviceAccountEmail: cfg.serviceAccountEmail,
                  audience: cfg.audience,
                },
              },
              dispatchDeadline: '300s',
            },
          }),
          signal: controller.signal,
        });

        const text = await res.text();
        if (!res.ok) {
          throw new Error(
            `Cloud Tasks enqueue failed with HTTP ${res.status}: ${redactSensitiveText(text).slice(0, 300)}`
          );
        }

        let taskName = `${parent}/tasks/unknown`;
        try {
          const parsed = JSON.parse(text) as { name?: string };
          if (typeof parsed.name === 'string' && parsed.name.trim()) {
            taskName = parsed.name.trim();
          }
        } catch {
          // Keep fallback taskName when response body is empty
        }
        return { taskName };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export const defaultCloudTasksDispatcher = createCloudTasksDispatcher();
