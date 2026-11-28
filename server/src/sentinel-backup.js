import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync, backup } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { databaseFile } from './db/database.js';

const MAGIC = Buffer.from('grocery-db-v1\n');
const IV_BYTES = 12;
const TAG_BYTES = 16;

async function readKey(file) {
  const key = (await fs.readFile(file, 'utf8')).trim();
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error('Expected a 32-byte hex backup key');
  return Buffer.from(key, 'hex');
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function verifyDatabase(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA integrity_check').all().some(row => row.integrity_check !== 'ok')) throw new Error('SQLite integrity check failed');
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('SQLite foreign key check failed');
    return {
      migrations: db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row => row.version),
      prices: db.prepare('SELECT count(*) AS count FROM prices').get().count,
    };
  } finally {
    db.close();
  }
}

export async function snapshot({ source, directory, keyFile }) {
  const key = await readKey(keyFile);
  const working = await fs.mkdtemp(path.join(os.tmpdir(), 'grocery-backup-'));
  const raw = path.join(working, 'snapshot.db');
  const timestamp = new Date().toISOString().replace(/[-:.]/g, '');
  const name = 'grocery-' + timestamp + '-' + randomBytes(4).toString('hex') + '.db.enc';
  const archive = path.join(directory, name);
  const partial = archive + '.partial';
  const checksum = archive + '.sha256';
  try {
    const sourceDb = new DatabaseSync(source, { readOnly: true });
    try {
      await backup(sourceDb, raw);
    } finally {
      sourceDb.close();
    }
    const copied = new DatabaseSync(raw);
    try {
      copied.exec('PRAGMA journal_mode = DELETE');
    } finally {
      copied.close();
    }
    const details = verifyDatabase(raw);
    const iv = randomBytes(IV_BYTES);
    const header = Buffer.concat([MAGIC, iv]);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(header);
    await fs.writeFile(partial, header, { flag: 'wx', mode: 0o600 });
    await pipeline(createReadStream(raw), cipher, createWriteStream(partial, { flags: 'a' }));
    await fs.appendFile(partial, cipher.getAuthTag());
    await fs.writeFile(checksum, (await digest(partial)) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(partial, archive);
    return { name, ...details };
  } catch (error) {
    await Promise.all([partial, checksum].map(file => fs.rm(file, { force: true })));
    throw error;
  } finally {
    await fs.rm(working, { recursive: true, force: true });
  }
}

export async function restore({ archive, destination, keyFile }) {
  const key = await readKey(keyFile);
  const expected = (await fs.readFile(archive + '.sha256', 'utf8')).trim();
  if (!/^[0-9a-f]{64}$/.test(expected) || await digest(archive) !== expected) throw new Error('Backup SHA-256 check failed');
  const header = Buffer.alloc(MAGIC.length + IV_BYTES);
  const tag = Buffer.alloc(TAG_BYTES);
  const input = await fs.open(archive, 'r');
  let end;
  try {
    end = (await input.stat()).size - TAG_BYTES;
    if (end <= header.length) throw new Error('Invalid backup archive');
    await input.read(header, 0, header.length, 0);
    await input.read(tag, 0, tag.length, end);
  } finally {
    await input.close();
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Unknown backup format');
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(MAGIC.length));
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const directory = await fs.mkdtemp(path.join(path.dirname(destination), '.grocery-restore-'));
  const raw = path.join(directory, 'restored.db');
  try {
    await pipeline(createReadStream(archive, { start: header.length, end: end - 1 }), decipher, createWriteStream(raw, { flags: 'wx', mode: 0o600 }));
    const details = verifyDatabase(raw);
    await fs.link(raw, destination);
    return details;
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function main([mode, name], env) {
  const file = databaseFile(env);
  const directory = '/backups';
  const keyFile = '/run/secrets/backup_key';
  try {
    if (mode === 'snapshot') {
      const result = await snapshot({ source: file, directory, keyFile });
      console.log(result.name);
    } else if (mode === 'restore' && /^grocery-\d{8}T\d{9}Z-[0-9a-f]{8}\.db\.enc$/.test(name ?? '')) {
      console.log(JSON.stringify(await restore({ archive: path.join(directory, name), destination: file, keyFile })));
    } else throw new Error('Expected snapshot or restore and an archive name');
  } catch {
    console.error('Grocery SQLite backup operation failed');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2), process.env);
