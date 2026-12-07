// One place that tells the owner something went wrong. sendAlert goes to every channel that is set up
// (the Telegram chat and/or Gmail); one channel failing never stops the other. alertFailures finds
// new failed posts and missed runs in the saved state and sends each one once.
import { type Env, effectiveEnv } from './secrets.ts';
import { botSettings, type SettingsStore } from './telegram.ts';
import { emailSettings, sendEmail, gmailTransport, type TransportFactory } from './email.ts';

type Json = Record<string, any>;
export type Lang = 'en' | 'he';
export type AlertKind = 'post_failed' | 'post_unclear' | 'run_missed' | 'run_failed' | 'other';

export interface AlertOptions {
  env: Env;
  store?: { readText?(file: string): Promise<{ text: string; sha: string } | null> };
  fetchFn?: typeof fetch;
  log?: (text: string) => void;
  makeTransport?: TransportFactory;
  lang?: Lang;
}
export interface AlertResult { telegram: 'sent' | 'failed' | 'off'; email: 'sent' | 'failed' | 'off' }

const SUBJECTS: Record<Lang, Record<AlertKind, string>> = {
  en: { post_failed: 'Alfred Studio: a post failed', post_unclear: 'Alfred Studio: a post may have failed', run_missed: 'Alfred Studio: a scheduled run was missed',
    run_failed: 'Alfred Studio: a scheduled run failed', other: 'Alfred Studio: alert' },
  he: { post_failed: 'Alfred Studio: פוסט נכשל', post_unclear: 'Alfred Studio: ייתכן שפוסט נכשל', run_missed: 'Alfred Studio: הרצה מתוזמנת הוחמצה',
    run_failed: 'Alfred Studio: הרצה מתוזמנת נכשלה', other: 'Alfred Studio: התראה' },
};

/** Saved keys win over the server's environment. A key file that cannot be read is ignored. */
const withSaved = (env: Env): Env => { try { return effectiveEnv(env); } catch { return env; } };

/** The link to the studio, from STUDIO_PUBLIC_URL or the first allowed origin; '' when unknown. */
export function studioLink(env: Env, hash = 'activity'): string {
  const base = String(env.STUDIO_PUBLIC_URL || String(env.ALLOWED_ORIGINS ?? '').split(',')[0] || '').trim().replace(/\/+$/, '');
  return /^https?:\/\//.test(base) ? `${base}/#${hash}` : '';
}

/** Send one alert to every set-up channel. Never throws. */
export async function sendAlert(kind: AlertKind, text: string, links: string[], options: AlertOptions): Promise<AlertResult> {
  const result: AlertResult = { telegram: 'off', email: 'off' };
  const log = options.log ?? console.log;
  const body = [text, ...links.filter(Boolean)].join('\n');
  const env = withSaved(options.env);
  try {
    const store = { readText: (file: string) => options.store?.readText ? options.store.readText(file) : Promise.resolve(null) } as SettingsStore;
    const bot = await botSettings({ env, store, log: log as any });
    const chatId = bot.users[0];
    if (bot.enabled && bot.token && chatId) {
      result.telegram = 'failed';
      const response = await (options.fetchFn ?? fetch)(`https://api.telegram.org/bot${bot.token}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ chat_id: chatId, text: body }),
      });
      if (response.ok || response.ok === undefined) result.telegram = 'sent';
    }
  } catch {
    result.telegram = result.telegram === 'off' ? 'off' : 'failed';
    log('Telegram alert failed.'); // The address has the bot token: never log the error.
  }
  try {
    const settings = emailSettings(env);
    if (settings) {
      const sent = await sendEmail(settings, { subject: SUBJECTS[options.lang ?? 'en'][kind], text: body }, options.makeTransport ?? gmailTransport);
      result.email = sent.ok ? 'sent' : 'failed';
      if (!sent.ok) log(`Email alert failed: ${sent.error}`);
    }
  } catch {
    result.email = 'failed';
    log('Email alert failed.');
  }
  return result;
}

export interface AlertStore { read(): Promise<{ state: Json }>; readText?(file: string): Promise<{ text: string; sha: string } | null>; change<T>(mutate: (state: any) => T | Promise<T>): Promise<T> }

const oneLine = (text: unknown, max = 200): string => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

interface Pending { key: string; kind: AlertKind; text: Record<Lang, string>; link: string }

/** Failures in the saved state, each with a key that stays the same for the same failure. */
function pendingAlerts(state: Json, now: Date, env: Env): Pending[] {
  const found: Pending[] = [];
  for (const draft of (state.drafts ?? []) as Json[]) {
    // A Facebook publish error is saved as "uncertain" (with an error), so it counts as a failure too.
    if (draft.status !== 'failed' && !(draft.status === 'uncertain' && draft.error)) continue;
    const error = oneLine(draft.error) || 'unknown error';
    const unclear = draft.status === 'uncertain';
    const caption = oneLine(draft.text, 60);
    const image = oneLine(draft.source?.name, 100);
    const post = (lang: Lang) => [caption && (lang === 'he' ? `פוסט: ${caption}` : `Post: ${caption}`),
      image && (lang === 'he' ? `תמונה: ${image}` : `Image: ${image}`)].filter(Boolean).join('\n');
    const en = `A post ${unclear ? 'failed (result unclear)' : 'failed'} (${draft.id}): ${error}\n${post('en')}`.trim();
    const he = `פוסט ${unclear ? 'נכשל (התוצאה לא ברורה)' : 'נכשל'} (${draft.id}): ${error}\n${post('he')}`.trim();
    found.push({ key: `draft:${draft.id}:${draft.attempt_id ?? ''}:${error}`, kind: unclear ? 'post_unclear' : 'post_failed',
      text: { en, he }, link: studioLink(env) });
  }
  for (const run of (state.missed_runs ?? []) as Json[]) {
    if (run.status !== 'missed' && run.status !== 'failed') continue;
    const created = Date.parse(run.created_at);
    if (Number.isFinite(created) && now.getTime() - created > 24 * 60 * 60 * 1000) continue; // Old news.
    const error = oneLine(run.error);
    const failed = run.status === 'failed';
    const name = run.name || run.schedule_id;
    found.push({ key: `missed:${run.id}:${run.status}`, kind: failed ? 'run_failed' : 'run_missed', link: studioLink(env),
      text: { en: `Scheduled run "${name}" ${failed ? 'failed' : 'was missed'} (${run.slot})${error ? `: ${error}` : '.'}`,
        he: `ההרצה המתוזמנת "${name}" ${failed ? 'נכשלה' : 'הוחמצה'} (${run.slot})${error ? `: ${error}` : '.'}` } });
  }
  return found;
}

/** Tell the owner about new failures, once each, on every set-up channel. Does nothing when none is set up. Never throws. */
export async function alertFailures(store: AlertStore, options: AlertOptions & { now?: Date }): Promise<void> {
  const log = options.log ?? console.log;
  try {
    const env = withSaved(options.env);
    const settingsStore = { readText: (file: string) => store.readText ? store.readText(file) : Promise.resolve(null) } as SettingsStore;
    const bot = await botSettings({ env, store: settingsStore, log: log as any });
    const telegramOn = bot.enabled && Boolean(bot.token) && Boolean(bot.users[0]);
    if (!telegramOn && !emailSettings(env)) return;
    const now = options.now ?? new Date();
    // Mark them as told first, so the same failure is never sent twice.
    const fresh = await store.change((state: Json) => {
      const told: string[] = state.alerted ?? [];
      const pending = pendingAlerts(state, now, env).filter(item => !told.includes(item.key));
      if (!pending.length) return [] as Pending[];
      state.alerted = [...told, ...pending.map(item => item.key)].slice(-300);
      return pending;
    });
    const lang = options.lang ?? 'en';
    for (const item of fresh.slice(0, 5)) {
      await sendAlert(item.kind, item.text[lang], [item.link], { ...options, store: settingsStore, lang });
    }
  } catch {
    log('Alert failed.');
  }
}
