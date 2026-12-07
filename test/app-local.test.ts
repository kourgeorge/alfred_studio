// The server on a state folder: commands reach the runner, the server starts and stops cleanly, the
// webhook refuses unsigned calls, and the Telegram files use compare-and-swap.
// Port of tests/server/local.test.js (the Python runner is gone: commands run in this process).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Runner } from '../lib/runner.ts';
import { RunError } from '../lib/util.ts';
import { start } from '../server.ts';
import { PASSWORD, makeApp } from './app-helpers.ts';

type Json = Record<string, any>;

describe('Facebook commands through the server', () => {
  it('accepts check, mark and retry, and refuses a bad link with a clear message', async () => {
    const dispatched: Json[] = [];
    const { call, login } = await makeApp({ options: { dispatch: async (command: Json) => { dispatched.push(command); } } });
    const token = await login();
    const post = (value: Json) => call('/api/commands', { method: 'POST', token, value });
    for (const value of [
      { action: 'check_facebook' }, { action: 'retry_facebook' }, { action: 'mark_published' },
      { action: 'mark_published', url: 'https://www.facebook.com/page/posts/9' },
    ]) expect((await post({ id: 'fb-1', draft_id: 'd1', ...value })).statusCode).toBe(204);
    expect(dispatched).toHaveLength(4);
    const bad = await post({ id: 'fb-2', draft_id: 'd1', action: 'mark_published', url: 'https://evil.example/x' });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain('facebook.com');
  });
});

describe('check_ready through the server', () => {
  it('is accepted for a draft and refused without one', async () => {
    const dispatched: Json[] = [];
    const { call, login } = await makeApp({ options: { dispatch: async (command: Json) => { dispatched.push(command); } } });
    const token = await login();
    const post = (value: Json) => call('/api/commands', { method: 'POST', token, value });
    expect((await post({ id: 'cr-0001', action: 'check_ready', draft_id: 'd1' })).statusCode).toBe(204);
    expect(dispatched).toHaveLength(1);
    const bad = await post({ id: 'cr-0002', action: 'check_ready' });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain('Choose a draft.');
  });
});

describe('commands and the runner', () => {
  it('a command is answered at once and then runs in the same process', async () => {
    const ran: Json[] = [];
    let finish: () => void = () => {};
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const studio = { tick: vi.fn(async () => {}), command: vi.fn(async (command: Json) => { await gate; ran.push(command); }) };
    const t = await makeApp();
    const runner = new Runner(studio as any, t.store, { env: () => ({}), settingsEnv: () => ({}), notify: async () => {}, log: () => {} });
    const { app, call, login } = await makeApp({ options: { store: t.store, dispatch: command => { void runner.command(command); } } });
    const command = { action: 'refresh', id: 'cmd-0001-aa' };
    const response = await call('/api/commands', { method: 'POST', token: await login(), value: command });
    expect(response.statusCode).toBe(204);
    expect(ran).toEqual([]); // The answer did not wait for the run.
    await vi.waitFor(() => expect(studio.command).toHaveBeenCalledWith(command));
    finish();
    await runner.idle();
    expect(ran).toEqual([command]);
    expect(app).toBeTruthy();
  });

  it('a command that fails is logged and tells nobody it worked; the server keeps answering', async () => {
    const logs: string[] = [];
    const studio = { tick: vi.fn(async () => {}), command: vi.fn(async () => { throw new RunError('That did not work.'); }) };
    const t = await makeApp();
    const told: unknown[] = [];
    const runner = new Runner(studio as any, t.store, { env: () => ({}), settingsEnv: () => ({}), log: text => logs.push(text),
      notify: async (command, error) => { told.push([command.id, error]); } });
    const other = await makeApp({ options: { store: t.store, dispatch: command => { void runner.command(command); } } });
    const token = await other.login();
    expect((await other.call('/api/commands', { method: 'POST', token, value: { action: 'refresh', id: 'cmd-0002-bb' } })).statusCode).toBe(204);
    await runner.idle();
    expect(told).toEqual([['cmd-0002-bb', 'That did not work.']]);
    expect((await other.call('/api/state', { token })).statusCode).toBe(200);
  });
});

describe('the server process', () => {
  it('starts on a copy of the state folder, serves, and stops', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-start-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const server = await start({ STUDIO_PASSWORD: PASSWORD, SESSION_SECRET: 'secret', STUDIO_STATE_DIR: dir, STUDIO_PORT: '0',
        STUDIO_RUNNER: 'off', STUDIO_WEB_DIR: path.join(dir, 'no-web') });
      try {
        const base = `http://127.0.0.1:${server.port}`;
        const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.0.0.1' },
          body: JSON.stringify({ password: PASSWORD }) });
        const { token } = await login.json() as { token: string };
        const state = await fetch(`${base}/api/state`, { headers: { Authorization: `Bearer ${token}` } });
        expect((await state.json() as Json).version).toBe(1);
        expect(fs.existsSync(path.join(dir, 'state.json'))).toBe(true);
      } finally { await server.stop(); }
    } finally {
      log.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to start without a state folder', async () => {
    await expect(start({ STUDIO_PASSWORD: 'x' })).rejects.toThrow(/STUDIO_STATE_DIR/);
  });
});

describe('the Telegram webhook', () => {
  it('is served and refuses unsigned calls', async () => {
    const t = await makeApp({ env: { TELEGRAM_WEBHOOK_SECRET: 'hook-secret' } });
    const post = (headers: Record<string, string> = {}) => t.call('/telegram/webhook', { method: 'POST', value: { update_id: 1 }, headers });
    expect((await post()).statusCode).toBe(401);
    expect((await post({ 'x-telegram-bot-api-secret-token': 'wrong' })).statusCode).toBe(401);
    expect((await t.call('/telegram/webhook')).statusCode).toBe(404);
    const without = await makeApp();
    expect((await without.call('/telegram/webhook', { method: 'POST', value: { update_id: 1 } })).statusCode).toBe(404);
  });
});

describe('Telegram conversation files', () => {
  it('use compare-and-swap, and nothing outside the allowed folders is opened', async () => {
    const { store } = await makeApp();
    expect(await store.readText('telegram/chat-1.json')).toBeNull();
    expect(await store.writeText('telegram/chat-1.json', '{"a":1}', undefined)).toBe(true);
    const file = await store.readText('telegram/chat-1.json');
    expect(await store.writeText('telegram/chat-1.json', '{"a":2}', undefined)).toBe(false);
    expect(await store.writeText('telegram/chat-1.json', '{"a":2}', file?.sha)).toBe(true);
    await expect(store.readText('telegram/../state.json')).rejects.toThrow();
  });
});
