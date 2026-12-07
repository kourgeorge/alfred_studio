// T-96: a video stuck in "Processing" gets a time limit, one alert per network, a saved check error,
// and three ways out (check now, it's live, mark as failed), all sent through the real /api/commands.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { alertFailures } from '../lib/alerts.ts';
import { validateCommand } from '../lib/state.ts';
import { WorkflowError } from '../lib/facebook.ts';
import { Studio, type StudioMedia } from '../lib/studio.ts';
import { RunError } from '../lib/util.ts';
import { makeApp } from './app-helpers.ts';
import { MemoryStore } from './memory-store.ts';

type Json = Record<string, any>;
const ENV = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_ALLOWED_USER_IDS: '42', STUDIO_PUBLIC_URL: 'https://studio.example', FB_PAGE_ID: '777' };
const START = new Date('2030-01-07T09:00:00Z');
const at = (minutes: number): Date => new Date(START.getTime() + minutes * 60000);

let store: MemoryStore;
let media: Json;
let now: Date;
let app: Studio;

function addVideo(extra: Json = {}): void {
  store.state.drafts = [{ id: 'v1', type: 'video', status: 'processing', revision: 1, text: 'Lesson', source: {}, preview: null,
    targets: ['facebook', 'instagram'], facebook_id: 'fb-video', facebook_url: 'https://www.facebook.com/page_1',
    processing_since: START.toISOString(), published_at: START.toISOString(),
    instagram: { status: 'processing', container_id: 'c-reel', processing_since: START.toISOString(), media_token: 'tok1' }, ...extra }];
}
const draft = (): Json => store.state.drafts[0];
const command = (action: string, extra: Json = {}) => app.command({ id: `${action}-${Math.random()}`, action, draft_id: 'v1', ...extra });

beforeEach(() => {
  store = new MemoryStore();
  now = at(5);
  media = {
    videoStatus: vi.fn(async () => ({ status: { publishing_phase: { publish_status: 'pending' } } })),
    instagramStatus: vi.fn(async () => 'IN_PROGRESS'),
    finishInstagram: vi.fn(async () => ({ id: 'ig-1', url: 'https://www.instagram.com/p/1/' })),
    removeMedia: vi.fn(async () => true),
  };
  app = new Studio(store, () => media as unknown as StudioMedia, { clock: () => now, log: () => {} });
  addVideo();
});

describe('stuck video alert', () => {
  const alert = async (minutes: number, fetchFn: any) => alertFailures(store, { env: ENV, fetchFn, now: at(minutes) });
  const texts = (fetchFn: any): string[] => fetchFn.mock.calls.map((call: any) => JSON.parse(call[1].body).text);

  it('sends nothing before 30 minutes, then exactly one alert per network, never again', async () => {
    const fetchFn = vi.fn(async () => new Response('{}'));
    await alert(29, fetchFn);
    expect(fetchFn).not.toHaveBeenCalled();
    store.state.drafts[0].processing_error = 'Facebook said: rate limit';
    await alert(31, fetchFn);
    await alert(90, fetchFn);
    const all = texts(fetchFn);
    expect(all).toHaveLength(2);
    const facebook = all.find(text => text.includes('video on Facebook'))!;
    const instagram = all.find(text => text.includes('video on Instagram'))!;
    expect(facebook).toContain('31 minutes');
    expect(facebook).toContain('Facebook said: rate limit');
    expect(facebook).toContain('https://studio.example/#activity');
    expect(facebook).toContain('https://www.facebook.com/777');
    expect(instagram).toContain('Last error'.slice(0, 0)); // no error saved yet: the line is left out
    expect(instagram).not.toContain('Last error');
  });

  it('only the network that is stuck is reported, and Hebrew is used when asked', async () => {
    addVideo({ instagram: { status: 'published', id: 'x' } });
    const fetchFn = vi.fn(async () => new Response('{}'));
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any, now: at(45), lang: 'he' });
    expect(texts(fetchFn)).toHaveLength(1);
    expect(texts(fetchFn)[0]).toContain('פייסבוק');
  });
});

describe('check errors are saved, not swallowed', () => {
  it('Facebook: the error and time are saved, and cleared by a good answer', async () => {
    media.videoStatus = vi.fn(async () => { throw new WorkflowError('Facebook video check failed (500)', 500); });
    await app.refreshVideos();
    expect(draft().processing_error).toContain('500');
    expect(draft().processing_checked_at).toBeTruthy();
    expect(draft().status).toBe('processing');
    media.videoStatus = vi.fn(async () => ({ status: { publishing_phase: { publish_status: 'pending' } } }));
    await app.refreshVideos();
    expect(draft().processing_error).toBeNull();
  });

  it('Instagram: the error and time are saved', async () => {
    media.instagramStatus = vi.fn(async () => { throw new WorkflowError('Instagram status failed (500)', 500); });
    await app.refreshInstagram();
    expect(draft().instagram.check_error).toContain('Instagram rejected');
    expect(draft().instagram.checked_at).toBeTruthy();
    expect(draft().instagram.status).toBe('processing');
  });
});

describe('ways out of "Processing"', () => {
  it('check now (Facebook): shows the answer, saves a failed check and refuses with the reason', async () => {
    await expect(command('check_processing', { network: 'facebook' })).resolves.toEqual({ state: 'processing' });
    media.videoStatus = vi.fn(async () => ({ status: { publishing_phase: { publish_status: 'published' } }, permalink_url: '/page/videos/1' }));
    await command('check_processing', { network: 'facebook' });
    expect([draft().status, draft().facebook_url]).toEqual(['published', 'https://www.facebook.com/page/videos/1']);
    addVideo();
    media.videoStatus = vi.fn(async () => { throw new WorkflowError('Facebook video check failed (500)', 500); });
    await expect(command('check_processing', { network: 'facebook' })).rejects.toBeInstanceOf(RunError);
    expect(draft().processing_error).toContain('500');
  });

  it('check now (Instagram): publishes a finished Reel; an error is saved and refused', async () => {
    media.instagramStatus = vi.fn(async () => { throw new WorkflowError('Instagram status failed (500)', 500); });
    await expect(command('check_processing', { network: 'instagram' })).rejects.toBeInstanceOf(RunError);
    expect(draft().instagram.check_error).toContain('Instagram rejected');
    media.instagramStatus = vi.fn(async () => 'FINISHED');
    await command('check_processing', { network: 'instagram' });
    expect(draft().instagram).toMatchObject({ status: 'published', id: 'ig-1' });
  });

  it("it's live (Facebook): published, with the link when given; a bad link is refused", async () => {
    await expect(command('mark_live', { network: 'facebook', url: 'https://evil.example/x' })).rejects.toBeInstanceOf(RunError);
    await command('mark_live', { network: 'facebook', url: 'https://www.facebook.com/page/videos/9' });
    expect([draft().status, draft().facebook_url]).toEqual(['published', 'https://www.facebook.com/page/videos/9']);
    expect(draft().instagram.status).toBe('processing'); // Instagram is its own network.
    await expect(command('mark_live', { network: 'facebook' })).rejects.toBeInstanceOf(RunError); // Not processing any more.
  });

  it("it's live (Instagram): the Reel is published without any link", async () => {
    await command('mark_live', { network: 'instagram' });
    expect(draft().instagram.status).toBe('published');
    expect(draft().instagram.media_token).toBeUndefined();
    expect(media.removeMedia).toHaveBeenCalledWith('tok1');
    expect(draft().status).toBe('processing'); // Facebook still says so.
  });

  it('mark as failed (Facebook): becomes failed with a plain reason, so the normal retry works', async () => {
    await command('mark_processing_failed', { network: 'facebook' });
    expect(draft().status).toBe('failed');
    expect(draft().error).toContain('marked this video as failed');
    await command('save_draft', { revision: 1, text: 'Lesson', targets: ['facebook', 'instagram'] });
    expect(draft().status).toBe('draft');
  });

  it('mark as failed (Instagram): a Reel that finishes later is never published', async () => {
    await command('mark_processing_failed', { network: 'instagram' });
    expect(draft().instagram.status).toBe('failed');
    expect(draft().instagram.error).toContain('remove it by hand');
    media.instagramStatus = vi.fn(async () => 'FINISHED');
    await app.refreshInstagram();
    await expect(command('check_processing', { network: 'instagram' })).rejects.toBeInstanceOf(RunError);
    expect(media.finishInstagram).not.toHaveBeenCalled();
    expect(draft().instagram.status).toBe('failed');
  });

  it('an Instagram-only video marked as failed becomes a failed post', async () => {
    addVideo({ targets: ['instagram'], facebook_id: undefined });
    await command('mark_processing_failed', { network: 'instagram' });
    expect(draft().status).toBe('failed');
  });
});

describe('the new commands through /api/commands', () => {
  it('are accepted, and bad input is refused with a clear message', async () => {
    const dispatched: Json[] = [];
    const { call, login } = await makeApp({ options: { dispatch: async (value: Json) => { dispatched.push(value); } } });
    const token = await login();
    const post = (value: Json) => call('/api/commands', { method: 'POST', token, value });
    let n = 0;
    for (const value of [
      { action: 'check_processing', network: 'facebook' }, { action: 'check_processing', network: 'instagram' },
      { action: 'mark_live', network: 'facebook' }, { action: 'mark_live', network: 'facebook', url: 'https://www.facebook.com/page/videos/9' },
      { action: 'mark_live', network: 'instagram', url: 'https://www.instagram.com/reel/abc/' },
      { action: 'mark_processing_failed', network: 'facebook' }, { action: 'mark_processing_failed', network: 'instagram' },
    ]) expect((await post({ id: `p-${n++}`, draft_id: 'd1', ...value })).statusCode, JSON.stringify(value)).toBe(204);
    expect(dispatched).toHaveLength(7);
    const refuse = async (value: Json, message: string) => {
      const response = await post({ id: `p-${n++}`, draft_id: 'd1', ...value });
      expect(response.statusCode, JSON.stringify(value)).toBe(400);
      expect(response.body).toContain(message);
    };
    await refuse({ action: 'check_processing', network: 'twitter' }, 'Choose Facebook or Instagram.');
    await refuse({ action: 'mark_live' }, 'Choose Facebook or Instagram.');
    await refuse({ action: 'mark_live', network: 'facebook', url: 'https://evil.example/x' }, 'facebook.com');
    await refuse({ action: 'mark_live', network: 'instagram', url: 'https://www.facebook.com/x' }, 'instagram.com');
    await refuse({ action: 'mark_processing_failed', network: 'facebook', draft_id: '' }, 'Choose a draft.');
    expect(dispatched).toHaveLength(7);
    expect(() => validateCommand({ id: 'x', action: 'check_processing', network: 'facebook' } as any)).toThrow('Choose a draft.');
  });
});
