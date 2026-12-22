import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const backendDirectory = path.dirname(fileURLToPath(import.meta.url));
export const projectDirectory = path.resolve(backendDirectory, '../..');
dotenv.config({ path: path.join(projectDirectory, '.env') });
const mediaMtxApiPort = Number.parseInt(process.env.MEDIAMTX_API_PORT || '9997', 10);

function resolveFromProject(value, fallback) {
  const resolved = value || fallback;
  return path.isAbsolute(resolved) ? resolved : path.resolve(projectDirectory, resolved);
}

export const config = {
  port: Number.parseInt(process.env.PORT || '8000', 10),
  host: '0.0.0.0',
  dataDirectory: resolveFromProject(process.env.DATA_DIR, 'data'),
  databasePath: resolveFromProject(process.env.DATABASE_PATH, 'data/cameras.sqlite'),
  mediaMtxExecutable: resolveFromProject(process.env.MEDIAMTX_PATH, 'mediamtx/mediamtx.exe'),
  mediaMtxConfig: resolveFromProject(process.env.MEDIAMTX_CONFIG, 'data/mediamtx.yml'),
  mediaMtxApiPort,
  mediaMtxApiUrl: `http://127.0.0.1:${mediaMtxApiPort}`,
  mediaMtxWebRtcPort: Number.parseInt(process.env.MEDIAMTX_WEBRTC_PORT || '8889', 10),
  mediaMtxHlsPort: Number.parseInt(process.env.MEDIAMTX_HLS_PORT || '8888', 10),
  mediaMtxWebRtcUdpPort: Number.parseInt(process.env.MEDIAMTX_WEBRTC_UDP_PORT || '8189', 10),
  maxActiveStreams: Number(process.env.MAX_ACTIVE_STREAMS || '16'),
  tlsCertPath: process.env.TLS_CERT_PATH ? resolveFromProject(process.env.TLS_CERT_PATH, '') : '',
  tlsKeyPath: process.env.TLS_KEY_PATH ? resolveFromProject(process.env.TLS_KEY_PATH, '') : ''
};

if (Boolean(config.tlsCertPath) !== Boolean(config.tlsKeyPath)) {
  throw new Error('TLS_CERT_PATH and TLS_KEY_PATH must be configured together.');
}

for (const [name, value] of Object.entries({
  PORT: config.port,
  MEDIAMTX_API_PORT: config.mediaMtxApiPort,
  MEDIAMTX_WEBRTC_PORT: config.mediaMtxWebRtcPort,
  MEDIAMTX_HLS_PORT: config.mediaMtxHlsPort,
  MEDIAMTX_WEBRTC_UDP_PORT: config.mediaMtxWebRtcUdpPort
})) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be a valid port.`);
  }
}

if (!Number.isInteger(config.maxActiveStreams) || config.maxActiveStreams < 1 || config.maxActiveStreams > 64) {
  throw new Error('MAX_ACTIVE_STREAMS must be an integer between 1 and 64.');
}
