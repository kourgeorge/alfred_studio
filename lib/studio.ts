// Commands shared by dashboard requests and the scheduled check (port of studio/service.py, the
// version with Instagram). Every state change goes through store.change(). A publication is
// reserved before any bytes are sent; an unclear result is never retried on its own.
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { type Env, type StudioConfig, effectiveEnv, loadConfig } from './secrets.ts';
import * as facebook from './facebook.ts';
import { checkConnection as realCheckConnection, WorkflowError } from './facebook.ts';
import * as instagram from './instagram.ts';
import { CAPTION_LIMIT } from './instagram.ts';
import { nowIso, mediaUrl, type FileStore } from './store.ts';
import * as content from './openai.ts';
import { captionPrompt, hintPrompt, schedulePrompt, instagramLinesPrompt, openaiModels, saveModel, type ModelsApi, instagramCaptionText, applyModel } from './openai.ts';
import { RunError, safeError, UserError, isInt, parseIso, pyLen, pyStr, pyStrip, decoder, sha256Hex, readLimited } from './util.ts';
import { captureMissed, findMissed, remember, runId, deletePostType, postTypeList, postTypePrompt, resolvePostType, savePostType, syncFormatPrompt, POST_TYPE_ERROR, SOURCE_ERROR, TYPES, draftTargets, dueSlot, parseFuture, validateSchedule, validateTargets, deleteSource, folderFor, resolveSource, saveSource, sourceList } from './schedule.ts';
import { alertSettingsOf, canDiscard, networkStates, addHistory, captionProblems, mediaProblems, keyProblems, readiness, type Readiness, type Draft, type Network } from './state.ts';
import { sendAlert } from './alerts.ts';
import { Google, questionsWithImages, questionKey } from './google.ts';
import * as images from './images.ts';
import { NewsService, publicUrl } from './news.ts';

type Json = Record<string, any>;

export const POST_TYPES = [...TYPES, 'news'] as const;
export const PROMPT_TYPES = [...POST_TYPES, 'news_selection'] as const;
export const CONNECTION_SETTINGS_ERROR = 'Save the Facebook page access token, the Facebook page ID and the OpenAI API key, '
  + 'then test the connection again.';
const LINK_WAIT = 24 * 3600 * 1000;
export const STUCK_PUBLISH_AFTER = 5 * 60 * 1000;
const RESTART_REASON = 'The server restarted while posting.';
export const STATS_WINDOW = 30 * 24 * 3600 * 1000;
export const STATS_EVERY = 3 * 3600 * 1000;
export const IG_UNCERTAIN = ' Check Instagram before taking any further action. This post will not be retried automatically.';

/** The state store the studio needs. FileStore (store.ts) fits; tests use a store in memory. */
export interface StudioStore {
  read(): Promise<{ state: Json }>;
  change<T>(mutate: (state: any) => T | Promise<T>): Promise<T>;
}

/** What the studio uses from MediaService. Tests pass fakes. */
export type StudioMedia = Pick<MediaService, 'config' | 'findFacebookPost' | 'findInstagramPost' | 'readFacebookPost' | 'readInstagramPost' | 'prepare' | 'prepareUpload' | 'regenerateText' | 'prepareUploadText' | 'checkUpload'
  | 'instagramCaption' | 'download' | 'publish' | 'videoStatus' | 'publishInstagram' | 'finishInstagram'
  | 'instagramStatus' | 'instagramStats' | 'removeMedia'>;

export interface StudioOptions {
  /** The current time. Tests replace it. */
  clock?: () => Date;
  log?: (text: string) => void;
  models?: ModelsApi;
  checkConnection?: typeof realCheckConnection;
  /** The environment the OpenAI model calls read their key from. */
  env?: () => Env;
  /** Check the Facebook (and Instagram) key before every publish. Off unless asked; createStudio turns it on. */
  keyCheck?: boolean;
  /** Tell the owner something (a scheduled post that will not go out). Never throws. */
  alert?: (text: string, links: string[]) => Promise<void>;
}

/** Scheduled posts are checked this long before their time. */
export const PRECHECK_AHEAD = 60 * 60 * 1000;

const has = (object: Json, key: string): boolean => Object.hasOwn(object, key);
const errorName = (error: unknown): string => (error instanceof Error ? error.name : typeof error);

export function findDraft(state: Json, draftId: unknown): Json {
  const draft = (state.drafts as Json[]).find(d => d.id === draftId);
  if (!draft) throw new UserError('This draft no longer exists.');
  return draft;
}

/** Refuse what Instagram cannot take. News is a link: Instagram is skipped when Facebook is also chosen, and refused when it is the only network. */
export function checkTargets(draft: Json): void {
  const targets = draftTargets(draft);
  if (!targets.includes('instagram')) return;
  if (draft.type === 'news') {
    if (!targets.includes('facebook'))
      throw new UserError('News posts share a link, which Instagram cannot post. Add Facebook to publish this post.');
  } else if (pyLen(draft.instagram_text || draft.text) > CAPTION_LIMIT) {
    throw new UserError('The caption is too long for Instagram. Keep it to 2,200 characters, or post to Facebook only.');
  }
}

export function editDraft(state: Json, command: Json, check = true): Json {
  const draft = findDraft(state, command.draft_id);
  if (!['draft', 'scheduled', 'failed'].includes(draft.status))
    throw new UserError('This post is already being published or has been published.');
  if (command.revision !== draft.revision) throw new UserError('This draft changed in another session. Refresh before editing.');
  const text = pyStrip(has(command, 'text') ? pyStr(command.text) : draft.text);
  if (!text || pyLen(text) > 12000) throw new UserError('The caption must contain 1–12,000 characters.');
  const changed = text !== draft.text;
  Object.assign(draft, { text, revision: draft.revision + 1, error: null });
  if (changed && command.quiet !== true) addHistory(draft, nowIso(), 'caption_edited', 'Caption edited.');
  if (has(command, 'instagram_text')) {
    // A separate Instagram caption; empty or missing means the shared caption is used.
    const value = command.instagram_text;
    const instagramText = typeof value === 'string' ? pyStrip(value) : '';
    if (pyLen(instagramText) > 12000) throw new UserError('The Instagram caption must contain at most 12,000 characters.');
    if (instagramText) draft.instagram_text = instagramText;
    else delete draft.instagram_text;
  }
  if (command.targets != null) draft.targets = validateTargets(command.targets);
  if (check) checkTargets(draft);
  return draft;
}

/** Once any network has the post: resolve its missed run and remember the source. */
export function markPosted(state: Json, item: Json): void {
  for (const missed of (state.missed_runs ?? []) as Json[]) {
    if (missed.draft_id === item.id) Object.assign(missed, { status: item.status, resolved_at: nowIso() });
  }
  const posted: string[] = (state.posted[item.type] ??= []);
  if (!posted.includes(item.source.key)) posted.push(item.source.key);
}

export class Studio {
  private media: StudioMedia | null = null;
  private clock: () => Date;
  private log: (text: string) => void;
  private models: ModelsApi;
  private checkConnection: typeof realCheckConnection;
  private store: StudioStore;
  private mediaFactory: () => StudioMedia | Promise<StudioMedia>;
  private keyCheck: boolean;
  private alertOwner: (text: string, links: string[]) => Promise<void>;

  /** Drafts being published by this process right now. */
  private active = new Set<string>();

  constructor(store: StudioStore, mediaFactory: () => StudioMedia | Promise<StudioMedia>, options: StudioOptions = {}) {
    this.store = store;
    this.mediaFactory = mediaFactory;
    this.clock = options.clock ?? (() => new Date());
    this.log = options.log ?? ((text: string) => console.log(text));
    this.models = options.models ?? openaiModels(options.env ?? (() => process.env));
    this.checkConnection = options.checkConnection ?? realCheckConnection;
    this.keyCheck = options.keyCheck === true;
    this.alertOwner = options.alert ?? (async () => {});
  }

  /** Add a line to one draft's history. Never throws: history is a note, not part of posting. */
  private async note(draftId: unknown, kind: string, text: string,
    extra: { attempt_id?: string | null; network?: Network | null; url?: string | null } = {}): Promise<void> {
    try {
      await this.store.change((state: Json) => {
        const item = (state.drafts as Json[]).find(d => d.id === draftId);
        if (item) addHistory(item, nowIso(this.clock()), kind, text, extra);
      });
    } catch { /* The history is optional. */ }
  }

  /**
   * Everything that must be true before this post goes out: the caption, the key, the media file.
   * Plain problems only; nothing is posted. `data` is the file when it could be read.
   */
  private async checkReady(media: StudioMedia, draft: Json): Promise<Readiness & { data: Uint8Array | null }> {
    const targets = draftTargets(draft) as Network[];
    const problems = captionProblems(draft, targets);
    if (this.keyCheck) {
      try {
        const config = media.config;
        if (!config) throw new Error('No settings.');
        const result = await this.checkConnection(config, { instagram: targets.includes('instagram') } as any);
        problems.push(...keyProblems(result.checks as Json[], targets));
      } catch {
        problems.push('The Facebook connection could not be checked. Test the connection in Settings.');
      }
    }
    let data: Uint8Array | null = null;
    try {
      data = await media.download(draft);
    } catch (error) {
      problems.push(`Could not read the photo or video. Check the original file and generate a fresh draft if it changed. (${safeError(error)})`);
    }
    if (data) problems.push(...mediaProblems(draft, data, targets, imageFormat));
    return { ...readiness(problems), data };
  }

  /** The "Ready to post" answer for one draft. Saves the result in its history; posts nothing. */
  private async checkReadyCommand(command: Json): Promise<unknown> {
    const { state } = await this.store.read();
    const draft = findDraft(state, command.draft_id);
    await this.step('Checking the post…');
    const result = await this.checkReady(await this.getMedia(), draft);
    await this.note(draft.id, result.ready ? 'checks_passed' : 'checks_failed',
      result.ready ? 'Checks passed: ready to post.' : `Checks failed: ${result.problems.join(' ')}`);
    return { ready: result.ready, problems: result.problems };
  }

  /**
   * Check scheduled posts that go out within the next hour, once per version of the post. A post that
   * would be refused alerts the owner now, while there is still time to fix it. Never throws.
   */
  async precheckScheduled(now: Date = this.clock()): Promise<number> {
    let checked = 0;
    try {
      const { state } = await this.store.read();
      for (const draft of state.drafts as Json[]) {
        if (draft.status !== 'scheduled') continue;
        const at = parseIso(draft.scheduled_at)?.date;
        if (!at || +at - +now > PRECHECK_AHEAD) continue;
        const key = `${draft.revision}:${String(draft.scheduled_at)}`;
        if (draft.precheck?.key === key) continue;
        let result: Readiness;
        try {
          result = await this.checkReady(await this.getMedia(), draft);
        } catch { continue; }
        checked++;
        await this.store.change((s: Json) => {
          const item = findDraft(s, draft.id);
          if (item.status !== 'scheduled') return;
          item.precheck = { key, ok: result.ready, at: nowIso(now), ...(result.ready ? {} : { problems: result.problems }) };
          addHistory(item, nowIso(now), result.ready ? 'checks_passed' : 'checks_failed',
            result.ready ? 'Checked ahead of time: ready to post.' : `Checked ahead of time, will not post: ${result.problems.join(' ')}`);
          if (!result.ready) addHistory(item, nowIso(now), 'alert', 'Alert sent: this post has a problem.');
        });
        if (!result.ready) {
          try {
            await this.alertOwner(`A scheduled post will not go out as planned (${draft.id}), due ${String(draft.scheduled_at)}.\n`
              + `Problems: ${result.problems.join(' ')}\nWhat to do: open the post in the studio and fix this before its time.`, []);
          } catch { /* An alert never stops the check. */ }
        }
      }
    } catch (error) {
      this.log(`Pre-publish check skipped (${errorName(error)}).`);
    }
    return checked;
  }

  private requests = new AsyncLocalStorage<string>();

  /** Tell the dashboard what the running command is doing now, in plain words. Never fails the command. */
  private async step(text: string): Promise<void> {
    const id = this.requests.getStore();
    if (!id) return;
    try {
      await this.store.change((state: Json) => {
        const operation = (state.operations as Json[]).find(op => op.id === id);
        if (operation && operation.status === 'running') operation.step = text;
      });
    } catch { /* A progress note is optional. */ }
  }

  /** The posting services are created on first use, so saving a prompt needs no credentials. */
  private async getMedia(): Promise<StudioMedia> {
    this.media ??= await this.mediaFactory();
    return this.media;
  }

  async generate(postType: unknown, draftId: string, o: {
    scheduleId?: string | null; uploadId?: string | null; description?: unknown; captionStyle?: unknown;
    targets?: unknown; sourceId?: string | null; postTypeId?: string | null;
  } = {}): Promise<string> {
    if (!(POST_TYPES as readonly unknown[]).includes(postType)) throw new UserError('Unknown post type.');
    const type = postType as (typeof POST_TYPES)[number];
    let targets = o.targets === undefined || o.targets === null ? null : validateTargets(o.targets);
    if (targets) checkTargets({ type, targets, text: '' });
    const { state } = await this.store.read();
    const existing = (state.drafts as Json[]).find(d => d.id === draftId);
    if (existing) return existing.id;
    if ((state.drafts as Json[]).filter(d => ['draft', 'scheduled', 'failed'].includes(d.status)).length >= 30)
      throw new UserError('You have 30 unfinished drafts. Publish or delete some before creating more.');
    const used: string[] = [...(state.posted[type] ?? []), ...(state.drafts as Json[])
      .filter(d => d.type === type && d.status !== 'deleted').map(d => d.source.key)];
    // The post type: the schedule's (or composer's) choice; old schedules use the first of this format.
    const scheduleId = o.scheduleId ?? null;
    const schedule: Json | null = scheduleId ? ((state.schedules ?? []) as Json[]).find(s => s.id === scheduleId) ?? null : null;
    const chosen = schedule ? schedule.post_type_id : o.postTypeId;
    const kind = resolvePostType(postTypeList(state as any), type, chosen);
    // Where it goes: the request's choice, else the post type's default (none means Facebook).
    if (targets === null && kind?.targets?.length) {
      targets = validateTargets(kind.targets);
      checkTargets({ type, targets, text: '' });
    }
    const igCaption = (kind?.instagram_caption ?? {}) as Json;
    // Prompt layers, in order: the post type's prompt, the schedule's own instructions, then this post's caption style.
    let prompt: string | null = postTypePrompt(state as any, type, chosen ?? null);
    if (schedule) prompt = schedulePrompt(type, prompt, schedule.instructions);
    prompt = captionPrompt(type, prompt, o.captionStyle ?? 'default');
    if (targets && targets.length === 1 && targets[0] === 'instagram') {
      // Instagram only: the one caption follows the Instagram lines.
      prompt = instagramLinesPrompt(prompt, type, igCaption.lines);
    }
    let prepared: Json;
    await this.step(o.uploadId ? 'Reading your upload and writing the caption…'
      : type === 'news' ? 'Finding a news story and writing the caption…' : 'Picking a file and writing the caption…');
    if (o.uploadId) {
      validateId(o.uploadId);
      const description = validateDescription(o.description);
      if (type !== 'image' && type !== 'video') throw new UserError('Choose a photo or video for your upload.');
      prepared = await (await this.getMedia()).prepareUpload(type, o.uploadId, description, prompt);
    } else if (type === 'news') {
      prepared = await (await this.getMedia()).prepare(type, used, { prompt, selectionPrompt: state.prompts?.news_selection });
    } else {
      // The Drive folder: the schedule's (or composer's) source, else the post type's, else the first of this type.
      const chosenSource = (schedule ? schedule.source_id : o.sourceId) || kind?.source_id;
      const folder = folderFor(state as any, type, chosenSource);
      prepared = await (await this.getMedia()).prepare(type, used, { prompt, folderId: folder });
    }
    const draft: Json = { id: draftId, type, status: 'draft', revision: 1, created_at: nowIso(this.clock()),
      schedule_id: scheduleId, post_type_id: kind?.id ?? null, caption_style: o.captionStyle ?? 'default', ...prepared };
    if (targets !== null) draft.targets = targets;
    if (targets && targets.length === 2 && type !== 'news' && igCaption.separate) {
      await this.step('Writing the Instagram caption…');
      draft.instagram_text = await (await this.getMedia()).instagramCaption(type, draft.text, igCaption.lines);
    }
    addHistory(draft, draft.created_at, 'created', o.uploadId ? 'Post created from your upload.' : 'Post created.');
    addHistory(draft, draft.created_at, 'caption_generated', 'Caption written.');
    return this.store.change((current: Json) => {
      if (!(current.drafts as Json[]).some(d => d.id === draftId)) current.drafts.unshift(draft);
      return draftId;
    });
  }

  /** Save a caption approved in the Telegram bot, then schedule or publish it. */
  async createUploadDraft(command: Json): Promise<string> {
    const postType = command.type, draftId: string = command.id;
    if (postType !== 'image' && postType !== 'video') throw new UserError('Choose a photo or video for your upload.');
    const uploadId = validateId(command.upload_id);
    const text = pyStrip(pyStr(has(command, 'text') ? command.text : ''));
    if (!text || pyLen(text) > 12000) throw new UserError('The caption must contain 1–12,000 characters.');
    if (command.publish && command.scheduled_at) throw new UserError('Choose either to publish now or a publication time.');
    const date = command.scheduled_at ? parseFuture(command.scheduled_at, this.clock()) : null;
    const targets = command.targets != null ? validateTargets(command.targets) : null;
    if (targets?.length) checkTargets({ type: postType, targets, text });
    const { state } = await this.store.read();
    if (!(state.drafts as Json[]).some(d => d.id === draftId)) {
      if ((state.drafts as Json[]).filter(d => ['draft', 'scheduled', 'failed'].includes(d.status)).length >= 30)
        throw new UserError('You have 30 unfinished drafts. Publish or delete some before creating more.');
      const prepared = await (await this.getMedia()).prepareUploadText(postType, uploadId, text, command.description);
      const draft: Json = { id: draftId, type: postType, status: date ? 'scheduled' : 'draft', revision: 1,
        created_at: nowIso(this.clock()), schedule_id: null, caption_style: 'default', scheduled_at: date, ...prepared };
      if (targets?.length) draft.targets = targets;
      addHistory(draft, draft.created_at, 'created', 'Post created from the Telegram bot.');
      if (date) addHistory(draft, draft.created_at, 'scheduled', `Scheduled for ${String(date)}.`);
      await this.store.change((current: Json) => {
        if (!(current.drafts as Json[]).some(d => d.id === draftId)) current.drafts.unshift(draft);
      });
    }
    if (command.publish) await this.publish({ id: `publish-${draftId}`, draft_id: draftId, revision: 1 });
    return draftId;
  }

  /** A new caption for an open draft: same source, post type and style, plus an optional hint. */
  async regenerateCaption(command: Json): Promise<string> {
    const { state } = await this.store.read();
    const draft = findDraft(state, command.draft_id);
    if (!['draft', 'scheduled', 'failed'].includes(draft.status))
      throw new UserError('This post is already being published or has been published.');
    if (command.revision !== draft.revision) throw new UserError('This draft changed in another session. Refresh before editing.');
    if (draft.type === 'news') throw new UserError('News captions are written from the story. Create a new news draft for another caption.');
    const schedule: Json | null = draft.schedule_id ? ((state.schedules ?? []) as Json[]).find(s => s.id === draft.schedule_id) ?? null : null;
    let prompt: string | null = postTypePrompt(state as any, draft.type, draft.post_type_id ?? null);
    if (schedule) prompt = schedulePrompt(draft.type, prompt, schedule.instructions);
    prompt = captionPrompt(draft.type, prompt, draft.caption_style ?? 'default');
    const targets = draft.targets as string[] | undefined;
    if (targets && targets.length === 1 && targets[0] === 'instagram') {
      const kind = resolvePostType(postTypeList(state as any), draft.type, draft.post_type_id ?? undefined);
      prompt = instagramLinesPrompt(prompt, draft.type, ((kind?.instagram_caption ?? {}) as Json).lines);
    }
    prompt = hintPrompt(draft.type, prompt, command.hint);
    await this.step('Writing a new caption…');
    const text = await (await this.getMedia()).regenerateText(draft, prompt);
    return this.store.change((current: Json) => {
      const item = editDraft(current, { draft_id: draft.id, revision: command.revision, text, quiet: true });
      addHistory(item, nowIso(this.clock()), 'caption_generated', 'A new caption was written.');
      return item.id;
    });
  }

  /** Swap a draft's photo or video for an upload, saving the caption sent with it. */
  async replaceMedia(command: Json): Promise<string> {
    const postType = command.type;
    if (postType !== 'image' && postType !== 'video') throw new UserError('Choose a photo or video for your upload.');
    const uploadId = validateId(command.upload_id);
    const { state } = await this.store.read();
    if (findDraft(state, command.draft_id).type === 'news')
      throw new UserError('News posts share the original link, so their media cannot be replaced.');
    const [source, preview] = await (await this.getMedia()).checkUpload(postType, uploadId);
    return this.store.change((current: Json) => {
      const draft = editDraft(current, command);
      if (draft.type === 'news') throw new UserError('News posts share the original link, so their media cannot be replaced.');
      Object.assign(draft, { type: postType, source, preview });
      if (draft.status === 'failed') draft.status = 'draft';
      return draft.id;
    });
  }

  async publish(command: Json): Promise<string> {
    const attempt = String(command.id ?? '');
    let retry = false;
    const draft: Json = await this.store.change((state: Json) => {
      const item = editDraft(state, command);
      retry = Boolean(item.sent_at); // An earlier attempt may have reached the network.
      if (retry) addHistory(item, nowIso(this.clock()), 'retry', 'Trying again after an earlier attempt.', { attempt_id: attempt });
      Object.assign(item, { status: 'preparing', scheduled_at: null, attempt_id: command.id, stage_at: nowIso(this.clock()) });
      return structuredClone(item);
    });
    this.active.add(String(draft.id));
    try {
      return await this.publishAttempt(draft, attempt, retry);
    } finally {
      this.active.delete(String(draft.id));
    }
  }

  private async publishAttempt(draft: Json, attempt: string, retry: boolean): Promise<string> {
    const media = await this.getMedia();
    await this.step('Checking the post is ready…');
    // Check everything and read the file before entering the potentially ambiguous API phase.
    const ready = await this.checkReady(media, draft);
    const at = nowIso(this.clock());
    await this.store.change((state: Json) => {
      const item = findDraft(state, draft.id);
      if (ready.ready) { addHistory(item, at, 'checks_passed', 'Checks passed: ready to post.', { attempt_id: attempt }); return; }
      const reason = ready.problems.join(' ');
      Object.assign(item, { status: 'failed', error: reason, error_detail: null });
      addHistory(item, at, 'checks_failed', `Checks failed, nothing was sent: ${reason}`, { attempt_id: attempt });
    });
    if (!ready.ready || !ready.data) throw new UserError(ready.problems.join(' ') || 'This post is not ready.');
    const data: Uint8Array = ready.data;
    const targets = draftTargets(draft);
    let facebookDone = false;
    // A post that was sent before may already be on the page: look first, so it is never posted twice.
    if (retry && targets.includes('facebook')) facebookDone = await this.guardFacebook(media, draft, attempt);
    await this.store.change((state: Json) => {
      const item = findDraft(state, draft.id);
      if (!facebookDone) item.status = 'publishing';
      item.stage_at = nowIso(this.clock());
      item.sent_at = nowIso(this.clock());
      addHistory(item, nowIso(this.clock()), 'sent', `Sent to ${targets.map(n => (n === 'instagram' ? 'Instagram' : 'Facebook')).join(' and ')}.`, { attempt_id: attempt });
    });
    this.log(`[attempt ${attempt}] Publishing draft ${draft.id}.`);
    if (targets.includes('facebook') && !facebookDone) {
      await this.step('Publishing to Facebook…');
      await this.publishFacebook(media, draft, data, targets.includes('instagram'), attempt);
    }
    if (targets.includes('instagram')) {
      // Facebook's result is already saved; an Instagram problem never undoes it.
      const there = retry && draft.type !== 'news' && await this.guardInstagram(media, draft, attempt, !targets.includes('facebook'));
      if (!there) {
        await this.step('Publishing to Instagram…');
        await this.publishInstagram(media, draft, data, !targets.includes('facebook'));
      }
    }
    if (draft.type === 'video') {
      await this.refreshVideos();
      await this.refreshInstagram();
    }
    return draft.id;
  }

  /** Look for an earlier copy on the page. True when found: it is saved as published and must not be posted again. */
  private async guardFacebook(media: StudioMedia, draft: Json, attempt: string): Promise<boolean> {
    await this.step('Looking for an earlier copy on your Facebook page…');
    const since = new Date((parseIso(draft.sent_at)?.date ?? this.clock()).getTime() - 24 * 3600 * 1000);
    let post: { id: string; url: string | null } | null;
    try {
      post = await media.findFacebookPost(draft, since);
    } catch (error) {
      const reason = safeError(error);
      this.log(`[attempt ${attempt}] Could not check the page before posting draft ${draft.id}: ${reason}`);
      await this.store.change((state: Json) => Object.assign(findDraft(state, draft.id), {
        status: 'uncertain', uncertain_at: nowIso(this.clock()),
        error: 'Could not check your Facebook page for an earlier copy, so nothing was posted again. Check the page, then choose what to do.',
        error_detail: reason }));
      throw error;
    }
    if (!post) return false;
    this.log(`[attempt ${attempt}] Draft ${draft.id} is already on Facebook (${post.id}); not posting again.`);
    await this.store.change((state: Json) => { Object.assign(findDraft(state, draft.id), { status: 'uncertain', uncertain_at: nowIso(this.clock()) }); });
    await this.confirmFacebook(draft, post, false);
    return true;
  }

  /** Same for Instagram. True when the post is already there (saved as published). */
  private async guardInstagram(media: StudioMedia, draft: Json, attempt: string, alone: boolean): Promise<boolean> {
    const { state } = await this.store.read();
    if (findDraft(state, draft.id).instagram?.status === 'published') return true;
    await this.step('Looking for an earlier copy on your Instagram account…');
    const since = new Date((parseIso(draft.sent_at)?.date ?? this.clock()).getTime() - 24 * 3600 * 1000);
    let post: { id: string; url: string | null } | null;
    try {
      post = await media.findInstagramPost(draft, since);
    } catch (error) {
      const reason = safeError(error);
      this.log(`[attempt ${attempt}] Could not check Instagram before posting draft ${draft.id}: ${reason}`);
      const text = `Could not check Instagram for an earlier copy, so nothing was posted again.${IG_UNCERTAIN}`;
      await this.store.change((s: Json) => {
        const item = findDraft(s, draft.id);
        item.instagram = { status: 'uncertain', error: text };
        if (alone) Object.assign(item, { status: 'uncertain', error: text });
      });
      throw error;
    }
    if (!post) return false;
    this.log(`[attempt ${attempt}] Draft ${draft.id} is already on Instagram (${post.id}); not posting again.`);
    await this.saveFoundInstagram(draft.id, post, alone);
    return true;
  }

  private async saveFoundInstagram(draftId: unknown, post: { id: string; url: string | null }, alone: boolean): Promise<void> {
    await this.store.change((state: Json) => {
      const item = findDraft(state, draftId);
      if (item.status === 'discarded') return;
      item.instagram = { ...(item.instagram ?? {}), status: 'published', id: post.id, url: post.url, error: null, reason: null,
        confirmed_at: nowIso(this.clock()), link_pending: false };
      delete item.instagram.media_token;
      addHistory(item, nowIso(this.clock()), 'confirmed', 'Found on Instagram: confirmed live.', { network: 'instagram', url: post.url });
      if (!alone) return;
      Object.assign(item, { status: 'published', published_at: nowIso(this.clock()), error: null, error_detail: null });
      markPosted(state, item);
    });
  }

  /**
   * Find posts cut off by a restart: left in preparing or publishing (or Instagram publishing) for a few minutes
   * with no publish running here. Each is looked for on the page: found means published, otherwise uncertain.
   * Never throws. Returns how many drafts it moved on.
   */
  async recoverStuck(now: Date = this.clock()): Promise<number> {
    let fixed = 0;
    try {
      const { state } = await this.store.read();
      const old = (value: unknown): boolean => {
        const at = parseIso(value)?.date;
        return !at || +now - +at > STUCK_PUBLISH_AFTER;
      };
      for (const draft of state.drafts as Json[]) {
        if (this.active.has(String(draft.id))) continue;
        const inFlight = ['preparing', 'publishing'].includes(draft.status) && old(draft.stage_at);
        const igStuck = !inFlight && draft.instagram?.status === 'publishing' && old(draft.instagram.publishing_since);
        if (!inFlight && !igStuck) continue;
        try {
          await this.recoverDraft(draft, inFlight ? 'draft' : 'instagram');
          fixed++;
        } catch (error) {
          this.log(`Recovery of draft ${draft.id} skipped (${errorName(error)}).`);
        }
      }
    } catch (error) {
      this.log(`Recovery check skipped (${errorName(error)}).`);
    }
    return fixed;
  }

  private async recoverDraft(draft: Json, part: 'draft' | 'instagram'): Promise<void> {
    const attempt = String(draft.attempt_id ?? '');
    const reason = RESTART_REASON;
    const targets = draftTargets(draft);
    const media = await this.getMedia();
    const since = new Date((parseIso(draft.stage_at)?.date ?? this.clock()).getTime() - 24 * 3600 * 1000);
    this.log(`[attempt ${attempt}] Draft ${draft.id} was left ${part === 'draft' ? draft.status : 'publishing on Instagram'}: looking for it on the page.`);
    let detail: string | null = null;
    if (part === 'draft' && targets.includes('facebook')) {
      let post: { id: string; url: string | null } | null = null;
      try { post = await media.findFacebookPost(draft, since); } catch (error) { detail = safeError(error); }
      await this.store.change((state: Json) => {
        const item = findDraft(state, draft.id);
        if (!['preparing', 'publishing'].includes(item.status)) return;
        Object.assign(item, { status: 'uncertain', uncertain_at: nowIso(this.clock()), error: reason, error_detail: detail });
        if (targets.includes('instagram')) item.instagram = { status: 'skipped', reason: 'facebook_uncertain' };
      });
      if (post) {
        this.log(`[attempt ${attempt}] Draft ${draft.id} was found on Facebook (${post.id}): marked published.`);
        await this.confirmFacebook(draft, post);
      } else {
        this.log(`[attempt ${attempt}] Draft ${draft.id} was not found on Facebook: marked uncertain.`);
      }
      return;
    }
    // Instagram only, or Instagram stuck while publishing.
    const alone = !targets.includes('facebook');
    let post: { id: string; url: string | null } | null = null;
    try { post = await media.findInstagramPost(draft, since); } catch (error) { detail = safeError(error); }
    if (post) {
      await this.saveFoundInstagram(draft.id, post, alone);
      this.log(`[attempt ${attempt}] Draft ${draft.id} was found on Instagram (${post.id}): marked published.`);
      return;
    }
    const text = `${reason}${IG_UNCERTAIN}`;
    await this.store.change((state: Json) => {
      const item = findDraft(state, draft.id);
      if (item.status === 'discarded') return;
      if (part === 'draft' && !['preparing', 'publishing'].includes(item.status)) return;
      item.instagram = { ...(item.instagram ?? {}), status: 'uncertain', error: text };
      if (alone) Object.assign(item, { status: 'uncertain', uncertain_at: nowIso(this.clock()), error: text, error_detail: detail });
    });
    this.log(`[attempt ${attempt}] Draft ${draft.id} was not found on Instagram: marked uncertain.`);
  }

  private async publishFacebook(media: StudioMedia, draft: Json, data: Uint8Array, instagramNext: boolean, attempt = ''): Promise<void> {
    let result: Json;
    try {
      result = await media.publish(draft, data);
      if (!result.id) throw new Error('Facebook did not return a post ID.');
    } catch (error) {
      // An error answer from Facebook (a 4xx) means the post was not made: safe to try again.
      const refused = error instanceof WorkflowError && error.status !== undefined
        && error.status >= 400 && error.status < 500 && error.status !== 408;
      const reason = safeError(error);
      this.log(`[attempt ${attempt || draft.attempt_id}] Facebook publish for draft ${draft.id} ${refused ? 'was refused' : 'is unconfirmed'}: ${reason}`);
      if (refused) {
        await this.store.change((state: Json) => {
          const item = Object.assign(findDraft(state, draft.id), { status: 'failed', error: reason });
          addHistory(item, nowIso(this.clock()), 'facebook_answer', `Facebook refused the post: ${reason}`, { attempt_id: attempt || draft.attempt_id, network: 'facebook' });
        });
      } else {
        const extra = instagramNext ? { instagram: { status: 'skipped', reason: 'facebook_uncertain' } } : {};
        await this.store.change((state: Json) => {
          const item = Object.assign(findDraft(state, draft.id), {
            status: 'uncertain',
            uncertain_at: nowIso(this.clock()),
            error: UNCERTAIN_FB,
            error_detail: reason,
            ...extra });
          addHistory(item, nowIso(this.clock()), 'facebook_answer', `Facebook did not answer clearly: ${reason}`, { attempt_id: attempt || draft.attempt_id, network: 'facebook' });
        });
      }
      throw error;
    }
    // Include the receipt in the log even if the state API later fails.
    this.log(`[attempt ${attempt || draft.attempt_id}] Facebook receipt for draft ${draft.id}: ${JSON.stringify(result)}`);
    const isVideo = draft.type === 'video';
    // Photos answer with a photo id and the page post id; the post id is what can be read back.
    const id = String(isVideo ? result.id : result.post_id || result.id);
    // Save the id first, then read the post back: only then is it confirmed and its real link known.
    await this.store.change((state: Json) => {
      const item = findDraft(state, draft.id);
      Object.assign(item, { status: isVideo ? 'processing' : 'published', published_at: nowIso(this.clock()),
        facebook_id: id, facebook_url: null, facebook_confirmed_at: null, facebook_link_pending: !isVideo,
        ...(isVideo ? { processing_since: nowIso(this.clock()) } : {}) });
      addHistory(item, nowIso(this.clock()), 'facebook_answer', `Facebook accepted the post (id ${id}).`, { attempt_id: attempt || draft.attempt_id, network: 'facebook' });
      markPosted(state, item);
    });
    if (!isVideo) await this.confirmFacebookLink(draft.id);
  }

  /** Read one published Facebook post back and save its real link and time. A failed read-back leaves it pending. */
  private async confirmFacebookLink(draftId: unknown): Promise<boolean> {
    const { state } = await this.store.read();
    const draft = findDraft(state, draftId);
    try {
      const read = await (await this.getMedia()).readFacebookPost(draft);
      const created = parseIso(read.createdAt)?.date;
      await this.store.change((current: Json) => {
        const item = findDraft(current, draftId);
        Object.assign(item, { facebook_url: read.url, facebook_confirmed_at: nowIso(this.clock()), facebook_link_pending: false,
          ...(created ? { published_at: nowIso(created) } : {}) });
        addHistory(item, nowIso(this.clock()), 'confirmed', 'Confirmed live on Facebook.', { network: 'facebook', url: read.url });
      });
      return true;
    } catch (error) {
      this.log(`Facebook read-back for draft ${draftId} is pending: ${safeError(error)}`);
      return false;
    }
  }

  /** Try again, for up to 24 hours, to read back posts that are live but whose real link is not saved yet. Never throws. */
  async confirmPending(now: Date = this.clock()): Promise<void> {
    try {
      const { state } = await this.store.read();
      for (const draft of state.drafts as Json[]) {
        const since = parseIso(draft.published_at)?.date;
        const expired = !since || +now - +since > LINK_WAIT;
        if (draft.facebook_link_pending && draft.facebook_id && ['published', 'processing'].includes(draft.status)) {
          if (expired) await this.store.change((s: Json) => { findDraft(s, draft.id).facebook_link_pending = false; });
          else await this.confirmFacebookLink(draft.id);
        }
        const ig = draft.instagram;
        if (ig?.link_pending && ig.id && ig.status === 'published') {
          if (expired) { await this.store.change((s: Json) => { const i = findDraft(s, draft.id); if (i.instagram) i.instagram.link_pending = false; }); continue; }
          try {
            const read = await (await this.getMedia()).readInstagramPost(ig.id);
            await this.store.change((s: Json) => {
              const i = findDraft(s, draft.id);
              if (i.instagram) Object.assign(i.instagram, { url: read.url, confirmed_at: nowIso(this.clock()), link_pending: false });
              addHistory(i, nowIso(this.clock()), 'confirmed', 'Confirmed live on Instagram.', { network: 'instagram', url: read.url });
            });
          } catch (error) {
            this.log(`Instagram read-back for draft ${draft.id} is pending: ${safeError(error)}`);
          }
        }
      }
    } catch (error) {
      this.log(`Link confirmation skipped (${errorName(error)}).`);
    }
  }

  private async uncertainFacebookDraft(draftId: unknown): Promise<Json> {
    const { state } = await this.store.read();
    const draft = findDraft(state, draftId);
    if (draft.status !== 'uncertain' || !draftTargets(draft).includes('facebook'))
      throw new UserError('This post is not waiting for a Facebook check.');
    return draft;
  }

  /** The owner (or the page check) says the post is on Facebook: mark it published, then let Instagram go ahead. */
  private async confirmFacebook(draft: Json, found: { id: string | null; url: string | null }, andInstagram = true): Promise<void> {
    await this.store.change((state: Json) => {
      const item = findDraft(state, draft.id);
      if (item.status !== 'uncertain') throw new UserError('This post is not waiting for a Facebook check.');
      Object.assign(item, { status: item.type === 'video' ? 'processing' : 'published', published_at: nowIso(this.clock()),
        facebook_id: found.id, facebook_url: found.url, facebook_confirmed_at: nowIso(this.clock()), facebook_link_pending: false, error: null, error_detail: null,
        ...(item.type === 'video' ? { processing_since: nowIso(this.clock()) } : {}) });
      addHistory(item, nowIso(this.clock()), 'confirmed', 'Found on Facebook: confirmed live.', { network: 'facebook', url: found.url });
      markPosted(state, item);
    });
    if (!andInstagram) return;
    const { state } = await this.store.read();
    const item = findDraft(state, draft.id);
    if (item.instagram?.status === 'skipped' && item.instagram.reason === 'facebook_uncertain' && draftTargets(item).includes('instagram')) {
      const media = await this.getMedia();
      await this.step('Publishing to Instagram…');
      const data = await media.download(item);
      await this.publishInstagram(media, item, data, false);
    }
  }

  private async checkFacebook(command: Json): Promise<unknown> {
    const draft = await this.uncertainFacebookDraft(command.draft_id);
    await this.step('Looking for the post on your Facebook page…');
    const media = await this.getMedia();
    const at = parseIso(draft.uncertain_at)?.date ?? this.clock();
    const post = await media.findFacebookPost(draft, new Date(at.getTime() - 24 * 3600 * 1000));
    if (!post) {
      await this.store.change((state: Json) => {
        findDraft(state, draft.id).error = 'We looked at your recent Facebook posts and did not find this one. You can try again.';
      });
      return { found: false };
    }
    await this.confirmFacebook(draft, post);
    return { found: true, url: post.url };
  }

  private async markFacebookPublished(command: Json): Promise<unknown> {
    const draft = await this.uncertainFacebookDraft(command.draft_id);
    let url: string | null = null;
    if (typeof command.url === 'string' && command.url.trim()) {
      try {
        const parsed = new URL(command.url.trim());
        if (parsed.protocol !== 'https:' || !/^(www\.|m\.)?(facebook\.com|fb\.com|fb\.watch)$/.test(parsed.hostname)) throw new Error('host');
        url = parsed.href;
      } catch {
        throw new UserError('Paste the link of the post from facebook.com, or leave it empty.');
      }
    }
    await this.confirmFacebook(draft, { id: null, url });
    await this.note(draft.id, 'owner', 'You marked the post as published on Facebook.', { network: 'facebook', url });
    return null;
  }

  private async retryFacebook(command: Json): Promise<unknown> {
    const draft = await this.uncertainFacebookDraft(command.draft_id);
    // Look first: if the post is already on the page, do not offer a second one.
    const at = parseIso(draft.uncertain_at)?.date ?? this.clock();
    const post = await (await this.getMedia()).findFacebookPost(draft, new Date(at.getTime() - 24 * 3600 * 1000));
    if (post) {
      this.log(`[attempt ${draft.attempt_id ?? ''}] Retry of draft ${draft.id}: it is already on Facebook (${post.id}); not posting again.`);
      await this.confirmFacebook(draft, post);
      return { found: true, url: post.url };
    }
    await this.store.change((state: Json) => {
      const item = findDraft(state, draft.id);
      if (item.status !== 'uncertain') throw new UserError('This post is not waiting for a Facebook check.');
      item.status = 'draft';
      item.error = null;
      item.error_detail = null;
      item.scheduled_at = null;
      if (item.instagram?.reason === 'facebook_uncertain') delete item.instagram;
      addHistory(item, nowIso(this.clock()), 'retry', 'You chose to try Facebook again (the post was not found on the page).', { network: 'facebook' });
    });
    return { found: false };
  }

  /**
   * Try one network again and never touch the other. It looks for an earlier copy first, so nothing is posted twice.
   * Instagram needs Facebook to be live, unless the owner asks to post to Instagram alone.
   */
  private async retryNetwork(command: Json): Promise<unknown> {
    const network = command.network;
    const { state } = await this.store.read();
    const found = findDraft(state, command.draft_id);
    const states = networkStates(found as Draft);
    const mine = states.find(item => item.network === network);
    const other = states.find(item => item.network !== network);
    if (!mine) throw new UserError(`This post does not go to ${network === 'instagram' ? 'Instagram' : 'Facebook'}.`);
    if (!['failed', 'not_confirmed', 'skipped'].includes(mine.state))
      throw new UserError(`${network === 'instagram' ? 'Instagram' : 'Facebook'} does not need another try.`);
    const otherLive = other !== undefined && ['live', 'processing'].includes(other.state);
    const attempt = String(command.id ?? '');
    if (network === 'instagram') {
      if (found.type === 'news') throw new UserError("Link posts can't go to Instagram.");
      if (other && !otherLive && command.alone !== true)
        throw new UserError('Facebook is not live yet. Sort Facebook first, or post to Instagram alone.');
    } else if (!otherLive) {
      throw new UserError('Instagram is not live, so use Publish to post again.');
    }
    this.active.add(String(found.id));
    try {
      const draft: Json = await this.store.change((s: Json) => {
        const item = findDraft(s, found.id);
        item.attempt_id = attempt;
        item.sent_at = item.sent_at ?? nowIso(this.clock());
        addHistory(item, nowIso(this.clock()), 'retry', `Trying ${network === 'instagram' ? 'Instagram' : 'Facebook'} again.`, { attempt_id: attempt, network: network as Network });
        return structuredClone(item);
      });
      const media = await this.getMedia();
      await this.step('Checking the photo or video…');
      const data = await media.download(draft);
      this.log(`[attempt ${attempt}] Retrying ${String(network)} only for draft ${draft.id}.`);
      if (network === 'instagram') {
        await this.step('Looking for an earlier copy on your Instagram account…');
        const there = await this.guardInstagram(media, draft, attempt, false);
        if (!there) {
          await this.step('Publishing to Instagram…');
          await this.publishInstagram(media, draft, data, false);
        }
        if (draft.type === 'video') await this.refreshInstagram();
      } else {
        const there = await this.guardFacebook(media, draft, attempt);
        if (!there) {
          await this.step('Publishing to Facebook…');
          await this.publishFacebook(media, draft, data, false, attempt);
        }
        await this.store.change((s: Json) => Object.assign(findDraft(s, draft.id), { error: null, error_detail: null, uncertain_at: null }));
        if (draft.type === 'video') await this.refreshVideos();
      }
      return { network };
    } finally {
      this.active.delete(String(found.id));
    }
  }

  private async publishInstagram(media: StudioMedia, draft: Json, data: Uint8Array, alone: boolean): Promise<void> {
    let failure: unknown = null;
    let result: Json;
    if (draft.type === 'news') {
      result = { status: 'skipped', reason: 'link' };
    } else {
      try {
        result = await media.publishInstagram(draft, data);
      } catch (error) {
        failure = error;
        const uncertain = (error as Json)?.uncertain === true;
        result = { status: uncertain ? 'uncertain' : 'failed', error: safeError(error) + (uncertain ? IG_UNCERTAIN : '') };
      }
    }
    this.log(`[attempt ${draft.attempt_id ?? ''}] Instagram result for draft ${draft.id}: ${result.status} ${result.id || ''}`);
    const record: Json = {};
    for (const key of ['status', 'container_id', 'id', 'url', 'error', 'reason']) record[key] = result[key] ?? null;
    if (result.confirmed_at) record.confirmed_at = result.confirmed_at;
    if (result.link_pending) record.link_pending = true;
    if (result.media_token) record.media_token = result.media_token;
    if (record.status === 'processing') record.processing_since = nowIso(this.clock());
    await this.store.change((state: Json) => {
      const item = findDraft(state, draft.id);
      item.instagram = record;
      if (record.status !== 'skipped') {
        const text = record.status === 'published' ? `Instagram accepted the post (id ${record.id}).`
          : record.status === 'processing' ? 'Instagram accepted the video and is processing it.'
          : `Instagram ${record.status === 'uncertain' ? 'did not answer clearly' : 'refused the post'}: ${record.error}`;
        addHistory(item, nowIso(this.clock()), 'instagram_answer', text, { attempt_id: draft.attempt_id, network: 'instagram' });
        if (record.status === 'published' && record.confirmed_at)
          addHistory(item, nowIso(this.clock()), 'confirmed', 'Confirmed live on Instagram.', { network: 'instagram', url: record.url });
      }
      if (!alone) return; // Facebook already set the post's status; this is only a warning.
      if (record.status === 'published' || record.status === 'processing') {
        Object.assign(item, { status: record.status, published_at: nowIso(this.clock()) });
        markPosted(state, item);
      } else {
        Object.assign(item, { status: record.status, error: record.error });
      }
    });
    if (alone && failure !== null) throw failure;
  }

  private async saveInstagramCheck(draftId: unknown, error: string | null): Promise<void> {
    await this.store.change((current: Json) => {
      const item = findDraft(current, draftId);
      if (item.instagram?.status !== 'processing') return;
      item.instagram.check_error = error;
      item.instagram.checked_at = nowIso(this.clock());
    });
  }

  /** Publish Reels Instagram has finished processing. Checked on every run. */
  async refreshInstagram(only?: string): Promise<void> {
    const { state } = await this.store.read();
    for (const draft of (state.drafts as Json[]).filter(d => d.instagram?.status === 'processing' && (only === undefined || d.id === only))) {
      const record = draft.instagram;
      const media = await this.getMedia();
      let status: string;
      try {
        status = await media.instagramStatus(record.container_id);
      } catch (error) {
        await this.saveInstagramCheck(draft.id, safeError(error)); // Saved so the owner can see it; a later run checks again.
        continue;
      }
      await this.saveInstagramCheck(draft.id, null);
      if (status === 'IN_PROGRESS') continue;
      let update: Json;
      if (status === 'FINISHED') {
        const claimed = await this.store.change((current: Json) => {
          const item = findDraft(current, draft.id);
          if (item.instagram?.status !== 'processing') return false;
          item.instagram.status = 'publishing'; item.instagram.publishing_since = nowIso(this.clock()); // Stays so if the result is lost: never retried.
          return true;
        });
        if (!claimed) continue;
        // Marked as running here, so a discard asked now is refused until the Reel is published.
        const alreadyActive = this.active.has(String(draft.id));
        this.active.add(String(draft.id));
        try {
          update = { status: 'published', error: null, ...(await media.finishInstagram(record.container_id)) };
        } catch (error) {
          update = { status: 'uncertain', error: safeError(error) + IG_UNCERTAIN };
        } finally {
          if (!alreadyActive) this.active.delete(String(draft.id));
        }
      } else {
        update = { status: 'uncertain', error: `Instagram reported the Reel as ${status.toLowerCase()} instead of ready to publish.${IG_UNCERTAIN}` };
      }
      if (record.media_token) await media.removeMedia(record.media_token);
      await this.store.change((current: Json) => {
        const item = findDraft(current, draft.id);
        Object.assign(item.instagram, update);
        delete item.instagram.media_token;
        addHistory(item, nowIso(this.clock()), 'instagram_answer', update.status === 'published'
          ? `Instagram finished processing and published the video${update.id ? ` (id ${update.id})` : ''}.`
          : `Instagram: ${update.error}`, { network: 'instagram', url: update.url });
        if (!draftTargets(item).includes('facebook')) {
          item.status = update.status;
          if (update.status === 'uncertain') item.error = update.error;
        }
      });
    }
  }

  /** Save likes, comments and insights for Instagram posts of the last 30 days. Never throws: a stats problem must not stop publishing. */
  async refreshInstagramStats(force = false, now: Date = this.clock()): Promise<void> {
    try {
      const { state } = await this.store.read();
      for (const draft of state.drafts as Json[]) {
        const record = draft.instagram ?? {};
        if (record.status !== 'published' || !record.id) continue;
        const published = parseIso(draft.published_at);
        if (!published) continue;
        if (+now - +published.date > STATS_WINDOW) continue;
        const old = record.stats ?? {};
        const fetched = old.fetched_at ? parseIso(old.fetched_at) : null;
        if (!force && fetched && +now - +fetched.date < STATS_EVERY) continue;
        let stats: Json;
        try {
          stats = { ...(await (await this.getMedia()).instagramStats(record.id)) };
        } catch (error) {
          const partial = (error as Json)?.partial;
          if (!partial) {
            this.log(`Instagram stats for draft ${draft.id} failed (${errorName(error)}).`);
            continue;
          }
          stats = { ...partial, missing_permission: true };
        }
        stats.fetched_at = nowIso(now);
        await this.store.change((current: Json) => {
          const item = (current.drafts as Json[]).find(d => d.id === draft.id);
          if (item?.instagram) item.instagram.stats = stats;
        });
      }
    } catch (error) {
      this.log(`Instagram stats skipped (${errorName(error)}).`);
    }
  }

  async refreshVideos(): Promise<void> {
    const { state } = await this.store.read();
    for (const draft of (state.drafts as Json[]).filter(d => d.status === 'processing' && d.facebook_id)) {
      try {
        await this.checkVideo(draft);
      } catch {
        // checkVideo saved the error on the draft. A later check asks again.
      }
    }
  }

  /** Ask Facebook about one processing video and save the answer. A failed question is saved on the draft, then thrown. */
  private async checkVideo(draft: Json): Promise<{ state: 'published' | 'error' | 'processing' }> {
    let result: Json;
    try {
      result = await (await this.getMedia()).videoStatus(draft.facebook_id);
    } catch (error) {
      const text = safeError(error);
      await this.store.change((current: Json) => {
        const item = findDraft(current, draft.id);
        Object.assign(item, { processing_error: text, processing_checked_at: nowIso(this.clock()) });
      });
      throw error;
    }
    const status = result.status ?? {};
    const published = status.publishing_phase?.publish_status === 'published';
    const failed = status.video_status === 'error';
    await this.store.change((current: Json) => {
      const item = findDraft(current, draft.id);
      if (item.status !== 'processing') return;
      Object.assign(item, { processing_error: null, processing_checked_at: nowIso(this.clock()) });
      if (published) { item.status = 'published'; if (result.permalink_url) item.facebook_confirmed_at = nowIso(this.clock()); else item.facebook_link_pending = true; }
      else if (failed) Object.assign(item, { status: 'uncertain',
        error: 'Facebook reported a video processing error. Inspect the Facebook video before retrying.' });
      if (result.permalink_url) {
        const link: string = result.permalink_url;
        item.facebook_url = link.startsWith('https://www.facebook.com/') ? link : `https://www.facebook.com/${link.replace(/^\/+/, '')}`;
        if (published) item.facebook_link_pending = false;
      }
    });
    return { state: published ? 'published' : failed ? 'error' : 'processing' };
  }

  /** The draft and network a stuck-video command is about; throws a clear message when it is not processing. */
  private async processingDraft(command: Json): Promise<{ draft: Json; network: 'facebook' | 'instagram' }> {
    const { state } = await this.store.read();
    const draft = findDraft(state, command.draft_id);
    const network = command.network === 'instagram' ? 'instagram' : 'facebook';
    const ok = network === 'instagram'
      ? draft.instagram?.status === 'processing'
      : draft.status === 'processing' && Boolean(draft.facebook_id) && draftTargets(draft).includes('facebook');
    if (!ok) throw new UserError(`This video is no longer processing on ${network === 'instagram' ? 'Instagram' : 'Facebook'}.`);
    return { draft, network };
  }

  private async checkProcessing(command: Json): Promise<unknown> {
    const { draft, network } = await this.processingDraft(command);
    if (network === 'facebook') {
      await this.step('Asking Facebook about the video…');
      try {
        return await this.checkVideo(draft);
      } catch (error) {
        throw new UserError(`Facebook did not answer: ${safeError(error)}`);
      }
    }
    await this.step('Asking Instagram about the video…');
    await this.refreshInstagram(String(draft.id));
    const { state } = await this.store.read();
    const ig = findDraft(state, draft.id).instagram ?? {};
    if (ig.status === 'processing' && ig.check_error) throw new UserError(`Instagram did not answer: ${ig.check_error}`);
    return { state: ig.status };
  }

  private async markProcessingLive(command: Json): Promise<unknown> {
    const { draft, network } = await this.processingDraft(command);
    let url: string | null = null;
    if (typeof command.url === 'string' && command.url.trim()) {
      const hosts = network === 'instagram' ? /^(www\.)?instagram\.com$/ : /^(www\.|m\.)?(facebook\.com|fb\.com|fb\.watch)$/;
      try {
        const parsed = new URL(command.url.trim());
        if (parsed.protocol !== 'https:' || !hosts.test(parsed.hostname)) throw new Error('host');
        url = parsed.href;
      } catch {
        throw new UserError(network === 'instagram' ? 'Paste the link of the post from instagram.com, or leave it empty.'
          : 'Paste the link of the post from facebook.com, or leave it empty.');
      }
    }
    let token: string | null = null;
    await this.store.change((state: Json) => {
      const item = findDraft(state, draft.id);
      if (network === 'facebook') {
        if (item.status !== 'processing') throw new UserError('This video is no longer processing on Facebook.');
        Object.assign(item, { status: 'published', processing_error: null, facebook_link_pending: false, facebook_confirmed_at: nowIso(this.clock()), ...(url ? { facebook_url: url } : {}) });
        addHistory(item, nowIso(this.clock()), 'owner', 'You marked the video as live on Facebook.', { network: 'facebook', url });
      } else {
        if (item.instagram?.status !== 'processing') throw new UserError('This video is no longer processing on Instagram.');
        token = item.instagram.media_token ?? null;
        Object.assign(item.instagram, { status: 'published', error: null, check_error: null, link_pending: false, confirmed_at: nowIso(this.clock()), ...(url ? { url } : {}) });
        delete item.instagram.media_token;
        addHistory(item, nowIso(this.clock()), 'owner', 'You marked the video as live on Instagram.', { network: 'instagram', url });
        if (!draftTargets(item).includes('facebook')) item.status = 'published';
      }
    });
    if (token) await (await this.getMedia()).removeMedia(token);
    return null;
  }

  private async markProcessingFailed(command: Json): Promise<unknown> {
    const { draft, network } = await this.processingDraft(command);
    let token: string | null = null;
    await this.store.change((state: Json) => {
      const item = findDraft(state, draft.id);
      if (network === 'facebook') {
        if (item.status !== 'processing') throw new UserError('This video is no longer processing on Facebook.');
        Object.assign(item, { status: 'failed', processing_error: null, error: 'You marked this video as failed: Facebook never finished processing it.' });
        addHistory(item, nowIso(this.clock()), 'owner', 'You marked the video as failed on Facebook.', { network: 'facebook' });
      } else {
        if (item.instagram?.status !== 'processing') throw new UserError('This video is no longer processing on Instagram.');
        token = item.instagram.media_token ?? null;
        // Never published later: only a 'processing' record is ever finished.
        Object.assign(item.instagram, { status: 'failed', check_error: null,
          error: 'You marked this video as failed: Instagram never finished processing it. If the Reel appears on Instagram later, remove it by hand.' });
        delete item.instagram.media_token;
        addHistory(item, nowIso(this.clock()), 'owner', 'You marked the video as failed on Instagram.', { network: 'instagram' });
        if (!draftTargets(item).includes('facebook')) Object.assign(item, { status: 'failed', error: item.instagram.error });
      }
    });
    if (token) await (await this.getMedia()).removeMedia(token);
    return null;
  }

  async execute(command: Json): Promise<unknown> {
    const action = command.action;
    if (action === 'refresh_models') {
      const catalog = await this.models.fetch();
      await this.store.change((state: Json) => { state.model_catalog = catalog; });
      return null;
    }
    if (action === 'test_openai') {
      const result = await this.models.test();
      await this.store.change((state: Json) => { state.openai_test = result; });
      return null;
    }
    if (action === 'save_studio') {
      const name = String(command.name).trim(), timezone = String(command.timezone);
      await this.store.change((state: Json) => { state.studio_settings = { name, timezone }; });
      return null;
    }
    if (action === 'save_alert_settings') {
      const settings = alertSettingsOf(command.alert_settings);
      await this.store.change((state: Json) => { state.alert_settings = settings; });
      return null;
    }
    if (action === 'set_pause_all') {
      await this.store.change((state: Json) => { state.publishing_paused = command.paused === true; });
      return null;
    }
    if (action === 'save_model') {
      await saveModel(this.store, command, this.models);
      return null;
    }
    if (action === 'run_due') {
      // The same eligibility checks and reservations as the scheduled check.
      // The request receipt tracks completion; posting results stay on drafts.
      await this.step('Checking what is due…');
      await this.tick();
      return null;
    }
    if (action === 'recover_missed') return this.recoverMissed(command);
    if (action === 'save_prompt') {
      const { type: kind, prompt } = command;
      if (!(PROMPT_TYPES as readonly unknown[]).includes(kind)) throw new UserError('Unknown post type.');
      if (typeof prompt !== 'string' || pyLen(pyStrip(prompt)) < 1 || pyLen(pyStrip(prompt)) > 8000)
        throw new UserError('The prompt must contain 1–8,000 characters.');
      await this.store.change((state: Json) => {
        const revisions: Json = (state.prompt_revisions ??= {});
        if (!isInt(command.revision) || command.revision !== (revisions[kind] ?? 0))
          throw new UserError('This prompt changed in another session. Discard your changes to load the saved prompt before editing again.');
        (state.prompts ??= {})[kind] = pyStrip(prompt);
        revisions[kind] = (revisions[kind] ?? 0) + 1;
        if ((POST_TYPES as readonly unknown[]).includes(kind)) syncFormatPrompt(state as any, kind, pyStrip(prompt));
      });
      return null;
    }
    if (action === 'generate') {
      return this.generate(command.type, command.id, {
        scheduleId: command.schedule_id, captionStyle: has(command, 'caption_style') ? command.caption_style : 'default',
        targets: command.targets, sourceId: command.source_id, postTypeId: command.post_type_id });
    }
    if (action === 'generate_upload') {
      validateId(command.upload_id);
      return this.generate(command.type, command.id, {
        uploadId: command.upload_id, description: command.description,
        captionStyle: has(command, 'caption_style') ? command.caption_style : 'default',
        targets: command.targets, postTypeId: command.post_type_id });
    }
    if (action === 'create_upload_draft') return this.createUploadDraft(command);
    if (action === 'regenerate_caption') return this.regenerateCaption(command);
    if (action === 'replace_media') return this.replaceMedia(command);
    if (action === 'publish') return this.publish(command);
    if (action === 'check_ready') return this.checkReadyCommand(command);
    if (action === 'check_facebook') return this.checkFacebook(command);
    if (action === 'mark_published') return this.markFacebookPublished(command);
    if (action === 'retry_facebook') return this.retryFacebook(command);
    if (action === 'retry_network') return this.retryNetwork(command);
    if (action === 'check_processing') return this.checkProcessing(command);
    if (action === 'mark_live') return this.markProcessingLive(command);
    if (action === 'mark_processing_failed') return this.markProcessingFailed(command);
    if (action === 'save_draft' || action === 'schedule_draft' || action === 'cancel_draft') {
      const date = action === 'schedule_draft' ? parseFuture(command.scheduled_at, this.clock()) : null;
      return this.store.change((state: Json) => {
        const draft = editDraft(state, command, action !== 'cancel_draft');
        if (action === 'schedule_draft') {
          Object.assign(draft, { status: 'scheduled', scheduled_at: date });
          addHistory(draft, nowIso(this.clock()), 'scheduled', `Scheduled for ${String(date)}.`);
        } else if (action === 'cancel_draft') addHistory(draft, nowIso(this.clock()), 'unscheduled', 'Schedule cancelled.');
        if (action !== 'schedule_draft' && (action === 'cancel_draft' || draft.status === 'failed')) Object.assign(draft, { status: 'draft', scheduled_at: null });
        return draft.id;
      });
    }
    if (action === 'delete_draft') {
      await this.store.change((state: Json) => {
        Object.assign(editDraft(state, command, false), { status: 'deleted', preview: null, scheduled_at: null });
      });
      return null;
    }
    if (action === 'discard_draft') return this.discardDraft(command);
    if (action === 'discard_missed') return this.discardMissed(command);
    if (action === 'save_schedule') return this.saveSchedule(command);
    if (action === 'save_source') return this.store.change((state: Json) => saveSource(state as any, command));
    if (action === 'save_post_type') return this.store.change((state: Json) => savePostType(state as any, command));
    if (action === 'delete_post_type') {
      await this.store.change((state: Json) => deletePostType(state as any, command));
      return null;
    }
    if (action === 'delete_source') {
      await this.store.change((state: Json) => deleteSource(state as any, command));
      return null;
    }
    if (action === 'toggle_schedule' || action === 'delete_schedule') {
      await this.store.change(async (state: Json) => {
        const item = (state.schedules as Json[]).find(s => s.id === command.schedule_id);
        if (!item) throw new UserError('This schedule no longer exists.');
        await captureMissed(state as any, this.clock(), { onlySchedule: item as any, retiring: true });
        if (action === 'delete_schedule') state.schedules.splice(state.schedules.indexOf(item), 1);
        else Object.assign(item, { enabled: Boolean(command.enabled), starts_at: nowIso(this.clock()) });
      });
      return null;
    }
    if (action === 'check_connection') {
      let config;
      try {
        config = (await this.getMedia()).config;
        if (!config) throw new Error('No settings.');
      } catch {
        throw new UserError(CONNECTION_SETTINGS_ERROR);
      }
      await this.step('Testing the connection…');
      const result = await this.checkConnection(config);
      await this.store.change((state: Json) => { state.connection_check = result; });
      return null;
    }
    if (action === 'refresh') {
      await this.step('Checking publication status and stats…');
      await this.store.change((state: Json) => captureMissed(state as any, this.clock()));
      await this.refreshVideos();
      await this.refreshInstagram();
      await this.confirmPending();
      await this.refreshInstagramStats(true);
      return null;
    }
    if (action === 'refresh_stats') {
      await this.refreshInstagramStats(true);
      return null;
    }
    throw new UserError('Unknown command.');
  }

  /**
   * Remove a post that needs attention from the studio. Nothing is deleted on Facebook or Instagram.
   * All follow-up stops: no status checks, recovery, alerts or Reel publishing. Refused while this process is publishing it.
   */
  private async discardDraft(command: Json): Promise<null> {
    let token: string | null = null;
    await this.store.change((state: Json) => {
      const item = findDraft(state, command.draft_id);
      if (item.status === 'discarded' || item.status === 'deleted') throw new UserError('This post was already removed.');
      if (this.active.has(String(item.id)) || ['preparing', 'publishing'].includes(item.status) && !canDiscard(item, this.clock()))
        throw new UserError('This post is being published right now. Try again in a minute.');
      if (!canDiscard(item, this.clock())) throw new UserError('This post does not need attention. Delete it instead.');
      const was: string = item.status;
      const ig: Json | undefined = item.instagram;
      if (ig) {
        token = ig.media_token ?? null;
        delete ig.media_token;
        // A Reel container that is processing or being published must never be published later.
        if (['processing', 'publishing'].includes(ig.status)) ig.status = 'discarded';
      }
      Object.assign(item, { status: 'discarded', discarded_from: was, discarded_at: nowIso(this.clock()), preview: null, scheduled_at: null });
      addHistory(item, nowIso(this.clock()), 'discarded', `Discarded by the owner (was: ${was}).`);
      for (const missed of (state.missed_runs ?? []) as Json[])
        if (missed.draft_id === item.id || missed.id === item.missed_run_id) Object.assign(missed, { status: 'discarded', discarded_at: nowIso(this.clock()) });
      // Alerts waiting to be sent about this post are dropped.
      if (Array.isArray(state.alert_outbox)) state.alert_outbox = state.alert_outbox.filter((a: Json) => a.draftId !== item.id);
    });
    if (token) await (await this.getMedia()).removeMedia(token);
    return null;
  }

  /** Remove a missed or failed scheduled run that has no post. */
  private async discardMissed(command: Json): Promise<null> {
    await this.store.change((state: Json) => {
      const run = findMissed(state as any, command.missed_id) as Json;
      if (!['missed', 'failed'].includes(run.status)) throw new UserError('This missed run is not available. Refresh Activity and try again.');
      if ((state.drafts as Json[]).some(d => d.id === (run.draft_id || run.id) && d.status !== 'deleted'))
        throw new UserError('This run already has a post. Discard the post instead.');
      Object.assign(run, { status: 'discarded', discarded_at: nowIso(this.clock()) });
      if (Array.isArray(state.alert_outbox)) state.alert_outbox = state.alert_outbox.filter((a: Json) => a.key !== `missed:${run.id}:missed` && a.key !== `missed:${run.id}:failed`);
    });
    return null;
  }

  private async recoverMissed(command: Json): Promise<string> {
    await this.store.change((state: Json) => captureMissed(state as any, this.clock()));
    const { state } = await this.store.read();
    const missed: Json | undefined = command.missed_id
      ? (() => { try { return findMissed(state as any, command.missed_id) as Json; } catch { return undefined; } })()
      : ((state.missed_runs ?? []) as Json[]).find(r => r.schedule_id === command.schedule_id && r.slot === command.slot);
    if (!missed) throw new UserError('This missed run is not available. Refresh Activity and try again.');
    const draftId: string = missed.draft_id || missed.id;
    const draft = (state.drafts as Json[]).find(d => d.id === draftId);
    if (missed.status === 'discarded') throw new UserError('This missed run was discarded.');
    if (draft && ['preparing', 'publishing', 'uncertain', 'deleted', 'discarded'].includes(draft.status))
      throw new UserError('Review the existing post in Activity before recovering this run.');
    if (!draft) await this.generate(missed.type, draftId, { scheduleId: missed.schedule_id });
    await this.store.change((current: Json) => {
      const item = findMissed(current as any, missed.id) as Json;
      const recovered = findDraft(current, draftId);
      Object.assign(item, { status: recovered.status, draft_id: draftId });
      recovered.missed_run_id = missed.id;
    });
    return draftId;
  }

  private async saveSchedule(command: Json): Promise<string> {
    const value: Json = validateSchedule(command.schedule ?? {});
    return this.store.change(async (state: Json) => {
      const scheduleId: string = command.schedule_id || command.id;
      const existing: Json | undefined = (state.schedules as Json[]).find(s => s.id === scheduleId);
      if (value.source_id && (resolveSource(sourceList(state as any), value.type, value.source_id)?.id) !== value.source_id)
        throw new UserError(SOURCE_ERROR);
      // The chosen post type must exist and make posts of the schedule's format.
      if (value.post_type_id && (postTypeList(state as any).find(t => t.id === value.post_type_id)?.format) !== value.type)
        throw new UserError(POST_TYPE_ERROR);
      if (existing) {
        await captureMissed(state as any, this.clock(), { onlySchedule: existing as any, retiring: true });
        // An edit that changes the format without choosing a post type (the Telegram bot)
        // goes back to the first post type of the new format.
        if (!has(value, 'post_type_id') && value.type !== existing.type) delete existing.post_type_id;
        // Edits that do not send the field (e.g. from the Telegram bot) keep the saved instructions.
        const keep = has(command.schedule ?? {}, 'instructions') ? {} : { instructions: existing.instructions ?? '' };
        Object.assign(existing, value, { starts_at: nowIso(this.clock()) }, keep);
      } else {
        if (state.schedules.length >= 12) throw new UserError('A maximum of 12 recurring schedules is supported.');
        state.schedules.push({ id: scheduleId, created_at: nowIso(this.clock()), starts_at: nowIso(this.clock()), ...value });
      }
      return scheduleId;
    });
  }

  /** Run one command. Its id is saved first, so the same id never runs twice. Failures are saved as safe text. */
  async command(command: Json): Promise<unknown> {
    this.media = null; // Saved keys and the saved model are read again for every command.
    const requestId = command.id ?? '';
    if (typeof requestId !== 'string' || pyLen(requestId) < 8 || pyLen(requestId) > 150)
      throw new UserError('A unique request ID is required.');
    const claimed = await this.store.change((state: Json) => {
      if ((state.operations as Json[]).some(op => op.id === requestId)) return false;
      state.operations.unshift({ id: requestId, action: command.action ?? null, status: 'running', created_at: nowIso(this.clock()) });
      state.operations = state.operations.slice(0, 150);
      return true;
    });
    if (!claimed) return undefined;
    const finish = (state: Json, status: string, extra: Json): void => {
      const operation = (state.operations as Json[]).find(op => op.id === requestId);
      if (operation) { delete operation.step; Object.assign(operation, { status, finished_at: nowIso(this.clock()), ...extra }); }
    };
    try {
      const result = (await this.requests.run(requestId, () => this.execute(command))) ?? null;
      await this.store.change((state: Json) => finish(state, 'complete', { result }));
      return result;
    } catch (error) {
      // Avoid saving raw provider responses or addresses that contain credentials.
      const message = safeError(error);
      await this.store.change((state: Json) => finish(state, 'failed', { error: message }));
      this.log(`Operation failed (${errorName(error)}). Provider response omitted to protect credentials.`);
      throw new RunError(message);
    }
  }

  /** The scheduled check: refresh statuses, publish what is due, make due schedules' posts. */
  async tick(now: Date = this.clock()): Promise<void> {
    // Pause all: publish nothing. Schedules keep their own state and resume when this is turned off.
    if ((await this.store.read()).state.publishing_paused) return;
    this.media = null; // Read the saved keys again for every run.
    await this.store.change((s: Json) => { (s.scheduler ??= {}).last_started_at = nowIso(now); });
    await this.store.change((s: Json) => captureMissed(s as any, now));
    await this.refreshVideos();
    await this.refreshInstagram();
    await this.confirmPending(now);
    await this.refreshInstagramStats(false, now);
    const { state } = await this.store.read();
    for (const item of state.drafts as Json[]) {
      const at = item.status === 'scheduled' ? parseIso(item.scheduled_at) : null;
      if (!at || at.date > now) continue;
      try {
        await this.command({ id: `scheduled-${item.id}-${item.revision}`, action: 'publish', draft_id: item.id, revision: item.revision });
      } catch (error) {
        if (error instanceof RunError) continue;
        throw error;
      }
    }
    for (const listed of state.schedules as Json[]) {
      const slot = dueSlot(listed as any, now);
      if (!slot) continue;
      const draftId = await runId(listed.id, slot);
      const reserved: Json | false = await this.store.change((current: Json) => {
        const latest = (current.schedules as Json[]).find(s => s.id === listed.id);
        if (!latest || dueSlot(latest as any, now) !== slot) return false;
        Object.assign(latest, { last_slot: slot, last_run: nowIso(now), last_draft_id: draftId,
          last_status: 'running', last_error: null });
        return structuredClone(latest);
      });
      if (!reserved) continue;
      const schedule = reserved;
      const finishRun = async (current: Json, error: string | null = null): Promise<void> => {
        const draft = (current.drafts as Json[]).find(d => d.id === draftId);
        if (error && !draft) {
          const failed = await remember(current as any, schedule as any, slot, now);
          Object.assign(failed, { status: 'failed', error });
        }
        const latest = (current.schedules as Json[]).find(s => s.id === schedule.id);
        if (!latest || latest.last_slot !== slot) return;
        Object.assign(latest, { last_status: draft ? draft.status : 'failed', last_error: error });
      };
      try {
        const generate: Json = { id: draftId, action: 'generate', type: schedule.type, schedule_id: schedule.id };
        if (schedule.targets?.length) generate.targets = schedule.targets;
        await this.command(generate);
        if (schedule.mode === 'publish')
          await this.command({ id: `publish-${draftId}`, action: 'publish', draft_id: draftId, revision: 1 });
      } catch (error) {
        if (!(error instanceof RunError)) throw error;
        await this.store.change((current: Json) => finishRun(current, error.message));
        continue;
      }
      await this.store.change((current: Json) => finishRun(current));
    }
    await this.store.change((s: Json) => { (s.scheduler ??= {}).last_finished_at = nowIso(this.clock()); });
  }
}

// ---- Uploaded files ----
// Read immutable uploads stored next to state.json. Mirrors studio/uploads.py.

export const CHUNK_SIZE = 2 * 1024 * 1024;
export const LIMITS: Record<string, number> = { image: 10 * 1024 * 1024, video: 50 * 1024 * 1024 };
export const FORMATS: Record<string, readonly [string, readonly string[]]> = {
  'image/jpeg': ['image', ['jpg', 'jpeg']], 'image/png': ['image', ['png']],
  'image/webp': ['image', ['webp']], 'video/mp4': ['video', ['mp4']], 'video/quicktime': ['video', ['mov']],
};
export const ID_PATTERN = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const ID = new RegExp(`^${ID_PATTERN}$`);

/** The stored description of an upload (manifest.json). */
export interface Manifest {
  id: string; name: string; type: 'image' | 'video'; mime: string; size: number; parts: number; sha256: string;
}

/** Where upload files are read from. The disk store of step 3 will provide it. */
export interface UploadStore {
  readFile(path: string, limit: number): Promise<Uint8Array>;
}

/** Decodes a picture to check it (replaces Pillow's verify()). */
export interface ImageChecker {
  info(data: Uint8Array): Promise<unknown>;
}

export function validateId(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new UserError('Choose a valid uploaded file.');
  return value;
}

export function validateDescription(value: unknown): string {
  if (typeof value !== 'string' || pyLen(pyStrip(value)) < 1 || pyLen(pyStrip(value)) > 2000)
    throw new UserError('Describe your image or video in 1–2,000 characters.');
  return pyStrip(value);
}

export function validateManifest(item: unknown, uploadId: unknown): Manifest {
  if (!item || typeof item !== 'object' || Array.isArray(item) || (item as { id?: unknown }).id !== validateId(uploadId))
    throw new UserError('The uploaded file details are invalid. Upload the file again.');
  const { name, type: kind, mime, size } = item as Record<string, unknown>;
  const format = typeof mime === 'string' && Object.hasOwn(FORMATS, mime) ? FORMATS[mime] : null;
  if (!format || format[0] !== kind || typeof name !== 'string' || pyLen(name) < 1 || pyLen(name) > 180
      || /[\x00-\x1f/\\]/.test(name) || !format[1].includes((name.split('.').at(-1) ?? '').toLowerCase()))
    throw new UserError('Use a JPG, PNG, WebP, MP4, or MOV file.');
  if (!isInt(size) || size <= 0 || size > (LIMITS[kind as string] ?? 0)) throw new UserError('Images must be under 10 MB and videos under 50 MB.');
  const { parts, sha256 } = item as Record<string, unknown>;
  if (!isInt(parts) || parts !== Math.ceil(size / CHUNK_SIZE)) throw new UserError('The upload is incomplete. Upload the file again.');
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw new UserError('The uploaded file checksum is invalid.');
  return item as Manifest;
}

export const partPath = (id: string, index: number): string => `uploads/${id}/part-${String(index).padStart(2, '0')}.bin`;
export const manifestPath = (id: string): string => `uploads/${id}/manifest.json`;

export async function readUpload(store: UploadStore, uploadId: string): Promise<[Manifest, Uint8Array]> {
  validateId(uploadId);
  const raw = await store.readFile(manifestPath(uploadId), 8192);
  let parsed: unknown;
  try { parsed = JSON.parse(decoder.decode(raw)); } catch { throw new UserError('The uploaded file details are invalid. Upload the file again.'); }
  const item = validateManifest(parsed, uploadId);
  const data = new Uint8Array(item.size);
  for (let index = 0; index < item.parts; index++) {
    const part = await store.readFile(partPath(uploadId, index), CHUNK_SIZE);
    const expected = Math.min(CHUNK_SIZE, item.size - index * CHUNK_SIZE);
    if (part.length !== expected) throw new UserError('The upload is incomplete. Upload the file again.');
    data.set(part, index * CHUNK_SIZE);
  }
  if (await sha256Hex(data) !== item.sha256) throw new UserError('The uploaded file changed. Upload the original file again.');
  return [item, data];
}

const ascii = (data: Uint8Array, start: number, end: number): string => String.fromCharCode(...data.subarray(start, end));

/** The still-image format of the bytes, or null. Animated PNG and WebP are reported as 'animated'. */
export function imageFormat(data: Uint8Array): string | null {
  const at = (i: number): number => data[i] ?? 0;
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (ascii(data, 0, 8) === '\x89PNG\r\n\x1a\n') {
    // An APNG has an acTL chunk before the first image data.
    for (let i = 8; i + 8 <= data.length;) {
      const length = ((at(i) << 24) >>> 0) + (at(i + 1) << 16) + (at(i + 2) << 8) + at(i + 3);
      const type = ascii(data, i + 4, i + 8);
      if (type === 'acTL') return 'animated';
      if (type === 'IDAT') break;
      i += 12 + length;
    }
    return 'image/png';
  }
  if (ascii(data, 0, 4) === 'RIFF' && ascii(data, 8, 12) === 'WEBP') {
    if (ascii(data, 12, 16) === 'VP8X' && at(20) & 0x02) return 'animated';
    return 'image/webp';
  }
  return null;
}

const MP4_BRANDS = ['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'MSNV'];

/** `images` decodes the picture; it replaces Pillow's verify(). */
export async function validateMedia(item: Pick<Manifest, 'type' | 'mime'>, data: Uint8Array, images: ImageChecker): Promise<void> {
  if (item.type === 'image') {
    const format = imageFormat(data);
    if (format && format !== 'animated' && format !== item.mime) throw new UserError('Choose a still JPG, PNG, or WebP image.');
    if (format === 'animated') throw new UserError('Choose a still JPG, PNG, or WebP image.');
    if (!format || !await images.info(data)) throw new UserError('This image could not be opened. Choose a valid JPG, PNG, or WebP file.');
    return;
  }
  // Check the container signature only. No frames or audio go to the AI.
  const brands = item.mime === 'video/quicktime' ? ['qt  '] : MP4_BRANDS;
  if (data.length < 32 || ascii(data, 4, 8) !== 'ftyp' || !brands.includes(ascii(data, 8, 12)))
    throw new UserError('Choose a valid MP4 or MOV video.');
}

// ---- Making and posting the media ----
// Prepare content with the providers, then publish the same source (port of studio/media.py).
// Providers are passed in (`deps`), so tests use fakes and never reach the network.


export const VIDEO_LINK_TTL = 6 * 3600; // Reels may take a while; the link is removed once Instagram finishes.
const GOOGLE_HOSTS = ['.googleusercontent.com', '.ggpht.com', '.google.com'];

/** Instagram was asked to publish but did not confirm; never retry it blindly. */
export class InstagramUncertain extends Error {
  readonly uncertain = true;
}

const UNCERTAIN_FB = 'Facebook did not confirm this post. Check your Facebook page, then choose what to do below.';

export const digest = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** Where uploads are read from, and where temporary public media links are staged. */
export interface MediaStore extends UploadStore {
  stageMedia(data: Uint8Array, contentType: string, ttl?: number): Promise<string>;
  removeMedia(token: string): Promise<boolean>;
}

type GoogleApi = Pick<Google, 'pickImage' | 'pickVideo' | 'pickQuestion' | 'download' | 'form'>;

/** Everything outside this process. Real ones by default; tests replace what they need. */
export interface MediaDeps {
  google: (config: StudioConfig) => GoogleApi;
  facebook: Pick<typeof facebook, 'postLinkToPage' | 'postPhotoToPage' | 'postVideoToPage'>;
  instagram: Pick<typeof instagram, 'createPhotoContainer' | 'createReelFromBytes' | 'createReelContainer'
    | 'containerStatus' | 'publishContainer' | 'permalink' | 'mediaInfo' | 'prepareJpeg' | 'mediaStats'>;
  text: {
    imageText: typeof content.imageText; videoText: typeof content.videoText;
    uploadText: typeof content.uploadText; questionText: (config: StudioConfig, question: any, prompt?: string | null) => Promise<string>;
    instagramCaption: (config: StudioConfig, postType: string, text: string, lines: unknown) => Promise<string>;
  };
  news: (config: StudioConfig) => { prepare(posted: string[], prompt?: string | null, selectionPrompt?: string | null): Promise<Json> };
  images: Pick<typeof images, 'thumbnail' | 'validateMedia'>;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  /** STUDIO_GATEWAY_URL: the public https address that serves /media links. There is no fallback. */
  gatewayUrl: () => string | undefined;
}

export function defaultDeps(env: () => Record<string, string | undefined> = () => process.env): MediaDeps {
  return {
    google: config => new Google(config),
    facebook, instagram, images,
    text: {
      imageText: content.imageText, videoText: content.videoText, uploadText: content.uploadText,
      questionText: (config, question, prompt) => content.questionText(config, question, prompt),
      instagramCaption: (config, postType, text, lines) => instagramCaptionText(config, postType, text, lines),
    },
    news: config => new NewsService(config),
    fetch: (...args) => fetch(...args),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    gatewayUrl: () => env().STUDIO_GATEWAY_URL,
  };
}

/** The bytes of a Google Forms question image. Only Google's own addresses are fetched. */
async function googleImage(url: string, request: typeof fetch): Promise<Uint8Array> {
  let parsed: URL | null = null;
  try { parsed = new URL(url); } catch { /* handled below */ }
  if (!parsed || parsed.protocol !== 'https:' || !parsed.hostname || !GOOGLE_HOSTS.some(s => parsed.hostname.endsWith(s)))
    throw new UserError('The question image must come from Google Forms.');
  const response = await request(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`Question image request failed (${response.status}).`);
  return readLimited(response, 20 * 1024 * 1024, 'The question image is too large.');
}

export class MediaService {
  private deps: MediaDeps;
  readonly config: StudioConfig;
  private store?: MediaStore;

  constructor(config: StudioConfig, store?: MediaStore, deps: Partial<MediaDeps> = {}) {
    this.config = config;
    this.store = store;
    this.deps = { ...defaultDeps(), ...deps };
  }

  private uploadStore(): MediaStore {
    if (!this.store) throw new UserError('Uploads need the studio storage.');
    return this.store;
  }

  async checkUpload(postType: string, uploadId: string): Promise<[Json, string | null]> {
    const [item, data] = await readUpload(this.uploadStore(), uploadId);
    if (item.type !== postType) throw new UserError('The uploaded file does not match the selected post format.');
    await this.deps.images.validateMedia(item, data);
    const preview = postType === 'image' ? await this.deps.images.thumbnail(data) : null;
    if (postType === 'image' && !preview) throw new UserError('This image could not be previewed. Choose a different image.');
    const source = { key: `upload:${uploadId}`, upload_id: uploadId, name: item.name, sha256: item.sha256,
      size: item.size, mime: item.mime, parts: item.parts };
    return [source, preview];
  }

  async prepareUpload(postType: 'image' | 'video', uploadId: string, description: unknown, prompt?: string | null): Promise<Json> {
    const text = validateDescription(description);
    const [source, preview] = await this.checkUpload(postType, uploadId);
    const caption = await this.deps.text.uploadText(this.config, postType, text, prompt);
    return { source: { ...source, description: text }, text: caption, preview };
  }

  /** An upload whose caption was already written and approved (the Telegram bot). */
  async prepareUploadText(postType: string, uploadId: string, text: string, description?: unknown): Promise<Json> {
    const [source, preview] = await this.checkUpload(postType, uploadId);
    source.origin = 'telegram';
    if (description) source.description = validateDescription(description);
    return { source, text, preview };
  }

  /** folderId: the chosen Drive source's folder; empty means the old setting in the config. */
  async prepare(postType: string, posted: string[], options: { prompt?: string | null; selectionPrompt?: string | null; folderId?: string | null } = {}): Promise<Json> {
    const { prompt, selectionPrompt, folderId } = options;
    const c = this.config;
    if (postType === 'news') return this.deps.news(c).prepare(posted, prompt, selectionPrompt);
    const google = this.deps.google(c);
    let data: Uint8Array, source: Json, text: string;
    if (postType === 'question') {
      const item = await google.pickQuestion(new Set(posted), folderId ?? null);
      data = await googleImage(item.question.image, this.deps.fetch);
      source = { key: questionKey(item), form_id: item.form_id, question_id: item.question_id, name: item.form_title,
        question: item.question.text, answers: item.answers,
        url: `https://docs.google.com/forms/d/${item.form_id}/edit` };
      text = await this.deps.text.questionText(c, item, prompt);
    } else {
      const item = postType === 'video' ? await google.pickVideo(new Set(posted), folderId ?? null)
        : await google.pickImage(new Set(posted), folderId ?? null);
      data = await google.download(item.id);
      source = { key: item.id, id: item.id, name: item.name, url: `https://drive.google.com/file/d/${item.id}/view` };
      text = postType === 'video' ? await this.deps.text.videoText(c, item.name ?? '', prompt)
        : await this.deps.text.imageText(c, item.id, item.name ?? '', prompt);
    }
    source.sha256 = digest(data);
    return { source, text, preview: postType === 'video' ? null : await this.deps.images.thumbnail(data) };
  }

  /** A new caption for the draft's own source (the file is not picked again). */
  async regenerateText(draft: Json, prompt: string | null): Promise<string> {
    const c = this.config, source = draft.source ?? {}, text = this.deps.text;
    if (source.upload_id) return text.uploadText(c, draft.type, source.description ?? '', prompt);
    if (draft.type === 'question')
      return text.questionText(c, { form_title: source.name, question: { text: source.question }, answers: source.answers ?? [] } as any, prompt);
    if (draft.type === 'video') return text.videoText(c, source.name ?? '', prompt);
    return text.imageText(c, source.id, source.name ?? '', prompt);
  }

  /** A separate Instagram caption made from the shared one and the post type's Instagram lines. */
  instagramCaption(postType: string, text: string, lines: unknown): Promise<string> {
    return this.deps.text.instagramCaption(this.config, postType, text, lines);
  }

  async download(draft: Json): Promise<Uint8Array> {
    const source = draft.source;
    let data: Uint8Array;
    if (draft.type === 'news') {
      if (!publicUrl(source.url)) throw new UserError('The news source URL is invalid. Generate a new draft.');
      data = new TextEncoder().encode(source.url);
    } else if (source.upload_id) {
      const [item, bytes] = await readUpload(this.uploadStore(), source.upload_id);
      if (item.type !== draft.type) throw new UserError('The uploaded file does not match this draft.');
      data = bytes;
    } else if (draft.type === 'question') {
      const google = this.deps.google(this.config);
      const form = await google.form(source.form_id);
      const item = questionsWithImages(form).find(x => x.question_id === source.question_id);
      if (!item || item.question.text !== source.question || JSON.stringify(item.answers) !== JSON.stringify(source.answers))
        throw new UserError('This question changed in Google Forms. Please generate a new draft.');
      data = await googleImage(item.question.image, this.deps.fetch);
    } else {
      data = await this.deps.google(this.config).download(source.id);
    }
    if (digest(data) !== source.sha256)
      throw new UserError('The source media changed after preview. Please generate a new draft.');
    return data;
  }

  publish(draft: Json, data: Uint8Array): Promise<Json> {
    const c = this.config;
    if (draft.type === 'news') return this.deps.facebook.postLinkToPage(c, draft.source.url, draft.text);
    if (draft.type === 'video') return this.deps.facebook.postVideoToPage(c, data, draft.text);
    return this.deps.facebook.postPhotoToPage(c, data, draft.text);
  }

  /** Look through the page's recent posts for one with this caption. Returns its id and link, or null. */
  async findFacebookPost(draft: Json, since: Date): Promise<{ id: string; url: string | null } | null> {
    const c = this.config;
    const query = new URLSearchParams({ fields: 'id,message,permalink_url,created_time', limit: '50',
      since: String(Math.floor(since.getTime() / 1000)) });
    const response = await this.deps.fetch(`https://graph.facebook.com/${c.fbGraphVersion}/${c.fbPageId}/published_posts?${query}`, {
      headers: { Authorization: `Bearer ${c.fbPageAccessToken}` }, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new WorkflowError(`Facebook page check failed (${response.status}).`, response.status);
    const body = (await response.json()) as Json;
    const norm = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim();
    const wanted = norm(draft.text);
    const hit = ((body.data ?? []) as Json[]).find(post => wanted && norm(post.message) === wanted);
    if (!hit) return null;
    const link = typeof hit.permalink_url === 'string' ? hit.permalink_url : '';
    const url = link.startsWith('/') ? `https://www.facebook.com${link}` : link || `https://www.facebook.com/${String(hit.id)}`;
    return { id: String(hit.id), url };
  }

  /** Look through the account's recent Instagram posts for one with this caption. Returns its id and link, or null. */
  async findInstagramPost(draft: Json, since: Date): Promise<{ id: string; url: string | null } | null> {
    const c = this.config;
    if (!c.igUserId) throw new WorkflowError('Instagram account ID (IG_USER_ID) is not set.');
    const query = new URLSearchParams({ fields: 'id,caption,permalink,timestamp', limit: '50' });
    const response = await this.deps.fetch(`https://graph.facebook.com/${c.fbGraphVersion}/${c.igUserId}/media?${query}`, {
      headers: { Authorization: `Bearer ${c.fbPageAccessToken}` }, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new WorkflowError(`Instagram account check failed (${response.status}).`, response.status);
    const body = (await response.json()) as Json;
    const norm = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim();
    const wanted = norm(draft.instagram_text || draft.text);
    const hit = ((body.data ?? []) as Json[]).find(post => {
      if (!wanted || norm(post.caption) !== wanted) return false;
      const time = Date.parse(String(post.timestamp ?? ''));
      return !Number.isFinite(time) || time >= since.getTime();
    });
    if (!hit) return null;
    return { id: String(hit.id), url: typeof hit.permalink === 'string' ? hit.permalink : null };
  }

  /** Read a published post back from Facebook. Throws when Facebook does not answer or the post is not live. */
  async readFacebookPost(draft: Json): Promise<{ url: string; createdAt: string | null }> {
    const c = this.config;
    const id = String(draft.facebook_id);
    const video = draft.type === 'video';
    const fields = video ? 'id,permalink_url,status' : 'id,permalink_url,is_published,created_time';
    const response = await this.deps.fetch(`https://graph.facebook.com/${c.fbGraphVersion}/${id}?fields=${fields}`, {
      headers: { Authorization: `Bearer ${c.fbPageAccessToken}` }, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new WorkflowError(`Facebook read-back failed (${response.status}).`, response.status);
    const body = (await response.json()) as Json;
    if (!video && body.is_published === false) throw new WorkflowError('Facebook says the post is not published yet.');
    if (video && body.status?.publishing_phase?.publish_status !== 'published') throw new WorkflowError('Facebook says the video is not published yet.');
    const link = typeof body.permalink_url === 'string' ? body.permalink_url : '';
    if (!link) throw new WorkflowError('Facebook did not give a link for the post.');
    const url = link.startsWith('https://') ? link : `https://www.facebook.com/${link.replace(/^\/+/, '')}`;
    return { url, createdAt: typeof body.created_time === 'string' ? body.created_time : null };
  }

  /** Read an Instagram post back: its real link and time. Throws when it cannot. */
  async readInstagramPost(mediaId: string): Promise<{ url: string; createdAt: string | null }> {
    const info = await this.deps.instagram.mediaInfo(this.config, mediaId);
    if (!info.permalink?.startsWith('https://www.instagram.com/')) throw new WorkflowError('Instagram did not give a link for the post.');
    return { url: info.permalink, createdAt: info.timestamp };
  }

  async videoStatus(videoId: string): Promise<Json> {
    const c = this.config;
    const response = await this.deps.fetch(`https://graph.facebook.com/${c.fbGraphVersion}/${videoId}?fields=id,permalink_url,status`, {
      headers: { Authorization: `Bearer ${c.fbPageAccessToken}` }, signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`Video status request failed (${response.status}).`);
    return (await response.json()) as Json;
  }

  // Instagram. Photos must come from a public link; Reels are sent as bytes when
  // Meta allows it, otherwise from a temporary link too.
  private async link(data: Uint8Array, contentType: string, ttl: number): Promise<[string, string]> {
    const store = this.store;
    if (!store) throw new UserError('Instagram needs the studio storage to share the media by link.');
    // Check the address before storing anything. There is no fallback address.
    const gateway = this.deps.gatewayUrl();
    if (!gateway || !gateway.startsWith('https://'))
      throw new UserError('Instagram needs STUDIO_GATEWAY_URL (an https:// address) in the server settings, to share media by link.');
    const token = await store.stageMedia(data, contentType, ttl);
    return [token, mediaUrl(gateway, token, contentType)];
  }

  async removeMedia(token: string): Promise<void> {
    try { await this.store?.removeMedia(token); } catch { /* Links expire on their own; removing early is only tidier. */ }
  }

  /**
   * Returns {status: published|processing, container_id, id, url, media_token}.
   * An error before the publish request means nothing was posted; an error during
   * it is thrown as InstagramUncertain.
   */
  async publishInstagram(draft: Json, data: Uint8Array): Promise<Json> {
    const c = this.config;
    const ig = this.deps.instagram;
    const caption: string = draft.instagram_text || draft.text;
    if (draft.type === 'video') {
      let token: string | null = null;
      let container: string;
      try {
        container = await ig.createReelFromBytes(c, caption, data);
      } catch {
        // Byte uploads need "Facebook Login for Business"; fall back to a link.
        const [linkToken, url] = await this.link(data, 'video/mp4', VIDEO_LINK_TTL);
        token = linkToken;
        try {
          container = await ig.createReelContainer(c, caption, url);
        } catch (error) {
          await this.removeMedia(token);
          throw error;
        }
      }
      // Reels take time to process; the service publishes them once FINISHED.
      return { status: 'processing', container_id: container, id: null, url: null, media_token: token };
    }
    const [token, url] = await this.link(await ig.prepareJpeg(data), 'image/jpeg', 3600);
    let container: string;
    let result: Json;
    try {
      container = await ig.createPhotoContainer(c, url, caption);
      let status = await ig.containerStatus(c, container);
      for (let i = 0; i < 10 && status === 'IN_PROGRESS'; i++) {
        await this.deps.sleep(3000);
        status = await ig.containerStatus(c, container);
      }
      if (status !== 'FINISHED') throw new WorkflowError(`Instagram photo was not ready (status ${status}).`);
      result = await this.finishInstagram(container);
    } finally {
      await this.removeMedia(token);
    }
    return { status: 'published', container_id: container, media_token: null, ...result };
  }

  /** Publish a FINISHED container; returns {id, url}. */
  async finishInstagram(containerId: string): Promise<Json> {
    let mediaId: string;
    try {
      mediaId = (await this.deps.instagram.publishContainer(this.config, containerId)) as string;
    } catch (error) {
      throw new InstagramUncertain(error instanceof Error ? error.message : String(error));
    }
    // The post is live; if it cannot be read back yet, the studio keeps asking for a day (link pending).
    try {
      const read = await this.readInstagramPost(mediaId);
      return { id: mediaId, url: read.url, confirmed_at: new Date().toISOString(), link_pending: false };
    } catch {
      return { id: mediaId, url: null, confirmed_at: null, link_pending: true };
    }
  }

  instagramStatus(containerId: string): Promise<string> {
    return this.deps.instagram.containerStatus(this.config, containerId);
  }

  instagramStats(mediaId: string): Promise<Json> {
    return this.deps.instagram.mediaStats(this.config, mediaId);
  }
}

// ---- Putting the real pieces together ----
// Put the real pieces together: the disk store, saved keys, the posting services and the studio.

/** A studio on `store`. Saved keys win over `env`, and are read again for every command. */
export function createStudio(store: FileStore, env: Env = process.env, options: StudioOptions = {}): Studio {
  const live = (): Env => effectiveEnv(env);
  const alert = async (text: string, links: string[]): Promise<void> => {
    await sendAlert('other', text, links, { env: live(), store, events: ['precheck'], settings: (await store.read()).state.alert_settings });
  };
  return new Studio(store, async () => {
    const { state } = await store.read();
    return new MediaService(applyModel(loadConfig(live()), state), store, { gatewayUrl: () => live().STUDIO_GATEWAY_URL });
  }, { env: live, keyCheck: true, alert, ...options });
}
