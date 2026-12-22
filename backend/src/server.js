import express from 'express';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { cameraRepository } from './database.js';
import { requireAdmin, requireSameOrigin } from './middleware/auth.js';
import { asyncRoute, errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import authRouter from './routes/auth.js';
import camerasRouter from './routes/cameras.js';
import streamsRouter from './routes/streams.js';
import { mediaMtxService } from './services/mediamtxService.js';

const app = express();
const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const frontendBuild = path.resolve(currentDirectory, '../../frontend/dist');
const pidFile = path.join(config.dataDirectory, 'backend.pid');

app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

function isLocalAddress(address = '') {
  const normalized = address.replace(/^::ffff:/, '');
  if (normalized === '::1' || normalized === 'localhost') return true;
  const octets = normalized.split('.').map(Number);
  return octets.length === 4 && (
    octets[0] === 10
    || octets[0] === 127
    || (octets[0] === 192 && octets[1] === 168)
    || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    || (octets[0] === 169 && octets[1] === 254)
  );
}

app.use((req, res, next) => {
  if (!isLocalAddress(req.socket.remoteAddress)) {
    return res.status(403).json({ success: false, error: 'Local network access only.' });
  }
  return next();
});

function createRateLimiter(limit, windowMs) {
  const attempts = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const address = req.socket.remoteAddress || 'unknown';
    const current = attempts.get(address);
    const bucket = current && now - current.startedAt < windowMs
      ? current
      : { startedAt: now, count: 0 };
    bucket.count += 1;
    attempts.set(address, bucket);
    if (attempts.size > 1024) {
      for (const [key, value] of attempts) {
        if (now - value.startedAt >= windowMs) attempts.delete(key);
      }
    }
    if (bucket.count > limit) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((windowMs - (now - bucket.startedAt)) / 1000))));
      return res.status(429).json({ success: false, error: 'Too many requests. Try again shortly.' });
    }
    return next();
  };
}

app.use('/api', createRateLimiter(1200, 60 * 1000));
app.use('/api/streams', express.raw({ type: 'application/sdp', limit: '64kb' }));
app.get('/api/health', (_req, res) => {
  res.json({
    success: true,
    data: {
      status: 'ok',
      mediaMtx: mediaMtxService.getError() ? 'offline' : 'online',
      maxActiveStreams: config.maxActiveStreams
    }
  });
});
app.use('/api/auth', authRouter);
app.use('/api/cameras', requireAdmin, requireSameOrigin);
app.use('/api/streams', requireAdmin, requireSameOrigin);
app.use('/api/cameras/test', createRateLimiter(10, 60 * 1000));
app.use('/api/cameras', camerasRouter);
app.use('/api/streams', streamsRouter);

app.post('/api/internal/shutdown', (req, res) => {
  if (!isLocalAddress(req.socket.remoteAddress) || !req.socket.remoteAddress?.replace(/^::ffff:/, '').startsWith('127.')) {
    return res.status(404).json({ success: false, error: 'Route not found.' });
  }
  res.json({ success: true, data: { stopping: true } });
  setImmediate(() => void shutdown());
});
app.use('/api', notFoundHandler);

if (existsSync(frontendBuild)) {
  app.use(express.static(frontendBuild));
  app.get('*', (_req, res) => res.sendFile(path.join(frontendBuild, 'index.html')));
}

app.use(notFoundHandler);
app.use(errorHandler);

const server = config.tlsCertPath
  ? createHttpsServer({ cert: readFileSync(config.tlsCertPath), key: readFileSync(config.tlsKeyPath) }, app)
  : createHttpServer(app);
server.listen(config.port, config.host, async () => {
  writeFileSync(pidFile, String(process.pid), 'utf8');
  try {
    await mediaMtxService.start();
    if (!mediaMtxService.getError()) {
      await mediaMtxService.restorePaths(cameraRepository.list());
    }
  } catch (error) {
    console.error('MediaMTX initialization failed:', error.message);
  }
  const protocol = config.tlsCertPath ? 'https' : 'http';
  console.log(`Local CCTV backend listening on ${protocol}://localhost:${config.port}`);
});

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await mediaMtxService.stop();
  server.close(() => {
    if (existsSync(pidFile)) unlinkSync(pidFile);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

export { app };
