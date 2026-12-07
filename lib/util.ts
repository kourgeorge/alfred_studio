// Small helpers that reproduce the Python worker's behaviour exactly, and the safe error text.
// The server must accept, reject, and store the same values as the Python studio.
import { StoreError } from './store.ts';

/** Expected, user-facing failure. Its message is shown in the dashboard (Python's ValueError). */
export class UserError extends Error {}

const PY_SPACE = '[\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const LEADING = new RegExp(`^${PY_SPACE}+`, 'u');
const TRAILING = new RegExp(`${PY_SPACE}+$`, 'u');

/** Python str.strip(): the same whitespace set, unlike String.prototype.trim. */
export const pyStrip = (value: string): string => value.replace(LEADING, '').replace(TRAILING, '');

/** Python len(): counts code points, so emoji count once. */
export const pyLen = (value: string): number => [...value].length;

/** Python str() for the JSON values a command can contain. */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  return String(value);
}

/** Python `type(x) is int`: booleans and floats are rejected. */
export const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value);

/** UTC timestamp in Python's isoformat() shape, e.g. 2026-10-06T10:22:01.123000+00:00. */
export function isoUtc(date: Date): string {
  return date.toISOString().replace(/\.(\d{3})Z$/, (_, ms: string) => ms === '000' ? '+00:00' : `.${ms}000+00:00`);
}

/** Python dict.get(key, fallback): a present null stays null. */
export function get(object: unknown, key: string, fallback: unknown = undefined): unknown {
  return typeof object === 'object' && object !== null && Object.hasOwn(object, key)
    ? (object as Record<string, unknown>)[key] : fallback;
}

/** Parse Python or JavaScript ISO timestamps (microseconds, Z, or offsets). */
export function parseIso(value: unknown): { date: Date; aware: boolean } | null {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.(\d{1,6}))?(Z|[+-]\d{2}:?\d{2})?$/);
  if (!match) return null;
  const [, day = '', time = '', fraction = '', zone] = match;
  const ms = fraction ? `.${fraction.padEnd(3, '0').slice(0, 3)}` : '';
  const offset = !zone ? '' : zone === 'Z' ? 'Z' : zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone;
  const date = new Date(`${day}T${time.length === 5 ? `${time}:00` : time}${ms}${offset || 'Z'}`);
  if (Number.isNaN(date.getTime())) return null;
  return { date, aware: Boolean(zone) };
}

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function toBase64(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text = '';
  for (let i = 0; i < view.length; i += 8192) text += String.fromCharCode(...view.subarray(i, i + 8192));
  return btoa(text);
}

export const fromBase64 = (value: string): Uint8Array => Uint8Array.from(atob(value), c => c.charCodeAt(0));

export const clone = <T>(value: T): T => structuredClone(value);

/** JSON.stringify with Python json.dumps(ensure_ascii=False) spacing: ", " and ": ". */
export function pyJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(pyJson).join(', ')}]`;
  if (typeof value === 'object')
    return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pyJson(v)}`).join(', ')}}`;
  return JSON.stringify(value);
}

/** Read a response body without holding more than `limit` bytes. */
export async function readLimited(response: Response, limit: number, message: string): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new UserError(message); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

// ---- Safe error text ----
// Safe error text for the dashboard (studio/service.py safe_error). Never keeps raw provider
// responses or addresses that carry credentials.

/** A command failed. The message is already safe to save and show. (Python's RuntimeError.) */
export class RunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunError';
  }
}

export const INSTAGRAM_ERRORS: Record<string, string> = {
  '190': 'Instagram access token is invalid or expired. Update the Page token in Settings.',
  '9004': 'Instagram could not fetch the photo or video link. Try again later.',
  '2207052': 'Instagram could not fetch the photo or video link. Try again later.',
  '36003': 'Instagram did not accept the photo shape. It must be between 4:5 (tall) and 1.91:1 (wide).',
  '2207009': 'Instagram did not accept the photo shape. It must be between 4:5 (tall) and 1.91:1 (wide).',
  '36001': 'Instagram did not accept the photo format. Use a JPEG photo.',
  '352': 'Instagram did not accept the video format. Use an MP4 or MOV video (H.264, AAC audio).',
  '2207026': 'Instagram did not accept the video format. Use an MP4 or MOV video (H.264, AAC audio).',
  '36004': 'The caption is too long for Instagram. Keep it under 2,200 characters.',
  '2207010': 'The caption is too long for Instagram. Keep it under 2,200 characters.',
  '9': "Instagram's daily posting limit was reached. Try again tomorrow.",
  '2207042': "Instagram's daily posting limit was reached. Try again tomorrow.",
  '2207050': 'The Instagram account is restricted. Check it in the Instagram app.',
};

/** An expected failure whose message may be shown as it is. */
export const isUserError = (error: unknown): boolean =>
  error instanceof UserError || error instanceof StoreError;

export function instagramError(text: string): string {
  // Meta sends a general "code" and often a more exact "error_subcode".
  const subcode = /"error_subcode"\s*:\s*(\d+)/.exec(text);
  const code = /"code"\s*:\s*(\d+)/.exec(text);
  for (const match of [subcode, code]) {
    const known = match?.[1] ? INSTAGRAM_ERRORS[match[1]] : undefined;
    if (known) return known;
  }
  if (code) return `Instagram rejected the request (code ${code[1]}). Check the account link and permissions.`;
  return 'Instagram rejected the request. Check the account link and permissions.';
}

export function safeError(error: unknown): string {
  if (isUserError(error)) return (error as Error).message;
  const text = error instanceof Error ? error.message : String(error);
  if (text.startsWith('Instagram')) return instagramError(text);
  // The Facebook wrapper embeds JSON in its error. Extract a numeric provider code only.
  const match = /"code"\s*:\s*(\d+)/.exec(text);
  if (match && text.includes('Facebook')) {
    if (match[1] === '190') return 'Facebook access token is invalid or expired. Update it in Settings.';
    return `Facebook rejected the request (code ${match[1]}). Check page permissions and credentials.`;
  }
  const http = /^Facebook.* failed \((\d{3})\)/.exec(text);
  if (http) return `Facebook rejected the request (HTTP ${http[1]}). Check page permissions and credentials.`;
  return 'The operation failed. Check credentials and the workflow log, then refresh the dashboard.';
}
