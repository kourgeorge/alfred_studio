// Staying signed in: the HttpOnly session cookie, "Stay signed in for 30 days", the page-load
// session check, sign out, and the cross-site (CSRF) rule for requests that use the cookie.
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REMEMBER_SECONDS, SESSION_SECONDS, authenticated, createSession, readSession } from '../lib/auth.ts';
import type { Env } from '../lib/secrets.ts';
import { PASSWORD, makeApp } from './app-helpers.ts';

afterEach(() => { vi.useRealTimers(); });

const ORIGIN = 'https://alfstudio.kour.me';
const https = { 'x-forwarded-proto': 'https', host: 'alfstudio.kour.me', origin: ORIGIN };
const env: Env = { STUDIO_PASSWORD: PASSWORD, SESSION_SECRET: 'test-signing-secret' };

/** The Set-Cookie header of a response, as one string. */
const setCookie = (response: { headers: Record<string, unknown> }): string => {
  const value = response.headers['set-cookie'];
  return Array.isArray(value) ? value.join('\n') : String(value ?? '');
};
/** The "name=value" part of a Set-Cookie header, for the next request's Cookie header. */
const cookieOf = (response: { headers: Record<string, unknown> }): string => setCookie(response).split(';')[0] ?? '';

describe('the session cookie', () => {
  it('login sets an HttpOnly, SameSite=Strict, Secure cookie behind https, and GET /api/session with it says signed in', async () => {
    const { call } = await makeApp();
    const login = await call('/api/login', { method: 'POST', value: { password: PASSWORD, remember: true }, headers: https });
    expect(login.statusCode).toBe(200);
    const header = setCookie(login);
    expect(header).toMatch(/^studio_session=[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+;/);
    for (const part of ['HttpOnly', 'SameSite=Strict', 'Secure', 'Path=/api']) expect(header.split('; ')).toContain(part);
    expect(login.json().cookie).toBe(true);

    const session = await call('/api/session', { headers: { ...https, cookie: cookieOf(login) } });
    expect(session.statusCode).toBe(200);
    expect(session.json().signed_in).toBe(true);
    // The cookie alone opens the private routes, so a reload goes straight in.
    expect((await call('/api/state', { headers: { ...https, cookie: cookieOf(login) } })).statusCode).toBe(200);
    // Without it, the page is told to show the login screen.
    expect((await call('/api/session', { headers: https })).statusCode).toBe(401);
  });

  it('plain http sets no Secure flag on 127.0.0.1 (local use), and no cookie at all from another host', async () => {
    const { call } = await makeApp();
    const local = await call('/api/login', { method: 'POST', value: { password: PASSWORD }, headers: { host: '127.0.0.1:9470' } });
    expect(setCookie(local)).toContain('HttpOnly');
    expect(setCookie(local)).not.toContain('Secure');
    const remote = await call('/api/login', { method: 'POST', value: { password: PASSWORD }, headers: { host: 'studio.example.com' } });
    expect(remote.statusCode).toBe(200);
    expect(remote.headers['set-cookie']).toBeUndefined();
    expect(remote.json().cookie).toBe(false);
    expect(typeof remote.json().token).toBe('string');
  });

  it('"Stay signed in" gives a 30-day cookie; without it, a browser-session cookie and an 8-hour session', async () => {
    const { call } = await makeApp();
    const kept = await call('/api/login', { method: 'POST', value: { password: PASSWORD, remember: true }, headers: https });
    expect(setCookie(kept)).toContain(`Max-Age=${REMEMBER_SECONDS}`);
    const keptExp = readSession(kept.json().token, env)?.exp ?? 0;
    expect(keptExp - Math.floor(Date.now() / 1000)).toBeGreaterThan(REMEMBER_SECONDS - 60);

    for (const value of [{ password: PASSWORD, remember: false }, { password: PASSWORD }, { password: PASSWORD, remember: 'yes' }]) {
      const short = await call('/api/login', { method: 'POST', value, headers: https });
      expect(setCookie(short)).not.toContain('Max-Age');
      const exp = readSession(short.json().token, env)?.exp ?? 0;
      expect(exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(SESSION_SECONDS);
    }

    // 29 days on, the remembered cookie still works; after 30 days it does not.
    const cookie = cookieOf(kept);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 29 * 24 * 60 * 60 * 1000);
    expect((await call('/api/session', { headers: { ...https, cookie } })).statusCode).toBe(200);
    vi.setSystemTime(Date.now() + 2 * 24 * 60 * 60 * 1000);
    expect((await call('/api/session', { headers: { ...https, cookie } })).statusCode).toBe(401);
  });

  it('a short session ends after 8 hours, cookie or not', async () => {
    const { call } = await makeApp();
    const login = await call('/api/login', { method: 'POST', value: { password: PASSWORD, remember: false }, headers: https });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 9 * 60 * 60 * 1000);
    expect((await call('/api/session', { headers: { ...https, cookie: cookieOf(login) } })).statusCode).toBe(401);
  });

  it('a forged, altered, expired or over-30-day token is refused, as a cookie and as a Bearer header', async () => {
    const { call } = await makeApp();
    const now = Date.now();
    const good = createSession(env, now, REMEMBER_SECONDS);
    // Signed with the right key but asking for 31 days (as a stolen key or an old bug might): refused.
    const tooLong = (() => {
      const payload = Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + REMEMBER_SECONDS + 24 * 3600, nonce: 'x' })).toString('base64');
      return `${payload}.${createHmac('sha256', `${env.SESSION_SECRET}\0${env.STUDIO_PASSWORD}`).update(payload).digest('base64')}`;
    })();
    const forged = createSession({ ...env, SESSION_SECRET: 'someone-elses-secret' }, now, REMEMBER_SECONDS);
    const altered = `${good.slice(0, -8)}AAAAAAAA`;
    const expired = createSession(env, now - 9 * 60 * 60 * 1000);
    expect(readSession(good, env, now)).not.toBeNull();
    for (const bad of [tooLong, forged, altered, expired, 'invented', '', 'a.b.c', `${'x'.repeat(2000)}.y`]) {
      expect(authenticated(`Bearer ${bad}`, env, now)).toBe(false);
      expect(authenticated({ cookie: `studio_session=${bad}` }, env, now)).toBe(false);
      expect((await call('/api/session', { headers: { ...https, cookie: `studio_session=${bad}` } })).statusCode).toBe(401);
      expect((await call('/api/state', { token: bad })).statusCode).toBe(401);
    }
    // createSession never makes a token longer than 30 days.
    const capped = readSession(createSession(env, now, 365 * 24 * 3600), env, now);
    expect((capped?.exp ?? 0) - Math.floor(now / 1000)).toBe(REMEMBER_SECONDS);
  });

  it('changing SESSION_SECRET signs everyone out', async () => {
    const { call, env: appEnv } = await makeApp();
    const login = await call('/api/login', { method: 'POST', value: { password: PASSWORD, remember: true }, headers: https });
    appEnv.SESSION_SECRET = 'a-new-secret';
    expect((await call('/api/session', { headers: { ...https, cookie: cookieOf(login) } })).statusCode).toBe(401);
  });
});

describe('cross-site requests with the cookie (CSRF)', () => {
  it('a cross-origin POST with the cookie is refused, and nothing is dispatched', async () => {
    const { call, dispatched } = await makeApp();
    const cookie = cookieOf(await call('/api/login', { method: 'POST', value: { password: PASSWORD, remember: true }, headers: https }));
    const command = { id: 'csrf-command-1', action: 'refresh' };
    const evil = await call('/api/commands', { method: 'POST', value: command, headers: { ...https, origin: 'https://evil.example', cookie } });
    expect(evil.statusCode).toBe(403);
    // No Origin and no same-origin Fetch Metadata: also refused when only the cookie signs it in.
    const bare = await call('/api/commands', { method: 'POST', value: command, headers: { host: https.host, 'x-forwarded-proto': 'https', cookie } });
    expect(bare.statusCode).toBe(403);
    const sibling = await call('/api/secrets/OPENAI_API_KEY', { method: 'PUT', value: { value: 'sk-x' },
      headers: { host: https.host, 'x-forwarded-proto': 'https', 'sec-fetch-site': 'same-site', cookie } });
    expect(sibling.statusCode).toBe(403);
    expect(dispatched).toEqual([]);
    // From the studio page it works.
    expect((await call('/api/commands', { method: 'POST', value: command, headers: { ...https, cookie } })).statusCode).toBe(204);
    expect((await call('/api/commands', { method: 'POST', value: { ...command, id: 'csrf-command-2' },
      headers: { host: https.host, 'x-forwarded-proto': 'https', 'sec-fetch-site': 'same-origin', cookie } })).statusCode).toBe(204);
    expect(dispatched.map(c => c.id)).toEqual(['csrf-command-1', 'csrf-command-2']);
  });

  it('a cross-origin logout is refused', async () => {
    const { call } = await makeApp();
    const cookie = cookieOf(await call('/api/login', { method: 'POST', value: { password: PASSWORD }, headers: https }));
    expect((await call('/api/logout', { method: 'POST', headers: { ...https, origin: 'https://evil.example', cookie } })).statusCode).toBe(403);
    expect((await call('/api/logout', { method: 'POST', headers: { host: https.host, cookie } })).statusCode).toBe(403);
    expect((await call('/api/session', { headers: { ...https, cookie } })).statusCode).toBe(200);
  });
});

describe('sign out', () => {
  it('clears the cookie, and the next request is 401 (even replaying the old cookie)', async () => {
    const { call } = await makeApp();
    const login = await call('/api/login', { method: 'POST', value: { password: PASSWORD, remember: true }, headers: https });
    const cookie = cookieOf(login);
    const out = await call('/api/logout', { method: 'POST', headers: { ...https, cookie } });
    expect(out.statusCode).toBe(204);
    const cleared = setCookie(out);
    expect(cleared).toMatch(/^studio_session=;/);
    expect(cleared).toContain('Max-Age=0');
    expect(cleared).toContain('HttpOnly');
    expect(cleared).toContain('Path=/api');
    // The browser now sends the emptied cookie: 401.
    expect((await call('/api/session', { headers: { ...https, cookie: cookieOf(out) } })).statusCode).toBe(401);
    // A copy of the old cookie no longer works either.
    expect((await call('/api/session', { headers: { ...https, cookie } })).statusCode).toBe(401);
    expect((await call('/api/state', { headers: { ...https, cookie } })).statusCode).toBe(401);
  });

  it('works after the session already ended, so a stale cookie can always be removed', async () => {
    const { call } = await makeApp();
    const out = await call('/api/logout', { method: 'POST', headers: { ...https, cookie: 'studio_session=stale' } });
    expect(out.statusCode).toBe(204);
    expect(setCookie(out)).toContain('Max-Age=0');
  });
});

describe('the Bearer header (Telegram and other clients)', () => {
  it('still works without any cookie, for reads and changes, with no Origin', async () => {
    const { call, login, dispatched } = await makeApp();
    const token = await login();
    expect((await call('/api/state', { token })).statusCode).toBe(200);
    expect((await call('/api/session', { token })).json().signed_in).toBe(true);
    expect((await call('/api/commands', { method: 'POST', token, value: { id: 'bearer-command-1', action: 'refresh' } })).statusCode).toBe(204);
    expect(dispatched.map(c => c.id)).toEqual(['bearer-command-1']);
    // A bad Bearer header is not rescued by a good cookie.
    const cookie = cookieOf(await call('/api/login', { method: 'POST', value: { password: PASSWORD }, headers: https }));
    expect((await call('/api/state', { token: 'invented', headers: { ...https, cookie } })).statusCode).toBe(401);
    // Signing out with the Bearer token ends that token.
    expect((await call('/api/logout', { method: 'POST', token })).statusCode).toBe(204);
    expect((await call('/api/state', { token })).statusCode).toBe(401);
  });
});
