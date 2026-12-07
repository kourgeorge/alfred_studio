// The shape of data/state.json, and the checks every dashboard command must pass. The website uses
// this file too, so it must not import anything that needs Node.
// Keys stay snake_case because the file is shared with the Python studio.
export type PostFormat = 'image' | 'video' | 'question' | 'news';
export type SourceKind = 'image' | 'video' | 'question';
export type PromptType = PostFormat | 'news_selection';
export type Network = 'facebook' | 'instagram';
export type ScheduleMode = 'draft' | 'publish';

/** ISO time such as 2026-10-06T10:22:01.123456+00:00. */
export type IsoTime = string;

export interface InstagramStats {
  like_count?: number;
  comments_count?: number;
  reach?: number;
  views?: number;
  saved?: number;
  shares?: number;
  fetched_at?: IsoTime;
  missing_permission?: boolean;
}

export interface InstagramResult {
  status?: string;
  container_id?: string | null;
  id?: string | null;
  url?: string | null;
  confirmed_at?: IsoTime | null;
  link_pending?: boolean;
  error?: string | null;
  reason?: string | null;
  media_token?: string | null;
  processing_since?: IsoTime | null;
  check_error?: string | null;
  checked_at?: IsoTime | null;
  stats?: InstagramStats;
}

export interface DriveSource {
  id: string; name: string; url?: string; sha256: string;
}
export interface QuestionSource {
  form_id: string; question_id: string; name: string; question: string; answers: unknown;
  url?: string; sha256: string;
}
export interface UploadSource {
  upload_id: string; name: string; sha256: string; size: number; mime: string; parts: number;
  description?: string; origin?: string;
}
export interface NewsSource {
  name: string; url: string; sha256: string; publisher: string; region: string;
  source_date: string; retrieved_at: IsoTime; image_url: string; image_description: string;
  media_kind: string;
}
/** `key` is the "already used" key; the rest depends on the kind of source. */
export type DraftSource = { key?: string } & Partial<DriveSource & QuestionSource & UploadSource & NewsSource>;

/** One line in a post's history. Kept short: only the last HISTORY_LIMIT events are saved. */
export interface HistoryEvent {
  at: IsoTime;
  kind: string;
  text: string;
  attempt_id?: string | null;
  network?: Network | null;
  url?: string | null;
}
export const HISTORY_LIMIT = 50;

/** Add one event to a draft's history (oldest first, newest last), keeping only the last HISTORY_LIMIT. */
export function addHistory(draft: Record<string, any>, at: IsoTime, kind: string, text: string,
  extra: { attempt_id?: string | null; network?: Network | null; url?: string | null } = {}): void {
  const event: HistoryEvent = { at, kind, text: String(text).slice(0, 300) };
  for (const key of ['attempt_id', 'network', 'url'] as const) if (extra[key]) (event as any)[key] = extra[key];
  draft.history = [...(Array.isArray(draft.history) ? draft.history : []), event].slice(-HISTORY_LIMIT);
}

export interface Draft {
  id: string;
  type: PostFormat;
  status: string;
  revision: number;
  created_at: IsoTime;
  schedule_id?: string | null;
  post_type_id?: string | null;
  caption_style?: string | null;
  source: DraftSource;
  text: string;
  instagram_text?: string | null;
  preview: string | null;
  has_preview?: boolean;
  targets?: Network[];
  scheduled_at?: IsoTime | null;
  attempt_id?: string | null;
  error?: string | null;
  error_detail?: string | null;
  uncertain_at?: IsoTime | null;
  processing_since?: IsoTime | null;
  processing_error?: string | null;
  processing_checked_at?: IsoTime | null;
  published_at?: IsoTime | null;
  facebook_id?: string | null;
  facebook_url?: string | null;
  facebook_confirmed_at?: IsoTime | null;
  facebook_link_pending?: boolean;
  missed_run_id?: string | null;
  instagram?: InstagramResult;
  history?: HistoryEvent[];
  /** The last pre-publish check of a scheduled post: which version of it, and how it went. */
  precheck?: { key: string; ok: boolean; at: IsoTime; problems?: string[] };
}

/** A post still "preparing" or "publishing" this long, with nothing running, was cut off. */
export const DISCARD_AFTER = 5 * 60 * 1000;

/**
 * Whether a post needs attention and can be discarded: unclear, processing, failed, partly published,
 * or cut off while preparing/publishing for a few minutes. Plain drafts and scheduled posts are deleted instead.
 */
export function canDiscard(draft: Record<string, any>, now: Date = new Date()): boolean {
  const old = (value: unknown): boolean => {
    const at = Date.parse(String(value ?? ''));
    return !Number.isFinite(at) || now.getTime() - at > DISCARD_AFTER;
  };
  const status = draft.status;
  if (['uncertain', 'processing', 'failed'].includes(status)) return true;
  if (['preparing', 'publishing'].includes(status)) return old((draft as Record<string, any>).stage_at);
  if (status !== 'published') return false;
  const ig = draft.instagram as Record<string, any> | undefined;
  if (ig && ['failed', 'uncertain'].includes(String(ig.status))) return true;
  if (ig?.status === 'publishing' && old(ig.publishing_since)) return true;
  return partialSummary(draft as Draft) !== null;
}

export interface Schedule {
  id: string;
  created_at: IsoTime;
  starts_at?: IsoTime;
  name: string;
  type: PostFormat;
  mode: ScheduleMode;
  timezone: string;
  time: string;
  days: number[];
  enabled: boolean;
  instructions?: string;
  source_id?: string | null;
  post_type_id?: string | null;
  targets?: Network[] | null;
  last_slot?: string | null;
  last_run?: IsoTime | null;
  last_draft_id?: string | null;
  last_status?: string | null;
  last_error?: string | null;
  last_missed_slot?: string | null;
  last_missed_at?: IsoTime | null;
}

export type OperationStatus = 'running' | 'complete' | 'failed';
export interface Operation {
  id: string;
  action: string;
  status: OperationStatus;
  created_at: IsoTime;
  finished_at?: IsoTime | null;
  result?: unknown;
  error?: string | null;
  /** What a running command is doing right now, in plain words. Removed when it finishes. */
  step?: string;
  schedule_id?: string;
  slot?: string;
}

export interface MissedRun {
  id: string;
  schedule_id: string;
  slot: string;
  name: string;
  type: PostFormat;
  mode: ScheduleMode;
  timezone: string;
  scheduled_at: IsoTime;
  created_at: IsoTime;
  status: string;
  error?: string;
  draft_id?: string;
  resolved_at?: IsoTime;
}

export interface Source {
  id: string; name: string; kind: SourceKind; folder_id: string; link: string;
}

export interface InstagramCaption {
  separate: boolean;
  lines: unknown;
}
export interface PostType {
  id: string;
  name: string;
  format: PostFormat;
  prompt: string | null;
  source_id: string | null;
  targets: Network[] | null;
  instagram_caption: InstagramCaption | null;
  revision: number;
}

export interface ConnectionCheckItem {
  network: string; id: string; ok: boolean; permission?: string; optional?: boolean;
  [more: string]: unknown;
}

export interface State {
  version: number;
  updated_at: IsoTime;
  drafts: Draft[];
  schedules: Schedule[];
  operations: Operation[];
  missed_runs?: MissedRun[];
  posted: Record<PostFormat, string[]>;
  prompts?: Partial<Record<PromptType, string>>;
  prompt_revisions?: Partial<Record<PromptType, number>>;
  sources?: Source[];
  post_types?: PostType[];
  ai_settings?: { model: string; revision: number };
  /** The studio name (used until Facebook gives the page name) and the timezone for one-time posts and the footer. */
  studio_settings?: { name: string; timezone: string };
  alert_settings?: AlertSettings;
  model_catalog?: { ids: string[]; refreshed_at?: IsoTime; [more: string]: unknown };
  openai_test?: { ok: boolean; reason?: string; status?: number; models?: unknown; checked_at: IsoTime };
  connection_check?: { checked_at: IsoTime; ok: boolean; checks: ConnectionCheckItem[] };
  connection_settings?: { values: Record<string, string>; updated_at?: IsoTime };
  /** Studio-wide pause (holidays). Each schedule keeps its own enabled flag. */
  publishing_paused?: boolean;
  scheduler?: { last_started_at?: IsoTime | null; last_finished_at?: IsoTime | null };
}

/** A new, empty state (same as studio/store.py empty_state). */
export function emptyState(now: Date = new Date()): State {
  return {
    version: 1,
    updated_at: now.toISOString(),
    drafts: [], schedules: [], operations: [],
    posted: { image: [], video: [], question: [], news: [] },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Light check that a parsed JSON value has the main shape of a state file. */
export function isState(value: unknown): value is State {
  if (!isObject(value)) return false;
  const posted = value.posted;
  return typeof value.version === 'number' && Array.isArray(value.drafts)
    && Array.isArray(value.schedules) && Array.isArray(value.operations)
    && isObject(posted) && ['image', 'video', 'question', 'news'].every(key => {
      const list = posted[key];
      return list === undefined || Array.isArray(list);
    });
}

/** True when the name is a timezone this system knows. */
export function isTimezone(zone: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; } catch { return false; }
}

// ---- Alerts settings: which events notify the owner, on which channel, and how much detail ----
export const ALERT_EVENTS = ['failed_facebook', 'failed_instagram', 'unclear_facebook', 'unclear_instagram', 'run_missed', 'precheck',
  'stuck', 'connection', 'published_facebook', 'published_instagram'] as const;
export type AlertEvent = (typeof ALERT_EVENTS)[number];
export interface AlertSettings { events: Record<AlertEvent, { email: boolean; telegram: boolean }>; reason: boolean; caption: boolean }

/** The saved Alerts settings with every missing part filled in; nothing saved means everything on (today's behaviour). */
export function alertSettingsOf(raw: unknown): AlertSettings {
  const saved = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, any>;
  const events = {} as AlertSettings['events'];
  for (const event of ALERT_EVENTS) {
    const row = saved.events?.[event];
    events[event] = { email: row?.email !== false, telegram: row?.telegram !== false };
  }
  return { events, reason: saved.reason !== false, caption: saved.caption !== false };
}

/** True when the value is a complete, well-formed Alerts settings object. */
export function validAlertSettings(value: unknown): value is AlertSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, any>;
  if (typeof v.reason !== 'boolean' || typeof v.caption !== 'boolean') return false;
  if (typeof v.events !== 'object' || v.events === null || Array.isArray(v.events)) return false;
  if (Object.keys(v.events).some(key => !(ALERT_EVENTS as readonly string[]).includes(key))) return false;
  return ALERT_EVENTS.every(event => {
    const row = v.events[event];
    return typeof row === 'object' && row !== null && typeof row.email === 'boolean' && typeof row.telegram === 'boolean'
      && Object.keys(row).every(key => key === 'email' || key === 'telegram');
  });
}

// ---- Dashboard commands and their checks ----
// Dashboard commands (POST /api/commands) and the checks every command must pass.
// A copy of validateCommand in gateway/core.js; the messages are the same.

export const ACTIONS = [
  'generate', 'generate_upload', 'create_upload_draft', 'replace_media', 'publish', 'save_draft',
  'schedule_draft', 'cancel_draft', 'delete_draft', 'save_schedule', 'toggle_schedule', 'delete_schedule',
  'refresh', 'save_prompt', 'refresh_models', 'save_model', 'run_due', 'recover_missed',
  'save_source', 'delete_source', 'save_post_type', 'delete_post_type', 'check_connection',
  'test_openai', 'refresh_stats', 'save_studio', 'set_pause_all', 'regenerate_caption',
  'check_facebook', 'mark_published', 'retry_facebook', 'check_processing', 'mark_live', 'mark_processing_failed',
  'retry_network', 'check_ready', 'save_alert_settings', 'discard_draft', 'discard_missed',
] as const;
export type Action = (typeof ACTIONS)[number];

export const UPLOAD_ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const UPLOAD_ID_PATTERN = new RegExp(`^${UPLOAD_ID}$`);
/** Instagram stats are only refreshed, and only totalled, for posts this recent. */
export const INSTAGRAM_STATS_DAYS = 30;

export const NETWORKS:readonly Network[] = ['facebook', 'instagram'];
export const SOURCE_KINDS: readonly SourceKind[] = ['image', 'video', 'question'];
export const PROMPT_TYPES: readonly PromptType[] = ['image', 'video', 'question', 'news', 'news_selection'];

/** Thrown for a command that is not allowed. `status` is the HTTP status to answer with. */
export class CommandError extends Error {
  status = 400;
}

/** Fields every command has, plus the ones that make the runner report back to Telegram. */
export interface CommandBase {
  id: string;
  action: Action;
  notify_chat_id?: string;
  notify_language?: 'en' | 'he';
}

/**
 * A command as sent by the browser or the Telegram bot. Only the fields that the checks
 * look at are typed; everything else a command may carry is allowed through (`[more]`).
 */
export interface Command extends CommandBase {
  type?: PostFormat | PromptType;
  upload_id?: string;
  description?: string;
  text?: string;
  draft_id?: string;
  network?: Network;
  url?: string | null;
  revision?: number;
  scheduled_at?: string;
  publish?: boolean;
  targets?: Network[];
  prompt?: string;
  model?: string;
  source_id?: string | null;
  post_type_id?: string | null;
  source?: { name: string; link: string; kind: SourceKind };
  post_type?: {
    name: string; format: PostFormat; prompt?: string | null; source_id?: string | null; targets?: Network[] | null;
  };
  schedule?: { source_id?: string | null; post_type_id?: string | null; targets?: Network[] };
  [more: string]: unknown;
}

const actionSet: ReadonlySet<string> = new Set(ACTIONS);
const isText = (value: unknown): value is string => typeof value === 'string';
const sourceId = (value: unknown) => isText(value) && /^[A-Za-z0-9_-]{1,100}$/.test(value);
// A missing, null or empty source_id means "the first source of this post type".
const optionalSourceId = (value: unknown) => value === undefined || value === null || value === '' || sourceId(value);
const mediaType = (value: unknown) => value === 'image' || value === 'video';
const uploadId = (value: unknown) => isText(value) && UPLOAD_ID_PATTERN.test(value);
const isInt = (value: unknown): value is number => Number.isInteger(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export function validTargets(value: unknown): value is Network[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= NETWORKS.length
    && value.every(item => NETWORKS.includes(item)) && new Set(value).size === value.length;
}

function fail(message: string): never {
  throw new CommandError(message);
}

/** Returns the command when it is allowed; throws a CommandError (status 400) when it is not. */
export function validateCommand(input: unknown): Command {
  if (!isRecord(input) || !isText(input.action) || !actionSet.has(input.action)
    || !isText(input.id) || !/^[\w-]{1,100}$/.test(input.id))
    return fail('Invalid studio command.');
  const command = input as Command;
  const { action } = command;
  if (action === 'generate_upload' && (!mediaType(command.type) || !uploadId(command.upload_id)
    || !isText(command.description) || !command.description.trim() || command.description.trim().length > 2000))
    fail('Choose an uploaded photo or video and add a description of 1–2,000 characters.');
  if (action === 'create_upload_draft' && (!mediaType(command.type) || !uploadId(command.upload_id)
    || !isText(command.text) || !command.text.trim() || command.text.length > 12000
    || (command.description !== undefined && (!isText(command.description) || command.description.length > 2000))
    || (command.scheduled_at !== undefined && (!isText(command.scheduled_at) || command.scheduled_at.length > 40))
    || (command.publish !== undefined && typeof command.publish !== 'boolean')
    || (command.publish && command.scheduled_at)))
    fail('Invalid post from the Telegram bot.');
  if (action === 'replace_media' && (!mediaType(command.type) || !uploadId(command.upload_id)
    || !isText(command.draft_id) || command.draft_id.length > 150
    || !isInt(command.revision) || !isText(command.text) || command.text.length > 12000))
    fail('Choose an uploaded photo or video for this draft.');
  // Way out of "Not confirmed" Facebook posts.
  if (['check_facebook', 'mark_published', 'retry_facebook'].includes(action)
    && (!isText(command.draft_id) || !command.draft_id || command.draft_id.length > 150))
    fail('Choose a draft.');
  if (action === 'mark_published' && command.url !== undefined && command.url !== null && command.url !== '') {
    let good = isText(command.url) && command.url.length <= 500;
    if (good) {
      try {
        const parsed = new URL((command.url as string).trim());
        good = parsed.protocol === 'https:' && /^(www\.|m\.)?(facebook\.com|fb\.com|fb\.watch)$/.test(parsed.hostname);
      } catch { good = false; }
    }
    if (!good) fail('Paste the link of the post from facebook.com, or leave it empty.');
  }
  // Way out of a video stuck in "Processing" on one network.
  if (['check_processing', 'mark_live', 'mark_processing_failed'].includes(action)) {
    if (!isText(command.draft_id) || !command.draft_id || command.draft_id.length > 150) fail('Choose a draft.');
    if (!NETWORKS.includes(command.network as Network)) fail('Choose Facebook or Instagram.');
  }
  if (action === 'mark_live' && command.url !== undefined && command.url !== null && command.url !== '') {
    const hosts = command.network === 'instagram' ? /^(www\.)?instagram\.com$/ : /^(www\.|m\.)?(facebook\.com|fb\.com|fb\.watch)$/;
    let good = isText(command.url) && command.url.length <= 500;
    if (good) {
      try {
        const parsed = new URL((command.url as string).trim());
        good = parsed.protocol === 'https:' && hosts.test(parsed.hostname);
      } catch { good = false; }
    }
    if (!good) fail(command.network === 'instagram' ? 'Paste the link of the post from instagram.com, or leave it empty.'
      : 'Paste the link of the post from facebook.com, or leave it empty.');
  }
  // Try again on one network only (the other one is never touched).
  if (action === 'retry_network') {
    if (!isText(command.draft_id) || !command.draft_id || command.draft_id.length > 150) fail('Choose a draft.');
    if (!NETWORKS.includes(command.network as Network)) fail('Choose Facebook or Instagram.');
    if (command.alone !== undefined && typeof command.alone !== 'boolean') fail('Invalid studio command.');
  }
  // Run the pre-publish checks on one draft (nothing is posted).
  if (action === 'check_ready' && (!isText(command.draft_id) || !command.draft_id || command.draft_id.length > 150))
    fail('Choose a draft.');
  // Discard a post or a missed run that needs attention.
  if (action === 'discard_draft' && (!isText(command.draft_id) || !command.draft_id || command.draft_id.length > 150))
    fail('Choose a draft.');
  if (action === 'discard_missed' && (!isText(command.missed_id) || !/^[\w-]{1,150}$/.test(command.missed_id)))
    fail('Choose a missed run.');
  // Commands approved in the Telegram bot report back to that chat when they finish.
  if (command.notify_chat_id !== undefined && (!isText(command.notify_chat_id) || !/^-?\d{1,20}$/.test(command.notify_chat_id)))
    fail('Invalid studio command.');
  if (command.notify_language !== undefined && !['en', 'he'].includes(command.notify_language))
    fail('Invalid studio command.');
  if (action === 'save_prompt' && (!PROMPT_TYPES.includes(command.type as PromptType)
    || !isText(command.prompt) || !command.prompt.trim() || command.prompt.length > 8000
    || !isInt(command.revision) || command.revision < 0))
    fail('Choose a post format and enter a prompt of 1–8,000 characters.');
  // Which networks a post goes to. Missing means ["facebook"], as before.
  if (['save_draft', 'schedule_draft', 'publish', 'create_upload_draft'].includes(action)
    && command.targets !== undefined && !validTargets(command.targets))
    fail('Choose Facebook, Instagram, or both.');
  const schedule = isRecord(command.schedule) ? command.schedule : undefined;
  if (action === 'save_schedule' && schedule && schedule.targets !== undefined && !validTargets(schedule.targets))
    fail('Choose Facebook, Instagram, or both.');
  // Named Google Drive sources (the link itself is checked when the source is saved).
  const source = command.source;
  if (action === 'save_source' && (!isRecord(source) || !isText(source.name) || !source.name.trim()
    || source.name.length > 400 || !isText(source.link) || source.link.length > 500
    || !SOURCE_KINDS.includes(source.kind as SourceKind) || !optionalSourceId(command.source_id)))
    fail('Give the source a name, a Google Drive folder link and a post format.');
  if (action === 'delete_source' && !sourceId(command.source_id))
    fail('Choose a source to delete.');
  // Post types (names, sources and duplicates are checked when the post type is saved).
  const postType = command.post_type;
  if (action === 'save_post_type' && (!isRecord(postType) || Array.isArray(postType)
    || !isText(postType.name) || !postType.name.trim() || postType.name.length > 400
    || !['image', 'video', 'question', 'news'].includes(postType.format)
    || (postType.prompt !== undefined && postType.prompt !== null
      && (!isText(postType.prompt) || !postType.prompt.trim() || postType.prompt.length > 8000))
    || !optionalSourceId(postType.source_id)
    || (postType.targets !== undefined && postType.targets !== null && !validTargets(postType.targets))
    || !optionalSourceId(command.post_type_id)
    || (command.revision !== undefined && (!isInt(command.revision) || command.revision < 0))))
    fail('Give the post type a name, a format and a prompt of up to 8,000 characters.');
  if (action === 'delete_post_type' && !sourceId(command.post_type_id))
    fail('Choose a post type to delete.');
  if ((action === 'generate' && !optionalSourceId(command.source_id))
    || (action === 'save_schedule' && schedule && !optionalSourceId(schedule.source_id)))
    fail('Choose a source for this post format.');
  // The post type a schedule or a new post uses (missing or null: the first of its format).
  if ((['generate', 'generate_upload'].includes(action) && !optionalSourceId(command.post_type_id))
    || (action === 'save_schedule' && schedule && !optionalSourceId(schedule.post_type_id)))
    fail('Choose a post type.');
  if (action === 'save_model' && (!isText(command.model) || !/^[a-zA-Z0-9._-]{1,150}$/.test(command.model)
    || !isInt(command.revision) || command.revision < 0))
    fail('Invalid model setting.');
  if (action === 'save_studio' && (typeof command.name !== 'string' || command.name.length > 100
    || typeof command.timezone !== 'string' || !isTimezone(command.timezone)))
    fail('Invalid studio settings.');
  if (action === 'save_alert_settings' && !validAlertSettings(command.alert_settings)) fail('Invalid alert settings.');
  if (action === 'set_pause_all' && typeof command.paused !== 'boolean') fail('Invalid pause setting.');
  return command;
}

// ---- Each network's own state, and the one-line summary of a draft ----
export type NetworkStateName = 'waiting' | 'posting' | 'processing' | 'live' | 'failed' | 'not_confirmed' | 'skipped';
export interface NetworkState { network: Network; state: NetworkStateName; url: string | null; reason: string | null }

const SKIP_REASONS: Record<string, string> = {
  link: "Link posts can't go to Instagram.",
  facebook_uncertain: 'Facebook did not confirm the post, so Instagram was not tried.',
  facebook_failed: 'Facebook failed, so Instagram was not tried.',
};

/** The state of every network a draft goes to (Facebook first). Works for old drafts too. */
export function networkStates(draft: Draft): NetworkState[] {
  const targets: Network[] = Array.isArray(draft.targets) && draft.targets.length ? draft.targets : ['facebook'];
  const out: NetworkState[] = [];
  const status = draft.status;
  const early = ['draft', 'scheduled', 'deleted'].includes(status);
  const busy = ['preparing', 'publishing'].includes(status);
  let fbState: NetworkStateName | null = null;
  if (targets.includes('facebook')) {
    const has = Boolean(draft.facebook_id || draft.facebook_confirmed_at);
    let state: NetworkStateName;
    if (has && status === 'processing') state = 'processing';
    else if (has) state = 'live';
    else if (early) state = 'waiting';
    else if (busy) state = 'posting';
    else if (status === 'processing') state = 'processing';
    else if (status === 'published') state = 'live';
    else if (status === 'failed') state = 'failed';
    else if (status === 'uncertain') state = 'not_confirmed';
    else state = 'waiting';
    fbState = state;
    const reason = state === 'failed' || state === 'not_confirmed' ? (draft.error ?? null) : null;
    out.push({ network: 'facebook', state, url: state === 'live' || state === 'processing' ? draft.facebook_url ?? null : null, reason });
  }
  if (targets.includes('instagram')) {
    const ig = draft.instagram;
    const alone = !targets.includes('facebook');
    let state: NetworkStateName;
    let reason: string | null = null;
    if (ig?.status === 'skipped' && ig.reason !== 'link' && (early || busy)) state = early ? 'waiting' : 'posting';
    else if (ig?.status === 'published') state = 'live';
    else if (ig?.status === 'processing') state = 'processing';
    else if (ig?.status === 'publishing') state = 'posting';
    else if (ig?.status === 'failed') { state = 'failed'; reason = ig.error ?? null; }
    else if (ig?.status === 'uncertain') { state = 'not_confirmed'; reason = ig.error ?? null; }
    else if (ig?.status === 'skipped') { state = 'skipped'; reason = SKIP_REASONS[String(ig.reason)] ?? null; }
    else if (draft.type === 'news' && !early && !busy) { state = 'skipped'; reason = SKIP_REASONS.link ?? null; }
    else if (fbState === 'failed' || fbState === 'not_confirmed') {
      state = 'skipped'; reason = SKIP_REASONS[fbState === 'failed' ? 'facebook_failed' : 'facebook_uncertain'] ?? null;
    } else if (alone && status === 'failed') { state = 'failed'; reason = draft.error ?? null; }
    else if (alone && status === 'uncertain') { state = 'not_confirmed'; reason = draft.error ?? null; }
    else if (busy) state = 'posting';
    else state = 'waiting';
    out.push({ network: 'instagram', state, url: state === 'live' || state === 'processing' ? ig?.url ?? null : null, reason });
  }
  return out;
}

/** Networks that are live next to networks that failed, were not confirmed or were skipped; otherwise null. */
export function partialSummary(draft: Draft): { live: NetworkState[]; other: NetworkState[] } | null {
  const states = networkStates(draft);
  const live = states.filter(item => item.state === 'live' || item.state === 'processing');
  const other = states.filter(item => ['failed', 'not_confirmed', 'skipped'].includes(item.state));
  return live.length && other.length ? { live, other } : null;
}

/** Networks that can be tried again on their own: not live, while the other network is live. */
export function retryableNetworks(draft: Draft): Network[] {
  const part = partialSummary(draft);
  if (!part) return [];
  return part.other.filter(item => item.network !== 'instagram' || draft.type !== 'news').map(item => item.network);
}

// ---- Checks before a post goes out ----
// Plain-English problems for one draft; an empty list means "Ready to post". Nothing here uses the network.
type Json = Record<string, any>;

export const INSTAGRAM_CAPTION_LIMIT = 2200;
export const FACEBOOK_CAPTION_LIMIT = 63206;
export const INSTAGRAM_HASHTAG_LIMIT = 30;
const MB = 1024 * 1024;
/** Biggest file each network takes, per kind of media. */
export const MEDIA_LIMITS: Record<Network, Record<'image' | 'video', number>> = {
  facebook: { image: 10 * MB, video: 1024 * MB },
  instagram: { image: 8 * MB, video: 300 * MB },
};
const NAME: Record<Network, string> = { facebook: 'Facebook', instagram: 'Instagram' };
const mb = (bytes: number): string => `${Math.round(bytes / MB)} MB`;

/** How many characters, counting a letter outside the basic range once (like the rest of the studio). */
const length = (text: string): number => [...text].length;

/** Caption length, hashtag count and links, for the networks the post goes to. */
export function captionProblems(draft: Json, targets: Network[]): string[] {
  const out: string[] = [];
  const shared = String(draft.text ?? '');
  const forInstagram = String(draft.instagram_text || draft.text || '');
  if (!shared.trim()) out.push('The caption is empty.');
  if (targets.includes('facebook') && length(shared) > FACEBOOK_CAPTION_LIMIT)
    out.push(`The caption is too long for Facebook (${length(shared)} characters; the limit is ${FACEBOOK_CAPTION_LIMIT.toLocaleString('en-US')}).`);
  if (targets.includes('instagram') && draft.type !== 'news') {
    if (length(forInstagram) > INSTAGRAM_CAPTION_LIMIT)
      out.push(`The caption is too long for Instagram (${length(forInstagram)} characters; the limit is 2,200).`);
    const tags = forInstagram.match(/(^|\s)#[\p{L}\p{N}_]+/gu)?.length ?? 0;
    if (tags > INSTAGRAM_HASHTAG_LIMIT)
      out.push(`The caption has too many hashtags for Instagram (${tags}; the limit is ${INSTAGRAM_HASHTAG_LIMIT}).`);
  }
  for (const text of new Set([shared, ...(targets.includes('instagram') ? [forInstagram] : [])])) {
    for (const found of text.match(/\bhttps?:\/\/\S*/gi) ?? []) {
      const cleaned = found.replace(/[.,;:!?)\]}'"]+$/, '');
      let good = false;
      try {
        const url = new URL(cleaned);
        good = /^[^.]+(\.[^.]+)+$/.test(url.hostname) || url.hostname === 'localhost';
      } catch { good = false; }
      if (!good) out.push(`A link in the caption does not look valid: ${cleaned.slice(0, 80)}`);
    }
  }
  return [...new Set(out)];
}

/** Size and format of the media file for each network. `format` tells what a picture's bytes really are. */
export function mediaProblems(draft: Json, data: Uint8Array, targets: Network[],
  format: (data: Uint8Array) => string | null): string[] {
  if (draft.type === 'news') return []; // A link post has no file.
  const out: string[] = [];
  if (!data.length) return ['The photo or video file is empty.'];
  const kind: 'image' | 'video' = draft.type === 'video' ? 'video' : 'image';
  // Pictures and videos were already opened when they were chosen or uploaded; here only what is
  // clearly wrong is refused. Files under 32 bytes are too small to read a signature from.
  const mime = String(draft.source?.mime ?? '');
  if (mime && !['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime'].includes(mime))
    out.push(`The file type ${mime} cannot be posted. Use JPG, PNG, WebP, MP4 or MOV.`);
  if (kind === 'image') {
    if (format(data) === 'animated') out.push('The photo is animated; choose a still JPG, PNG or WebP picture.');
  } else if (data.length >= 32) {
    const brand = new TextDecoder('latin1').decode(data.subarray(4, 8));
    if (brand !== 'ftyp') out.push('The video is not a valid MP4 or MOV file.');
  }
  for (const network of targets) {
    if (network === 'instagram' && draft.type === 'news') continue;
    const limit = MEDIA_LIMITS[network][kind];
    if (data.length > limit)
      out.push(`The ${kind === 'video' ? 'video' : 'photo'} is too big for ${NAME[network]} (${mb(data.length)}; the limit is ${mb(limit)}).`);
  }
  return out;
}

const KEY_TEXT: Record<string, string> = {
  token_missing: 'The Facebook page key is not saved. Add it in Settings.',
  token_expired: 'The Facebook page key has expired. Make a new one and save it in Settings.',
  token_invalid: 'The Facebook page key does not work. Make a new one and save it in Settings.',
  page_id_missing: 'The Facebook page ID is not saved. Add it in Settings.',
  page_no_access: 'The Facebook key cannot reach your page. Check the page ID and the key in Settings.',
  ig_id_missing: 'The Instagram account ID is not saved. Add it in Settings.',
  ig_not_linked: 'Your Facebook page is not linked to an Instagram business account.',
  ig_mismatch: 'The Instagram account in Settings is not the one linked to your Facebook page.',
};

/** Problems found in a connection check, only for the networks this post goes to. */
export function keyProblems(checks: Json[], targets: Network[]): string[] {
  const out: string[] = [];
  for (const check of checks) {
    if (check.ok !== false || check.optional) continue;
    const network = check.network as Network;
    if (!targets.includes(network)) continue;
    if (check.id === 'permission')
      out.push(`${NAME[network]} is missing the "${String(check.permission)}" permission. Make a new key with it.`);
    else out.push(KEY_TEXT[String(check.id)] ?? `The ${NAME[network]} connection has a problem (${String(check.id)}).`);
  }
  return [...new Set(out)];
}

export interface Readiness { ready: boolean; problems: string[] }
export const readiness = (problems: string[]): Readiness => ({ ready: problems.length === 0, problems });
