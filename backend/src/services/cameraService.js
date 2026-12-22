import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { cameraRepository } from '../database.js';

function isPrivateAddress(address) {
  if (address.includes(':')) {
    const normalized = address.toLowerCase();
    return normalized === '::1' || normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('fe80:');
  }
  const octets = address.split('.').map(Number);
  return octets[0] === 10
    || octets[0] === 127
    || (octets[0] === 192 && octets[1] === 168)
    || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    || (octets[0] === 169 && octets[1] === 254);
}

export async function assertLocalRtspUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Object.assign(new Error('Enter a valid RTSP URL.'), { status: 400 });
  }
  if (!['rtsp:', 'rtsps:'].includes(url.protocol) || url.username || url.password || !url.hostname) {
    throw Object.assign(new Error('Use an RTSP URL without embedded credentials.'), { status: 400 });
  }
  if (url.hash || [...url.searchParams.keys()].some((key) => ['user', 'username', 'pass', 'password'].includes(key.toLowerCase()))) {
    throw Object.assign(new Error('Keep credentials out of the RTSP URL and enter them in the separate fields.'), { status: 400 });
  }
  let addresses;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname)) {
    addresses = [{ address: hostname }];
  } else {
    let lookupTimeout;
    try {
      addresses = await Promise.race([
        lookup(hostname, { all: true, verbatim: true }),
        new Promise((_, reject) => {
          lookupTimeout = setTimeout(() => reject(new Error('DNS lookup timed out.')), 3000);
        })
      ]);
    } catch {
      throw Object.assign(new Error('The camera host could not be resolved on this network.'), { status: 400 });
    } finally {
      clearTimeout(lookupTimeout);
    }
  }
  if (!addresses.length || addresses.some(({ address }) => !isPrivateAddress(address))) {
    throw Object.assign(new Error('Camera addresses must resolve to a private local-network IP.'), { status: 400 });
  }
  if (!isIP(hostname)) {
    const address = addresses[0];
    url.hostname = address.family === 6 ? `[${address.address}]` : address.address;
  }
  return url;
}

export const cameraService = {
  validateUrl: assertLocalRtspUrl,
  list() {
    return cameraRepository.list();
  },
  get(id) {
    return cameraRepository.get(id);
  },
  async create(input) {
    const url = await assertLocalRtspUrl(input.rtspUrl);
    return cameraRepository.create({ ...input, rtspUrl: url.href });
  },
  async update(id, input) {
    if (!input.rtspUrl) return cameraRepository.update(id, input);
    const url = await assertLocalRtspUrl(input.rtspUrl);
    return cameraRepository.update(id, { ...input, rtspUrl: url.href });
  },
  delete(id) {
    return cameraRepository.delete(id);
  }
};
