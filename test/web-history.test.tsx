// @vitest-environment jsdom
// T-100: the draft page shows the post's history (newest first) and the "Ready to post" check.
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoCommand, demoState } from '../web/lib/demo.ts';
import { Create } from '../web/pages/Create.tsx';
import { StudioContext, type Studio } from '../web/lib/studio.ts';

beforeEach(() => { window.scrollTo = vi.fn(); });
afterEach(cleanup);

function studioFor(selectedDraft: string): Studio {
  return {
    state: demoState(), demo: true, patchState: vi.fn(), editNewsPrompts: vi.fn(), takeIntent: () => null, settingsMemory: {}, lock: vi.fn(),
    pending: null, uploading: null, setUploading: vi.fn(), blocked: false, command: vi.fn(async () => {}), toast: vi.fn(), fail: vi.fn(),
    selectedDraft, selectDraft: vi.fn(), openDraft: vi.fn(), newPost: vi.fn(), seed: { type: 'image', nonce: 0 }, edits: {},
    setEdit: vi.fn(), clearEdit: vi.fn(), openModal: vi.fn(), closeModal: vi.fn(), watchVideo: vi.fn(), sync: vi.fn(async () => {}),
  };
}

describe('draft page history', () => {
  it('lists the events with times, newest first, with the live link', () => {
    const studio = studioFor('demo-published');
    const draft = studio.state.drafts.find(d => d.id === 'demo-published')!;
    draft.history = [
      { at: '2030-01-07T09:00:00Z', kind: 'created', text: 'Post created.' },
      { at: '2030-01-07T09:05:00Z', kind: 'sent', text: 'Sent to Facebook.', attempt_id: 'publish-1' },
      { at: '2030-01-07T09:06:00Z', kind: 'confirmed', text: 'Confirmed live on Facebook.', network: 'facebook', url: 'https://www.facebook.com/p/1' },
    ];
    const { container } = render(<StudioContext.Provider value={studio}><Create /></StudioContext.Provider>);
    const items = [...container.querySelectorAll('.post-history li')];
    expect(items.map(li => li.getAttribute('data-kind'))).toEqual(['confirmed', 'sent', 'created']);
    expect(items.every(li => li.querySelector('time')?.textContent)).toBe(true);
    expect(items[0]!.querySelector('a')?.getAttribute('href')).toBe('https://www.facebook.com/p/1');
  });

  it('shows the problems of a failed check, and "Ready to post" after a good one', () => {
    const studio = studioFor('demo-photo');
    const draft = studio.state.drafts.find(d => d.id === 'demo-photo')!;
    draft.precheck = { key: 'k', ok: false, at: '2030-01-07T09:00:00Z', problems: ['The Facebook page key has expired.'] };
    let view = render(<StudioContext.Provider value={studio}><Create /></StudioContext.Provider>);
    expect(view.container.querySelector('[data-state="problems"]')?.textContent).toContain('has expired');
    cleanup();
    draft.precheck = { key: 'k', ok: true, at: '2030-01-07T09:00:00Z' };
    view = render(<StudioContext.Provider value={studio}><Create /></StudioContext.Provider>);
    expect(view.container.querySelector('[data-state="ready"]')?.textContent).toContain('Ready to post');
    fireEvent.click(view.container.querySelector('[data-action="check-ready"]')!);
    expect((studio.command as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ action: 'check_ready', draft_id: 'demo-photo' });
  });

  it('the sample (demo) check adds a history line', () => {
    const state = demoState();
    demoCommand(state, { id: 'cmd-1', action: 'check_ready', draft_id: 'demo-photo' } as any);
    expect(state.drafts.find(d => d.id === 'demo-photo')!.history?.[0]?.kind).toBe('checks_passed');
  });
});
