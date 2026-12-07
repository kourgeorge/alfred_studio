// Telegram alerts for failed posts and missed scheduled runs: once per failure, silent without a bot.
import { describe, expect, it, vi } from 'vitest';
import { alertFailures, sendAlert } from '../lib/alerts.ts';
import { Runner } from '../lib/runner.ts';
import { MemoryStore } from './memory-store.ts';

const ENV = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_ALLOWED_USER_IDS: '42, 43' };
const failedDraft = { id: 'd1', status: 'failed', error: 'Facebook said\nno' };
const okFetch = () => vi.fn(async () => new Response('{}'));

describe('failure alerts', () => {
  it('sends one alert for a failed post, and none for a repeat', async () => {
    const store = new MemoryStore();
    store.state.drafts = [failedDraft];
    const fetchFn = okFetch();
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchFn.mock.calls[0] as any)[1].body);
    expect(body.chat_id).toBe('42');
    expect(body.text).toContain('Facebook said no');
  });

  it('alerts for an uncertain post (Facebook error) and again when a retry fails the same way', async () => {
    const store = new MemoryStore();
    store.state.drafts = [{ id: 'd2', status: 'uncertain', error: 'Facebook did not return a confirmed result.', attempt_id: 'a1' }];
    const fetchFn = okFetch();
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    store.state.drafts[0].attempt_id = 'a2';
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('alerts about a missed scheduled run', async () => {
    const store = new MemoryStore();
    const now = new Date('2026-01-05T10:05:00Z');
    store.state.missed_runs = [{ id: 'm1', name: 'Ten', schedule_id: 's', slot: '2026-01-05@10:00', status: 'missed',
      created_at: now.toISOString() }];
    const fetchFn = okFetch();
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any, now });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(JSON.parse((fetchFn.mock.calls[0] as any)[1].body).text).toContain('Ten');
  });

  it('does nothing and does not crash when Telegram is not set up', async () => {
    const store = new MemoryStore();
    store.state.drafts = [failedDraft];
    const fetchFn = okFetch();
    await alertFailures(store, { env: {}, fetchFn: fetchFn as any });
    await alertFailures(store, { env: { TELEGRAM_BOT_TOKEN: 'tok' }, fetchFn: fetchFn as any });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('survives a failing send', async () => {
    const store = new MemoryStore();
    store.state.drafts = [failedDraft];
    const logs: string[] = [];
    const fetchFn = vi.fn(async () => { throw new Error('secret tok'); });
    await expect(alertFailures(store, { env: ENV, fetchFn: fetchFn as any, log: t => logs.push(t) })).resolves.toBeUndefined();
    expect(logs.join()).not.toContain('tok');
  });

  it('a failed command in the runner sends an alert and a throwing alert does not break the run', async () => {
    const store = new MemoryStore();
    const studio = { tick: vi.fn(), command: vi.fn(async () => { store.state.drafts = [failedDraft]; }) };
    const alert = vi.fn(async () => { throw new Error('boom'); });
    const r = new Runner(studio as any, store, { env: () => ({}), settingsEnv: () => ({}), log: () => {}, notify: async () => {}, alert });
    await r.command({ id: 'c1', action: 'publish' });
    expect(studio.command).toHaveBeenCalled();
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('uses the dashboard bot settings, and respects the off switch', async () => {
    const files: Record<string, string> = { 'telegram/settings.json': JSON.stringify({ users: ['42'],
      secrets: { TELEGRAM_BOT_TOKEN: '123456:' + 'a'.repeat(35) } }) };
    const store: any = new MemoryStore();
    store.readText = async (f: string) => files[f] ? { text: files[f], sha: 's' } : null;
    store.state.drafts = [failedDraft];
    const fetchFn = okFetch();
    await alertFailures(store, { env: {}, fetchFn: fetchFn as any });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(JSON.parse((fetchFn.mock.calls[0] as any)[1].body).chat_id).toBe('42');

    files['telegram/settings.json'] = JSON.stringify({ enabled: false });
    store.state.drafts = [{ id: 'd9', status: 'failed', error: 'x' }];
    await alertFailures(store, { env: ENV, fetchFn: fetchFn as any });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
