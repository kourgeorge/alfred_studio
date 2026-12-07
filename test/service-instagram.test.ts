// Publishing to Facebook and/or Instagram with fake Meta calls and a store in memory.
// Python twin: tests/test_instagram_publish.py.
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { beforeEach, describe, expect, it } from 'vitest';
import { WorkflowError } from '../lib/facebook.ts';
import { RunError } from '../lib/util.ts';
import { MediaService, type MediaDeps, Studio, type StudioMedia } from '../lib/studio.ts';
import { validatePostType, validateSchedule } from '../lib/schedule.ts';
import { MemoryStore } from './memory-store.ts';
import { alertFailures } from '../lib/alerts.ts';
import { networkStates, partialSummary, retryableNetworks } from '../lib/state.ts';

type Json = Record<string, any>;
const UPLOAD_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const NEWS_URL = 'https://www.ynet.co.il/transport/article/test';
const sha = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const utc = (...p: [number, number, number, number, number]): Date => new Date(Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4]));

/** Stands in for lib/instagram.ts; records calls and serves container statuses. */
class FakeInstagram {
  calls: any[][] = [];
  statuses: Record<string, string> = {};
  failCreate: Error | null = null;
  failPublish: Error | null = null;
  bytesRefused = false;
  async createPhotoContainer(_c: unknown, url: string, caption: string) {
    this.calls.push(['photo', url, caption]);
    if (this.failCreate) throw this.failCreate;
    this.statuses['c-photo'] = 'FINISHED';
    return 'c-photo';
  }
  async createReelFromBytes(_c: unknown, _caption: string, data: Uint8Array) {
    this.calls.push(['reel_bytes', data.length]);
    if (this.bytesRefused) throw new WorkflowError('Instagram video upload failed (400): {"error":{"code":1}}');
    this.statuses['c-reel'] = 'IN_PROGRESS';
    return 'c-reel';
  }
  async createReelContainer(_c: unknown, _caption: string, url?: string | null) {
    this.calls.push(['reel_link', url]);
    this.statuses['c-reel'] = 'IN_PROGRESS';
    return 'c-reel';
  }
  async containerStatus(_c: unknown, id: string) {
    this.calls.push(['status', id]);
    return this.statuses[id] as any;
  }
  async publishContainer(_c: unknown, id: string) {
    this.calls.push(['publish', id]);
    if (this.failPublish) throw this.failPublish;
    return `ig-${id}`;
  }
  async mediaInfo(_c: unknown, id: string) { return { id, permalink: `https://www.instagram.com/p/${id}/`, timestamp: '2030-01-07T09:00:01+0000' }; }
  async permalink(_c: unknown, id: string) { return `https://www.instagram.com/p/${id}/`; }
  async prepareJpeg(data: Uint8Array) { return Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('jpeg'), data.subarray(0, 10)]); }
  async mediaStats() { return { like_count: 1 }; }
}

let image: Buffer;
let store: MemoryStore;
let ig: FakeInstagram;
let media: MediaService;
let app: Studio;
let fbCalls: [string, string][];
let fbFail: boolean;
let fbError: Error | null;
let pageFetch: (url: string) => Promise<Response>;
let gateway: string | undefined;
let now: Date;

beforeEach(async () => {
  image = await sharp({ create: { width: 32, height: 20, channels: 3, background: { r: 85, g: 130, b: 105 } } }).png().toBuffer();
  store = new MemoryStore();
  ig = new FakeInstagram();
  fbCalls = [];
  fbFail = false;
  fbError = null;
  // The Graph read-back of a post answers with its real link, which is not the one built from the id.
  pageFetch = async (url: string) => {
    if (url.includes('fields=id,permalink_url,is_published,created_time'))
      return new Response(JSON.stringify({ id: 'fb-1', permalink_url: 'https://www.facebook.com/page/posts/real-1', is_published: true, created_time: '2030-01-07T09:00:02+0000' }), { status: 200 });
    throw new Error('no network in tests');
  };
  gateway = 'https://gateway.example';
  now = utc(2030, 1, 7, 9, 0);
  const post = (name: string) => async (_c: unknown, _data: unknown, message: string) => {
    fbCalls.push([name, message]);
    if (fbFail) throw fbError ?? new Error('No answer');
    return name === 'post_video_to_page' ? { id: 'fb-video' } : { id: 'fb-1', post_id: 'page_fb-1' };
  };
  const deps: Partial<MediaDeps> = {
    instagram: ig as any,
    facebook: { postPhotoToPage: post('post_photo_to_page'), postVideoToPage: post('post_video_to_page'), postLinkToPage: post('post_link_to_page') } as any,
    sleep: async () => {},
    gatewayUrl: () => gateway,
    fetch: ((url: string) => pageFetch(String(url))) as any,
  };
  media = new MediaService({ fbGraphVersion: 'v23.0', fbPageAccessToken: 'token', fbPageId: 'page', igUserId: 'ig-user' } as any, store, deps);
  media.videoStatus = async () => ({ status: { publishing_phase: { publish_status: 'pending' } } });
  app = new Studio(store, () => media as StudioMedia, { clock: () => now, log: () => {} });
});

const MP4 = (): Buffer => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(80)]);

function addDraft(kind = 'image', targets?: string[], text = 'A caption'): Json {
  let source: Json;
  if (kind === 'news') {
    source = { key: 'news:1', url: NEWS_URL, sha256: sha(NEWS_URL) };
  } else {
    const data = kind === 'image' ? image : MP4();
    const mime = kind === 'image' ? 'image/png' : 'video/mp4';
    const manifest = { id: UPLOAD_ID, name: `lesson.${mime.split('/')[1]}`, type: kind, mime, size: data.length, parts: 1, sha256: sha(data) };
    store.files[`uploads/${UPLOAD_ID}/manifest.json`] = Buffer.from(JSON.stringify(manifest));
    store.files[`uploads/${UPLOAD_ID}/part-00.bin`] = data;
    source = { key: `upload:${UPLOAD_ID}`, upload_id: UPLOAD_ID, sha256: manifest.sha256 };
  }
  const draft: Json = { id: `draft-${kind}`, type: kind, status: 'draft', revision: 1, text, source, preview: null };
  if (targets) draft.targets = targets;
  store.state.drafts.unshift(draft);
  return draft;
}
const publish = (draft: Json, id = 'publish-0001', extra: Json = {}) =>
  app.command({ id, action: 'publish', draft_id: draft.id, revision: draft.revision, ...extra });
const saved = (draft: Json): Json => store.state.drafts.find((d: Json) => d.id === draft.id);
const igErr = new WorkflowError('Instagram media container failed (400): {"error":{"code":36003}}');

describe('publishing to the chosen networks', () => {
  it('an old draft without targets posts to Facebook only', async () => {
    const draft = addDraft();
    await publish(draft);
    const item = saved(draft);
    expect(fbCalls).toEqual([['post_photo_to_page', 'A caption']]);
    expect(ig.calls).toEqual([]);
    expect(item.instagram).toBeUndefined();
    expect(item.targets).toBeUndefined();
    expect([item.status, item.facebook_id, item.facebook_url]).toEqual(['published', 'page_fb-1', 'https://www.facebook.com/page/posts/real-1']);
  });

  it('both targets: a photo goes to each network, Instagram by a temporary link', async () => {
    const draft = addDraft('image', ['facebook', 'instagram']);
    await publish(draft);
    const item = saved(draft);
    expect(item.status).toBe('published');
    expect(item.facebook_id).toBe('page_fb-1');
    expect(item.instagram).toEqual({ status: 'published', container_id: 'c-photo', id: 'ig-c-photo',
      url: 'https://www.instagram.com/p/ig-c-photo/', error: null, reason: null,
      confirmed_at: expect.any(String) });
    expect(ig.calls[0]![1]).toMatch(/^https:\/\/gateway\.example\/media\/[0-9a-f]{32}\.jpg$/);
    expect(store.staged()).toEqual([]); // The public copy is removed after publishing.
    expect(store.state.posted.image).toEqual([`upload:${UPLOAD_ID}`]);
  });

  it('Instagram only drives the overall status', async () => {
    const draft = addDraft('image', ['instagram']);
    await publish(draft);
    const item = saved(draft);
    expect(fbCalls).toEqual([]);
    expect(item.status).toBe('published');
    expect(item.facebook_id).toBeUndefined();
    expect(item.instagram.status).toBe('published');
    expect(store.state.posted.image).toEqual([`upload:${UPLOAD_ID}`]);
  });

  it('an Instagram-only failure fails the post without marking history', async () => {
    ig.failCreate = igErr;
    const draft = addDraft('image', ['instagram']);
    await expect(publish(draft)).rejects.toThrow(/photo shape/);
    const item = saved(draft);
    expect(item.status).toBe('failed');
    expect(item.error).toContain('photo shape');
    expect(store.state.posted.image).toEqual([]);
    expect(store.staged()).toEqual([]);
  });

  it('news skips Instagram visibly; Instagram-only news is refused', async () => {
    const draft = addDraft('news', ['facebook', 'instagram']);
    await publish(draft);
    const item = saved(draft);
    expect(fbCalls).toEqual([['post_link_to_page', 'A caption']]);
    expect(ig.calls).toEqual([]);
    expect(item.status).toBe('published');
    expect(item.instagram).toMatchObject({ status: 'skipped', reason: 'link' });
    store.state.drafts = [];
    const only = addDraft('news', ['instagram']);
    await expect(publish(only, 'publish-0002')).rejects.toThrow(/News posts share a link/);
    expect(saved(only).status).toBe('draft');
  });

  it('Facebook ok, Instagram fails: the post stays published with a warning', async () => {
    ig.failCreate = igErr;
    const draft = addDraft('image', ['facebook', 'instagram']);
    await publish(draft); // The command still works: Facebook has the post.
    const item = saved(draft);
    expect(item.status).toBe('published');
    expect(item.facebook_id).toBe('page_fb-1');
    expect(item.instagram.status).toBe('failed');
    expect(item.instagram.error).toContain('photo shape');
    expect(store.staged()).toEqual([]);
    const calls = ig.calls.length;
    await app.tick(utc(2099, 1, 1, 0, 0));
    expect(ig.calls).toHaveLength(calls); // Never retried on its own.
  });

  it('an Instagram publish without an answer is uncertain', async () => {
    ig.failPublish = new Error('No answer');
    const draft = addDraft('image', ['facebook', 'instagram']);
    await publish(draft);
    const item = saved(draft);
    expect(item.status).toBe('published');
    expect(item.instagram.status).toBe('uncertain');
    expect(item.instagram.error).toContain('will not be retried');
  });

  it('Facebook uncertain means Instagram is not tried', async () => {
    fbFail = true;
    const draft = addDraft('image', ['facebook', 'instagram']);
    await expect(publish(draft)).rejects.toBeInstanceOf(RunError);
    const item = saved(draft);
    expect(item.status).toBe('uncertain');
    expect(ig.calls).toEqual([]);
    expect(item.instagram).toEqual({ status: 'skipped', reason: 'facebook_uncertain' });
    expect(store.staged()).toEqual([]);
  });

  it('a caption too long for Instagram is refused, and Facebook only still works', async () => {
    const draft = addDraft('image', ['facebook', 'instagram'], 'x'.repeat(2201));
    await expect(publish(draft)).rejects.toThrow(/too long for Instagram/);
    expect(saved(draft).status).toBe('draft');
    expect(fbCalls).toEqual([]);
    await publish(draft, 'publish-0002', { targets: ['facebook'] });
    expect(saved(draft).status).toBe('published');
    expect(ig.calls).toEqual([]);
  });

  it('targets are validated on schedules and saved on drafts', async () => {
    const base = { name: 'Morning', type: 'image', mode: 'draft', time: '09:00', days: [1] };
    expect(validateSchedule(base).targets).toBeUndefined();
    expect(validateSchedule({ ...base, targets: ['instagram', 'facebook'] }).targets).toEqual(['facebook', 'instagram']);
    for (const bad of [[], ['twitter'], ['facebook', 'facebook'], 'facebook'])
      expect(() => validateSchedule({ ...base, targets: bad })).toThrow(/Facebook, Instagram, or both/);
    const draft = addDraft();
    await app.command({ id: 'save-draft-1', action: 'save_draft', draft_id: draft.id, revision: 1, targets: ['instagram'] });
    expect(saved(draft).targets).toEqual(['instagram']);
  });
});

describe('Reels', () => {
  it('processing, then finished on a later check, with a temporary .mp4 link', async () => {
    ig.bytesRefused = true; // Meta refuses bytes, so a temporary link is used.
    const draft = addDraft('video', ['instagram']);
    await publish(draft);
    const item = saved(draft);
    expect(ig.calls.find(c => c[0] === 'reel_link')![1]).toMatch(/^https:\/\/gateway\.example\/media\/[0-9a-f]{32}\.mp4$/);
    expect([item.status, item.instagram.status]).toEqual(['processing', 'processing']);
    expect(store.staged().length).toBeGreaterThan(0);
    await app.tick(utc(2099, 1, 1, 0, 0));
    expect(saved(draft).instagram.status).toBe('processing');
    ig.statuses['c-reel'] = 'FINISHED';
    await app.tick(utc(2099, 1, 1, 0, 5));
    const done = saved(draft);
    expect(done.status).toBe('published');
    expect(done.instagram.id).toBe('ig-c-reel');
    expect(done.instagram.media_token).toBeUndefined();
    expect(store.staged()).toEqual([]);
    await app.tick(utc(2099, 1, 1, 0, 10));
    expect(ig.calls.filter(c => c[0] === 'publish')).toEqual([['publish', 'c-reel']]);
  });

  it('is sent as bytes first, and an ERROR status becomes uncertain', async () => {
    const draft = addDraft('video', ['facebook', 'instagram']);
    await publish(draft);
    expect(ig.calls).toContainEqual(['reel_bytes', 92]);
    expect(store.staged()).toEqual([]);
    expect(saved(draft).status).toBe('processing'); // Facebook's video is processing.
    ig.statuses['c-reel'] = 'ERROR';
    await app.tick(utc(2099, 1, 1, 0, 0));
    const item = saved(draft);
    expect(item.instagram.status).toBe('uncertain');
    expect(item.facebook_id).toBe('fb-video');
    expect(item.status).not.toBe('uncertain'); // Facebook still owns the overall status.
  });
});

describe('media links', () => {
  it('there is no fallback address: without STUDIO_GATEWAY_URL nothing is staged or sent', async () => {
    gateway = undefined;
    const draft = addDraft('image', ['instagram']);
    await expect(publish(draft)).rejects.toThrow(/STUDIO_GATEWAY_URL/);
    expect(ig.calls).toEqual([]);
    expect(store.staged()).toEqual([]);
    expect(JSON.stringify(store.state)).not.toContain('workers.' + 'dev');
  });

  it('refuses an address that is not https', async () => {
    gateway = 'http://gateway.example';
    const draft = addDraft('image', ['instagram']);
    await expect(publish(draft)).rejects.toThrow(/https/);
    expect(ig.calls).toEqual([]);
  });
});

describe('Instagram schedules and captions', () => {
  let prompts: unknown[];
  let captions: unknown[][];

  beforeEach(() => {
    prompts = [];
    captions = [];
    media.prepare = async (kind: string, _used: string[], options: Json = {}) => {
      prompts.push(options.prompt);
      const draft = addDraft(kind);
      store.state.drafts.splice(store.state.drafts.indexOf(draft), 1);
      return { text: 'Shared caption', source: draft.source, preview: null };
    };
    media.instagramCaption = async (type: string, text: string, lines: unknown) => {
      captions.push([type, text, lines]);
      return 'IG caption #tips';
    };
  });

  async function runSchedule(targets?: string[], postType?: string): Promise<Json> {
    const value: Json = { name: 'Daily', type: 'image', mode: 'publish', days: [0, 1, 2, 3, 4, 5, 6], time: '09:00', timezone: 'UTC', enabled: true };
    if (targets) value.targets = targets;
    const schedule: Json = { id: 'sched-1', ...validateSchedule(value) };
    if (postType) schedule.post_type_id = postType;
    store.state.schedules = [schedule];
    await app.tick(utc(2030, 1, 7, 9, 5));
    return store.state.drafts[0];
  }
  const postTypes = (extra: Json) => {
    store.state.post_types = [{ id: 'pt', name: 'PT', format: 'image', prompt: 'Write.', source_id: null, revision: 0, ...extra }];
  };

  it('an Instagram-only schedule publishes only to Instagram', async () => {
    expect(validateSchedule({ name: 'A', type: 'image', mode: 'publish', days: [1], time: '09:00', targets: ['instagram'] }).targets).toEqual(['instagram']);
    const item = await runSchedule(['instagram']);
    expect(fbCalls).toEqual([]);
    expect(ig.calls.filter(c => c[0] === 'photo')).toHaveLength(1);
    expect([item.status, item.targets]).toEqual(['published', ['instagram']]);
    expect(item.instagram.status).toBe('published');
    expect(item.facebook_id).toBeUndefined();
  });

  it('Facebook-only schedules are unchanged', async () => {
    const item = await runSchedule();
    expect(fbCalls).toHaveLength(1);
    expect(ig.calls).toEqual([]);
    expect(item.targets).toBeUndefined();
    expect(item.instagram_text).toBeUndefined();
  });

  it("a post type's default targets apply when the schedule has none", async () => {
    postTypes({ id: 'ig-type', targets: ['instagram'] });
    const item = await runSchedule(undefined, 'ig-type');
    expect(fbCalls).toEqual([]);
    expect([item.status, item.targets]).toEqual(['published', ['instagram']]);
  });

  it('a separate Instagram caption is made and used', async () => {
    postTypes({ id: 'both', targets: ['facebook', 'instagram'], instagram_caption: { separate: true, lines: 'Add hashtags' } });
    const item = await runSchedule(undefined, 'both');
    expect(captions).toEqual([['image', 'Shared caption', 'Add hashtags']]);
    expect(item.instagram_text).toBe('IG caption #tips');
    expect(fbCalls).toEqual([['post_photo_to_page', 'Shared caption']]);
    expect(ig.calls[0]![2]).toBe('IG caption #tips');
  });

  it('the shared caption stays the default', async () => {
    postTypes({ id: 'both', targets: ['facebook', 'instagram'] });
    const item = await runSchedule(undefined, 'both');
    expect(captions).toEqual([]);
    expect(item.instagram_text).toBeUndefined();
    expect(ig.calls[0]![2]).toBe('Shared caption');
  });

  it('Instagram-only adds the Instagram lines to the prompt', async () => {
    postTypes({ id: 'ig', targets: ['instagram'], instagram_caption: { separate: false, lines: 'Add hashtags' } });
    await runSchedule(undefined, 'ig');
    expect(String(prompts[0])).toContain('Add hashtags');
    expect(captions).toEqual([]);
  });

  it('the composer can edit the Instagram caption, and its length is checked', async () => {
    const draft = addDraft('image', ['facebook', 'instagram']);
    await app.command({ id: 'save-draft-1', action: 'save_draft', draft_id: draft.id, revision: 1, text: 'Facebook text', instagram_text: 'Instagram text' });
    expect(saved(draft).instagram_text).toBe('Instagram text');
    await expect(app.command({ id: 'save-draft-2', action: 'save_draft', draft_id: draft.id, revision: 2, text: 'Facebook text',
      instagram_text: 'x'.repeat(2201) })).rejects.toThrow(/too long for Instagram/);
    await publish(saved(draft));
    expect(fbCalls).toEqual([['post_photo_to_page', 'Facebook text']]);
    expect(ig.calls[0]![2]).toBe('Instagram text');
  });

  it('a news post type cannot default to Instagram only', () => {
    expect(() => validatePostType({ name: 'N', format: 'news', targets: ['instagram'] })).toThrow(/cannot post/);
  });
});

describe('a Facebook post that is not confirmed', () => {
  const page = (posts: Json[]) => { pageFetch = async () => new Response(JSON.stringify({ data: posts }), { status: 200 }); };
  let seq = 0;
  const act = (action: string, draft: Json, extra: Json = {}) => app.command({ id: `${action}-${++seq}000`, action, draft_id: draft.id, ...extra });

  it('a 4xx answer from Facebook means failed, with the real message, and it can be tried again', async () => {
    fbFail = true;
    fbError = new WorkflowError('Facebook post failed (400): {"error":{"code":100}}', 400);
    const draft = addDraft('image', ['facebook', 'instagram']);
    await expect(publish(draft)).rejects.toBeInstanceOf(RunError);
    let item = saved(draft);
    expect(item.status).toBe('failed');
    expect(item.error).toContain('code 100');
    expect(item.instagram).toBeUndefined();
    fbFail = false;
    page([]); // The page is looked at before a second try.
    await publish(item, 'publish-0002');
    expect(saved(draft).status).toBe('published');
  });

  it('a network error is uncertain and the real error is saved', async () => {
    fbFail = true;
    fbError = new WorkflowError('Facebook post failed (502): bad gateway', 502);
    const draft = addDraft('image');
    await expect(publish(draft)).rejects.toBeInstanceOf(RunError);
    const item = saved(draft);
    expect(item.status).toBe('uncertain');
    expect(item.error).toContain('did not confirm');
    expect(item.error_detail).toContain('HTTP 502');
  });

  it('check finds the post: published with its link, and Instagram goes ahead', async () => {
    fbFail = true;
    const draft = addDraft('image', ['facebook', 'instagram'], 'Hello  world');
    await expect(publish(draft)).rejects.toBeInstanceOf(RunError);
    page([{ id: '1_2', message: 'Other' }, { id: '1_3', message: 'Hello world', permalink_url: 'https://www.facebook.com/1/posts/3' }]);
    await expect(act('check_facebook', draft)).resolves.toEqual({ found: true, url: 'https://www.facebook.com/1/posts/3' });
    const item = saved(draft);
    expect([item.status, item.facebook_id, item.facebook_url]).toEqual(['published', '1_3', 'https://www.facebook.com/1/posts/3']);
    expect(item.instagram.status).toBe('published');
  });

  it('check finds nothing: it says so and the post can still be tried again', async () => {
    fbFail = true;
    const draft = addDraft('image');
    await expect(publish(draft)).rejects.toBeInstanceOf(RunError);
    page([{ id: '1_2', message: 'Other' }]);
    await expect(act('check_facebook', draft)).resolves.toEqual({ found: false });
    expect(saved(draft).status).toBe('uncertain');
    expect(saved(draft).error).toContain('did not find');
    fbFail = false;
    await act('retry_facebook', draft);
    expect(saved(draft)).toMatchObject({ status: 'draft', error: null });
    await publish(saved(draft), 'publish-0002');
    expect(saved(draft).status).toBe('published');
  });

  it('"It is on Facebook" marks it published (link optional) and runs the skipped Instagram step', async () => {
    fbFail = true;
    const draft = addDraft('image', ['facebook', 'instagram']);
    await expect(publish(draft)).rejects.toBeInstanceOf(RunError);
    expect(ig.calls).toEqual([]);
    await expect(act('mark_published', draft, { url: 'https://evil.example/x' })).rejects.toBeInstanceOf(RunError);
    await act('mark_published', draft, { url: 'https://www.facebook.com/page/posts/9' });
    const item = saved(draft);
    expect([item.status, item.facebook_url]).toEqual(['published', 'https://www.facebook.com/page/posts/9']);
    expect(item.instagram.status).toBe('published');
  });

  it('"Not there, try again" clears the skipped Instagram step so a retry posts to both', async () => {
    fbFail = true;
    const draft = addDraft('image', ['facebook', 'instagram']);
    await expect(publish(draft)).rejects.toBeInstanceOf(RunError);
    fbFail = false;
    page([]);
    await act('retry_facebook', draft);
    expect(saved(draft).instagram).toBeUndefined();
    await publish(saved(draft), 'publish-0002');
    expect([saved(draft).status, saved(draft).instagram.status]).toEqual(['published', 'published']);
    await expect(act('retry_facebook', draft)).rejects.toBeInstanceOf(RunError);
  });
});

// T-99: each network has its own state, and one network can be tried again without touching the other.
describe('per-network state and retrying one network', () => {
  const page = (posts: Json[]) => { pageFetch = async () => new Response(JSON.stringify({ data: posts }), { status: 200 }); };
  let seq = 0;
  const retry = (draft: Json, network: string, extra: Json = {}) =>
    app.command({ id: `retry-${++seq}000`, action: 'retry_network', draft_id: draft.id, network, ...extra });
  const states = (draft: Json) => Object.fromEntries(networkStates(saved(draft) as any).map(s => [s.network, s.state]));

  it('Facebook live and Instagram failed: both states, a summary and a partial alert', async () => {
    ig.failCreate = igErr;
    const draft = addDraft('image', ['facebook', 'instagram']);
    await publish(draft);
    expect(states(draft)).toEqual({ facebook: 'live', instagram: 'failed' });
    const part = partialSummary(saved(draft) as any)!;
    expect(part.live.map(s => s.network)).toEqual(['facebook']);
    expect(retryableNetworks(saved(draft) as any)).toEqual(['instagram']);
    const sent: string[] = [];
    const fetchFn = async (_url: string, init: any) => { sent.push(JSON.parse(init.body).text); return new Response('{}'); };
    await alertFailures(store as any, { env: { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_ALLOWED_USER_IDS: '42' }, fetchFn: fetchFn as any });
    const text = sent.find(item => item.includes('Partly published'))!;
    expect(text).toContain('Facebook is live (https://www.facebook.com/page/posts/real-1)');
    expect(text).toContain('Instagram failed');
    expect(text).toContain('Instagram did not accept the photo shape');
  });

  it('Retry Instagram only posts only to Instagram and leaves Facebook alone', async () => {
    ig.failCreate = igErr;
    const draft = addDraft('image', ['facebook', 'instagram']);
    await publish(draft);
    const keys = ['status', 'facebook_id', 'facebook_url', 'published_at'];
    const facebook = Object.fromEntries(keys.map(k => [k, saved(draft)[k]]));
    ig.failCreate = null;
    ig.calls = [];
    fbCalls.length = 0;
    media.findInstagramPost = async () => null; // The duplicate guard looks first.
    await retry(draft, 'instagram');
    expect(fbCalls).toEqual([]);
    expect(ig.calls.some(call => call[0] === 'photo')).toBe(true);
    expect(states(draft)).toEqual({ facebook: 'live', instagram: 'live' });
    expect(Object.fromEntries(keys.map(k => [k, saved(draft)[k]]))).toEqual(facebook);
    await expect(retry(draft, 'instagram')).rejects.toBeInstanceOf(RunError); // Nothing left to retry.
  });

  it('Retry Instagram only does not post twice when the post is already there', async () => {
    ig.failCreate = igErr;
    const draft = addDraft('image', ['facebook', 'instagram']);
    await publish(draft);
    ig.calls = [];
    media.findInstagramPost = async () => ({ id: 'ig-found', url: 'https://www.instagram.com/p/found/' });
    await retry(draft, 'instagram');
    expect(ig.calls).toEqual([]);
    expect(saved(draft).instagram).toMatchObject({ status: 'published', id: 'ig-found' });
  });

  it('Retry Facebook only posts only to Facebook and leaves Instagram alone', async () => {
    const draft = addDraft('image', ['facebook', 'instagram']);
    fbFail = true;
    fbError = new WorkflowError('Facebook post failed (400): {"error":{"code":100}}', 400);
    await expect(publish(draft)).rejects.toBeInstanceOf(RunError);
    expect(states(draft)).toEqual({ facebook: 'failed', instagram: 'skipped' });
    fbFail = false;
    page([]);
    media.findInstagramPost = async () => null;
    await retry(draft, 'instagram', { alone: true }); // Instagram goes out alone first.
    expect(states(draft)).toEqual({ facebook: 'failed', instagram: 'live' });
    expect(saved(draft).status).toBe('failed');
    ig.calls = [];
    fbCalls.length = 0;
    await retry(draft, 'facebook');
    expect(fbCalls).toHaveLength(1);
    expect(ig.calls).toEqual([]);
    expect(states(draft)).toEqual({ facebook: 'live', instagram: 'live' });
    expect(saved(draft).error).toBeNull();
  });

  it('a skipped Instagram needs Facebook sorted first, or the owner posts it alone', async () => {
    const draft = addDraft('image', ['facebook', 'instagram']);
    fbFail = true;
    fbError = new WorkflowError('Facebook post failed (400): {"error":{"code":100}}', 400);
    await expect(publish(draft)).rejects.toBeInstanceOf(RunError);
    fbFail = false;
    await expect(retry(draft, 'instagram')).rejects.toBeInstanceOf(RunError); // Facebook is not live yet.
    expect(ig.calls).toEqual([]);
    page([]);
    await publish(saved(draft), 'publish-0002'); // Facebook is sorted: Instagram runs too.
    expect(states(draft)).toEqual({ facebook: 'live', instagram: 'live' });
    // Facebook confirmed by hand but the Instagram step never ran: it can be posted once Facebook is live.
    const other = addDraft('video', ['facebook', 'instagram']);
    Object.assign(saved(other), { status: 'published', facebook_id: 'x', facebook_confirmed_at: '2030-01-07T09:00:00+00:00', sent_at: '2030-01-07T09:00:00+00:00',
      instagram: { status: 'skipped', reason: 'facebook_uncertain' } });
    media.findInstagramPost = async () => null;
    ig.calls = [];
    await retry(other, 'instagram');
    expect(ig.calls.length).toBeGreaterThan(0);
    expect(fbCalls.filter(c => c[0] === 'post_video_to_page')).toEqual([]);
  });
});
