// Alfred Studio: one Node app. Run it with `node server.ts` (Node runs the TypeScript directly).
// It serves the dashboard (dist/web, made by `npm run build`, with index.html as the fallback),
// /api/*, the public /media links and the Telegram webhook, and it runs the posting clock (the
// runner), so commands and the schedule check happen in this one process. Listens on 0.0.0.0
// behind Caddy. Same session, throttle, origin and size rules as the old gateway.
// Sessions: a signed token sent as the HttpOnly "studio_session" cookie or an "Authorization: Bearer"
// header. A change that uses the cookie must come from an allowed origin. Changing SESSION_SECRET signs everyone out.
//   STUDIO_PORT (default 9470), STUDIO_STATE_DIR, STUDIO_SECRETS_DIR (default: secrets/ in the code folder), STUDIO_PASSWORD, SESSION_SECRET, STUDIO_WEB_DIR
//   `node server.ts telegram-setup [https://your-gateway.example]` connects the Telegram bot instead.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import fastifyStatic from '@fastify/static';
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { CommandError, validateCommand } from './lib/state.ts';
import { HttpError, LoginThrottle, REMEMBER_SECONDS, SESSION_SECONDS, UPLOAD_CHUNK, UPLOAD_ID, base64Size, bearerToken, clearedCookie, clientIp, cookieTokens, createSession, parseJson, readSession, sessionCookie, uploadManifest, validPassword, type Session } from './lib/auth.ts';
import { captureSettings, readSecrets, SecretsError, writeSecret, type Env, SECRET_NAMES, effectiveEnv } from './lib/secrets.ts';
import { PREVIEW_PREFIX, StoreError, FileStore } from './lib/store.ts';
import { botSettings, dropBotOpenAi, handleTelegram, type BotDeps, connectTelegram, saveTelegram, telegramStatus, type SettingsDeps } from './lib/telegram.ts';
import { Runner } from './lib/runner.ts';
import { sendTestEmail, checkAlertAddresses, type TransportFactory } from './lib/email.ts';
import { createStudio } from './lib/studio.ts';
import { setupTelegram } from './lib/telegram.ts';

type Json = Record<string, any>;

const MAX_REQUEST = 4 * 1024 * 1024;
const MEDIA_PATH = /^\/media\/([0-9a-f]{32})\.(jpg|mp4)$/;
const MEDIA_TYPES: Record<string, string> = { jpg: 'image/jpeg', mp4: 'video/mp4' };
const MEDIA_LIMIT = 50 * 1024 * 1024;
const MEDIA_MAX_SECONDS = 2 * 24 * 60 * 60;
const MEDIA_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const PART_LIMIT = Math.ceil(UPLOAD_CHUNK / 3) * 4 + 128;

export interface AppOptions {
  /** The server's settings (STUDIO_PASSWORD, SESSION_SECRET, ALLOWED_ORIGINS, Telegram and key settings). */
  env?: Env;
  store: FileStore;
  /** Start a checked command (from the dashboard or the bot). Must return at once. */
  dispatch: (command: Json) => void | Promise<void>;
  /** The built dashboard. Without index.html in it, only the API is served. */
  webDir?: string;
  /** For Telegram calls. Tests replace it. */
  fetchFn?: typeof fetch;
  log?: (...text: unknown[]) => void;
  /** For the test email. Tests replace it. */
  makeTransport?: TransportFactory;
}

type Kind = 'media' | 'webhook' | 'api' | 'root' | 'static';
const kindOf = (url: string): Kind => {
  const pathname = url.split('?')[0] ?? '';
  if (pathname.startsWith('/media/')) return 'media';
  if (pathname === '/telegram/webhook') return 'webhook';
  if (pathname.startsWith('/api/')) return 'api';
  return pathname === '/' ? 'root' : 'static';
};
const pathOf = (request: FastifyRequest): string => request.url.split('?')[0] ?? '';

export async function createApp(options: AppOptions): Promise<FastifyInstance> {
  const env = (): Env => options.env ?? process.env;
  const { store } = options;
  const log = options.log ?? console.error;
  const throttle = new LoginThrottle();
  const webDir = options.webDir ? path.resolve(options.webDir) : null;
  const hasPage = Boolean(webDir && fs.existsSync(path.join(webDir, 'index.html')));

  const app = fastify({ bodyLimit: MAX_REQUEST, logger: false });
  // One parser for every body: the route checks the type and size itself, so the replies match the old ones.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_REQUEST }, (_request, body, done) => done(null, body));

  // The bot uses the studio's one OpenAI key (saved in Settings); an older bot-only key still wins. A key file that cannot be opened is ignored.
  const botEnv = (): Env => {
    try { return effectiveEnv(env()); } catch { return env(); }
  };
  const settingsDeps = (): SettingsDeps => ({ env: botEnv(), store, fetchFn: options.fetchFn, log });
  const botDeps: BotDeps = { env: botEnv, store, dispatch: options.dispatch, fetchFn: options.fetchFn, log };

  /** Caddy sends the public host and scheme; the browser's Origin is compared with them. */
  const ownOrigin = (request: FastifyRequest): string => {
    const proto = String(request.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim() || 'http';
    return `${proto}://${request.headers.host || '127.0.0.1'}`;
  };
  const allowedOrigins = (request: FastifyRequest): string[] => [ownOrigin(request),
    ...String(env().ALLOWED_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean)];

  /** Headers every JSON answer has; refuses a foreign browser origin. */
  function apiHeaders(request: FastifyRequest, reply: FastifyReply): void {
    const origin = request.headers.origin;
    const allowed = allowedOrigins(request);
    reply.headers({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', Vary: 'Origin' });
    if (origin && allowed.includes(origin)) reply.header('Access-Control-Allow-Origin', origin);
    if (origin && !allowed.includes(origin)) throw new HttpError(403, 'This origin is not allowed.');
  }

  // ---- sessions: Bearer header (Telegram, scripts) or the HttpOnly cookie (the dashboard) ----
  const secureRequest = (request: FastifyRequest): boolean =>
    String(request.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase() === 'https';
  /** The cookie is only set over HTTPS, or over plain http on this machine (local development). */
  const cookieAllowed = (request: FastifyRequest): boolean => secureRequest(request)
    || /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i.test(String(request.headers.host ?? ''));
  // Signed-out sessions, kept until they would have ended anyway (in memory: a restart forgets them).
  const revoked = new Map<string, number>();
  const isRevoked = (session: Session): boolean => {
    const seconds = Math.floor(Date.now() / 1000);
    for (const [nonce, exp] of revoked) if (exp <= seconds) revoked.delete(nonce);
    return Boolean(session.nonce) && revoked.has(session.nonce);
  };
  /** The request's session, and whether it came from the cookie. A Bearer header, when sent, is the only one looked at. */
  const sessionOf = (request: FastifyRequest): { session: Session; cookie: boolean } | null => {
    const bearer = bearerToken(request.headers.authorization);
    const tokens = bearer ? [bearer] : cookieTokens(request.headers.cookie);
    for (const token of tokens) {
      const session = readSession(token, env());
      if (session && !isRevoked(session)) return { session, cookie: !bearer };
    }
    return null;
  };
  /** A change sent with the cookie must come from the studio page (or an allowed origin), never from another site. */
  const fromPage = (request: FastifyRequest): boolean => {
    const origin = request.headers.origin;
    if (origin) return allowedOrigins(request).includes(origin);
    return request.headers['sec-fetch-site'] === 'same-origin';
  };

  const wantsPage = (request: FastifyRequest): boolean => hasPage && ['GET', 'HEAD'].includes(request.method)
    && String(request.headers.accept ?? '').includes('text/html');

  app.addHook('onRequest', async (request, reply) => {
    const kind = kindOf(request.url);
    if (kind === 'root' && wantsPage(request)) return;
    if (kind !== 'api' && kind !== 'root') return;
    apiHeaders(request, reply);
    if (request.method === 'OPTIONS') {
      reply.headers({ 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600' });
      return reply.code(204).send();
    }
    if (kind === 'root') return;
    const { STUDIO_PASSWORD, SESSION_SECRET } = env();
    if (!STUDIO_PASSWORD || !SESSION_SECRET) throw new HttpError(503, 'The studio connection is being configured.');
    if (pathOf(request) === '/api/login' && request.method === 'POST') {
      throttle.check(clientIp(request.headers, request.ip));
      return;
    }
    const unsafe = !['GET', 'HEAD'].includes(request.method);
    if (pathOf(request) === '/api/logout' && request.method === 'POST') {
      // Signing out works even after the session ended, but only from the studio page or with the Bearer token.
      if (!bearerToken(request.headers.authorization) && !fromPage(request)) throw new HttpError(403, 'This request must come from the studio page.');
      return;
    }
    const found = sessionOf(request);
    if (!found) throw new HttpError(401, 'Your session has ended. Enter your password to open the studio.');
    if (found.cookie && unsafe && !fromPage(request)) throw new HttpError(403, 'This request must come from the studio page.');
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    let status = 500;
    let message = 'The studio could not complete this request.';
    if (error instanceof HttpError || error instanceof CommandError || error instanceof StoreError || error instanceof SecretsError) {
      status = error.status;
      message = error.message;
    } else if (error.statusCode === 413) {
      status = 413;
      message = 'This request is too large.';
    } else if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      status = error.statusCode;
      message = 'Invalid request.';
    } else {
      // Never forward upstream bodies, credentials or stack traces to clients.
      log('Studio request failed', error?.name ?? 'Error');
    }
    const kind = kindOf(request.url);
    if (kind === 'api' || kind === 'root') return reply.code(status).send({ error: message });
    return reply.code(status).send();
  });

  const json = (reply: FastifyReply, data: unknown, status = 200): FastifyReply => {
    if (data === null) return reply.code(status).send();
    return reply.code(status).type('application/json; charset=utf-8').send(typeof data === 'string' ? data : JSON.stringify(data));
  };
  const body = (request: FastifyRequest, limit?: number): any =>
    parseJson(request.headers['content-type'], request.body, limit);

  // ---- the page, or a short note about the service ----
  if (hasPage && webDir) {
    await app.register(fastifyStatic, { root: webDir, wildcard: true });
    app.addHook('onSend', async (request, reply) => {
      if (kindOf(request.url) === 'static') reply.header('X-Content-Type-Options', 'nosniff');
    });
  }
  app.get('/', async (request, reply) => {
    if (wantsPage(request)) return (reply as any).sendFile('index.html');
    return json(reply, { service: 'Alfred Studio', login: `${ownOrigin(request)}/` });
  });

  // ---- sign in ----
  app.post('/api/login', async (request, reply) => {
    const value = body(request);
    if (!validPassword(value?.password, env())) throw new HttpError(401, 'Incorrect password. Please try again.');
    // "Stay signed in": 30 days with a lasting cookie. Otherwise 8 hours and a cookie that ends with the browser.
    const remember = value?.remember === true;
    const token = createSession(env(), Date.now(), remember ? REMEMBER_SECONDS : SESSION_SECONDS);
    const cookie = cookieAllowed(request);
    if (cookie) reply.header('Set-Cookie', sessionCookie(token, { secure: secureRequest(request), remember }));
    return json(reply, { token, backend: 'local', remember, cookie });
  });

  // Is this browser signed in? The page asks on load, so a reload skips the login screen.
  app.get('/api/session', async (request, reply) => {
    const found = sessionOf(request);
    return json(reply, { signed_in: true, expires_at: new Date((found?.session.exp ?? 0) * 1000).toISOString() });
  });

  // Sign out: the cookie is removed and this session stops working here.
  app.post('/api/logout', async (request, reply) => {
    const tokens = [bearerToken(request.headers.authorization), ...cookieTokens(request.headers.cookie)].filter(Boolean);
    for (const token of tokens) {
      const session = readSession(token, env());
      if (!session?.nonce) continue;
      if (revoked.size >= 4096) revoked.delete(revoked.keys().next().value as string);
      revoked.set(session.nonce, session.exp);
    }
    reply.header('Set-Cookie', clearedCookie(secureRequest(request)));
    return json(reply, null, 204);
  });

  // ---- state and previews ----
  app.get('/api/state', async (_request, reply) => {
    let { state } = await store.read();
    // Saved settings (page ID and so on) are captured the first time they are asked for, so Settings never has to wait for a command.
    if (!state.connection_settings) {
      try {
        await store.change((draft: Json) => { if (!draft.connection_settings) captureSettings(draft, botEnv()); });
        state = (await store.read()).state;
      } catch { log('Could not save the settings snapshot.'); }
    }
    // Draft images are never sent inline: the page asks for each one on demand.
    for (const draft of (state.drafts ?? []) as Json[])
      if (typeof draft?.preview === 'string' && draft.preview.startsWith(PREVIEW_PREFIX)) {
        draft.preview = null;
        draft.has_preview = true;
      }
    return json(reply, state);
  });

  app.get('/api/previews/:id', async (request, reply) => {
    const id = (request.params as Json).id as string;
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new HttpError(404, 'This studio endpoint does not exist.');
    let bytes: Uint8Array | null = await store.readPreview(id);
    if (!bytes) {
      // Drafts saved before images moved out of state.json still hold theirs inline.
      const found = ((await store.read()).state.drafts as Json[] | undefined)?.find(d => d.id === id)?.preview;
      if (typeof found === 'string' && found.startsWith(PREVIEW_PREFIX)) bytes = Buffer.from(found.slice(PREVIEW_PREFIX.length), 'base64');
    }
    if (!bytes) throw new HttpError(404, 'This image is unavailable.');
    return reply.code(200).type('image/jpeg').send(Buffer.from(bytes));
  });

  // ---- uploads ----
  app.route({
    method: ['GET', 'PUT'], url: '/api/uploads/:id/parts/:n',
    handler: async (request, reply) => {
      const { id, n } = request.params as Json;
      if (!new RegExp(`^${UPLOAD_ID}$`).test(id) || !/^\d{1,2}$/.test(n)) throw new HttpError(404, 'This studio endpoint does not exist.');
      const index = Number(n);
      if (index >= 25) throw new HttpError(400, 'This upload has too many parts.');
      const file = `uploads/${id}/part-${String(index).padStart(2, '0')}.bin`;
      if (request.method === 'GET') {
        const bytes = await store.readOptional(file, UPLOAD_CHUNK);
        if (!bytes) throw new HttpError(404, 'This uploaded file is unavailable.');
        if (bytes.length < 1) throw new HttpError(502, 'This uploaded file could not be opened.');
        return json(reply, { content: bytes.toString('base64'), size: bytes.length });
      }
      const value = body(request, PART_LIMIT);
      const size = base64Size(value?.content);
      if (size < 1 || size > UPLOAD_CHUNK) throw new HttpError(400, 'This upload part is invalid.');
      return json(reply, await store.writeUpload(file, Buffer.from(value.content, 'base64')));
    },
  });

  app.post('/api/uploads/:id', async (request, reply) => {
    const id = (request.params as Json).id as string;
    if (!new RegExp(`^${UPLOAD_ID}$`).test(id)) throw new HttpError(404, 'This studio endpoint does not exist.');
    const manifest = uploadManifest(body(request), id);
    await store.writeUpload(`uploads/${id}/manifest.json`, Buffer.from(JSON.stringify(manifest)));
    return json(reply, manifest, 201);
  });

  // ---- commands: checked here, then run in the background ----
  app.post('/api/commands', async (request, reply) => {
    const command = validateCommand(body(request));
    await options.dispatch(command);
    return json(reply, null, 204);
  });

  // ---- saved keys ----
  app.get('/api/secrets', async (_request, reply) => {
    const names = new Set(Object.keys(env()).filter(name => env()[name]));
    for (const name of Object.keys(readSecrets(env()))) names.add(name);
    return json(reply, { secrets: [...names].filter(name => SECRET_NAMES.includes(name)).map(name => ({ name })) });
  });

  // The value in use (saved, else from studio.env), for the Show button. Only the names in SECRET_NAMES.
  app.get('/api/secrets/:name/value', async (request, reply) => {
    const name = (request.params as Json).name as string;
    if (!SECRET_NAMES.includes(name)) throw new HttpError(404, 'This studio endpoint does not exist.');
    return json(reply, { value: effectiveEnv(env())[name] ?? '' });
  });

  app.put('/api/secrets/:name', async (request, reply) => {
    const name = (request.params as Json).name as string;
    if (!SECRET_NAMES.includes(name)) throw new HttpError(404, 'This studio endpoint does not exist.');
    const value = body(request);
    let text = typeof value?.value === 'string' ? value.value : '';
    if (!text.trim() || text.length > 100000) throw new HttpError(400, 'Enter a value to save.');
    if (name === 'ALERT_EMAIL_TO') {
      const checked = checkAlertAddresses(text);
      if (!checked.ok) throw new HttpError(400, checked.error);
      text = checked.list.join(', ');
    }
    writeSecret(env(), name, text);
    // The bot has no key of its own any more: a new main key or base URL replaces an older bot-only copy.
    if (name === 'OPENAI_API_KEY' || name === 'OPENAI_BASE_URL') await dropBotOpenAi(settingsDeps(), name);
    return json(reply, null, 204);
  });

  // ---- test email: sends one mail with the saved Gmail settings and says plainly how it went ----
  app.post('/api/email/test', async (request, reply) => {
    const lang = body(request)?.lang === 'he' ? 'he' : 'en';
    const result = await sendTestEmail(botEnv(), lang, options.makeTransport);
    return json(reply, result.ok ? { ok: true, to: result.to, sent: result.sent ?? [], refused: result.refused ?? [] } : { ok: false, error: result.error, refused: result.refused ?? [] });
  });

  // ---- Telegram bot settings (the dashboard) ----
  app.get('/api/telegram', async (request, reply) => json(reply, await telegramStatus(ownOrigin(request), settingsDeps())));
  app.get('/api/telegram/:name/value', async (request, reply) => {
    const name = (request.params as Json).name as string;
    const settings = await botSettings(settingsDeps());
    if (name === 'TELEGRAM_BOT_TOKEN') return json(reply, { value: settings.token });
    if (name === 'OPENAI_API_KEY') return json(reply, { value: settings.openaiKey });
    throw new HttpError(404, 'This studio endpoint does not exist.');
  });
  app.put('/api/telegram', async (request, reply) =>
    json(reply, await saveTelegram(ownOrigin(request), settingsDeps(), body(request))));
  app.post('/api/telegram/connect', async (request, reply) => json(reply, await connectTelegram(ownOrigin(request), settingsDeps())));

  // ---- the Telegram bot: Telegram calls this directly, checked with its secret header ----
  app.post('/telegram/webhook', async (request, reply) => {
    const status = await handleTelegram(botDeps, { method: request.method, headers: request.headers, body: request.body });
    return reply.code(status).send();
  });

  // ---- public media links (Instagram fetches photos and videos here) ----
  app.route({
    method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'], url: '/media/*',
    handler: async (request, reply) => {
      reply.headers(MEDIA_HEADERS);
      const missing = (status = 404): FastifyReply => reply.code(status).send();
      const match = MEDIA_PATH.exec(pathOf(request));
      if (!match || !['GET', 'HEAD'].includes(request.method)) return missing();
      const token = match[1] as string;
      try {
        const raw = await store.readMedia(`media/${token}/manifest.json`, 8192);
        if (!raw) return missing();
        const { type, size, parts, expires_at: expires } = JSON.parse(raw.toString('utf8')) || {};
        const now = Math.floor(Date.now() / 1000);
        if (type !== MEDIA_TYPES[match[2] as string] || !Number.isInteger(size) || size < 1 || size > MEDIA_LIMIT
          || parts !== Math.ceil(size / UPLOAD_CHUNK) || !Number.isInteger(expires)
          || expires <= now || expires > now + MEDIA_MAX_SECONDS) return missing();
        reply.headers({ 'Content-Type': type, 'Content-Length': String(size) });
        if (request.method === 'HEAD') return reply.code(200).send();
        async function* chunks(): AsyncGenerator<Buffer> {
          for (let index = 0; index < parts; index++) {
            const expected = index < parts - 1 ? UPLOAD_CHUNK : size - UPLOAD_CHUNK * (parts - 1);
            const bytes = await store.readMedia(`media/${token}/part-${String(index).padStart(2, '0')}.bin`, UPLOAD_CHUNK);
            // A part gone missing stops the transfer instead of sending wrong bytes.
            if (!bytes || bytes.length !== expected) throw new Error('Media part is missing or the wrong size.');
            yield bytes;
          }
        }
        return reply.code(200).send(Readable.from(chunks(), { objectMode: false }));
      } catch (error) {
        if (!(error instanceof StoreError)) log('Media link failed', (error as Error)?.name ?? 'Error');
        reply.removeHeader('Content-Type');
        reply.removeHeader('Content-Length');
        return missing(error instanceof StoreError && error.status >= 500 ? 502 : 404);
      }
    },
  });

  // ---- everything else: the page (any address without a file name), or a plain 404 ----
  app.setNotFoundHandler(async (request, reply) => {
    const kind = kindOf(request.url);
    if (kind === 'api' || kind === 'root') return reply.code(404).send({ error: 'This studio endpoint does not exist.' });
    const last = pathOf(request).split('/').at(-1) ?? '';
    if (kind === 'static' && hasPage && ['GET', 'HEAD'].includes(request.method) && !last.includes('.'))
      return (reply as any).sendFile('index.html');
    return reply.code(404).send();
  });

  await app.ready();
  return app;
}

// ---- Starting the server ----

export interface Started {
  app: FastifyInstance;
  runner: Runner;
  port: number;
  stop(): Promise<void>;
}

/** Open the state folder, start the runner and listen. Never run it on a folder another copy is using. */
export async function start(env: Env = process.env): Promise<Started> {
  const stateDir = String(env.STUDIO_STATE_DIR ?? '').trim();
  if (!stateDir) throw new Error('STUDIO_STATE_DIR is not set.');
  env.STUDIO_SECRETS_DIR ||= path.join(import.meta.dirname, 'secrets');
  const store = new FileStore(stateDir, { env });
  await store.initialize();
  const runner = new Runner(createStudio(store, env), store, { env: () => env });
  const app = await createApp({
    env, store,
    dispatch: command => { void runner.command(command); },
    webDir: env.STUDIO_WEB_DIR || path.resolve(process.cwd(), 'dist/web'),
  });
  await app.listen({ host: '0.0.0.0', port: Number(env.STUDIO_PORT || 9470) });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : Number(env.STUDIO_PORT || 9470);
  runner.start();
  console.log(`Alfred Studio listening on 0.0.0.0:${port}`);
  return {
    app, runner, port,
    async stop() {
      runner.stop();
      await app.close();
      await runner.idle();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === 'telegram-setup') {
  await setupTelegram(process.argv[3]);
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().then(server => {
    const quit = (): void => { void server.stop().finally(() => process.exit(0)); };
    process.on('SIGTERM', quit);
    process.on('SIGINT', quit);
  }).catch(error => {
    console.error('Alfred Studio could not start:', (error as Error).message);
    process.exit(1);
  });
}
