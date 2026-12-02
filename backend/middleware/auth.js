import { verifyToken } from '../utils/auth.js';

/**
 * Requires a valid "Authorization: Bearer <token>" header.
 * On success sets req.user = { id, role, name }.
 */
export function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const payload = verifyToken(auth.slice(7));
  if (!payload) {
    return res.status(401).json({ error: 'Invalid or expired token — please sign in again' });
  }
  req.user = { id: payload.userId, role: payload.role, name: payload.name || payload.role };
  next();
}

/**
 * Restricts a route to the given roles (case-insensitive). Admin is not implicitly allowed —
 * list it explicitly where an administrator should have access.
 */
export function requireRole(...roles) {
  const allowed = roles.map((r) => r.toLowerCase());
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (!allowed.includes(req.user.role)) {
      return res.status(403).json({ error: `This action requires role: ${roles.join(' or ')}` });
    }
    next();
  };
}

/** Display name used as the "actor" in ledger entries. */
export function actorOf(req) {
  if (!req.user) return 'system';
  const role = req.user.role ? req.user.role[0].toUpperCase() + req.user.role.slice(1) : '';
  return req.user.name ? `${req.user.name}${role ? ` (${role})` : ''}` : role || 'unknown';
}
