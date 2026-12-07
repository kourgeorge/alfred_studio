import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import type { SourceKind } from '../../lib/state.ts';
import { saveSecrets, secretValue, sendTestEmail } from '../api.ts';
import { changedValues, checkConnectionValues, checkKind, checkText, openaiTestText, parseDriveFolder, SOURCE_NAME_ERROR } from '../lib/forms.ts';
import { Icon } from '../components/icons.tsx';
import { sourceMessage, t } from '../i18n/i18n.ts';
import { folderLink, schedulesUsingSource, sourceList } from '../lib/postTypes.ts';
import { TypeIcon } from '../components/Shared.tsx';
import { SecretInput } from '../components/SecretInput.tsx';
import { studioProfile } from '../components/Layout.tsx';
import { TimezoneSelect } from '../components/ScheduleForm.tsx';
import { useStudio, type Studio } from '../lib/studio.ts';
import { explainError } from '../lib/errors.ts';
import { formatDate } from '../lib/utils.ts';
import { ALERT_EVENTS, alertSettingsOf, type AlertEvent, type AlertSettings } from '../../lib/state.ts';

const kindNames = (): Record<SourceKind, string> => ({ image: t('Photos'), video: t('Videos'), question: t('Question forms') });
const inUseMessage = (names: string[]): string => t('This source is used by: {names}. Choose another source for those schedules first.', { names: names.join(', ') });

/** Asks the browser to warn before the page is closed or reloaded while something typed is not saved. */
function useUnsavedWarning(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
}

// ---- Google Drive sources ----

function SourceForm({ id }: { id?: string }): ReactElement {
  const { state, command, closeModal } = useStudio();
  const source = sourceList(state).find(s => s.id === id);
  const [name, setName] = useState(source?.name ?? '');
  const [link, setLink] = useState(source ? (/^[A-Za-z0-9_-]{1,200}$/.test(source.folder_id) ? folderLink(source.folder_id) : source.folder_id) : '');
  const [kind, setKind] = useState<SourceKind>(source?.kind ?? 'image');
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    try {
      const clean = name.trim();
      if (!clean || [...clean].length > 100) throw new Error(SOURCE_NAME_ERROR);
      parseDriveFolder(link);
      if (source && source.kind !== kind) {
        const users = schedulesUsingSource(state, source.id).filter(s => s.type === source.kind);
        if (users.length) throw new Error(inUseMessage(users.map(s => s.name)));
      }
      setError('');
      // The dialog closes only when the save worked; otherwise it stays open with what was typed.
      const result = (await command({ action: 'save_source', source_id: id || undefined, source: { name: clean, link: link.trim(), kind } }, t('Saving your source…'), t('Source saved'))) as unknown;
      if (typeof result === 'string') setError(result); else closeModal();
    } catch (failure) { setError(t(sourceMessage((failure as Error).message))); }
  }
  return (
    <form id="source-form" data-id={id ?? ''} onSubmit={e => void submit(e)}>
      <label htmlFor="source-name">{t('Source name')}</label>
      <input id="source-name" name="name" dir="auto" maxLength={100} required value={name} onChange={e => setName(e.target.value)} placeholder={t('e.g. Lesson photos')} />
      <label htmlFor="source-link">{t('Google Drive folder link')}</label>
      <input id="source-link" name="link" dir="ltr" required autoComplete="off" value={link} onChange={e => setLink(e.target.value)} placeholder="https://drive.google.com/drive/folders/…" />
      <p className="field-hint">{t('Paste the folder’s share link or its folder ID. Share the folder with the service account email.')}</p>
      <label htmlFor="source-kind">{t('What it holds')}</label>
      <select id="source-kind" name="kind" value={kind} onChange={e => setKind(e.target.value as SourceKind)}>
        {(['image', 'video', 'question'] as const).map(k => <option key={k} value={k}>{kindNames()[k]}</option>)}</select>
      <div id="source-error" className="form-error" role="alert">{error}</div>
      <div className="modal-actions"><button type="button" className="btn secondary" data-action="close-modal" onClick={closeModal}>{t('Cancel')}</button>
        <button type="submit" className="btn primary"><Icon name="check" /> {t('Save source')}</button></div>
    </form>
  );
}

function openSourceModal(studio: Studio, id?: string): void {
  studio.openModal({ title: id ? t('Edit source') : t('Add a source'), description: t('A shared Google Drive folder for one post format.'), body: <SourceForm id={id} /> });
}

function askDeleteSource(studio: Studio, id: string): void {
  const source = sourceList(studio.state).find(s => s.id === id);
  if (!source) return;
  const users = schedulesUsingSource(studio.state, id);
  if (users.length) {
    studio.openModal({ title: t('This source is still in use'), description: inUseMessage(users.map(s => s.name)),
      body: <div className="modal-actions"><button className="btn primary" data-action="close-modal" onClick={studio.closeModal}>{t('Got it')}</button></div> });
    return;
  }
  studio.openModal({ title: t('Delete this source?'), description: t('New posts will no longer be picked from “{name}”. The Google Drive folder itself is not changed.', { name: source.name }),
    body: (
      <div className="modal-actions"><button className="btn secondary" data-action="close-modal" onClick={studio.closeModal}>{t('Keep source')}</button>
        <button className="btn danger-solid" data-action="confirm-delete-source" onClick={() => { studio.closeModal(); void studio.command({ action: 'delete_source', source_id: id }, t('Deleting your source…'), t('Source deleted')); }}>{t('Delete source')}</button></div>) });
}

/** Settings → Post types: the Google Drive folders posts are picked from, as a section of their own. */
export function SourcesPanel(): ReactElement {
  const studio = useStudio();
  const { state, blocked } = studio;
  const sources = sourceList(state);
  const href = (folder: string) => /^[A-Za-z0-9_-]{1,200}$/.test(folder) ? folderLink(folder) : '';
  return (
    <div className="settings-layout"><section className="panel sources-block" id="sources-section"><div className="sources-head"><h2>{t('Google Drive sources')}</h2>
      <button type="button" className="btn secondary" data-action="new-source" disabled={blocked} onClick={() => openSourceModal(studio)}><Icon name="plus" /> {t('Add a source')}</button></div>
      <p className="field-hint">{t('Shared Google Drive folders. Each holds photos, videos or question forms. You choose one when you create a post or a schedule.')}</p>
      {sources.length ? (
        <ul className="source-list">{sources.map(s => (
          <li className="source-row" data-source-id={s.id} key={s.id}><TypeIcon type={s.kind} />
            <div className="source-row-main"><strong dir="auto">{s.name}</strong><span>{kindNames()[s.kind] ?? s.kind}</span>
              {href(s.folder_id) && <a href={href(s.folder_id)} target="_blank" rel="noopener noreferrer" dir="ltr">{href(s.folder_id)}</a>}</div>
            <div className="source-row-actions">
              <button type="button" className="icon-btn" data-action="edit-source" data-id={s.id} aria-label={t('Edit {name}', { name: s.name })} disabled={blocked} onClick={() => openSourceModal(studio, s.id)}><Icon name="edit" /></button>
              <button type="button" className="icon-btn danger" data-action="delete-source" data-id={s.id} aria-label={t('Delete {name}', { name: s.name })} disabled={blocked} onClick={() => askDeleteSource(studio, s.id)}><Icon name="trash" /></button></div></li>))}</ul>)
        : <p className="field-hint">{t('No sources yet. Add a shared Google Drive folder to get started.')}</p>}
      {!Array.isArray(state.sources) && sources.length > 0 && <p className="field-hint">{t('These come from your earlier folder settings. They are saved as sources the first time you change one.')}</p>}
      <p className="field-hint">{t('Share each folder with the service account email. Replace the service account in Settings → Accounts.')}</p>
    </section></div>
  );
}

/** Settings → Accounts: the studio name (used until Facebook gives the page name) and the studio timezone. */
export function StudioPanel(): ReactElement {
  const { state, demo, blocked, command, patchState, toast } = useStudio();
  const profile = studioProfile(state);
  const [name, setName] = useState(state.studio_settings?.name ?? '');
  const [zone, setZone] = useState(profile.timezone);
  const changed = name.trim() !== (state.studio_settings?.name ?? '') || zone !== profile.timezone;
  useUnsavedWarning(changed);
  function save(event: FormEvent) {
    event.preventDefault();
    const next = { name: name.trim(), timezone: zone };
    if (demo) { patchState(s => ({ ...s, studio_settings: next })); toast(t('Studio settings saved')); return; }
    void command({ action: 'save_studio', ...next }, t('Saving your studio settings…'), t('Studio settings saved'));
  }
  return (
    <div className="settings-layout"><form className="settings-form" id="studio-form" onSubmit={save}><section className="panel">
      <div className="section-title"><div><h2>{t('Studio')}</h2><p>{t('The name and timezone used across the studio.')}</p></div></div>
      <label htmlFor="studio-name">{t('Studio name')}</label>
      <input id="studio-name" name="studio_name" dir="auto" maxLength={100} value={name} onChange={e => setName(e.target.value)} />
      <p className="field-hint">{t('Shown in the sidebar and previews. When Facebook is connected, the page name and picture are used instead.')}</p>
      <label htmlFor="studio-zone">{t('Studio timezone')}</label>
      <TimezoneSelect id="studio-zone" name="studio_timezone" value={zone} onChange={setZone} />
      <p className="field-hint">{t('Used for one-time posts, new schedules and the times shown in the footer.')}</p>
      <div className="settings-save"><button type="submit" className="btn primary" data-action="save-studio" disabled={blocked || !changed}><Icon name="check" /> {t('Save studio settings')}</button></div>
    </section></form></div>
  );
}

// ---- Connection checks ----

function ConnectionTest(): ReactElement {
  const { state, blocked, command } = useStudio();
  const result = state.connection_check;
  const rows = result?.checks ?? [];
  return (
    <div className="connection-test" data-network="meta">
      <button type="button" className="btn secondary" data-action="check-connection" disabled={blocked}
        onClick={() => void command({ action: 'check_connection' }, t('Testing the Facebook and Instagram connection…'), t('Connection test finished'))}><Icon name="check" /> {t('Test connection')}</button>
      {rows.length > 0 && result && (
        <>
          <p className={`connection-check-summary ${result.ok ? 'pass' : 'fail'}`}>{result.ok ? t('All checks passed.') : t('Some checks need attention. See what to do below each one.')} <span>{t('Last test: {date}', { date: formatDate(result.checked_at) })}</span></p>
          <ul className="connection-checks">{rows.map(c => {
            const [text, fix] = checkText(c);
            const kind = checkKind(c);
            const mark = { pass: ['✓', 'Passed'], fail: ['✗', 'Failed'], warn: ['✗', 'Missing (optional)'], skip: ['–', 'Not checked'] }[kind];
            return <li className={`check-${kind}`} data-check={c.id} key={`${c.id}:${c.permission ?? ''}`}><span className="check-mark" role="img" aria-label={t(mark[1]!)}>{mark[0]}</span>
              <span><strong>{text}</strong>{fix && <small>{fix}</small>}</span></li>;
          })}</ul>
        </>)}
    </div>
  );
}

function OpenAiTest(): ReactElement {
  const { state, blocked, command } = useStudio();
  const r = state.openai_test;
  return (
    <div className="connection-test" data-network="openai">
      <button type="button" className="btn secondary" data-action="test-openai" disabled={blocked}
        onClick={() => void command({ action: 'test_openai' }, t('Testing the OpenAI server…'), t('OpenAI test finished'))}><Icon name="check" /> {t('Test')}</button>
      {r && <p className={`connection-check-summary ${r.ok ? 'pass' : 'fail'}`} data-openai-test={r.ok ? 'ok' : r.reason}>{openaiTestText(r)} <span>{t('Last test: {date}', { date: formatDate(r.checked_at) })}</span></p>}
      <p className="field-hint">{t('Save the key and address first; the test uses the saved values.')}</p>
    </div>
  );
}

// ---- Alerts: which events notify the owner ----

const alertLabels = (): Record<AlertEvent, string> => ({
  failed_facebook: t('Post failed on Facebook'), failed_instagram: t('Post failed on Instagram'),
  unclear_facebook: t('Post not confirmed (unclear) on Facebook'), unclear_instagram: t('Post not confirmed (unclear) on Instagram'),
  run_missed: t('Scheduled post missed or not posted'), precheck: t('Scheduled post would fail (checked 1 hour ahead)'),
  stuck: t('Video stuck processing'), connection: t('Connection broken or fixed'),
  published_facebook: t('Post published on Facebook'), published_instagram: t('Post published on Instagram'),
});

/** Settings: a table of events with an Email and a Telegram checkbox, and how much detail the email has. */
export function AlertsPanel(): ReactElement {
  const { state, demo, blocked, command, patchState, toast } = useStudio();
  const saved = alertSettingsOf(state.alert_settings);
  const [draft, setDraft] = useState<AlertSettings>(saved);
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  const labels = alertLabels();
  const flip = (event: AlertEvent, channel: 'email' | 'telegram') =>
    setDraft(prev => ({ ...prev, events: { ...prev.events, [event]: { ...prev.events[event], [channel]: !prev.events[event][channel] } } }));
  useUnsavedWarning(changed);
  function save(event: FormEvent) {
    event.preventDefault();
    if (demo) { patchState(s => ({ ...s, alert_settings: draft })); toast(t('Alert settings saved')); return; }
    void command({ action: 'save_alert_settings', alert_settings: draft }, t('Saving your alert settings…'), t('Alert settings saved'));
  }
  return (
    <div className="settings-layout"><form className="settings-form" id="alerts-form" onSubmit={save}><section className="panel">
      <div className="section-title"><div><h2>{t('Alerts')}</h2><p>{t('Choose which events notify you, and how much the email says.')}</p></div></div>
      <table className="alerts-table"><thead><tr><th scope="col" className="alert-event">{t('Event')}</th><th scope="col" className="alert-channel">{t('Email')}</th><th scope="col" className="alert-channel">Telegram</th></tr></thead>
        <tbody>{ALERT_EVENTS.map(name => <tr key={name} data-alert-event={name}><td className="alert-event">{labels[name]}</td>
          {(['email', 'telegram'] as const).map(channel => <td key={channel} className="alert-channel">
            <input type="checkbox" aria-label={`${labels[name]}: ${channel === 'email' ? t('Email') : 'Telegram'}`} data-channel={channel} checked={draft.events[name][channel]} disabled={blocked} onChange={() => flip(name, channel)} /></td>)}</tr>)}</tbody></table>
      <label className="alert-option" htmlFor="alert-reason"><input type="checkbox" id="alert-reason" checked={draft.reason} disabled={blocked} onChange={() => setDraft(prev => ({ ...prev, reason: !prev.reason }))} /> {t('Include the reason (error) in the email')}</label>
      <label className="alert-option" htmlFor="alert-caption"><input type="checkbox" id="alert-caption" checked={draft.caption} disabled={blocked} onChange={() => setDraft(prev => ({ ...prev, caption: !prev.caption }))} /> {t('Include the caption (first 200 characters)')}</label>
      <p className="field-hint">{t('Links to the post are always included. A daily summary is not available yet.')}</p>
      <div className="settings-save"><span></span>
        <button type="submit" className="btn primary" disabled={blocked || !changed}><Icon name="check" /> {t('Save alert settings')}</button></div>
    </section></form></div>
  );
}

// ---- Email alerts ----

function EmailTest(): ReactElement {
  const { demo, blocked } = useStudio();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  async function run(): Promise<void> {
    if (demo) { setResult({ ok: true, text: t('Demo: no email was sent.') }); return; }
    setBusy(true); setResult(null);
    try {
      const r = await sendTestEmail(document.documentElement.lang === 'he' ? 'he' : 'en');
      const refused = (r.refused ?? []).map(x => x.address).join(', ');
      const sentText = t('Test email sent to {to}.', { to: r.to ?? '' }) + (refused ? ' ' + t('Not sent to: {refused}.', { refused }) : '');
      setResult(r.ok ? { ok: true, text: sentText } : { ok: false, text: t(sourceMessage(r.error ?? '')) });
    } catch (failure) { setResult({ ok: false, text: explainError(failure).message }); }
    setBusy(false);
  }
  return (
    <div className="connection-test" data-network="email">
      <button type="button" className="btn secondary" data-action="test-email" disabled={blocked || busy} onClick={() => void run()}><Icon name="check" /> {busy ? t('Sending…') : t('Send test email')}</button>
      {result && <p className={`connection-check-summary ${result.ok ? 'pass' : 'fail'}`} data-email-test={result.ok ? 'ok' : 'failed'} role="status">{result.text}</p>}
      <p className="field-hint">{t('Save the address and app password first; the test uses the saved values.')}</p>
    </div>
  );
}

// ---- The credentials form ----

const SETTING_FIELDS = ['FB_PAGE_ID', 'IG_USER_ID', 'OPENAI_BASE_URL'];

/** The credentials form. `accounts` shows Facebook, Instagram, Tavily and Google; `ai` shows the one OpenAI key for the whole studio. */
export function Connections({ section, secretNames, secretsLoaded, secretsError }: {
  section: 'accounts' | 'ai'; secretNames: Set<string>; secretsLoaded: boolean; secretsError: string;
}): ReactElement {
  const studio = useStudio();
  const { state, demo, blocked, toast, command, patchState, sync } = studio;
  // Saved values (page ID and so on) load by themselves when they are not here yet.
  const missing = !state.connection_settings;
  useEffect(() => { if (!demo && missing) void sync(); }, [demo, missing, sync]);
  const saved = (name: string): string => state.connection_settings?.values?.[name] ?? '';
  // What the owner typed: settings only once they differ from what is saved; replacement keys as typed.
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [shown, setShown] = useState<Record<string, boolean>>({});
  // The saved value fetched by Show (never sent back when saving).
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState<Set<string>>(new Set());
  const accounts = section === 'accounts';
  const dirty = Object.values(typed).some(value => value !== '');
  useUnsavedWarning(dirty);

  const configured = (name: string): ReactElement => {
    const set = demo || secretNames.has(name) || added.has(name);
    return <span data-secret={name} className={`secret-state ${set ? 'set' : ''}`}>{demo ? t('Demo') : !secretsLoaded && !added.has(name) ? t('Not checked') : set ? t('Configured') : t('Not configured')}</span>;
  };
  const field = (id: string, name: string, label: string): ReactElement => (
    <>
      <label htmlFor={id}>{label}</label>
      <input id={id} name={name} value={typed[name] ?? saved(name)} placeholder={state.connection_settings ? t('Not configured') : t('Load saved values to view')}
        inputMode={['FB_PAGE_ID', 'IG_USER_ID'].includes(name) ? 'numeric' : undefined} autoComplete="off" disabled={blocked}
        onChange={e => setTyped(prev => ({ ...prev, [name]: e.target.value }))} />
    </>);
  const secret = (id: string, name: string, label: string, placeholder: string): ReactElement => (
    <>
      <label htmlFor={id}>{label}</label>
      <SecretInput id={id} name={name} label={label} placeholder={placeholder} disabled={blocked}
        value={typed[name] ?? revealed[name] ?? ''} onChange={value => setTyped(prev => ({ ...prev, [name]: value }))}
        show={Boolean(shown[id])} onShow={show => setShown(prev => ({ ...prev, [id]: show }))}
        load={!demo && revealed[name] === undefined ? async () => { const value = await secretValue(name); setRevealed(prev => ({ ...prev, [name]: value })); } : undefined} />
    </>);

  // The two email addresses are not secret: they show as normal text once loaded.
  const emailSaved = secretNames.has('GMAIL_ADDRESS') || added.has('GMAIL_ADDRESS');
  useEffect(() => {
    if (demo || !accounts || !secretsLoaded || !emailSaved) return;
    for (const name of ['GMAIL_ADDRESS', 'ALERT_EMAIL_TO']) {
      if (!secretNames.has(name) && !added.has(name)) continue;
      void secretValue(name).then(value => setRevealed(prev => prev[name] === undefined ? { ...prev, [name]: value } : prev)).catch(() => undefined);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [demo, secretsLoaded, emailSaved]);
  const address = (id: string, name: string, label: string, placeholder: string): ReactElement => (
    <>
      <label htmlFor={id}>{label}</label>
      <input id={id} name={name} type={name === 'ALERT_EMAIL_TO' ? 'text' : 'email'} dir="ltr" value={typed[name] ?? revealed[name] ?? ''} placeholder={placeholder} autoComplete="off" disabled={blocked}
        onChange={e => setTyped(prev => ({ ...prev, [name]: e.target.value }))} />
    </>);

  const fieldsNow = (): Record<string, { value: string; saved?: string }> => Object.fromEntries(Object.entries(typed).map(([name, value]) =>
    [name, SETTING_FIELDS.includes(name) ? { value, saved: saved(name) } : { value }]));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    try {
      const values = checkConnectionValues(changedValues(fieldsNow()));
      setBusy(true); setError('');
      if (!demo) await saveSecrets(values);
      setAdded(prev => new Set([...prev, ...Object.keys(values)]));
      setTyped({}); setShown({}); setRevealed({});
      const changedSettings = Object.fromEntries(Object.entries(values).filter(([name]) => SETTING_FIELDS.includes(name)));
      if (demo && Object.keys(changedSettings).length)
        patchState(s => ({ ...s, connection_settings: { values: { ...s.connection_settings?.values, ...changedSettings }, updated_at: new Date().toISOString() } }));
      setBusy(false);
      toast(demo ? t('Credentials simulated. Nothing was saved.') : t('Credentials saved'));
      if (!demo && Object.keys(changedSettings).length) await command({ action: 'refresh' }, t('Refreshing saved connection settings…'), t('Saved connection settings refreshed'));
    } catch (failure) { setBusy(false); setError(explainError(failure).message); }
  }

  return (
    <>
      {accounts && <StudioPanel />}
      {accounts && <AlertsPanel />}
      <div className="settings-layout">
        <form id="settings-form" className="settings-form" onSubmit={e => void submit(e)}>
          {accounts && <><section className="panel"><div className="section-title"><div className="settings-title"><span className="service-symbol facebook-symbol">f</span><div><h2>Facebook</h2><p>{t('The page you’re sharing with.')}</p></div></div>{configured('FB_PAGE_ACCESS_TOKEN')}</div>
            {secret('fb-token', 'FB_PAGE_ACCESS_TOKEN', t('Page access token'), t('Paste a new page access token'))}
            <p className="field-hint">{t('Needs pages_manage_posts and pages_read_engagement permission.')}</p>
            {field('fb-page', 'FB_PAGE_ID', t('Facebook page ID'))}</section>
          <section className="panel"><div className="section-title"><div className="settings-title"><span className="service-symbol instagram-symbol" aria-hidden="true">◎</span><div><h2>Instagram</h2><p>{t('Your Instagram business or creator account.')}</p></div></div></div>
            {field('ig-user', 'IG_USER_ID', t('Instagram account ID'))}
            <p className="field-hint">{t('Instagram uses the Facebook page access token above. Create that token with the instagram_basic and instagram_content_publish permissions.')}</p>
            <ConnectionTest /></section></>}
          {!accounts && <section className="panel"><div className="section-title"><div className="settings-title"><span className="service-symbol openai-symbol"><Icon name="spark" /></span><div><h2>OpenAI</h2><p>{t('A little help finding the right words.')}</p></div></div>{configured('OPENAI_API_KEY')}</div>
            {secret('openai-key', 'OPENAI_API_KEY', t('API key'), t('Paste a new OpenAI API key'))}
            {field('openai-base', 'OPENAI_BASE_URL', t('API base URL (optional)'))}
            <p className="field-hint">{t('For LiteLLM or another OpenAI-compatible server. Leave empty to use OpenAI. To go back to OpenAI, enter https://api.openai.com/v1.')}</p>
            <OpenAiTest /><p className="field-hint">{t('One key for the whole studio, including the Telegram bot. API usage is billed to your OpenAI account.')}</p></section>}
          {accounts && <><section className="panel"><div className="section-title"><div className="settings-title"><span className="service-symbol news-symbol"><Icon name="news" /></span><div><h2>Tavily</h2><p>{t('Recent stories, ready to share.')}</p></div></div>{configured('TAVILY_API_KEY')}</div>
            {secret('tavily-key', 'TAVILY_API_KEY', t('Tavily API key'), t('Paste a new Tavily API key'))}
            <p className="field-hint">{t('Used to search news and find article images. Search usage is billed to your Tavily account.')}</p></section>
          <section className="panel"><div className="section-title"><div className="settings-title"><span className="service-symbol google-symbol"><Icon name="image" /></span><div><h2>Google Drive & Forms</h2><p>{t('Your library of photos, videos, and questions.')}</p></div></div>{configured('GOOGLE_SERVICE_ACCOUNT_JSON')}</div>
            <p className="field-hint">{t('Add the folders themselves under Post types → Google Drive sources.')}</p>
            <details><summary>{t('Replace service account')} <Icon name="chevron" /></summary>
              <label htmlFor="google-key">{t('Service account JSON')}</label>
              <textarea id="google-key" name="GOOGLE_SERVICE_ACCOUNT_JSON" className="credential-textarea" placeholder={t('Paste the new service account JSON')} spellCheck={false} autoComplete="off" disabled={blocked}
                value={typed.GOOGLE_SERVICE_ACCOUNT_JSON ?? ''} onChange={e => setTyped(prev => ({ ...prev, GOOGLE_SERVICE_ACCOUNT_JSON: e.target.value }))}></textarea>
              <p className="field-hint">{t('Share each media folder and question form with the service account email.')}</p></details></section></>}
          {accounts && <section className="panel" id="email-section"><div className="section-title"><div className="settings-title"><span className="service-symbol google-symbol"><Icon name="info" /></span><div><h2>{t('Email alerts')}</h2><p>{t('Get an email when a post fails or a scheduled run is missed.')}</p></div></div>{configured('GMAIL_APP_PASSWORD')}</div>
            {address('gmail-address', 'GMAIL_ADDRESS', t('Gmail address'), 'you@gmail.com')}
            {secret('gmail-password', 'GMAIL_APP_PASSWORD', t('Gmail app password'), t('Paste a new Gmail app password'))}
            <p className="field-hint">{t('Make an app password in your Google account (Security → 2-Step Verification → App passwords). Your normal Gmail password will not work.')}</p>
            {address('alert-email-to', 'ALERT_EMAIL_TO', t('Send alerts to'), t('Same as the Gmail address'))}
            <p className="field-hint">{t('Several addresses: separate them with a comma or a new line (up to 10).')}</p>
            <EmailTest /></section>}
          <div id="settings-error" className="form-error" role="alert">{error ? error : t(sourceMessage(secretsError))}</div>
          <div className={`settings-save ${dirty ? 'settings-save-sticky' : ''}`} data-dirty={dirty ? 'true' : undefined}>
            <span role={dirty ? 'status' : undefined}>{dirty ? <><Icon name="info" /> {t('You have unsaved changes. Save them with the button below.')}</> : <><Icon name="lock" /> {t('Blank fields keep existing values.')}</>}</span>
            <button type="submit" className="btn primary" disabled={blocked || busy}>{busy ? t('Saving…') : <><Icon name="check" /> {t('Save credentials')}</>}</button></div>
        </form>
        <aside className="settings-aside">
          <div className="panel security-note"><p>{t('Keys are saved as plain text on your own server. Press Show to see one.')}</p></div>
          <div className="plain-note"><Icon name="info" /> {t('Saving credentials affects future runs. A workflow already in progress keeps its current keys.')}</div>
        </aside>
      </div>
    </>
  );
}
