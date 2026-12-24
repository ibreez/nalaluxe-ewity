import type { Request, Response, NextFunction } from 'express';
import { OAuth2Client } from 'google-auth-library';
import { isValidEmail, isValidId, stripHeaderNewlines } from './validation.js';

export interface VerifiedServiceCaller {
  email: string;
  subject: string;
  audience: string;
}

export interface EwityActorContext {
  uid: string;
  email: string | null;
}

export interface ServiceAuthenticatedRequest extends Request {
  serviceCaller?: VerifiedServiceCaller;
  ewityActor?: EwityActorContext;
}

export interface OidcTokenPayload {
  email?: string;
  email_verified?: boolean;
  sub?: string;
  aud?: string | string[];
  iss?: string;
}

export interface EwitySyncAuthDeps {
  verifyIdTokenFn?: (idToken: string, expectedAudience: string) => Promise<OidcTokenPayload>;
  getAllowedCallerSasFn?: () => string[];
  getExpectedAudienceFn?: () => string | null;
}

const VALID_GOOGLE_ISSUERS = new Set([
  'https://accounts.google.com',
  'accounts.google.com',
]);

export const EWITY_ACTOR_UID_HEADER = 'x-ewity-actor-uid';
export const EWITY_ACTOR_EMAIL_HEADER = 'x-ewity-actor-email';

const defaultOAuth2Client = new OAuth2Client();

export function normalizeAudienceUrl(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\/+$/, '');
}

export function getAllowedCallerServiceAccounts(): string[] {
  const raw = process.env.EWITY_SYNC_ALLOWED_CALLER_SAS || '';
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && s.includes('@'));
}

export function getExpectedEwitySyncAudience(): string | null {
  return (
    normalizeAudienceUrl(process.env.EWITY_SYNC_AUDIENCE) ||
    normalizeAudienceUrl(process.env.EWITY_SYNC_SERVICE_URL)
  );
}

async function verifyGoogleOidcToken(
  idToken: string,
  expectedAudience: string
): Promise<OidcTokenPayload> {
  const ticket = await defaultOAuth2Client.verifyIdToken({
    idToken,
    audience: expectedAudience,
  });
  const payload = ticket.getPayload();
  if (!payload) {
    throw new Error('OIDC token payload is empty.');
  }
  return {
    email: payload.email,
    email_verified: payload.email_verified,
    sub: payload.sub,
    aud: payload.aud,
    iss: payload.iss,
  };
}

function sanitizeActorUid(raw: string | undefined, fallbackEmail: string): string {
  const cleaned = stripHeaderNewlines(raw || '').trim().slice(0, 128);
  if (cleaned && isValidId(cleaned)) {
    return cleaned;
  }
  return `svc_${fallbackEmail.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100)}`;
}

function sanitizeActorEmail(raw: string | undefined): string | null {
  const cleaned = stripHeaderNewlines(raw || '').trim().toLowerCase().slice(0, 254);
  if (cleaned && isValidEmail(cleaned)) {
    return cleaned;
  }
  return null;
}

function parseBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

/**
 * Verifies a Google-signed Cloud Run OIDC identity token on `/api/internal/ewity/*`.
 * Fails closed whenever the allowed caller list or expected audience is unconfigured.
 * Never accepts Ewity tokens, webhook secrets, or unverified caller headers as fallback auth.
 */
export function createRequireEwitySyncCaller(deps: EwitySyncAuthDeps = {}) {
  const verifyIdTokenFn = deps.verifyIdTokenFn || verifyGoogleOidcToken;
  const getAllowedCallerSasFn = deps.getAllowedCallerSasFn || getAllowedCallerServiceAccounts;
  const getExpectedAudienceFn = deps.getExpectedAudienceFn || getExpectedEwitySyncAudience;

  return async function requireEwitySyncCaller(
    req: ServiceAuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    const allowedSas = getAllowedCallerSasFn();
    if (allowedSas.length === 0) {
      res.status(503).json({
        error: 'Internal Ewity caller allowlist is not configured.',
        code: 'EWITY_SYNC_AUTH_NOT_CONFIGURED',
      });
      return;
    }

    const expectedAudience = getExpectedAudienceFn();
    if (!expectedAudience) {
      res.status(503).json({
        error: 'Internal Ewity OIDC audience is not configured.',
        code: 'EWITY_SYNC_AUDIENCE_NOT_CONFIGURED',
      });
      return;
    }

    const idToken = parseBearerToken(req.header('authorization'));
    if (!idToken) {
      res.status(401).json({
        error: 'Missing or malformed service identity token.',
        code: 'MISSING_SERVICE_TOKEN',
      });
      return;
    }

    let payload: OidcTokenPayload;
    try {
      payload = await verifyIdTokenFn(idToken, expectedAudience);
    } catch {
      res.status(401).json({
        error: 'Invalid or expired service identity token.',
        code: 'INVALID_SERVICE_TOKEN',
      });
      return;
    }

    if (!payload.iss || !VALID_GOOGLE_ISSUERS.has(payload.iss)) {
      res.status(401).json({
        error: 'Untrusted service identity token issuer.',
        code: 'INVALID_SERVICE_TOKEN',
      });
      return;
    }

    const normalizedAudience = normalizeAudienceUrl(expectedAudience);
    const tokenAudiences = Array.isArray(payload.aud)
      ? payload.aud
      : typeof payload.aud === 'string'
      ? [payload.aud]
      : [];
    const audienceMatches = tokenAudiences.some(
      (aud) => normalizeAudienceUrl(aud) === normalizedAudience
    );
    if (!audienceMatches) {
      res.status(401).json({
        error: 'Service identity token audience mismatch.',
        code: 'INVALID_SERVICE_TOKEN',
      });
      return;
    }

    const callerEmail = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    if (!callerEmail || payload.email_verified !== true) {
      res.status(403).json({
        error: 'Service identity email is missing or unverified.',
        code: 'CALLER_NOT_ALLOWED',
      });
      return;
    }

    if (!allowedSas.includes(callerEmail)) {
      res.status(403).json({
        error: 'Service identity is not authorized to invoke internal Ewity endpoints.',
        code: 'CALLER_NOT_ALLOWED',
      });
      return;
    }

    req.serviceCaller = {
      email: callerEmail,
      subject: typeof payload.sub === 'string' ? payload.sub : callerEmail,
      audience: expectedAudience,
    };

    // Actor headers are trusted for attribution ONLY after OIDC caller verification succeeds.
    req.ewityActor = {
      uid: sanitizeActorUid(req.header(EWITY_ACTOR_UID_HEADER), callerEmail),
      email: sanitizeActorEmail(req.header(EWITY_ACTOR_EMAIL_HEADER)) || callerEmail,
    };

    next();
  };
}
