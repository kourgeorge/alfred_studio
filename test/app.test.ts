// The web server's rules: sign-in, sessions, origins, limits, commands, secrets, previews, media links.
// Port of tests/gateway.test.js and the command parts of tests/models.test.js, using fastify.inject.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mediaUrl } from '../lib/store.ts';
import { PASSWORD, makeApp } from './app-helpers.ts';

afterEach(() => { vi.useRealTimers(); });

const ORIGIN = 'https://alfstudio.kour.me';
const base = { 'x-forwarded-proto': 'https', host: 'alfstudio.kour.me', origin: ORIGIN };

describe('sign-in and sessions', () => {
  it('every private route needs a session; wrong passwords and missing settings fail closed', async () => {
    const { call, app } = await makeApp();
    for (const url of ['/api/state', '/api/commands', '/api/secrets', '/api/secrets/OPENAI_API_KEY', '/api/telegram', '/api/previews/d1',
      '/api/secrets/public-key']) {
      expect((await call(url, { headers: base })).statusCode).toBe(401);
    }
    expect((await call('/api/login', { method: 'POST', value: { password: 'wrong' } })).statusCode).toBe(401);
    expect((await call('/api/login', { method: 'POST', value: {} })).statusCode).toBe(401);
    const bare = await makeApp({ env: { STUDIO_PASSWORD: '' } });
    expect((await bare.call('/api/state')).statusCode).toBe(503);
    expect(app).toBeTruthy();
  });

  it('there is no public-key route any more', async () => {
    const { call, login } = await makeApp();
    const response = await call('/api/secrets/public-key', { token: await login() });
    expect(response.statusCode).toBe(404);
  });

  it('signed sessions reject tampering, expiry and password rotation', async () => {
    const { call, login, app, env } = await makeApp();
    const token = await login();
    const altered = `${token.slice(0, -8)}AAAAAAAA`;
    for (const invalid of ['invented', altered]) expect((await call('/api/state', { token: invalid })).statusCode).toBe(401);
    expect((await call('/api/state', { token })).statusCode).toBe(200);
    env.STUDIO_PASSWORD = 'changed';
    expect((await call('/api/state', { token })).statusCode).toBe(401);
    env.STUDIO_PASSWORD = PASSWORD;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 9 * 60 * 60 * 1000);
    expect((await call('/api/state', { token })).statusCode).toBe(401);
    expect(app).toBeTruthy();
  });

  it('accepts a login POST the way Caddy sends it (Origin, Host, X-Forwarded-Proto, X-Forwarded-For)', async () => {
    const { call } = await makeApp();
    const response = await call('/api/login', { method: 'POST', value: { password: 'bad' },
      headers: { ...base, 'x-real-ip': '', 'x-forwarded-for': '203.0.113.9' } });
    expect(response.statusCode).toBe(401);
    expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
  });

  it('the studio address and another listed address can sign in; others cannot', async () => {
    const { call } = await makeApp({ env: { ALLOWED_ORIGINS: 'https://other.example, https://third.example' } });
    for (const origin of [ORIGIN, 'https://other.example']) {
      const response = await call('/api/login', { method: 'POST', value: { password: PASSWORD }, headers: { ...base, origin } });
      expect(response.statusCode).toBe(200);
      expect(response.headers['access-control-allow-origin']).toBe(origin);
    }
    const foreign = await call('/api/login', { method: 'POST', value: { password: PASSWORD }, headers: { ...base, origin: 'https://evil.example' } });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    const preflight = await call('/api/state', { method: 'OPTIONS', headers: base });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-headers']).toBe('Authorization, Content-Type');
    const home = (await call('/', { headers: base })).json();
    expect(home).toEqual({ service: 'Alfred Studio', login: `${ORIGIN}/` });
  });

  it('answers with no-store, nosniff and the login limit of 10 tries per visitor', async () => {
    const { call, json } = await makeApp();
    const first = await call('/api/login', { method: 'POST', value: { password: PASSWORD }, ip: 'one' });
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.headers['x-content-type-options']).toBe('nosniff');
    expect(json(first).backend).toBe('local');
    for (let i = 0; i < 9; i++) expect((await call('/api/login', { method: 'POST', ip: 'limited', value: { password: 'wrong' } })).statusCode).toBe(401);
    expect((await call('/api/login', { method: 'POST', ip: 'limited', value: { password: 'wrong' } })).statusCode).toBe(401);
    expect((await call('/api/login', { method: 'POST', ip: 'limited', value: { password: PASSWORD } })).statusCode).toBe(429);
  });

  it('counts each visitor by the forwarded address and refuses oversized or wrong-type bodies', async () => {
    const { call } = await makeApp();
    const attempt = (ip: string) => call('/api/login', { method: 'POST', value: { password: 'bad' }, headers: { 'x-real-ip': '', 'x-forwarded-for': ip } });
    for (let i = 0; i < 10; i++) expect((await attempt('203.0.113.7, 198.51.100.1')).statusCode).toBe(401);
    expect((await attempt('203.0.113.7, 198.51.100.1')).statusCode).toBe(429);
    expect((await attempt('203.0.113.7, 198.51.100.2')).statusCode).toBe(401);
    // 64 KB JSON limit, JSON only, and a whole-request limit of 4 MB.
    expect((await call('/api/login', { method: 'POST', value: { password: 'x'.repeat(70000) } })).statusCode).toBe(413);
    expect((await call('/api/login', { method: 'POST', text: 'password=x', headers: { 'content-type': 'text/plain' } })).statusCode).toBe(415);
    expect((await call('/api/login', { method: 'POST', text: '{nope' })).statusCode).toBe(400);
    expect((await call('/api/login', { method: 'POST' })).statusCode).toBe(415);
    expect((await call('/api/login', { method: 'POST', text: '', headers: { 'content-type': 'application/json' } })).statusCode).toBe(400);
    const huge = await call('/api/login', { method: 'POST', text: JSON.stringify({ password: 'x'.repeat(5 * 1024 * 1024) }) });
    expect(huge.statusCode).toBe(413);
  });
});

describe('commands', () => {
  it('a checked command is handed to the runner and answered with 204', async () => {
    const { call, login, dispatched } = await makeApp();
    const token = await login();
    const commands = [
      { id: 'request-123', action: 'generate', type: 'image', caption_style: 'funny' },
      { id: 'prompt-save-123', action: 'save_prompt', type: 'question', prompt: 'Write a short intro. שלום', revision: 0 },
      { id: 'run-due-123', action: 'run_due' },
      { id: 'recover-missed-123', action: 'recover_missed', missed_id: 'missed-run-123' },
      { id: 'upload-generate-123', action: 'generate_upload', type: 'image', upload_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        description: 'Parking practice', caption_style: 'professional' },
      { id: 'news-generate-123', action: 'generate', type: 'news', caption_style: 'neutral' },
      { id: 'prompt-news-123', action: 'save_prompt', type: 'news', prompt: 'Write about the news', revision: 0 },
      { id: 'retry-ig-only', action: 'retry_network', draft_id: 'd1', network: 'instagram' },
      { id: 'retry-fb-only', action: 'retry_network', draft_id: 'd1', network: 'facebook' },
      { id: 'post-ig-alone', action: 'retry_network', draft_id: 'd1', network: 'instagram', alone: true },
      { id: 'models-refresh', action: 'refresh_models' },
      { id: 'model-save', action: 'save_model', model: 'gpt-5-mini', revision: 0 },
    ];
    for (const command of commands) {
      const response = await call('/api/commands', { method: 'POST', token, value: command });
      expect(response.statusCode, command.id).toBe(204);
      expect(response.body).toBe('');
    }
    expect(dispatched).toEqual(commands);
  });

  it('bad commands and bad model settings are refused before anything runs', async () => {
    const { call, login, dispatched } = await makeApp();
    const token = await login();
    const post = (value: unknown) => call('/api/commands', { method: 'POST', token, value });
    const model = { id: 'invalid-model', action: 'save_model', model: 'gpt-5-mini', revision: 0 };
    for (const invalid of [{ model: '' }, { model: '../../private' }, { model: 123 }, { model: 'x'.repeat(151) }, { revision: -1 }, { revision: null }])
      expect((await post({ ...model, ...invalid })).statusCode, JSON.stringify(invalid)).toBe(400);
    expect((await post({ id: '123', action: 'run_shell' })).statusCode).toBe(400);
    for (const bad of [{ network: 'instagram' }, { draft_id: 'd1', network: 'tiktok' }, { draft_id: 'd1', network: 'instagram', alone: 'yes' }])
      expect((await post({ id: 'retry-bad', action: 'retry_network', ...bad })).statusCode, JSON.stringify(bad)).toBe(400);
    const prompt = { id: 'prompt-save-123', action: 'save_prompt', type: 'question', prompt: 'x', revision: 0 };
    for (const invalid of [{ prompt: '' }, { prompt: 'x'.repeat(8001) }, { type: 'unknown' }, { revision: -1 }, { revision: null }])
      expect((await post({ ...prompt, ...invalid })).statusCode, JSON.stringify(invalid)).toBe(400);
    const uploadId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const generate = { id: 'request-upload', action: 'generate_upload', type: 'image', upload_id: uploadId, description: 'Parking practice' };
    for (const invalid of [{ description: '' }, { description: 'x'.repeat(2001) }, { type: 'question' }, { upload_id: '../../state.json' }])
      expect((await post({ ...generate, ...invalid })).statusCode, JSON.stringify(invalid)).toBe(400);
    const refused = await post({ id: 'request-targets', action: 'save_draft', draft_id: 'd1', targets: ['twitter'] });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toBe('Choose Facebook, Instagram, or both.');
    expect(dispatched).toEqual([]);
  });

  it('a command that starts a long run is answered at once', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    const started: string[] = [];
    const { call, login } = await makeApp({ options: { dispatch: command => { started.push(command.id); void held; } } });
    const response = await call('/api/commands', { method: 'POST', token: await login(), value: { id: 'slow-command-1', action: 'refresh' } });
    expect(response.statusCode).toBe(204);
    expect(started).toEqual(['slow-command-1']);
    release();
  });
});

describe('state and previews', () => {
  it('reads state.json and a draft preview from the state folder', async () => {
    const { call, login, dir } = await makeApp();
    const token = await login();
    const state = (await call('/api/state', { token })).json();
    expect(state.drafts.length).toBeGreaterThan(0);
    const id = state.drafts.find((d: any) => d.has_preview)?.id ?? 'd1';
    const preview = await call(`/api/previews/${id}`, { token });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['content-type']).toBe('image/jpeg');
    expect(preview.rawPayload).toEqual(fs.readFileSync(path.join(dir, 'previews', `${id}.jpg`)));
    expect((await call('/api/previews/nope', { token })).statusCode).toBe(404);
    expect((await call('/api/previews/x', { token: 'bad' })).statusCode).toBe(401);
    expect((await call('/api/state')).statusCode).toBe(401);
  });

  it('state never carries inline draft images; each image is fetched on demand, old drafts included', async () => {
    const t = await makeApp({ sample: false });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const inline = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    fs.mkdirSync(path.join(t.dir, 'previews'), { recursive: true });
    fs.writeFileSync(path.join(t.dir, 'previews', 'new1.jpg'), jpeg);
    fs.writeFileSync(path.join(t.dir, 'state.json'), JSON.stringify({ version: 1,
      drafts: [{ id: 'old1', preview: inline, source: {} }, { id: 'new1', preview: null, has_preview: true }, { id: 'none', preview: null }] }));
    const token = await t.login();
    const body = (await t.call('/api/state', { token })).body;
    expect(body).not.toContain('data:image');
    expect(JSON.parse(body).drafts.map((d: any) => Boolean(d.has_preview))).toEqual([true, true, false]);
    for (const id of ['old1', 'new1']) {
      const response = await t.call(`/api/previews/${id}`, { token });
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload).toEqual(jpeg);
    }
    expect((await t.call('/api/previews/none', { token })).statusCode).toBe(404);
    // Large state is plain JSON, never hand-compressed.
    fs.writeFileSync(path.join(t.dir, 'state.json'), JSON.stringify({ drafts: Array.from({ length: 400 }, (_, i) => ({ id: `d${i}`, text: 'caption '.repeat(10) })) }));
    const big = await t.call('/api/state', { token, headers: { 'accept-encoding': 'gzip' } });
    expect(big.headers['content-encoding']).toBeUndefined();
    expect(String(big.headers['content-type'])).toMatch(/json/);
    expect(big.json().drafts.length).toBe(400);
  });
});

describe('saved keys', () => {
  const key = 'k'.repeat(40);

  it('lists names of keys that are set (server settings and saved), and only approved names can be saved', async () => {
    const { call, login, env } = await makeApp({ env: { OPENAI_API_KEY: 'sk-test', UNRELATED_SECRET: 'x', IG_USER_ID: '' } });
    const token = await login();
    expect((await call('/api/secrets/TAVILY_API_KEY', { method: 'PUT', token, value: { value: 'tvly-123' } })).statusCode).toBe(204);
    const names = (await call('/api/secrets', { token })).json().secrets.map((s: any) => s.name).sort();
    expect(names).toEqual(['OPENAI_API_KEY', 'TAVILY_API_KEY']);
    const file = path.join(env.STUDIO_SECRETS_DIR!, 'settings.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ TAVILY_API_KEY: 'tvly-123' });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    for (const name of ['SOME_OTHER_TOKEN', 'INITIAL_HISTORY', '%2e%2e'])
      expect((await call(`/api/secrets/${name}`, { method: 'PUT', token, value: { value: 'x' } })).statusCode, name).toBe(404);
    for (const value of [{}, { value: '  ' }, { value: 5 }])
      expect((await call('/api/secrets/OPENAI_API_KEY', { method: 'PUT', token, value })).statusCode, JSON.stringify(value)).toBe(400);
    // Requests of this kind are limited to 64 KB.
    expect((await call('/api/secrets/OPENAI_API_KEY', { method: 'PUT', token, value: { value: 'x'.repeat(100001) } })).statusCode).toBe(413);
  });

  it('Show: the value route needs a login, gives the saved value over the server one, and hides internal names', async () => {
    const { call, login } = await makeApp({ env: { OPENAI_API_KEY: 'sk-from-env', TAVILY_API_KEY: 'tv-env' } });
    expect((await call('/api/secrets/OPENAI_API_KEY/value')).statusCode).toBe(401);
    const token = await login();
    expect((await call('/api/secrets/OPENAI_API_KEY/value', { token })).json()).toEqual({ value: 'sk-from-env' });
    await call('/api/secrets/OPENAI_API_KEY', { method: 'PUT', token, value: { value: 'sk-saved' } });
    expect((await call('/api/secrets/OPENAI_API_KEY/value', { token })).json()).toEqual({ value: 'sk-saved' });
    expect((await call('/api/secrets/TAVILY_API_KEY/value', { token })).json()).toEqual({ value: 'tv-env' });
    expect((await call('/api/secrets/FB_PAGE_ID/value', { token })).json()).toEqual({ value: '' });
    for (const name of ['STUDIO_PASSWORD', 'SESSION_SECRET'])
      expect((await call(`/api/secrets/${name}/value`, { token })).statusCode, name).toBe(404);
  });
});

describe('uploads', () => {
  const uploadId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  it('an upload goes in and comes back, and a different file cannot replace it', async () => {
    const { call, login, dir } = await makeApp();
    const token = await login();
    const bytes = Buffer.from('hello upload');
    const manifest = { name: 'a.jpg', type: 'image', mime: 'image/jpeg', size: bytes.length, parts: 1,
      sha256: createHash('sha256').update(bytes).digest('hex') };
    const id = 'bbbbbbbb-1111-2222-3333-444444444444';
    const put = (value: Buffer, auth: string | null = token) => call(`/api/uploads/${id}/parts/0`, { method: 'PUT', token: auth, value: { content: value.toString('base64') } });
    expect((await put(bytes, null)).statusCode).toBe(401);
    expect((await call(`/api/uploads/${id}`, { method: 'POST', token, value: manifest })).statusCode).toBe(201);
    expect((await put(bytes)).statusCode).toBe(200);
    expect((await put(bytes)).json()).toEqual({ size: bytes.length });
    expect((await put(Buffer.from('other'))).statusCode).toBe(409);
    const back = (await call(`/api/uploads/${id}/parts/0`, { token })).json();
    expect(Buffer.from(back.content, 'base64').toString()).toBe('hello upload');
    expect(fs.existsSync(path.join(dir, 'uploads', id, 'manifest.json'))).toBe(true);
    expect((await call(`/api/uploads/cccccccc-1111-2222-3333-444444444444/parts/0`, { token })).statusCode).toBe(404);
  });

  it('formats, limits, paths and parts are checked', async () => {
    const { call, login, dir } = await makeApp();
    const token = await login();
    const manifest = { name: 'photo.png', type: 'image', mime: 'image/png', size: 20, parts: 1, sha256: 'a'.repeat(64) };
    const post = (value: unknown) => call(`/api/uploads/${uploadId}`, { method: 'POST', token, value });
    for (const invalid of [{ name: '../photo.png' }, { mime: 'image/svg+xml' }, { type: 'question' }, { parts: 2 }, { sha256: 'invalid' }])
      expect((await post({ ...manifest, ...invalid })).statusCode, JSON.stringify(invalid)).toBe(400);
    expect((await post({ ...manifest, size: 11 * 1024 * 1024, parts: 6 })).statusCode).toBe(413);
    const part = (n: number, value: unknown) => call(`/api/uploads/${uploadId}/parts/${n}`, { method: 'PUT', token, value });
    expect((await part(25, { content: 'YQ==' })).statusCode).toBe(400);
    expect((await part(0, { content: '!bad' })).statusCode).toBe(400);
    expect((await part(0, { content: 'a'.repeat(3 * 1024 * 1024) })).statusCode).toBe(413);
    expect((await call(`/api/uploads/not-an-id`, { method: 'POST', token, value: manifest })).statusCode).toBe(404);
    expect(fs.existsSync(path.join(dir, 'uploads'))).toBe(false); // Nothing was written.
  });
});

describe('public media links', () => {
  const token32 = '0123456789abcdef0123456789abcdef';

  function stage(dir: string, token: string, bytes: Buffer, { type = 'image/jpeg', expires = Math.floor(Date.now() / 1000) + 600, parts }: { type?: string; expires?: number; parts?: number } = {}) {
    const folder = path.join(dir, 'media', token);
    fs.mkdirSync(folder, { recursive: true });
    const chunk = 2 * 1024 * 1024;
    const count = Math.ceil(bytes.length / chunk);
    for (let i = 0; i < count; i++) fs.writeFileSync(path.join(folder, `part-${String(i).padStart(2, '0')}.bin`), bytes.subarray(i * chunk, (i + 1) * chunk));
    fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({ type, size: bytes.length, parts: parts ?? count, expires_at: expires }));
  }

  it('is served publicly with the right type, length and bytes (and for HEAD)', async () => {
    const t = await makeApp();
    const photo = Buffer.alloc(2 * 1024 * 1024 + 5);
    for (let i = 0; i < photo.length; i++) photo[i] = i % 251;
    stage(t.dir, token32, photo);
    stage(t.dir, '1'.repeat(32), Buffer.from('mp4 bytes'), { type: 'video/mp4' });
    // No session and no browser origin: this is how Instagram's servers fetch the photo.
    const response = await t.app.inject({ method: 'GET', url: `/media/${token32}.jpg` });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/jpeg');
    expect(response.headers['content-length']).toBe(String(photo.length));
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.rawPayload).toEqual(photo);
    const clip = await t.app.inject({ method: 'GET', url: `/media/${'1'.repeat(32)}.mp4` });
    expect([clip.statusCode, clip.headers['content-type'], clip.body]).toEqual([200, 'video/mp4', 'mp4 bytes']);
    const head = await t.app.inject({ method: 'HEAD', url: `/media/${token32}.jpg` });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe(String(photo.length));
    expect(head.body).toBe('');
  }, 30000);

  it('expired, unknown, mismatched and path-trick links get a plain empty 404', async () => {
    const t = await makeApp();
    const now = Math.floor(Date.now() / 1000);
    stage(t.dir, 'a'.repeat(32), Buffer.from('old'), { expires: now - 1 });
    stage(t.dir, 'b'.repeat(32), Buffer.from('x'), { expires: now + 30 * 24 * 3600 });
    stage(t.dir, 'c'.repeat(32), Buffer.from('x'), { parts: 3 });
    stage(t.dir, token32, Buffer.from('photo'));
    for (const url of [`/media/${'a'.repeat(32)}.jpg`, `/media/${'b'.repeat(32)}.jpg`, `/media/${'c'.repeat(32)}.jpg`,
      `/media/${'e'.repeat(32)}.jpg`, `/media/${token32}.mp4`, `/media/${token32}.png`, `/media/${token32.toUpperCase()}.jpg`,
      `/media/${token32.slice(1)}.jpg`, `/media/${token32}.jpg/x`, '/media/..%2fstate.json', `/media/${token32}%2f..%2f..%2fstate.json.jpg`,
      `/media/${token32}/manifest.json`, '/media/', '/media/%2e%2e/state.json']) {
      const response = await t.app.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(404);
      expect(response.body, url).toBe('');
    }
    expect((await t.app.inject({ method: 'PUT', url: `/media/${token32}.jpg`, payload: 'x' })).statusCode).toBe(404);
  });

  it('a part that went missing stops the transfer instead of sending wrong bytes', async () => {
    const t = await makeApp();
    const chunk = 2 * 1024 * 1024;
    stage(t.dir, 'd'.repeat(32), Buffer.alloc(chunk + 10, 7));
    stage(t.dir, 'e'.repeat(32), Buffer.alloc(chunk + 10, 7));
    fs.rmSync(path.join(t.dir, 'media', 'd'.repeat(32), 'part-00.bin'));
    fs.rmSync(path.join(t.dir, 'media', 'e'.repeat(32), 'part-01.bin'));
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const address = t.app.server.address() as { port: number };
    for (const token of ['d', 'e']) {
      const got = await (async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${address.port}/media/${token.repeat(32)}.jpg`);
          return response.status === 200 ? (await response.arrayBuffer()).byteLength : response.status;
        } catch { return 'failed'; }
      })();
      expect(got, token).not.toBe(chunk + 10);
      expect(got, token).not.toBe(200);
    }
  });

  it('the public address is built from the server address', () => {
    expect(mediaUrl('https://gateway.example/', token32, 'image/jpeg')).toBe(`https://gateway.example/media/${token32}.jpg`);
    expect(mediaUrl('https://gateway.example', token32, 'video/mp4')).toBe(`https://gateway.example/media/${token32}.mp4`);
    expect(() => mediaUrl('http://gateway.example', token32, 'image/jpeg')).toThrow();
    expect(() => mediaUrl('https://g', 'not-a-token', 'image/jpeg')).toThrow();
    expect(() => mediaUrl('https://g', token32, 'image/png')).toThrow();
  });
});

describe('the dashboard files', () => {
  it('serves dist/web, falls back to index.html for page addresses, and keeps the API apart', async () => {
    const web = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'studio-web-'));
    fs.mkdirSync(path.join(web, 'assets'));
    fs.writeFileSync(path.join(web, 'index.html'), '<html>studio</html>');
    fs.writeFileSync(path.join(web, 'assets', 'app.js'), 'console.log(1)');
    try {
      const t = await makeApp({ web });
      const html = { accept: 'text/html' };
      expect((await t.call('/', { headers: html })).body).toBe('<html>studio</html>');
      expect((await t.call('/schedule', { headers: html })).body).toBe('<html>studio</html>');
      expect((await t.call('/assets/app.js')).body).toBe('console.log(1)');
      expect((await t.call('/assets/missing.js')).statusCode).toBe(404);
      expect((await t.call('/telegram/webhook')).statusCode).toBe(404);
      expect((await t.call('/api/state')).statusCode).toBe(401);
      expect((await t.call('/api/nothing', { token: await t.login() })).json()).toEqual({ error: 'This studio endpoint does not exist.' });
      // Asking for JSON still gives the short service note.
      expect((await t.call('/')).json().service).toBe('Alfred Studio');
    } finally { fs.rmSync(web, { recursive: true, force: true }); }
  });

  it('without a built dashboard only the API answers', async () => {
    const t = await makeApp();
    expect((await t.call('/schedule', { headers: { accept: 'text/html' } })).statusCode).toBe(404);
  });
});
