import crypto from 'crypto';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(password, salt, 64).toString('hex');
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(test, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const DEV_SECRET = 'medichain-dev-secret-change-in-production';
const JWT_SECRET = process.env.JWT_SECRET || DEV_SECRET;
if (!process.env.JWT_SECRET) {
  console.warn(
    '[auth] JWT_SECRET is not set — using an insecure development secret. Set JWT_SECRET in production.'
  );
}

// Token lifetime (hours). Default 12h = one clinic shift.
const TOKEN_TTL_MS = Number(process.env.TOKEN_TTL_HOURS || 12) * 60 * 60 * 1000;

function hmac(data) {
  return crypto.createHmac('sha256', JWT_SECRET).update(data).digest('base64url');
}

/**
 * Sign a compact HS256 JWT. Payload carries userId, role (lower-case) and display name,
 * plus iat / exp in seconds (standard JWT claims).
 */
export function signToken(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const now = Date.now();
  const claims = {
    userId: String(payload.userId),
    role: String(payload.role || '').toLowerCase(),
    name: payload.name ? String(payload.name) : undefined,
    iat: Math.floor(now / 1000),
    exp: Math.floor((now + TOKEN_TTL_MS) / 1000),
  };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${body}.${hmac(`${header}.${body}`)}`;
}

/** Returns { userId, role, name } for a valid, unexpired token, otherwise null. */
export function verifyToken(token) {
  try {
    const [header, body, signature] = String(token || '').split('.');
    if (!header || !body || !signature) return null;
    const expected = Buffer.from(hmac(`${header}.${body}`));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!payload.exp || Date.now() / 1000 >= payload.exp) return null;
    return {
      userId: payload.userId,
      role: String(payload.role).toLowerCase(),
      name: payload.name || null,
    };
  } catch {
    return null;
  }
}
