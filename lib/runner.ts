// Runs the studio inside the server process. There is no timer at fixed minutes: once a minute it
// checks whether something is due (a schedule, an approved post with a time, a missed time) and runs
// the poster only then. Dashboard commands start without the caller waiting for them.
// Never two runs at once: commands and the poster wait their turn in one line.
// A run that fails is logged and never stops the clock. STUDIO_RUNNER=off turns the clock off.
import { type Env, effectiveEnv, captureSettings } from './secrets.ts';
import { isDue } from './schedule.ts';
import { RunError, safeError } from './util.ts';
import { notify as telegramNotify } from './telegram.ts';
import { alertFailures } from './alerts.ts';
import { checkHealth } from './health.ts';
import type { Studio } from './studio.ts';

type Json = Record<string, any>;

export const CHECK_EVERY_MS = 60_000;

export interface RunnerStore {
  read(): Promise<{ state: Json }>;
  change<T>(mutate: (state: any) => T | Promise<T>): Promise<T>;
}

export interface RunnerOptions {
  /** The server's environment (STUDIO_RUNNER, TELEGRAM_BOT_TOKEN, saved keys). */
  env?: () => Env;
  /** Where saved keys come from. Defaults to the dashboard's encrypted file. */
  settingsEnv?: () => Env;
  now?: () => Date;
  log?: (text: string) => void;
  /** Tell the Telegram chat how a command ended. */
  notify?: (command: Json, error?: string | null) => Promise<void>;
  /** Tell the Telegram owner chat about new failures (once each). Never throws. */
  alert?: () => Promise<void>;
  /** Check the keys (Facebook, Instagram, OpenAI, Drive) and alert on a change. force: right before a scheduled run. */
  health?: (force: boolean) => Promise<void>;
  checkEveryMs?: number;
}

export class Runner {
  private env: () => Env;
  private settingsEnv: () => Env;
  private now: () => Date;
  private log: (text: string) => void;
  private notifyChat: (command: Json, error?: string | null) => Promise<void>;
  private alertOwner: () => Promise<void>;
  private checkKeys: (force: boolean) => Promise<void>;
  private every: number;
  /** The language of the last command that named one (he or en); alerts use it. */
  private lang: 'en' | 'he' = 'en';
  private timer: ReturnType<typeof setInterval> | null = null;
  private tail: Promise<void> = Promise.resolve();
  private waiting = 0;
  private studio: Pick<Studio, 'command' | 'tick'> & Partial<Pick<Studio, 'recoverStuck' | 'precheckScheduled'>>;
  private store: RunnerStore;

  constructor(studio: Pick<Studio, 'command' | 'tick'> & Partial<Pick<Studio, 'recoverStuck' | 'precheckScheduled'>>, store: RunnerStore, options: RunnerOptions = {}) {
    this.studio = studio;
    this.store = store;
    this.env = options.env ?? (() => process.env);
    this.settingsEnv = options.settingsEnv ?? (() => effectiveEnv(this.env()));
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? ((text: string) => console.log(text));
    this.every = options.checkEveryMs ?? CHECK_EVERY_MS;
    this.alertOwner = options.alert ?? (() =>
      alertFailures(this.store, { env: this.env(), log: this.log, now: this.now(), lang: this.lang }));
    this.checkKeys = options.health ?? (force =>
      checkHealth(this.store, { env: this.env(), log: this.log, now: this.now(), lang: this.lang, force }));
    this.notifyChat = options.notify ?? ((command, error) =>
      telegramNotify(command, this.store, { env: this.env(), log: this.log }, error));
  }

  /** True while a run is going or waiting. */
  get busy(): boolean {
    return this.waiting > 0;
  }

  /** Resolves when everything started so far has finished. */
  idle(): Promise<void> {
    return this.tail;
  }

  /** Put one run in line. The returned promise never fails, and nobody has to wait for it. */
  private enqueue(work: () => Promise<void>): Promise<void> {
    this.waiting++;
    const run = this.tail.then(work).catch(error => {
      this.log(`Studio run failed (${error instanceof Error ? error.name : typeof error}).`);
    }).finally(() => { this.waiting--; });
    this.tail = run;
    return run;
  }

  /** The non-secret settings for the dashboard, taken before each run. A problem here never blocks the run. */
  private async captureSettings(): Promise<void> {
    try {
      const env = this.settingsEnv();
      await this.store.change((state: Json) => captureSettings(state, env));
    } catch {
      this.log('Could not save the settings snapshot.');
    }
  }

  /** Start a dashboard command. Returns at once; the command runs when the line is free. */
  command(command: Json): Promise<void> {
    if (command.notify_language === 'he' || command.notify_language === 'en') this.lang = command.notify_language;
    return this.enqueue(async () => {
      try { await this.runCommand(command); } finally { await this.alertSafely(); }
    });
  }

  /** A failing alert never breaks a run. */
  private async alertSafely(): Promise<void> {
    try { await this.alertOwner(); } catch { this.log('Alert failed.'); }
  }

  /** The key check never breaks a run. Every minute it only retries unsent alerts; the keys are looked at every 6 hours. */
  private async healthSafely(force: boolean): Promise<void> {
    try { await this.checkKeys(force); } catch { this.log('Health check failed.'); }
  }

  private async runCommand(command: Json): Promise<void> {
    {
      await this.captureSettings();
      try {
        await this.studio.command(command);
      } catch (error) {
        if (error instanceof RunError) {
          await this.notifyChat(command, error.message);
        } else {
          // The command did not run: tell nobody it worked.
          this.log(`Command was not run (${error instanceof Error ? error.name : 'error'}).`);
        }
        return;
      }
      await this.notifyChat(command);
    }
  }

  /** A scheduled check that broke is saved as a failed run, so Activity shows it with the reason. */
  private async recordFailure(now: Date, error: unknown): Promise<void> {
    try {
      await this.store.change((state: Json) => {
        state.operations.unshift({ id: `scheduled-check-${now.getTime()}`, action: 'run_due', status: 'failed',
          created_at: now.toISOString(), finished_at: this.now().toISOString(), error: safeError(error) });
        state.operations = state.operations.slice(0, 150);
      });
    } catch {
      this.log('Could not save the failed scheduled check.');
    }
  }

  /** One look at the clock: run the poster if something is due and nothing else is running. */
  check(): Promise<void> {
    if (this.busy) return this.tail; // Never two runs at once; the next minute looks again.
    return this.enqueue(async () => {
      const now = this.now();
      // Posts cut off by a restart: look for them on the page (never throws).
      try {
        if (await this.studio.recoverStuck?.(now)) await this.alertSafely();
      } catch {
        this.log('Recovery check failed.');
      }
      // Scheduled posts that go out within the hour: check them now, so a problem is known in time (never throws).
      try {
        if (await this.studio.precheckScheduled?.(now)) await this.alertSafely();
      } catch {
        this.log('Pre-publish check failed.');
      }
      let due = false;
      try {
        const { state } = await this.store.read();
        due = !(state as any).publishing_paused && isDue(state as any, now);
      } catch {
        due = false; // Trouble reading the state counts as nothing due.
      }
      if (!due) { await this.healthSafely(false); return; }
      await this.healthSafely(true); // Right before a scheduled run.
      await this.captureSettings();
      try {
        await this.studio.tick(now);
      } catch (error) {
        await this.recordFailure(now, error);
        await this.alertSafely();
        throw error;
      }
      await this.alertSafely();
    });
  }

  /** Start the clock. Returns false when STUDIO_RUNNER=off. */
  start(): boolean {
    if (String(this.env().STUDIO_RUNNER ?? '').trim().toLowerCase() === 'off') return false;
    if (this.timer) return true;
    this.timer = setInterval(() => { void this.check(); }, this.every);
    this.timer.unref?.();
    void this.check(); // Catch up at start-up.
    return true;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
