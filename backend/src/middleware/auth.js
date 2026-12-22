import { authService } from '../services/authService.js';

export function sessionToken(req) {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;
  const pair = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith('local_cctv_session='));
  return pair ? pair.slice('local_cctv_session='.length) : null;
}

export function requireAdmin(req, res, next) {
  const session = authService.getSession(sessionToken(req));
  if (!session || session.role !== 'admin') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  req.authSession = session;
  return next();
}

export function requireSameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  const expectedOrigin = `${req.protocol}://${req.get('host')}`;
  if (origin !== expectedOrigin) {
    return res.status(403).json({ success: false, error: 'Requests must originate from this application.' });
  }
  return next();
}

export function isLoopbackAddress(address = '') {
  const normalized = address.replace(/^::ffff:/, '');
  return normalized === '::1' || normalized.startsWith('127.');
}
