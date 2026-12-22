import { Router } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { cameraService } from '../services/cameraService.js';
import { config } from '../config.js';
import { streamService } from '../services/streamService.js';
import { asyncRoute } from '../middleware/errorHandler.js';

const router = Router();
const mediaBaseUrl = `http://127.0.0.1`;
const hlsViewerTimeoutMs = 60 * 1000;
const whepSessionTimeoutMs = 12 * 60 * 60 * 1000;
const hlsViewers = new Map();
const whepSessions = new Map();
let pendingWhepSessions = 0;

function hlsQueryString(req) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(req.query)) {
    const validValue = typeof value === 'string' && (
      (key === 'session' && /^[A-Za-z0-9_-]{1,128}$/.test(value))
      || (['_HLS_msn', '_HLS_part'].includes(key) && /^\d{1,12}$/.test(value))
      || (key === '_HLS_skip' && ['YES', 'v2'].includes(value))
    );
    if (!validValue) {
      throw Object.assign(new Error('Invalid HLS query parameter.'), { status: 400 });
    }
    params.set(key, value);
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}

function pruneStreamSessions() {
  const now = Date.now();
  for (const [key, lastSeenAt] of hlsViewers) {
    if (now - lastSeenAt > hlsViewerTimeoutMs) hlsViewers.delete(key);
  }
  for (const [key, createdAt] of whepSessions) {
    if (now - createdAt > whepSessionTimeoutMs) whepSessions.delete(key);
  }
}

function activeStreamCount() {
  pruneStreamSessions();
  return hlsViewers.size + whepSessions.size + pendingWhepSessions;
}

router.get('/:id', asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || !cameraService.get(id)) {
    return res.status(404).json({ success: false, error: 'Camera not found.' });
  }
  const stream = await streamService.getStream(id);
  return res.json({ success: true, data: stream });
}));

async function proxyMedia(req, res, upstreamUrl, method, headers = {}, body, whepCameraId, onWhepResource) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once('aborted', abort);
  res.once('close', abort);
  try {
    const upstream = await fetch(upstreamUrl, {
      method,
      headers,
      ...(body ? { body } : {}),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)])
    });
    if (method === 'DELETE' && upstream.ok) onWhepResource?.();
    res.status(upstream.status);
    res.setHeader('Cache-Control', 'private, no-store');
    const contentType = upstream.headers.get('content-type');
    if (contentType) res.setHeader('Content-Type', contentType);
    const location = upstream.headers.get('location');
    if (location && whepCameraId) {
      const upstreamLocation = new URL(location, upstreamUrl);
      const resourcePrefix = `/camera-${whepCameraId}/whep/`;
      const resourceId = upstreamLocation.pathname.startsWith(resourcePrefix)
        ? decodeURIComponent(upstreamLocation.pathname.slice(resourcePrefix.length))
        : '';
      if (!/^[A-Za-z0-9_-]+$/.test(resourceId)) {
        throw Object.assign(new Error('Media gateway returned an invalid WebRTC resource.'), { status: 502 });
      }
      if (upstream.ok) onWhepResource?.(resourceId);
      res.setHeader('Location', `/api/streams/${whepCameraId}/webrtc/${encodeURIComponent(resourceId)}`);
    }
    if (!upstream.body) return res.end();
    try {
      await pipeline(Readable.fromWeb(upstream.body), res);
    } catch (error) {
      if (!res.destroyed) throw error;
    }
  } finally {
    req.off('aborted', abort);
    res.off('close', abort);
  }
}

router.get('/:id/hls/*', asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || !cameraService.get(id)) {
    return res.status(404).json({ success: false, error: 'Camera not found.' });
  }
  const segments = req.params[0].split('/');
  if (!segments.length || segments.some((segment) => !/^[A-Za-z0-9._-]+$/.test(segment) || segment === '.' || segment === '..')) {
    return res.status(400).json({ success: false, error: 'Invalid media resource path.' });
  }
  const resourcePath = segments.map(encodeURIComponent).join('/');
  const queryString = hlsQueryString(req);
  const viewerKey = `${req.authSession.key}:${id}`;
  const activeCount = activeStreamCount();
  const isExistingViewer = hlsViewers.has(viewerKey);
  if (!isExistingViewer && activeCount >= config.maxActiveStreams) {
    return res.status(429).json({ success: false, error: 'The active stream limit has been reached.' });
  }
  hlsViewers.set(viewerKey, Date.now());
  return proxyMedia(req, res, `${mediaBaseUrl}:${config.mediaMtxHlsPort}/camera-${id}/${resourcePath}${queryString}`, 'GET');
}));

router.delete('/:id/hls', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || !cameraService.get(id)) {
    return res.status(404).json({ success: false, error: 'Camera not found.' });
  }
  hlsViewers.delete(`${req.authSession.key}:${id}`);
  return res.status(204).end();
});

router.post('/:id/webrtc', asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || !cameraService.get(id)) {
    return res.status(404).json({ success: false, error: 'Camera not found.' });
  }
  if (activeStreamCount() >= config.maxActiveStreams) {
    return res.status(429).json({ success: false, error: 'The active stream limit has been reached.' });
  }
  pendingWhepSessions += 1;
  let sessionCreated = false;
  try {
    return await proxyMedia(
      req,
      res,
      `${mediaBaseUrl}:${config.mediaMtxWebRtcPort}/camera-${id}/whep`,
      'POST',
      { 'content-type': 'application/sdp', accept: 'application/sdp' },
      req.body,
      id,
      (resourceId) => {
        pendingWhepSessions -= 1;
        sessionCreated = true;
        whepSessions.set(`${id}:${resourceId}`, Date.now());
      }
    );
  } finally {
    if (!sessionCreated) pendingWhepSessions -= 1;
  }
}));

router.delete('/:id/webrtc/:resourceId', asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  const { resourceId } = req.params;
  if (!Number.isSafeInteger(id) || id < 1 || !cameraService.get(id)) {
    return res.status(404).json({ success: false, error: 'Camera not found.' });
  }
  if (!/^[A-Za-z0-9_-]+$/.test(resourceId)) {
    return res.status(400).json({ success: false, error: 'Invalid WebRTC resource.' });
  }
  return proxyMedia(
    req,
    res,
    `${mediaBaseUrl}:${config.mediaMtxWebRtcPort}/camera-${id}/whep/${encodeURIComponent(resourceId)}`,
    'DELETE',
    {},
    undefined,
    undefined,
    () => whepSessions.delete(`${id}:${resourceId}`)
  );
}));

export default router;
