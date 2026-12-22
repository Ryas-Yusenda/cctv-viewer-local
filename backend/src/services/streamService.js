import { randomUUID } from 'node:crypto';
import { cameraService } from './cameraService.js';
import { buildSourceUrl, mediaMtxService } from './mediamtxService.js';

function getPath(id) {
  return `camera-${id}`;
}

export const streamService = {
  async test(input) {
    const url = await cameraService.validateUrl(input.rtspUrl);
    const camera = { ...input, id: 'test', rtspUrl: url.href };
    const path = `test-${randomUUID()}`;
    try {
      await mediaMtxService.addPath(path, buildSourceUrl(camera));
      const deadline = Date.now() + 10000;
      let status;
      do {
        status = await mediaMtxService.getPathStatus(path);
        if (status.online) return { online: true, message: 'RTSP connection succeeded.' };
        if (status.error) throw Object.assign(new Error(status.error), { status: 503 });
        await new Promise((resolve) => setTimeout(resolve, 500));
      } while (Date.now() < deadline);
      return { online: false, message: 'Could not connect to the camera. Check its RTSP URL, credentials, and network access.' };
    } finally {
      await mediaMtxService.removePath(path);
    }
  },
  async getStream(id) {
    const camera = cameraService.get(id);
    if (!camera) return null;
    return {
      id: camera.id,
      path: getPath(id),
      webrtcUrl: `/api/streams/${id}/webrtc`,
      hlsUrl: `/api/streams/${id}/hls/index.m3u8`,
      statusUrl: `/api/cameras/${id}/status`
    };
  },
  async getStatus(id) {
    if (!cameraService.get(id)) return null;
    return mediaMtxService.getPathStatus(getPath(id));
  },
  async upsert(camera, replace = false) {
    const path = getPath(camera.id);
    if (replace) await mediaMtxService.removePath(path);
    await mediaMtxService.addPath(path, buildSourceUrl(camera));
  },
  remove(id) {
    return mediaMtxService.removePath(getPath(id));
  }
};
