// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoState } from '../web/lib/demo.ts';
import { Create } from '../web/pages/Create.tsx';
import { Overview } from '../web/pages/Overview.tsx';
import { Settings } from '../web/pages/Settings.tsx';
import { StudioContext, type Studio } from '../web/lib/studio.ts';
import { zoneName } from '../web/lib/utils.ts';
import { setLocale } from '../web/i18n/i18n.ts';
import type { State } from '../lib/state.ts';

beforeEach(() => { window.scrollTo = vi.fn(); });
afterEach(() => { cleanup(); setLocale('en'); });

function studioFor(state: State, selectedDraft: string | null = null): Studio {
  return {
    state, demo: true, patchState: vi.fn(), editNewsPrompts: vi.fn(), takeIntent: () => null, settingsMemory: {}, lock: vi.fn(),
    pending: null, uploading: null, setUploading: vi.fn(), blocked: false, command: vi.fn(async () => {}), toast: vi.fn(), fail: vi.fn(),
    selectedDraft, selectDraft: vi.fn(), openDraft: vi.fn(), newPost: vi.fn(), seed: { type: 'image', nonce: 0 }, edits: {},
    setEdit: vi.fn(), clearEdit: vi.fn(), openModal: vi.fn(), closeModal: vi.fn(), watchVideo: vi.fn(), sync: vi.fn(async () => {}),
  };
}
const wrap = (studio: Studio, ui: ReactNode) => <StudioContext.Provider value={studio}>{ui}</StudioContext.Provider>;

describe('a new draft', () => {
  it('scrolls its caption box into view and focuses it', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const state = demoState();
    const id = state.drafts.find(d => d.status === 'draft')!.id;
    const view = render(wrap(studioFor(state, null), <Create />));
    expect(scroll).not.toHaveBeenCalled();
    view.rerender(wrap(studioFor(state, id), <Create />));
    expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    expect(document.activeElement?.id).toBe('caption');
  });
});

describe('time zone names', () => {
  it('shows Asia/Jerusalem as Israel time in English and Hebrew', () => {
    expect(zoneName('Asia/Jerusalem')).toBe('Israel time');
    setLocale('he');
    expect(zoneName('Asia/Jerusalem')).toBe('שעון ישראל');
    setLocale('en');
    expect(zoneName('America/New_York')).toContain('Eastern');
  });
});

describe('Accounts settings', () => {
  it('shows a sticky save bar for typed values, warns before leaving, and saves', async () => {
    const studio = studioFor(demoState());
    render(wrap(studio, <Settings />));
    const warn = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
    expect(warn()).toBe(false);
    fireEvent.change(screen.getByLabelText('Tavily API key'), { target: { value: 'tvly-new-key' } });
    expect(document.querySelector('.settings-save-sticky')).not.toBeNull();
    expect(warn()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Save credentials/ }));
    await waitFor(() => expect(studio.toast).toHaveBeenCalled());
    expect(document.querySelector('.settings-save-sticky')).toBeNull();
    expect(warn()).toBe(false);
  });
});

describe('Overview attention list', () => {
  it('shows See all (5) and opens all 5', () => {
    const state = demoState();
    const base = state.drafts[0]!;
    state.drafts = Array.from({ length: 5 }, (_, i) => ({ ...base, id: `bad${i}`, status: 'failed' as const }));
    const { container } = render(wrap(studioFor(state), <Overview />));
    expect(container.querySelectorAll('.attention-item')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'See all (5)' }));
    expect(container.querySelectorAll('.attention-item')).toHaveLength(5);
  });
});
