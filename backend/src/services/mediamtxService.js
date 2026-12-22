import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../config.js';

let processHandle;
let serviceError = 'MediaMTX has not started.';
let stopping = false;

function isPrivateIpv4(address) {
  const [first, second] = address.split('.').map(Number);
  return first === 10
    || (first === 192 && second === 168)
    || (first === 172 && second >= 16 && second <= 31);
}

function lanAddresses() {
  const addresses = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      if (!entry.internal && entry.family === 'IPv4' && isPrivateIpv4(entry.address)) {
        addresses.push(entry.address);
      }
    }
  }
  return [...new Set(addresses)];
}

async function writeConfig() {
  await mkdir(path.dirname(config.mediaMtxConfig), { recursive: true });
  const additionalHosts = lanAddresses().map((address) => `  - ${address}`).join('\n');
  const contents = `logLevel: error
logDestinations: [stdout]
api: yes
apiAddress: 127.0.0.1:${config.mediaMtxApiPort}
rtsp: no
hls: yes
hlsAddress: 127.0.0.1:${config.mediaMtxHlsPort}
hlsAllowOrigins: []
webrtc: yes
webrtcAddress: 127.0.0.1:${config.mediaMtxWebRtcPort}
webrtcLocalUDPAddress: :${config.mediaMtxWebRtcUdpPort}
webrtcAllowOrigins: []
webrtcAdditionalHosts:
${additionalHosts || '  - 127.0.0.1'}
paths:
  all_others:
    source: publisher
`;
  await writeFile(config.mediaMtxConfig, contents, 'utf8');
}

async function apiRequest(route, options = {}) {
  const response = await fetch(`${config.mediaMtxApiUrl}${route}`, {
    ...options,
    signal: AbortSignal.timeout(2500),
    headers: { 'content-type': 'application/json', ...options.headers }
  });
  if (!response.ok) {
    const error = new Error(`MediaMTX API returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  if (response.status === 204) return null;
  return response.json();
}

export const mediaMtxService = {
  getError() {
    return serviceError;
  },
  async start() {
    if (processHandle && processHandle.exitCode === null) return;
    stopping = false;
    await writeConfig();
    processHandle = spawn(config.mediaMtxExecutable, [config.mediaMtxConfig], {
      cwd: path.dirname(config.mediaMtxExecutable),
      windowsHide: true,
      stdio: ['ignore', 'inherit', 'inherit']
    });
    processHandle.on('error', () => {
      serviceError = 'Could not start MediaMTX. Verify the MediaMTX executable path.';
    });
    processHandle.on('exit', (code) => {
      serviceError = stopping
        ? 'MediaMTX is stopped.'
        : `MediaMTX exited unexpectedly${code === null ? '' : ` with code ${code}`}.`;
      processHandle = undefined;
    });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (processHandle?.exitCode !== null && processHandle?.exitCode !== undefined) break;
      try {
        await apiRequest('/v3/paths/list');
        serviceError = '';
        return;
      } catch {
        await delay(500);
      }
    }
    serviceError ||= 'MediaMTX did not become ready. Check that its ports are available.';
  },
  async stop() {
    if (!processHandle || processHandle.exitCode !== null) return;
    const child = processHandle;
    stopping = true;
    processHandle = undefined;
    child.kill();
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      delay(3000)
    ]);
  },
  async addPath(name, source) {
    if (serviceError) throw Object.assign(new Error(serviceError), { status: 503 });
    const url = new URL(source);
    await apiRequest(`/v3/config/paths/add/${encodeURIComponent(name)}`, {
      method: 'POST',
      body: JSON.stringify({ source: url.href, sourceOnDemand: false })
    });
  },
  async removePath(name) {
    if (serviceError) return;
    try {
      await apiRequest(`/v3/config/paths/delete/${encodeURIComponent(name)}`, { method: 'DELETE' });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  },
  async getPathStatus(name) {
    if (serviceError) return { online: false, error: serviceError };
    try {
      const result = await apiRequest(`/v3/paths/get/${encodeURIComponent(name)}`);
      return { online: Boolean(result?.online ?? result?.ready ?? result?.sourceReady), error: null };
    } catch (error) {
      return { online: false, error: error.status === 404 ? null : error.message };
    }
  },
  async restorePaths(cameras) {
    if (serviceError) return;
    const failedIds = [];
    for (const camera of cameras) {
      try {
        await this.addPath(`camera-${camera.id}`, buildSourceUrl(camera));
      } catch {
        failedIds.push(camera.id);
      }
    }
    if (failedIds.length) throw new Error(`Could not restore MediaMTX paths for camera IDs: ${failedIds.join(', ')}.`);
  }
};

export function buildSourceUrl(camera) {
  const url = new URL(camera.rtspUrl);
  if (camera.username) url.username = camera.username;
  if (camera.password) url.password = camera.password;
  return url.href;
}
