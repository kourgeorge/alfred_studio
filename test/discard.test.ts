// T-105: discard a post (or a missed run) that needs attention. It leaves the attention lists, nothing follows it
// up (status checks, recovery, alerts, Instagram Reel publishing), it is refused while a publish is running, the
// history records it, and the commands go through the real /api/commands endpoint.
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { alertFailures } from '../lib/alerts.ts';
import { canDiscard } from '../lib/state.ts';
import { Studio, type StudioMedia } from '../lib/studio.ts';
import { activityItems, filterActivity } from '../web/lib/activity.ts';
import { makeApp } from './app-helpers.ts';
import { MemoryStore } from './memory-store.ts';

type Json = Record<string, any>;
const ENV = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_ALLOWED_USER_IDS: '42', STUDIO_PUBLIC_URL: 'https://studio.example', FB_PAGE_ID: '777' };
const START = new Date('2030-01-07T09:00:00Z');
const OLD = '2030-01-07T08:00:00Z';

let store: MemoryStore;
let media: Json;
let now: Date;
let app: Studio;

const base = { type: 'image', revision: 1, text: 'Hello', preview: null, source: { key: 'k', name: 'a.png' }, targets: ['facebook'] };
const states: Record<string, Json> = {
  uncertain: { status: 'uncertain', error: 'Facebook did not answer.', uncertain_at: OLD },
  processing: { type: 'video', status: 'processing', facebook_id: 'fb-video', processing_since: OLD, published_at: OLD,
    targets: ['facebook', 'instagram'], facebook_url: 'https://www.facebook.com/page_1',
    instagram: { status: 'processing', container_id: 'c-reel', processing_since: OLD, media_token: 'tok1' } },
  'partly published': { status: 'published', published_at: OLD, facebook_id: 'fb-1', facebook_confirmed_at: OLD,
    facebook_url: 'https://www.facebook.com/page/posts/1', targets: ['facebook', 'instagram'],
    instagram: { status: 'failed', error: 'Instagram refused the post.' } },
  'cut off while publishing': { status: 'publishing', attempt_id: 'publish-0001', stage_at: OLD, sent_at: OLD },
  'cut off Instagram publishing': { status: 'published', targets: ['facebook', 'instagram'], published_at: OLD,
    facebook_id: 'fb-1', facebook_confirmed_at: OLD, instagram: { status: 'publishing', publishing_since: OLD } },
  failed: { status: 'failed', error: 'Facebook refused the post.' },
};

const draft = (id = 'd1'): Json => store.state.drafts.find((d: Json) => d.id === id);
const discard = (id = 'd1', op = `discard-${Math.random()}`) => app.command({ id: op, action: 'discard_draft', draft_id: id });
const attention = (): string[] => filterActivity(activityItems(store.state as any, now), 'attention').map(item => item.id);
const alertTexts = async (): Promise<string[]> => {
  const fetchFn = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
  await alertFailures(store, { env: ENV, fetchFn: fetchFn as any, now });
  return fetchFn.mock.calls.map(call => JSON.parse((call as any)[1].body).text);
};

beforeEach(() => {
  store = new MemoryStore();
  now = START;
  media = {
    videoStatus: vi.fn(async () => ({ status: { publishing_phase: { publish_status: 'pending' } } })),
    instagramStatus: vi.fn(async () => 'FINISHED'),
    finishInstagram: vi.fn(async () => ({ id: 'ig-1', url: 'https://www.instagram.com/p/1/' })),
    findFacebookPost: vi.fn(async () => null), findInstagramPost: vi.fn(async () => null),
    removeMedia: vi.fn(async () => true),
  };
  app = new Studio(store, () => media as unknown as StudioMedia, { clock: () => now, log: () => {} });
});

describe('what can be discarded', () => {
  for (const [name, extra] of Object.entries(states)) {
    it(`${name}: shown as needing attention, discarded, gone from the attention list, recorded in the history`, async () => {
      store.state.drafts = [{ ...base, id: 'd1', ...extra }];
      expect(canDiscard(draft(), now)).toBe(true);
      if (name !== 'cut off Instagram publishing') expect(attention()).toContain('d1'); // That one turns uncertain at the next check.
      await discard();
      expect(draft()).toMatchObject({ status: 'discarded', discarded_from: extra.status, preview: null });
      expect(draft().history.at(-1)).toMatchObject({ kind: 'discarded', text: `Discarded by the owner (was: ${extra.status}).` });
      expect(attention()).not.toContain('d1');
      expect(canDiscard(draft(), now)).toBe(false);
    });
  }

  it('a post cut off only a moment ago is not offered yet; plain drafts and finished posts are refused', async () => {
    store.state.drafts = [{ ...base, id: 'd1', status: 'publishing', stage_at: START.toISOString() }, { ...base, id: 'd2', status: 'draft' },
      { ...base, id: 'd3', status: 'published', facebook_id: 'x' }, { ...base, id: 'd4', status: 'deleted' }];
    expect(canDiscard(draft('d1'), now)).toBe(false);
    await expect(discard('d1')).rejects.toThrow('Try again in a minute');
    await expect(discard('d2')).rejects.toThrow('does not need attention');
    await expect(discard('d3')).rejects.toThrow('does not need attention');
    await expect(discard('d4')).rejects.toThrow('already removed');
    await expect(discard('nope')).rejects.toThrow('no longer exists');
    expect(store.state.drafts.map((d: Json) => d.status)).toEqual(['publishing', 'draft', 'published', 'deleted']);
  });

  it('a missed run and a failed run can be discarded and leave the attention list', async () => {
    store.state.missed_runs = [
      { id: 'm1', schedule_id: 's1', slot: '2030-01-05@09:00', name: 'Daily', type: 'image', mode: 'draft', timezone: 'UTC', scheduled_at: '2030-01-05T09:00:00Z', created_at: '2030-01-07T08:30:00Z', status: 'missed' },
      { id: 'm2', schedule_id: 's1', slot: '2030-01-06@09:00', name: 'Daily', type: 'image', mode: 'draft', timezone: 'UTC', scheduled_at: '2030-01-06T09:00:00Z', created_at: '2030-01-07T08:30:00Z', status: 'failed', error: 'Could not prepare.' }];
    expect(attention()).toHaveLength(2);
    expect((await alertTexts()).length).toBe(2);
    await app.command({ id: 'discard-m1', action: 'discard_missed', missed_id: 'm1' });
    await app.command({ id: 'discard-m2', action: 'discard_missed', missed_id: 'm2' });
    expect(store.state.missed_runs.map((r: Json) => r.status)).toEqual(['discarded', 'discarded']);
    expect(attention()).toEqual([]);
    await expect(app.command({ id: 'discard-m1-again', action: 'discard_missed', missed_id: 'm1' })).rejects.toThrow('not available');
    await expect(app.command({ id: 'discard-none', action: 'discard_missed', missed_id: 'zzz' })).rejects.toThrow('not available');
    await expect(app.command({ id: 'recover-m1', action: 'recover_missed', missed_id: 'm1' })).rejects.toThrow('was discarded');
    expect(await alertTexts()).toEqual([]);
  });
});

describe('after a discard nothing follows it up', () => {
  it('no status check, recovery, alert, Instagram publish or link check; the media token is removed', async () => {
    store.state.drafts = [{ ...base, id: 'd1', ...states.processing }, { ...base, id: 'd2', ...states['cut off while publishing'] },
      { ...base, id: 'd3', ...states['cut off Instagram publishing'] }];
    // An alert was already waiting to be sent for the first post.
    store.state.alert_outbox = [{ key: 'old', kind: 'post_failed', draftId: 'd1', text: { en: 'x', he: 'x' }, links: [], sent: [], tries: 0 }];
    for (const id of ['d1', 'd2', 'd3']) await discard(id);
    expect(media.removeMedia).toHaveBeenCalledWith('tok1');
    expect(draft().instagram.media_token).toBeUndefined();
    expect(store.state.alert_outbox).toEqual([]);

    now = new Date(START.getTime() + 3 * 3600 * 1000); // Far past every limit (30 minutes, 5 minutes).
    await app.tick();
    await app.refreshInstagram();
    await app.refreshVideos();
    await app.confirmPending(now);
    expect(await app.recoverStuck(now)).toBe(0);
    expect(media.instagramStatus).not.toHaveBeenCalled();
    expect(media.finishInstagram).not.toHaveBeenCalled();
    expect(media.videoStatus).not.toHaveBeenCalled();
    expect(media.findFacebookPost).not.toHaveBeenCalled();
    expect(media.findInstagramPost).not.toHaveBeenCalled();
    expect(await alertTexts()).toEqual([]);
    expect(store.state.drafts.map((d: Json) => d.status)).toEqual(['discarded', 'discarded', 'discarded']);
    // The owner's check commands no longer apply either.
    await expect(app.command({ id: 'check-after', action: 'check_processing', draft_id: 'd1', network: 'instagram' })).rejects.toThrow('no longer processing');
  });

  it('a Reel container that was discarded is never published, even when Instagram says it is finished', async () => {
    store.state.drafts = [{ ...base, id: 'd1', ...states.processing }];
    await discard();
    expect(draft().instagram.status).toBe('discarded');
    await app.refreshInstagram();
    await app.refreshInstagram('d1');
    expect(media.finishInstagram).not.toHaveBeenCalled();
  });

  it('a recovered missed run that is discarded stays out of the alerts and the lists', async () => {
    store.state.drafts = [{ ...base, id: 'run-1', ...states.failed, missed_run_id: 'm1' }];
    store.state.missed_runs = [{ id: 'm1', schedule_id: 's1', slot: '2030-01-05@09:00', name: 'Daily', type: 'image', mode: 'draft', timezone: 'UTC',
      scheduled_at: '2030-01-05T09:00:00Z', created_at: '2030-01-07T08:30:00Z', status: 'failed', draft_id: 'run-1' }];
    await discard('run-1');
    expect(store.state.missed_runs[0].status).toBe('discarded');
    expect(attention()).toEqual([]);
    expect(await alertTexts()).toEqual([]);
  });
});

describe('a publish that is running', () => {
  it('cannot be discarded: asked again in a minute', async () => {
    const png = await sharp({ create: { width: 32, height: 20, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer();
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    media = {
      config: undefined, download: vi.fn(async () => new Uint8Array(png)),
      publish: vi.fn(async () => { entered = true; await gate; return { id: '1_2', post_id: 'page_1_2' }; }),
      readFacebookPost: vi.fn(async () => ({ url: 'https://www.facebook.com/page/posts/1', createdAt: START.toISOString() })),
      findFacebookPost: vi.fn(async () => null), removeMedia: vi.fn(async () => true),
    };
    store.state.drafts = [{ ...base, id: 'd1', status: 'draft', source: { key: 'k', name: 'a.png', upload_id: 'u' } }];
    const running = app.command({ id: 'publish-0001', action: 'publish', draft_id: 'd1', revision: 1 });
    for (let i = 0; i < 200 && !entered; i++) await new Promise(resolve => setTimeout(resolve, 5));
    expect(entered).toBe(true);
    // Young: still being published.
    await expect(discard()).rejects.toThrow('Try again in a minute');
    // Even when the clock says it is old, this process is publishing it right now.
    now = new Date(START.getTime() + 2 * 3600 * 1000);
    expect(['preparing', 'publishing']).toContain(draft().status);
    await expect(discard()).rejects.toThrow('Try again in a minute');
    expect(draft().status).not.toBe('discarded');
    release();
    await running;
    expect(draft().status).toBe('published');
    expect(media.publish).toHaveBeenCalledTimes(1);
  });
});

describe('the commands through /api/commands', () => {
  it('are accepted, and bad input is refused with a clear message', async () => {
    const dispatched: Json[] = [];
    const { call, login } = await makeApp({ options: { dispatch: async (value: Json) => { dispatched.push(value); } } });
    const token = await login();
    const post = (value: Json) => call('/api/commands', { method: 'POST', token, value });
    let n = 0;
    expect((await post({ id: `p-${n++}`, action: 'discard_draft', draft_id: 'd1' })).statusCode).toBe(204);
    expect((await post({ id: `p-${n++}`, action: 'discard_missed', missed_id: 'abc123-def' })).statusCode).toBe(204);
    expect(dispatched.map(item => item.action)).toEqual(['discard_draft', 'discard_missed']);
    const refuse = async (value: Json, message: string) => {
      const response = await post({ id: `p-${n++}`, ...value });
      expect(response.statusCode, JSON.stringify(value)).toBe(400);
      expect(response.body).toContain(message);
    };
    await refuse({ action: 'discard_draft' }, 'Choose a draft.');
    await refuse({ action: 'discard_draft', draft_id: '' }, 'Choose a draft.');
    await refuse({ action: 'discard_draft', draft_id: 5 }, 'Choose a draft.');
    await refuse({ action: 'discard_draft', draft_id: 'x'.repeat(151) }, 'Choose a draft.');
    await refuse({ action: 'discard_missed' }, 'Choose a missed run.');
    await refuse({ action: 'discard_missed', missed_id: '../etc' }, 'Choose a missed run.');
    await refuse({ action: 'discard_missed', missed_id: 'x'.repeat(151) }, 'Choose a missed run.');
    expect(dispatched).toHaveLength(2);
  });
});
