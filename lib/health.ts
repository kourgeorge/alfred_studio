// Keeps an eye on the keys the studio needs: the Facebook page token, Instagram, OpenAI and Google Drive.
// Each check says working, broken, or unknown (no key set, or the network was down: nothing changes).
// The owner is told once when a key goes from working to broken, and once when it works again.
import { type Env } from './secrets.ts';
import { checkConnection, type GraphConfig } from './facebook.ts';
import { testConnection } from './openai.ts';
import { Google } from './google.ts';
import { alertsConfigured, deliverAlerts, queueAlerts, studioLink, withSaved, type AlertOptions, type AlertStore, type Pending } from './alerts.ts';

type Json = Record<string, any>;
export type KeyName = 'facebook' | 'instagram' | 'openai' | 'drive';
export const KEYS: KeyName[] = ['facebook', 'instagram', 'openai', 'drive'];
export const HEALTH_EVERY_MS = 6 * 60 * 60 * 1000;

/** ok: true works, false is broken (reason says why), null means we could not tell. */
export interface Probe { ok: boolean | null; reason?: string }
export type Probes = Partial<Record<KeyName, () => Promise<Probe>>>;

const NAMES: Record<KeyName, { en: string; he: string }> = {
  facebook: { en: 'The Facebook page token', he: 'מפתח הדף של פייסבוק' },
  instagram: { en: 'The Instagram connection', he: 'החיבור לאינסטגרם' },
  openai: { en: 'The OpenAI key', he: 'מפתח OpenAI' },
  drive: { en: 'Google Drive', he: 'Google Drive' },
};

const FACEBOOK_REASONS: Record<string, string> = {
  token_missing: 'there is no token', token_expired: 'the token has expired', token_invalid: 'Facebook does not accept the token',
  page_id_missing: 'the page ID is missing', page_no_access: 'the token cannot reach the page', permission: 'a required permission is missing',
  ig_id_missing: 'the Instagram ID is missing', ig_not_linked: 'no Instagram account is linked to the page', ig_mismatch: 'the Instagram ID does not match the page',
};

async function once(probe: () => Promise<Probe>): Promise<Probe> {
  try { return await probe(); } catch { return { ok: null }; }
}
/** A broken result is checked a second time at once, so one network hiccup never raises an alarm. */
async function twice(probe: () => Promise<Probe>): Promise<Probe> {
  const first = await once(probe);
  return first.ok === false ? await once(probe) : first;
}

function realProbes(env: Env, state: Json, fetchFn: typeof fetch): Probes {
  const config: GraphConfig = { fbGraphVersion: env.FB_GRAPH_VERSION || 'v23.0', fbPageAccessToken: String(env.FB_PAGE_ACCESS_TOKEN ?? ''),
    fbPageId: String(env.FB_PAGE_ID ?? ''), igUserId: String(env.IG_USER_ID ?? '').trim() };
  let graph: Promise<any> | null = null;
  const connection = () => graph ??= checkConnection(config, { fetchFn: fetchFn as any });
  const network = (name: 'facebook' | 'instagram') => async (): Promise<Probe> => {
    graph = null; // A fresh look every time this runs (the second look after a failure too).
    const result = await connection();
    const bad = (result.checks as Json[]).find(c => c.network === name && c.ok === false && !c.optional);
    return bad ? { ok: false, reason: FACEBOOK_REASONS[String(bad.id)] ?? 'the check failed' } : { ok: true };
  };
  const probes: Probes = {};
  if (config.fbPageAccessToken) probes.facebook = network('facebook');
  if (config.fbPageAccessToken && config.igUserId) probes.instagram = network('instagram');
  if (env.OPENAI_API_KEY) {
    probes.openai = async () => {
      const result = await testConnection(env.OPENAI_API_KEY, env.OPENAI_BASE_URL ?? '', fetchFn);
      if (result.ok) return { ok: true };
      return result.reason === 'unauthorized' ? { ok: false, reason: 'OpenAI does not accept the key' } : { ok: null };
    };
  }
  const folder = env.DRIVE_FOLDER_ID || env.DRIVE_FOLDER_ID_VIDEO || env.DRIVE_FOLDER_ID_QUESTIONS
    || ((state.sources ?? []) as Json[]).find(s => s.folder_id)?.folder_id;
  if (folder && (env.GOOGLE_SERVICE_ACCOUNT_JSON || env.GOOGLE_API_KEY)) {
    probes.drive = async () => {
      const google = new Google({ google_service_account_json: env.GOOGLE_SERVICE_ACCOUNT_JSON, google_api_key: env.GOOGLE_API_KEY }, Math.random, fetchFn);
      try {
        await google.driveRequest(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(String(folder))}?fields=id`);
        return { ok: true };
      } catch (error) {
        const text = error instanceof Error ? error.message : '';
        if (/\((401|403|404)\)/.test(text)) return { ok: false, reason: 'Google does not let the studio open the Drive folder' };
        if (/service account/i.test(text)) return { ok: false, reason: 'the Google service account is not accepted' };
        return { ok: null };
      }
    };
  }
  return probes;
}

const settingsLink = (env: Env): string => studioLink(env, 'settings');

function changeAlert(name: KeyName, broken: boolean, reason: string, env: Env, stamp: string): Pending {
  const link = settingsLink(env);
  const label = NAMES[name];
  return { key: `health:${name}:${broken ? 'broken' : 'fixed'}:${stamp}`, kind: broken ? 'key_broken' : 'key_fixed', links: [link],
    text: broken
      ? { en: `${label.en} is not working: ${reason}.\nFix: open Settings → Connections and enter a new key, then test it.`,
          he: `${label.he} לא עובד: ${reason}.\nתיקון: פתחו הגדרות ← חיבורים, הזינו מפתח חדש ובדקו אותו.` }
      : { en: `${label.en} works again.`, he: `${label.he} עובד שוב.` } };
}

export interface HealthOptions extends AlertOptions {
  now?: Date;
  probes?: Probes;
  /** Check even when the last check was less than 6 hours ago (right before a scheduled run). */
  force?: boolean;
}

/**
 * Look at every key (at most every 6 hours unless forced), and queue an alert for each key that changed
 * between working and broken. Then send what is waiting. Never throws.
 */
export async function checkHealth(store: AlertStore, options: HealthOptions): Promise<void> {
  const log = options.log ?? console.log;
  try {
    const env = withSaved(options.env);
    if (!await alertsConfigured(env, store, log)) return;
    const now = options.now ?? new Date();
    const { state } = await store.read();
    const last = Date.parse(String(state.key_health_checked_at ?? ''));
    if (!options.force && Number.isFinite(last) && now.getTime() - last < HEALTH_EVERY_MS) {
      await deliverAlerts(store, options); // Still retry anything that did not get through.
      return;
    }
    const probes = options.probes ?? realProbes(env, state, options.fetchFn ?? fetch);
    const found: Partial<Record<KeyName, Probe>> = {};
    for (const name of KEYS) {
      const probe = probes[name];
      if (probe) found[name] = await twice(probe);
    }
    const stamp = now.toISOString();
    await store.change((current: Json) => {
      current.key_health_checked_at = stamp;
      const saved: Json = current.key_health ?? {};
      const items: Pending[] = [];
      for (const name of KEYS) {
        const result = found[name];
        if (!result || result.ok === null) continue;
        const before = saved[name]?.ok as boolean | undefined;
        if (before === result.ok) continue;
        saved[name] = { ok: result.ok, since: stamp };
        if (result.ok === false) items.push(changeAlert(name, true, result.reason ?? 'the check failed', env, stamp));
        else if (before === false) items.push(changeAlert(name, false, '', env, stamp));
      }
      current.key_health = saved;
      queueAlerts(current, items);
    });
    await deliverAlerts(store, options);
  } catch {
    log('Health check failed.');
  }
}
