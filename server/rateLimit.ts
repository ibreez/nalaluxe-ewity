import type { NextFunction, Request, Response } from 'express';

export interface RateLimitOptions {
  name: string;
  windowMs: number;
  max: number;
  message?: string;
}

interface BucketEntry {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, BucketEntry>();

// Periodic sweep to keep memory bounded; unref so it never delays shutdown or test scripts
const sweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of buckets.entries()) {
    if (entry.resetAt <= now) {
      buckets.delete(key);
    }
  }
}, 60_000);
if (typeof sweepTimer.unref === 'function') {
  sweepTimer.unref();
}

function getClientIp(req: Request): string {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  return String(ip).replace(/[^a-zA-Z0-9.:_-]/g, '').slice(0, 64) || 'unknown';
}

export function createRateLimiter(options: RateLimitOptions) {
  const { name, windowMs, max, message } = options;

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const key = `${name}:${getClientIp(req)}`;
    let entry = buckets.get(key);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));

    if (entry.count > max) {
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: message || 'Too many requests. Please wait a moment and try again.',
        code: 'RATE_LIMITED',
        retryAfterSeconds: retryAfterSec,
      });
    }

    return next();
  };
}
