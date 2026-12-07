// T-94: one alert per event (failed, unclear, missed, key broken/fixed, published), never repeated,
// and a send that fails is tried again later.
import { describe, expect, it, vi } from 'vitest';
import { alertFailures } from '../lib/alerts.ts';
import { checkHealth, type Probe } from '../lib/health.ts';
import { MemoryStore } from './memory-store.ts';

const ENV = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_ALLOWED_USER_IDS: '42', STUDIO_PUBLIC_URL: 'https://studio.example', FB_PAGE_ID: '777' };
const okFetch = () => vi.fn(async () => new Response('{}'));
const texts = (fetchFn: ReturnType<typeof okFetch>): string[] => fetchFn.mock.calls.map(call => JSON.parse((call as any)[1].body).text);
const NOW = new Date('2026-01-05T10:05:00Z');

describe('alerts for every event', () => {
  it('failed post: real error, what to do, link; once only', async () => {
    const store = new MemoryStore();
    store.state.drafts = [{ id: 'd1', status: 'failed', error: 'Facebook said: bad token' }];
    const fetchFn = okFetch();
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    const [text] = texts(fetchFn);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(text).toContain('Facebook said: bad token');
    expect(text).toContain('Retry');
    expect(text).toContain('https://studio.example/#activity');
  });

  it('unclear post: says it may or may not be live and links the page', async () => {
    const store = new MemoryStore();
    store.state.drafts = [{ id: 'd2', status: 'uncertain', error: 'Not confirmed', error_detail: 'timeout', attempt_id: 'a' }];
    const fetchFn = okFetch();
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    const [text] = texts(fetchFn);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(text).toContain('may or may not be live');
    expect(text).toContain('timeout');
    expect(text).toContain('https://www.facebook.com/777');
    expect(text).toMatch(/Check, Mark as published, or Retry/);
  });

  it('missed run: names the schedule, slot and reason; failed run too; in Hebrew when asked', async () => {
    const store = new MemoryStore();
    store.state.missed_runs = [
      { id: 'm1', name: 'Morning', schedule_id: 's', slot: '2026-01-05@10:00', status: 'missed', created_at: NOW.toISOString() },
      { id: 'm2', name: 'Noon', schedule_id: 't', slot: '2026-01-05@12:00', status: 'failed', error: 'OpenAI said no', created_at: NOW.toISOString() }];
    const fetchFn = okFetch();
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any, now: NOW });
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any, now: NOW });
    const all = texts(fetchFn);
    expect(all).toHaveLength(2);
    expect(all[0]).toContain('Morning');
    expect(all[0]).toContain('2026-01-05@10:00');
    expect(all[1]).toContain('OpenAI said no');
    const he = new MemoryStore();
    he.state.missed_runs = [store.state.missed_runs[0]];
    const hebrew = okFetch();
    await alertFailures(he, { env: ENV, fetchFn: hebrew as any, now: NOW, lang: 'he' });
    expect(texts(hebrew)[0]).toContain('הוחמצה');
  });

  it('published: one note with links; video waits for processing; Instagram link joins in', async () => {
    const store = new MemoryStore();
    const base = { text: 'Hi', published_at: NOW.toISOString(), facebook_url: 'https://www.facebook.com/1_2' };
    store.state.drafts = [{ id: 'v', status: 'processing', ...base }];
    const fetchFn = okFetch();
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any, now: NOW });
    expect(fetchFn).not.toHaveBeenCalled(); // Still processing: no note yet.
    store.state.drafts[0].status = 'published';
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any, now: NOW });
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any, now: NOW });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(texts(fetchFn)[0]).toContain('https://www.facebook.com/1_2');

    const both = new MemoryStore();
    both.state.drafts = [{ id: 'b', status: 'published', targets: ['facebook', 'instagram'], ...base }];
    const second = okFetch();
    await alertFailures(both, { env: ENV, fetchFn: second as any, now: NOW });
    expect(second).not.toHaveBeenCalled(); // Waiting for Instagram.
    both.state.drafts[0].instagram = { status: 'published', url: 'https://www.instagram.com/p/x' };
    await alertFailures(both, { env: ENV, fetchFn: second as any, now: NOW });
    expect(second).toHaveBeenCalledTimes(1);
    expect(texts(second)[0]).toContain('https://www.instagram.com/p/x');
  });

  it('a send that fails is tried again later, without sending twice to a channel that worked', async () => {
    const store = new MemoryStore();
    store.state.drafts = [{ id: 'd1', status: 'failed', error: 'boom' }];
    let down = true;
    const fetchFn = vi.fn(async () => down ? new Response('no', { status: 500 }) : new Response('{}'));
    const logs: string[] = [];
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any, log: t => logs.push(t) });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(store.state.alert_outbox).toHaveLength(1);
    down = false;
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(store.state.alert_outbox).toHaveLength(0);
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('retry only goes to the channel that failed', async () => {
    const store = new MemoryStore();
    store.state.drafts = [{ id: 'd1', status: 'failed', error: 'boom' }];
    const env = { ...ENV, GMAIL_ADDRESS: 'a@gmail.com', GMAIL_APP_PASSWORD: 'abcdabcdabcdabcd', ALERT_EMAIL_TO: 'o@x.com' };
    const fetchFn = okFetch();
    let fail = true;
    const sendMail = vi.fn(async () => { if (fail) throw new Error('smtp down'); return {}; });
    const makeTransport: any = () => ({ sendMail });
    await alertFailures(store, { env, fetchFn: fetchFn as any, makeTransport });
    fail = false;
    await alertFailures(store, { env, fetchFn: fetchFn as any, makeTransport });
    await alertFailures(store, { env, fetchFn: fetchFn as any, makeTransport });
    expect(fetchFn).toHaveBeenCalledTimes(1); // Telegram worked the first time.
    expect(sendMail).toHaveBeenCalledTimes(2); // Failed once, worked on the retry, then no more.
  });
});

describe('connection health alerts', () => {
  const probe = (state: { value: Probe }) => async () => state.value;

  it('alerts once when a key breaks, not on every check, and once when it works again', async () => {
    const store = new MemoryStore();
    const openai = { value: { ok: true } as Probe };
    const fetchFn = okFetch();
    let at = NOW.getTime();
    const run = async (force = false) => { at += 7 * 60 * 60 * 1000;
      await checkHealth(store, { env: ENV, fetchFn: fetchFn as any, now: new Date(at), probes: { openai: probe(openai) }, force }); };
    await run();
    expect(fetchFn).not.toHaveBeenCalled(); // Working from the start: nothing to say.
    openai.value = { ok: false, reason: 'OpenAI does not accept the key' };
    await run();
    await run();
    await run(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(texts(fetchFn)[0]).toContain('OpenAI');
    expect(texts(fetchFn)[0]).toContain('Settings → Connections');
    expect(texts(fetchFn)[0]).toContain('https://studio.example/#settings');
    openai.value = { ok: true };
    await run();
    await run();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(texts(fetchFn)[1]).toContain('works again');
  });

  it('does not check again inside 6 hours unless forced, and an unknown result changes nothing', async () => {
    const store = new MemoryStore();
    const fetchFn = okFetch();
    const probeFn = vi.fn(async (): Promise<Probe> => ({ ok: null }));
    const options = { env: ENV, fetchFn: fetchFn as any, probes: { drive: probeFn } };
    await checkHealth(store, { ...options, now: NOW });
    await checkHealth(store, { ...options, now: new Date(NOW.getTime() + 3600_000) });
    expect(probeFn).toHaveBeenCalledTimes(1);
    await checkHealth(store, { ...options, now: new Date(NOW.getTime() + 3600_000), force: true });
    expect(probeFn).toHaveBeenCalledTimes(2);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(store.state.key_health ?? {}).toEqual({});
  });

  it('a broken key whose alert could not be sent is retried on the next check', async () => {
    const store = new MemoryStore();
    let down = true;
    const fetchFn = vi.fn(async () => down ? new Response('no', { status: 500 }) : new Response('{}'));
    const options = { env: ENV, fetchFn: fetchFn as any, probes: { facebook: async (): Promise<Probe> => ({ ok: false, reason: 'the token has expired' }) } };
    await checkHealth(store, { ...options, now: NOW });
    down = false;
    await checkHealth(store, { ...options, now: new Date(NOW.getTime() + 60_000) }); // Not 6 hours yet: only the retry.
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await checkHealth(store, { ...options, now: new Date(NOW.getTime() + 120_000) });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
