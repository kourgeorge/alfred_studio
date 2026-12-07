// @vitest-environment jsdom
// T-97: a confirmed post shows "Live ✓" with its real link; a post still being read back shows "confirming…".
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Draft } from '../lib/state.ts';
import { FacebookLink, LiveStatus } from '../web/components/Shared.tsx';

afterEach(cleanup);
const draft = (extra: Record<string, unknown>): Draft => ({ id: 'd', type: 'image', status: 'published', text: 'x', source: {},
  published_at: '2030-01-07T09:00:02+00:00', ...extra }) as unknown as Draft;

describe('live status', () => {
  it('shows Live on Facebook and Instagram with Open post links', () => {
    render(<LiveStatus draft={draft({ facebook_confirmed_at: '2030-01-07T09:00:05+00:00', facebook_url: 'https://www.facebook.com/page/posts/real-1',
      instagram: { status: 'published', confirmed_at: '2030-01-07T09:00:03+00:00', url: 'https://www.instagram.com/p/REAL/' } })} />);
    expect(screen.getByText('Live on Facebook ✓')).toBeTruthy();
    expect(screen.getByText('Live on Instagram ✓')).toBeTruthy();
    const links = screen.getAllByRole('link', { name: /Open post/ }).map(a => a.getAttribute('href'));
    expect(links).toEqual(['https://www.facebook.com/page/posts/real-1', 'https://www.instagram.com/p/REAL/']);
    expect(screen.queryByText(/confirming/)).toBeNull();
  });

  it('shows "Published, confirming…" while the read-back is pending, and no link', () => {
    render(<LiveStatus draft={draft({ facebook_link_pending: true, facebook_url: null, instagram: { status: 'published', link_pending: true } })} />);
    expect(screen.getAllByText('Published, confirming…')).toHaveLength(2);
    expect(screen.queryByText('Live on Facebook ✓')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('does not repeat the old View on Facebook link once the post is confirmed', () => {
    const { container } = render(<FacebookLink draft={draft({ facebook_confirmed_at: 'x', facebook_url: 'https://www.facebook.com/a' })} />);
    expect(container.textContent).toBe('');
  });
});
