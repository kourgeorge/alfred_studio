// One place that tells the owner something happened. sendAlert goes to every channel that is set up
// (the Telegram chat and/or Gmail); one channel failing never stops the other. alertFailures finds
// new events in the saved state (failed or unclear posts, missed runs, published posts), puts each in a
// waiting list once, and deliverAlerts sends what is waiting. A channel that fails is tried again on the
// next check; a channel that worked is never sent to twice.
import { type Env, effectiveEnv } from './secrets.ts';
import { partialSummary, addHistory, ALERT_EVENTS, alertSettingsOf, type AlertEvent, type AlertSettings, type Draft } from './state.ts';
import { botSettings, type SettingsStore } from './telegram.ts';
import { emailSettings, sendEmail, gmailTransport, type TransportFactory } from './email.ts';

type Json = Record<string, any>;
export type Lang = 'en' | 'he';
export type AlertKind = 'post_failed' | 'post_unclear' | 'post_published' | 'run_missed' | 'run_failed' | 'key_broken' | 'key_fixed' | 'stuck_processing' | 'other';
export type Channel = 'telegram' | 'email';

export interface AlertOptions {
  env: Env;
  store?: { readText?(file: string): Promise<{ text: string; sha: string } | null> };
  fetchFn?: typeof fetch;
  log?: (text: string) => void;
  makeTransport?: TransportFactory;
  lang?: Lang;
  /** Send only on these channels (used to retry the ones that failed). */
  only?: Channel[];
  /** Which events this alert is (to check the owner's Alerts settings). Missing: worked out from the kind. */
  events?: string[];
  /** The owner's Alerts settings (missing: the defaults, which send everything). */
  settings?: AlertSettings;
}
export interface AlertResult { telegram: 'sent' | 'failed' | 'off'; email: 'sent' | 'failed' | 'off' }

const SUBJECTS: Record<Lang, Record<AlertKind, string>> = {
  en: { post_failed: 'Alfred Studio: a post failed', post_unclear: 'Alfred Studio: a post may have failed', run_missed: 'Alfred Studio: a scheduled run was missed',
    run_failed: 'Alfred Studio: a scheduled run failed', post_published: 'Alfred Studio: a post was published',
    key_broken: 'Alfred Studio: a connection is broken', key_fixed: 'Alfred Studio: a connection works again',
    stuck_processing: 'Alfred Studio: a video is stuck processing', other: 'Alfred Studio: alert' },
  he: { post_failed: 'Alfred Studio: פוסט נכשל', post_unclear: 'Alfred Studio: ייתכן שפוסט נכשל', run_missed: 'Alfred Studio: הרצה מתוזמנת הוחמצה',
    run_failed: 'Alfred Studio: הרצה מתוזמנת נכשלה', post_published: 'Alfred Studio: פוסט פורסם',
    key_broken: 'Alfred Studio: חיבור מקולקל', key_fixed: 'Alfred Studio: החיבור עובד שוב',
    stuck_processing: 'Alfred Studio: סרטון תקוע בעיבוד', other: 'Alfred Studio: התראה' },
};

/** Saved keys win over the server's environment. A key file that cannot be read is ignored. */
export const withSaved = (env: Env): Env => { try { return effectiveEnv(env); } catch { return env; } };

/** The link to the studio, from STUDIO_PUBLIC_URL or the first allowed origin; '' when unknown. */
export function studioLink(env: Env, hash = 'activity'): string {
  const base = String(env.STUDIO_PUBLIC_URL || String(env.ALLOWED_ORIGINS ?? '').split(',')[0] || '').trim().replace(/\/+$/, '');
  return /^https?:\/\//.test(base) ? `${base}/#${hash}` : '';
}

/** True when at least one channel can receive alerts. */
export async function alertsConfigured(env: Env, store: { readText?(file: string): Promise<{ text: string; sha: string } | null> }, log?: (text: string) => void): Promise<boolean> {
  const settingsStore = { readText: (file: string) => store.readText ? store.readText(file) : Promise.resolve(null) } as SettingsStore;
  const bot = await botSettings({ env, store: settingsStore, log: (log ?? console.log) as any });
  return (bot.enabled && Boolean(bot.token) && Boolean(bot.users[0])) || Boolean(emailSettings(env));
}

// Lines that the owner can leave out of the email start with one of these invisible marks.
const REASON = '\u0001R';
const CAPTION = '\u0001C';

function defaultEvents(kind: AlertKind): string[] {
  if (kind === 'key_broken' || kind === 'key_fixed') return ['connection'];
  if (kind === 'run_missed' || kind === 'run_failed') return ['run_missed'];
  if (kind === 'stuck_processing') return ['stuck'];
  if (kind === 'other') return ['precheck'];
  return [];
}

/** Send one alert to every set-up channel the owner left on for it. Never throws. */
export async function sendAlert(kind: AlertKind, text: string, links: string[], options: AlertOptions): Promise<AlertResult> {
  const result: AlertResult = { telegram: 'off', email: 'off' };
  const log = options.log ?? console.log;
  const settings = alertSettingsOf(options.settings);
  const events = (options.events ?? defaultEvents(kind)) as AlertEvent[];
  // An alert with no known event always goes out; otherwise a channel is on when any of its events is on for it.
  const wanted = (channel: Channel): boolean => {
    const known = events.filter(event => (ALERT_EVENTS as readonly string[]).includes(event));
    if (!known.length || known.some(event => settings.events[event][channel])) return true;
    log(`alert skipped by settings: ${kind} (${known.join(', ')}) on ${channel}`);
    return false;
  };
  const strip = (keep: { reason: boolean; caption: boolean }): string => text.split('\n').filter(line => {
    if (line.startsWith(REASON)) return keep.reason;
    if (line.startsWith(CAPTION)) return keep.caption;
    return true;
  }).map(line => line.replace(/^\u0001[RC]/, '')).join('\n');
  const body = [strip({ reason: true, caption: true }), ...links.filter(Boolean)].join('\n');
  const emailBody = [strip(settings), ...links.filter(Boolean)].join('\n');
  const env = withSaved(options.env);
  try {
    const store = { readText: (file: string) => options.store?.readText ? options.store.readText(file) : Promise.resolve(null) } as SettingsStore;
    const bot = await botSettings({ env, store, log: log as any });
    const chatId = bot.users[0];
    if (bot.enabled && bot.token && chatId && (!options.only || options.only.includes('telegram')) && wanted('telegram')) {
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
    const mail = emailSettings(env);
    if (mail && (!options.only || options.only.includes('email')) && wanted('email')) {
      const sent = await sendEmail(mail, { subject: SUBJECTS[options.lang ?? 'en'][kind], text: emailBody }, options.makeTransport ?? gmailTransport);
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

export interface Pending { key: string; kind: AlertKind; events?: string[]; text: Record<Lang, string>; links: string[]; draftId?: string }
/** An alert waiting in the saved state until every set-up channel has it. */
interface Queued extends Pending { sent: Channel[]; tries: number }

const MAX_TRIES = 30;
/** A video still processing this long is stuck. */
export const STUCK_AFTER = 30 * 60 * 1000;

const facebookPage = (env: Env): string => env.FB_PAGE_ID ? `https://www.facebook.com/${String(env.FB_PAGE_ID).trim()}` : '';
const recent = (value: unknown, now: Date): boolean => {
  const time = Date.parse(String(value ?? ''));
  return !Number.isFinite(time) || now.getTime() - time <= 24 * 60 * 60 * 1000;
};

/** Failures and publications in the saved state, each with a key that stays the same for the same event. */
function pendingAlerts(state: Json, now: Date, env: Env): Pending[] {
  const found: Pending[] = [];
  const studio = studioLink(env);
  for (const draft of (state.drafts ?? []) as Json[]) {
    if (draft.status === 'discarded') continue; // The owner removed it: no more alerts.
    const caption = oneLine(draft.text, 200);
    const image = oneLine(draft.source?.name, 100);
    const post = (lang: Lang) => [caption && CAPTION + (lang === 'he' ? `פוסט: ${caption}` : `Post: ${caption}`),
      image && (lang === 'he' ? `תמונה: ${image}` : `Image: ${image}`),
      draft.attempt_id && (lang === 'he' ? `ניסיון: ${oneLine(draft.attempt_id, 80)}` : `Attempt: ${oneLine(draft.attempt_id, 80)}`),
      lang === 'he' ? `זמן: ${now.toISOString()}` : `Time: ${now.toISOString()}`].filter(Boolean).join('\n');
    const problem = (status: string, error: string, key: string, where: 'Facebook' | 'Instagram'): Pending => {
      const unclear = status === 'uncertain';
      const he = where === 'Facebook' ? 'פייסבוק' : 'אינסטגרם';
      const en = unclear
        ? `A post to ${where} is unclear: it may or may not be live (${draft.id}).\n${REASON}What happened: ${error}\n${post('en')}\nWhat to do: check the ${where} page, then in the studio open the post and use Check, Mark as published, or Retry.`
        : `A post to ${where} failed (${draft.id}).\n${REASON}Why: ${error}\n${post('en')}\nWhat to do: open the studio and Retry the post.`;
      const hebrew = unclear
        ? `התוצאה של פוסט ב${he} לא ברורה: ייתכן שהוא פורסם וייתכן שלא (${draft.id}).\n${REASON}מה קרה: ${error}\n${post('he')}\nמה לעשות: בדקו את הדף ב${he}, ואז בסטודיו פתחו את הפוסט ובחרו בדיקה, סימון כפורסם או ניסיון חוזר.`
        : `פוסט ב${he} נכשל (${draft.id}).\n${REASON}סיבה: ${error}\n${post('he')}\nמה לעשות: פתחו את הסטודיו ובחרו ניסיון חוזר.`;
      // Part of the post is live on the other network: say which is live (with its link) and which is not.
      const live = (partialSummary(draft as Draft)?.live ?? []).filter(item => item.network !== where.toLowerCase());
      const liveEn = live.map(item => `${item.network === 'instagram' ? 'Instagram' : 'Facebook'} is live${item.url ? ` (${item.url})` : ''}`).join(', ');
      const liveHe = live.map(item => `${item.network === 'instagram' ? 'אינסטגרם' : 'פייסבוק'} פורסם${item.url ? ` (${item.url})` : ''}`).join(', ');
      const partEn = live.length ? `Partly published: ${liveEn}. ${where} ${unclear ? 'is not confirmed' : 'failed'}.\n` : '';
      const partHe = live.length ? `פורסם חלקית: ${liveHe}. ${he} ${unclear ? 'לא אושר' : 'נכשל'}.\n` : '';
      return { key, events: [`${unclear ? 'unclear' : 'failed'}_${where.toLowerCase()}`], draftId: String(draft.id), kind: unclear ? 'post_unclear' : 'post_failed', text: { en: partEn + en, he: partHe + hebrew },
        links: [...live.map(item => item.url ?? ''), ...(unclear ? [facebookPage(env), studio] : [studio])] };
    };
    // A Facebook publish error is saved as "uncertain" (with an error), so it counts as a failure too.
    if (draft.status === 'failed' || (draft.status === 'uncertain' && draft.error)) {
      const instagramOnly = Array.isArray(draft.targets) && draft.targets.length === 1 && draft.targets[0] === 'instagram';
      found.push(problem(draft.status, oneLine(draft.error_detail || draft.error) || 'unknown error',
        `draft:${draft.id}:${draft.attempt_id ?? ''}:${oneLine(draft.error) || 'unknown error'}`, instagramOnly ? 'Instagram' : 'Facebook'));
      continue;
    }
    const ig = draft.instagram as Json | undefined;
    // A video still "processing" after 30 minutes: tell the owner once per network.
    const stuck = (where: 'Facebook' | 'Instagram', since: unknown, error: unknown): void => {
      const start = Date.parse(String(since ?? ''));
      if (!Number.isFinite(start) || now.getTime() - start < STUCK_AFTER) return;
      const minutes = Math.floor((now.getTime() - start) / 60000);
      const last = oneLine(error);
      const he = where === 'Facebook' ? 'פייסבוק' : 'אינסטגרם';
      found.push({ key: `stuck:${where}:${draft.id}:${String(since)}`, kind: 'stuck_processing', links: [studio, facebookPage(env)],
        text: { en: `A video on ${where} has been processing for ${minutes} minutes and is not finished (${draft.id}).\n${last ? `${REASON}Last error: ${last}\n` : ''}${post('en')}\nWhat to do: open the post in the studio and use Check now, It's live, or Mark as failed. The studio keeps checking.`,
          he: `סרטון ב${he} בעיבוד כבר ${minutes} דקות ועדיין לא הסתיים (${draft.id}).\n${last ? `${REASON}שגיאה אחרונה: ${last}\n` : ''}${post('he')}\nמה לעשות: פתחו את הפוסט בסטודיו ובחרו בדיקה עכשיו, זה פורסם או סימון ככשל. הסטודיו ממשיך לבדוק.` } });
    };
    if (draft.status === 'processing' && draft.facebook_id && (draft.targets ?? ['facebook']).includes('facebook'))
      stuck('Facebook', draft.processing_since ?? draft.published_at, draft.processing_error);
    if (ig?.status === 'processing') stuck('Instagram', ig.processing_since ?? draft.published_at, ig.check_error);
    if (['published', 'processing'].includes(draft.status) && ig && ['failed', 'uncertain'].includes(ig.status)) {
      const error = oneLine(ig.error) || 'unknown error';
      found.push(problem(ig.status, error, `ig:${draft.id}:${draft.attempt_id ?? ''}:${error}`, 'Instagram'));
    }
    if (draft.status === 'published' && recent(draft.published_at, now)) {
      // Wait for Instagram to finish when the post also goes there, so the note has both links once.
      const targets: string[] = draft.targets ?? [];
      if (targets.includes('instagram') && (!ig || ig.status === 'processing' || ig.status === 'skipped')) continue;
      // Still reading the post back from Facebook or Instagram: wait, so the note has the real links, once.
      if (draft.facebook_link_pending || (ig?.status === 'published' && ig.link_pending)) continue;
      const fb = oneLine(draft.facebook_url, 300);
      const igUrl = ig?.status === 'published' ? oneLine(ig.url, 300) : '';
      found.push({ key: `published:${draft.id}:${draft.attempt_id ?? ''}`, draftId: String(draft.id), kind: 'post_published', events: [...(fb ? ['published_facebook'] : []), ...(igUrl ? ['published_instagram'] : [])],
        text: { en: `A post was published${fb ? ' on Facebook' : ''}${igUrl ? (fb ? ' and Instagram' : ' on Instagram') : ''}.\n${post('en')}`.trim(),
          he: `פוסט פורסם${fb ? ' בפייסבוק' : ''}${igUrl ? (fb ? ' ובאינסטגרם' : ' באינסטגרם') : ''}.\n${post('he')}`.trim() },
        links: [fb, igUrl] });
    }
  }
  for (const run of (state.missed_runs ?? []) as Json[]) {
    if (run.status !== 'missed' && run.status !== 'failed') continue;
    if (!recent(run.created_at, now)) continue; // Old news.
    const error = oneLine(run.error);
    const failed = run.status === 'failed';
    const name = run.name || run.schedule_id;
    found.push({ key: `missed:${run.id}:${run.status}`, kind: failed ? 'run_failed' : 'run_missed', links: [studio],
      text: { en: `Scheduled run "${name}" ${failed ? 'failed' : 'was missed'}.\nSlot: ${run.slot}\n${REASON}Why: ${error || 'The studio could not run it on time, so nothing was posted.'}\nWhat to do: open Needs attention in the studio to recover it.`,
        he: `ההרצה המתוזמנת "${name}" ${failed ? 'נכשלה' : 'הוחמצה'}.\nמועד: ${run.slot}\n${REASON}סיבה: ${error || 'הסטודיו לא הצליח להריץ אותה בזמן ולכן לא פורסם דבר.'}\nמה לעשות: פתחו את "דורש טיפול" בסטודיו כדי לשחזר.` } });
  }
  return found;
}

/** Put new events in the waiting list, once each: a key that was queued before is never queued again. Runs inside a store change. */
export function queueAlerts(state: Json, items: Pending[]): number {
  const told: string[] = state.alerted ?? [];
  const fresh = items.filter(item => !told.includes(item.key));
  if (!fresh.length) return 0;
  state.alerted = [...told, ...fresh.map(item => item.key)].slice(-500);
  for (const item of fresh) {
    const draft = item.draftId ? ((state.drafts ?? []) as Json[]).find(d => d.id === item.draftId) : undefined;
    if (draft) addHistory(draft, new Date().toISOString(), 'alert', `Alert sent to the owner: ${item.kind.replace(/_/g, ' ')}.`);
  }
  state.alert_outbox = [...(state.alert_outbox ?? []), ...fresh.map(item => ({ ...item, sent: [], tries: 0 }))].slice(-60);
  return fresh.length;
}

// One delivery at a time per store, so a retry can never overlap with another and send twice.
const lines = new WeakMap<object, Promise<unknown>>();

/** Send what is waiting. A channel that fails is tried again next time; one that worked is not sent to again. Never throws. */
export function deliverAlerts(store: AlertStore, options: AlertOptions): Promise<void> {
  const previous = lines.get(store) ?? Promise.resolve();
  const run = previous.then(() => deliverNow(store, options));
  lines.set(store, run);
  return run;
}

async function deliverNow(store: AlertStore, options: AlertOptions): Promise<void> {
  const log = options.log ?? console.log;
  try {
    const settingsStore = { readText: (file: string) => store.readText ? store.readText(file) : Promise.resolve(null) } as SettingsStore;
    const saved = (await store.read()).state;
    const waiting = (saved.alert_outbox ?? []) as Queued[];
    if (!waiting.length) return;
    const settings = alertSettingsOf(saved.alert_settings);
    const lang = options.lang ?? 'en';
    const results: Record<string, { sent: Channel[]; done: boolean }> = {};
    for (const item of waiting.slice(0, 10)) {
      const only = (['telegram', 'email'] as Channel[]).filter(channel => !item.sent.includes(channel));
      const result = await sendAlert(item.kind, item.text[lang] ?? item.text.en, item.links, { ...options, store: settingsStore, lang, only, events: item.events, settings });
      results[item.key] = { sent: [...item.sent, ...only.filter(channel => result[channel] === 'sent')],
        done: only.every(channel => result[channel] !== 'failed') };
    }
    await store.change((state: Json) => {
      state.alert_outbox = ((state.alert_outbox ?? []) as Queued[]).flatMap(item => {
        const result = results[item.key];
        if (!result) return [item];
        if (result.done || item.tries + 1 >= MAX_TRIES) return [];
        return [{ ...item, sent: result.sent, tries: item.tries + 1 }];
      });
    });
  } catch {
    log('Alert failed.');
  }
}

/** Tell the owner about new events, once each, and retry any that did not get through. Does nothing when no channel is set up. Never throws. */
export async function alertFailures(store: AlertStore, options: AlertOptions & { now?: Date }): Promise<void> {
  const log = options.log ?? console.log;
  try {
    const env = withSaved(options.env);
    if (!await alertsConfigured(env, store, log)) return;
    const now = options.now ?? new Date();
    await store.change((state: Json) => { queueAlerts(state, pendingAlerts(state, now, env)); });
    await deliverAlerts(store, options);
  } catch {
    log('Alert failed.');
  }
}
