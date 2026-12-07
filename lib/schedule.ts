// Timezone-aware schedules with explicit detection of missed occurrences.
// Mirrors studio/scheduler.py, including its daylight-saving rules.
import type { Network, Schedule, ScheduleMode, SourceKind, State, MissedRun, Source, InstagramCaption, PostFormat, PostType } from './state.ts';
import { UserError, get, isInt, isoUtc, parseIso, pyLen, pyStr, pyStrip, sha256Hex } from './util.ts';
import { DEFAULT_PROMPTS } from './openai.ts';

export const TYPES: readonly SourceKind[] = ['image', 'video', 'question'];
export const NETWORKS: readonly Network[] = ['facebook', 'instagram'];
export const INSTRUCTIONS_LIMIT = 2000;
export const INSTRUCTIONS_ERROR = 'Extra instructions must be text of up to 2,000 characters.';
export const SOURCE_ERROR = 'Choose a source for this post format.';
export const POST_TYPE_ERROR = 'Choose a post type for this schedule.';
export const TARGETS_ERROR = 'Choose Facebook, Instagram, or both.';
export const LATE_LIMIT = 24 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** The parts of a schedule the "is it due" rules read. */
export type SlotSchedule = Pick<Schedule, 'enabled' | 'timezone' | 'time' | 'days'>
  & Partial<Pick<Schedule, 'starts_at' | 'created_at' | 'last_slot' | 'last_missed_slot'>>;

export interface WallTime { year: number; month: number; day: number; hour: number; minute: number; second?: number }

function formatter(zone: string): Intl.DateTimeFormat {
  let found = formatters.get(zone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(zone, found);
  }
  return found;
}

/** Wall-clock fields of an instant in an IANA zone. */
export function wallClock(date: Date, zone: string): Required<WallTime> {
  const parts: Record<string, string> = {};
  for (const part of formatter(zone).formatToParts(date)) parts[part.type] = part.value;
  return { year: +(parts.year ?? 0), month: +(parts.month ?? 0), day: +(parts.day ?? 0),
    hour: +(parts.hour ?? 0), minute: +(parts.minute ?? 0), second: +(parts.second ?? 0) };
}

const wallMs = (w: WallTime): number => Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second || 0);

/**
 * The UTC instant for a local wall time, like Python's replace(fold=0):
 * the earlier instant when the hour repeats, and null when the time is skipped.
 */
export function zonedTime(wall: WallTime, zone: string): Date | null {
  const local = wallMs(wall);
  const offsets = new Set([-DAY, 0, DAY].map(shift => {
    const probe = new Date(local + shift);
    return wallMs(wallClock(probe, zone)) - probe.getTime();
  }));
  const matches = [...offsets].map(offset => local - offset)
    .filter(utc => wallMs(wallClock(new Date(utc), zone)) === local).sort((a, b) => a - b);
  const first = matches[0];
  return first === undefined ? null : new Date(first);
}

export function validZone(zone: string): boolean {
  try { formatter(zone); return true; } catch { return false; }
}

const pad = (n: number): string => String(n).padStart(2, '0');
const repr = (value: unknown): string => `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** Python strptime(value, "%H:%M"): one or two digits each, with Python's own error text. */
function parseClock(value: unknown): [number, number] {
  if (typeof value !== 'string') throw new TypeError('strptime() argument must be str');
  const match = value.match(/^(\d{1,2}):(\d{1,2})$/);
  if (!match || +(match[1] ?? 0) > 23 || +(match[2] ?? 0) > 59)
    throw new UserError(`time data ${repr(value)} does not match format '%H:%M'`);
  return [+(match[1] ?? 0), +(match[2] ?? 0)];
}

/** The checked fields of a schedule from the dashboard. */
export interface ValidSchedule {
  name: string; type: SourceKind; mode: ScheduleMode; timezone: string; time: string;
  days: number[]; enabled: boolean; instructions: string;
  source_id?: string | null; post_type_id?: string | null; targets?: Network[];
}

/** Python validate_targets: facebook, instagram or both, each once. */
export function validateTargets(value: unknown): Network[] {
  if (!Array.isArray(value) || !value.length || new Set(value).size !== value.length
    || value.some(target => !NETWORKS.includes(target as Network))) throw new UserError(TARGETS_ERROR);
  return NETWORKS.filter(network => value.includes(network));
}

/** The networks a draft or schedule posts to; older ones without the field mean Facebook. */
export function draftTargets(item: { targets?: Network[] | null } | null | undefined): Network[] {
  return item?.targets?.length ? item.targets : ['facebook'];
}

function optionalId(value: object, key: string, message: string): string | null | undefined {
  if (!Object.hasOwn(value, key)) return undefined;
  const id = (value as Record<string, unknown>)[key];
  if (id !== null && id !== '' && (typeof id !== 'string' || !ID.test(id))) throw new UserError(message);
  return (id as string | null) || null;
}

export function validateSchedule(input: unknown): ValidSchedule {
  const value = (input ?? {}) as Record<string, unknown>;
  const name = pyStrip(pyStr(get(value, 'name', '')));
  if (!name || pyLen(name) > 100) throw new UserError('Give the schedule a name of 1–100 characters.');
  const type = value.type as SourceKind;
  if (!TYPES.includes(type)) throw new UserError('Choose a photo, video, or question.');
  const mode = value.mode as ScheduleMode;
  if (!['draft', 'publish'].includes(mode)) throw new UserError('Choose whether to prepare a draft or publish automatically.');
  const zone = get(value, 'timezone', 'Asia/Jerusalem');
  if (typeof zone !== 'string' || !validZone(zone)) throw new Error('Unknown time zone.');
  parseClock(get(value, 'time', ''));
  const days = get(value, 'days', []);
  if (!Array.isArray(days) || !days.length || days.some(d => !isInt(d) || d < 0 || d > 6))
    throw new UserError('Choose at least one weekday.');
  // Extra caption instructions for posts from this schedule only. Line breaks are kept.
  const raw = get(value, 'instructions', null);
  if (raw !== null && raw !== undefined && typeof raw !== 'string') throw new UserError(INSTRUCTIONS_ERROR);
  const instructions = pyStrip((raw as string | null | undefined) || '');
  if (pyLen(instructions) > INSTRUCTIONS_LIMIT) throw new UserError(INSTRUCTIONS_ERROR);
  const result: ValidSchedule = { name, type, mode, timezone: zone, time: value.time as string,
    days: [...new Set(days as number[])].sort((a, b) => a - b), enabled: Boolean(get(value, 'enabled', true)), instructions };
  // The Drive source to read from. Only schedules that send it get the field;
  // null or a missing field means the first source of the schedule's post type.
  const sourceId = optionalId(value, 'source_id', SOURCE_ERROR);
  if (sourceId !== undefined) result.source_id = sourceId;
  // The post type this schedule makes (its prompt and default source). Only schedules
  // that send it get the field; old ones use the first post type of their format.
  const postTypeId = optionalId(value, 'post_type_id', POST_TYPE_ERROR);
  if (postTypeId !== undefined) result.post_type_id = postTypeId;
  // Only schedules that choose networks get the field, so older ones stay identical.
  if (Object.hasOwn(value, 'targets')) result.targets = validateTargets(value.targets);
  return result;
}

/** Eligible local occurrences, newest first, as [slot, utcDate]. */
export function recentSlots(schedule: SlotSchedule, now: Date, daysBack = 7): [string, Date][] {
  if (!schedule.enabled) return [];
  const zone = schedule.timezone;
  const today = wallClock(now, zone);
  const [hour = 0, minute = 0] = schedule.time.split(':').map(Number);
  const startsValue = schedule.starts_at || schedule.created_at;
  const starts = startsValue ? parseIso(startsValue)?.date : null;
  const slots: [string, Date][] = [];
  for (let daysAgo = 0; daysAgo <= daysBack; daysAgo++) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day - daysAgo));
    const weekday = (day.getUTCDay() + 6) % 7; // Python weekday(): Monday is 0.
    if (!schedule.days.includes(weekday)) continue;
    const wall = { year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(), hour, minute, second: 0 };
    const target = zonedTime(wall, zone);
    if (!target) continue; // A nonexistent spring-forward time is skipped.
    if (starts && target < starts) continue;
    if (target <= now) slots.push([`${wall.year}-${pad(wall.month)}-${pad(wall.day)}@${schedule.time}`, target]);
  }
  return slots;
}

/** The slot to run now: the newest one, at most 24 hours old, not yet run or marked missed. */
export function dueSlot(schedule: SlotSchedule, now: Date): string | null {
  const latest = recentSlots(schedule, now)[0];
  if (latest) {
    const [slot, target] = latest;
    if (+now - +target <= LATE_LIMIT && slot > (schedule.last_slot ?? '') && slot > (schedule.last_missed_slot ?? ''))
      return slot;
  }
  return null;
}

/** An older slot (over 24 hours late) that was never run and not yet recorded as missed. */
export function missedSlot(schedule: SlotSchedule, now: Date): string | null {
  for (const [slot, target] of recentSlots(schedule, now)) {
    if (+now - +target > LATE_LIMIT && slot > (schedule.last_slot ?? '') && slot > (schedule.last_missed_slot ?? ''))
      return slot;
  }
  return null;
}

/**
 * Whether the poster should run now (studio/runner.py `--due`): an approved draft
 * with a time that has come, a schedule that is due, or a missed time to catch up.
 * Pure: it only reads the state it is given.
 */
export function isDue(state: Pick<State, 'drafts' | 'schedules'> | null | undefined, now: Date): boolean {
  for (const draft of state?.drafts ?? []) {
    if (draft.status !== 'scheduled') continue;
    const at = parseIso(draft.scheduled_at);
    if (at && at.date <= now) return true;
  }
  return (state?.schedules ?? []).some(schedule => dueSlot(schedule, now) !== null || missedSlot(schedule, now) !== null);
}

export function parseFuture(value: unknown, now: Date): string {
  const parsed = typeof value === 'string' ? parseIso(value.replace('Z', '+00:00')) : null;
  if (!parsed) throw new UserError('Choose a valid publication date and time.');
  if (!parsed.aware || parsed.date <= now) throw new UserError('Publication time must be in the future and include a timezone.');
  return isoUtc(parsed.date);
}

// ---- Missed runs ----
// Keep missed occurrences outside the bounded command log until resolved.
// Mirrors studio/missed.py.

export const runId = async (scheduleId: string, slot: string): Promise<string> =>
  (await sha256Hex(`${scheduleId}:${slot}`)).slice(0, 32);

export async function remember(state: State, schedule: Schedule, slot: string, now: Date): Promise<MissedRun> {
  const records = (state.missed_runs ??= []);
  const key = await runId(schedule.id, slot);
  const existing = records.find(r => r.id === key);
  if (existing) return existing;
  const [day = '', time = ''] = slot.split('@');
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number);
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  // Python's fold=0 picks the earlier instant; a skipped time keeps the pre-change offset.
  const scheduled = zonedTime({ year, month, day: date, hour, minute, second: 0 }, schedule.timezone)
    ?? new Date(Date.UTC(year, month - 1, date, hour, minute));
  const record: MissedRun = { id: key, schedule_id: schedule.id, slot, name: schedule.name, type: schedule.type,
    mode: schedule.mode, timezone: schedule.timezone, scheduled_at: isoUtc(scheduled),
    created_at: isoUtc(now), status: 'missed' };
  records.push(record);
  return record;
}

export async function captureMissed(state: State, now: Date,
  { onlySchedule = null, retiring = false }: { onlySchedule?: Schedule | null; retiring?: boolean } = {}): Promise<void> {
  const schedules = onlySchedule ? [onlySchedule] : state.schedules;
  // Import older receipts before their bounded log can roll over. Store a
  // snapshot, so editing or deleting a recurring rule cannot erase its backlog.
  for (const schedule of schedules) {
    const legacy = new Set<string>(state.operations.filter(op => op.action === 'missed_schedule'
      && op.schedule_id === schedule.id && op.slot).map(op => op.slot as string));
    if (schedule.last_missed_slot) legacy.add(schedule.last_missed_slot);
    for (const slot of [...legacy].sort()) await remember(state, schedule, slot, now);
    if (schedule.last_status === 'failed' && schedule.last_slot
        && !state.drafts.some(d => d.id === schedule.last_draft_id)) {
      const failed = await remember(state, schedule, schedule.last_slot, now);
      if (failed.status !== 'discarded') Object.assign(failed, { status: 'failed', error: schedule.last_error ?? null });
    }
    const startsValue = schedule.starts_at || schedule.created_at;
    const starts = startsValue ? parseIso(startsValue)?.date : null;
    const daysBack = starts ? Math.max(7, Math.floor((+now - +starts) / 86400000) + 2) : 7;
    const slots = recentSlots(schedule, now, daysBack);
    const latestSlot = slots[0]?.[0] ?? null;
    const expired = slots.filter(([slot, target]) => (retiring || +now - +target > LATE_LIMIT || slot !== latestSlot)
      && slot > (schedule.last_slot ?? '') && slot > (schedule.last_missed_slot ?? ''));
    for (const [slot] of [...expired].reverse()) await remember(state, schedule, slot, now);
    const newest = expired[0];
    if (newest) {
      const slot = newest[0];
      Object.assign(schedule, { last_missed_slot: slot, last_missed_at: isoUtc(now) });
      state.operations.unshift({
        id: `missed-${schedule.id}-${slot}`, action: 'missed_schedule', status: 'failed',
        created_at: isoUtc(now), finished_at: isoUtc(now), schedule_id: schedule.id, slot,
        error: `${schedule.name}: ${expired.length} unclaimed run(s) are saved in Needs attention for recovery.`,
      });
      state.operations = state.operations.slice(0, 150);
    }
  }
}

export function findMissed(state: State, key: string): MissedRun {
  const item = (state.missed_runs ?? []).find(r => r.id === key);
  if (!item) throw new UserError('This missed run is not available. Refresh Activity and try again.');
  return item;
}

// ---- Sources ----
// Named Google Drive sources: shared folders the owner adds in Settings, each for one
// post type. Schedules and the composer pick one by id. Mirrors studio/sources.py.

export const SOURCE_LIMIT = 30;
export const SOURCE_NAME_ERROR = 'Give the source a name of 1–100 characters.';
export const LINK_ERROR = 'Paste a Google Drive folder link (https://drive.google.com/drive/folders/…) or a folder ID.';
export const KIND_ERROR = 'Choose whether this source holds photos, videos, or question forms.';
export const SOURCE_LIMIT_ERROR = 'A maximum of 30 sources is supported.';
export const SOURCE_MISSING_ERROR = 'This source no longer exists.';
export const CHOOSE_ERROR = 'Choose a source for this post format.';

const FOLDER_ID = '[A-Za-z0-9_-]{10,200}';
// A folder share link, also the /u/0/ form and with ?usp=sharing or other query text.
const LINK = new RegExp(`^https://drive\\.google\\.com/drive/(?:u/[0-9]{1,2}/)?folders/(${FOLDER_ID})/?(?:[?#][!-~]*)?$`);
const BARE = new RegExp(`^(${FOLDER_ID})$`);
const SOURCE_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** What the source functions read from the state. */
type SourceState = Partial<Pick<State, 'sources' | 'post_types' | 'schedules' | 'connection_settings'>>;

// The three old settings, in the order they become sources.
export const LEGACY: readonly (readonly [SourceKind, string, string])[] = [
  ['image', 'DRIVE_FOLDER_ID', 'Photos'],
  ['video', 'DRIVE_FOLDER_ID_VIDEO', 'Videos'],
  ['question', 'DRIVE_FOLDER_ID_QUESTIONS', 'Questions'],
];

/** The folder ID inside a Drive folder share link, or a bare folder ID. Anything else is refused. */
export function parseDriveFolder(value: unknown): string {
  if (typeof value !== 'string') throw new UserError(LINK_ERROR);
  const text = pyStrip(value);
  const match = text.match(LINK) || text.match(BARE);
  if (!match || !match[1]) throw new UserError(LINK_ERROR);
  return match[1];
}

export const folderLink = (folderId: string): string => `https://drive.google.com/drive/folders/${folderId}`;

export const validSourceId = (value: unknown): value is string => typeof value === 'string' && SOURCE_ID.test(value);

export type ValidSource = Omit<Source, 'id'>;

export function validateSource(value: unknown): ValidSource {
  const name = pyStrip(pyStr(get(value, 'name', '')));
  if (!name || pyLen(name) > 100) throw new UserError(SOURCE_NAME_ERROR);
  const kind = get(value, 'kind', null) as SourceKind;
  if (!TYPES.includes(kind)) throw new UserError(KIND_ERROR);
  const folderId = parseDriveFolder(get(value, 'link', null));
  return { name, kind, folder_id: folderId, link: folderLink(folderId) };
}

/** Sources made from the old DRIVE_FOLDER_ID* settings or environment variables. */
export function seedSources(values: Record<string, unknown> | null | undefined): Source[] {
  const sources: Source[] = [];
  for (const [kind, setting, name] of LEGACY) {
    const raw = pyStrip(String(values?.[setting] ?? ''));
    if (!raw) continue;
    let folderId = raw;
    try { folderId = parseDriveFolder(raw); } catch { /* An old value keeps working as it was. */ }
    sources.push({ id: `drive-${kind}`, name, kind, folder_id: folderId, link: folderLink(folderId) });
  }
  return sources;
}

/** The saved list, or (until one is saved) the sources seeded from the old settings. */
export function sourceList(state: SourceState | null | undefined): Source[] {
  return Array.isArray(state?.sources) ? state.sources : seedSources(state?.connection_settings?.values);
}

/** Save the seeded list once, the first time the owner changes sources. */
export function migrateSources(state: SourceState): Source[] {
  if (!Array.isArray(state.sources)) state.sources = seedSources(state.connection_settings?.values);
  return state.sources;
}

/** The chosen source of this type, else the first source of that type, else null. */
export function resolveSource(sources: Source[], type: SourceKind, sourceId?: string | null): Source | null {
  const ofKind = sources.filter(source => source.kind === type);
  return ofKind.find(source => source.id === sourceId) ?? ofKind[0] ?? null;
}

/**
 * The source a schedule picks from: its own choice, else its post type's source
 * (the first post type of its format for old schedules), else the first of its type.
 */
export function scheduleSourceId(state: SourceState | null | undefined, schedule: Schedule): string | null {
  if (schedule.source_id) return schedule.source_id;
  if (!Array.isArray(state?.post_types)) return null;
  const ofFormat = state.post_types.filter(type => type.format === schedule.type);
  return (ofFormat.find(type => type.id === schedule.post_type_id) ?? ofFormat[0])?.source_id ?? null;
}

/** The schedules that would read from this source, including old ones without source_id. */
export function schedulesUsing(state: SourceState, sourceId: string): Schedule[] {
  const sources = sourceList(state);
  return (state.schedules ?? []).filter(schedule =>
    schedule.type !== 'news' && resolveSource(sources, schedule.type, scheduleSourceId(state, schedule))?.id === sourceId);
}

export const sourceInUseError = (schedules: Pick<Schedule, 'name'>[]): string =>
  `This source is used by: ${schedules.map(s => s.name).join(', ')}. Choose another source for those schedules first.`;

/**
 * The Drive folder a post of this type reads from. null means the old setting
 * (config) is used, because no source list was saved yet.
 */
export function folderFor(state: SourceState, type: SourceKind, sourceId?: string | null): string | null {
  const source = resolveSource(sourceList(state), type, sourceId ?? null);
  if (source) return source.folder_id;
  if (Array.isArray(state.sources)) throw new UserError(CHOOSE_ERROR);
  return null;
}

export interface SourceCommand { id?: string; source_id?: string; source?: unknown }

/** save_source: add or change one source. Returns its id. */
export function saveSource(state: SourceState, command: SourceCommand): string {
  const value = validateSource(command.source ?? {});
  const sources = migrateSources(state);
  const sourceId = command.source_id || command.id;
  if (!validSourceId(sourceId)) throw new UserError(SOURCE_MISSING_ERROR);
  const existing = sources.find(source => source.id === sourceId);
  if (existing) {
    if (existing.kind !== value.kind) {
      const users = schedulesUsing(state, existing.id).filter(s => s.type === existing.kind);
      if (users.length) throw new UserError(sourceInUseError(users));
    }
    Object.assign(existing, value);
  } else {
    if (command.source_id) throw new UserError(SOURCE_MISSING_ERROR);
    if (sources.length >= SOURCE_LIMIT) throw new UserError(SOURCE_LIMIT_ERROR);
    sources.push({ id: sourceId, ...value });
  }
  return sourceId;
}

/** delete_source: refused while a schedule still reads from it. */
export function deleteSource(state: SourceState, command: { source_id?: string }): void {
  const sources = migrateSources(state);
  const item = sources.find(source => source.id === command.source_id);
  if (!item) throw new UserError(SOURCE_MISSING_ERROR);
  const users = schedulesUsing(state, item.id);
  if (users.length) throw new UserError(sourceInUseError(users));
  sources.splice(sources.indexOf(item), 1);
}

// ---- Post types ----
// Post types: owner-defined kinds of post (e.g. "Arabic video", "Simulator posts"),
// each built on one of the four fixed formats (image, video, question, news) with
// its own caption prompt and Google Drive source. Formats stay in code; a post type
// is configuration. Mirrors studio/post_types.py.

export const FORMATS: readonly PostFormat[] = ['image', 'video', 'question', 'news'];
export const TARGETS: readonly Network[] = ['facebook', 'instagram'];
export const POST_TYPE_LIMIT = 30;
export const PROMPT_LIMIT = 8000;
// The post types made from today's setup, one per format, in this order.
export const BUILT_IN: readonly (readonly [PostFormat, string])[] =
  [['image', 'Photo'], ['video', 'Video'], ['question', 'Question'], ['news', 'News']];

export const POST_TYPE_NAME_ERROR = 'Give the post type a name of 1–100 characters.';
export const DUPLICATE_ERROR = 'Another post type already has this name.';
export const FORMAT_ERROR = 'Choose a format: photo, video, question or news.';
export const PROMPT_ERROR = 'The prompt must contain 1–8,000 characters.';
export const POST_TYPE_SOURCE_ERROR = 'Choose a source of the same format as this post type.';
export const NEWS_INSTAGRAM_ERROR = 'News posts share a link, which Instagram cannot post. Add Facebook to publish this post.';
export const INSTAGRAM_CAPTION_ERROR = 'The Instagram caption lines must be text of up to 2,000 characters.';
export const INSTAGRAM_LINES_LIMIT = 2000;
export const POST_TYPE_LIMIT_ERROR = 'A maximum of 30 post types is supported.';
export const POST_TYPE_MISSING_ERROR = 'This post type no longer exists.';
export const FORMAT_CHANGE_ERROR = 'A post type keeps its format. Add a new post type for another format.';
export const REVISION_ERROR = 'This post type changed in another session. Discard your changes to load the saved version before editing again.';

export const validPostTypeId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);

type PostTypeState = Partial<Pick<State, 'post_types' | 'prompts' | 'prompt_revisions' | 'schedules' | 'sources' | 'connection_settings'>>;

/** A post type as checked from the dashboard: prompt, source_id and targets are null when not given. */
export type ValidPostType = Omit<PostType, 'id' | 'revision'>;

/** Check one post type from the dashboard. */
export function validatePostType(value: unknown): ValidPostType {
  const name = pyStrip(pyStr(get(value, 'name', '')));
  if (!name || pyLen(name) > 100) throw new UserError(POST_TYPE_NAME_ERROR);
  const format = get(value, 'format', null) as PostFormat;
  if (!FORMATS.includes(format)) throw new UserError(FORMAT_ERROR);
  let prompt = get(value, 'prompt', null);
  if (prompt !== null && prompt !== undefined) {
    if (typeof prompt !== 'string') throw new UserError(PROMPT_ERROR);
    prompt = pyStrip(prompt);
    if (!prompt || pyLen(prompt as string) > PROMPT_LIMIT) throw new UserError(PROMPT_ERROR);
  } else prompt = null;
  let sourceId = get(value, 'source_id', null);
  if (format === 'news' || sourceId === '' || sourceId === undefined) sourceId = null;
  if (sourceId !== null && !validPostTypeId(sourceId)) throw new UserError(POST_TYPE_SOURCE_ERROR);
  let targets: Network[] | null = null;
  const given = get(value, 'targets', null);
  if (given !== null && given !== undefined) {
    if (!Array.isArray(given) || !given.length || !given.every(t => TARGETS.includes(t as Network))
      || new Set(given).size !== given.length) throw new UserError(TARGETS_ERROR);
    targets = TARGETS.filter(t => given.includes(t));
    if (format === 'news' && targets.includes('instagram') && !targets.includes('facebook'))
      throw new UserError(NEWS_INSTAGRAM_ERROR);
  }
  return { name, format, prompt: prompt as string | null, source_id: sourceId as string | null, targets,
    instagram_caption: validateInstagramCaption(get(value, 'instagram_caption', null)) };
}

/** null (not given or off), or {separate, lines}: extra prompt lines for the Instagram caption. */
export function validateInstagramCaption(value: unknown): InstagramCaption | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new UserError(INSTAGRAM_CAPTION_ERROR);
  const rawLines = get(value, 'lines', '');
  if (typeof rawLines !== 'string' || pyLen(pyStrip(rawLines)) > INSTAGRAM_LINES_LIMIT)
    throw new UserError(INSTAGRAM_CAPTION_ERROR);
  const separate = get(value, 'separate', false);
  if (typeof separate !== 'boolean') throw new UserError(INSTAGRAM_CAPTION_ERROR);
  const lines = pyStrip(rawLines);
  return separate || lines ? { separate, lines } : null;
}

/** The id of the first Drive source holding this format, or null (news has none). */
export function firstSourceId(state: PostTypeState | null | undefined, format: PostFormat): string | null {
  if (format === 'news') return null;
  return sourceList(state).find(source => source.kind === format)?.id ?? null;
}

/** One post type per format, made from today's saved prompts and sources. */
export function seedPostTypes(state: PostTypeState | null | undefined): PostType[] {
  return BUILT_IN.map(([format, name]) => ({
    id: `type-${format}`, name, format,
    prompt: state?.prompts?.[format] || DEFAULT_PROMPTS[format],
    source_id: firstSourceId(state, format), targets: null,
    revision: state?.prompt_revisions?.[format] ?? 0,
  } as PostType));
}

/** The saved list, or (until one is saved) the four made from today's setup. */
export function postTypeList(state: PostTypeState | null | undefined): PostType[] {
  return Array.isArray(state?.post_types) ? state.post_types : seedPostTypes(state);
}

/** Save the seeded list once, the first time the owner changes post types. */
export function migratePostTypes(state: PostTypeState): PostType[] {
  if (!Array.isArray(state.post_types)) state.post_types = seedPostTypes(state);
  return state.post_types;
}

/** The chosen post type of this format, else the first of that format, else null. */
export function resolvePostType(types: PostType[], format: PostFormat, postTypeId?: string | null): PostType | null {
  const ofFormat = types.filter(type => type.format === format);
  return ofFormat.find(type => type.id === postTypeId) ?? ofFormat[0] ?? null;
}

/**
 * The caption prompt for a post of this format and (optional) post type. Falls
 * back to the format's saved prompt, then the built-in one. The automatic rules
 * (accuracy, question choices and links, date, caption style) are added later.
 */
export function postTypePrompt(state: PostTypeState | null | undefined, format: PostFormat, postTypeId: string | null = null): string {
  return resolvePostType(postTypeList(state), format, postTypeId)?.prompt
    || state?.prompts?.[format] || DEFAULT_PROMPTS[format];
}

/** The schedules that would use this post type (they pick by format until they choose one). */
export function schedulesUsingPostType(state: PostTypeState, postTypeId: string): Schedule[] {
  const types = postTypeList(state);
  return (state.schedules ?? []).filter(schedule =>
    resolvePostType(types, schedule.type, schedule.post_type_id ?? null)?.id === postTypeId);
}

export const postTypeInUseError = (schedules: Pick<Schedule, 'name'>[]): string =>
  `This post type is used by: ${schedules.map(s => s.name).join(', ')}. Change or delete those schedules first.`;

export interface PostTypeCommand { id?: string; post_type_id?: string; post_type?: unknown; revision?: unknown }

/** save_post_type: add or change one post type. Returns its id. */
export function savePostType(state: PostTypeState, command: PostTypeCommand): string {
  const given = command.post_type ?? {};
  const value = validatePostType(given);
  const types = migratePostTypes(state);
  const postTypeId = command.post_type_id || command.id;
  if (!validPostTypeId(postTypeId)) throw new UserError(POST_TYPE_MISSING_ERROR);
  const lower = value.name.toLowerCase();
  if (types.some(type => type.id !== postTypeId && String(type.name).toLowerCase() === lower))
    throw new UserError(DUPLICATE_ERROR);
  if (value.source_id !== null && sourceList(state).find(s => s.id === value.source_id)?.kind !== value.format)
    throw new UserError(POST_TYPE_SOURCE_ERROR);
  const sourceId = value.source_id ?? firstSourceId(state, value.format);
  const existing = types.find(type => type.id === postTypeId);
  if (existing) {
    if (existing.format !== value.format) throw new UserError(FORMAT_CHANGE_ERROR);
    if (!isInt(command.revision) || command.revision !== (existing.revision ?? 0)) throw new UserError(REVISION_ERROR);
    Object.assign(existing, { name: value.name, prompt: value.prompt ?? existing.prompt, source_id: sourceId,
      revision: (existing.revision ?? 0) + 1 });
    if (Object.hasOwn(given, 'targets')) existing.targets = value.targets;
    if (Object.hasOwn(given, 'instagram_caption')) existing.instagram_caption = value.instagram_caption;
  } else {
    if (command.post_type_id) throw new UserError(POST_TYPE_MISSING_ERROR);
    if (types.length >= POST_TYPE_LIMIT) throw new UserError(POST_TYPE_LIMIT_ERROR);
    // A new post type starts with a copy of its format's built-in prompt, so it is never empty.
    types.push({ id: postTypeId, name: value.name, format: value.format,
      prompt: value.prompt ?? DEFAULT_PROMPTS[value.format], source_id: sourceId, targets: value.targets,
      instagram_caption: value.instagram_caption, revision: 0 });
  }
  return postTypeId;
}

/** delete_post_type: refused while a schedule still uses it. */
export function deletePostType(state: PostTypeState, command: { post_type_id?: string }): void {
  const types = migratePostTypes(state);
  const item = types.find(type => type.id === command.post_type_id);
  if (!item) throw new UserError(POST_TYPE_MISSING_ERROR);
  const users = schedulesUsingPostType(state, item.id);
  if (users.length) throw new UserError(postTypeInUseError(users));
  types.splice(types.indexOf(item), 1);
}

/** After save_prompt for a format: keep the first post type of that format in step. */
export function syncFormatPrompt(state: PostTypeState, format: PostFormat, prompt: string): void {
  if (!Array.isArray(state.post_types)) return;
  const type = resolvePostType(state.post_types, format, null);
  if (type) Object.assign(type, { prompt, revision: (type.revision ?? 0) + 1 });
}
