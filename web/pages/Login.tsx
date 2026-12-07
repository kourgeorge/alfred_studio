import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { Icon } from '../components/icons.tsx';
import { sourceMessage, t, type Language } from '../i18n/i18n.ts';
import { LanguagePicker } from '../components/LanguagePicker.tsx';
import { Brand } from '../components/Shared.tsx';
import { explainError } from '../lib/errors.ts';

export function Login({ onSubmit, onLanguage, onDemo, message = '' }: {
  onSubmit: (password: string, remember: boolean) => Promise<void>;
  onDemo?: () => void;
  onLanguage: (language: Language) => void;
  message?: string;
}): ReactElement {
  const [error, setError] = useState(message);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus({ preventScroll: true }); }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const password = String(form.get('password') ?? '');
    const remember = form.get('remember') === 'on';
    setBusy(true); setError('');
    try { await onSubmit(password, remember); }
    catch (failure) { setError(explainError(failure).message); setBusy(false); }
  }

  return (
    <div className="login-layout">
      <section className="login-story"><Brand />
        <div className="login-copy"><span className="eyebrow">{t('YOUR OWN LITTLE PUBLISHING STUDIO')}</span>
          <h1>{t('Good content.')}<br />{t('A little more')}<br /><em>{t('consistently.')}</em></h1>
          <p>{t('Turn your ideas into a steady rhythm of posts.')}<br />{t('Plan, preview, and publish. All in one place.')}</p>
          <div className="login-types"><span><Icon name="image" />{t('Photos')}</span><span><Icon name="video" />{t('Videos')}</span><span><Icon name="question" />{t('Questions')}</span></div>
        </div>
        <div className="login-footer">{t('Made for Alfred Kour')}</div>
        <div className="orbit orbit-one"></div><div className="orbit orbit-two"></div>
      </section>
      <section className="login-panel"><div className="login-form-wrap">
        <div className="login-language"><LanguagePicker onChange={onLanguage} /></div>
        <span className="lock-tile"><Icon name="lock" /></span><span className="eyebrow">ALFRED STUDIO</span>
        <h2>{t('A space of your own.')}</h2><p>{t('Enter your password to open your studio.')}</p>
        <form id="login-form" onSubmit={e => void submit(e)}>
          <label htmlFor="studio-password">{t('Password')}</label>
          <input id="studio-password" name="password" type="password" ref={input} placeholder={t('Your studio password')} required autoComplete="current-password" spellCheck={false} />
          <label className="check-row" htmlFor="studio-remember" style={{ justifyContent: 'flex-start', gap: 8, marginTop: 12 }}>
            <input id="studio-remember" name="remember" type="checkbox" defaultChecked style={{ width: 'auto', minHeight: 0 }} /> {t('Stay signed in for 30 days')}</label>
          <div id="login-error" className="form-error" role="alert">{error ? t(sourceMessage(error)) : ''}</div>
          <button className="btn primary login-submit" type="submit" disabled={busy}>{busy ? t('Opening your studio…') : t('Open studio')} <Icon name="arrow" /></button>
        </form>
        <div className="login-note"><Icon name="lock" /><span>{t('One password. Your own private workspace.')}<br />{t('Press Sign out to lock the studio on this device.')}</span></div>
        {onDemo && (
          <>
            <div className="login-divider"><span>{t('just looking around?')}</span></div>
            <button className="btn demo-btn" type="button" data-action="demo" onClick={onDemo}>{t('Explore the demo')} <Icon name="arrow" /></button>
            <small className="muted demo-caption">{t('Sample content. No real posts or API calls.')}</small>
          </>)}
      </div></section>
    </div>
  );
}
