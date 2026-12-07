// T-98: posts cut off by a restart are found on the page (published) or marked uncertain; a retry never
// posts twice when the post is already there; a normal first publish does no extra search.
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { alertFailures } from '../lib/alerts.ts';
import { MediaService, Studio, type MediaDeps, type StudioMedia } from '../lib/studio.ts';
import { Runner } from '../lib/runner.ts';
import { MemoryStore } from './memory-store.ts';

type Json = Record<string, any>;
const UPLOAD_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const FB_LINK = 'https://www.facebook.com/page/posts/real-1';
const IG_LINK = 'https://www.instagram.com/p/REAL/';
const ENV = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_ALLOWED_USER_IDS: '42', STUDIO_PUBLIC_URL: 'https://studio.example', FB_PAGE_ID: '777' };

let store: MemoryStore;
let app: Studio;
let now: Date;
let pagePosts: Json[];
let igPosts: Json[];
let searches: { fb: number; ig: number };
let fbPublishes: number;
let igPublishes: number;
let logs: string[];

beforeEach(async () => {
  const image = await sharp({ create: { width: 32, height: 20, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer();
  store = new MemoryStore();
  const manifest = { id: UPLOAD_ID, name: 'a.png', type: 'image', mime: 'image/png', size: image.length, parts: 1,
    sha256: createHash('sha256').update(image).digest('hex') };
  store.files[`uploads/${UPLOAD_ID}/manifest.json`] = Buffer.from(JSON.stringify(manifest));
  store.files[`uploads/${UPLOAD_ID}/part-00.bin`] = image;
  const base = { type: 'image', revision: 1, text: 'Hello', preview: null,
    source: { key: `upload:${UPLOAD_ID}`, upload_id: UPLOAD_ID, sha256: manifest.sha256 } };
  store.state.drafts.unshift({ ...base, id: 'd1', status: 'draft', targets: ['facebook'] });
  store.state.drafts.unshift({ ...base, id: 'd2', status: 'draft', targets: ['instagram'] });
  now = new Date('2030-01-07T09:00:00Z');
  pagePosts = [];
  igPosts = [];
  searches = { fb: 0, ig: 0 };
  fbPublishes = 0;
  igPublishes = 0;
  logs = [];
  const deps: Partial<MediaDeps> = {
    instagram: {
      createPhotoContainer: async () => 'c1', containerStatus: async () => 'FINISHED',
      publishContainer: async () => { igPublishes++; return 'ig-9'; },
      mediaInfo: async () => ({ id: 'ig-9', permalink: IG_LINK, timestamp: '2030-01-07T09:00:03+0000' }),
      prepareJpeg: async (data: Uint8Array) => Buffer.from(data), mediaStats: async () => ({}),
    } as any,
    facebook: { postPhotoToPage: async () => { fbPublishes++; return { id: '1_2', post_id: 'page_1_2' }; } } as any,
    sleep: async () => {},
    gatewayUrl: () => 'https://gateway.example',
    fetch: (async (url: string) => {
      const text = String(url);
      if (text.includes('/published_posts')) { searches.fb++; return new Response(JSON.stringify({ data: pagePosts }), { status: 200 }); }
      if (text.includes('/ig/media?')) { searches.ig++; return new Response(JSON.stringify({ data: igPosts }), { status: 200 }); }
      return new Response(JSON.stringify({ id: 'page_1_2', permalink_url: FB_LINK, is_published: true, created_time: '2030-01-07T09:00:02+0000' }), { status: 200 });
    }) as any,
  };
  const media = new MediaService({ fbGraphVersion: 'v23.0', fbPageAccessToken: 't', fbPageId: 'page', igUserId: 'ig' } as any, store, deps);
  app = new Studio(store, () => media as StudioMedia, { clock: () => now, log: text => logs.push(text) });
});

const draft = (id: string): Json => store.state.drafts.find((d: Json) => d.id === id);
const stuck = (id: string, status: string, extra: Json = {}) => Object.assign(draft(id), {
  status, attempt_id: 'publish-0001', stage_at: '2030-01-07T08:00:00Z', sent_at: '2030-01-07T08:00:00Z', ...extra });
const publish = (id: string, op = 'publish-0002') => app.command({ id: op, action: 'publish', draft_id: id, revision: 1 });
const sent = (fetchFn: ReturnType<typeof vi.fn>): string[] => fetchFn.mock.calls.map(call => JSON.parse((call as any)[1].body).text);
const alerts = async () => {
  const fetchFn = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
  await alertFailures(store, { env: ENV, fetchFn: fetchFn as any, now });
  return sent(fetchFn);
};

describe('recovery after a restart', () => {
  it('a draft left publishing is found on the page: published with its link, one alert', async () => {
    stuck('d1', 'publishing');
    pagePosts = [{ id: 'page_9', message: 'Hello', permalink_url: FB_LINK }];
    expect(await app.recoverStuck(now)).toBe(1);
    expect(draft('d1')).toMatchObject({ status: 'published', facebook_id: 'page_9', facebook_url: FB_LINK });
    expect(fbPublishes).toBe(0);
    const messages = await alerts();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('published');
    expect(messages[0]).toContain('publish-0001');
    expect(logs.some(line => line.includes('[attempt publish-0001]'))).toBe(true);
  });

  it('a draft left publishing and not on the page is uncertain with the restart reason, one alert', async () => {
    stuck('d1', 'preparing');
    expect(await app.recoverStuck(now)).toBe(1);
    expect(draft('d1')).toMatchObject({ status: 'uncertain', error: 'The server restarted while posting.' });
    const messages = await alerts();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('The server restarted while posting.');
    expect(await alerts()).toHaveLength(0);
  });

  it('leaves recent drafts alone', async () => {
    stuck('d1', 'publishing', { stage_at: '2030-01-07T08:58:00Z' });
    expect(await app.recoverStuck(now)).toBe(0);
    expect(draft('d1').status).toBe('publishing');
  });

  it('the runner looks for stuck drafts on its check', async () => {
    stuck('d1', 'publishing');
    const runner = new Runner(app, store, { env: () => ({ STUDIO_RUNNER: 'off' }), now: () => now, log: () => {}, alert: async () => {}, health: async () => {} });
    await runner.check();
    expect(draft('d1').status).toBe('uncertain');
  });

  it('Instagram: found in recent media is published; not found is uncertain', async () => {
    stuck('d2', 'publishing');
    igPosts = [{ id: 'ig-5', caption: 'Hello', permalink: IG_LINK, timestamp: '2030-01-07T08:05:00+0000' }];
    await app.recoverStuck(now);
    expect(draft('d2')).toMatchObject({ status: 'published' });
    expect(draft('d2').instagram).toMatchObject({ status: 'published', id: 'ig-5', url: IG_LINK });
    stuck('d2', 'publishing', { instagram: undefined });
    igPosts = [];
    await app.recoverStuck(now);
    expect(draft('d2')).toMatchObject({ status: 'uncertain' });
    expect(draft('d2').error).toContain('The server restarted while posting.');
  });

  it('Instagram left publishing on a published Facebook post is looked up too', async () => {
    Object.assign(draft('d2'), { status: 'published', targets: ['facebook', 'instagram'],
      instagram: { status: 'publishing', publishing_since: '2030-01-07T08:00:00Z' } });
    igPosts = [];
    await app.recoverStuck(now);
    expect(draft('d2').status).toBe('published');
    expect(draft('d2').instagram.status).toBe('uncertain');
  });
});

describe('never post twice', () => {
  it('a retry when the post is already on the page does not publish again', async () => {
    Object.assign(draft('d1'), { status: 'failed', sent_at: '2030-01-07T08:00:00Z', attempt_id: 'publish-0001' });
    pagePosts = [{ id: 'page_9', message: 'Hello', permalink_url: FB_LINK }];
    await publish('d1');
    expect(fbPublishes).toBe(0);
    expect(draft('d1')).toMatchObject({ status: 'published', facebook_id: 'page_9', attempt_id: 'publish-0002' });
  });

  it('retry_facebook finds an existing post and marks it published', async () => {
    stuck('d1', 'uncertain', { uncertain_at: '2030-01-07T08:30:00Z' });
    pagePosts = [{ id: 'page_9', message: 'Hello', permalink_url: FB_LINK }];
    await app.command({ id: 'retry-facebook-1', action: 'retry_facebook', draft_id: 'd1' });
    expect(draft('d1').status).toBe('published');
    expect(fbPublishes).toBe(0);
  });

  it('a retry with no copy on the page posts once', async () => {
    Object.assign(draft('d1'), { status: 'failed', sent_at: '2030-01-07T08:00:00Z' });
    await publish('d1');
    expect(fbPublishes).toBe(1);
    expect(searches.fb).toBe(1);
    expect(draft('d1').status).toBe('published');
  });

  it('Instagram retry with the post already there does not publish again', async () => {
    Object.assign(draft('d2'), { status: 'failed', sent_at: '2030-01-07T08:00:00Z', error: 'x' });
    igPosts = [{ id: 'ig-5', caption: 'Hello', permalink: IG_LINK, timestamp: '2030-01-07T08:05:00+0000' }];
    await publish('d2');
    expect(igPublishes).toBe(0);
    expect(draft('d2')).toMatchObject({ status: 'published' });
    expect(draft('d2').instagram).toMatchObject({ status: 'published', id: 'ig-5' });
  });

  it('a normal first publish does no search at all', async () => {
    await publish('d1');
    expect(fbPublishes).toBe(1);
    expect(searches).toEqual({ fb: 0, ig: 0 });
    expect(draft('d1').status).toBe('published');
    expect(logs.some(line => line.includes('[attempt publish-0002]'))).toBe(true);
  });
});
