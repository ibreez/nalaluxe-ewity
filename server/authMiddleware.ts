import type { Request, Response, NextFunction } from 'express';
import { adminAuth, adminDb, isPermissionDeniedError } from './firebaseAdmin.js';

export interface AuthenticatedUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  role: 'admin' | 'customer';
}

export interface AuthenticatedRequest extends Request {
  authUser?: AuthenticatedUser;
  rawBody?: Buffer;
}

const BOOTSTRAP_ADMIN_EMAIL = 'ibryxx@gmail.com';

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({
      error: 'Authentication required. Please sign in and try again.',
      code: 'UNAUTHENTICATED',
    });
  }

  try {
    const decoded = await adminAuth.verifyIdToken(token);
    const email = decoded.email || null;
    const emailVerified = Boolean(decoded.email_verified);

    let role: 'admin' | 'customer' =
      email === BOOTSTRAP_ADMIN_EMAIL && emailVerified ? 'admin' : 'customer';

    if (role !== 'admin') {
      try {
        const userSnap = await adminDb.collection('users').doc(decoded.uid).get();
        if (userSnap.exists && userSnap.data()?.role === 'admin') {
          role = 'admin';
        }
      } catch (dbErr) {
        if (!isPermissionDeniedError(dbErr)) {
          console.error('Auth role lookup error:', dbErr);
        }
      }
    }

    req.authUser = {
      uid: decoded.uid,
      email,
      emailVerified,
      role,
    };

    return next();
  } catch (err) {
    console.warn('Invalid Firebase ID token:', err instanceof Error ? err.message : err);
    return res.status(401).json({
      error: 'Invalid or expired authentication token.',
      code: 'INVALID_TOKEN',
    });
  }
}

export async function requireAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  await requireAuth(req, res, () => {
    if (!req.authUser || req.authUser.role !== 'admin') {
      return res.status(403).json({
        error: 'Administrator privileges are required for this action.',
        code: 'FORBIDDEN',
      });
    }
    return next();
  });
}
