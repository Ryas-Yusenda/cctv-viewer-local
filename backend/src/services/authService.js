import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { database } from '../database.js';

const scryptAsync = promisify(scrypt);
const passwordKeyLength = 64;
const sessionLifetimeMs = 12 * 60 * 60 * 1000;
const loginWindowMs = 15 * 60 * 1000;
const loginFailureLimit = 5;
const sessions = new Map();
const loginFailures = new Map();
const getAdmin = database.prepare('SELECT password_salt, password_hash FROM app_auth WHERE id = 1');
const saveAdmin = database.prepare(`
  INSERT OR IGNORE INTO app_auth (id, password_salt, password_hash, created_at)
  VALUES (1, ?, ?, ?)
`);

function digest(token) {
  return createHash('sha256').update(token).digest('hex');
}

function pruneExpiredSessions() {
  const now = Date.now();
  for (const [key, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(key);
  }
}

export const authService = {
  isConfigured() {
    return Boolean(getAdmin.get());
  },
  async setPassword(password) {
    const salt = randomBytes(16);
    const passwordHash = await scryptAsync(password, salt, passwordKeyLength, {
      N: 32768,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024
    });
    const result = saveAdmin.run(salt.toString('hex'), passwordHash.toString('hex'), new Date().toISOString());
    if (!result.changes) throw Object.assign(new Error('Administrator setup is already complete.'), { status: 409 });
  },
  async login(address, password) {
    const now = Date.now();
    const recentFailures = (loginFailures.get(address) || []).filter((time) => now - time < loginWindowMs);
    if (recentFailures.length >= loginFailureLimit) {
      loginFailures.set(address, recentFailures);
      throw Object.assign(new Error('Too many login attempts. Try again later.'), { status: 429 });
    }

    const record = getAdmin.get();
    const salt = record ? Buffer.from(record.password_salt, 'hex') : randomBytes(16);
    const candidate = await scryptAsync(password, salt, passwordKeyLength, {
      N: 32768,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024
    });
    const expected = record ? Buffer.from(record.password_hash, 'hex') : randomBytes(passwordKeyLength);
    const valid = candidate.length === expected.length && timingSafeEqual(candidate, expected);
    if (!record || !valid) {
      recentFailures.push(now);
      loginFailures.set(address, recentFailures);
      throw Object.assign(new Error('Incorrect password.'), { status: 401 });
    }

    loginFailures.delete(address);
    return this.createSession();
  },
  createSession() {
    pruneExpiredSessions();
    const token = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + sessionLifetimeMs;
    sessions.set(digest(token), { role: 'admin', expiresAt });
    return { token, expiresAt };
  },
  getSession(token) {
    if (!token) return null;
    const key = digest(token);
    const session = sessions.get(key);
    if (!session || session.expiresAt <= Date.now()) {
      sessions.delete(key);
      return null;
    }
    return { ...session, key };
  },
  revokeSession(token) {
    if (token) sessions.delete(digest(token));
  }
};
