// T-100: checks right before a publish (and an hour ahead for scheduled posts), and a short history
// of what happened to each post.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkflowError } from '../lib/facebook.ts';
import { Runner } from '../lib/runner.ts';
import { HISTORY_LIMIT, addHistory, captionProblems, keyProblems, mediaProblems } from '../lib/state.ts';
import { Studio, type StudioMedia } from '../lib/studio.ts';
import { MemoryStore } from './memory-store.ts';

type Json = Record<string, any>;
const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(40)]);
const FB_LINK = 'https://www.facebook.com/page/posts/1';

class Media {
  config = { fbPageAccessToken: 't' };
  posts: Json[] = [];
  missing = false;
  async download(): Promise<Uint8Array> {
    if (this.missing) throw new Error('File not found');
    return PNG;
  }
  async publish(draft: Json): Promise<Json> {
    this.posts.push(draft);
    return { id: '1_2', post_id: 'page_1_2' };
  }
  async findFacebookPost(): Promise<null> { return null; }
  async readFacebookPost(): Promise<Json> { return { url: FB_LINK, createdAt: null }; }
}

const goodKey = async () => ({ ok: true, checks: [{ network: 'facebook', id: 'token_valid', ok: true }] });
const expiredKey = async () => ({ ok: false, checks: [{ network: 'facebook', id: 'token_expired', ok: false }] });

let store: MemoryStore;
let media: Media;
let now: Date;
let keyCheck: () => Promise<Json>;
let alerts: string[];
let app: Studio;

const addDraft = (extra: Json = {}): void => {
  store.state.drafts.unshift({ id: 'd1', type: 'image', status: 'draft', revision: 1, text: 'Hello', preview: null,
    targets: ['facebook'], source: { key: 'k', name: 'n' }, ...extra });
};
const draft = (): Json => store.state.drafts.find((d: Json) => d.id === 'd1');
const publish = (id = 'publish-0001') => app.command({ id, action: 'publish', draft_id: 'd1', revision: draft().revision });

beforeEach(() => {
  store = new MemoryStore();
  media = new Media();
  now = new Date('2030-01-07T09:00:00Z');
  keyCheck = goodKey;
  alerts = [];
  app = new Studio(store, () => media as unknown as StudioMedia, {
    clock: () => now, log: () => {}, keyCheck: true,
    checkConnection: (async (...args: any[]) => keyCheck(...(args as []))) as any,
    alert: async text => { alerts.push(text); },
  });
});

describe('checks before a publish', () => {
  it('an expired key stops the publish with a clear reason and nothing is sent', async () => {
    addDraft();
    keyCheck = expiredKey;
    await expect(publish()).rejects.toThrow(/page key has expired/);
    expect(media.posts).toHaveLength(0);
    expect(draft().status).toBe('failed');
    expect(draft().error).toContain('expired');
    expect(draft().history.map((e: Json) => e.kind)).toEqual(['checks_failed']);
    // Retryable: fix the key and publish again.
    keyCheck = goodKey;
    await publish('publish-0002');
    expect(draft().status).toBe('published');
    expect(media.posts).toHaveLength(1);
  });

  it('a missing media file stops the publish and nothing is sent', async () => {
    addDraft();
    media.missing = true;
    await expect(publish()).rejects.toThrow(/Could not read the photo or video/);
    expect(media.posts).toHaveLength(0);
    expect(draft().status).toBe('failed');
  });

  it('an Instagram caption over 2,200 characters is refused and nothing is sent', async () => {
    addDraft({ targets: ['facebook', 'instagram'], text: 'x'.repeat(2201) });
    await expect(publish()).rejects.toThrow(/too long for Instagram/);
    expect(media.posts).toHaveLength(0);
    // The same problem shows in the "Ready to post" answer.
    const answer = await app.command({ id: 'check-0001', action: 'check_ready', draft_id: 'd1' }) as Json;
    expect(answer.ready).toBe(false);
    expect(answer.problems.join(' ')).toContain('2,200');
  });

  it('too many hashtags for Instagram stops the publish', async () => {
    addDraft({ targets: ['facebook', 'instagram'], text: Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ') });
    await expect(publish()).rejects.toThrow(/too many hashtags/);
    expect(media.posts).toHaveLength(0);
  });

  it('check_ready says ready for a good post and writes it in the history', async () => {
    addDraft();
    expect(await app.command({ id: 'check-0002', action: 'check_ready', draft_id: 'd1' })).toEqual({ ready: true, problems: [] });
    expect(draft().history.map((e: Json) => e.kind)).toEqual(['checks_passed']);
    expect(media.posts).toHaveLength(0);
  });

  it('plain checks: links, sizes, formats and keys', () => {
    expect(captionProblems({ type: 'image', text: 'See https://nope and http://' }, ['facebook']).length).toBe(2);
    expect(captionProblems({ type: 'image', text: 'See https://example.com/a.' }, ['facebook'])).toEqual([]);
    expect(mediaProblems({ type: 'image' }, new Uint8Array(9 * 1024 * 1024), ['facebook', 'instagram'], () => 'image/png').join(' '))
      .toContain('too big for Instagram');
    expect(mediaProblems({ type: 'video' }, new Uint8Array(64), ['facebook'], () => null).join(' ')).toContain('not a valid MP4');
    expect(keyProblems([{ network: 'instagram', id: 'ig_not_linked', ok: false }], ['facebook'])).toEqual([]);
    expect(keyProblems([{ network: 'instagram', id: 'ig_not_linked', ok: false }], ['instagram'])[0]).toContain('not linked');
  });
});

describe('checking scheduled posts ahead of time', () => {
  it('alerts once, an hour before, when a scheduled post would fail', async () => {
    addDraft({ status: 'scheduled', scheduled_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString() });
    keyCheck = expiredKey;
    expect(await app.precheckScheduled(now)).toBe(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('expired');
    expect(draft().precheck.ok).toBe(false);
    expect(draft().history.map((e: Json) => e.kind)).toEqual(['checks_failed', 'alert']);
    expect(await app.precheckScheduled(now)).toBe(0); // Not again for the same version.
    expect(alerts).toHaveLength(1);
  });

  it('does not look at posts that are more than an hour away, and stays quiet when all is well', async () => {
    addDraft({ status: 'scheduled', scheduled_at: new Date(now.getTime() + 3 * 3600 * 1000).toISOString() });
    keyCheck = expiredKey;
    expect(await app.precheckScheduled(now)).toBe(0);
    keyCheck = goodKey;
    expect(await app.precheckScheduled(new Date(now.getTime() + 2.5 * 3600 * 1000))).toBe(1);
    expect(alerts).toHaveLength(0);
    expect(draft().precheck.ok).toBe(true);
  });

  it('the runner asks for the check on every look at the clock', async () => {
    const precheckScheduled = vi.fn(async () => 0);
    const studio = { command: vi.fn(), tick: vi.fn(async () => {}), precheckScheduled };
    const runner = new Runner(studio as any, store, { env: () => ({}), settingsEnv: () => ({}), now: () => now, notify: async () => {},
      alert: async () => {}, health: async () => {}, log: () => {} });
    await runner.check();
    expect(precheckScheduled).toHaveBeenCalledWith(now);
  });
});

describe('history of a post', () => {
  it('a full publish writes the events in order', async () => {
    addDraft();
    await publish();
    expect(draft().history.map((e: Json) => e.kind)).toEqual(['checks_passed', 'sent', 'facebook_answer', 'confirmed']);
    const events: Json[] = draft().history;
    expect(events[1]!.attempt_id).toBe('publish-0001');
    expect(events[2]!.text).toContain('1_2');
    expect(events[3]!.url).toBe(FB_LINK);
    expect(events.every(e => typeof e.at === 'string')).toBe(true);
  });

  it('keeps only the last 50 events', async () => {
    addDraft({ history: Array.from({ length: 70 }, (_, i) => ({ at: '2030-01-01T00:00:00Z', kind: 'old', text: `old ${i}` })) });
    await publish();
    expect(draft().history).toHaveLength(HISTORY_LIMIT);
    expect(draft().history.at(-1).kind).toBe('confirmed');
    const target: Json = {};
    for (let i = 0; i < 80; i++) addHistory(target, 'at', 'k', `e${i}`);
    expect(target.history).toHaveLength(HISTORY_LIMIT);
    expect(target.history[0].text).toBe('e30');
  });

  it('a refused post and a retry are written', async () => {
    addDraft();
    const real = media.publish.bind(media);
    media.publish = async () => { throw new WorkflowError('Facebook refused the post.', 400); };
    await expect(publish()).rejects.toBeTruthy();
    expect(draft().status).toBe('failed');
    expect(draft().history.map((e: Json) => e.kind)).toEqual(['checks_passed', 'sent', 'facebook_answer']);
    expect(draft().history.at(-1).text).toContain('refused');
    media.publish = real;
    await publish('publish-0002');
    expect(draft().history.map((e: Json) => e.kind)).toEqual(
      ['checks_passed', 'sent', 'facebook_answer', 'retry', 'checks_passed', 'sent', 'facebook_answer', 'confirmed']);
  });
});
