import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('Alerts panel layout', () => {
  it('keeps checkboxes small and scoped to the Alerts panel', () => {
    const css = readFileSync('web/styles/alerts.css', 'utf8');
    expect(css).toMatch(/\.alerts-table input\[type="checkbox"\][^{]*\{[^}]*width: 18px; height: 18px/);
    expect(css).toContain('accent-color');
    expect(readFileSync('web/main.tsx', 'utf8')).toContain('./styles/alerts.css');
  });

  it('ties each option label to its checkbox and separates the channel headers', () => {
    const src = readFileSync('web/pages/SettingsConnections.tsx', 'utf8');
    expect(src).toContain('htmlFor="alert-reason"');
    expect(src).toContain('htmlFor="alert-caption"');
    expect(src).toMatch(/<th scope="col" className="alert-channel">\{t\('Email'\)\}<\/th><th scope="col" className="alert-channel">Telegram<\/th>/);
  });
});
