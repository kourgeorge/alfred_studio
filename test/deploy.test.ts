// The shape of the project (one Node app: server.ts + lib/ + web/), the deploy files, and that
// `node server.ts` starts and answers with no build of the server.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const deploy = path.join(root, 'deploy');
const read = (name: string) => fs.readFileSync(path.join(deploy, name), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'alfred-deploy-'));
}

/** server.ts and every file in lib/: the code Node runs directly. */
const serverFiles = () => ['server.ts', ...fs.readdirSync(path.join(root, 'lib')).map((name) => path.join('lib', name))];
const text = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

describe('project layout', () => {
  it('the project root holds only the expected files and folders', () => {
    const git = spawnSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' });
    if (git.status !== 0) return;
    const files = git.stdout.split('\n').filter((f) => f && fs.existsSync(path.join(root, f)));
    expect(files.filter((f) => !f.includes('/')).sort()).toEqual(['.env.example', '.gitignore', 'README.md',
      'package-lock.json', 'package.json', 'server.ts', 'tsconfig.json', 'vite.config.ts', 'vitest.config.ts']);
    const folders = new Set(files.filter((f) => f.includes('/')).map((f) => f.split('/')[0]));
    expect([...folders].sort()).toEqual(['config', 'deploy', 'lib', 'scripts', 'test', 'web']);
    expect(files.filter((f) => /\.tsx?$/.test(f) && !/^(lib|web|test)\//.test(f)).sort())
      .toEqual(['server.ts', 'vite.config.ts', 'vitest.config.ts']);
    for (const name of ['prompts.json', 'caption_styles.json']) expect(fs.existsSync(path.join(root, 'config', name))).toBe(true);
  });

  it('lib/ is flat and has at most 18 files', () => {
    const entries = fs.readdirSync(path.join(root, 'lib'), { withFileTypes: true });
    expect(entries.filter((e) => e.isDirectory())).toEqual([]);
    expect(entries.every((e) => e.name.endsWith('.ts'))).toBe(true);
    expect(entries.length).toBeLessThanOrEqual(18);
  });

  it('the tests are all in test/ (unit tests flat, browser tests in test/browser)', () => {
    const tests = fs.readdirSync(path.join(root, 'test'));
    expect(tests.filter((name) => name.endsWith('.test.ts') || name.endsWith('.test.tsx')).length).toBeGreaterThan(20);
    expect(fs.readdirSync(path.join(root, 'test', 'browser')).some((name) => name.endsWith('.spec.ts'))).toBe(true);
  });

  it('the server has no build step: npm start runs node server.ts, the build is only the website', () => {
    expect(pkg.scripts.start).toBe('node server.ts');
    expect(pkg.scripts.build).toBe('vite build');
    expect(pkg.scripts.test).toBe('tsc --noEmit && vitest run');
    const tsconfig = JSON.parse(text('tsconfig.json')).compilerOptions;
    // Node strips the types: only erasable syntax, real .ts import paths, and type-only imports marked as such.
    expect(tsconfig).toMatchObject({ noEmit: true, allowImportingTsExtensions: true, erasableSyntaxOnly: true, verbatimModuleSyntax: true });
  });

  it('server code imports other files with their .ts name', () => {
    for (const file of serverFiles()) {
      for (const m of text(file).matchAll(/\bfrom\s+'(\.[^']*)'/g)) expect(m[1], file).toMatch(/\.ts$/);
    }
  });

  it('every bare package imported by server.ts and lib/ is in package.json dependencies', () => {
    const deps = new Set(Object.keys(pkg.dependencies ?? {}));
    const used = new Set<string>();
    for (const file of serverFiles()) {
      for (const m of text(file).matchAll(/^\s*(?:import|export)\b[^'";]*?\bfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/gm)) {
        const spec = m[1] ?? m[2] ?? m[3] ?? '.';
        if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) continue;
        const parts = spec.split('/');
        used.add(spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0] ?? spec);
      }
    }
    expect(used.has('undici')).toBe(true);
    expect([...used].filter((n) => !deps.has(n))).toEqual([]);
  });

  it('the website never imports server code that needs Node', () => {
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    for (const file of walk(path.join(root, 'web')).filter((f) => /\.tsx?$/.test(f))) {
      for (const m of fs.readFileSync(file, 'utf8').matchAll(/\bfrom\s+'([^']*)'/g)) {
        const target = m[1] ?? '';
        if (target.startsWith('.') && path.resolve(path.dirname(file), target).startsWith(path.join(root, 'lib') + path.sep))
          expect(path.basename(target), file).toBe('state.ts');
      }
    }
  });

  it('gitignore lists the local folders', () => {
    const lines = text('.gitignore').split('\n');
    for (const entry of ['secrets/', 'data/', 'dist/']) expect(lines).toContain(entry);
  });

  it('the README update steps match the app', () => {
    expect(text('README.md')).toContain('scripts/deploy.sh');
  });
});

describe('scripts/deploy.sh', () => {
  const file = path.join(root, 'scripts', 'deploy.sh');
  const script = () => fs.readFileSync(file, 'utf8');
  const commands = () => script().split('\n').filter((l) => !l.trim().startsWith('#'));

  it('is executable and has valid bash syntax', () => {
    expect(fs.statSync(file).mode & 0o111).toBeGreaterThan(0);
    expect(spawnSync('bash', ['-n', file]).status).toBe(0);
  });

  it('has its body in main(), called on the last line', () => {
    expect(script()).toContain('set -euo pipefail');
    expect(script()).toMatch(/^main\(\) \{$/m);
    const lines = script().trimEnd().split('\n');
    expect(lines[lines.length - 1]).toBe('main "$@"; exit');
  });

  it('runs pull, ci, build and restart in order', () => {
    const body = commands().join('\n');
    const at = ['git pull --ff-only', 'npm ci', 'npm run build', 'sudo systemctl restart alfred-web'].map((s) => body.indexOf(s));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('never mentions data/ or secrets/ in a command, except the studio.env check', () => {
    const lines = commands().filter((l) => !l.includes('studio.env') && !/^\s*echo /.test(l));
    expect(lines.join('\n')).not.toMatch(/\b(data|secrets)\//);
  });

  /** A fake repo folder with a copy of the script and the service template. */
  function fakeRepo(name: string, withEnv: boolean) {
    const dir = path.join(tmp(), name);
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'deploy'));
    fs.copyFileSync(file, path.join(dir, 'scripts', 'deploy.sh'));
    fs.copyFileSync(path.join(deploy, 'alfred-web.service'), path.join(dir, 'deploy', 'alfred-web.service'));
    if (withEnv) {
      fs.mkdirSync(path.join(dir, 'secrets'));
      fs.writeFileSync(path.join(dir, 'secrets', 'studio.env'), 'X=1\n');
    }
    return fs.realpathSync(dir);
  }
  const run = (dir: string, ...args: string[]) =>
    spawnSync('bash', [path.join(dir, 'scripts', 'deploy.sh'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });

  it('renders the service file for the repo folder: no alfred_posts left, every path uses that folder', () => {
    const dir = fakeRepo('my_renamed_repo', true);
    const out = run(dir, '--render');
    expect(out.status).toBe(0);
    expect(out.stdout).not.toContain('alfred_posts');
    expect(out.stdout).not.toContain('@');
    expect(out.stdout).toContain(`WorkingDirectory=${dir}\n`);
    expect(out.stdout).toContain(`EnvironmentFile=${dir}/secrets/studio.env\n`);
    expect(out.stdout).toContain(`STUDIO_CODE_DIR=${dir}\n`);
    expect(out.stdout).toContain(`STUDIO_STATE_DIR=${dir}/data\n`);
    const node = spawnSync('bash', ['-c', 'command -v node'], { encoding: 'utf8' }).stdout.trim();
    expect(out.stdout).toContain(`ExecStart=${node} server.ts\n`);
    const paths = out.stdout.split('\n').filter((l) => !l.startsWith('#')).flatMap((l) => l.match(/\/[\w./-]+/g) ?? []);
    expect(paths.filter((p) => p !== node && !p.startsWith(dir) && !/^\/(etc|usr)|^\/$/.test(p))).toEqual([]);
  });

  it('stops with a clear message when secrets/studio.env is missing', () => {
    const dir = fakeRepo('alfred_studio', false);
    const out = run(dir);
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain(`${dir}/secrets/studio.env`);
    expect(out.stderr).toContain('move secrets/ and data/');
    expect(out.stderr).toContain('alfred_posts');
  });

  function withState(dir: string, env?: string) {
    fs.mkdirSync(path.join(dir, 'data'));
    fs.writeFileSync(path.join(dir, 'data', 'state.json'), '{}');
    if (env !== undefined) fs.writeFileSync(path.join(dir, 'secrets', 'studio.env'), env);
  }

  it.each([
    ["STUDIO_STATE_DIR='/home/george/repositories/alfred_posts/data'\n", 'quoted'],
    ['STUDIO_STATE_DIR=/home/george/repositories/alfred_posts/data\n', 'unquoted'],
    ['X=1\nSTUDIO_CODE_DIR="/old"\n', 'code dir'],
  ])('stops when studio.env sets a folder path (%s, %s)', (line) => {
    const dir = fakeRepo('alfred_studio', true);
    withState(dir, line);
    const out = run(dir);
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain('Delete that line');
    expect(out.stderr).toContain('STUDIO_');
  });

  it('stops when data/state.json is missing, and goes on with --fresh', () => {
    const dir = fakeRepo('alfred_studio', true);
    const out = run(dir);
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain('state.json');
    expect(out.stderr).toContain('--fresh');
    const fresh = run(dir, '--fresh');
    expect(fresh.stderr).not.toContain('state.json');
    expect(fresh.stderr).not.toContain('Delete that line');
  });

  it('goes on past the checks when studio.env is clean and state.json exists', () => {
    const dir = fakeRepo('alfred_studio', true);
    withState(dir);
    const out = run(dir);
    expect(out.stderr).not.toContain('state.json');
    expect(out.stderr).not.toContain('Delete that line');
  });
});

describe('deploy files', () => {
  it('deploy holds only the service file', () => {
    expect(fs.readdirSync(deploy).sort()).toEqual(['alfred-web.service']);
  });

  it('web service has real values and runs node server.ts on 9470', () => {
    const service = read('alfred-web.service');
    expect(service).not.toContain('alfred_posts');
    expect(service).not.toContain('/home/');
    expect(service).toContain('User=george');
    expect(service).toContain('WorkingDirectory=@REPO@\n');
    expect(service).toContain('EnvironmentFile=@REPO@/secrets/studio.env');
    expect(service).toContain('STUDIO_PORT=9470');
    expect(service).toContain('STUDIO_STATE_DIR=@REPO@/data');
    expect(service).toContain('ExecStart=@NODE@ server.ts');
    expect(service).toContain('Restart=always');
  });

  it('has no secret values', () => {
    for (const name of fs.readdirSync(deploy)) {
      for (const line of read(name).split('\n')) {
        expect(line).not.toMatch(/(sk-[A-Za-z0-9]{10,}|EAA[A-Za-z0-9]{20,}|\d{8,}:[A-Za-z0-9_-]{30,})/);
      }
    }
  });
});

describe('node server.ts', () => {
  it('starts straight from the source and answers 200 on / and 401 on /api/session', async () => {
    const dir = tmp();
    const web = path.join(dir, 'web');
    fs.mkdirSync(web);
    fs.writeFileSync(path.join(web, 'index.html'), '<html></html>');
    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, ['server.ts'], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? '',
        STUDIO_STATE_DIR: path.join(dir, 'state'),
        STUDIO_RUNNER: 'off',
        STUDIO_PORT: String(port),
        STUDIO_WEB_DIR: web,
        STUDIO_PASSWORD: 'x',
        SESSION_SECRET: 'y'.repeat(32),
      },
    });
    let log = '';
    child.stdout.on('data', (d) => (log += d));
    child.stderr.on('data', (d) => (log += d));
    try {
      let home: Response | undefined;
      for (let i = 0; i < 100 && !home; i++) {
        if (child.exitCode !== null) break;
        home = await fetch(`http://127.0.0.1:${port}/`).catch(() => undefined);
        if (!home) await new Promise((r) => setTimeout(r, 100));
      }
      expect(home?.status, log).toBe(200);
      const session = await fetch(`http://127.0.0.1:${port}/api/session`);
      expect(session.status).toBe(401);
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => (child.exitCode !== null ? r(null) : child.once('exit', r)));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it('telegram-setup stops at once without a bot token', () => {
    const run = spawnSync(process.execPath, ['server.ts', 'telegram-setup'], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('Set TELEGRAM_BOT_TOKEN');
  }, 30000);
});

describe('.env.example', () => {
  it('lists every secret name the server reads', () => {
    const names = new Set<string>(['GOOGLE_SERVICE_ACCOUNT_FILE']);
    for (const file of serverFiles()) for (const m of text(file).matchAll(/\b[A-Z][A-Z0-9_]*_KEY\b/g)) names.add(m[0]);
    const listed = new Set(text('.env.example').split('\n').filter((l) => !l.startsWith('#') && l.includes('=')).map((l) => l.split('=')[0]));
    expect(names.has('STUDIO_SETTINGS_KEY')).toBe(true);
    // SETTINGS_KEY and STUDIO_SETTINGS_KEY only open an old secrets.enc once; MIN_KEY is not a secret.
    expect([...names].filter((n) => !listed.has(n) && !['SETTINGS_KEY', 'STUDIO_SETTINGS_KEY', 'MIN_KEY'].includes(n))).toEqual([]);
    expect(listed.has('SETTINGS_KEY')).toBe(false);
    expect(listed.has('STUDIO_SETTINGS_KEY')).toBe(false);
  });
});
