// The Telegram bot behind /telegram/webhook, with Telegram and OpenAI replaced by fakes, on a temporary
// state folder. Port of tests/telegram.test.js, plus the approved-caption path of
// tests/server/telegram_draft.test.js through the real runner and studio.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { Runner } from '../lib/runner.ts';
import { writeSecret } from '../lib/secrets.ts';
import { MediaService, Studio, type StudioMedia } from '../lib/studio.ts';
import { makeApp, type TestApp } from './app-helpers.ts';

type Json = Record<string, any>;

const OWNER = 1001;
const SECRET = 'webhook-secret';
const SETTINGS_KEY = 'k'.repeat(40);
const ENV = { TELEGRAM_BOT_TOKEN: '123:secret-bot-token', TELEGRAM_WEBHOOK_SECRET: SECRET, TELEGRAM_ALLOWED_USER_IDS: ` ${OWNER} ,2002`,
  OPENAI_API_KEY: 'private-ai-key', STUDIO_SETTINGS_KEY: SETTINGS_KEY };
const PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Array(60).fill(7)]);
const THUMB = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 1, 2, 3]);
const web = { 'x-forwarded-proto': 'https', host: 'gateway.example' };
const stateOf = (extra: Json = {}): Json => ({ version: 1, drafts: [], schedules: [], operations: [], ...extra });

interface World extends TestApp {
  sent: Json[];
  openai: Json[];
  requests: string[];
  chat(): Json;
  uploads(): string[];
  webhook(update: Json, options?: { secret?: string | null; method?: string }): Promise<number>;
  api(url: string, token: string | null, options?: { method?: string; value?: unknown }): ReturnType<TestApp['call']>;
}

let updateId = 0;

/** A server on a temporary state folder, with fake Telegram and OpenAI. `ai` is the list of OpenAI answers, in order. */
async function world({ ai = [], state = stateOf(), env = {}, photo = PHOTO, openaiAnswer, dispatch }: {
  ai?: Json[]; state?: Json; env?: Json; photo?: Uint8Array; openaiAnswer?: (url: string, body: Json) => Response | undefined;
  dispatch?: (command: Json) => void;
} = {}): Promise<World> {
  const sent: Json[] = []; const openai: Json[] = []; const requests: string[] = [];
  const replies = [...ai];
  const fetchFn = (async (input: any, options: Json = {}) => {
    const url = String(input);
    requests.push(url);
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : null;
    const file = url.match(/^https:\/\/api\.telegram\.org\/file\/bot([^/]+)\/(.+)$/);
    if (file) return new Response(Buffer.from(file[2] === 'thumb.jpg' ? THUMB : photo));
    const api = url.match(/^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/);
    if (api) {
      const [, token, method] = api as unknown as [string, string, string];
      if (method === 'getFile') return Response.json({ ok: true, result: { file_path: body.file_id === 'thumb' ? 'thumb.jpg' : 'photo.jpg',
        file_size: body.file_id === 'big' ? 25 * 1024 * 1024 : photo.length } });
      sent.push({ method, token, ...body });
      if (method === 'getMe') return Response.json({ ok: true, result: { username: token.startsWith('999999') ? 'new_bot' : 'alfred_bot', first_name: 'Bot' } });
      if (method === 'getWebhookInfo') return Response.json({ ok: true, result: { url: 'https://gateway.example/telegram/webhook', pending_update_count: 0 } });
      return Response.json({ ok: true, result: { message_id: sent.length } });
    }
    if (url.endsWith('/chat/completions')) {
      openai.push({ ...body, authorization: options.headers?.Authorization, url });
      const custom = openaiAnswer?.(url, body);
      if (custom) return custom;
      const next = replies.shift();
      if (!next) return new Response('provider body with private-ai-key', { status: 500 });
      return Response.json({ choices: [{ message: next }] });
    }
    throw new Error(`Unexpected request to ${url}`);
  }) as typeof fetch;
  const t = await makeApp({ sample: false, env: { ...ENV, ...env }, options: { fetchFn, ...(dispatch ? { dispatch } : {}) } });
  fs.writeFileSync(path.join(t.dir, 'state.json'), JSON.stringify(state));
  const chatFile = path.join(t.dir, 'telegram', `chat-${OWNER}.json`);
  return { ...t, sent, openai, requests,
    chat: () => JSON.parse(fs.readFileSync(chatFile, 'utf8')),
    uploads: () => fs.existsSync(path.join(t.dir, 'uploads')) ? fs.readdirSync(path.join(t.dir, 'uploads')) : [],
    async webhook(update, { secret = SECRET, method = 'POST' } = {}) {
      const response = await t.call('/telegram/webhook', { method, ...(method === 'POST' ? { value: { update_id: ++updateId, ...update } } : {}),
        headers: secret ? { 'x-telegram-bot-api-secret-token': secret } : {} });
      return response.statusCode;
    },
    api: (url, token, { method = 'GET', value } = {}) => t.call(url, { method, token, value, headers: web }) };
}

const from = (id = OWNER, language_code = 'en'): Json => ({ id, is_bot: false, first_name: 'Alfred', language_code });
const message = (fields: Json, user = from()): Json => ({ message: { message_id: 1, from: user, chat: { id: user.id, type: 'private' }, ...fields } });
const photo = (caption?: string): Json => message({ caption, photo: [{ file_id: 'small', width: 320, height: 240 },
  { file_id: 'thumb', width: 800, height: 600 }, { file_id: 'large', width: 2000, height: 1500 }] });
const button = (data: string): Json => ({ callback_query: { id: 'q1', from: from(), data, message: { message_id: 5, chat: { id: OWNER, type: 'private' } } } });
/** One AI message asking for several tools at once. */
const calls = (...list: [string, Json][]): Json => ({ role: 'assistant', content: null, tool_calls: list.map(([name, args], i) => ({ id: `call-${i}-${name}`,
  type: 'function', function: { name, arguments: JSON.stringify(args) } })) });
const call = (name: string, args: Json): Json => calls([name, args]);
const said = (content: string): Json => ({ role: 'assistant', content });
const shown = (w: World): Json => w.sent.filter(m => m.method === 'sendMessage' && m.reply_markup).at(-1) as Json;
const approve = (w: World) => w.webhook(button(shown(w).reply_markup.inline_keyboard[0][0].callback_data));
const toolResults = (w: World): Json[] => w.openai.at(-1)!.messages.filter((m: Json) => m.role === 'tool').map((m: Json) => JSON.parse(m.content));
const formatted = (iso: string): string => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', weekday: 'short', day: 'numeric',
  month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));

// A state with posts and schedules, as the bot sees it.
const busyState = (): Json => stateOf({
  drafts: [
    { id: 'draft-a', type: 'image', status: 'scheduled', revision: 3, scheduled_at: '2099-03-02T08:00:00+00:00', text: 'Morning post',
      created_at: '2099-01-01T08:00:00+00:00', source: { name: 'lesson.jpg' } },
    { id: 'draft-b', type: 'image', status: 'published', revision: 1, text: 'Old', published_at: '2099-01-01T08:00:00+00:00', source: { name: 'old.jpg' } },
    { id: 'draft-c', type: 'video', status: 'draft', revision: 2, text: 'Saved draft', created_at: '2099-01-02T08:00:00+00:00', source: { name: 'car.mp4' } },
    { id: 'draft-d', type: 'image', status: 'failed', revision: 1, text: 'Broken', error: 'Facebook rejected the request', source: { name: 'x.jpg' } },
    { id: 'draft-e', type: 'news', status: 'draft', revision: 1, text: 'News', source: { name: 'Story' } },
    { id: 'draft-z', type: 'image', status: 'deleted', revision: 4, text: 'Gone', source: { name: 'gone.jpg' } }],
  schedules: [{ id: 'sched-1', name: 'Morning tips', type: 'image', mode: 'draft', days: [0, 2, 4], time: '09:00', timezone: 'Asia/Jerusalem', enabled: true }],
  missed_runs: [{ id: 'missed-1', schedule_id: 'sched-1', slot: '2099-01-05@09:00', name: 'Morning tips', type: 'image', mode: 'draft',
    scheduled_at: '2099-01-05T07:00:00+00:00', status: 'missed' }] });

describe('who the bot answers', () => {
  it('only genuine webhook calls from listed users in private chats are handled', async () => {
    const w = await world();
    expect(await w.webhook(message({ text: 'hi' }), { secret: 'wrong' })).toBe(401);
    expect(await w.webhook(message({ text: 'hi' }), { secret: null })).toBe(401);
    expect(await w.webhook({}, { method: 'GET' })).toBe(404);
    const noSecret = await makeApp({ env: { ...ENV, TELEGRAM_WEBHOOK_SECRET: '' } });
    expect((await noSecret.call('/telegram/webhook', { method: 'POST', value: {} })).statusCode).toBe(404);
    expect(w.requests.length).toBe(0);
    // A stranger only learns their own user ID (to help with setup); nothing is read or stored.
    expect(await w.webhook(message({ text: '/start' }, from(3003)))).toBe(200);
    expect(await w.webhook(message({ text: 'publish everything' }, from(3003)))).toBe(200);
    expect(w.sent.length).toBe(1);
    expect(w.sent[0]!.text).toMatch(/3003/);
    expect(w.openai.length).toBe(0);
    expect(fs.existsSync(path.join(w.dir, 'telegram'))).toBe(false);
    // Group chats are ignored, even for the owner.
    await w.webhook({ message: { message_id: 2, from: from(), chat: { id: -5, type: 'group' }, text: 'hi' } });
    expect(w.sent.length).toBe(1);
  });

  it('Hebrew users get Hebrew bot messages', async () => {
    const w = await world();
    await w.webhook(message({ text: '/start' }, from(OWNER, 'he')));
    expect(w.sent[0]!.text).toMatch(/שלום/);
  });

  it('repeated updates, large files, unsupported files and AI failures are handled safely', async () => {
    const w = await world();
    const update = { update_id: 99999, ...message({ text: '/start' }) };
    for (let i = 0; i < 2; i++)
      await w.call('/telegram/webhook', { method: 'POST', value: update, headers: { 'x-telegram-bot-api-secret-token': SECRET } });
    expect(w.sent.length).toBe(1);
    await w.webhook(message({ video: { file_id: 'big', mime_type: 'video/mp4', file_size: 25 * 1024 * 1024 } }));
    expect(w.sent.at(-1)!.text).toMatch(/too large/);
    await w.webhook(message({ document: { file_id: 'doc', mime_type: 'application/pdf', file_name: 'notes.pdf' } }));
    expect(w.sent.at(-1)!.text).toMatch(/JPG, PNG or WebP/);
    expect(w.uploads()).toEqual([]);
    await w.webhook(message({ text: 'hello' }));
    expect(w.sent.at(-1)!.text).toMatch(/could not reach the AI/);
    expect(w.sent.some(m => /private-ai-key|provider body/.test(String(m.text)))).toBe(false);
    await w.webhook(message({ text: '/reset' }));
    expect(w.chat().messages).toEqual([]);
  });
});

describe('a photo and an approved caption', () => {
  it('is saved as a studio upload, the AI sees it, and Approve schedules the post', async () => {
    const w = await world({ ai: [call('propose_post', { caption: 'Congratulations on passing!', when: '2099-03-01T18:00' }), said('')] });
    expect(await w.webhook(photo('Student passed her test, post tomorrow at 18:00'))).toBe(200);
    // The original (largest) photo is stored exactly, in the studio's upload format.
    const [id] = w.uploads() as [string];
    const manifest = JSON.parse(fs.readFileSync(path.join(w.dir, 'uploads', id, 'manifest.json'), 'utf8'));
    expect([manifest.type, manifest.mime, manifest.size, manifest.parts]).toEqual(['image', 'image/jpeg', PHOTO.length, 1]);
    expect(manifest.sha256).toBe(createHash('sha256').update(PHOTO).digest('hex'));
    expect(new Uint8Array(fs.readFileSync(path.join(w.dir, 'uploads', id, 'part-00.bin')))).toEqual(PHOTO);
    // The AI receives the medium-size image (not a URL with the bot token) and the saved writing instructions.
    const request = w.openai[0]!;
    const user = request.messages.at(-1).content;
    expect(user[0].text).toMatch(/Student passed her test/);
    expect(user[1].image_url.url).toBe(`data:image/jpeg;base64,${Buffer.from(THUMB).toString('base64')}`);
    expect(request.messages[0].content).toContain('כללי דיוק מחייבים');
    expect(request.model).toBe('gpt-4.1-mini');
    expect(request.authorization).toBe('Bearer private-ai-key');
    expect(JSON.stringify(w.openai)).not.toContain('secret-bot-token');
    // The proposal is shown with buttons; nothing has been dispatched yet.
    const first = shown(w);
    expect(first.text).toMatch(/Congratulations on passing!/);
    expect(first.text).toMatch(/Schedule for/);
    expect(w.dispatched.length).toBe(0);
    const [ok, no] = first.reply_markup.inline_keyboard[0].map((b: Json) => b.callback_data);
    expect(no).toMatch(/^no:/);
    await w.webhook(button(ok));
    expect(w.dispatched.length).toBe(1);
    expect({ ...w.dispatched[0], id: undefined }).toEqual({ id: undefined, action: 'create_upload_draft', type: 'image', upload_id: manifest.id,
      text: 'Congratulations on passing!', description: 'Student passed her test, post tomorrow at 18:00',
      scheduled_at: '2099-03-01T16:00:00.000Z', notify_chat_id: String(OWNER), notify_language: 'en' });
    // A second tap (or Telegram repeating the tap) cannot post twice.
    await w.webhook(button(ok));
    expect(w.dispatched.length).toBe(1);
    expect(w.sent.at(-1)!.text).toMatch(/no longer available/);
    expect(w.chat().upload).toBeNull();
  });

  it('is saved as a draft by the real runner and studio, without the AI and without posting', async () => {
    const data = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 10, g: 120, b: 200 } } }).jpeg().toBuffer();
    const facebookCalls: unknown[] = [];
    let runner!: Runner;
    const w = await world({ photo: data, ai: [call('propose_post', { caption: '  Caption approved in Telegram  ', when: '2099-03-01T18:00' }), said('')],
      dispatch: command => { void runner.command(command); } });
    const media = new MediaService({ fbGraphVersion: 'v23.0', fbPageAccessToken: 't', fbPageId: 'p', igUserId: '' } as any, w.store, {
      facebook: { postPhotoToPage: async (...args: unknown[]) => { facebookCalls.push(args); return { id: '1_2' }; } } as any,
      text: { uploadText: async () => { throw new Error('The AI must not be called'); } } as any,
      gatewayUrl: () => 'https://gateway.example' });
    const studio = new Studio(w.store, () => media as StudioMedia, { log: () => {} });
    runner = new Runner(studio, w.store, { env: () => ({}), settingsEnv: () => ({}), log: () => {}, notify: async () => {} });
    await w.webhook(photo('Parking practice'));
    await approve(w);
    await runner.idle();
    const { state } = await w.store.read();
    expect(state.drafts.length).toBe(1);
    const draft = state.drafts[0];
    expect([draft.status, draft.text, draft.scheduled_at]).toEqual(['scheduled', 'Caption approved in Telegram', '2099-03-01T16:00:00+00:00']);
    expect([draft.source.origin, draft.source.description]).toEqual(['telegram', 'Parking practice']);
    expect(draft.id).toMatch(/^telegram-/);
    expect(facebookCalls.length).toBe(0);
  });

  it('chat history lets the owner revise; Cancel and old suggestions change nothing', async () => {
    const w = await world({ ai: [call('propose_post', { caption: 'First caption', when: 'draft' }), said('Here you go.'),
      call('propose_post', { caption: 'Funnier caption', when: 'now' }), said('')] });
    await w.webhook(photo());
    const first = shown(w).reply_markup.inline_keyboard[0][0].callback_data;
    await w.webhook(message({ text: 'make it funnier and post it now' }));
    const second = w.openai.at(-2)!;
    expect(second.messages.some((m: Json) => m.role === 'assistant' && String(m.content).includes('First caption'))).toBe(true);
    expect(second.messages[0].content).toContain('First caption');
    // Only the newest suggestion can be approved.
    await w.webhook(button(first));
    expect(w.dispatched.length).toBe(0);
    const latest = shown(w);
    expect(latest.text).toMatch(/Funnier caption[\s\S]*Publish now/);
    const [ok, no] = latest.reply_markup.inline_keyboard[0].map((b: Json) => b.callback_data);
    await w.webhook(button(no));
    expect(w.sent.at(-1)!.text).toMatch(/Cancelled/);
    await w.webhook(button(ok));
    expect(w.dispatched.length).toBe(0);
  });

  it('an expired suggestion cannot be approved', async () => {
    const w = await world({ ai: [call('propose_post', { caption: 'Caption', when: 'draft' }), said('')] });
    await w.webhook(photo());
    const ok = shown(w).reply_markup.inline_keyboard[0][0].callback_data;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
      await w.webhook(button(ok));
    } finally { vi.useRealTimers(); }
    expect(w.dispatched.length).toBe(0);
  });

  it('a suggestion saved by the previous bot version cannot be approved', async () => {
    const w = await world();
    await w.webhook(message({ text: '/reset' }));
    const chat = w.chat();
    chat.pending = { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', action: 'unschedule', draft_id: 'draft-a', revision: 3,
      expires_at: new Date(Date.now() + 60000).toISOString() };
    fs.writeFileSync(path.join(w.dir, 'telegram', `chat-${OWNER}.json`), JSON.stringify(chat));
    await w.webhook(button('ok:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'));
    expect(w.dispatched.length).toBe(0);
    expect(w.sent.at(-1)!.text).toMatch(/no longer available/);
  });

  it('posting needs a photo or video, and past times are refused', async () => {
    const w = await world({ ai: [call('propose_post', { caption: 'No media', when: 'now' }), said('Please send a photo first.')] });
    await w.webhook(message({ text: 'write a post' }));
    expect(JSON.parse(w.openai[1]!.messages.at(-1).content).error).toMatch(/no photo/);
    expect(w.sent.some(m => m.reply_markup)).toBe(false);
    expect(w.sent.at(-1)!.text).toBe('Please send a photo first.');
    const later = await world({ ai: [call('propose_post', { caption: 'Late', when: '2001-01-01T10:00' }), said('When?')] });
    await later.webhook(photo());
    expect(JSON.parse(later.openai[1]!.messages.at(-1).content).error).toMatch(/passed/);
    expect(later.sent.some(m => m.reply_markup)).toBe(false);
  });
});

describe('the AI and the studio', () => {
  it('lists posts and schedules, but never deleted posts, and shows full captions on request', async () => {
    const w = await world({ state: busyState(), ai: [calls(['list_posts', {}], ['list_posts', { filter: 'attention' }], ['list_posts', { filter: 'published' }],
      ['get_post', { post_id: 'draft-a' }], ['get_post', { post_id: 'draft-z' }], ['list_schedules', {}]), said('Here is everything.')] });
    await w.webhook(message({ text: 'what do I have?' }));
    const [open, attention, published, full, gone, schedules] = toolResults(w) as [Json, Json, Json, Json, Json, Json];
    expect(open.posts.map((p: Json) => p.id)).toEqual(['draft-a', 'draft-c', 'draft-d', 'draft-e']);
    expect(open.posts[0].scheduled_for).toBe(formatted('2099-03-02T08:00:00Z'));
    expect(attention.posts.map((p: Json) => p.id)).toEqual(['draft-d']);
    expect(attention.posts[0].problem).toBe('Facebook rejected the request');
    expect(attention.missed_runs.map((r: Json) => r.missed_id)).toEqual(['missed-1']);
    expect(published.posts.map((p: Json) => p.id)).toEqual(['draft-b']);
    expect(full.caption).toBe('Morning post');
    expect(gone.error).toMatch(/no post/);
    expect(schedules.schedules[0]).toEqual({ schedule_id: 'sched-1', name: 'Morning tips', format: 'image', days: ['mon', 'wed', 'fri'],
      time: '09:00', timezone: 'Asia/Jerusalem', mode: 'draft', on: true, next_run: schedules.schedules[0].next_run });
    expect(schedules.schedules[0].next_run).toBeTruthy();
    expect(w.dispatched.length).toBe(0);
    expect(w.sent.some(m => m.reply_markup)).toBe(false);
  });

  it('rescheduling a planned post needs no new photo and sends one approved command', async () => {
    const w = await world({ state: busyState(), ai: [call('list_posts', { filter: 'scheduled' }),
      call('propose_edit', { post_id: 'draft-a', when: '2099-03-19T18:00' }), said('')] });
    await w.webhook(message({ text: 'Change the schedule of the previous post to the 19th at 18:00' }));
    expect(shown(w).text).toMatch(/Change this post\?[\s\S]*New time:[\s\S]*Morning post/);
    expect(w.dispatched.length).toBe(0);
    await approve(w);
    expect({ ...w.dispatched[0], id: undefined }).toEqual({ id: undefined, action: 'schedule_draft', draft_id: 'draft-a', revision: 3,
      scheduled_at: '2099-03-19T16:00:00.000Z', notify_chat_id: String(OWNER), notify_language: 'en' });
    expect(w.dispatched[0]!.id).toMatch(/^telegram-/);
  });

  it('one edit can change the caption with a new time, publish now, unschedule, or keep the time', async () => {
    const cases: [Json, Json, RegExp][] = [
      [{ caption: 'Shorter caption', when: 'now' }, { action: 'publish', text: 'Shorter caption' }, /Publish now[\s\S]*New caption:\nShorter caption/],
      [{ when: 'draft' }, { action: 'cancel_draft' }, /Unschedule it/],
      [{ caption: 'Only the words' }, { action: 'save_draft', text: 'Only the words' }, /stays scheduled/],
    ];
    for (const [args, expected, text] of cases) {
      const w = await world({ state: busyState(), ai: [call('propose_edit', { post_id: 'draft-a', ...args }), said('')] });
      await w.webhook(message({ text: 'change it' }));
      expect(shown(w).text).toMatch(text);
      await approve(w);
      const sent = w.dispatched[0]!;
      expect({ action: sent.action, draft_id: sent.draft_id, ...(expected.text ? { text: sent.text } : {}) }).toEqual({ draft_id: 'draft-a', ...expected });
    }
  });

  it('refuses edits for published, deleted, unknown or unchanged posts, and media needs a sent photo', async () => {
    const w = await world({ state: busyState(), ai: [calls(['propose_edit', { post_id: 'draft-b', caption: 'x' }], ['propose_edit', { post_id: 'draft-z', caption: 'x' }],
      ['propose_edit', { post_id: 'nope', caption: 'x' }], ['propose_edit', { post_id: 'draft-c' }], ['propose_edit', { post_id: 'draft-c', when: 'draft' }],
      ['propose_edit', { post_id: 'draft-c', replace_media: true }], ['propose_edit', { post_id: 'draft-c', when: '2001-01-01T10:00' }],
      ['propose_delete', { post_id: 'draft-b' }]), said('Which post?')] });
    await w.webhook(message({ text: 'change it' }));
    const errors = toolResults(w).map(r => r.error);
    expect(errors[0]).toMatch(/published/);
    expect(errors[1]).toMatch(/no post/);
    expect(errors[2]).toMatch(/no post/);
    expect(errors[3]).toMatch(/Nothing would change/);
    expect(errors[4]).toMatch(/Nothing would change/);
    expect(errors[5]).toMatch(/has not sent a photo/);
    expect(errors[6]).toMatch(/passed/);
    expect(errors[7]).toMatch(/published/);
    expect(w.sent.some(m => m.reply_markup)).toBe(false);
  });

  it('a photo sent in the chat can replace a saved post\'s media, keeping its caption', async () => {
    const w = await world({ state: busyState(), ai: [said('Should I write a new post or use it for a saved one?'),
      call('propose_edit', { post_id: 'draft-e', replace_media: true }), call('propose_edit', { post_id: 'draft-a', replace_media: true, when: '2099-05-01T10:00' }),
      call('propose_edit', { post_id: 'draft-a', replace_media: true }), said('')] });
    await w.webhook(photo());
    const upload = w.chat().upload.id;
    await w.webhook(message({ text: 'use this photo for the Monday post' }));
    const errors = toolResults(w).map(r => r.error);
    expect(errors[0]).toMatch(/News posts/);
    expect(errors[1]).toMatch(/Replace the photo or video first/);
    expect(shown(w).text).toMatch(/Replace its photo or video[\s\S]*stays scheduled[\s\S]*Morning post/);
    await approve(w);
    expect({ ...w.dispatched[0], id: undefined, notify_chat_id: undefined, notify_language: undefined }).toEqual({ id: undefined, notify_chat_id: undefined,
      notify_language: undefined, action: 'replace_media', draft_id: 'draft-a', revision: 3, text: 'Morning post', type: 'image', upload_id: upload });
    expect(w.chat().upload).toBeNull();
  });

  it('posts can be deleted and new drafts generated from Drive, Forms or the news, after approval', async () => {
    const w = await world({ state: busyState(), ai: [call('propose_delete', { post_id: 'draft-c' }), said(''),
      call('propose_generate', { format: 'news', style: 'nonsense' }), call('propose_generate', { format: 'news', style: 'funny' }), said('')] });
    await w.webhook(message({ text: 'delete the video draft' }));
    expect(shown(w).text).toMatch(/Delete this post\?[\s\S]*Saved draft/);
    await approve(w);
    expect([w.dispatched[0]!.action, w.dispatched[0]!.draft_id, w.dispatched[0]!.revision]).toEqual(['delete_draft', 'draft-c', 2]);
    await w.webhook(message({ text: 'make a funny news post' }));
    expect(toolResults(w)[0]!.error).toMatch(/Choose a style/);
    expect(shown(w).text).toMatch(/new news draft in a funny style/);
    await approve(w);
    expect([w.dispatched[1]!.action, w.dispatched[1]!.type, w.dispatched[1]!.caption_style]).toEqual(['generate', 'news', 'funny']);
    // The new post's id is remembered, so a later "the previous post" can find it.
    expect(w.chat().messages.at(-1).content).toContain(w.dispatched[1]!.id);
  });

  it('recurring schedules can be created, changed, paused, resumed and deleted after approval', async () => {
    const w = await world({ state: busyState(), ai: [
      call('propose_schedule', { name: 'Evening', format: 'video' }),
      call('propose_schedule', { name: 'Evening', format: 'video', days: ['sun', 'thu'], time: '9:30', mode: 'publish' }), said(''),
      call('propose_schedule', { schedule_id: 'sched-1', time: '09:00' }), call('propose_schedule', { schedule_id: 'sched-1', time: '10:15', days: ['tue'] }), said(''),
      call('propose_schedule_switch', { schedule_id: 'sched-1', on: true }), call('propose_schedule_switch', { schedule_id: 'sched-1', on: false }), said(''),
      call('propose_delete_schedule', { schedule_id: 'sched-1' }), said('')] });
    await w.webhook(message({ text: 'new schedule' }));
    expect(toolResults(w)[0]!.error).toMatch(/needs: days, time, mode/);
    expect(shown(w).text).toMatch(/Create this recurring schedule\?[\s\S]*Days: Thu, Sun[\s\S]*Time: 09:30[\s\S]*without review/);
    await approve(w);
    expect(w.dispatched[0]!.schedule).toEqual({ name: 'Evening', type: 'video', mode: 'publish', days: [3, 6], time: '09:30',
      timezone: 'Asia/Jerusalem', enabled: true });
    expect(w.dispatched[0]!.schedule_id).toBeUndefined();
    await w.webhook(message({ text: 'move morning tips to tuesday 10:15' }));
    expect(toolResults(w)[0]!.error).toMatch(/Nothing would change/);
    expect(shown(w).text).toMatch(/Change the schedule "Morning tips"/);
    await approve(w);
    const changed = w.dispatched[1]!;
    expect([changed.action, changed.schedule_id, changed.schedule.time, changed.schedule.days, changed.schedule.mode]).toEqual(['save_schedule', 'sched-1', '10:15', [1], 'draft']);
    await w.webhook(message({ text: 'pause it' }));
    expect(toolResults(w)[0]!.error).toMatch(/already on/);
    await approve(w);
    expect([w.dispatched[2]!.action, w.dispatched[2]!.enabled]).toEqual(['toggle_schedule', false]);
    await w.webhook(message({ text: 'delete it' }));
    await approve(w);
    expect([w.dispatched[3]!.action, w.dispatched[3]!.schedule_id]).toEqual(['delete_schedule', 'sched-1']);
  });

  it('missed runs can be recovered, due tasks run, and only one change waits at a time', async () => {
    const w = await world({ state: busyState(), ai: [call('propose_missed', { missed_id: 'nope' }), call('propose_missed', { missed_id: 'missed-1' }),
      call('propose_run_due', {}), said(''), call('propose_run_due', {}), said('')] });
    await w.webhook(message({ text: 'fix the missed post and run everything' }));
    const results = toolResults(w);
    expect(results[0]!.error).toMatch(/no missed run/);
    expect(results[2]!.error).toMatch(/already waiting/);
    expect(shown(w).text).toMatch(/missed post from "Morning tips"/);
    await approve(w);
    expect([w.dispatched[0]!.action, w.dispatched[0]!.missed_id]).toEqual(['recover_missed', 'missed-1']);
    await w.webhook(message({ text: 'now run due tasks' }));
    await approve(w);
    expect(w.dispatched[1]!.action).toBe('run_due');
  });

  it('a new post can go to Facebook, Instagram or both, within Instagram\'s limits', async () => {
    const w = await world({ ai: [calls(['propose_post', { caption: 'x'.repeat(2201), when: 'draft', targets: ['instagram'] }],
      ['propose_post', { caption: 'Hi', when: 'draft', targets: ['tiktok'] }], ['propose_post', { caption: 'Hi', when: 'draft', targets: [] }],
      ['propose_post', { caption: 'Both please', when: 'now', targets: ['instagram', 'facebook'] }]), said('')] });
    await w.webhook(photo());
    const errors = toolResults(w).map(r => r.error);
    expect(errors[0]).toMatch(/2,200/);
    expect(errors[1]).toMatch(/facebook, instagram or both/);
    expect(errors[2]).toMatch(/facebook, instagram or both/);
    expect(shown(w).text).toMatch(/Both please[\s\S]*Publish now\n— Post to: Facebook and Instagram/);
    // The AI is told how to ask and what Instagram cannot take.
    expect(w.openai[0]!.messages[0].content).toMatch(/Facebook, Instagram or both\?[\s\S]*news posts skip Instagram[\s\S]*2,200 characters/);
    await approve(w);
    expect([w.dispatched[0]!.action, w.dispatched[0]!.publish, w.dispatched[0]!.targets]).toEqual(['create_upload_draft', true, ['facebook', 'instagram']]);
    // Not said: Facebook only, and the command has no targets (the studio's default).
    const plain = await world({ ai: [call('propose_post', { caption: 'Plain', when: 'draft' }), said('')] });
    await plain.webhook(photo());
    expect(shown(plain).text).toMatch(/— Post to: Facebook$/);
    await approve(plain);
    expect(plain.dispatched[0]!.targets).toBeUndefined();
  });

  it('edits and schedules can change their networks; news cannot go to Instagram alone', async () => {
    const w = await world({ state: busyState(), ai: [calls(['propose_edit', { post_id: 'draft-e', targets: ['instagram'] }],
      ['propose_edit', { post_id: 'draft-c', targets: ['facebook'] }], ['propose_edit', { post_id: 'draft-e', targets: ['facebook', 'instagram'] }]), said(''),
      call('propose_schedule', { schedule_id: 'sched-1', targets: ['instagram'] }), said('')] });
    await w.webhook(message({ text: 'post the news on instagram too' }));
    const errors = toolResults(w).map(r => r.error);
    expect(errors[0]).toMatch(/News posts share a link/);
    expect(errors[1]).toMatch(/Nothing would change/);
    expect(shown(w).text).toMatch(/• Post to: Facebook and Instagram\nInstagram is skipped for news/);
    await approve(w);
    expect([w.dispatched[0]!.action, w.dispatched[0]!.draft_id, w.dispatched[0]!.targets]).toEqual(['save_draft', 'draft-e', ['facebook', 'instagram']]);
    await w.webhook(message({ text: 'morning tips only on instagram' }));
    expect(shown(w).text).toMatch(/Change the schedule "Morning tips"[\s\S]*Post to: Instagram$/);
    await approve(w);
    expect([w.dispatched[1]!.action, w.dispatched[1]!.schedule_id, w.dispatched[1]!.schedule.targets]).toEqual(['save_schedule', 'sched-1', ['instagram']]);
    // Publishing now with a new network sends the networks with the command.
    const now = await world({ state: busyState(), ai: [call('propose_edit', { post_id: 'draft-a', when: 'now', targets: ['instagram'] }), said('')] });
    await now.webhook(message({ text: 'post it on instagram now' }));
    await approve(now);
    expect([now.dispatched[0]!.action, now.dispatched[0]!.targets]).toEqual(['publish', ['instagram']]);
  });

  it('a new schedule posts to Facebook unless told otherwise', async () => {
    const w = await world({ state: busyState(), ai: [call('propose_schedule', { name: 'Reels', format: 'video', days: ['mon'], time: '10:00', mode: 'draft',
      targets: ['facebook', 'instagram'] }), said('')] });
    await w.webhook(message({ text: 'new schedule for both' }));
    await approve(w);
    expect(w.dispatched[0]!.schedule.targets).toEqual(['facebook', 'instagram']);
    const plain = await world({ state: busyState(), ai: [call('propose_schedule', { name: 'Tips', format: 'image', days: ['mon'], time: '10:00', mode: 'draft' }), said('')] });
    await plain.webhook(message({ text: 'new schedule' }));
    expect(shown(plain).text).toMatch(/Post to: Facebook$/);
    await approve(plain);
    expect(plain.dispatched[0]!.schedule.targets).toBeUndefined();
  });

  it('get_post shows the networks and the Instagram link, problem or skipped note', async () => {
    const state = busyState();
    state.drafts.push(
      { id: 'ig-ok', type: 'image', status: 'published', revision: 1, text: 'A', targets: ['facebook', 'instagram'],
        facebook_url: 'https://www.facebook.com/1_2', instagram: { status: 'published', id: '9', url: 'https://www.instagram.com/p/abc/' } },
      { id: 'ig-news', type: 'news', status: 'published', revision: 1, text: 'B', targets: ['facebook', 'instagram'],
        facebook_url: 'https://www.facebook.com/3_4', instagram: { status: 'skipped', reason: 'link' } },
      { id: 'ig-bad', type: 'image', status: 'published', revision: 1, text: 'C', targets: ['facebook', 'instagram'],
        instagram: { status: 'failed', error: 'Instagram rejected the photo' } });
    const w = await world({ state, ai: [calls(['get_post', { post_id: 'ig-ok' }], ['get_post', { post_id: 'ig-news' }], ['get_post', { post_id: 'ig-bad' }],
      ['get_post', { post_id: 'draft-a' }]), said('Here.')] });
    await w.webhook(message({ text: 'show them' }));
    const [ok, news, bad, old] = toolResults(w) as [Json, Json, Json, Json];
    expect([ok.posts_to, ok.instagram, ok.instagram_url]).toEqual([['facebook', 'instagram'], 'published', 'https://www.instagram.com/p/abc/']);
    expect(news.instagram).toMatch(/skipped: link post/);
    expect([bad.instagram, bad.instagram_problem]).toEqual(['failed', 'Instagram rejected the photo']);
    expect([old.posts_to, old.instagram]).toEqual([['facebook'], undefined]);
  });

  it('a reasoning model that needs reasoning turned off for tools is retried once with it off', async () => {
    const requests: Json[] = [];
    const w = await world({ state: stateOf({ ai_settings: { model: 'reasoning-model' } }), openaiAnswer: (_url, body) => {
      requests.push(body);
      if (body.reasoning_effort !== 'none') return Response.json({ error: { message: "Function tools with reasoning_effort are not supported for reasoning-model in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'." } }, { status: 400 });
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'Hello!' } }] });
    } });
    await w.webhook(message({ text: 'hi' }));
    await w.webhook(message({ text: 'again' }));
    expect(requests.map(r => r.reasoning_effort ?? null)).toEqual([null, 'none', 'none']);
    expect(requests.every(r => r.model === 'reasoning-model' && r.tools.length === 13)).toBe(true);
    // A bot-only model takes priority over the studio's shared model.
    w.env.TELEGRAM_OPENAI_MODEL = 'bot-model';
    await w.webhook(message({ text: 'third' }));
    expect(requests.at(-1)!.model).toBe('bot-model');
    expect(w.sent.filter(m => m.method === 'sendMessage').map(m => m.text)).toEqual(['Hello!', 'Hello!', 'Hello!']);
  });

  it('asks the OpenAI-compatible server set in OPENAI_BASE_URL', async () => {
    const w = await world({ env: { OPENAI_BASE_URL: 'https://litellm.example.com/v1/' }, ai: [said('Hi from LiteLLM')] });
    await w.webhook(message({ text: 'hi' }));
    expect(w.openai.map(r => r.url)).toEqual(['https://litellm.example.com/v1/chat/completions']);
    expect(w.sent.some(m => m.method === 'sendMessage' && m.text === 'Hi from LiteLLM')).toBe(true);
  });

  it('the dashboard command check accepts bot commands and rejects malformed ones', async () => {
    const w = await world();
    const token = await w.login();
    const good = { id: 'telegram-1', action: 'create_upload_draft', type: 'video', upload_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      text: 'Caption', publish: true, notify_chat_id: '1001', notify_language: 'he' };
    expect((await w.call('/api/commands', { method: 'POST', token, value: good })).statusCode).toBe(204);
    expect(w.dispatched).toEqual([good]);
    for (const bad of [{ type: 'news' }, { text: '' }, { upload_id: '../x' }, { publish: 'yes' }, { scheduled_at: '2099-01-01T00:00:00Z' },
      { notify_chat_id: 'abc' }, { notify_language: 'fr' }])
      expect((await w.call('/api/commands', { method: 'POST', token, value: { ...good, ...bad } })).statusCode, JSON.stringify(bad)).toBe(400);
  });
});

describe('Settings: Telegram bot', () => {
  it('needs a studio session and never returns keys', async () => {
    const w = await world();
    for (const [url, method] of [['/api/telegram', 'GET'], ['/api/telegram', 'PUT'], ['/api/telegram/connect', 'POST']] as const)
      expect((await w.api(url, null, { method, value: method === 'PUT' ? {} : undefined })).statusCode).toBe(401);
    const token = await w.login();
    const status = (await w.api('/api/telegram', token)).json();
    expect([status.enabled, status.users, status.token_set, status.openai_key_set]).toEqual([true, [String(OWNER), '2002'], true, true]);
    const text = JSON.stringify(status);
    expect(text).not.toMatch(/secret-bot-token|private-ai-key/);
    expect(text).not.toContain(SECRET);
  });

  it('saved users, model and pause switch apply to the bot on the next message', async () => {
    const w = await world({ ai: [said('Hi from the new model')] });
    const token = await w.login();
    const saved = await w.api('/api/telegram', token, { method: 'PUT', value: { revision: 0, users: ['3003'], model: 'bot-model' } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().users).toEqual(['3003']);
    // The owner from the server setting is no longer allowed; the new user is.
    await w.webhook(message({ text: 'hello' }));
    expect(w.openai.length).toBe(0);
    const newUser = from(3003);
    await w.webhook(message({ text: 'hello' }, newUser));
    expect(w.openai.at(-1)!.model).toBe('bot-model');
    // A second save must start from the latest revision.
    expect((await w.api('/api/telegram', token, { method: 'PUT', value: { revision: 0, enabled: false } })).statusCode).toBe(409);
    expect((await w.api('/api/telegram', token, { method: 'PUT', value: { revision: 1, enabled: false } })).statusCode).toBe(200);
    const before = w.openai.length;
    await w.webhook(message({ text: 'are you there?' }, newUser));
    expect(w.openai.length).toBe(before);
    expect(w.sent.at(-1)!.text).toMatch(/paused/);
  });

  it('a new bot token and OpenAI key are checked, saved as plain JSON, used by the bot, and connect the webhook', async () => {
    const w = await world({ ai: [said('Using the saved key')] });
    const token = await w.login();
    const newToken = '999999:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    for (const bad of [{ TELEGRAM_BOT_TOKEN: 'not-a-token' }, { OPENAI_API_KEY: 'short' }, { users: ['abc'] }, { model: 'bad model!' }, { extra: true }])
      expect((await w.api('/api/telegram', token, { method: 'PUT', value: { revision: 0, ...bad } })).statusCode, JSON.stringify(bad)).toBe(400);
    const saved = await w.api('/api/telegram', token, { method: 'PUT', value: { revision: 0, TELEGRAM_BOT_TOKEN: newToken, OPENAI_API_KEY: 'sk-new-dashboard-key-1234567890' } });
    expect(saved.statusCode).toBe(200);
    const status = saved.json();
    expect([status.bot.username, status.connected]).toEqual(['new_bot', true]);
    const hook = w.sent.find(m => m.method === 'setWebhook' && m.token === newToken)!;
    expect([hook.url, hook.secret_token]).toEqual(['https://gateway.example/telegram/webhook', SECRET]);
    const stored = fs.readFileSync(path.join(w.dir, 'telegram', 'settings.json'), 'utf8');
    expect(JSON.parse(stored).secrets).toEqual({ TELEGRAM_BOT_TOKEN: newToken, OPENAI_API_KEY: 'sk-new-dashboard-key-1234567890' });
    // Show: only for a signed-in owner.
    expect((await w.api('/api/telegram/TELEGRAM_BOT_TOKEN/value', null)).statusCode).toBe(401);
    expect((await w.api('/api/telegram/TELEGRAM_BOT_TOKEN/value', token)).json()).toEqual({ value: newToken });
    expect((await w.api('/api/telegram/OPENAI_API_KEY/value', token)).json()).toEqual({ value: 'sk-new-dashboard-key-1234567890' });
    expect((await w.api('/api/telegram/STUDIO_PASSWORD/value', token)).statusCode).toBe(404);
    await w.webhook(message({ text: 'hello' }));
    expect(w.openai.map(r => r.authorization)).toEqual(['Bearer sk-new-dashboard-key-1234567890']);
    expect(w.sent.some(m => m.token === newToken && m.method === 'sendMessage' && m.text === 'Using the saved key')).toBe(true);
  });

  it('the bot uses the studio\'s one OpenAI key saved in Settings, with no key of its own', async () => {
    const w = await world({ env: { OPENAI_API_KEY: '' }, ai: [said('Hi')] });
    const token = await w.login();
    expect((await w.api('/api/telegram', token)).json().openai_key_set).toBe(false);
    writeSecret(w.env, 'OPENAI_API_KEY', 'sk-main-studio-key-1234567890');
    expect((await w.api('/api/telegram', token)).json().openai_key_set).toBe(true);
    await w.webhook(message({ text: 'hello' }));
    expect(w.openai.map(r => r.authorization)).toEqual(['Bearer sk-main-studio-key-1234567890']);
    expect(fs.existsSync(path.join(w.dir, 'telegram', 'settings.json'))).toBe(false);
  });

  it('an older saved bot key still works and is used before the main key', async () => {
    const w = await world({ ai: [said('Hi')] });
    const token = await w.login();
    writeSecret(w.env, 'OPENAI_API_KEY', 'sk-main-studio-key-1234567890');
    fs.mkdirSync(path.join(w.dir, 'telegram'), { recursive: true });
    fs.writeFileSync(path.join(w.dir, 'telegram', 'settings.json'), JSON.stringify({ revision: 1, secrets: { OPENAI_API_KEY: 'sk-old-bot-key-1234567890' } }));
    await w.webhook(message({ text: 'hello' }));
    expect(w.openai.map(r => r.authorization)).toEqual(['Bearer sk-old-bot-key-1234567890']);
    expect((await w.api('/api/telegram', token)).json().openai_key_set).toBe(true);
  });

  it('saving a new main key or base URL replaces an older bot-only copy', async () => {
    const w = await world({ ai: [said('Hi')] });
    const token = await w.login();
    fs.mkdirSync(path.join(w.dir, 'telegram'), { recursive: true });
    fs.writeFileSync(path.join(w.dir, 'telegram', 'settings.json'), JSON.stringify({ revision: 1,
      secrets: { OPENAI_API_KEY: 'sk-old-bot-key-1234567890', TELEGRAM_BOT_TOKEN: '123:secret-bot-token' }, openai_base: 'https://old.example/v1' }));
    expect((await w.api('/api/secrets/OPENAI_API_KEY', token, { method: 'PUT', value: { value: 'sk-new-main-key-1234567890' } })).statusCode).toBe(204);
    expect((await w.api('/api/secrets/OPENAI_BASE_URL', token, { method: 'PUT', value: { value: 'https://new.example/v1' } })).statusCode).toBe(204);
    const stored = JSON.parse(fs.readFileSync(path.join(w.dir, 'telegram', 'settings.json'), 'utf8'));
    expect(stored.secrets).toEqual({ TELEGRAM_BOT_TOKEN: '123:secret-bot-token' });
    expect(stored.openai_base).toBeUndefined();
    await w.webhook(message({ text: 'hello' }));
    expect(w.openai.map(r => r.authorization)).toEqual(['Bearer sk-new-main-key-1234567890']);
  });

  it('the saved settings are captured when the page first asks for the state', async () => {
    const w = await world({ env: { FB_PAGE_ID: '98765' } });
    const token = await w.login();
    const state = (await w.api('/api/state', token)).json();
    expect(state.connection_settings.values.FB_PAGE_ID).toBe('98765');
  });

  it('connects with the saved token', async () => {
    const w = await world({ env: { STUDIO_SETTINGS_KEY: '', SETTINGS_KEY: SETTINGS_KEY } });
    const token = await w.login();
    const saved = await w.api('/api/telegram', token, { method: 'PUT', value: { revision: 0, OPENAI_API_KEY: 'sk-sealed-with-old-key-123456' } });
    expect(saved.statusCode).toBe(200);
    const connect = await w.api('/api/telegram/connect', token, { method: 'POST' });
    expect(connect.statusCode).toBe(200);
    expect(w.sent.find(m => m.method === 'setWebhook')!.token).toBe('123:secret-bot-token');
    expect((await w.api('/api/telegram', token)).json().openai_key_set).toBe(true);
  });
});
