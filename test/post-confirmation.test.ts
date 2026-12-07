// T-97: a post counts as live only after it is read back from Facebook / Instagram, and its saved
// links are the real ones. A failed read-back stays "link pending", is tried again, and the
// "published" alert goes out once, with both links, only after that.
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { alertFailures } from '../lib/alerts.ts';
import { MediaService, Studio, type MediaDeps, type StudioMedia } from '../lib/studio.ts';
import { MemoryStore } from './memory-store.ts';

type Json = Record<string, any>;
const UPLOAD_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const FB_LINK = 'https://www.facebook.com/page/posts/real-1';
const IG_LINK = 'https://www.instagram.com/p/REAL/';
const ENV = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_ALLOWED_USER_IDS: '42', STUDIO_PUBLIC_URL: 'https://studio.example', FB_PAGE_ID: '777' };

let store: MemoryStore;
let app: Studio;
let now: Date;
let graphUp: boolean;
let fbUrls: string[];
let igUp: boolean;

beforeEach(async () => {
  const image = await sharp({ create: { width: 32, height: 20, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer();
  store = new MemoryStore();
  const manifest = { id: UPLOAD_ID, name: 'a.png', type: 'image', mime: 'image/png', size: image.length, parts: 1,
    sha256: createHash('sha256').update(image).digest('hex') };
  store.files[`uploads/${UPLOAD_ID}/manifest.json`] = Buffer.from(JSON.stringify(manifest));
  store.files[`uploads/${UPLOAD_ID}/part-00.bin`] = image;
  store.state.drafts.unshift({ id: 'd1', type: 'image', status: 'draft', revision: 1, text: 'Hello', preview: null,
    targets: ['facebook', 'instagram'], source: { key: `upload:${UPLOAD_ID}`, upload_id: UPLOAD_ID, sha256: manifest.sha256 } });
  now = new Date('2030-01-07T09:00:00Z');
  graphUp = true;
  igUp = true;
  fbUrls = [];
  const deps: Partial<MediaDeps> = {
    instagram: {
      createPhotoContainer: async () => 'c1', containerStatus: async () => 'FINISHED', publishContainer: async () => 'ig-9',
      mediaInfo: async () => {
        if (!igUp) throw new Error('Instagram is busy');
        return { id: 'ig-9', permalink: IG_LINK, timestamp: '2030-01-07T09:00:03+0000' };
      },
      prepareJpeg: async (data: Uint8Array) => Buffer.from(data), mediaStats: async () => ({}),
    } as any,
    facebook: { postPhotoToPage: async () => ({ id: '1_2', post_id: 'page_1_2' }) } as any,
    sleep: async () => {},
    gatewayUrl: () => 'https://gateway.example',
    fetch: (async (url: string) => {
      fbUrls.push(String(url));
      if (!graphUp) return new Response('{}', { status: 500 });
      if (!String(url).includes('/page_1_2?')) return new Response('{"error":{"code":100}}', { status: 400 });
      return new Response(JSON.stringify({ id: 'page_1_2', permalink_url: FB_LINK, is_published: true, created_time: '2030-01-07T09:00:02+0000' }), { status: 200 });
    }) as any,
  };
  const media = new MediaService({ fbGraphVersion: 'v23.0', fbPageAccessToken: 't', fbPageId: 'page', igUserId: 'ig' } as any, store, deps);
  app = new Studio(store, () => media as StudioMedia, { clock: () => now, log: () => {} });
});

const publish = () => app.command({ id: 'publish-0001', action: 'publish', draft_id: 'd1', revision: 1 });
const draft = (): Json => store.state.drafts.find((d: Json) => d.id === 'd1');
const alerts = async (fetchFn: ReturnType<typeof vi.fn>) => alertFailures(store, { env: ENV, fetchFn: fetchFn as any, now });
const sent = (fetchFn: ReturnType<typeof vi.fn>): string[] => fetchFn.mock.calls.map(call => JSON.parse((call as any)[1].body).text);

describe('post read-back', () => {
  it('saves the real permalink from Facebook, not one built from the id, and the real time', async () => {
    await publish();
    const item = draft();
    expect(fbUrls[0]).toContain('/page_1_2?fields=id,permalink_url,is_published,created_time');
    expect(item.facebook_url).toBe(FB_LINK);
    expect(item.facebook_confirmed_at).toBeTruthy();
    expect(item.facebook_link_pending).toBe(false);
    expect(item.published_at).toMatch(/^2030-01-07T09:00:02/);
    expect(item.instagram.url).toBe(IG_LINK);
    expect(item.instagram.confirmed_at).toBeTruthy();
  });

  it('a failed read-back leaves the link pending; a later check fills it in; one alert with both links', async () => {
    graphUp = false;
    igUp = false;
    await publish();
    let item = draft();
    expect(item.status).toBe('published');
    expect(item.facebook_url).toBeNull();
    expect(item.facebook_confirmed_at).toBeNull();
    expect(item.facebook_link_pending).toBe(true);
    expect(item.instagram.link_pending).toBe(true);
    expect(item.instagram.url).toBeNull();

    const fetchFn = vi.fn(async () => new Response('{}'));
    await alerts(fetchFn);
    expect(fetchFn).not.toHaveBeenCalled(); // Not confirmed yet: no alert.

    now = new Date('2030-01-07T09:10:00Z');
    await app.tick(now); // Still down: still pending.
    expect(draft().facebook_link_pending).toBe(true);
    graphUp = true;
    igUp = true;
    now = new Date('2030-01-07T09:20:00Z');
    await app.tick(now);
    item = draft();
    expect(item.facebook_url).toBe(FB_LINK);
    expect(item.facebook_link_pending).toBe(false);
    expect(item.instagram.url).toBe(IG_LINK);
    expect(item.instagram.link_pending).toBe(false);

    await alerts(fetchFn);
    await alerts(fetchFn);
    const texts = sent(fetchFn);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(FB_LINK);
    expect(texts[0]).toContain(IG_LINK);
  });

  it('stops asking after 24 hours', async () => {
    graphUp = false;
    await publish();
    now = new Date('2030-01-08T10:00:00Z');
    await app.tick(now);
    expect(draft().facebook_link_pending).toBe(false);
    expect(draft().facebook_confirmed_at).toBeNull();
  });
});
