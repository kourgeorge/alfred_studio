// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoState } from '../web/lib/demo.ts';
import { DraftRow } from '../web/components/DraftRow.tsx';
import { Create } from '../web/pages/Create.tsx';
import { confirmLeave, hasUnsavedEdits } from '../web/components/unsavedGuard.ts';
import { StudioContext, type Studio } from '../web/lib/studio.ts';

beforeEach(() => { window.scrollTo = vi.fn(); });
afterEach(cleanup);

function studioFor(selectedDraft: string | null): Studio {
  return {
    state: demoState(), demo: true, patchState: vi.fn(), editNewsPrompts: vi.fn(), takeIntent: () => null, settingsMemory: {}, lock: vi.fn(),
    pending: null, uploading: null, setUploading: vi.fn(), blocked: false, command: vi.fn(async () => {}), toast: vi.fn(), fail: vi.fn(),
    selectedDraft, selectDraft: vi.fn(), openDraft: vi.fn(), newPost: vi.fn(), seed: { type: 'image', nonce: 0 }, edits: {},
    setEdit: vi.fn(), clearEdit: vi.fn(), openModal: vi.fn(), closeModal: vi.fn(), watchVideo: vi.fn(), sync: vi.fn(async () => {}),
  };
}

describe('Create action bar', () => {
  it('shows Publish, Schedule, Save draft and Revert in that order under a 03 step', () => {
    const studio = studioFor(null);
    const draft = studio.state.drafts.find(d => d.status === 'draft');
    expect(draft).toBeDefined();
    studio.selectedDraft = draft!.id;
    const { container } = render(<StudioContext.Provider value={studio}><Create /></StudioContext.Provider>);
    const bar = container.querySelector('.action-bar')!;
    expect(bar).not.toBeNull();
    const actions = [...bar.querySelectorAll('[data-action]')].map(el => el.getAttribute('data-action'));
    expect(actions.slice(0, 4)).toEqual(['publish', 'schedule-draft', 'save-draft', 'revert-edits']);
    expect(container.querySelector('.publish-step span')?.textContent).toBe('03');
    expect(container.querySelectorAll('.caption-style-picker .field-hint')).toHaveLength(1);
  });
});

describe('one-time posts', () => {
  it('use the studio timezone setting, not a fixed Asia/Jerusalem', () => {
    const studio = studioFor(null);
    studio.state.studio_settings = { name: 'Test Studio', timezone: 'America/New_York' };
    studio.selectedDraft = studio.state.drafts.find(d => d.status === 'draft')!.id;
    const { container } = render(<StudioContext.Provider value={studio}><Create /></StudioContext.Provider>);
    expect(container.querySelector('.facebook-header strong')?.textContent).toBe('Test Studio');
    fireEvent.click(container.querySelector('[data-action="schedule-draft"]')!);
    const modal = (studio.openModal as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(modal.description).toContain('America/New_York');
    const view = render(<StudioContext.Provider value={studio}>{modal.body}</StudioContext.Provider>);
    expect(view.container.querySelector('label[for="post-date"]')?.textContent).toContain('America/New_York');
    fireEvent.change(view.container.querySelector('#post-date')!, { target: { value: '2099-01-01T10:00' } });
    fireEvent.submit(view.container.querySelector('#one-time-form')!);
    const payload = (studio.command as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(payload.scheduled_at).toBe('2099-01-01T15:00:00.000Z'); // 10:00 in New York (UTC-5), not 08:00Z as in Jerusalem
  });
});

describe('deleting a draft with unsaved edits', () => {
  it('clears that draft\'s edits so the leave warning does not stay on', () => {
    const studio = studioFor(null);
    const draft = studio.state.drafts.find(d => d.status === 'draft')!;
    studio.selectedDraft = draft.id;
    const { container } = render(<StudioContext.Provider value={studio}><Create /></StudioContext.Provider>);
    fireEvent.click(container.querySelector('[data-action="delete-draft"], [aria-label*="elete"]')!);
    const modal = (studio.openModal as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    render(<div>{modal.body}</div>);
    fireEvent.click(document.querySelector('[data-action="confirm-delete-draft"]')!);
    expect(studio.clearEdit).toHaveBeenCalledWith(draft.id);
  });
});

describe('leaving with unsaved edits', () => {
  it('asks first only when there are unsaved edits', () => {
    const ask = vi.fn(() => false);
    expect(confirmLeave({}, ask)).toBe(true);
    expect(confirmLeave({ a: { revision: 1 } }, ask)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    const edits = { a: { text: 'changed', revision: 1 } };
    expect(hasUnsavedEdits(edits)).toBe(true);
    expect(confirmLeave(edits, ask)).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(confirmLeave(edits, () => true)).toBe(true);
  });
});

describe('T-107 clearer drafts and confirmations', () => {
  it('draft rows lead with the caption and a picture; the file name is secondary', () => {
    const studio = studioFor(null);
    const base = studio.state.drafts[0]!;
    const a = { ...base, id: 'a', text: 'First caption\nmore', preview: './road.svg', source: { ...base.source, name: 'image.jpg' } };
    const b = { ...base, id: 'b', text: '', preview: null, has_preview: false, source: { ...base.source, name: 'image.jpg', description: 'My own words' } };
    const { container } = render(<StudioContext.Provider value={studio}><DraftRow draft={a} /><DraftRow draft={b} /></StudioContext.Provider>);
    const rows = [...container.querySelectorAll('.draft-row')];
    expect(rows[0]!.querySelector('strong')?.textContent).toBe('First caption');
    expect(rows[0]!.querySelector('.draft-thumb img')).not.toBeNull();
    expect(rows[0]!.querySelector('.draft-file')?.textContent).toBe('image.jpg');
    expect(rows[1]!.querySelector('strong')?.textContent).toBe('My own words');
  });

  it('the publish box shows the caption start and the picture', () => {
    const studio = studioFor(null);
    const draft = studio.state.drafts.find(d => d.status === 'draft')!;
    draft.text = 'Line one\nLine two';
    draft.preview = './road.svg';
    studio.selectedDraft = draft.id;
    const { container } = render(<StudioContext.Provider value={studio}><Create /></StudioContext.Provider>);
    fireEvent.click(container.querySelector('[data-action="publish"]')!);
    const modal = (studio.openModal as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const view = render(<StudioContext.Provider value={studio}>{modal.body}</StudioContext.Provider>);
    expect(view.container.querySelector('.publish-caption')?.textContent).toContain('Line one');
    expect(view.container.querySelector('.draft-thumb img')).not.toBeNull();
    expect(view.container.querySelector('[data-action="see-full-preview"]')).not.toBeNull();
  });

  it('Revert edits asks first, and Cancel keeps the text', () => {
    const studio = studioFor(null);
    const draft = studio.state.drafts.find(d => d.status === 'draft')!;
    studio.selectedDraft = draft.id;
    studio.edits = { [draft.id]: { text: 'typed', revision: draft.revision } };
    const { container } = render(<StudioContext.Provider value={studio}><Create /></StudioContext.Provider>);
    fireEvent.click(container.querySelector('[data-action="revert-edits"]')!);
    expect(studio.clearEdit).not.toHaveBeenCalled();
    const modal = (studio.openModal as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(modal.title).toBe('Throw away your changes to this caption?');
    const view = render(<div>{modal.body}</div>);
    fireEvent.click(view.container.querySelector('[data-action="cancel-revert"]')!);
    expect(studio.clearEdit).not.toHaveBeenCalled();
    fireEvent.click(view.container.querySelector('[data-action="confirm-revert"]')!);
    expect(studio.clearEdit).toHaveBeenCalledWith(draft.id);
  });
});
