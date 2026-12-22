import { Router } from 'express';
import { z } from 'zod';
import { asyncRoute } from '../middleware/errorHandler.js';
import { isLoopbackAddress, requireAdmin, requireSameOrigin, sessionToken } from '../middleware/auth.js';
import { authService } from '../services/authService.js';

const router = Router();
const setupSchema = z.object({ password: z.string().min(12).max(1024) }).strict();
const loginSchema = z.object({ password: z.string().min(1).max(1024) }).strict();
const cookieLifetimeSeconds = 12 * 60 * 60;

function setSessionCookie(req, res, token) {
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `local_cctv_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${cookieLifetimeSeconds}${secure}`);
  res.setHeader('Cache-Control', 'no-store');
}

router.get('/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    success: true,
    data: {
      configured: authService.isConfigured(),
      authenticated: Boolean(authService.getSession(sessionToken(req)))
    }
  });
});

router.post('/setup', requireSameOrigin, asyncRoute(async (req, res) => {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    return res.status(403).json({ success: false, error: 'Initial administrator setup is available from this PC only.' });
  }
  if (authService.isConfigured()) {
    return res.status(409).json({ success: false, error: 'Administrator setup is already complete.' });
  }
  const { password } = setupSchema.parse(req.body);
  await authService.setPassword(password);
  const session = authService.createSession();
  setSessionCookie(req, res, session.token);
  return res.status(201).json({ success: true, data: { authenticated: true } });
}));

router.post('/login', requireSameOrigin, asyncRoute(async (req, res) => {
  if (!authService.isConfigured()) {
    return res.status(409).json({ success: false, error: 'Set up the administrator password on this PC first.' });
  }
  const { password } = loginSchema.parse(req.body);
  const session = await authService.login(req.socket.remoteAddress || 'unknown', password);
  setSessionCookie(req, res, session.token);
  return res.json({ success: true, data: { authenticated: true } });
}));

router.post('/logout', requireSameOrigin, requireAdmin, (req, res) => {
  authService.revokeSession(sessionToken(req));
  res.setHeader('Set-Cookie', 'local_cctv_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: { authenticated: false } });
});

export default router;
