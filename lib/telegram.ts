// The Telegram bot (port of gateway/telegram.js). The owner sends a photo or video, chats with the AI
// about the caption, and approves the post with a button. The bot can also do what the studio website
// does with posts and schedules: list, edit, reschedule, publish, delete, generate, and manage recurring
// schedules. The AI runs here so replies take seconds; an approved change runs as the usual studio
// command. Setup: README.md, "Telegram bot".
//
// Nothing changes in the studio without an Approve tap. The bot answers only the Telegram accounts
// that are allowed, in private chats.
import { createHash, randomUUID, createDecipheriv } from 'node:crypto';
import { UPLOAD_CHUNK, parseJson, uploadManifest, HttpError } from './auth.ts';
import { canDiscard, validateCommand } from './state.ts';
import { type Env } from './secrets.ts';
import { ACCURACY, CAPTION_STYLES, openaiBaseUrl } from './openai.ts';
import { postTypePrompt, TYPES, wallClock, zonedTime } from './schedule.ts';
import { readLimited, parseIso } from './util.ts';

type Json = Record<string, any>;

const ZONE = 'Asia/Jerusalem';
const MAX_DOWNLOAD = 20 * 1024 * 1024; // Telegram's download limit for bots.
const LIMITS: Record<string, number> = { image: 10 * 1024 * 1024, video: 50 * 1024 * 1024 };
const VISION_LIMIT = 5 * 1024 * 1024;
const HISTORY = 20;
const PROPOSAL_MS = 24 * 60 * 60 * 1000;
const FORMATS: Record<string, [string, string[]]> = { 'image/jpeg': ['image', ['jpg', 'jpeg']], 'image/png': ['image', ['png']],
  'image/webp': ['image', ['webp']], 'video/mp4': ['video', ['mp4']], 'video/quicktime': ['video', ['mov']] };
const SKIP = Symbol('skip');
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const EDITABLE = ['draft', 'scheduled', 'failed'];
const STYLES = CAPTION_STYLES as unknown as Record<string, { label: string }>;

const TEXT: Record<string, Json> = {
  en: {
    private: (id: unknown) => `This bot is private. Your Telegram user ID is ${id}. Ask the studio owner to add it.`,
    welcome: 'Hi! Send me a photo or video, with a few words about it if you like, and I will write a post for Facebook, Instagram or both. '
      + 'You can also ask what is scheduled, change or reschedule a post, publish it now, create a draft from your Drive or the news, '
      + 'and manage your recurring schedules. Nothing changes until you tap Approve.',
    reset: 'Started a new conversation.',
    paused: 'The bot is paused. It can be turned back on in Alfred Studio → Settings → Telegram bot.',
    tooLarge: 'This file is too large. Telegram lets bots download files up to 20 MB, and the studio accepts photos up to 10 MB. '
      + 'Upload larger videos in Alfred Studio.',
    unsupported: 'Send a JPG, PNG or WebP photo, or an MP4 or MOV video.',
    album: 'I use one photo or video per post, so I kept the first one.',
    failed: 'Sorry, something went wrong. Please try again.',
    ai: 'I could not reach the AI right now. Please try again in a minute.',
    approve: 'Approve', cancel: 'Cancel',
    now: 'Publish now', draft: 'Save as a draft in Alfred Studio', at: (time: string) => `Schedule for ${time}`,
    toDraft: 'Unschedule it and move it back to your drafts', moveTo: (time: string) => `New time: ${time}`,
    stays: (time: string) => `It stays scheduled for ${time}.`,
    edit: 'Change this post?', newMedia: 'Replace its photo or video with the one you sent', newCaption: 'New caption:',
    remove: 'Delete this post? It is removed from your drafts, and a scheduled time is cancelled.',
    discard: (live: boolean) => `Discard this post? This only removes it from the studio. It does not delete anything already on Facebook or Instagram.${live ? ' It may already be live, so check your pages first.' : ''}`,
    discardRun: (name: string) => `Discard the missed run "${name}"? This only removes it from the studio. Nothing is posted.`,
    generate: (format: string, style: string) => `Create a new ${format} draft${style ? ` in a ${style} style` : ''}? Alfred picks the source and writes the caption. It is saved as a draft for you to review.`,
    newSchedule: 'Create this recurring schedule?', changeSchedule: (name: string) => `Change the schedule "${name}"?`,
    scheduleLines: (s: Json) => [`Name: ${s.name}`, `Format: ${s.format}`, `Days: ${s.days}`, `Time: ${s.time} (${s.timezone})`,
      `When it runs: ${s.mode === 'publish' ? 'generate and publish automatically, without review' : 'prepare a draft for you to review'}`],
    pause: (name: string) => `Pause the schedule "${name}"? It creates no posts until you resume it.`,
    resume: (name: string) => `Resume the schedule "${name}"?`,
    removeSchedule: (name: string) => `Delete the schedule "${name}"? Future runs stop. Posts it already created stay.`,
    recover: (name: string, time: string) => `Prepare the missed post from "${name}" (${time})? It is saved as a draft for you to review.`,
    runDue: 'Run the schedule check now? Due posts set to publish are sent to their networks; other due tasks prepare drafts.',
    targets: (list: string[]) => `Post to: ${list.map(n => n === 'instagram' ? 'Instagram' : 'Facebook').join(' and ')}`,
    linkSkip: 'Instagram is skipped for news: it cannot post links.',
    formats: { image: 'photo', video: 'video', question: 'question', news: 'news' },
    days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    styles: Object.fromEntries(Object.entries(STYLES).map(([key, style]) => [key, style.label.toLowerCase()])),
    stale: 'This suggestion is no longer available.',
    working: 'Approved. I will let you know when it is done.',
    cancelled: 'Cancelled. Nothing was changed.',
    trimmed: '(Shortened here. The full caption will be saved.)',
  },
  he: {
    private: (id: unknown) => `הבוט הזה פרטי. מזהה המשתמש שלך בטלגרם הוא ${id}. בקשו מבעל הסטודיו להוסיף אותו.`,
    welcome: 'שלום! שלחו לי תמונה או סרטון, אפשר עם כמה מילים עליו, ואכתוב פוסט לפייסבוק, לאינסטגרם או לשניהם. '
      + 'אפשר גם לשאול מה מתוזמן, לשנות פוסט או את המועד שלו, לפרסם עכשיו, ליצור טיוטה מהדרייב או מהחדשות '
      + 'ולנהל את התזמונים הקבועים. שום דבר לא משתנה עד שתלחצו על "אישור".',
    reset: 'התחלנו שיחה חדשה.',
    paused: 'הבוט מושהה. אפשר להפעיל אותו מחדש ב-Alfred Studio ← הגדרות ← בוט טלגרם.',
    tooLarge: 'הקובץ גדול מדי. טלגרם מאפשר לבוטים להוריד קבצים עד 20MB, והסטודיו מקבל תמונות עד 10MB. '
      + 'סרטונים גדולים יותר אפשר להעלות דרך Alfred Studio.',
    unsupported: 'שלחו תמונה מסוג JPG, PNG או WebP, או סרטון MP4 או MOV.',
    album: 'אני משתמש בתמונה או בסרטון אחד לכל פוסט, לכן שמרתי את הראשון.',
    failed: 'מצטער, משהו השתבש. נסו שוב.',
    ai: 'לא הצלחתי להגיע ל-AI כרגע. נסו שוב בעוד דקה.',
    approve: 'אישור', cancel: 'ביטול',
    now: 'פרסום עכשיו', draft: 'שמירה כטיוטה ב-Alfred Studio', at: (time: string) => `תזמון ל-${time}`,
    toDraft: 'ביטול התזמון והחזרה לטיוטות', moveTo: (time: string) => `מועד חדש: ${time}`,
    stays: (time: string) => `הפוסט נשאר מתוזמן ל-${time}.`,
    edit: 'לשנות את הפוסט הזה?', newMedia: 'החלפת התמונה או הסרטון במה ששלחתם', newCaption: 'כיתוב חדש:',
    remove: 'למחוק את הפוסט הזה? הוא יוסר מהטיוטות, ותזמון שלו יבוטל.',
    discard: (live: boolean) => `להסיר את הפוסט הזה? הפעולה רק מסירה אותו מהסטודיו. היא לא מוחקת דבר שכבר נמצא בפייסבוק או באינסטגרם.${live ? ' ייתכן שהוא כבר פורסם, לכן בדקו קודם בדפים שלכם.' : ''}`,
    discardRun: (name: string) => `להסיר את ההרצה שהוחמצה "${name}"? הפעולה רק מסירה אותה מהסטודיו. דבר לא יפורסם.`,
    generate: (format: string, style: string) => `ליצור טיוטה חדשה של ${format}${style ? ` בסגנון ${style}` : ''}? אלפרד יבחר את המקור ויכתוב את הכיתוב. היא תישמר כטיוטה לבדיקה שלכם.`,
    newSchedule: 'ליצור את התזמון הקבוע הזה?', changeSchedule: (name: string) => `לשנות את התזמון "${name}"?`,
    scheduleLines: (s: Json) => [`שם: ${s.name}`, `סוג: ${s.format}`, `ימים: ${s.days}`, `שעה: ${s.time} (${s.timezone})`,
      `כשמגיע הזמן: ${s.mode === 'publish' ? 'יצירה ופרסום אוטומטי, בלי בדיקה' : 'הכנת טיוטה לבדיקה שלכם'}`],
    pause: (name: string) => `להשהות את התזמון "${name}"? הוא לא ייצור פוסטים עד שתפעילו אותו מחדש.`,
    resume: (name: string) => `להפעיל מחדש את התזמון "${name}"?`,
    removeSchedule: (name: string) => `למחוק את התזמון "${name}"? ההרצות הבאות ייעצרו. פוסטים שכבר נוצרו יישארו.`,
    recover: (name: string, time: string) => `להכין את הפוסט שהוחמץ מ"${name}" (${time})? הוא יישמר כטיוטה לבדיקה שלכם.`,
    runDue: 'להריץ עכשיו את בדיקת התזמונים? פוסטים שהגיע זמנם ומוגדרים לפרסום יישלחו לרשתות שלהם; משימות אחרות יכינו טיוטות.',
    targets: (list: string[]) => `פרסום ב: ${list.map(n => n === 'instagram' ? 'אינסטגרם' : 'פייסבוק').join(' ו')}`,
    linkSkip: 'בחדשות מדלגים על אינסטגרם: אי אפשר לפרסם בו קישורים.',
    formats: { image: 'תמונה', video: 'סרטון', question: 'שאלה', news: 'חדשות' },
    days: ['שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת', 'ראשון'],
    styles: { default: 'השמור', neutral: 'ניטרלי', funny: 'מצחיק', friendly: 'ידידותי', professional: 'מקצועי', educational: 'לימודי',
      motivational: 'מעורר מוטיבציה', storytelling: 'סיפורי', promotional: 'שיווקי' },
    stale: 'ההצעה הזו כבר לא זמינה.',
    working: 'אושר. אעדכן כשזה יסתיים.',
    cancelled: 'בוטל. שום דבר לא השתנה.',
    trimmed: '(קוצר כאן. הכיתוב המלא יישמר.)',
  },
};

/** A problem the owner can fix; its message key is sent to the chat. */
class Notice extends Error {
  key: string;
  constructor(key: string) { super(key); this.key = key; }
}

const tool = (name: string, description: string, properties: Json = {}, required: string[] = []): Json => ({ type: 'function',
  function: { name, description, parameters: { type: 'object', additionalProperties: false, required, properties } } });
const WHEN = 'An Israel local time as YYYY-MM-DDTHH:MM to schedule it, "now" to publish immediately, or "draft"';
const NETWORKS = ['facebook', 'instagram'];
const IG_CAPTION = 2200; // Instagram's caption limit.
const TARGETS_FIELD: Json = { type: 'array', items: { type: 'string', enum: NETWORKS },
  description: 'Where to post: facebook, instagram or both. Leave it out when the owner did not say (Facebook only).' };
const TOOLS: Json[] = [
  tool('propose_post', 'Show the owner a caption for the photo or video they sent, with Approve and Cancel buttons. '
    + 'Call it again with the full new caption to make changes.', {
    caption: { type: 'string', description: 'The complete caption.' },
    when: { type: 'string', description: `${WHEN} to save it in Alfred Studio.` },
    targets: TARGETS_FIELD }, ['caption', 'when']),
  tool('list_posts', 'List saved posts. "open" (the default) is drafts, scheduled posts and posts that need attention.', {
    filter: { type: 'string', enum: ['open', 'scheduled', 'drafts', 'attention', 'published', 'all'],
      description: '"attention" also lists missed schedule runs.' } }),
  tool('get_post', 'Show one post in full, including its whole caption.', { post_id: { type: 'string' } }, ['post_id']),
  tool('propose_edit', 'Ask the owner to approve changes to a saved post. Send only what changes.', {
    post_id: { type: 'string' },
    caption: { type: 'string', description: 'The complete new caption.' },
    when: { type: 'string', description: `${WHEN} to unschedule it and move it back to the drafts.` },
    replace_media: { type: 'boolean', description: 'Use the photo or video the owner sent in this chat instead of the current one.' },
    targets: { ...TARGETS_FIELD, description: 'The new networks for the post: facebook, instagram or both. Leave it out to keep them.' } },
    ['post_id']),
  tool('propose_delete', 'Ask the owner to approve deleting a post that is not published yet.', { post_id: { type: 'string' } }, ['post_id']),
  tool('propose_discard', 'Ask the owner to approve discarding a post that needs attention (failed, unclear, processing, partly published, stuck) '
    + 'or a missed schedule run (missed_id from list_posts with filter "attention"). It only removes it from the studio; nothing on Facebook or Instagram is deleted.', {
    post_id: { type: 'string' }, missed_id: { type: 'string' } }),
  tool('propose_generate', 'Ask the owner to approve creating a new draft, like the studio\'s Create page: '
    + 'a photo or video from the Drive folder, a question from Google Forms, or a recent news story.', {
    format: { type: 'string', enum: [...TYPES, 'news'] },
    style: { type: 'string', enum: Object.keys(STYLES), description: 'Caption tone. "default" uses the saved writing instructions.' } },
    ['format']),
  tool('list_schedules', 'List the recurring schedules, with their next run.'),
  tool('propose_schedule', 'Ask the owner to approve a new recurring schedule, or changes to one (with schedule_id; send only what changes).', {
    schedule_id: { type: 'string' },
    name: { type: 'string' },
    format: { type: 'string', enum: TYPES },
    days: { type: 'array', items: { type: 'string', enum: DAYS } },
    time: { type: 'string', description: 'HH:MM, 24-hour, in the schedule\'s time zone (Israel time for a new schedule).' },
    mode: { type: 'string', enum: ['draft', 'publish'], description: '"draft" prepares a draft to review; "publish" posts without review.' },
    targets: { ...TARGETS_FIELD, description: 'Where its posts go: facebook, instagram or both. Leave it out to keep them (Facebook only for a new schedule).' } }),
  tool('propose_schedule_switch', 'Ask the owner to approve pausing (on=false) or resuming (on=true) a schedule.', {
    schedule_id: { type: 'string' }, on: { type: 'boolean' } }, ['schedule_id', 'on']),
  tool('propose_delete_schedule', 'Ask the owner to approve deleting a recurring schedule.', { schedule_id: { type: 'string' } }, ['schedule_id']),
  tool('propose_missed', 'Ask the owner to approve preparing the post for a missed schedule run (from list_posts with filter "attention").', {
    missed_id: { type: 'string' } }, ['missed_id']),
  tool('propose_run_due', 'Ask the owner to approve running the schedule check now, for posts and schedules that are due.'),
];

/** Everything the bot needs from the server. FileStore fits `store`. */
export interface BotStore extends SettingsStore {
  read(): Promise<{ state: Json }>;
  writeUpload(file: string, bytes: Uint8Array): Promise<unknown>;
}

export interface BotDeps {
  /** The server's environment (TELEGRAM_*, saved keys). Read again for every update. */
  env: () => Env;
  store: BotStore;
  /** Start an approved command. Must not wait for it to finish. */
  dispatch: (command: Json) => void | Promise<void>;
  fetchFn?: typeof fetch;
  now?: () => Date;
  log?: (...text: unknown[]) => void;
}

/** One update's working context. */
interface Ctx {
  deps: BotDeps;
  token: string;
  openaiKey: string;
  openaiBase: string;
  model: string;
  chatId: number;
  lang: string;
  t: Json;
  fetch: typeof fetch;
  now: () => Date;
}

function sameSecret(value: unknown, expected: string): boolean {
  const a = createHash('sha256').update(String(value ?? '')).digest();
  const b = createHash('sha256').update(expected).digest();
  return a.equals(b);
}

const formatTime = (date: Date, lang: string): string => new Intl.DateTimeFormat(lang === 'he' ? 'he-IL' : 'en-GB', { timeZone: ZONE,
  weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);

// The bot token is part of every Telegram URL: errors never include the URL or response.
async function telegram(ctx: Ctx, method: string, params: Json): Promise<any> {
  let response: Response;
  try {
    response = await ctx.fetch(`https://api.telegram.org/bot${ctx.token}/${method}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params), signal: AbortSignal.timeout(20000) });
  } catch { throw new Error(`Telegram ${method} failed.`); }
  const value = await response.json().catch(() => null) as Json | null;
  if (!response.ok || !value?.ok) throw new Error(`Telegram ${method} failed (${response.status}).`);
  return value.result;
}
const send = (ctx: Ctx, chatId: number, text: string, extra: Json = {}): Promise<any> =>
  telegram(ctx, 'sendMessage', { chat_id: chatId, text, ...extra });
const typing = (ctx: Ctx, action = 'typing'): Promise<unknown> =>
  telegram(ctx, 'sendChatAction', { chat_id: ctx.chatId, action }).catch(() => {});

async function download(ctx: Ctx, fileId: string, limit: number): Promise<Uint8Array> {
  const file = await telegram(ctx, 'getFile', { file_id: fileId });
  if (!file?.file_path || (file.file_size ?? 0) > limit) throw new Notice('tooLarge');
  let response: Response;
  try {
    response = await ctx.fetch(`https://api.telegram.org/file/bot${ctx.token}/${file.file_path}`, { signal: AbortSignal.timeout(120000) });
  } catch { throw new Error('Telegram download failed.'); }
  if (!response.ok) throw new Error(`Telegram download failed (${response.status}).`);
  try { return await readLimited(response, limit, 'tooLarge'); }
  catch (error) { throw (error as Error)?.message === 'tooLarge' ? new Notice('tooLarge') : error; }
}

/** The photo or video in a message, its studio file name, and a small still image for the AI. */
function mediaOf(message: Json): Json | null {
  if (message.photo?.length) {
    const sizes = [...message.photo as Json[]].sort((a, b) => a.width * a.height - b.width * b.height);
    const vision = (sizes.filter(s => Math.max(s.width, s.height) <= 1280).at(-1) ?? sizes[0]) as Json;
    return { type: 'image', mime: 'image/jpeg', name: 'telegram-photo.jpg', file: sizes.at(-1),
      vision: { file_id: vision.file_id, mime: 'image/jpeg' } };
  }
  const item = message.video ?? message.document;
  if (!item) return null;
  const format = FORMATS[item.mime_type];
  if (!format) return { unsupported: true };
  const [type, extensions] = format;
  let name = String(item.file_name ?? '').replace(/[\x00-\x1f/\\]/g, '_').slice(-180);
  if (!extensions.includes(String(name.split('.').at(-1)).toLowerCase())) name = `telegram-${type === 'image' ? 'photo' : 'video'}.${extensions[0]}`;
  const thumb = item.thumbnail ?? item.thumb;
  const vision = thumb ? { file_id: thumb.file_id, mime: 'image/jpeg' }
    : type === 'image' && (item.file_size ?? Infinity) <= VISION_LIMIT ? { file_id: item.file_id, mime: item.mime_type } : null;
  return { type, mime: item.mime_type, name, file: item, vision };
}

/** Store the file exactly like a dashboard upload, so the studio checks and publishes it the same way. */
async function saveUpload(ctx: Ctx, media: Json): Promise<string> {
  const limit = Math.min(MAX_DOWNLOAD, LIMITS[media.type] as number);
  if ((media.file.file_size ?? 0) > limit) throw new Notice('tooLarge');
  const bytes = await download(ctx, media.file.file_id, limit);
  const id = randomUUID();
  const parts = Math.ceil(bytes.length / UPLOAD_CHUNK);
  const manifest = uploadManifest({ name: media.name, type: media.type, mime: media.mime, size: bytes.length, parts,
    sha256: createHash('sha256').update(bytes).digest('hex') }, id);
  const store = ctx.deps.store;
  for (let i = 0; i < parts; i++)
    await store.writeUpload(`uploads/${id}/part-${String(i).padStart(2, '0')}.bin`, bytes.subarray(i * UPLOAD_CHUNK, (i + 1) * UPLOAD_CHUNK));
  await store.writeUpload(`uploads/${id}/manifest.json`, Buffer.from(JSON.stringify(manifest)));
  return id;
}

// One small conversation file per chat, next to state.json. Writes use compare-and-swap.
const chatPath = (chatId: number): string => `telegram/chat-${chatId}.json`;
const emptyChat = (): Json => ({ version: 1, updates: [], messages: [], upload: null, pending: null });

async function readChat(ctx: Ctx): Promise<Json> {
  const file = await ctx.deps.store.readText(chatPath(ctx.chatId));
  return file ? JSON.parse(file.text) : emptyChat();
}

async function changeChat<T>(ctx: Ctx, mutate: (chat: Json) => T | typeof SKIP): Promise<T | typeof SKIP> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const file = await ctx.deps.store.readText(chatPath(ctx.chatId));
    const chat: Json = file ? JSON.parse(file.text) : emptyChat();
    const result = mutate(chat);
    if (result === SKIP) return SKIP;
    if (await ctx.deps.store.writeText(chatPath(ctx.chatId), JSON.stringify(chat), file?.sha)) return result;
  }
  throw new Error('The Telegram conversation is busy.');
}

async function readState(ctx: Ctx): Promise<Json> {
  const { state } = await ctx.deps.store.read();
  return { ...state, drafts: state?.drafts ?? [] };
}

function localTime(value: unknown): Date | null {
  const match = String(value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  return zonedTime({ year, month, day, hour, minute, second: 0 }, ZONE);
}

function systemPrompt(chat: Json, state: Json, now: Date): string {
  const w = wallClock(now, ZONE);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, weekday: 'long' }).format(now);
  const upload = chat.upload;
  const pending = chat.pending;
  const type = upload?.type ?? 'image';
  return [
    'You are the assistant of Alfred Studio, which publishes posts to the Facebook page and the Instagram account of a driving school. '
      + 'You chat with the page owner on Telegram. You can do everything the studio website does with posts and schedules.',
    'Posts:',
    '- When the owner sends a photo or video, write a caption for it with the writing instructions below, then call propose_post. '
      + 'If they did not say when to post, use when="draft" and add one short sentence saying they can ask you to schedule it or post it now.',
    '- Networks: a post goes to Facebook, Instagram or both (the targets field). If the owner did not say where, leave targets out '
      + '(Facebook only) and ask in your short sentence: "Facebook, Instagram or both?". When they answer, propose again with targets.',
    '- Instagram cannot post links: news posts skip Instagram, and a news post cannot go to Instagram only. '
      + `Instagram captions can have at most ${IG_CAPTION.toLocaleString('en-US')} characters: for Instagram, keep the caption shorter, or post to Facebook only.`,
    '- For changes to that caption before it is approved, call propose_post again with the full new caption.',
    '- list_posts and get_post show saved posts. propose_edit changes a saved post: its caption, its time '
      + '(a new time, "now" to publish it, "draft" to unschedule it), or its photo or video (replace_media, with the one the owner sent here).',
    '- propose_delete deletes a post. propose_discard removes a post or missed run that needs attention from the studio (nothing on Facebook or Instagram is deleted). propose_generate creates a new draft from the Drive folder, Google Forms or the news.',
    '- When the owner refers to a post ("the previous post", "Monday\'s post"), look it up with list_posts. '
      + 'If more than one post could match, ask which one. Never guess an id.',
    'Schedules (recurring times when Alfred creates or publishes a post by itself):',
    '- list_schedules shows them with their next run. propose_schedule creates or changes one, '
      + 'propose_schedule_switch pauses or resumes one, propose_delete_schedule deletes one.',
    '- list_posts with filter "attention" shows posts that failed or are overdue, and missed schedule runs. '
      + 'propose_missed prepares the post for a missed run. propose_run_due runs the schedule check now.',
    'Rules:',
    '- Every change waits for the owner to tap Approve, and only one change can wait at a time. '
      + 'Never say that something was published, scheduled, changed or deleted; say it is ready to approve.',
    '- After a propose_ tool the details and buttons are shown automatically. Do not repeat them; reply with at most one short sentence, or nothing.',
    '- If a tool returns an error, fix the request or ask the owner.',
    '- Post statuses: draft, scheduled, overdue (its time passed but it was not published), failed (needs attention), '
      + 'uncertain (Facebook or Instagram did not confirm: the owner should check the page before anything else), published. '
      + 'get_post also shows the Instagram result: its link, a problem, or that it was skipped.',
    '- Times are in Israel time. Reply in the owner\'s language, briefly and in plain words.',
    '- Base a caption on what you can see and what the owner wrote. For a video you see only one still frame: '
      + 'do not describe what happens in the video or what is said in it.',
    '- To write a new post from a photo or video, ask the owner to send one first.',
    `Now: ${weekday}, ${w.year}-${pad(w.month)}-${pad(w.day)} ${pad(w.hour)}:${pad(w.minute)} (Israel time).`,
    `Photo or video sent in this chat: ${upload ? `${upload.type === 'video' ? 'a video' : 'a photo'}`
      + `${upload.description ? `; the owner wrote: ${upload.description}` : ''}${upload.vision ? '' : ' (you cannot see it)'}` : 'none'}.`,
    `Waiting for approval: ${pending?.command ? proposalText(pending, 'en') : 'nothing'}.`,
    '',
    'Writing instructions for captions (saved by the owner):',
    postTypePrompt(state as any, type) + ACCURACY,
  ].join('\n');
}

const localTimeText = (value: unknown): string | null => value ? formatTime(new Date(value as string), 'en') : null;
const ageMs = (now: Date, value: unknown): number => now.getTime() - new Date(value as string).getTime();

/** A post as the AI sees it in a list. */
function postSummary(draft: Json, schedules: Json[], now: Date): Json {
  const overdue = draft.status === 'scheduled' && ageMs(now, draft.scheduled_at) > 30 * 60 * 1000;
  return { id: draft.id, format: draft.type, status: overdue ? 'overdue' : draft.status,
    ...(draft.scheduled_at ? { scheduled_for: localTimeText(draft.scheduled_at) } : {}),
    ...(draft.published_at ? { published: localTimeText(draft.published_at) } : {}),
    created: localTimeText(draft.created_at), media: draft.source?.name ?? null,
    ...(draft.schedule_id ? { from_schedule: schedules.find(s => s.id === draft.schedule_id)?.name ?? 'a deleted schedule' } : {}),
    ...(draft.error ? { problem: draft.error } : {}), caption: String(draft.text ?? '').slice(0, 200) };
}

function nextRun(schedule: Json, now: Date): Date | null {
  if (!schedule.enabled) return null;
  const today = wallClock(now, schedule.timezone);
  const [hour, minute] = String(schedule.time).split(':').map(Number) as [number, number];
  for (let i = 0; i < 8; i++) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + i));
    if (!schedule.days.includes((day.getUTCDay() + 6) % 7)) continue;
    const at = zonedTime({ year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(), hour, minute, second: 0 }, schedule.timezone);
    if (at && at > now) return at;
  }
  return null;
}

/** A future Israel time, "now" or "draft"; anything else is an error message for the AI. */
function parseWhen(value: unknown, now: Date): { when?: string; error?: string } {
  if (value === 'now' || value === 'draft') return { when: value };
  const date = localTime(value);
  if (!date) return { error: 'Use "now", "draft", or an Israel local time like 2026-10-18T18:00.' };
  if (date.getTime() < now.getTime() + 2 * 60 * 1000) return { error: 'That time has passed. Ask the owner for a future time.' };
  return { when: date.toISOString() };
}

const caption = (value: unknown): string | null => {
  const text = String(value ?? '').trim();
  return text && text.length <= 12000 ? text : null;
};

/** The networks a post or schedule goes to; older ones without the field mean Facebook. */
const draftTargets = (item: Json | null | undefined): string[] => Array.isArray(item?.targets) && item.targets.length ? item.targets : ['facebook'];
const sameList = (a: string[], b: string[]): boolean => a.join() === b.join();

/** The networks the AI asked for, in a fixed order; no targets when it did not say. */
function parseTargets(value: unknown): { targets?: string[]; error?: string } {
  if (value === undefined || value === null) return {};
  const list = Array.isArray(value) ? value.map(v => String(v).toLowerCase()) : [];
  if (!list.length || list.some(v => !NETWORKS.includes(v))) return { error: 'Targets must be facebook, instagram or both.' };
  return { targets: NETWORKS.filter(n => list.includes(n)) };
}

/** What Instagram cannot take, as an error message for the AI. */
function instagramProblem(type: string, targets: string[], text: string): string | null {
  if (!targets.includes('instagram')) return null;
  if (type === 'news') return targets.includes('facebook') ? null
    : 'News posts share a link, which Instagram cannot post. Add facebook to the targets, or post to Facebook only.';
  if (text.length > IG_CAPTION) return `The caption has ${text.length} characters, but Instagram allows at most 2,200. `
    + 'Shorten it, or post to Facebook only.';
  return null;
}

/** The Instagram result of a post, as the AI sees it. */
function instagramResult(draft: Json): Json {
  const ig = draft.instagram;
  if (!ig || typeof ig !== 'object') return draft.type === 'news' && draftTargets(draft).includes('instagram')
    ? { instagram: 'will be skipped: news posts are links, which Instagram cannot post' } : {};
  if (ig.status === 'skipped') return { instagram: ig.reason === 'link' ? 'skipped: link post (Instagram cannot post links)'
    : 'skipped: Facebook did not confirm the post, so Instagram was not tried' };
  return { instagram: ig.status, ...(ig.url ? { instagram_url: ig.url } : {}), ...(ig.error ? { instagram_problem: ig.error } : {}) };
}

interface Toolbox { proposal: Json | null; run(name: string, args: unknown): Json }

/**
 * The AI's tools. Lists answer straight away; a propose_ tool only remembers one
 * proposal, with the exact studio command it runs, shown after the AI's reply.
 */
function tools(chat: Json, state: Json, now: Date): Toolbox {
  const drafts: Json[] = state.drafts.filter((d: Json) => !['deleted', 'discarded'].includes(d.status));
  const schedules: Json[] = state.schedules ?? [];
  const result: Toolbox = { proposal: null, run: () => ({}) };
  const expires_at = new Date(now.getTime() + PROPOSAL_MS).toISOString();
  const post = (id: unknown): Json | undefined => drafts.find(d => d.id === id);
  const schedule = (id: unknown): Json | undefined => schedules.find(s => s.id === id);
  const propose = (proposal: Json): Json => {
    result.proposal = { id: randomUUID(), expires_at, ...proposal };
    return { shown_to_owner: true, note: 'The details and Approve/Cancel buttons are shown automatically. Do not repeat them.' };
  };
  const notChangeable = (draft: Json | undefined): string | null => !draft ? 'There is no post with this id. Call list_posts first.'
    : !EDITABLE.includes(draft.status) ? `This post is ${draft.status} and can no longer be changed.` : null;

  const run: Record<string, (args: Json) => Json> = {
    list_posts({ filter = 'open' }) {
      const attention = (d: Json): boolean => canDiscard(d, now)
        || (d.status === 'scheduled' && ageMs(now, d.scheduled_at) > 30 * 60 * 1000);
      const matches: Record<string, (d: Json) => boolean> = { open: d => EDITABLE.includes(d.status) || d.status === 'uncertain',
        scheduled: d => d.status === 'scheduled', drafts: d => d.status === 'draft', attention,
        published: d => ['published', 'processing'].includes(d.status), all: () => true };
      const match = Object.hasOwn(matches, filter) ? matches[filter] : undefined;
      if (!match) return { error: 'Unknown filter.' };
      const time = (d: Json): string => d.status === 'scheduled' ? d.scheduled_at : d.published_at || d.created_at || '';
      const posts = drafts.filter(match).sort((a, b) => a.status === 'scheduled' && b.status === 'scheduled'
        ? String(a.scheduled_at).localeCompare(String(b.scheduled_at)) : String(time(b)).localeCompare(String(time(a))));
      const missed = ['attention', 'all'].includes(filter) ? ((state.missed_runs ?? []) as Json[])
        .filter(r => r.id && ['missed', 'failed'].includes(r.status) && !drafts.some(d => d.id === (r.draft_id || r.id)))
        .map(r => ({ missed_id: r.id, schedule: r.name, format: r.type, time: localTimeText(r.scheduled_at), status: r.status,
          ...(r.error ? { problem: r.error } : {}) })) : [];
      return { posts: posts.slice(0, 25).map(d => postSummary(d, schedules, now)), total: posts.length,
        ...(missed.length ? { missed_runs: missed.slice(0, 20) } : {}) };
    },
    get_post({ post_id }) {
      const draft = post(post_id);
      if (!draft) return { error: 'There is no post with this id. Call list_posts first.' };
      return { ...postSummary(draft, schedules, now), caption: String(draft.text ?? '').slice(0, 4000),
        ...(draft.source?.description ? { media_description: draft.source.description } : {}),
        posts_to: draftTargets(draft), ...(draft.facebook_url ? { facebook_url: draft.facebook_url } : {}), ...instagramResult(draft),
        can_change: EDITABLE.includes(draft.status) };
    },
    propose_post(args) {
      if (!chat.upload) return { error: 'There is no photo or video yet. Ask the owner to send one.' };
      const text = caption(args.caption);
      if (!text) return { error: 'The caption must contain 1–12,000 characters.' };
      const { when, error } = args.when === 'draft' ? { when: 'draft', error: undefined } : parseWhen(args.when, now);
      if (error) return { error };
      const chosen = parseTargets(args.targets);
      if (chosen.error) return { error: chosen.error };
      const upload = chat.upload;
      const targets = chosen.targets ?? ['facebook'];
      const problem = instagramProblem(upload.type, targets, text);
      if (problem) return { error: problem };
      return propose({ kind: 'post', caption: text, when, targets, uses_upload: true, command: { action: 'create_upload_draft',
        type: upload.type, upload_id: upload.id, text, ...(upload.description ? { description: upload.description } : {}),
        ...(when === 'now' ? { publish: true } : when !== 'draft' ? { scheduled_at: when } : {}),
        ...(chosen.targets ? { targets: chosen.targets } : {}) } });
    },
    propose_edit(args) {
      const draft = post(args.post_id);
      const problem = notChangeable(draft);
      if (problem || !draft) return { error: problem };
      const text = args.caption === undefined ? null : caption(args.caption);
      if (args.caption !== undefined && !text) return { error: 'The caption must contain 1–12,000 characters.' };
      let when: string | null = null;
      if (args.when !== undefined && args.when !== 'keep') {
        const parsed = parseWhen(args.when, now);
        if (parsed.error) return { error: parsed.error };
        when = parsed.when ?? null;
      }
      const media = args.replace_media === true;
      if (media && !chat.upload) return { error: 'The owner has not sent a photo or video in this chat. Ask them to send one.' };
      if (media && draft.type === 'news') return { error: 'News posts share the original link, so their media cannot be replaced.' };
      if (media && when) return { error: 'Replace the photo or video first. After the owner approves it, propose the time change.' };
      if (when === 'draft' && draft.status === 'draft') when = null;
      const chosen = parseTargets(args.targets);
      if (chosen.error) return { error: chosen.error };
      const targets = chosen.targets && !sameList(chosen.targets, draftTargets(draft)) ? chosen.targets : null;
      if (!text && !when && !media && !targets) return { error: 'Nothing would change. Ask the owner what to change.' };
      const refused = instagramProblem(draft.type, targets ?? draftTargets(draft), text ?? String(draft.text ?? ''));
      if (refused) return { error: refused };
      const base = { draft_id: draft.id, revision: draft.revision, ...(text ? { text } : {}), ...(targets ? { targets } : {}) };
      const command = media ? { action: 'replace_media', ...base, text: text ?? draft.text, type: chat.upload.type, upload_id: chat.upload.id }
        : when === 'now' ? { action: 'publish', ...base }
        : when === 'draft' ? { action: 'cancel_draft', ...base }
        : when ? { action: 'schedule_draft', ...base, scheduled_at: when }
        : { action: 'save_draft', ...base };
      return propose({ kind: 'edit', current: String(draft.text ?? ''), caption: text, when, media, targets, news: draft.type === 'news', uses_upload: media,
        stays: !when && draft.status === 'scheduled' ? draft.scheduled_at : null, command });
    },
    propose_delete({ post_id }) {
      const draft = post(post_id);
      const problem = notChangeable(draft);
      if (problem || !draft) return { error: problem };
      return propose({ kind: 'delete', current: String(draft.text ?? ''), command: { action: 'delete_draft', draft_id: draft.id, revision: draft.revision } });
    },
    propose_discard({ post_id, missed_id }) {
      if (missed_id) {
        const found = ((state.missed_runs ?? []) as Json[]).find(r => r.id && r.id === missed_id && ['missed', 'failed'].includes(r.status));
        if (!found || drafts.some(d => d.id === (found.draft_id || found.id)))
          return { error: 'There is no missed run with this id. Call list_posts with filter "attention" first.' };
        return propose({ kind: 'discard', run: true, name: found.name, command: { action: 'discard_missed', missed_id: found.id } });
      }
      const draft = post(post_id);
      if (!draft) return { error: 'There is no post with this id. Call list_posts first.' };
      if (!canDiscard(draft, now)) return { error: `This post is ${draft.status} and does not need attention. Use propose_delete for drafts.` };
      const live = ['uncertain', 'processing', 'published'].includes(draft.status) || Boolean(draft.facebook_id);
      return propose({ kind: 'discard', live, current: String(draft.text ?? ''), command: { action: 'discard_draft', draft_id: draft.id } });
    },
    propose_generate({ format, style = 'default' }) {
      if (![...TYPES, 'news'].includes(format)) return { error: 'Choose photo (image), video, question or news.' };
      if (!Object.hasOwn(STYLES, style)) return { error: `Choose a style from: ${Object.keys(STYLES).join(', ')}.` };
      if (drafts.filter(d => EDITABLE.includes(d.status)).length >= 30)
        return { error: 'There are 30 unfinished posts. The owner must publish or delete some first.' };
      return propose({ kind: 'generate', format, style, command: { action: 'generate', type: format, caption_style: style } });
    },
    list_schedules() {
      return { schedules: schedules.map(s => {
        const next = nextRun(s, now);
        return { schedule_id: s.id, name: s.name, format: s.type, days: s.days.map((d: number) => DAYS[d]), time: s.time, timezone: s.timezone,
          mode: s.mode, on: Boolean(s.enabled), ...(next ? { next_run: formatTime(next, 'en') } : {}),
          ...(s.last_run ? { last_run: localTimeText(s.last_run), last_result: s.last_status ?? null } : {}) };
      }) };
    },
    propose_schedule(args) {
      const existing = args.schedule_id ? schedule(args.schedule_id) : null;
      if (args.schedule_id && !existing) return { error: 'There is no schedule with this id. Call list_schedules first.' };
      if (!existing && schedules.length >= 12) return { error: 'There are already 12 schedules, the most the studio supports.' };
      const missing = ['name', 'format', 'days', 'time', 'mode'].filter(k => !existing && args[k] === undefined);
      if (missing.length) return { error: `A new schedule needs: ${missing.join(', ')}. Ask the owner.` };
      const name = String(args.name ?? existing?.name).trim();
      if (!name || name.length > 100) return { error: 'The name must contain 1–100 characters.' };
      const type = args.format ?? existing?.type;
      if (!(TYPES as readonly string[]).includes(type)) return { error: 'Schedules create a photo, video or question.' };
      const days: number[] = args.days === undefined ? existing?.days : [...new Set((Array.isArray(args.days) ? args.days : [])
        .map((d: unknown) => DAYS.indexOf(String(d).toLowerCase().slice(0, 3))))].sort() as number[];
      if (!days.length || days.includes(-1)) return { error: `Days must be from: ${DAYS.join(', ')}.` };
      const clock = String(args.time ?? existing?.time).match(/^(\d{1,2}):(\d{2})$/);
      if (!clock || +(clock[1] as string) > 23 || +(clock[2] as string) > 59) return { error: 'Use a 24-hour time like 09:00.' };
      const mode = args.mode ?? existing?.mode;
      if (!['draft', 'publish'].includes(mode)) return { error: 'The mode must be "draft" or "publish".' };
      const chosen = parseTargets(args.targets);
      if (chosen.error) return { error: chosen.error };
      const targets = chosen.targets ?? existing?.targets;
      // Only schedules that choose networks get the field, so older ones stay identical.
      const value: Json = { name, type, mode, days, time: `${(clock[1] as string).padStart(2, '0')}:${clock[2]}`,
        timezone: existing?.timezone ?? ZONE, enabled: existing?.enabled ?? true, ...(targets ? { targets } : {}) };
      if (existing && ['name', 'type', 'mode', 'time', 'timezone'].every(k => value[k] === existing[k]) && value.days.join() === existing.days.join()
        && sameList(draftTargets(value), draftTargets(existing)))
        return { error: 'Nothing would change. Ask the owner what to change.' };
      return propose({ kind: 'schedule', previous: existing?.name ?? null, schedule: value,
        command: { action: 'save_schedule', schedule: value, ...(existing ? { schedule_id: existing.id } : {}) } });
    },
    propose_schedule_switch({ schedule_id, on }) {
      const item = schedule(schedule_id);
      if (!item) return { error: 'There is no schedule with this id. Call list_schedules first.' };
      if (typeof on !== 'boolean') return { error: 'Set on to true or false.' };
      if (Boolean(item.enabled) === on) return { error: `This schedule is already ${on ? 'on' : 'paused'}.` };
      return propose({ kind: 'switch', name: item.name, on, command: { action: 'toggle_schedule', schedule_id: item.id, enabled: on } });
    },
    propose_delete_schedule({ schedule_id }) {
      const item = schedule(schedule_id);
      if (!item) return { error: 'There is no schedule with this id. Call list_schedules first.' };
      return propose({ kind: 'delete_schedule', name: item.name, command: { action: 'delete_schedule', schedule_id: item.id } });
    },
    propose_missed({ missed_id }) {
      const found = ((state.missed_runs ?? []) as Json[]).find(r => r.id && r.id === missed_id && ['missed', 'failed'].includes(r.status));
      if (!found || drafts.some(d => d.id === (found.draft_id || found.id)))
        return { error: 'There is no missed run with this id. Call list_posts with filter "attention" first.' };
      return propose({ kind: 'missed', name: found.name, time: found.scheduled_at, command: { action: 'recover_missed', missed_id: found.id } });
    },
    propose_run_due() { return propose({ kind: 'run_due', command: { action: 'run_due' } }); },
  };
  result.run = (name, args) => {
    if (!Object.hasOwn(run, name)) return { error: 'Unknown tool.' };
    if (name.startsWith('propose_') && result.proposal)
      return { error: 'One change is already waiting for approval. Ask the owner to approve or cancel it first.' };
    return (run[name] as (args: Json) => Json)(args && typeof args === 'object' ? args as Json : {});
  };
  return result;
}

// Some reasoning models accept tools in Chat Completions only with reasoning turned off,
// while older models reject the setting. Remember which models needed it.
const reasoningOff = new Set<string>();

async function openai(ctx: Ctx, model: string, messages: Json[]): Promise<Json> {
  const log = ctx.deps.log ?? console.error;
  for (let attempt = 0; attempt < 2; attempt++) {
    let response: Response;
    try {
      response = await ctx.fetch(`${openaiBaseUrl(ctx.openaiBase)}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(90000),
        headers: { Authorization: `Bearer ${ctx.openaiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, tools: TOOLS, ...(reasoningOff.has(model) ? { reasoning_effort: 'none' } : {}) }) });
    } catch (error) { log('OpenAI connection failed', (error as Error)?.name ?? 'Error'); throw new Notice('ai'); }
    const value = await response.json().catch(() => null) as Json | null;
    if (response.ok && value?.choices?.[0]?.message) return value.choices[0].message;
    // Never log the provider body: it can echo request details. The error code and type are safe.
    const problem = String(value?.error?.message ?? '');
    if (response.status === 400 && !reasoningOff.has(model) && /reasoning_effort/.test(problem) && /'none'/.test(problem)) {
      reasoningOff.add(model);
      continue;
    }
    log('OpenAI request failed', response.status, value?.error?.code ?? '', value?.error?.type ?? '', model);
    throw new Notice('ai');
  }
  throw new Notice('ai');
}

function clip(text: string, t: Json, limit = 3500): string {
  return text.length > limit ? `${text.slice(0, limit)}…\n\n${t.trimmed}` : text;
}

/** What the owner approves, in their language. */
function proposalText(p: Json, lang: string): string {
  const t = TEXT[lang] as Json;
  const time = (value: string): string => formatTime(new Date(value), lang);
  const when = (value: string): string => value === 'now' ? t.now : value === 'draft' ? t.draft : t.at(time(value));
  switch (p.kind) {
    case 'post': return `${clip(p.caption, t)}\n\n— ${when(p.when)}\n— ${t.targets(p.targets ?? ['facebook'])}`;
    case 'edit': return [t.edit,
      ...(p.media ? [`• ${t.newMedia}`] : []),
      ...(p.when ? [`• ${p.when === 'now' ? t.now : p.when === 'draft' ? t.toDraft : t.moveTo(time(p.when))}`] : []),
      ...(p.targets ? [`• ${t.targets(p.targets)}`] : []),
      ...(p.targets && p.news && p.targets.includes('instagram') ? [t.linkSkip] : []),
      ...(p.stays ? [t.stays(time(p.stays))] : []),
      '', p.caption ? `${t.newCaption}\n${clip(p.caption, t)}` : clip(p.current, t, 600)].join('\n');
    case 'discard': return p.run ? t.discardRun(p.name) : `${t.discard(p.live)}\n\n${clip(p.current, t, 600)}`;
    case 'delete': return `${t.remove}\n\n${clip(p.current, t, 600)}`;
    case 'generate': return t.generate(t.formats[p.format], p.style === 'default' ? '' : t.styles[p.style]);
    case 'schedule': {
      const s = p.schedule;
      return [p.previous ? t.changeSchedule(p.previous) : t.newSchedule, '', ...t.scheduleLines({ ...s,
        format: t.formats[s.type], days: s.days.map((d: number) => t.days[d]).join(', ') }), t.targets(draftTargets(s))].join('\n');
    }
    case 'switch': return p.on ? t.resume(p.name) : t.pause(p.name);
    case 'delete_schedule': return t.removeSchedule(p.name);
    case 'missed': return t.recover(p.name, time(p.time));
    case 'run_due': return t.runDue;
  }
  return '';
}

async function converse(ctx: Ctx, userText: string): Promise<void> {
  if (!ctx.openaiKey) throw new Notice('ai');
  await typing(ctx);
  const [chat, state] = await Promise.all([readChat(ctx), readState(ctx)]);
  const now = ctx.now();
  const toolbox = tools(chat, state, now);
  const vision = chat.upload?.vision;
  const image = vision ? await download(ctx, vision.file_id, VISION_LIMIT)
    .then(bytes => `data:${vision.mime};base64,${Buffer.from(bytes).toString('base64')}`).catch(() => null) : null;
  const messages: Json[] = [{ role: 'system', content: systemPrompt(chat, state, now) }, ...chat.messages,
    { role: 'user', content: image ? [{ type: 'text', text: userText }, { type: 'image_url', image_url: { url: image } }] : userText }];
  // The bot's own model, else the studio's shared model, else the server's OPENAI_MODEL.
  const model = ctx.model || state.ai_settings?.model || ctx.deps.env().OPENAI_MODEL || 'gpt-4.1-mini';
  let reply = '';
  for (let round = 0; round < 6; round++) {
    const message = await openai(ctx, model, messages);
    if (!message.tool_calls?.length) { reply = String(message.content ?? '').trim().slice(0, 4000); break; }
    messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: message.tool_calls });
    for (const call of message.tool_calls as Json[]) {
      let args: unknown;
      try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = {}; }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(toolbox.run(call.function?.name, args)) });
    }
  }
  const proposal = toolbox.proposal;
  // Save before sending the buttons, so an Approve tap always finds this proposal.
  await changeChat(ctx, c => {
    c.messages = [...c.messages, { role: 'user', content: userText.slice(0, 4000) },
      ...(reply ? [{ role: 'assistant', content: reply }] : []),
      ...(proposal ? [{ role: 'assistant', content: `[Shown with Approve/Cancel buttons${proposal.command.draft_id ? `; post ${proposal.command.draft_id}` : ''}]\n${proposalText(proposal, 'en')}`.slice(0, 4000) }] : [])]
      .slice(-HISTORY);
    if (proposal) c.pending = proposal;
  });
  if (reply) await send(ctx, ctx.chatId, reply);
  if (proposal) await send(ctx, ctx.chatId, proposalText(proposal, ctx.lang), { reply_markup: { inline_keyboard: [[
    { text: `✅ ${ctx.t.approve}`, callback_data: `ok:${proposal.id}` }, { text: `✖️ ${ctx.t.cancel}`, callback_data: `no:${proposal.id}` }]] } });
}

async function onMessage(ctx: Ctx, message: Json): Promise<unknown> {
  const text = String(message.text ?? message.caption ?? '').trim().slice(0, 2000);
  if (/^\/(start|help)\b/.test(text)) return send(ctx, ctx.chatId, ctx.t.welcome);
  if (/^\/(reset|new)\b/.test(text)) {
    await changeChat(ctx, c => { Object.assign(c, { messages: [], upload: null, pending: null }); });
    return send(ctx, ctx.chatId, ctx.t.reset);
  }
  const media = mediaOf(message);
  if (media?.unsupported) throw new Notice('unsupported');
  if (media) {
    const group = message.media_group_id ?? null;
    if (group && (await readChat(ctx)).upload?.media_group_id === group) return send(ctx, ctx.chatId, ctx.t.album);
    await typing(ctx, 'upload_document');
    const id = await saveUpload(ctx, media);
    await changeChat(ctx, c => {
      c.upload = { id, type: media.type, name: media.name, description: text || null, vision: media.vision, media_group_id: group };
      c.pending = null;
    });
    return converse(ctx, `[Sent a ${media.type === 'video' ? 'video' : 'photo'}${text ? '' : ' without a description'}]${text ? ` ${text}` : ''}`);
  }
  if (text) return converse(ctx, text);
  return undefined;
}

async function onButton(ctx: Ctx, query: Json): Promise<unknown> {
  await telegram(ctx, 'answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
  const [, verb, id] = String(query.data ?? '').match(/^(ok|no):([0-9a-f-]{36})$/) ?? [];
  if (query.message?.message_id) await telegram(ctx, 'editMessageReplyMarkup', { chat_id: ctx.chatId,
    message_id: query.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  const now = ctx.now().getTime();
  const pending = await changeChat(ctx, (c): Json | null | typeof SKIP => {
    const p = c.pending;
    if (!verb || !p || p.id !== id) return SKIP;
    c.pending = null;
    if (Date.parse(p.expires_at) < now) return null;
    // Suggestions saved before this version have no command: they cannot be approved.
    if (!p.command) return null;
    if (verb === 'ok' && p.uses_upload) c.upload = null;
    const commandId = `telegram-${p.id}`;
    // A new post's id is the command id: remember it, so "the previous post" can be found.
    const created = ['create_upload_draft', 'generate'].includes(p.command.action) ? ` The new post's id is ${commandId}.` : '';
    c.messages = [...c.messages, { role: 'user', content: verb === 'ok' ? `[Tapped Approve]${created}` : '[Tapped Cancel]' }].slice(-HISTORY);
    return p;
  });
  if (pending === SKIP || !pending) return send(ctx, ctx.chatId, ctx.t.stale);
  if (verb === 'no') return send(ctx, ctx.chatId, ctx.t.cancelled);
  await ctx.deps.dispatch(validateCommand({ ...pending.command, id: `telegram-${pending.id}`,
    notify_chat_id: String(ctx.chatId), notify_language: ctx.lang }));
  return send(ctx, ctx.chatId, ctx.t.working);
}

async function route(ctx: Omit<Ctx, 'chatId' | 'lang' | 't'>, users: string[], enabled: boolean, update: Json): Promise<void> {
  const message = update?.message, query = update?.callback_query;
  const from = message?.from ?? query?.from;
  const chat = message?.chat ?? query?.message?.chat;
  if (!from || !chat || chat.type !== 'private' || !Number.isInteger(update.update_id)) return;
  const lang = String(from.language_code ?? '').startsWith('he') ? 'he' : 'en';
  const full: Ctx = { ...ctx, chatId: chat.id, lang, t: TEXT[lang] as Json };
  if (!users.includes(String(from.id))) {
    // Helps the owner find their user ID during setup; reveals nothing else.
    if (/^\/start\b/.test(message?.text ?? '')) await send(full, chat.id, full.t.private(from.id));
    return;
  }
  if (!enabled) {
    if (message) await send(full, chat.id, full.t.paused);
    return;
  }
  // Telegram repeats an update when a reply is slow. Claim each one once.
  const claimed = await changeChat(full, c => {
    if (c.updates.includes(update.update_id)) return SKIP;
    c.updates = [update.update_id, ...c.updates].slice(0, 30);
    return true;
  });
  if (claimed === SKIP) return;
  try {
    if (query) await onButton(full, query);
    else if (message) await onMessage(full, message);
  } catch (error) {
    await send(full, chat.id, error instanceof Notice ? full.t[error.key] : full.t.failed).catch(() => {});
    if (!(error instanceof Notice)) throw error;
  }
}

/**
 * POST /telegram/webhook. Returns the HTTP status to answer with: 404 when the bot is not set up,
 * 401 for a wrong secret header, and 200 for every genuine call (Telegram would resend otherwise).
 */
export async function handleTelegram(deps: BotDeps, request: { method: string; headers: Record<string, any>; body: unknown }): Promise<number> {
  const env = deps.env();
  if (request.method !== 'POST' || !env.TELEGRAM_WEBHOOK_SECRET) return 404;
  const header = request.headers['x-telegram-bot-api-secret-token'];
  if (!sameSecret(Array.isArray(header) ? header[0] : header, env.TELEGRAM_WEBHOOK_SECRET)) return 401;
  try {
    // Settings saved in the dashboard take priority over server variables.
    const settings = await botSettings({ env, store: deps.store, fetchFn: deps.fetchFn, log: deps.log });
    if (!settings.token) return 200;
    const update = parseJson(request.headers['content-type'], request.body, 262144);
    await route({ deps, token: settings.token, openaiKey: settings.openaiKey, openaiBase: settings.openaiBase, model: settings.model,
      fetch: (...args) => (deps.fetchFn ?? fetch)(...args), now: deps.now ?? (() => new Date()) }, settings.users, settings.enabled, update);
  } catch (error) {
    (deps.log ?? console.error)('Telegram update failed', (error as Error)?.name ?? 'Error');
  }
  return 200;
}

// ---- Telegram settings (Settings > Telegram) ----
// Telegram bot settings managed from the dashboard (Settings -> Telegram bot), port of gateway/telegram-settings.js.
// Stored in telegram/settings.json as plain JSON. The keys are only returned to a signed-in browser (Show).
// Saved values take priority over server variables of the same name.

const FILE = 'telegram/settings.json';
const SECRET_FIELDS = ['TELEGRAM_BOT_TOKEN', 'OPENAI_API_KEY'] as const;


/** The two small private-file calls the settings need (FileStore has both). */
export interface SettingsStore {
  readText(file: string): Promise<{ text: string; sha: string } | null>;
  writeText(file: string, text: string, sha?: string): Promise<boolean>;
}

export interface BotSettings {
  enabled: boolean;
  users: string[];
  model: string;
  token: string;
  openaiKey: string;
  openaiBase: string;
  revision: number;
}

export interface SettingsDeps {
  env: Env;
  store: SettingsStore;
  fetchFn?: typeof fetch;
  log?: (...text: unknown[]) => void;
}

// Older versions saved the two keys encrypted ({iv, data}); those are still opened, new ones are plain.
const aesKey = (key: string): Buffer => createHash('sha256').update(key).digest();

function openOld(env: Env, sealed: { iv: string; data: string }): string {
  const bytes = Buffer.from(sealed.data, 'base64');
  for (const key of ['STUDIO_SETTINGS_KEY', 'SETTINGS_KEY'].map(name => String(env[name] ?? '')).filter(key => key.length >= 32)) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', aesKey(key), Buffer.from(sealed.iv, 'base64'));
      decipher.setAuthTag(bytes.subarray(bytes.length - 16));
      return Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - 16)), decipher.final()]).toString('utf8');
    } catch { /* try the next key */ }
  }
  throw new Error('Cannot open.');
}

/** The saved keys as plain text. */
function plainSecrets(env: Env, saved: Json, log: (...text: unknown[]) => void): Record<string, string> {
  const secrets: Record<string, string> = {};
  for (const name of SECRET_FIELDS) {
    const value = saved.secrets?.[name];
    if (!value) continue;
    if (typeof value === 'string') { secrets[name] = value; continue; }
    try { secrets[name] = openOld(env, value); } catch { log('Telegram setting could not be opened', name); }
  }
  return secrets;
}

async function read(deps: SettingsDeps): Promise<{ saved: Json; sha: string | undefined }> {
  const file = await deps.store.readText(FILE);
  return { saved: file ? JSON.parse(file.text) : {}, sha: file?.sha };
}

const userList = (value: unknown): string[] => String(value ?? '').split(',').map(id => id.trim()).filter(Boolean);

/** The bot's effective settings: saved values first, then server variables. */
export async function botSettings(deps: SettingsDeps): Promise<BotSettings> {
  const { env } = deps;
  const { saved } = await read(deps);
  const secrets = plainSecrets(env, saved, deps.log ?? console.error);
  return {
    enabled: saved.enabled !== false,
    users: saved.users ? (saved.users as unknown[]).map(String) : userList(env.TELEGRAM_ALLOWED_USER_IDS),
    model: saved.model ?? env.TELEGRAM_OPENAI_MODEL ?? '',
    token: secrets.TELEGRAM_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN || '',
    openaiKey: secrets.OPENAI_API_KEY || env.OPENAI_API_KEY || '',
    openaiBase: saved.openai_base ?? env.OPENAI_BASE_URL ?? '',
    revision: saved.revision ?? 0,
  };
}

async function settingsTelegram(deps: SettingsDeps, token: string, method: string, params: Json = {}): Promise<any> {
  let response: Response;
  try {
    response = await (deps.fetchFn ?? fetch)(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params), signal: AbortSignal.timeout(20000) });
  } catch { throw new HttpError(502, 'Telegram could not be reached. Try again shortly.'); }
  const value = await response.json().catch(() => null) as Json | null;
  if (response.status === 401 || response.status === 404) throw new HttpError(400, 'Telegram did not accept this bot token. Check it in @BotFather.');
  if (!response.ok || !value?.ok) throw new HttpError(502, 'Telegram could not complete this request. Try again shortly.');
  return value.result;
}

const webhookUrl = (origin: string): string => new URL('/telegram/webhook', origin).href;

/** GET /api/telegram: what the dashboard shows. Never includes keys or tokens. */
export async function telegramStatus(origin: string, deps: SettingsDeps): Promise<Json> {
  const { env } = deps;
  const settings = await botSettings(deps);
  const status: Json = { enabled: settings.enabled, users: settings.users, model: settings.model, revision: settings.revision,
    token_set: Boolean(settings.token), openai_key_set: Boolean(settings.openaiKey),
    webhook_secret_set: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
    bot: null, connected: false, pending_updates: 0, last_error: null, last_error_at: null };
  if (!settings.token) return status;
  try {
    const [me, info] = await Promise.all([settingsTelegram(deps, settings.token, 'getMe'), settingsTelegram(deps, settings.token, 'getWebhookInfo')]);
    Object.assign(status, { bot: { username: me.username, name: me.first_name }, connected: info.url === webhookUrl(origin),
      webhook_elsewhere: Boolean(info.url) && info.url !== webhookUrl(origin), pending_updates: info.pending_update_count ?? 0,
      last_error: info.last_error_message ?? null,
      last_error_at: info.last_error_date ? new Date(info.last_error_date * 1000).toISOString() : null });
  } catch (error) { status.telegram_error = (error as Error).message; }
  return status;
}

function validate(value: any): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Invalid Telegram settings.');
  const allowed = new Set(['enabled', 'users', 'model', 'revision', 'TELEGRAM_BOT_TOKEN', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']);
  if (Object.keys(value).some(name => !allowed.has(name))) throw new HttpError(400, 'Invalid Telegram settings.');
  if (!Number.isInteger(value.revision) || value.revision < 0) throw new HttpError(400, 'Invalid Telegram settings.');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new HttpError(400, 'Invalid Telegram settings.');
  if (value.users !== undefined && (!Array.isArray(value.users) || value.users.length > 20
    || value.users.some((id: unknown) => typeof id !== 'string' || !/^\d{1,20}$/.test(id))))
    throw new HttpError(400, 'Telegram user IDs contain only numbers. Add up to 20.');
  if (value.model !== undefined && (typeof value.model !== 'string' || !/^[a-zA-Z0-9._-]{0,150}$/.test(value.model)))
    throw new HttpError(400, 'Choose a model from the list.');
  if (value.TELEGRAM_BOT_TOKEN !== undefined && (typeof value.TELEGRAM_BOT_TOKEN !== 'string' || !/^\d{5,20}:[A-Za-z0-9_-]{30,60}$/.test(value.TELEGRAM_BOT_TOKEN)))
    throw new HttpError(400, 'This does not look like a bot token from @BotFather.');
  if (value.OPENAI_API_KEY !== undefined && (typeof value.OPENAI_API_KEY !== 'string' || !/^\S{20,512}$/.test(value.OPENAI_API_KEY)))
    throw new HttpError(400, 'Enter a valid OpenAI API key.');
  if (value.OPENAI_BASE_URL !== undefined) {
    if (typeof value.OPENAI_BASE_URL !== 'string') throw new HttpError(400, 'Invalid Telegram settings.');
    try { openaiBaseUrl(value.OPENAI_BASE_URL); } catch (error) { throw new HttpError(400, (error as Error).message); }
  }
  return value;
}

/** PUT /api/telegram: save settings. A new bot token is checked with Telegram and connected. */
export async function saveTelegram(origin: string, deps: SettingsDeps, input: unknown): Promise<Json> {
  const value = validate(input);
  if (value.TELEGRAM_BOT_TOKEN) await settingsTelegram(deps, value.TELEGRAM_BOT_TOKEN, 'getMe');
  const fresh: Json = {};
  for (const name of SECRET_FIELDS) if (value[name]) fresh[name] = value[name];
  for (let attempt = 0; attempt < 4; attempt++) {
    const { saved, sha } = await read(deps);
    if ((saved.revision ?? 0) !== value.revision)
      throw new HttpError(409, 'These settings changed in another session. Reload them and try again.');
    const next: Json = { ...saved, revision: value.revision + 1, updated_at: new Date().toISOString(),
      secrets: { ...plainSecrets(deps.env, saved, deps.log ?? console.error), ...fresh } };
    for (const name of ['enabled', 'users', 'model']) if (value[name] !== undefined) next[name] = value[name];
    if (value.OPENAI_BASE_URL !== undefined) next.openai_base = value.OPENAI_BASE_URL.trim();
    if (await deps.store.writeText(FILE, JSON.stringify(next), sha)) {
      if (value.TELEGRAM_BOT_TOKEN) await connectTelegram(origin, deps);
      return telegramStatus(origin, deps);
    }
  }
  throw new HttpError(503, 'The settings are busy. Try again shortly.');
}

/** The main OpenAI key or base URL changed: forget the bot's older saved copy so the bot follows the main one. */
export async function dropBotOpenAi(deps: SettingsDeps, name: 'OPENAI_API_KEY' | 'OPENAI_BASE_URL'): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { saved, sha } = await read(deps);
    if (name === 'OPENAI_API_KEY' ? !saved.secrets?.OPENAI_API_KEY : saved.openai_base === undefined) return;
    const next: Json = { ...saved, revision: (saved.revision ?? 0) + 1, updated_at: new Date().toISOString() };
    if (name === 'OPENAI_API_KEY') {
      const secrets = plainSecrets(deps.env, saved, deps.log ?? console.error);
      delete secrets.OPENAI_API_KEY;
      next.secrets = secrets;
    } else delete next.openai_base;
    if (await deps.store.writeText(FILE, JSON.stringify(next), sha)) return;
  }
}

/** POST /api/telegram/connect: point the bot at this server. */
export async function connectTelegram(origin: string, deps: SettingsDeps): Promise<Json> {
  const settings = await botSettings(deps);
  if (!settings.token) throw new HttpError(400, 'Add a bot token first.');
  if (!deps.env.TELEGRAM_WEBHOOK_SECRET) throw new HttpError(503, 'The server setting TELEGRAM_WEBHOOK_SECRET is not set.');
  await settingsTelegram(deps, settings.token, 'setWebhook', { url: webhookUrl(origin), secret_token: deps.env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ['message', 'callback_query'], max_connections: 5 });
  await settingsTelegram(deps, settings.token, 'setMyCommands', { commands: [{ command: 'start', description: 'How to use this bot' },
    { command: 'reset', description: 'Start a new conversation' }] }).catch(() => {});
  return telegramStatus(origin, deps);
}

// ---- Messages from the runner to Telegram ----
// Tell the Telegram bot's chat how an approved command ended. Never fails the run (port of studio/telegram.py).


const MESSAGES: Record<string, Record<string, string>> = {
  en: { draft: 'Saved as a draft in Alfred Studio.', scheduled: 'Scheduled for {time}.',
    published: 'Published on Facebook: {url}', pending: 'Published on Facebook. Confirming the link…', processing: 'Sent to Facebook. The video is still processing: {url}',
    unscheduled: 'Unscheduled. The post is back in your drafts.', failed: 'That did not work: {error}',
    deleted: 'The post was deleted.', discarded: 'Discarded. It is removed from the studio.', saved_schedule: 'The schedule "{name}" was saved.',
    paused: 'The schedule "{name}" is paused.', resumed: 'The schedule "{name}" is on again.',
    deleted_schedule: 'The schedule was deleted.', ran_due: 'The schedule check finished.',
    missing: 'The post could not be found. Check Alfred Studio.',
    ig_published: 'Published on Instagram: {url}', ig_pending: 'Published on Instagram. Confirming the link…', ig_processing: 'Sent to Instagram. The video is still processing.',
    ig_link: 'Skipped on Instagram (link post).',
    ig_unconfirmed: 'Not sent to Instagram, because Facebook did not confirm the post.',
    ig_failed: 'Instagram did not work: {error}' },
  he: { draft: 'נשמר כטיוטה ב-Alfred Studio.', scheduled: 'תוזמן ל-{time}.',
    published: 'פורסם בפייסבוק: {url}', pending: 'פורסם בפייסבוק. מאשרים את הקישור…', processing: 'נשלח לפייסבוק. הסרטון עדיין בעיבוד: {url}',
    unscheduled: 'התזמון בוטל. הפוסט חזר לטיוטות.', failed: 'זה לא הצליח: {error}',
    deleted: 'הפוסט נמחק.', discarded: 'הוסר מהסטודיו.', saved_schedule: 'התזמון "{name}" נשמר.',
    paused: 'התזמון "{name}" הושהה.', resumed: 'התזמון "{name}" פועל שוב.',
    deleted_schedule: 'התזמון נמחק.', ran_due: 'בדיקת התזמונים הסתיימה.',
    missing: 'הפוסט לא נמצא. בדקו ב-Alfred Studio.',
    ig_published: 'פורסם באינסטגרם: {url}', ig_pending: 'פורסם באינסטגרם. מאשרים את הקישור…', ig_processing: 'נשלח לאינסטגרם. הסרטון עדיין בעיבוד.',
    ig_link: 'דילגנו על אינסטגרם (פוסט עם קישור).',
    ig_unconfirmed: 'לא נשלח לאינסטגרם, כי פייסבוק לא אישר את הפוסט.',
    ig_failed: 'אינסטגרם לא הצליח: {error}' },
};

type Text = Record<string, string>;
const fill = (template: string | undefined, values: Record<string, unknown>): string =>
  (template ?? '').replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ''));

/** One line about Instagram, or null when the post did not go there. */
function instagramLine(text: Text, draft: Json): string | null {
  const record = draft.instagram;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const status = record.status;
  if (status === 'published' && !record.url && record.link_pending) return text.ig_pending ?? null;
  if (status === 'published') return fill(text.ig_published, { url: record.url || '' });
  if (status === 'processing' || status === 'publishing') return text.ig_processing ?? null;
  if (status === 'skipped') return (record.reason === 'link' ? text.ig_link : text.ig_unconfirmed) ?? null;
  return fill(text.ig_failed, { error: record.error || status });
}

const pad = (n: number): string => String(n).padStart(2, '0');

export function message(command: Json, state: Json, error?: string | null): string {
  const text = MESSAGES[command.notify_language] ?? MESSAGES.en as Text;
  const action = command.action;
  if (error) return fill(text.failed, { error });
  if (action === 'cancel_draft') return text.unscheduled ?? '';
  if (action === 'delete_draft') return text.deleted ?? '';
  if (action === 'discard_draft' || action === 'discard_missed') return text.discarded ?? '';
  if (action === 'run_due') return text.ran_due ?? '';
  if (action === 'delete_schedule') return text.deleted_schedule ?? '';
  if (action === 'save_schedule' || action === 'toggle_schedule') {
    const scheduleId = command.schedule_id || command.id;
    const schedule = (state.schedules ?? []).find((s: Json) => s.id === scheduleId);
    const name = schedule ? schedule.name : (command.schedule?.name ?? '');
    if (action === 'toggle_schedule') return fill(command.enabled ? text.resumed : text.paused, { name });
    return fill(text.saved_schedule, { name });
  }
  let draftId: string | undefined;
  if (action === 'recover_missed') {
    const missed = (state.missed_runs ?? []).find((r: Json) => r.id === command.missed_id);
    draftId = missed && (missed.draft_id || missed.id);
  } else {
    draftId = command.draft_id || command.id;
  }
  const draft = (state.drafts ?? []).find((d: Json) => d.id === draftId);
  if (!draft) return text.missing ?? '';
  if (draft.status === 'published' || draft.status === 'processing') {
    // One line per network: Facebook first, then Instagram.
    const lines = draft.facebook_url ? [fill(text[draft.status], { url: draft.facebook_url })]
      : draft.facebook_link_pending ? [text.pending ?? ''] : [];
    lines.push(instagramLine(text, draft) ?? '');
    return lines.filter(Boolean).join('\n') || fill(text[draft.status], { url: '' });
  }
  if (draft.status === 'scheduled') {
    const at = parseIso(draft.scheduled_at);
    const w = at ? wallClock(at.date, 'Asia/Jerusalem') : null;
    const time = w ? `${pad(w.day)}/${pad(w.month)}/${w.year} ${pad(w.hour)}:${pad(w.minute)}` : '';
    return fill(text.scheduled, { time });
  }
  return text.draft ?? '';
}

export interface NotifyOptions { env: Env; fetchFn?: typeof fetch; log?: (text: string) => void }

export async function notify(command: Json, store: { read(): Promise<{ state: Json }> }, options: NotifyOptions,
  error?: string | null): Promise<void> {
  const chatId = command.notify_chat_id;
  const token = options.env.TELEGRAM_BOT_TOKEN;
  if (!chatId || !token) return;
  try {
    const { state } = await store.read();
    await (options.fetchFn ?? fetch)(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ chat_id: chatId, text: message(command, state, error) }),
    });
  } catch {
    // The address contains the bot token: never log the error.
    (options.log ?? console.log)('Telegram notification failed.');
  }
}

// ---- Connecting the bot from the command line (npm run telegram:setup) ----
//   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... npm run telegram:setup -- https://your-gateway.example
// Without a gateway address it only prints the current connection. Never prints the token.
export async function setupTelegram(gateway?: string, env: Env = process.env, print: (text: string) => void = console.log): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN;
  const secret = env.TELEGRAM_WEBHOOK_SECRET;
  if (!token) throw new Error('Set TELEGRAM_BOT_TOKEN (from @BotFather).');
  const call = async (method: string, params: Json = {}): Promise<any> => {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) });
    const value = await response.json().catch(() => ({})) as Json;
    if (!value.ok) throw new Error(`Telegram ${method} failed: ${value.description ?? response.status}`);
    return value.result;
  };
  const bot = await call('getMe');
  print(`Bot: @${bot.username}`);
  if (gateway) {
    if (!secret || !/^[A-Za-z0-9_-]{16,256}$/.test(secret))
      throw new Error('Set TELEGRAM_WEBHOOK_SECRET to 16–256 letters, digits, _ or - (the same value as in the gateway settings).');
    const url = new URL('/telegram/webhook', gateway);
    if (url.protocol !== 'https:') throw new Error('The gateway address must start with https://');
    await call('setWebhook', { url: url.href, secret_token: secret, allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: true, max_connections: 5 });
    await call('setMyCommands', { commands: [{ command: 'start', description: 'How to use this bot' },
      { command: 'reset', description: 'Start a new conversation' }] });
  }
  const info = await call('getWebhookInfo');
  print(`Webhook: ${info.url || '(not set)'}`);
  print(`Waiting updates: ${info.pending_update_count}`);
  if (info.last_error_message) print(`Last error: ${info.last_error_message}`);
}
