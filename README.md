# Alfred Studio

A private website to make, schedule and publish Facebook and Instagram posts (photo, video, question
and news posts). It can also take posts from a private Telegram bot.

It is one simple Node app written in TypeScript. `server.ts` is the whole server: it serves the
website, the API, the temporary media links and the Telegram webhook, and it runs the posting clock
that handles schedules. Node 22 runs the `.ts` files directly, so the server has no build step. Only
the website is built (by Vite).

```bash
npm ci
npm run build          # build the website (web/) into dist/web
npm start              # node server.ts (serves dist/web)
npm test               # type check and unit tests
npm run dev            # the server, restarted when a file changes
npm run dev:web        # the website from the source, with live reload
npm run test:browser   # browser tests (needs Playwright browsers)
```

## Folders

- `server.ts`: the web routes and starting the server and the posting clock.
- `lib/`: everything else on the server, one file per job: `store` (the data folder), `secrets`
  (saved keys and settings), `auth` (sign-in and request rules), `runner` (the posting clock),
  `studio` (the commands: drafts, schedules, uploads, publishing), `schedule` (schedules, missed
  runs, sources, post types), `openai` (AI captions, prompts, models), `google` (Drive and Forms),
  `facebook`, `instagram`, `news` (Tavily), `images`, `telegram` (the bot and its settings), `state`
  (the data shapes and command checks, also used by the website) and `util`.
- `web/`: the React website: `pages/` (one file per page), `components/`, `lib/` (helpers),
  `i18n/` (translations) and `styles/`.
- `config/`: `prompts.json` and `caption_styles.json`, the built-in AI prompts and caption styles.
- `test/`: all tests (`test/*.test.ts`); the browser tests are in `test/browser/`.
- `deploy/`: the server file: `alfred-web.service` (systemd).
- `scripts/`: `deploy.sh` (updates the server), `check.sh` (type check, tests and build, all local) and
  `install-hooks.sh` (runs `check.sh` before every `git push`).

`.env.example` lists the settings the server reads. The main ones are `STUDIO_PASSWORD`,
`SESSION_SECRET` and `STUDIO_GATEWAY_URL`. Data is kept in `data/`
(`state.json`, previews, uploads); it is ignored by git. Keys saved in Settings are kept as plain JSON in
`secrets/settings.json` (mode 600, ignored by git). An old `data/secrets.enc` is moved there once at start
(if `STUDIO_SETTINGS_KEY` is still set to open it), then renamed to `secrets.enc.migrated`.

## What you can do

- Make photo, video, question and news posts. Pick a caption style, edit the text, then publish now
  or schedule it.
- Upload your own photo or video (photos up to 10 MB, videos up to 50 MB).
- Make recurring schedules: post type, weekdays, time and timezone. A schedule either prepares a
  draft for you to review or publishes by itself.
- Edit the AI prompts, and choose one shared OpenAI model from a fresh list. Another
  OpenAI-compatible server (for example LiteLLM) can be used by setting its address in Settings.
- Replace credentials in Settings. They are saved on the server in `secrets/settings.json`; press Show to see a saved key.
- Use **Test connection** in the Facebook and Instagram settings to check the token, the page and the
  permissions.

## Google Drive sources

**Settings, Google Drive & Forms, Sources** lists the shared Drive folders that posts are picked
from. Each source has a name, a folder link and what it holds (photos, videos or question forms).
Share every folder, and each Google Form, with the service account's email. A source that a schedule
still uses cannot be deleted.

## Instagram

Each post can go to Facebook, Instagram or both.

1. Make the Instagram account a Business or Creator account and link it to your Facebook Page.
2. Make a Page token in the Graph API Explorer with `pages_show_list`, `pages_read_engagement`,
   `pages_manage_posts`, `instagram_basic` and `instagram_content_publish`.
3. Save the token in **Settings, Facebook** and the Instagram account ID in **Settings, Instagram**.

How it works:

- Facebook publishes first. If Facebook is uncertain, Instagram is not tried.
- If Instagram fails after Facebook worked, the post stays published with a warning under
  **Activity, Needs attention**. Instagram is never retried by itself: check the account first.
- News posts are links, so they skip Instagram.
- Captions are limited to 2,200 characters on Instagram. Photos outside 4:5 to 1.91:1 get borders.
  Videos are published as Reels.
- Instagram downloads the media from a temporary public link (`/media/<random name>`) on
  `STUDIO_GATEWAY_URL`. The link expires on its own and is removed afterwards.

## Telegram bot

Send a photo or video to a private Telegram bot, chat about the caption, and tap **Approve**. The bot
can also list, change, publish and delete posts and schedules. Nothing changes until you tap Approve.

Set up:

1. In Telegram, ask **@BotFather** for `/newbot` and copy the token.
2. Make a random webhook secret (for example `openssl rand -hex 32`).
3. Put `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` and `TELEGRAM_ALLOWED_USER_IDS` (comma
   separated Telegram user IDs) in the env file. Send `/start` to the bot to see your own ID.
4. Connect the webhook: `TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... npm run telegram:setup -- https://your-site`.
   Run it without the address to see the current connection.

**Settings, Telegram bot** shows the connection, lets you turn the bot on or off, change who may use
it, choose its model, and replace its keys. The bot answers only the listed accounts. Telegram limits
bot downloads to 20 MB, so upload bigger videos on the website.

## How state and retries work

All state is in `data/state.json`, changed one step at a time inside the server. Before a post is
sent to Facebook or Instagram, the draft is saved as reserved, so a repeat cannot publish it again.
If the server stops during a publish, the draft stays in Preparing, Publishing or Uncertain. Check
Facebook and Instagram before you do anything, and never retry a post whose result is unknown.

## Deploy

The server is george-ubuntu, user george, code in the repo folder (now `~/repositories/alfred_studio`).
`deploy/alfred-web.service` is a template: `scripts/deploy.sh` fills in the real repo folder and
node path, so renaming or moving the folder cannot break it. If you move the folder, move
`secrets/` and `data/` over from the old one first; deploy.sh stops if `secrets/studio.env` is missing.
The app listens on 0.0.0.0:9470 and Caddy (on the Windows gateway, doing HTTPS) passes
alfstudio.kour.me straight to it. Caddy block:

```
alfstudio.kour.me { reverse_proxy 192.168.1.77:9470 }
```

Caddy sets X-Forwarded-Proto and X-Forwarded-For; the app reads both.
It needs Node 22.18 or newer (for running `.ts` files directly).

First time (put your settings in `secrets/studio.env`, start from `.env.example`):

```
sudo ufw allow 9470/tcp   # only if ufw is on
scripts/deploy.sh         # installs the service the first time
```

Make sure the Caddy block above is in place too.

Update (the same command):

```
scripts/deploy.sh
```

It checks Node, pulls, runs `npm ci` and `npm run build`, installs the service file if it
changed, restarts `alfred-web` and waits for the site to answer. It may ask for the sudo password.
It stops if there are local changes in the folder. It never touches `data/` or `secrets/`.
