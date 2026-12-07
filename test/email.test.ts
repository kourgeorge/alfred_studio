// Email alerts: the test email, a bad password, sendAlert on both channels, and the failure alert by email.
import { describe, expect, it, vi } from 'vitest';
import { emailSettings, sendTestEmail, checkAlertAddresses, type TransportFactory } from '../lib/email.ts';
import { alertFailures, sendAlert } from '../lib/alerts.ts';
import { MemoryStore } from './memory-store.ts';

const MAIL = { GMAIL_ADDRESS: 'owner@gmail.com', GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop' };
const TG = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_ALLOWED_USER_IDS: '42' };

function fake(fail?: unknown) {
  const sent: any[] = [];
  const made: any[] = [];
  const make: TransportFactory = settings => {
    made.push(settings);
    return { sendMail: async message => { if (fail) throw fail; sent.push(message); } };
  };
  return { sent, made, make };
}

describe('test email', () => {
  it('sends with the right from, to and subject (to defaults to the Gmail address)', async () => {
    const f = fake();
    const result = await sendTestEmail(MAIL, 'en', f.make);
    expect(result).toEqual({ ok: true, to: 'owner@gmail.com', sent: ['owner@gmail.com'], refused: [] });
    expect(f.sent[0]).toMatchObject({ from: 'owner@gmail.com', to: 'owner@gmail.com', subject: 'Alfred Studio: test email' });
    expect(f.made[0].password).toBe('abcdefghijklmnop');
  });

  it('uses a separate "send alerts to" address and the Hebrew subject', async () => {
    const f = fake();
    await sendTestEmail({ ...MAIL, ALERT_EMAIL_TO: 'boss@example.com' }, 'he', f.make);
    expect(f.sent[0]).toMatchObject({ from: 'owner@gmail.com', to: 'boss@example.com' });
    expect(f.sent[0].subject).toContain('בדיקה');
  });

  it('sends to several addresses and reports each one, including a refused one', async () => {
    const env = { ...MAIL, ALERT_EMAIL_TO: 'a@x.com, b@y.com;\nc@z.com' };
    const f = fake();
    const result = await sendTestEmail(env, 'en', f.make);
    expect(result).toMatchObject({ ok: true, to: 'a@x.com, b@y.com, c@z.com', sent: ['a@x.com', 'b@y.com', 'c@z.com'], refused: [] });
    expect(f.sent.map(m => m.to)).toEqual(['a@x.com', 'b@y.com', 'c@z.com']);
    const sent: string[] = [];
    const partial = await sendTestEmail(env, 'en', () => ({ sendMail: async m => { if (m.to === 'b@y.com') throw new Error('mailbox unavailable'); sent.push(m.to); } }));
    expect(partial).toMatchObject({ ok: true, sent: ['a@x.com', 'c@z.com'], refused: [{ address: 'b@y.com' }] });
    expect(sent).toEqual(['a@x.com', 'c@z.com']);
  });

  it('an alert reaches every address; empty means the Gmail address', async () => {
    const f = fake();
    await sendAlert('post_failed', 'A post failed', [], { env: { ...MAIL, ALERT_EMAIL_TO: 'a@x.com,b@y.com' }, makeTransport: f.make });
    expect(f.sent.map(m => m.to)).toEqual(['a@x.com', 'b@y.com']);
    const g = fake();
    await sendAlert('post_failed', 'A post failed', [], { env: { ...MAIL, ALERT_EMAIL_TO: '  ' }, makeTransport: g.make });
    expect(g.sent.map(m => m.to)).toEqual(['owner@gmail.com']);
  });

  it('checks addresses: bad, duplicate and too many are named', () => {
    expect(checkAlertAddresses('a@x.com; b@y.com')).toEqual({ ok: true, list: ['a@x.com', 'b@y.com'] });
    expect(checkAlertAddresses('')).toEqual({ ok: true, list: [] });
    expect(checkAlertAddresses('a@x.com, nope')).toMatchObject({ ok: false, error: expect.stringContaining('nope') });
    expect(checkAlertAddresses('a@x.com, A@x.com')).toMatchObject({ ok: false, error: expect.stringContaining('A@x.com') });
    expect(checkAlertAddresses(Array.from({ length: 11 }, (_, i) => `u${i}@x.com`).join(','))).toMatchObject({ ok: false });
  });

  it('says clearly when Gmail refuses the app password, without showing it', async () => {
    const f = fake(Object.assign(new Error('Invalid login: 535 abcdefghijklmnop'), { code: 'EAUTH', responseCode: 535 }));
    const result = await sendTestEmail(MAIL, 'en', f.make);
    expect(result.ok).toBe(false);
    expect((result as any).error).toContain('Gmail refused the app password');
    expect(JSON.stringify(result)).not.toContain('abcdefghijklmnop');
  });

  it('says plainly when nothing is set up, and never throws', async () => {
    expect(emailSettings({})).toBeNull();
    const result = await sendTestEmail({}, 'en', fake().make);
    expect(result).toMatchObject({ ok: false });
    const odd = await sendTestEmail(MAIL, 'en', () => { throw new Error('boom abcdefghijklmnop'); });
    expect(odd.ok).toBe(false);
    expect(JSON.stringify(odd)).not.toContain('abcdefghijklmnop');
  });
});

describe('sendAlert', () => {
  it('reaches both channels', async () => {
    const f = fake();
    const fetchFn = vi.fn(async () => new Response('{}'));
    const r = await sendAlert('post_failed', 'A post failed', ['https://s.example/#activity'], { env: { ...MAIL, ...TG }, fetchFn: fetchFn as any, makeTransport: f.make });
    expect(r).toEqual({ telegram: 'sent', email: 'sent' });
    expect(JSON.parse((fetchFn.mock.calls[0] as any)[1].body).text).toContain('https://s.example/#activity');
    expect(f.sent[0].text).toContain('A post failed');
    expect(f.sent[0].subject).toBe('Alfred Studio: a post failed');
  });

  it('survives one channel failing', async () => {
    const f = fake();
    const down = vi.fn(async () => { throw new Error('secret tok'); });
    const logs: string[] = [];
    const r = await sendAlert('other', 'x', [], { env: { ...MAIL, ...TG }, fetchFn: down as any, makeTransport: f.make, log: t => logs.push(t) });
    expect(r).toEqual({ telegram: 'failed', email: 'sent' });
    expect(logs.join()).not.toContain('tok');
    const bad = fake(new Error('down'));
    const ok = vi.fn(async () => new Response('{}'));
    const r2 = await sendAlert('other', 'x', [], { env: { ...MAIL, ...TG }, fetchFn: ok as any, makeTransport: bad.make, log: () => {} });
    expect(r2).toEqual({ telegram: 'sent', email: 'failed' });
  });

  it('does nothing when no channel is set up', async () => {
    expect(await sendAlert('other', 'x', [], { env: {} })).toEqual({ telegram: 'off', email: 'off' });
  });
});

describe('failure alerts by email', () => {
  const draft = { id: 'd1', status: 'failed', error: 'Facebook said no', text: 'Good morning everyone, this is a long caption', source: { name: 'IMG_1.jpg' } };

  it('sends one email per failure (email only, no Telegram), with caption, image and link, and no repeats', async () => {
    const store = new MemoryStore();
    store.state.drafts = [draft];
    const f = fake();
    const env = { ...MAIL, STUDIO_PUBLIC_URL: 'https://studio.example' };
    await alertFailures(store, { env, makeTransport: f.make });
    await alertFailures(store, { env, makeTransport: f.make });
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].text).toContain('Facebook said no');
    expect(f.sent[0].text).toContain('Good morning everyone');
    expect(f.sent[0].text).toContain('IMG_1.jpg');
    expect(f.sent[0].text).toContain('https://studio.example/#activity');
  });

  it('with both channels each gets it once, in Hebrew when asked', async () => {
    const store = new MemoryStore();
    store.state.drafts = [draft];
    const f = fake();
    const fetchFn = vi.fn(async () => new Response('{}'));
    const env = { ...MAIL, ...TG };
    await alertFailures(store, { env, makeTransport: f.make, fetchFn: fetchFn as any, lang: 'he' });
    await alertFailures(store, { env, makeTransport: f.make, fetchFn: fetchFn as any, lang: 'he' });
    expect(f.sent).toHaveLength(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(f.sent[0].subject).toContain('נכשל');
  });

  it('a failing mail does not break the alert run', async () => {
    const store = new MemoryStore();
    store.state.drafts = [draft];
    const f = fake(new Error('down'));
    await expect(alertFailures(store, { env: MAIL, makeTransport: f.make, log: () => {} })).resolves.toBeUndefined();
  });
});

describe('POST /api/email/test', () => {
  it('needs sign-in, sends with the saved settings, and reports a refused password', async () => {
    const { makeApp } = await import('./app-helpers.ts');
    const f = fake();
    const t = await makeApp({ options: { makeTransport: f.make } });
    const token = await t.login();
    expect((await t.call('/api/email/test', { method: 'POST', value: {} })).statusCode).toBe(401);
    const none = await t.call('/api/email/test', { method: 'POST', token, value: {} });
    expect(none.json().ok).toBe(false);
    for (const [name, value] of Object.entries({ ...MAIL, ALERT_EMAIL_TO: 'boss@example.com' }))
      await t.call(`/api/secrets/${name}`, { method: 'PUT', token, value: { value } });
    const ok = await t.call('/api/email/test', { method: 'POST', token, value: { lang: 'en' } });
    expect(ok.json()).toEqual({ ok: true, to: 'boss@example.com', sent: ['boss@example.com'], refused: [] });
    const badSave = await t.call('/api/secrets/ALERT_EMAIL_TO', { method: 'PUT', token, value: { value: 'a@x.com, oops' } });
    expect(badSave.statusCode).toBe(400);
    expect(JSON.stringify(badSave.json())).toContain('oops');
    expect(f.sent[0]).toMatchObject({ from: 'owner@gmail.com', to: 'boss@example.com', subject: 'Alfred Studio: test email' });
    const bad = await makeApp({ options: { makeTransport: fake(Object.assign(new Error('x'), { code: 'EAUTH' })).make } });
    const t2 = await bad.login();
    for (const [name, value] of Object.entries(MAIL)) await bad.call(`/api/secrets/${name}`, { method: 'PUT', token: t2, value: { value } });
    expect((await bad.call('/api/email/test', { method: 'POST', token: t2, value: {} })).json().error).toContain('Gmail refused the app password');
  }, 30000);
});
