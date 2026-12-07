// Saved keys and settings. Keys saved from the dashboard are one plain JSON file,
// secrets/settings.json (folder STUDIO_SECRETS_DIR, which the server sets to <code folder>/secrets; file mode 600).
// Values are never logged. Older versions kept them in STUDIO_STATE_DIR/secrets.enc (encrypted);
// that file is opened once with STUDIO_SETTINGS_KEY (or SETTINGS_KEY), copied to settings.json
// and renamed to secrets.enc.migrated.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type GraphConfig, WorkflowError } from './facebook.ts';
import { nowIso } from './store.ts';
import { pyStrip } from './util.ts';

export type Env = Record<string, string | undefined>;

export class SecretsError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'SecretsError';
  }
}

const FILE = 'settings.json';
const OLD_FILE = 'secrets.enc';
const MIN_KEY = 32;

const hmac = (key: string | Buffer, ...parts: Buffer[]): Buffer => {
  const h = createHmac('sha256', key);
  for (const part of parts) h.update(part);
  return h.digest();
};

// ---- One-time migration of the old encrypted file (read only) ----
const oldKeys = (env: Env): string[] => ['STUDIO_SETTINGS_KEY', 'SETTINGS_KEY']
  .map(name => String(env[name] ?? '')).filter(key => key.length >= MIN_KEY);

function openOld(box: Record<string, string>, key: string): Record<string, string> | null {
  const [salt, nonce, ct, mac] = (['salt', 'nonce', 'ct', 'mac'] as const)
    .map(name => Buffer.from(String(box[name]), 'base64')) as [Buffer, Buffer, Buffer, Buffer];
  const encKey = hmac(key, Buffer.from('enc'), salt);
  const macKey = hmac(key, Buffer.from('mac'), salt);
  const expected = hmac(macKey, salt, nonce, ct);
  if (expected.length !== mac.length || !timingSafeEqual(expected, mac)) return null;
  const blocks: Buffer[] = [];
  for (let i = 0; i * 32 < ct.length; i++) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(i);
    blocks.push(hmac(encKey, nonce, counter));
  }
  const stream = Buffer.concat(blocks);
  return JSON.parse(Buffer.from(ct.map((byte, i) => byte ^ (stream[i] ?? 0))).toString('utf8'));
}

// server.ts sets STUDIO_SECRETS_DIR to <code folder>/secrets when it starts and nothing else is given.
const fileOf = (env: Env): string => {
  const dir = String(env.STUDIO_SECRETS_DIR ?? '').trim();
  if (!dir) throw new SecretsError(503, 'STUDIO_SECRETS_DIR is not set, so keys cannot be saved.');
  return path.join(path.resolve(dir), FILE);
};

function writeFileAtomic(target: string, data: Record<string, string>): void {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function migrate(env: Env): void {
  const stateDir = String(env.STUDIO_STATE_DIR ?? '').trim();
  if (!stateDir || !String(env.STUDIO_SECRETS_DIR ?? '').trim() || fs.existsSync(fileOf(env))) return;
  const old = path.join(path.resolve(stateDir), OLD_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(old, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const failure = new SecretsError(500, 'The old saved keys could not be opened. Check STUDIO_SETTINGS_KEY.');
  let box: Record<string, string>;
  try { box = JSON.parse(raw); } catch { throw failure; }
  for (const key of oldKeys(env)) {
    try {
      const secrets = openOld(box, key);
      if (!secrets) continue;
      writeFileAtomic(fileOf(env), secrets);
      fs.renameSync(old, `${old}.migrated`);
      return;
    } catch { /* try the next key */ }
  }
  throw failure;
}

/** All saved secrets, or {} when none were saved yet. */
export function readSecrets(env: Env): Record<string, string> {
  if (!String(env.STUDIO_SECRETS_DIR ?? '').trim()) return {};
  migrate(env);
  try {
    return JSON.parse(fs.readFileSync(fileOf(env), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new SecretsError(500, 'The saved keys could not be read.');
  }
}

/** Save one value (the file is replaced atomically). */
export function writeSecret(env: Env, name: string, value: string): void {
  writeFileAtomic(fileOf(env), { ...readSecrets(env), [name]: value });
}

// ---- The settings the studio reads ----
// Settings the studio reads: keys saved in the dashboard win over the server's environment,
// plus the non-secret snapshot the dashboard shows (port of studio/settings.py).

export const VISIBLE_SETTINGS = [
  'FB_PAGE_ID', 'IG_USER_ID', 'DRIVE_FOLDER_ID', 'DRIVE_FOLDER_ID_VIDEO', 'DRIVE_FOLDER_ID_QUESTIONS',
  'OPENAI_MODEL', 'OPENAI_MODEL_VIDEO', 'OPENAI_MODEL_QUESTION', 'OPENAI_BASE_URL',
] as const;

export const SECRET_NAMES = [
  'FB_PAGE_ACCESS_TOKEN', 'FB_PAGE_ID', 'IG_USER_ID', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'TAVILY_API_KEY',
  'OPENAI_MODEL', 'OPENAI_MODEL_VIDEO', 'OPENAI_MODEL_QUESTION', 'GOOGLE_SERVICE_ACCOUNT_JSON',
  'DRIVE_FOLDER_ID', 'DRIVE_FOLDER_ID_VIDEO', 'DRIVE_FOLDER_ID_QUESTIONS',
  'GMAIL_ADDRESS', 'GMAIL_APP_PASSWORD', 'ALERT_EMAIL_TO',
];

export const DEFAULT_MODEL = 'gpt-4.1-mini';

/** The keys saved in the dashboard (secrets/settings.json), limited to the known names. */
export function readSavedKeys(env: Env): Record<string, string> {
  const saved = readSecrets(env);
  return Object.fromEntries(Object.entries(saved).filter(([name, value]) => SECRET_NAMES.includes(name) && value)
    .map(([name, value]) => [name, String(value)]));
}

/** The environment with the dashboard's saved keys on top: saved keys win. The input is not changed. */
export function effectiveEnv(env: Env): Env {
  return { ...env, ...readSavedKeys(env) };
}

/** Everything the posting code reads. Mixes the Graph names (camelCase) and the text and Drive names (snake_case). */
export interface StudioConfig extends GraphConfig {
  openai_api_key: string;
  openai_base_url: string;
  openai_model_image: string;
  openai_model_video: string;
  openai_model_question: string;
  google_service_account_json?: string;
  google_api_key?: string;
  drive_folder_id_image: string;
  drive_folder_id_video: string;
  drive_folder_id_questions: string;
  tavily_api_key?: string;
  timezone: string;
  igUserId: string;
}

export function loadConfig(env: Env): StudioConfig {
  const require = (name: string): string => {
    const value = env[name];
    if (!value) throw new WorkflowError(`Missing required env var: ${name}`);
    return value;
  };
  const optional = (name: string): string | undefined => env[name] || undefined;
  const config: StudioConfig = {
    openai_api_key: require('OPENAI_API_KEY'),
    openai_base_url: pyStrip(env.OPENAI_BASE_URL ?? ''),
    openai_model_image: env.OPENAI_MODEL || DEFAULT_MODEL,
    openai_model_video: env.OPENAI_MODEL_VIDEO || DEFAULT_MODEL,
    openai_model_question: env.OPENAI_MODEL_QUESTION || DEFAULT_MODEL,
    drive_folder_id_image: env.DRIVE_FOLDER_ID ?? '',
    drive_folder_id_video: env.DRIVE_FOLDER_ID_VIDEO ?? '',
    drive_folder_id_questions: env.DRIVE_FOLDER_ID_QUESTIONS ?? '',
    fbPageId: require('FB_PAGE_ID'),
    fbPageAccessToken: require('FB_PAGE_ACCESS_TOKEN'),
    fbGraphVersion: env.FB_GRAPH_VERSION || 'v23.0',
    timezone: env.TIMEZONE || 'Asia/Jerusalem',
    igUserId: pyStrip(env.IG_USER_ID ?? ''),
  };
  const google = optional('GOOGLE_SERVICE_ACCOUNT_JSON');
  const apiKey = optional('GOOGLE_API_KEY');
  const tavily = optional('TAVILY_API_KEY');
  if (google) config.google_service_account_json = google;
  if (apiKey) config.google_api_key = apiKey;
  if (tavily) config.tavily_api_key = tavily;
  return config;
}

/** Save the non-secret settings in the state, for the dashboard. Never copies the whole environment. */
export function captureSettings(state: Record<string, any>, env: Env): void {
  const values: Record<string, string> = {};
  for (const name of VISIBLE_SETTINGS) {
    values[name] = pyStrip(env[name] ?? '');
    if (name.startsWith('OPENAI_MODEL') && !values[name]) values[name] = DEFAULT_MODEL;
  }
  // The old per-format models move across once: the first one that is set becomes the shared model.
  if (!state.ai_settings?.model) {
    const old = ['OPENAI_MODEL', 'OPENAI_MODEL_VIDEO', 'OPENAI_MODEL_QUESTION'].map(name => pyStrip(env[name] ?? '')).find(Boolean);
    if (old && /^[a-zA-Z0-9._-]{1,150}$/.test(old)) state.ai_settings = { model: old, revision: state.ai_settings?.revision ?? 0 };
  }
  state.connection_settings = { values, updated_at: nowIso() };
}
