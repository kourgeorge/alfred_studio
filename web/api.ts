// The page and the API are served by the same studio server, so every call is same-origin.
// The session lives in an HttpOnly cookie the page cannot read, so a reload stays signed in.
// Only when the server could not set the cookie (plain http away from this machine) is the token held in memory.
// Service credentials stay server-side.
import type { State } from '../lib/state.ts';
import { t } from './i18n/i18n.ts';
import { ApiError, explainError } from './lib/errors.ts';

/** Studio calls are quick (commands only start work), so a call that takes this long has failed. */
const REQUEST_TIMEOUT_MS = 60_000;

let sessionToken = '';
let signedIn = false;
let generation = 0;

export function disconnect(): void { sessionToken = ''; signedIn = false; generation++; }

export async function api<T = unknown>(path: string, options: RequestInit = {}): Promise<T> {
  const current = generation;
  let result: Response, text: string;
  try {
    result = await fetch(`/api${path}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...options, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}) },
    });
    text = await result.text();
  } catch (error) {
    // A call the caller cancelled stays a plain abort; anything else means the studio could not be reached.
    if ((error as Error)?.name === 'AbortError' && options.signal?.aborted) throw error;
    throw new ApiError(t('The studio connection is unavailable. Please try again shortly.'), { network: true, detail: `${path}: ${(error as Error)?.message ?? error}` });
  }
  if (current !== generation) throw new Error(t('The studio was locked. Sign in again to continue.'));
  let body: { error?: string } | null;
  try { body = text ? JSON.parse(text) as { error?: string } : null; }
  catch { throw new ApiError(t('The studio connection is unavailable. Please try again shortly.'), { status: result.status, network: true, detail: `${path}: HTTP ${result.status}, the answer was not JSON` }); }
  if (!result.ok) {
    if (result.status === 401 && signedIn) {
      disconnect();
      window.dispatchEvent(new Event('studio-locked'));
    }
    throw new ApiError(body?.error || t('The studio could not complete this request. Please try again.'), { status: result.status, network: !body?.error && [502, 503, 504].includes(result.status), detail: `${path}: HTTP ${result.status}${body?.error ? ` ${body.error}` : ''}` });
  }
  return body as T;
}

/** Sign in. `remember` asks for a 30-day session; otherwise it ends after 8 hours or when the browser closes. */
export async function connect(password: string, remember = true): Promise<void> {
  disconnect();
  try {
    const info = await api<{ token?: string; cookie?: boolean }>('/login', { method: 'POST', body: JSON.stringify({ password, remember }) });
    if (!info?.token) throw new Error(t('The studio connection returned an invalid session.'));
    // With the cookie set, the token is not kept where page scripts could read it.
    sessionToken = info.cookie === true ? '' : info.token;
    signedIn = true;
  } catch (error) { disconnect(); throw error; }
}

/** On page load: true when the browser still has a valid session cookie. */
export async function resume(): Promise<boolean> {
  try {
    const info = await api<{ signed_in?: boolean }>('/session');
    signedIn = info?.signed_in === true;
  } catch { signedIn = false; }
  return signedIn;
}

/** Sign out: the server removes the cookie and ends this session. Never fails. */
export async function signOut(): Promise<void> {
  const token = sessionToken;
  disconnect();
  try {
    await fetch('/api/logout', { method: 'POST', cache: 'no-store', credentials: 'same-origin', redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: token ? { Authorization: `Bearer ${token}` } : {} });
  } catch { /* On purpose: the page is locked either way. */ }
}

export const readState = (): Promise<State> => api<State>('/state');

// Draft images are not part of the state: each one is fetched once, when a draft is shown.
const previews = new Map<string, Promise<string | null>>();
export function loadPreview(id: string): Promise<string | null> {
  let preview = previews.get(id);
  if (!preview) {
    const current = generation;
    preview = fetch(`/api/previews/${encodeURIComponent(id)}`, {
      cache: 'force-cache', credentials: 'same-origin', redirect: 'error',
      headers: sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {},
    }).then(async result => {
      if (!result.ok || current !== generation) throw new Error('unavailable');
      return URL.createObjectURL(await result.blob());
    }).catch(() => { previews.delete(id); return null; }); // On purpose: no picture means the placeholder shows, and the next view tries again.
    previews.set(id, preview);
  }
  return preview;
}

/** Settings → Telegram bot. Keys are sent once and never returned: the status only says whether each one is set. */
export interface BotStatus {
  revision: number; enabled: boolean; users: string[]; model: string;
  bot?: { username: string } | null;
  token_set: boolean; openai_key_set: boolean;
  connected?: boolean; webhook_elsewhere?: boolean; telegram_error?: string;
  last_error?: string; last_error_at?: string; pending_updates?: number;
}
export const telegramStatus = (): Promise<BotStatus> => api<BotStatus>('/telegram');
export const saveTelegram = (value: Record<string, unknown>): Promise<BotStatus> =>
  api<BotStatus>('/telegram', { method: 'PUT', body: JSON.stringify(value) });
export const connectTelegram = (): Promise<BotStatus> => api<BotStatus>('/telegram/connect', { method: 'POST' });

/** The value of one saved key, for the Show button (signed-in only). */
export async function secretValue(name: string): Promise<string> {
  return (await api<{ value: string }>(`/secrets/${name}/value`)).value;
}
export async function telegramValue(name: string): Promise<string> {
  return (await api<{ value: string }>(`/telegram/${name}/value`)).value;
}

/** Sends one test email with the saved Gmail settings. The answer is plain: ok, or the real reason it failed. */
export const sendTestEmail = (lang: 'en' | 'he'): Promise<{ ok: boolean; to?: string; sent?: string[]; refused?: { address: string; error: string }[]; error?: string }> =>
  api('/email/test', { method: 'POST', body: JSON.stringify({ lang }) });

/** The names of the credentials that are saved (never their values). */
export async function secretsStatus(): Promise<Set<string>> {
  const result = await api<{ secrets: { name: string }[] }>('/secrets');
  return new Set(result.secrets.map(secret => secret.name));
}

/** Saves each credential on its own; the message says which ones were saved before a failure. */
export async function saveSecrets(values: Record<string, string>): Promise<string[]> {
  const saved: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    try {
      await api(`/secrets/${name}`, { method: 'PUT', body: JSON.stringify({ value }) });
      saved.push(name);
    } catch (error) {
      throw new Error(`${saved.length ? `${t('Saved {names}.', { names: saved.join(', ') })} ` : ''}${t('{name} was not saved. {error}', { name, error: explainError(error).message })}`);
    }
  }
  return saved;
}

export const dispatch =(command: Record<string, unknown>): Promise<unknown> =>
  api('/commands', { method: 'POST', body: JSON.stringify(command) });
