// T-102: the owner picks which events send an alert, per network and channel, and how much the email says.
import { describe, expect, it, vi } from 'vitest';
import { alertFailures } from '../lib/alerts.ts';
import { alertSettingsOf, ALERT_EVENTS, validateCommand, type AlertSettings } from '../lib/state.ts';
import { MemoryStore } from './memory-store.ts';
import { makeApp } from './app-helpers.ts';

const ENV = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_ALLOWED_USER_IDS: '42', GMAIL_ADDRESS: 'a@gmail.com', GMAIL_APP_PASSWORD: 'abcdabcdabcdabcd', ALERT_EMAIL_TO: 'o@x.com' };
const NOW = new Date('2026-12-01T10:00:00Z');

function rig(settings?: Partial<AlertSettings> & { off?: [string, 'email' | 'telegram'][] }) {
  const store = new MemoryStore();
  if (settings) {
    const full = alertSettingsOf(undefined);
    for (const [event, channel] of settings.off ?? []) (full.events as any)[event][channel] = false;
    store.state.alert_settings = { ...full, reason: settings.reason ?? true, caption: settings.caption ?? true };
  }
  const fetchFn = vi.fn(async () => new Response('{}'));
  const sendMail = vi.fn(async (_message: any) => ({}));
  const logs: string[] = [];
  const run = () => alertFailures(store, { env: ENV, fetchFn: fetchFn as any, makeTransport: (() => ({ sendMail })) as any, now: NOW, log: t => logs.push(t) });
  return { store, fetchFn, sendMail, logs, run };
}
const published = { id: 'p1', status: 'published', text: 'Hello world caption', published_at: NOW.toISOString(), facebook_url: 'https://www.facebook.com/1_2' };

describe('alert settings', () => {
  it('defaults (nothing saved) send on every channel, as before', async () => {
    const r = rig();
    r.store.state.drafts = [{ ...published }, { id: 'f1', status: 'failed', error: 'Token expired', text: 'Cap' }];
    await r.run();
    expect(r.fetchFn).toHaveBeenCalledTimes(2);
    expect(r.sendMail).toHaveBeenCalledTimes(2);
    expect(alertSettingsOf(undefined).reason).toBe(true);
  });

  it('published off by email stops that email, Telegram still gets it', async () => {
    const r = rig({ off: [['published_facebook', 'email']] });
    r.store.state.drafts = [{ ...published }];
    await r.run();
    expect(r.sendMail).not.toHaveBeenCalled();
    expect(r.fetchFn).toHaveBeenCalledTimes(1);
    expect(r.logs.some(l => l.includes('alert skipped by settings'))).toBe(true);
    await r.run();
    expect(r.fetchFn).toHaveBeenCalledTimes(1); // Never sent twice.
  });

  it('Instagram failed off, Facebook failed on: only the Facebook one goes out', async () => {
    const r = rig({ off: [['failed_instagram', 'email'], ['failed_instagram', 'telegram']] });
    r.store.state.drafts = [
      { id: 'fb', status: 'failed', error: 'Facebook broke', text: 'A' },
      { id: 'ig', status: 'failed', error: 'Instagram broke', targets: ['instagram'], text: 'B' },
    ];
    await r.run();
    expect(r.sendMail).toHaveBeenCalledTimes(1);
    expect(r.sendMail.mock.calls[0]![0].text).toContain('Facebook broke');
    expect(r.fetchFn).toHaveBeenCalledTimes(1);
  });

  it('the email has the real reason when on, and not when off (Telegram keeps it)', async () => {
    const on = rig();
    on.store.state.drafts = [{ id: 'f1', status: 'failed', error: 'Token expired for real', text: 'My caption here', source: { name: 'photo.jpg' } }];
    await on.run();
    const body = on.sendMail.mock.calls[0]![0].text as string;
    expect(body).toContain('Token expired for real');
    expect(body).toContain('My caption here');
    expect(body).toContain('photo.jpg');
    expect(body).not.toContain('\u0001');
    const off = rig({ reason: false, caption: false });
    off.store.state.drafts = [{ id: 'f1', status: 'failed', error: 'Token expired for real', text: 'My caption here', source: { name: 'photo.jpg' } }];
    await off.run();
    const quiet = off.sendMail.mock.calls[0]![0].text as string;
    expect(quiet).not.toContain('Token expired for real');
    expect(quiet).not.toContain('My caption here');
    expect(quiet).toContain('photo.jpg');
    expect(JSON.parse((off.fetchFn.mock.calls[0] as any)[1].body).text).toContain('Token expired for real');
  });

  it('settings save through the real endpoint, and bad values are refused', async () => {
    const { call, login, dispatched } = await makeApp();
    const token = await login();
    const good = alertSettingsOf(undefined);
    good.events.published_facebook.email = false;
    const post = (alert_settings: unknown) => call('/api/commands', { method: 'POST', token, value: { id: 'alerts-1', action: 'save_alert_settings', alert_settings } });
    expect((await post(good)).statusCode).toBe(204);
    expect(dispatched.at(-1)?.alert_settings.events.published_facebook.email).toBe(false);
    const bad: unknown[] = [null, 'yes', { ...good, reason: 'yes' }, { ...good, caption: undefined },
      { ...good, events: { ...good.events, nonsense: { email: true, telegram: true } } },
      { ...good, events: { ...good.events, run_missed: { email: 'no', telegram: true } } },
      { ...good, events: { run_missed: good.events.run_missed } }];
    for (const value of bad) expect((await post(value)).statusCode, JSON.stringify(value)).toBe(400);
    expect(() => validateCommand({ id: 'x', action: 'save_alert_settings', alert_settings: good })).not.toThrow();
    expect(ALERT_EVENTS.length).toBe(10);
  });
});
