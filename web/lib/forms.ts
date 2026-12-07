// The checks and small decisions behind the Schedule and Settings forms, kept apart from the
// screens so they can be tested. Every message is an English key from translations.ts.
import type { Network, PostFormat, PostType, Schedule, ScheduleMode, State } from '../../lib/state.ts';
import type { BotStatus } from '../api.ts';
import { locale, sourceMessage, t } from '../i18n/i18n.ts';
import { DUPLICATE_ERROR, POST_TYPE_NAME_ERROR, folderLink, postTypeList, resolveSource, sourceList } from './postTypes.ts';

export { DUPLICATE_ERROR, POST_TYPE_NAME_ERROR, SOURCE_NAME_ERROR, parseDriveFolder } from './postTypes.ts';
export const PROMPT_LIMIT = 8000;
export const FORMATS: PostFormat[] = ['image', 'video', 'question', 'news'];
export { folderLink };

// ---- Schedules ----

export interface ScheduleForm {
  name: string; postTypeId: string; time: string; timezone: string; mode: ScheduleMode; days: number[];
  instructions: string; sourceId: string; targets: Network[];
}

/** The schedule to save, or an Error whose message is the English text to show. */
export function scheduleFromForm(form: ScheduleForm, state: State, existing: Schedule | undefined, instagram = true): Omit<Schedule, 'id' | 'created_at'> {
  if (!form.days.length) throw new Error('Choose at least one day.');
  new Intl.DateTimeFormat('en', { timeZone: form.timezone }).format();
  if (instagram && !form.targets.length) throw new Error('Choose Facebook, Instagram, or both.');
  const postType = postTypeList(state).find(item => item.id === form.postTypeId);
  if (!postType) throw new Error('Choose a post type for this schedule.');
  // Only a source other than the post type's own is saved, so the schedule follows its post type.
  const own = resolveSource(sourceList(state), postType.format, postType.source_id ?? null)?.id;
  const sourceId = form.sourceId && form.sourceId !== own ? form.sourceId : null;
  return {
    name: form.name.trim(), type: postType.format, post_type_id: postType.id, time: form.time, timezone: form.timezone, mode: form.mode,
    days: [...form.days], instructions: form.instructions.trim(), source_id: sourceId, enabled: existing?.enabled ?? true,
    ...(instagram ? { targets: form.targets } : {}),
  };
}

// ---- Post types and prompts ----

export const nameTaken = (state: State, name: string, id: string | null): boolean =>
  postTypeList(state).some(type => type.id !== id && String(type.name).toLowerCase() === name.toLowerCase());

/** Why a post type name is refused, or '' when it is fine. */
export function postTypeNameError(state: State, name: string, id: string | null): string {
  const clean = name.trim();
  if (!clean || [...clean].length > 100) return POST_TYPE_NAME_ERROR;
  return nameTaken(state, clean, id) ? DUPLICATE_ERROR : '';
}

/** What the prompt box holds before and after the owner types. */
export interface PromptEdit { text: string; revision: number; name?: string; source_id?: string | null; targets?: Network[] | null; instagram_caption?: PostType['instagram_caption'] }

export function promptCountText(length: number): string {
  return t('{count} / {limit} characters', { count: new Intl.NumberFormat(locale()).format(length), limit: new Intl.NumberFormat(locale()).format(PROMPT_LIMIT) });
}
export const promptReady = (text: string, name: string): boolean => Boolean(text.trim() && name.trim());

// ---- Connections ----

/** The values to save from the credentials form: only fields that changed or hold a replacement. */
export function changedValues(fields: Record<string, { value: string; saved?: string }>): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [name, { value, saved }] of Object.entries(fields)) {
    const clean = value.trim();
    if (clean && (saved === undefined || clean !== saved)) values[name] = clean;
  }
  return values;
}

/** Checks the values the owner typed. Returns them cleaned (the base URL is normalised). Throws an Error with the text to show. */
export function checkConnectionValues(input: Record<string, string>): Record<string, string> {
  const values = { ...input };
  if (!Object.keys(values).length) throw new Error(t('Change a setting or enter a replacement credential to save.'));
  if (values.GOOGLE_SERVICE_ACCOUNT_JSON) {
    type Account = { private_key?: string; client_email?: string; type?: string };
    let parsed = null as Account | null;
    try { parsed = JSON.parse(values.GOOGLE_SERVICE_ACCOUNT_JSON) as Account | null; } catch { /* reported below */ }
    if (!parsed?.private_key || !parsed.client_email || parsed.type !== 'service_account')
      throw new Error(t('Enter a valid Google service account JSON file.'));
  }
  if (values.OPENAI_BASE_URL) {
    try {
      const u = new URL(values.OPENAI_BASE_URL);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
      if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local)) || u.username || u.password || u.search || u.hash) throw new Error('bad');
      values.OPENAI_BASE_URL = `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
    } catch { throw new Error(t('The API base URL is not valid. Use an https:// address (http:// only for localhost).')); }
  }
  if (values.ALERT_EMAIL_TO) {
    const list = values.ALERT_EMAIL_TO.split(/[,;\s]+/).filter(Boolean);
    const seen = new Set<string>();
    for (const address of list) {
      if (!/^[^\s@,;<>()]+@[^\s@,;<>()]+\.[^\s@,;<>()]{2,}$/.test(address)) throw new Error(t('{address} is not a valid email address.', { address: `"${address}"` }));
      if (seen.has(address.toLowerCase())) throw new Error(t('{address} is listed more than once.', { address: `"${address}"` }));
      seen.add(address.toLowerCase());
    }
    if (list.length > 10) throw new Error(t('Use at most {max} addresses (you entered {count}).', { max: '10', count: String(list.length) }));
    values.ALERT_EMAIL_TO = list.join(', ');
  }
  if (values.FB_PAGE_ID &&!/^\d+$/.test(values.FB_PAGE_ID)) throw new Error(t('The Facebook page ID should contain only numbers.'));
  if (values.IG_USER_ID && !/^\d+$/.test(values.IG_USER_ID)) throw new Error(t('The Instagram account ID should contain only numbers.'));
  return values;
}

const FIX_TOKEN = 'Make a new page access token in the Graph API Explorer and save it here.';
export interface ConnectionCheck { id: string; ok?: boolean | null; expires_at?: string | null; page_name?: string; page_id?: string; permission?: string; optional?: boolean; linked_id?: string; ig_user_id?: string }

/** The sentence for one row of the saved-token check, and what to do about it ('' when nothing). */
export function checkText(c: ConnectionCheck): [string, string] {
  const date = c.expires_at ? new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeZone: 'Asia/Jerusalem' }).format(new Date(c.expires_at)) : '';
  switch (c.id) {
    case 'token_missing': return [t('No page access token is saved.'), t('Paste a page access token above and save it.')];
    case 'token_valid': return c.expires_at ? [t('The token works. It expires on {date}.', { date }), t('Make a new token before then.')] : [t('The token works and does not expire.'), ''];
    case 'token_expired': return [t('The token expired on {date}.', { date }), t(FIX_TOKEN)];
    case 'token_invalid': return [t('Facebook did not accept the token.'), t(FIX_TOKEN)];
    case 'page_id_missing': return [t('The Facebook page ID is not set.'), t('Enter the page ID above and save it.')];
    case 'page_access': return [t('The token can post to the page {name}.', { name: c.page_name || c.page_id || '' }), ''];
    case 'page_no_access': return [t('The token does not give access to the page {id}.', { id: c.page_id ?? '' }), t('Make the token for this page, or check the page ID.')];
    case 'permission':
      if (c.ok === true) return [t('Permission {name} is granted.', { name: c.permission ?? '' }), ''];
      if (c.ok === null) return [t('Permission {name} was not checked.', { name: c.permission ?? '' }), t('Fix the token first.')];
      return [t('Permission {name} is missing.', { name: c.permission ?? '' }), c.optional ? t('Not needed to post. Add it later to see post stats.') : t('Make a new token with {name} ticked, then save it here.', { name: c.permission ?? '' })];
    case 'ig_id_missing': return [t('The Instagram account ID is not set.'), t('Enter the Instagram account ID above and save it.')];
    case 'ig_skipped': return [t('The Instagram account link was not checked.'), t('Fix the Facebook checks first.')];
    case 'ig_not_linked': return [t('The page has no linked Instagram business account.'), t('Link the Instagram account to the page in Meta Business Suite.')];
    case 'ig_mismatch': return [t('The page is linked to a different Instagram account ({id}).', { id: c.linked_id ?? '' }), t('Use that ID as the Instagram account ID, or link the right account to the page.')];
    case 'ig_linked': return [t('The Instagram account {id} is linked to the page.', { id: c.ig_user_id ?? '' }), ''];
    case 'ig_unsupported': return [t('Instagram is not supported in this installation.'), ''];
    default: return [c.id, ''];
  }
}

export type CheckKind = 'pass' | 'fail' | 'warn' | 'skip';
export const checkKind = (c: ConnectionCheck): CheckKind => c.ok === true ? 'pass' : c.ok === false ? (c.optional ? 'warn' : 'fail') : 'skip';

/** The sentence under the OpenAI "Test" button. */
export function openaiTestText(r: { ok: boolean; reason?: string; status?: number; models?: unknown }): string {
  const reasons: Record<string, string> = {
    no_key: t('Save an API key first, then test.'),
    bad_url: t('The API base URL is not valid. Use an https:// address (http:// only for localhost).'),
    unauthorized: t('The server rejected the key ({status}). Check the API key.'),
    unreachable: t('Could not reach the server. Check the API base URL.'),
    http: t('The server answered with an error ({status}).'),
    invalid: t('The server did not return a model list. Check that the address ends where /models is served.'),
  };
  if (r.ok) return t('OK. {count} models available.', { count: String(r.models ?? 0) });
  return (reasons[r.reason ?? ''] ?? reasons.invalid!).replace('{status}', String(r.status ?? ''));
}

// ---- Telegram bot ----

/** The Telegram user IDs in the box (commas or spaces). Throws when one is not a number. */
export function parseBotUsers(text: string): string[] {
  const users = text.split(/[\s,]+/).filter(Boolean);
  if (users.some(id => !/^\d{1,20}$/.test(id))) throw new Error(t('Telegram user IDs contain only numbers. Add up to 20.'));
  return users;
}

/** What to send to save the bot form: only what changed, plus the revision it started from. */
export function botChanges(bot: BotStatus, form: { users: string; model: string; token: string; openai: string }): Record<string, unknown> {
  const users = parseBotUsers(form.users);
  const value: Record<string, unknown> = { revision: bot.revision };
  if (users.join(',') !== bot.users.join(',')) value.users = users;
  if (form.model !== bot.model) value.model = form.model;
  if (form.token.trim()) value.TELEGRAM_BOT_TOKEN = form.token.trim();
  if (form.openai.trim()) value.OPENAI_API_KEY = form.openai.trim();
  if (Object.keys(value).length === 1) throw new Error(t('Change a setting or enter a replacement key to save.'));
  return value;
}

/** One line about the bot's state, from the status. */
export function botStatusText(bot: BotStatus): string {
  return !bot.token_set ? t('Add a bot token to start.')
    : bot.telegram_error ? t(sourceMessage(bot.telegram_error))
      : bot.connected && !bot.enabled ? t('Connected, but paused. The bot replies that it is paused.')
        : bot.connected ? t('Connected. Messages to the bot reach your studio.')
          : bot.webhook_elsewhere ? t('This bot is connected to another address. Reconnect to use it here.')
            : t('Not connected yet. Select Reconnect.');
}
