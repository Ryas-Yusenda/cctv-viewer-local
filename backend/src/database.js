import Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

mkdirSync(path.dirname(config.databasePath), { recursive: true });
mkdirSync(config.dataDirectory, { recursive: true });

const keyPath = path.join(config.dataDirectory, 'credentials.key');
let encryptionKey;

try {
  encryptionKey = readFileSync(keyPath);
  if (encryptionKey.length !== 32) {
    throw new Error('The saved credential encryption key is invalid.');
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  encryptionKey = randomBytes(32);
  writeFileSync(keyPath, encryptionKey, { flag: 'wx' });
}

function encrypt(value) {
  if (value === null || value === undefined || value === '') return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${encrypted.toString('base64')}`;
}

function decrypt(value) {
  if (!value) return null;
  const [iv, tag, encrypted] = value.split('.').map((part) => Buffer.from(part, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

export const database = new Database(config.databasePath);
database.pragma('journal_mode = WAL');
database.exec(`
  CREATE TABLE IF NOT EXISTS cameras (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    rtsp_url TEXT NOT NULL,
    username TEXT,
    password TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )
`);
database.exec(`
  CREATE TABLE IF NOT EXISTS app_auth (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  )
`);

const selectCameras = database.prepare('SELECT * FROM cameras ORDER BY id');
const selectCamera = database.prepare('SELECT * FROM cameras WHERE id = ?');
const insertCamera = database.prepare(`
  INSERT INTO cameras (name, rtsp_url, username, password, created_at, updated_at)
  VALUES (@name, @rtsp_url, @username, @password, @created_at, @updated_at)
`);
const updateCamera = database.prepare(`
  UPDATE cameras
  SET name = @name, rtsp_url = @rtsp_url, username = @username, password = @password, updated_at = @updated_at
  WHERE id = @id
`);

function hydrate(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    rtspUrl: row.rtsp_url,
    username: decrypt(row.username),
    password: decrypt(row.password),
    credentialsConfigured: Boolean(row.username || row.password),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export const cameraRepository = {
  list() {
    return selectCameras.all().map(hydrate);
  },
  get(id) {
    return hydrate(selectCamera.get(id));
  },
  create(camera) {
    const now = new Date().toISOString();
    const result = insertCamera.run({
      name: camera.name,
      rtsp_url: camera.rtspUrl,
      username: encrypt(camera.username),
      password: encrypt(camera.password),
      created_at: now,
      updated_at: now
    });
    return this.get(Number(result.lastInsertRowid));
  },
  update(id, camera) {
    const existing = this.get(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    updateCamera.run({
      id,
      name: camera.name ?? existing.name,
      rtsp_url: camera.rtspUrl ?? existing.rtspUrl,
      username: encrypt(camera.clearCredentials ? null : (camera.username ?? existing.username)),
      password: encrypt(camera.clearCredentials ? null : (camera.password ?? existing.password)),
      updated_at: now
    });
    return this.get(id);
  },
  delete(id) {
    return database.prepare('DELETE FROM cameras WHERE id = ?').run(id).changes > 0;
  }
};
