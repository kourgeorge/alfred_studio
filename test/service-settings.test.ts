// Settings: the non-secret snapshot and saved keys that win over the environment.
// Python twin: tests/test_settings.py.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeSecret, VISIBLE_SETTINGS, captureSettings, effectiveEnv, loadConfig } from '../lib/secrets.ts';
import { applyModel } from '../lib/openai.ts';

type Json = Record<string, any>;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('captureSettings', () => {
  it('the snapshot has only non-secret settings', () => {
    const env: Record<string, string> = Object.fromEntries(VISIBLE_SETTINGS.map(name => [name, `value-${name}`]));
    Object.assign(env, { OPENAI_API_KEY: 'private-openai-key', FB_PAGE_ACCESS_TOKEN: 'private-facebook-token',
      GOOGLE_SERVICE_ACCOUNT_JSON: '{"private_key":"private-google-key"}' });
    const state: Json = { prompts: { image: 'Keep my prompt' } };
    captureSettings(state, env);
    expect(state.connection_settings.values).toEqual(Object.fromEntries(VISIBLE_SETTINGS.map(name => [name, env[name]])));
    expect(state.prompts.image).toBe('Keep my prompt');
    for (const name of ['OPENAI_API_KEY', 'FB_PAGE_ACCESS_TOKEN', 'GOOGLE_SERVICE_ACCOUNT_JSON']) {
      expect(JSON.stringify(state)).not.toContain(name);
      expect(JSON.stringify(state)).not.toContain(env[name]!);
    }
  });

  it('moves the old per-format model across once and never overwrites a saved shared model', () => {
    const state: Json = {};
    captureSettings(state, { OPENAI_MODEL_VIDEO: 'gpt-4.1' });
    expect(state.ai_settings).toEqual({ model: 'gpt-4.1', revision: 0 });
    captureSettings(state, { OPENAI_MODEL: 'other' });
    expect(state.ai_settings.model).toBe('gpt-4.1');
    const none: Json = {};
    captureSettings(none, {});
    expect(none.ai_settings).toBeUndefined();
  });

  it('the Instagram account ID is visible and optional', () => {
    expect(VISIBLE_SETTINGS).toContain('IG_USER_ID');
    const state: Json = {};
    captureSettings(state, { FB_PAGE_ID: '123', IG_USER_ID: ' 1784 ' });
    expect(state.connection_settings.values.IG_USER_ID).toBe('1784');
    const base = { OPENAI_API_KEY: 'key', FB_PAGE_ID: 'page', FB_PAGE_ACCESS_TOKEN: 'token' };
    expect(loadConfig(base)).toMatchObject({ fbPageId: 'page', igUserId: '' });
    expect(loadConfig({ ...base, IG_USER_ID: '1784' }).igUserId).toBe('1784');
  });

  it('blank fields are current', () => {
    const state: Json = {};
    captureSettings(state, { FB_PAGE_ID: '123', DRIVE_FOLDER_ID: 'photo-folder' });
    captureSettings(state, { FB_PAGE_ID: '789' });
    expect(state.connection_settings.values.DRIVE_FOLDER_ID).toBe('');
    expect(state.connection_settings.values.OPENAI_MODEL_VIDEO).toBe('gpt-4.1-mini');
  });
});

describe('saved keys', () => {
  const KEY = 'k'.repeat(40);

  function folder(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-settings-'));
    dirs.push(dir);
    return dir;
  }

  it('win over the environment, and the environment is not changed', () => {
    const env = { STUDIO_SECRETS_DIR: folder(), OPENAI_API_KEY: 'old', FB_PAGE_ID: 'env-page' };
    writeSecret(env, 'OPENAI_API_KEY', 'saved');
    writeSecret(env, 'NOT_A_KNOWN_NAME', 'ignored');
    const merged = effectiveEnv(env);
    expect(merged.OPENAI_API_KEY).toBe('saved');
    expect(merged.FB_PAGE_ID).toBe('env-page');
    expect(merged.NOT_A_KNOWN_NAME).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBe('old');
  });

  it('nothing is read without a state folder, or when no keys were saved', () => {
    expect(effectiveEnv({ OPENAI_API_KEY: 'a' })).toEqual({ OPENAI_API_KEY: 'a' });
    expect(effectiveEnv({ STUDIO_SECRETS_DIR: folder(), OPENAI_API_KEY: 'a' }).OPENAI_API_KEY).toBe('a');
  });

  it('a damaged keys file gives a plain error without the key', () => {
    const env = { STUDIO_SECRETS_DIR: folder() };
    fs.writeFileSync(path.join(env.STUDIO_SECRETS_DIR, 'settings.json'), '{ not json OPENAI-secret');
    expect(() => effectiveEnv(env)).toThrow(/could not be read/);
  });
});

describe('loadConfig', () => {
  it('needs the three main keys and has defaults for the rest', () => {
    expect(() => loadConfig({})).toThrow(/OPENAI_API_KEY/);
    const config = loadConfig({ OPENAI_API_KEY: 'k', FB_PAGE_ID: 'p', FB_PAGE_ACCESS_TOKEN: 't' });
    expect(config).toMatchObject({ openai_model_image: 'gpt-4.1-mini', fbGraphVersion: 'v23.0', timezone: 'Asia/Jerusalem' });
    expect(config.tavily_api_key).toBeUndefined();
  });

  it('a saved model reaches every caption kind', () => {
    const config = loadConfig({ OPENAI_API_KEY: 'k', FB_PAGE_ID: 'p', FB_PAGE_ACCESS_TOKEN: 't', OPENAI_MODEL_VIDEO: 'video' });
    const shared = applyModel(config, { ai_settings: { model: 'gpt-5-mini' } });
    expect([shared.openai_model_image, shared.openai_model_video, shared.openai_model_question]).toEqual(Array(3).fill('gpt-5-mini'));
    expect(config.openai_model_video).toBe('video');
  });
});
