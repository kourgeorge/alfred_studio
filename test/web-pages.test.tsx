// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { State } from '../lib/state.ts';
import { demoState } from '../web/lib/demo.ts';
import { ScheduleForm } from '../web/components/ScheduleForm.tsx';
import { Overview } from '../web/pages/Overview.tsx';
import { SchedulePage } from '../web/pages/SchedulePage.tsx';
import { Settings } from '../web/pages/Settings.tsx';
import { StudioContext, type Studio } from '../web/lib/studio.ts';

beforeEach(() => { window.scrollTo = vi.fn(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function fakeStudio(state: State, patch: Partial<Studio> = {}): Studio {
  return {
    state, demo: true, patchState: vi.fn(), editNewsPrompts: vi.fn(), takeIntent: () => null, settingsMemory: {}, lock: vi.fn(),
    pending: null, uploading: null, setUploading: vi.fn(), blocked: false, command: vi.fn(async () => {}), toast: vi.fn(), fail: vi.fn(),
    selectedDraft: null, selectDraft: vi.fn(), openDraft: vi.fn(), newPost: vi.fn(), seed: { type: 'image', nonce: 0 }, edits: {},
    setEdit: vi.fn(), clearEdit: vi.fn(), openModal: vi.fn(), closeModal: vi.fn(), watchVideo: vi.fn(), sync: vi.fn(async () => {}),
    ...patch,
  };
}
const inStudio = (studio: Studio, ui: ReactNode) => render(<StudioContext.Provider value={studio}>{ui}</StudioContext.Provider>);

describe('schedule form', () => {
  it('sends the new schedule with the chosen days and post type', async () => {
    const studio = fakeStudio(demoState());
    inStudio(studio, <ScheduleForm />);
    fireEvent.change(screen.getByLabelText('Schedule name'), { target: { value: '  Friday tip ' } });
    fireEvent.click(screen.getByLabelText('Fri'));
    fireEvent.click(screen.getByLabelText('Sat'));
    fireEvent.click(screen.getByRole('button', { name: /Save schedule/ }));
    await waitFor(() => expect(studio.closeModal).toHaveBeenCalled());
    expect(studio.command).toHaveBeenCalledWith(expect.objectContaining({ action: 'save_schedule', schedule: expect.objectContaining({
      name: 'Friday tip', type: 'image', post_type_id: 'type-image', days: [0, 1, 2, 3, 5], mode: 'draft', targets: ['facebook'] }) }),
    'Saving your schedule…', 'Schedule saved');
  }, 30000);

  it('keeps the dialog open with the typed values and shows the error when the save fails', async () => {
    const studio = fakeStudio(demoState(), { command: vi.fn(async () => 'The server said no.' as unknown as void) });
    inStudio(studio, <ScheduleForm />);
    fireEvent.change(screen.getByLabelText('Schedule name'), { target: { value: 'Keep me' } });
    fireEvent.click(screen.getByRole('button', { name: /Save schedule/ }));
    await waitFor(() => expect(document.querySelector('#schedule-error')?.textContent).toBe('The server said no.'));
    expect(studio.closeModal).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Schedule name')).toHaveProperty('value', 'Keep me');
  });

  it('shows the error in the form and sends nothing when no day is chosen', () => {
    const studio = fakeStudio(demoState());
    inStudio(studio, <ScheduleForm />);
    fireEvent.change(screen.getByLabelText('Schedule name'), { target: { value: 'No days' } });
    for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) fireEvent.click(screen.getByLabelText(day));
    fireEvent.click(screen.getByRole('button', { name: /Save schedule/ }));
    expect(document.querySelector('#schedule-error')?.textContent).toBe('Choose at least one day.');
    expect(studio.command).not.toHaveBeenCalled();
  });

  it('keeps one network on and explains the hint for publishing automatically', () => {
    inStudio(fakeStudio(demoState()), <ScheduleForm />);
    fireEvent.click(screen.getByLabelText('Facebook'));
    expect(document.querySelector('#schedule-target-error')?.textContent).toBe('Choose Facebook, Instagram, or both.');
    fireEvent.change(screen.getByLabelText('When it’s time'), { target: { value: 'publish' } });
    expect(document.querySelector('#mode-hint')?.textContent).toBe('This schedule publishes to Facebook without a manual review.');
  });

  it('names Instagram in the hint when only Instagram is ticked, and both when both are', () => {
    inStudio(fakeStudio(demoState()), <ScheduleForm />);
    fireEvent.change(screen.getByLabelText('When it’s time'), { target: { value: 'publish' } });
    fireEvent.click(screen.getByLabelText('Instagram'));
    fireEvent.click(screen.getByLabelText('Facebook'));
    expect(document.querySelector('#mode-hint')?.textContent).toBe('This schedule publishes to Instagram without a manual review.');
    fireEvent.click(screen.getByLabelText('Facebook'));
    expect(document.querySelector('#mode-hint')?.textContent).toBe('This schedule publishes to Facebook and Instagram without a manual review.');
  });

  it('offers a delete button only when editing', () => {
    inStudio(fakeStudio(demoState()), <ScheduleForm id="demo-s1" />);
    expect(screen.getByLabelText('Schedule name')).toHaveProperty('value', 'Morning driving tips');
    expect(screen.getByRole('button', { name: 'Delete schedule' })).toBeTruthy();
    cleanup();
    inStudio(fakeStudio(demoState()), <ScheduleForm />);
    expect(screen.queryByRole('button', { name: 'Delete schedule' })).toBeNull();
  });
});

describe('Schedule page', () => {
  it('lists the schedules and one-time posts, and pauses a schedule', () => {
    const state = demoState();
    state.drafts[0]!.status = 'scheduled';
    state.drafts[0]!.scheduled_at = '2099-01-01T10:00:00Z';
    const studio = fakeStudio(state);
    inStudio(studio, <SchedulePage />);
    expect(screen.getByRole('heading', { name: 'A little planning. A lot of freedom.' })).toBeTruthy();
    expect(screen.getAllByText('Morning driving tips').length).toBeGreaterThan(0);
    expect(screen.getByText('One-time posts')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Morning driving tips' }));
    expect(studio.command).toHaveBeenCalledWith({ action: 'toggle_schedule', schedule_id: 'demo-s1', enabled: false }, 'Updating your schedule…', 'Schedule paused');
  });

  it('opens the schedule form from the add button', () => {
    const studio = fakeStudio(demoState());
    inStudio(studio, <SchedulePage />);
    fireEvent.click(screen.getByRole('button', { name: /Add a schedule/ }));
    expect(studio.openModal).toHaveBeenCalledWith(expect.objectContaining({ title: 'Make consistency simple' }));
  });
});

describe('Settings page', () => {
  it('refuses a page ID with letters and sends nothing', async () => {
    const studio = fakeStudio(demoState());
    inStudio(studio, <Settings />);
    expect((screen.getByLabelText('Facebook page ID') as HTMLInputElement).value).toBe('1234567890');
    fireEvent.change(screen.getByLabelText('Facebook page ID'), { target: { value: '12ab' } });
    fireEvent.click(screen.getByRole('button', { name: /Save credentials/ }));
    await waitFor(() => expect(document.querySelector('#settings-error')?.textContent).toBe('The Facebook page ID should contain only numbers.'));
    expect(studio.patchState).not.toHaveBeenCalled();
  });

  it('asks for a change when nothing was typed, and shows a typed key only on request', async () => {
    inStudio(fakeStudio(demoState()), <Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'AI' }));
    fireEvent.click(screen.getByRole('button', { name: /Save credentials/ }));
    await waitFor(() => expect(document.querySelector('#settings-error')?.textContent).toBe('Change a setting or enter a replacement credential to save.'));
    const key = screen.getByLabelText('API key') as HTMLInputElement;
    expect(key.type).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: 'Show api key' }));
    expect(key.type).toBe('text');
    expect(screen.getByRole('button', { name: 'Hide api key' })).toBeTruthy();
  });

  it('Show puts the saved key in the field, Hide hides it again, and the key is not sent back on save', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === '/api/secrets') return new Response(JSON.stringify({ secrets: [{ name: 'OPENAI_API_KEY' }] }));
      if (url === '/api/secrets/OPENAI_API_KEY/value') return new Response(JSON.stringify({ value: 'sk-real-saved-value' }));
      return new Response(JSON.stringify({}));
    }));
    inStudio(fakeStudio(demoState(), { demo: false }), <Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'AI' }));
    const key = screen.getByLabelText('API key') as HTMLInputElement;
    expect(key.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Show api key' }));
    await waitFor(() => expect(key.value).toBe('sk-real-saved-value'));
    expect(key.type).toBe('text');
    fireEvent.click(screen.getByRole('button', { name: 'Hide api key' }));
    expect(key.type).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: /Save credentials/ }));
    await waitFor(() => expect(document.querySelector('#settings-error')?.textContent).toBe('Change a setting or enter a replacement credential to save.'));
    expect(calls.filter(call => call.startsWith('PUT'))).toEqual([]);
  });

  it('saves a changed setting in the demo without contacting a server', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const studio = fakeStudio(demoState());
    inStudio(studio, <Settings />);
    fireEvent.change(screen.getByLabelText('Instagram account ID'), { target: { value: '17841499999999999' } });
    fireEvent.click(screen.getByRole('button', { name: /Save credentials/ }));
    await waitFor(() => expect(studio.toast).toHaveBeenCalledWith('Credentials simulated. Nothing was saved.'));
    expect(studio.patchState).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the model page and only enables Save after a different model is chosen', () => {
    const state = demoState();
    state.model_catalog = { ids: ['gpt-4.1-mini', 'gpt-4.1'], refreshed_at: '2026-01-01T00:00:00Z' };
    const studio = fakeStudio(state);
    inStudio(studio, <Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'AI' }));
    const save = screen.getByRole('button', { name: /Save model/ }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(screen.queryByText(/per-format/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Shared OpenAI model'), { target: { value: 'gpt-4.1' } });
    fireEvent.click(screen.getByRole('button', { name: /Save model/ }));
    expect(studio.command).toHaveBeenCalledWith({ action: 'save_model', model: 'gpt-4.1', revision: 0 }, 'Checking and saving your model…', 'Model saved for all future posts');
  });

  it('edits a prompt, keeps the edit while tabs change and sends the post type with its revision', () => {
    const studio = fakeStudio(demoState());
    inStudio(studio, <Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'Post types' }));
    const save = () => screen.getByRole('button', { name: /Save prompt/ }) as HTMLButtonElement;
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Photo prompt'), { target: { value: 'Write a short caption.' } });
    expect(save().disabled).toBe(false);
    expect(document.querySelector('#prompt-state')?.textContent).toBe('Unsaved changes');
    fireEvent.click(screen.getByRole('button', { name: 'AI' }));
    fireEvent.click(screen.getByRole('button', { name: 'Post types' }));
    expect((screen.getByLabelText('Photo prompt') as HTMLTextAreaElement).value).toBe('Write a short caption.');
    fireEvent.click(save());
    expect(studio.command).toHaveBeenCalledWith(expect.objectContaining({ action: 'save_post_type', post_type_id: 'type-image', revision: 0,
      post_type: expect.objectContaining({ name: 'Photo', format: 'image', prompt: 'Write a short caption.' }) }), 'Saving your prompt…', expect.any(String));
  });

  it('keeps the tab and unsaved prompt when Settings is left and opened again', () => {
    const studio = fakeStudio(demoState());
    const first = inStudio(studio, <Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'Post types' }));
    fireEvent.change(screen.getByLabelText('Photo prompt'), { target: { value: 'MY UNSAVED PROMPT' } });
    first.unmount();
    inStudio(studio, <Settings />);
    expect((screen.getByLabelText('Photo prompt') as HTMLTextAreaElement).value).toBe('MY UNSAVED PROMPT');
  });

  it('refuses a post type name another one already has', () => {
    const studio = fakeStudio(demoState());
    inStudio(studio, <Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'Post types' }));
    fireEvent.change(screen.getByLabelText('Post type name'), { target: { value: 'video' } });
    fireEvent.click(screen.getByRole('button', { name: /Save prompt/ }));
    expect(document.querySelector('#prompt-error')?.textContent).toBe('Another post type already has this name.');
    expect(studio.toast).not.toHaveBeenCalled();
    expect(studio.command).not.toHaveBeenCalled();
  });

  it('clears the inline prompt error on discard and when another post type is picked', () => {
    inStudio(fakeStudio(demoState()), <Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'Post types' }));
    const save = () => {
      fireEvent.change(screen.getByLabelText('Post type name'), { target: { value: 'video' } });
      fireEvent.click(screen.getByRole('button', { name: /Save prompt/ }));
    };
    save();
    expect(document.querySelector('#prompt-error')?.textContent).toBe('Another post type already has this name.');
    fireEvent.click(document.querySelector('[data-action="discard-prompt"]') as HTMLElement);
    expect(document.querySelector('#prompt-error')?.textContent).toBe('');
    save();
    expect(document.querySelector('#prompt-error')?.textContent).toBe('Another post type already has this name.');
    fireEvent.click(document.querySelectorAll('[data-action="prompt-type"]')[1] as HTMLElement);
    expect(document.querySelector('#prompt-error')?.textContent).toBe('');
  });

  it('only explains the Telegram bot in the demo', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    inStudio(fakeStudio(demoState()), <Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'Telegram' }));
    const panel = screen.getByRole('heading', { name: 'Telegram bot', level: 3 }).closest('.panel') as HTMLElement;
    expect(within(panel).getByText(/Available after you sign in/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('loads the Telegram bot from the server and sends only the changed users', async () => {
    const bot = { revision: 3, enabled: true, users: ['111'], model: '', token_set: true, openai_key_set: true, connected: true, bot: { username: 'alfred_bot' } };
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/secrets') return new Response(JSON.stringify({ secrets: [] }));
      if (url === '/api/telegram' && init?.method === 'PUT') { sent.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ ...bot, revision: 4, users: ['111', '222'] })); }
      return new Response(JSON.stringify(bot));
    }));
    const studio = fakeStudio(demoState(), { demo: false });
    inStudio(studio, <Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'Telegram' }));
    await screen.findByRole('heading', { name: '@alfred_bot' });
    fireEvent.change(screen.getByLabelText('Telegram user IDs'), { target: { value: '111, abc' } });
    fireEvent.click(screen.getByRole('button', { name: /Save bot settings/ }));
    await waitFor(() => expect(document.querySelector('#bot-error')?.textContent).toBe('Telegram user IDs contain only numbers. Add up to 20.'));
    fireEvent.change(screen.getByLabelText('Telegram user IDs'), { target: { value: '111, 222' } });
    fireEvent.click(screen.getByRole('button', { name: /Save bot settings/ }));
    await waitFor(() => expect(studio.toast).toHaveBeenCalledWith('Bot settings saved. They apply to the next message.'));
    expect(sent).toEqual([{ revision: 3, users: ['111', '222'] }]);
  });
});

describe('Settings tabs and the one OpenAI key', () => {
  it('switches tabs while a request is running, but still blocks buttons that start another request', () => {
    const studio = fakeStudio(demoState(), { blocked: true, pending: { id: 'x', action: 'refresh_models' } as any });
    inStudio(studio, <Settings />);
    for (const name of ['Accounts', 'Post types', 'AI', 'Telegram']) expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled, name).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'AI' }));
    expect(screen.getByRole('button', { name: 'AI' }).getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByRole('button', { name: /Refresh models/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Post types' }));
    expect((document.querySelector('[data-action="new-source"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps Google Drive sources in their own section on the Post types tab, not in Accounts', () => {
    inStudio(fakeStudio(demoState()), <Settings />);
    expect(document.querySelector('#sources-section')).toBeNull();
    expect(screen.queryByRole('button', { name: /Refresh saved values/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Post types' }));
    expect(document.querySelector('#sources-section')).not.toBeNull();
    expect(document.querySelector('#settings-form')).toBeNull();
  });

  it('shows the OpenAI key once, on the AI tab, and the Telegram tab has no second key', async () => {
    const bot = { revision: 3, enabled: true, users: ['111'], model: '', token_set: true, openai_key_set: true, connected: true, bot: { username: 'alfred_bot' } };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/secrets' ? new Response(JSON.stringify({ secrets: [] })) : new Response(JSON.stringify(bot))));
    inStudio(fakeStudio(demoState(), { demo: false }), <Settings />);
    expect(document.querySelector('#openai-key')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'AI' }));
    expect(document.querySelector('#openai-key')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Telegram' }));
    await screen.findByRole('heading', { name: '@alfred_bot' });
    expect(document.querySelector('#bot-openai')).toBeNull();
    expect(screen.getByLabelText('Bot model (optional)')).toBeTruthy();
  });
});

describe('overview layout', () => {
  it('shows drafts before the week strip, coming up and recent posts, and shows the full weekly calendar', () => {
    const { container } = inStudio(fakeStudio(demoState()), <Overview />);
    const order = ['.drafts-panel', '.week-panel', '.next-panel'].map(sel => container.querySelector(sel));
    order.forEach(el => expect(el).not.toBeNull());
    for (let i = 0; i < order.length - 1; i++) {
      expect(order[i]!.compareDocumentPosition(order[i + 1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    const recent = container.querySelector('.recent-panel');
    if (recent) expect(order[2]!.compareDocumentPosition(recent) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector('.week-grid')).not.toBeNull();
    expect(container.querySelector('.week-event')).not.toBeNull();
    expect(container.querySelector('.cadence-note')).toBeNull();
    container.querySelectorAll('.upcoming-details').forEach(el => expect(el.textContent).not.toMatch(/^\s*·/));
  });
});

describe('weekly calendar', () => {
  it('shows the schedules’ events on Overview and above the list on Schedule', () => {
    const state = demoState();
    const names = state.schedules.filter(s => s.enabled).map(s => s.name);
    expect(names.length).toBeGreaterThan(0);
    for (const page of [<Overview />, <SchedulePage />]) {
      const { container } = inStudio(fakeStudio(state), page);
      expect(container.querySelector('.week-grid')).not.toBeNull();
      const events = Array.from(container.querySelectorAll('.week-event')).map(e => e.querySelector('strong')?.textContent);
      for (const n of names) expect(events).toContain(n);
      cleanup();
    }
    const { container } = inStudio(fakeStudio(state), <SchedulePage />);
    expect(container.querySelector('.week-panel')!.compareDocumentPosition(container.querySelector('.schedules-list')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('starts on Sunday, keeps Monday schedules on Monday, shows dates and marks today', () => {
    const state = demoState();
    state.schedules = [{ ...state.schedules[0]!, enabled: true, days: [0], name: 'Monday only' }];
    const { container } = inStudio(fakeStudio(state), <SchedulePage />);
    const columns = Array.from(container.querySelectorAll('.week-day'));
    expect(columns).toHaveLength(7);
    expect(columns[0]!.getAttribute('data-weekday')).toBe('0');
    expect(columns[0]!.querySelector('.week-day-label b')!.textContent).toBe('Sun');
    const monday = columns[1]!;
    expect(monday.querySelector('.week-day-label b')!.textContent).toBe('Mon');
    expect(monday.querySelector('.week-event strong')!.textContent).toBe('Monday only');
    expect(container.querySelectorAll('.week-day:not([data-weekday="1"]) .week-event:not(.one-time)')).toHaveLength(0);
    columns.forEach(c => expect(c.querySelector('.week-date')!.textContent).toMatch(/\d/));
    expect(container.querySelectorAll('.week-day.today')).toHaveLength(1);
    expect(container.querySelector('.week-day.today .today-mark')!.textContent).toContain('Today');
  });

  it('saves Monday as day number 0', async () => {
    const studio = fakeStudio(demoState());
    inStudio(studio, <ScheduleForm />);
    fireEvent.change(screen.getByLabelText('Schedule name'), { target: { value: 'Monday post' } });
    for (const day of ['Tue', 'Wed', 'Thu', 'Fri']) fireEvent.click(screen.getByLabelText(day));
    fireEvent.click(screen.getByRole('button', { name: /Save schedule/ }));
    await waitFor(() => expect(studio.command).toHaveBeenCalledWith(expect.objectContaining({ schedule: expect.objectContaining({ days: [0] }) }), expect.anything(), expect.anything()));
  });

  it('shows a one-time post scheduled 2 days ahead on its day and time, and opens it', () => {
    const state = demoState();
    const when = new Date(Date.now() + 2 * 86400000);
    state.drafts = [{ ...state.drafts[0]!, id: 'once', status: 'scheduled', scheduled_at: when.toISOString() }];
    const studio = fakeStudio(state);
    const { container } = inStudio(studio, <Overview />);
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(when);
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(when);
    const event = container.querySelector(`.week-day[data-date="${parts}"] .week-event.one-time`)!;
    expect(event).not.toBeNull();
    expect(event.textContent).toContain(clock);
    fireEvent.click(event);
    expect(studio.openDraft).toHaveBeenCalledWith('once');
  });
});
