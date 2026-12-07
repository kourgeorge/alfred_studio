// The on-disk store: data/state.json plus previews/, uploads/, media/ and telegram/.
// Same layout as studio/store.py FileStore, so old and new code read each other's files
// (but never run on the same folder at once: the lock here is inside this process only).
// Every write goes to a temporary file first and is then renamed into place.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const STATE_FILE = 'state.json';

export class StoreError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
    this.name = 'StoreError';
  }
}

// ---- Temporary public media links (Instagram fetches photos and videos by URL) ----
export const MEDIA_CHUNK = 2 * 1024 * 1024;
export const MEDIA_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'video/mp4': 'mp4' };
export const MEDIA_LIMIT = 50 * 1024 * 1024;
export const MEDIA_TTL = 3600;
export const MEDIA_MAX_TTL = 24 * 3600;
const MEDIA_TOKEN = /^[0-9a-f]{32}$/;

/** The public address the server serves this staged file at. */
export function mediaUrl(gatewayUrl: string, token: string, contentType: string): string {
  if (!MEDIA_TOKEN.test(String(token)) || !(contentType in MEDIA_TYPES)) throw new StoreError('Invalid media link.');
  const base = String(gatewayUrl ?? '').replace(/\/+$/, '');
  if (!base.startsWith('https://')) throw new StoreError('The gateway address must start with https://.');
  return `${base}/media/${token}.${MEDIA_TYPES[contentType]}`;
}

// ---- Draft previews ----
export const PREVIEW_PREFIX = 'data:image/jpeg;base64,';
const PREVIEW_ID = /^[A-Za-z0-9_-]{1,100}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export const previewPath = (draftId: string): string => `previews/${draftId}.jpg`;

/** Python's isoformat for UTC: 2026-10-06T10:22:01.123456+00:00. */
export function nowIso(date = new Date()): string {
  return `${date.toISOString().slice(0, 23)}000+00:00`;
}

type Json = Record<string, any>;
export type State = Json;

/**
 * Move inline draft images out of state.json; returns {file path: JPEG bytes}.
 * A moved draft gets preview=null and has_preview=true; the page fetches the image
 * on demand from previews/<draft id>.jpg. Runs on every write, so old drafts that
 * still hold an inline image are moved on the next change.
 */
export function splitPreviews(state: State): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  for (const draft of (state.drafts ?? []) as Json[]) {
    const preview = draft.preview;
    if (typeof preview === 'string' && preview.startsWith(PREVIEW_PREFIX)) {
      const text = preview.slice(PREVIEW_PREFIX.length);
      const data = text.length % 4 === 0 && BASE64.test(text) ? Buffer.from(text, 'base64') : Buffer.alloc(0);
      if (data.length && PREVIEW_ID.test(String(draft.id ?? ''))) {
        files[previewPath(draft.id)] = data;
        draft.preview = null;
        draft.has_preview = true;
      } else {
        draft.preview = null; // Unusable image: drop it rather than bloat state.json.
      }
    } else if (draft.has_preview && !draft.preview && ['deleted', 'discarded'].includes(draft.status)) {
      draft.has_preview = false;
    }
  }
  return files;
}

export function emptyState(): State {
  return {
    version: 1, updated_at: nowIso(), drafts: [], schedules: [], operations: [],
    posted: { image: [], video: [], question: [], news: [] },
  };
}

const sha1 = (bytes: Uint8Array): string => createHash('sha1').update(bytes).digest('hex');
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code;
const MISSING = ['ENOENT', 'ENOTDIR', 'EISDIR'];
const UNAVAILABLE = 'The uploaded file is incomplete or unavailable. Upload it again.';

export interface StoreOptions {
  /** Clock in seconds, for tests. */
  now?: () => number;
  /** Environment, for INITIAL_POSTED_HISTORY. */
  env?: Record<string, string | undefined>;
}

export class FileStore {
  readonly root: string;
  private tail: Promise<unknown> = Promise.resolve();
  private now: () => number;
  private env: Record<string, string | undefined>;

  constructor(root?: string, options: StoreOptions = {}) {
    this.env = options.env ?? process.env;
    this.root = path.resolve(root ?? String(this.env.STUDIO_STATE_DIR ?? ''));
    this.now = options.now ?? (() => Date.now() / 1000);
  }

  /** Inside the state folder only: no empty, "." or ".." pieces and no leading slash. */
  private resolve(file: string): string {
    const parts = String(file).split('/');
    if (!file || String(file).startsWith('/') || parts.some(p => p === '' || p === '.' || p === '..'))
      throw new StoreError('Invalid file path.');
    return path.join(this.root, ...parts);
  }

  /** Stricter check for files the web server hands out or accepts. */
  private resolvePublic(file: string): string {
    const parts = String(file).split('/');
    if (!/^(uploads|media|telegram|previews)\//.test(file) || parts.some(p => !/^[A-Za-z0-9._-]+$/.test(p) || p === '.' || p === '..'))
      throw new StoreError('Not found.', 404);
    return this.resolve(file);
  }

  /** One change at a time inside this process. */
  private locked<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async writeAtomic(target: string, data: Uint8Array): Promise<void> {
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = path.join(path.dirname(target), `.tmp-${randomBytes(6).toString('hex')}`);
    try {
      const handle = await fs.open(tmp, 'w', 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.chmod(tmp, 0o600);
      await fs.rename(tmp, target);
    } catch (error) {
      await fs.rm(tmp, { force: true });
      throw error;
    }
  }

  async initialize(): Promise<void> {
    await this.locked(async () => {
      await fs.mkdir(this.root, { recursive: true });
      await fs.chmod(this.root, 0o700);
      const target = path.join(this.root, STATE_FILE);
      try {
        await fs.access(target);
        return;
      } catch { /* not there yet */ }
      const state = emptyState();
      if (this.env.INITIAL_POSTED_HISTORY) state.posted = JSON.parse(this.env.INITIAL_POSTED_HISTORY);
      await this.writeAtomic(target, Buffer.from(JSON.stringify(state)));
    });
  }

  private async readState(): Promise<{ state: State; sha: string }> {
    const raw = await fs.readFile(path.join(this.root, STATE_FILE));
    return { state: JSON.parse(raw.toString('utf8')), sha: sha1(raw) };
  }

  /** The state and its content hash. Writers replace the file atomically, so no lock is needed. */
  read(): Promise<{ state: State; sha: string }> {
    return this.readState();
  }

  async readFile(file: string, limit: number): Promise<Buffer> {
    const target = this.resolve(file);
    let data: Buffer;
    try {
      if ((await fs.stat(target)).size > limit) throw new StoreError('The uploaded file is too large.');
      data = await fs.readFile(target);
    } catch (error) {
      if (error instanceof StoreError) throw error;
      if (MISSING.includes(codeOf(error) ?? '')) throw new StoreError(UNAVAILABLE);
      throw error;
    }
    if (data.length > limit) throw new StoreError('The uploaded file is too large.');
    return data;
  }

  /** Names in a folder (sorted), or null when it does not exist or is empty. */
  async list(folder: string): Promise<string[] | null> {
    let names: string[];
    try {
      names = await fs.readdir(this.resolve(folder.replace(/\/+$/, '')));
    } catch (error) {
      if (MISSING.includes(codeOf(error) ?? '')) return null;
      throw error;
    }
    names = names.filter(name => !name.startsWith('.tmp-')).sort();
    return names.length ? names : null;
  }

  private async saveFiles(writes: Record<string, Uint8Array>, deletes: string[]): Promise<void> {
    for (const file of deletes) {
      const target = this.resolve(file);
      try {
        await fs.unlink(target);
      } catch (error) {
        if (['ENOENT', 'EISDIR', 'EPERM'].includes(codeOf(error) ?? '')) continue;
        throw error;
      }
      let parent = path.dirname(target);
      while (parent !== this.root) { // Drop folders left empty.
        try { await fs.rmdir(parent); } catch { break; }
        parent = path.dirname(parent);
      }
    }
    for (const [file, data] of Object.entries(writes)) await this.writeAtomic(this.resolve(file), data);
  }

  /** Write and delete files together. */
  save(writes: Record<string, Uint8Array>, deletes: string[] = []): Promise<void> {
    return this.locked(() => this.saveFiles(writes, deletes));
  }

  /**
   * Read, change and write state.json under the lock. `mutate` changes the state
   * in place and must not make outside calls. If it throws, nothing is written.
   */
  change<T>(mutate: (state: State) => T | Promise<T>): Promise<T> {
    return this.locked(async () => {
      const { state } = await this.readState();
      const result = await mutate(state);
      state.updated_at = nowIso();
      const previews = splitPreviews(state);
      if (Object.keys(previews).length) await this.saveFiles(previews, []);
      await this.writeAtomic(path.join(this.root, STATE_FILE), Buffer.from(JSON.stringify(state)));
      return result;
    });
  }

  // ---- previews and uploads (as local/backend.js serves them) ----

  async readPreview(draftId: string): Promise<Buffer | null> {
    return this.readOptional(`previews/${draftId}.jpg`, 2 * 1024 * 1024);
  }

  /** A file under uploads/, media/, telegram/ or previews/; null when it does not exist. */
  async readOptional(file: string, limit: number): Promise<Buffer | null> {
    const target = this.resolvePublic(file);
    try {
      if ((await fs.stat(target)).size > limit) throw new StoreError('This file is too large.', 502);
      return await fs.readFile(target);
    } catch (error) {
      if (error instanceof StoreError) throw error;
      if (MISSING.includes(codeOf(error) ?? '')) return null;
      throw error;
    }
  }

  /** Read a staged media manifest or part. */
  readMedia(file: string, limit: number): Promise<Buffer | null> {
    if (!/^media\/[0-9a-f]{32}\/(?:manifest\.json|part-\d{2}\.bin)$/.test(file)) throw new StoreError('Not found.', 404);
    return this.readOptional(file, limit);
  }

  /** Write a file once. The same bytes again are fine; different bytes are a 409. */
  async writeUpload(file: string, bytes: Uint8Array): Promise<{ size: number }> {
    const target = this.resolvePublic(file);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const tmp = path.join(path.dirname(target), `.tmp-${randomBytes(6).toString('hex')}`);
    await fs.writeFile(tmp, bytes, { mode: 0o600 });
    try {
      await fs.link(tmp, target); // link() fails when the file exists, so a part is only written once.
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw new StoreError('The upload storage is busy. Try again shortly.', 503);
      if (Buffer.compare(Buffer.from(bytes), await fs.readFile(target)) !== 0)
        throw new StoreError('This upload already contains a different file. Choose the file again.', 409);
    } finally {
      await fs.rm(tmp, { force: true });
    }
    return { size: bytes.length };
  }

  /** A small private file (the Telegram conversation) and its content hash; null if missing. */
  async readText(file: string): Promise<{ text: string; sha: string } | null> {
    const bytes = await this.readOptional(file, 1024 * 1024);
    return bytes ? { text: bytes.toString('utf8'), sha: sha1(bytes) } : null;
  }

  /** Compare-and-swap: writes only when the file still has hash `sha` (undefined = must not exist). */
  writeText(file: string, text: string, sha?: string): Promise<boolean> {
    const target = this.resolvePublic(file);
    return this.locked(async () => {
      const current = await this.readOptional(file, 1024 * 1024);
      if ((current ? sha1(current) : undefined) !== sha) return false;
      await this.writeAtomic(target, Buffer.from(text, 'utf8'));
      return true;
    });
  }

  // ---- temporary media links ----

  async stageMedia(data: Uint8Array, contentType: string, ttl = MEDIA_TTL): Promise<string> {
    if (!(contentType in MEDIA_TYPES)) throw new StoreError('Only JPEG photos and MP4 videos can be shared by link.');
    if (!data || !data.length || data.length > MEDIA_LIMIT) throw new StoreError('The media file is empty or too large.');
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > MEDIA_MAX_TTL)
      throw new StoreError('The media link must last between 1 minute and 1 day.');
    const token = randomBytes(16).toString('hex');
    const parts = Math.ceil(data.length / MEDIA_CHUNK);
    const manifest = {
      type: contentType, size: data.length, parts, sha256: createHash('sha256').update(data).digest('hex'),
      expires_at: Math.floor(this.now()) + ttl,
    };
    const writes: Record<string, Uint8Array> = {};
    for (let i = 0; i < parts; i++)
      writes[`media/${token}/part-${String(i).padStart(2, '0')}.bin`] = data.subarray(i * MEDIA_CHUNK, (i + 1) * MEDIA_CHUNK);
    writes[`media/${token}/manifest.json`] = Buffer.from(JSON.stringify(manifest));
    let expired: string[] = [];
    try { expired = await this.expiredMediaFiles(); } catch { /* Clean-up is best effort; staging must still work. */ }
    await this.save(writes, expired);
    return token;
  }

  async removeMedia(token: string): Promise<boolean> {
    if (typeof token !== 'string' || !MEDIA_TOKEN.test(token)) throw new StoreError('Invalid media link.');
    const names = (await this.list(`media/${token}`)) ?? [];
    if (!names.length) return false;
    await this.save({}, names.map(name => `media/${token}/${name}`));
    return true;
  }

  /** Delete every expired (or broken) media folder; returns how many were removed. */
  async cleanupMedia(): Promise<number> {
    const expired = await this.expiredMediaFiles();
    if (expired.length) await this.save({}, expired);
    return new Set(expired.map(file => file.split('/')[1])).size;
  }

  private async expiredMediaFiles(): Promise<string[]> {
    const now = this.now();
    const paths: string[] = [];
    for (const token of (await this.list('media')) ?? []) {
      if (!MEDIA_TOKEN.test(token)) continue;
      let expired: boolean;
      try {
        const manifest = JSON.parse((await this.readFile(`media/${token}/manifest.json`, 8192)).toString('utf8'));
        expired = !Number.isInteger(manifest.expires_at) || manifest.expires_at <= now;
      } catch {
        expired = true; // A broken folder is never half-written, so it is safe to remove.
      }
      if (expired) for (const name of (await this.list(`media/${token}`)) ?? []) paths.push(`media/${token}/${name}`);
    }
    return paths;
  }
}
