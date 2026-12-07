// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Layout, initials, studioProfile } from '../web/components/Layout.tsx';
import { emptyState } from '../lib/state.ts';
import { formatDate } from '../web/lib/utils.ts';

beforeEach(() => { window.scrollTo = vi.fn(); });
afterEach(cleanup);

describe('Layout', () => {
  it('shows the studio as connected, then as failed when the last refresh failed', () => {
    const view = render(<Layout page="overview" onLanguage={vi.fn()} onLock={vi.fn()}>x</Layout>);
    expect(screen.getByText('Studio connected')).toBeTruthy();
    expect(document.querySelector('.connection-status.failed')).toBeNull();
    view.rerender(<Layout page="overview" connectionFailed onLanguage={vi.fn()} onLock={vi.fn()}>x</Layout>);
    expect(screen.getByText('Studio not reachable. Retrying…')).toBeTruthy();
    expect(document.querySelector('.connection-status.failed')).not.toBeNull();
  });

  it('shows the configured studio name, initials and timezone in the sidebar and footer', () => {
    const state = emptyState();
    state.studio_settings = { name: 'Dana Levi', timezone: 'Europe/London' };
    render(<Layout page="overview" profile={studioProfile(state)} onLanguage={vi.fn()} onLock={vi.fn()}>x</Layout>);
    expect(document.querySelector('.workspace-card strong')?.textContent).toBe('Dana Levi');
    expect(document.querySelector('.workspace-card .avatar')?.textContent).toBe('DL');
    expect(screen.getByText('Times shown in Greenwich Mean Time unless specified')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Alfred Kour');
  });

  it('shows every time in the studio timezone', () => {
    const state = emptyState();
    state.studio_settings = { name: 'Dana', timezone: 'America/New_York' };
    render(<Layout page="overview" profile={studioProfile(state)} onLanguage={vi.fn()} onLock={vi.fn()}>x</Layout>);
    expect(formatDate('2026-07-01T12:00:00Z')).toMatch(/8:00/);
    state.studio_settings = { name: 'Dana', timezone: 'Asia/Jerusalem' };
    render(<Layout page="overview" profile={studioProfile(state)} onLanguage={vi.fn()} onLock={vi.fn()}>x</Layout>);
    expect(formatDate('2026-07-01T12:00:00Z')).toMatch(/3:00/);
  });

  it('prefers the Facebook page name and picture when connected', () => {
    const state = emptyState();
    state.studio_settings = { name: 'Fallback', timezone: 'UTC' };
    state.connection_check = { checked_at: '2026-01-01T00:00:00Z', ok: true, checks: [
      { network: 'facebook', id: 'page_access', ok: true, page_name: 'My Page', page_picture: 'data:image/png;base64,AAAA' }] };
    expect(studioProfile(state)).toMatchObject({ name: 'My Page', initials: 'MP', picture: 'data:image/png;base64,AAAA', facebook: true });
    expect(initials('אלפרד קור')).toBe('אק');
    expect(studioProfile(emptyState()).timezone).toBe('Asia/Jerusalem');
  });

  it('has a skip link that moves focus to the main content', () => {
    render(<Layout page="overview" onLanguage={vi.fn()} onLock={vi.fn()}>x</Layout>);
    screen.getByText('Skip to content').click();
    expect(document.activeElement).toBe(document.getElementById('main-content'));
  });
});
