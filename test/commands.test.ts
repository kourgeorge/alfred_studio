import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACTIONS, CommandError, validateCommand, type PostType } from '../lib/state.ts';

const UPLOAD = '123e4567-e89b-12d3-a456-426614174000';
const outcome = (check: (command: unknown) => unknown, command: unknown) => {
  try { check(command); return 'ok'; } catch (error) { return (error as Error).message; }
};

// Good and bad commands, one or more per rule of validateCommand.
const samples: unknown[] = [
  null, 'x', {}, { id: 'a', action: 'nope' }, { id: 'bad id!', action: 'refresh' }, { id: 'x'.repeat(101), action: 'refresh' },
  { id: 'ok-1', action: 'refresh' }, { id: 'ok-1', action: 'run_due', notify_chat_id: '-100123', notify_language: 'he' },
  { id: 'ok-1', action: 'run_due', notify_chat_id: 'abc' }, { id: 'ok-1', action: 'run_due', notify_language: 'fr' },
  { id: 'g1', action: 'generate_upload', type: 'image', upload_id: UPLOAD, description: 'A photo' },
  { id: 'g1', action: 'generate_upload', type: 'image', upload_id: UPLOAD, description: '  ' },
  { id: 'g1', action: 'generate_upload', type: 'image', upload_id: UPLOAD, description: 'x'.repeat(2001) },
  { id: 'g1', action: 'generate_upload', type: 'question', upload_id: UPLOAD, description: 'x' },
  { id: 'g1', action: 'generate_upload', type: 'image', upload_id: '../../state.json', description: 'x' },
  { id: 'g1', action: 'generate_upload', type: 'image', upload_id: UPLOAD, description: 'x', post_type_id: 5 },
  { id: 'c1', action: 'create_upload_draft', type: 'video', upload_id: UPLOAD, text: 'Hi' },
  { id: 'c1', action: 'create_upload_draft', type: 'video', upload_id: UPLOAD, text: 'Hi', publish: true, scheduled_at: '2026-10-06T10:00:00Z' },
  { id: 'c1', action: 'create_upload_draft', type: 'video', upload_id: UPLOAD, text: ' ' },
  { id: 'c1', action: 'create_upload_draft', type: 'video', upload_id: UPLOAD, text: 'Hi', targets: [] },
  { id: 'c1', action: 'create_upload_draft', type: 'video', upload_id: UPLOAD, text: 'Hi', targets: ['instagram', 'facebook'] },
  { id: 'c1', action: 'create_upload_draft', type: 'video', upload_id: UPLOAD, text: 'Hi', targets: ['facebook', 'facebook'] },
  { id: 'r1', action: 'replace_media', type: 'image', upload_id: UPLOAD, draft_id: 'd1', revision: 2, text: '' },
  { id: 'r1', action: 'replace_media', type: 'image', upload_id: UPLOAD, draft_id: 'd1', revision: 1.5, text: '' },
  { id: 'p1', action: 'save_prompt', type: 'news_selection', prompt: 'Hello', revision: 0 },
  { id: 'p1', action: 'save_prompt', type: 'other', prompt: 'Hello', revision: 0 },
  { id: 'p1', action: 'save_prompt', type: 'image', prompt: 'Hello', revision: -1 },
  { id: 'p1', action: 'save_prompt', type: 'image', prompt: 'x'.repeat(8001), revision: 0 },
  { id: 's1', action: 'save_draft', targets: ['instagram'] }, { id: 's1', action: 'publish', targets: ['tiktok'] },
  { id: 's1', action: 'save_schedule', schedule: { targets: ['x'] } },
  { id: 's1', action: 'save_schedule', schedule: { source_id: 'a b' } },
  { id: 's1', action: 'save_schedule', schedule: { post_type_id: 'type-image', source_id: null } },
  { id: 's1', action: 'save_schedule', schedule: { post_type_id: 7 } },
  { id: 'src1', action: 'save_source', source: { name: 'Photos', link: 'https://drive.google.com/drive/folders/abc', kind: 'image' } },
  { id: 'src1', action: 'save_source', source: { name: 'Photos', link: 'x', kind: 'news' } },
  { id: 'src1', action: 'save_source', source: { name: ' ', link: 'x', kind: 'image' } },
  { id: 'src1', action: 'save_source' },
  { id: 'src1', action: 'delete_source', source_id: 'drive-image' }, { id: 'src1', action: 'delete_source' },
  { id: 't1', action: 'save_post_type', post_type: { name: 'Photo', format: 'image' } },
  { id: 't1', action: 'save_post_type', post_type: { name: 'Photo', format: 'image', prompt: '  ', targets: ['facebook'] } },
  { id: 't1', action: 'save_post_type', post_type: { name: 'Photo', format: 'gif' } },
  { id: 't1', action: 'save_post_type', post_type: { name: 'Photo', format: 'news', targets: null, source_id: '' }, revision: 3 },
  { id: 't1', action: 'save_post_type', post_type: { name: 'Photo', format: 'news' }, revision: -2 },
  { id: 't1', action: 'save_post_type', post_type: [] },
  { id: 't1', action: 'delete_post_type', post_type_id: 'type-image' }, { id: 't1', action: 'delete_post_type' },
  { id: 'gen', action: 'generate', source_id: 'bad id' }, { id: 'gen', action: 'generate', source_id: 'drive-image', post_type_id: 'x' },
  { id: 'm1', action: 'save_model', model: 'gpt-5.1', revision: 1 }, { id: 'm1', action: 'save_model', model: 'a b', revision: 1 },
  { id: 'm1', action: 'save_model', model: 'gpt-5', revision: 'x' },
];

// The answer for each sample above, in the same order ("ok" means the command is accepted).
const expected: string[] = [
  "Invalid studio command.",
  "Invalid studio command.",
  "Invalid studio command.",
  "Invalid studio command.",
  "Invalid studio command.",
  "Invalid studio command.",
  "ok",
  "ok",
  "Invalid studio command.",
  "Invalid studio command.",
  "ok",
  "Choose an uploaded photo or video and add a description of 1–2,000 characters.",
  "Choose an uploaded photo or video and add a description of 1–2,000 characters.",
  "Choose an uploaded photo or video and add a description of 1–2,000 characters.",
  "Choose an uploaded photo or video and add a description of 1–2,000 characters.",
  "Choose a post type.",
  "ok",
  "Invalid post from the Telegram bot.",
  "Invalid post from the Telegram bot.",
  "Choose Facebook, Instagram, or both.",
  "ok",
  "Choose Facebook, Instagram, or both.",
  "ok",
  "Choose an uploaded photo or video for this draft.",
  "ok",
  "Choose a post format and enter a prompt of 1–8,000 characters.",
  "Choose a post format and enter a prompt of 1–8,000 characters.",
  "Choose a post format and enter a prompt of 1–8,000 characters.",
  "ok",
  "Choose Facebook, Instagram, or both.",
  "Choose Facebook, Instagram, or both.",
  "Choose a source for this post format.",
  "ok",
  "Choose a post type.",
  "ok",
  "Give the source a name, a Google Drive folder link and a post format.",
  "Give the source a name, a Google Drive folder link and a post format.",
  "Give the source a name, a Google Drive folder link and a post format.",
  "ok",
  "Choose a source to delete.",
  "ok",
  "Give the post type a name, a format and a prompt of up to 8,000 characters.",
  "Give the post type a name, a format and a prompt of up to 8,000 characters.",
  "ok",
  "Give the post type a name, a format and a prompt of up to 8,000 characters.",
  "Give the post type a name, a format and a prompt of up to 8,000 characters.",
  "ok",
  "Choose a post type to delete.",
  "Choose a source for this post format.",
  "ok",
  "ok",
  "Invalid model setting.",
  "Invalid model setting."
];

describe('validateCommand', () => {
  it('accepts every action it lists', () => {
    for (const action of ACTIONS) expect(outcome(validateCommand, { id: 'check-1', action })).not.toBe('Invalid studio command.');
  });

  it('lets a regenerate_caption command through', () => {
    const command = { id: 'regen-1', action: 'regenerate_caption', draft_id: 'd1', revision: 1, hint: 'shorter' };
    expect(validateCommand(command)).toBe(command);
  });

  it('gives the expected answer and message for every sample', () => {
    samples.forEach((sample, i) => expect(outcome(validateCommand, sample), JSON.stringify(sample)).toBe(expected[i]));
  });

  it('returns the command it was given, and throws CommandError with status 400', () => {
    const command = { id: 'ok-1', action: 'refresh' };
    expect(validateCommand(command)).toBe(command);
    expect(() => validateCommand({ id: 'x', action: 'nope' })).toThrow(CommandError);
    try { validateCommand(null); } catch (error) { expect((error as CommandError).status).toBe(400); }
  });

  it('accepts the post types in test/fixtures/parity-cases.json when they are saved', () => {
    const cases = JSON.parse(readFileSync('test/fixtures/parity-cases.json', 'utf8')) as {
      seed_post_types: { post_types: PostType[] }[];
      validate_post_type: { input: Record<string, unknown>; value?: unknown }[];
    };
    for (const { post_types } of cases.seed_post_types)
      for (const { id, name, format, prompt, source_id, targets } of post_types)
        expect(() => validateCommand({
          id: 'seed-1', action: 'save_post_type', post_type_id: id, post_type: { name, format, prompt, source_id, targets },
        })).not.toThrow();
    // Inputs the post type rules accept must also pass the command check (it is the weaker check).
    for (const { input, value } of cases.validate_post_type)
      if (value) expect(outcome(validateCommand, { id: 'seed-2', action: 'save_post_type', post_type: input }),
        JSON.stringify(input)).toBe('ok');
  });

  it('accepts retry_network for one network and refuses a missing draft or a wrong network', () => {
    const base = { id: 'rn-1', action: 'retry_network', draft_id: 'd1', network: 'instagram' };
    expect(ACTIONS).toContain('retry_network');
    expect(outcome(validateCommand, base)).toBe('ok');
    expect(outcome(validateCommand, { ...base, network: 'facebook', alone: true })).toBe('ok');
    expect(outcome(validateCommand, { ...base, draft_id: undefined })).toBe('Choose a draft.');
    expect(outcome(validateCommand, { ...base, network: 'tiktok' })).toBe('Choose Facebook or Instagram.');
    expect(outcome(validateCommand, { ...base, alone: 'yes' })).toBe('Invalid studio command.');
  });

  it('accepts the Facebook check, mark and retry commands and refuses a bad link', () => {
    const base = { id: 'fb-1', draft_id: 'd1' };
    expect(outcome(validateCommand, { ...base, action: 'check_facebook' })).toBe('ok');
    expect(outcome(validateCommand, { ...base, action: 'retry_facebook' })).toBe('ok');
    expect(outcome(validateCommand, { ...base, action: 'mark_published' })).toBe('ok');
    expect(outcome(validateCommand, { ...base, action: 'mark_published', url: 'https://www.facebook.com/p/1' })).toBe('ok');
    expect(outcome(validateCommand, { ...base, action: 'mark_published', url: 'https://evil.example/x' }))
      .toBe('Paste the link of the post from facebook.com, or leave it empty.');
    expect(outcome(validateCommand, { id: 'fb-2', action: 'check_facebook' })).toBe('Choose a draft.');
    expect(outcome(validateCommand, { ...base, draft_id: 'x'.repeat(151), action: 'retry_facebook' })).toBe('Choose a draft.');
  });
});
