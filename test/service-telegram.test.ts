// Drafts approved in the Telegram bot and the messages sent back to the chat.
// Python twin: tests/test_telegram.py.
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { beforeEach, describe, expect, it } from 'vitest';
import { MediaService, Studio, type StudioMedia } from '../lib/studio.ts';
import { message, notify } from '../lib/telegram.ts';
import { MemoryStore } from './memory-store.ts';

type Json = Record<string, any>;
const UPLOAD_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const utc = (...p: [number, number, number, number, number]): Date => new Date(Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4]));

let store: MemoryStore;
let app: Studio;
let data: Buffer;
let facebookCalls: [Json, Uint8Array, string][];
let now: Date;

const readBack = async () => new Response(JSON.stringify({ id: '1_2', permalink_url: 'https://www.facebook.com/1_2', is_published: true }), { status: 200 });

beforeEach(async () => {
  data = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 10, g: 120, b: 200 } } }).png().toBuffer();
  store = new MemoryStore();
  const manifest = { id: UPLOAD_ID, name: 'photo.png', type: 'image', mime: 'image/png', size: data.length, parts: 1,
    sha256: createHash('sha256').update(data).digest('hex') };
  store.files[`uploads/${UPLOAD_ID}/manifest.json`] = Buffer.from(JSON.stringify(manifest));
  store.files[`uploads/${UPLOAD_ID}/part-00.bin`] = data;
  facebookCalls = [];
  now = utc(2026, 10, 1, 8, 0);
  const config = { fbGraphVersion: 'v23.0', fbPageAccessToken: 't', fbPageId: 'p', igUserId: 'ig' } as any;
  const media = new MediaService(config, store, {
    facebook: { postPhotoToPage: async (c: Json, bytes: Uint8Array, text: string) => { facebookCalls.push([c, bytes, text]); return { id: '1_2' }; } } as any,
    text: { uploadText: async () => { throw new Error('The AI must not be called'); } } as any,
    gatewayUrl: () => 'https://gateway.example',
    fetch: readBack as any,
  });
  app = new Studio(store, () => media as StudioMedia, { clock: () => now, log: () => {} });
});

const command = (extra: Json = {}): Json => ({ id: 'telegram-1111-2222', action: 'create_upload_draft', type: 'image', upload_id: UPLOAD_ID,
  text: '  Caption approved in Telegram  ', notify_chat_id: '42', ...extra });

describe('drafts approved in the bot', () => {
  it('saves the approved caption without the AI, schedules it and publishes it later', async () => {
    await app.command(command({ scheduled_at: '2099-01-01T10:00:00Z', description: 'Parking practice' }));
    await app.command(command({ scheduled_at: '2099-01-01T10:00:00Z' }));
    expect(store.state.drafts).toHaveLength(1);
    const draft = store.state.drafts[0];
    expect([draft.status, draft.text, draft.scheduled_at]).toEqual(['scheduled', 'Caption approved in Telegram', '2099-01-01T10:00:00+00:00']);
    expect([draft.source.origin, draft.source.description]).toEqual(['telegram', 'Parking practice']);
    expect(draft.has_preview).toBe(true);
    expect(store.files[`previews/${draft.id}.jpg`]![0]).toBe(0xff);
    expect(message(command(), store.state)).toContain('2099');
    await app.tick(utc(2099, 1, 1, 10, 30));
    expect(facebookCalls).toHaveLength(1);
    expect(facebookCalls[0]![2]).toBe('Caption approved in Telegram');
    expect(Buffer.from(facebookCalls[0]![1]).equals(data)).toBe(true);
  });

  it('publishes now, or saves a draft', async () => {
    await app.command(command({ id: 'telegram-draft-0001' }));
    expect(store.state.drafts[0].status).toBe('draft');
    expect(message(command({ id: 'telegram-draft-0001' }), store.state)).toBe('Saved as a draft in Alfred Studio.');
    await app.command(command({ publish: true }));
    const draft = store.state.drafts.find((d: Json) => d.id === 'telegram-1111-2222');
    expect(draft.status).toBe('published');
    expect(message(command(), store.state)).toContain('facebook.com');
  });

  it('refuses invalid requests before the media is read', async () => {
    const bad: Json[] = [{ type: 'question' }, { text: '  ' }, { text: 'x'.repeat(12001) }, { upload_id: '../state.json' },
      { scheduled_at: '2000-01-01T10:00:00Z' }, { scheduled_at: '2099-01-01T10:00:00Z', publish: true }];
    for (const [i, extra] of bad.entries())
      await expect(app.command(command({ id: `telegram-bad-${i}-xx`, ...extra }))).rejects.toThrow();
    expect(store.state.drafts).toEqual([]);
  });

  it('refuses a changed upload', async () => {
    store.files[`uploads/${UPLOAD_ID}/part-00.bin`] = Buffer.alloc(data.length, 'x');
    await expect(app.command(command())).rejects.toThrow();
    expect(store.state.drafts).toEqual([]);
  });
});

describe('messages for the chat', () => {
  it('for changes approved in the bot', async () => {
    await app.command(command({ scheduled_at: '2099-01-01T10:00:00Z' }));
    const draft = store.state.drafts[0];
    const moved = { id: 'telegram-move-0001', action: 'schedule_draft', draft_id: draft.id, revision: 1,
      scheduled_at: '2099-02-03T16:00:00Z', notify_language: 'he' };
    await app.command(moved);
    expect(message(moved, store.state)).toBe('תוזמן ל-03/02/2099 18:00.');
    await app.command({ id: 'telegram-save-0001', action: 'save_schedule', schedule: { name: 'Morning tips', type: 'image',
      mode: 'draft', days: [0], time: '09:00', timezone: 'Asia/Jerusalem' } });
    const schedule = store.state.schedules[0];
    const cases: [Json, string][] = [
      [{ action: 'delete_draft', draft_id: draft.id }, 'The post was deleted.'],
      [{ id: 'telegram-save-0001', action: 'save_schedule', schedule: { name: 'Morning tips' } }, 'The schedule "Morning tips" was saved.'],
      [{ action: 'toggle_schedule', schedule_id: schedule.id, enabled: false }, 'The schedule "Morning tips" is paused.'],
      [{ action: 'toggle_schedule', schedule_id: schedule.id, enabled: true }, 'The schedule "Morning tips" is on again.'],
      [{ action: 'delete_schedule', schedule_id: 'gone' }, 'The schedule was deleted.'],
      [{ action: 'run_due' }, 'The schedule check finished.'],
      [{ action: 'recover_missed', missed_id: 'nope' }, 'The post could not be found. Check Alfred Studio.'],
    ];
    for (const [extra, expected] of cases) expect(message({ id: 'telegram-x-0001', ...extra }, store.state)).toBe(expected);
  });

  it('report each network', () => {
    const state = (draft: Json): Json => ({ drafts: [{ id: 'telegram-1111-2222', type: 'image', status: 'published', ...draft }], schedules: [] });
    const fb = { facebook_url: 'https://www.facebook.com/1_2' };
    const cases: [Json, string][] = [
      [state(fb), 'Published on Facebook: https://www.facebook.com/1_2'],
      [state({ ...fb, instagram: { status: 'published', id: '9', url: 'https://www.instagram.com/p/abc/' } }),
        'Published on Facebook: https://www.facebook.com/1_2\nPublished on Instagram: https://www.instagram.com/p/abc/'],
      [state({ instagram: { status: 'published', url: 'https://www.instagram.com/p/abc/' } }), 'Published on Instagram: https://www.instagram.com/p/abc/'],
      [state({ type: 'news', ...fb, instagram: { status: 'skipped', reason: 'link' } }),
        'Published on Facebook: https://www.facebook.com/1_2\nSkipped on Instagram (link post).'],
      [state({ ...fb, instagram: { status: 'failed', error: 'Instagram rejected the photo' } }),
        'Published on Facebook: https://www.facebook.com/1_2\nInstagram did not work: Instagram rejected the photo'],
      [state({ status: 'processing', type: 'video', instagram: { status: 'processing', container_id: 'c1' } }),
        'Sent to Instagram. The video is still processing.'],
    ];
    for (const [value, expected] of cases) expect(message(command(), value)).toBe(expected);
    expect(message(command({ notify_language: 'he' }), cases[3]![0])).toBe('פורסם בפייסבוק: https://www.facebook.com/1_2\nדילגנו על אינסטגרם (פוסט עם קישור).');
  });

  it('report the Instagram result after a real publish', async () => {
    await app.command(command({ id: 'telegram-both-0001', targets: ['facebook', 'instagram'] }));
    const media = new MediaService({ fbGraphVersion: 'v', fbPageAccessToken: 't', fbPageId: 'p', igUserId: 'i' } as any, store, {
      facebook: { postPhotoToPage: async () => ({ id: '1_2' }) } as any, fetch: readBack as any });
    media.publishInstagram = async () => ({ status: 'published', id: '9', url: 'https://www.instagram.com/p/xyz/' });
    const studio = new Studio(store, () => media as StudioMedia, { clock: () => now, log: () => {} });
    await studio.command({ id: 'telegram-both-0002', action: 'publish', draft_id: 'telegram-both-0001', revision: 1 });
    const text = message({ id: 'x', action: 'publish', draft_id: 'telegram-both-0001' }, store.state);
    expect(text.split('\n')).toEqual(['Published on Facebook: https://www.facebook.com/1_2', 'Published on Instagram: https://www.instagram.com/p/xyz/']);
  });
});

describe('notify', () => {
  it('sends an error to the chat, and a failure never breaks the run or shows the bot token', async () => {
    const sent: Json[] = [];
    const logs: string[] = [];
    const ok = (async (url: string, init: RequestInit) => { sent.push({ url, body: JSON.parse(String(init.body)) }); return new Response('{}'); }) as any;
    await notify(command({ notify_language: 'he' }), store, { env: { TELEGRAM_BOT_TOKEN: 'bot-token' }, fetchFn: ok }, 'Facebook rejected the request');
    expect(sent[0]!.body).toEqual({ chat_id: '42', text: 'זה לא הצליח: Facebook rejected the request' });
    const broken = (async () => { throw new Error('https://api.telegram.org/botbot-token'); }) as any;
    await notify(command(), store, { env: { TELEGRAM_BOT_TOKEN: 'bot-token' }, fetchFn: broken, log: text => logs.push(text) });
    expect(logs).toEqual(['Telegram notification failed.']);
    expect(logs.join()).not.toContain('bot-token');
    await notify({ id: 'x', action: 'publish' }, store, { env: { TELEGRAM_BOT_TOKEN: 'bot-token' }, fetchFn: ok });
    expect(sent).toHaveLength(1); // No chat id: nothing is sent.
  });
});
