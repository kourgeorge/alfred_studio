// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyState, type State } from '../lib/state.ts';
import { App } from '../web/App.tsx';
import { Login } from '../web/pages/Login.tsx';

beforeEach(() => { window.scrollTo = vi.fn(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); location.hash = ''; });

const typePassword = async (value: string) => {
  fireEvent.change(await screen.findByLabelText('Password'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: /Open studio/ }));
};

describe('Login page', () => {
  it('asks for a password and sends it', async () => {
    const onSubmit = vi.fn(async () => {});
    render(<Login onSubmit={onSubmit} onLanguage={() => {}} />);
    expect(screen.getByRole('heading', { name: 'A space of your own.' })).toBeTruthy();
    await typePassword('open sesame');
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('open sesame', true));
  });

  it('"Stay signed in for 30 days" is on by default and can be turned off', async () => {
    const onSubmit = vi.fn(async () => {});
    render(<Login onSubmit={onSubmit} onLanguage={() => {}} />);
    const box = screen.getByLabelText('Stay signed in for 30 days') as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await typePassword('open sesame');
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('open sesame', false));
  });

  it('shows the error and lets the owner try again', async () => {
    const onSubmit = vi.fn(async () => { throw new Error('That password is not right.'); });
    render(<Login onSubmit={onSubmit} onLanguage={() => {}} />);
    await typePassword('wrong');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('That password is not right.'));
    const button = screen.getByRole('button', { name: /Open studio/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });

  it('offers the three interface languages', () => {
    render(<Login onSubmit={async () => {}} onLanguage={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Interface language/ }));
    expect(screen.getAllByRole('menuitemradio').map(o => o.textContent)).toEqual(['English', 'עברית', 'العربية']);
  });
});

describe('App sign in', () => {
  const state: State = {
    ...emptyState(),
    drafts: [{ id: 'd1', type: 'image', status: 'draft', revision: 1, created_at: '2026-01-10T00:00:00Z', source: { name: 'photo.jpg' }, text: 'A caption', preview: null }],
  };
  function stubServer(login: Response, session = new Response(JSON.stringify({ error: 'Your session has ended.' }), { status: 401 })) {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/session') return session.clone();
      if (url === '/api/logout') return new Response(null, { status: 204 });
      if (url === '/api/login') return login.clone();
      if (url === '/api/state') return new Response(JSON.stringify(state));
      return new Response('null', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('opens the Overview after a good password, using same-origin calls only', async () => {
    const fetchMock = stubServer(new Response(JSON.stringify({ token: 'abc', backend: 'local' })));
    render(<App />);
    await typePassword('right');
    await screen.findByRole('heading', { name: 'Overview' });
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual(['/api/session', '/api/login', '/api/state']);
    expect(screen.getByText('photo.jpg')).toBeTruthy();
    // The cookie travels with same-origin calls only; the remember choice is sent with the password.
    expect(fetchMock.mock.calls.every(c => c[1]?.credentials === 'same-origin')).toBe(true);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ password: 'right', remember: true });
  });

  it('a reload with a valid session cookie skips the login screen', async () => {
    const fetchMock = stubServer(new Response('null', { status: 500 }), new Response(JSON.stringify({ signed_in: true })));
    render(<App />);
    await screen.findByRole('heading', { name: 'Overview' });
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual(['/api/session', '/api/state']);
  });

  it('Sign out calls /api/logout and shows the login screen', async () => {
    const fetchMock = stubServer(new Response('null', { status: 500 }), new Response(JSON.stringify({ signed_in: true })));
    render(<App />);
    await screen.findByRole('heading', { name: 'Overview' });
    fireEvent.click(screen.getAllByRole('button', { name: /Sign out/ })[0] as HTMLElement);
    await screen.findByLabelText('Password');
    const logout = fetchMock.mock.calls.find(c => c[0] === '/api/logout');
    expect(logout?.[1]?.method).toBe('POST');
    expect(logout?.[1]?.credentials).toBe('same-origin');
  });

  it('when the cookie could not be set, the token is kept in memory and sent as a Bearer header', async () => {
    const fetchMock = stubServer(new Response(JSON.stringify({ token: 'abc', cookie: false })));
    render(<App />);
    await typePassword('right');
    await screen.findByRole('heading', { name: 'Overview' });
    const read = fetchMock.mock.calls.find(c => c[0] === '/api/state');
    expect((read?.[1]?.headers as Record<string, string>).Authorization).toBe('Bearer abc');
  });

  it('with the cookie set, the token is not kept in page memory', async () => {
    const fetchMock = stubServer(new Response(JSON.stringify({ token: 'abc', cookie: true })));
    render(<App />);
    await typePassword('right');
    await screen.findByRole('heading', { name: 'Overview' });
    const read = fetchMock.mock.calls.find(c => c[0] === '/api/state');
    expect((read?.[1]?.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('stays on the login page and shows the server message after a bad password', async () => {
    stubServer(new Response(JSON.stringify({ error: 'Wrong password.' }), { status: 401 }));
    render(<App />);
    await typePassword('nope');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Wrong password.'));
    expect(screen.queryByRole('heading', { name: 'Overview' })).toBeNull();
  });

  it('shows a saved draft on the Create page and the Activity page', async () => {
    stubServer(new Response(JSON.stringify({ token: 'abc' })));
    location.hash = '#create';
    render(<App />);
    await typePassword('right');
    await screen.findByRole('heading', { name: 'Good ideas, ready to share.' });
    expect(screen.getByRole('button', { name: /Generate photo draft/ })).toBeTruthy();

    location.hash = '#activity';
    fireEvent(window, new HashChangeEvent('hashchange'));
    await screen.findByRole('heading', { name: 'Every post has a story.' });
    expect(screen.getByText('Nothing here right now')).toBeTruthy();
  });

  it('opens a draft from the Overview in the Create page', async () => {
    stubServer(new Response(JSON.stringify({ token: 'abc' })));
    render(<App />);
    await typePassword('right');
    fireEvent.click(await screen.findByRole('button', { name: /photo\.jpg/ }));
    const caption = await screen.findByLabelText(/Post caption/);
    expect((caption as HTMLTextAreaElement).value).toBe('A caption');
    fireEvent.change(caption, { target: { value: 'A better caption' } });
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
  });
});
