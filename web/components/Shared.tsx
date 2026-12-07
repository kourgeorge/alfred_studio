import { useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { canDiscard, networkStates, partialSummary, retryableNetworks, type Draft, type Network, type NetworkStateName } from '../../lib/state.ts';
import { loadPreview } from '../api.ts';
import { Icon } from './icons.tsx';
import { locale, number, sourceMessage, t } from '../i18n/i18n.ts';
import { useStudio } from '../lib/studio.ts';
import { uploadedMedia } from '../lib/uploads.ts';
import { formatDate, instagramProblem, newsUrl, postTargets, sourceUrl } from '../lib/utils.ts';

export const networkNames: Record<Network, string> = { facebook: 'Facebook', instagram: 'Instagram' };

export const Brand = (): ReactElement => (
  <div className="brand"><span className="brand-symbol"><Icon name="leaf" /></span><span>alfred<span className="brand-dot">.</span></span></div>
);

export const TypeIcon = ({ type }: { type: string }): ReactElement => (
  <span className={`type-icon ${type}`}><Icon name={type} /></span>
);

export const NetworkIcon = ({ network }: { network: Network }): ReactElement =>
  network === 'instagram' ? <b className="instagram-mini" aria-hidden="true">◎</b> : <b className="facebook-mini" aria-hidden="true">f</b>;

export const TargetIcons = ({ targets }: { targets: Network[] }): ReactElement => (
  <span className="target-icons" role="img" aria-label={targets.map(n => networkNames[n]).join(' + ')}>
    {targets.map(n => <NetworkIcon key={n} network={n} />)}
  </span>
);

export function Heading({ title, description, action }:
{ title: string; description: string; action?: ReactNode }): ReactElement {
  return (
    <div className="page-heading"><div><h1>{title}</h1><p>{description}</p></div>{action}</div>
  );
}

export const EmptyState = ({ icon, title, description }: { icon: string; title: string; description: string }): ReactElement => (
  <div className="empty-state"><Icon name={icon} /><strong>{title}</strong><p>{description}</p></div>
);

export function statusLabel(status: string, draft: Draft | null = null): string {
  const labels: Record<string, string> = {
    draft: t('Draft'), scheduled: t('Scheduled'), preparing: t('Preparing'), publishing: t('Publishing'),
    processing: t('Processing'), published: t('Published'), failed: t('Needs attention'),
    uncertain: draft && !postTargets(draft).includes('facebook') ? t('Check Instagram') : t('Check Facebook'),
    deleted: t('Deleted'), discarded: t('Discarded'), running: t('In progress'), complete: t('Complete'), waiting: t('Waiting for the next check'),
    overdue: t('Overdue'), missed: t('Missed'),
  };
  return labels[status] || status;
}

export const Badge = ({ status, draft = null }: { status: string; draft?: Draft | null }): ReactElement => (
  <span className={`badge ${status}`}><i></i>{statusLabel(status, draft)}</span>
);

/** A video must be processing this long before the buttons and the alert appear. */
export const STUCK_MINUTES = 30;

/** Networks where this draft is still "Processing", with the minutes so far, the last check error, and whether it is stuck. */
export function processingNetworks(draft: Draft, now: number = Date.now()): { network: Network; minutes: number; error: string; stuck: boolean }[] {
  const rows: { network: Network; minutes: number; error: string; stuck: boolean }[] = [];
  const minutes = (since: string | null | undefined): number => {
    const start = Date.parse(String(since ?? ''));
    return Number.isFinite(start) ? Math.max(0, Math.floor((now - start) / 60000)) : 0;
  };
  if (draft.status === 'processing' && draft.facebook_id && postTargets(draft).includes('facebook')) {
    const m = minutes(draft.processing_since ?? draft.published_at);
    rows.push({ network: 'facebook', minutes: m, error: draft.processing_error ?? '', stuck: m >= STUCK_MINUTES });
  }
  if (draft.instagram?.status === 'processing') {
    const m = minutes(draft.instagram.processing_since ?? draft.published_at);
    rows.push({ network: 'instagram', minutes: m, error: draft.instagram.check_error ?? '', stuck: m >= STUCK_MINUTES });
  }
  return rows;
}

/** How long a video has been processing and, once it is stuck, the last error and the ways out. */
export function ProcessingActions({ draft, disabled }: { draft: Draft; disabled: boolean }): ReactElement | null {
  const { command } = useStudio();
  const [link, setLink] = useState('');
  const rows = processingNetworks(draft);
  if (!rows.length) return null;
  const send = (action: string, network: Network, busy: string, done: string): void => {
    void command({ action, draft_id: draft.id, network, ...(action === 'mark_live' && link.trim() ? { url: link.trim() } : {}) }, busy, done);
  };
  return (
    <div className="processing-actions">{rows.map(row => (
      <div key={row.network} className="uncertain-actions" data-network={row.network}>
        <p className="field-hint"><Icon name="clock" /> {networkNames[row.network]} · {t('Processing for {minutes} min', { minutes: number(row.minutes) })}</p>
        {row.stuck && (
          <>
            {row.error && <p className="form-error" data-role="processing-error">{t('Last check error: {error}', { error: t(sourceMessage(row.error)) })}</p>}
            <p className="field-hint">{t('This video is taking too long. Check first, then tell the studio what you see on the network.')}</p>
            <div className="action-bar">
              <button className="btn primary" data-action="check-processing" data-network={row.network} disabled={disabled}
                onClick={() => send('check_processing', row.network, t('Checking the video…'), t('The check finished'))}><Icon name="refresh" /> {t('Check now')}</button>
              <button className="btn secondary" data-action="mark-live" data-network={row.network} disabled={disabled}
                onClick={() => send('mark_live', row.network, t('Saving…'), t('Marked as published'))}><Icon name="check" /> {t("It's live")}</button>
              <button className="btn secondary" data-action="mark-processing-failed" data-network={row.network} disabled={disabled}
                onClick={() => send('mark_processing_failed', row.network, t('Saving…'), t('Marked as failed'))}><Icon name="close" /> {t('Mark as failed')}</button></div>
            {row.network === 'instagram' && <p className="field-hint">{t('Instagram may still finish this Reel. If you mark it as failed, the studio will never publish it; if it shows up on Instagram later, remove it by hand.')}</p>}
            <label htmlFor={`live-link-${row.network}`}>{t('Link to the live post (optional)')}</label>
            <input id={`live-link-${row.network}`} type="url" dir="ltr" value={link} disabled={disabled} onChange={e => setLink(e.target.value)}
              placeholder={row.network === 'instagram' ? 'https://www.instagram.com/…' : 'https://www.facebook.com/…'} /></>)}
      </div>))}
    </div>
  );
}

const stateClass: Record<NetworkStateName, string> = { waiting: 'preparing', posting: 'publishing', processing: 'processing',
  live: 'published', failed: 'failed', not_confirmed: 'uncertain', skipped: 'skipped' };

/** One status chip per network (Waiting, Posting, Processing, Live with link, Failed with reason, Not confirmed, Skipped), once a post that involves Instagram has been sent. */
export function NetworkBadges({ draft }: { draft: Draft }): ReactElement | null {
  const targets = postTargets(draft);
  if (['draft', 'scheduled', 'deleted', 'discarded'].includes(draft.status) || (!targets.includes('instagram') && !draft.instagram)) return null;
  const labels: Record<NetworkStateName, string> = { waiting: t('Waiting'), posting: t('Posting'), processing: t('Processing'),
    live: t('Live ✓'), failed: t('Failed'), not_confirmed: t('Not confirmed'), skipped: t('Skipped') };
  const rows = networkStates(draft);
  const part = partialSummary(draft);
  return (
    <div className="network-badges">{rows.map(row => {
      const link = sourceUrl(row.url);
      return (
        <span key={row.network} className={`network-badge ${stateClass[row.state]}`} data-network={row.network} data-state={row.state}>
          <NetworkIcon network={row.network} /> {networkNames[row.network]} · {labels[row.state]}
          {link && <> <a href={link} target="_blank" rel="noopener noreferrer">{t('Open')}</a></>}
          {row.reason && row.state !== 'live' && <> ({t(sourceMessage(row.reason))})</>}
        </span>);
    })}
    {part && <span className="network-summary" data-summary="partial">{t('Partly published')}: {rows.map(r => `${networkNames[r.network]} ${labels[r.state].toLowerCase()}`).join(', ')}</span>}
    </div>
  );
}

/** "Discard": removes a post that needs attention from the studio, after a plain-words confirmation. Nothing on Facebook or Instagram is touched. */
export function DiscardButton({ draft, className = 'btn secondary' }: { draft: Draft; className?: string }): ReactElement | null {
  const { command, openModal, closeModal, selectDraft, blocked } = useStudio();
  if (!canDiscard(draft)) return null;
  const links = ([['Facebook', sourceUrl(draft.facebook_url)], ['Instagram', sourceUrl(draft.instagram?.url)]] as [string, string][]).filter(([, url]) => url);
  const mayBeLive = ['uncertain', 'processing', 'published'].includes(draft.status) || Boolean(draft.facebook_id) || Boolean(draft.instagram?.id) || draft.instagram?.status === 'processing';
  const ask = (): void => {
    openModal({ title: t('Discard this post?'),
      description: t('This only removes it from the studio. It does not delete anything already on Facebook or Instagram.'), body: (
        <>
          {mayBeLive && <p className="form-error" role="alert" data-role="discard-live">{t('This post may already be live. Check your Facebook page and Instagram account before you discard it.')}</p>}
          {links.length > 0 && <ul className="discard-links">{links.map(([name, url]) => (
            <li key={name}><a className="text-link" href={url} target="_blank" rel="noopener noreferrer">{t('Open on {network}', { network: name })} <Icon name="external" /></a></li>))}</ul>}
          <div className="modal-actions"><button className="btn secondary" onClick={closeModal}>{t('Keep it')}</button>
            <button className="btn danger-solid" data-action="confirm-discard" onClick={() => {
              closeModal(); selectDraft(null);
              void command({ action: 'discard_draft', draft_id: draft.id }, t('Discarding the post…'), t('Post discarded'));
            }}>{t('Discard')}</button></div>
        </>) });
  };
  return <button type="button" className={className} data-action="discard-draft" data-id={draft.id} disabled={blocked} onClick={ask}><Icon name="trash" /> {t('Discard')}</button>;
}

/** "Discard" for a missed or failed scheduled run that has no post. */
export function DiscardMissedButton({ missedId }: { missedId: string }): ReactElement {
  const { command, openModal, closeModal, blocked } = useStudio();
  const ask = (): void => openModal({ title: t('Discard this run?'),
    description: t('This only removes it from the studio. It does not delete anything already on Facebook or Instagram.'), body: (
      <div className="modal-actions"><button className="btn secondary" onClick={closeModal}>{t('Keep it')}</button>
        <button className="btn danger-solid" data-action="confirm-discard" onClick={() => {
          closeModal(); void command({ action: 'discard_missed', missed_id: missedId }, t('Discarding the run…'), t('Run discarded'));
        }}>{t('Discard')}</button></div>) });
  return <button type="button" className="btn secondary" data-action="discard-missed" disabled={blocked} onClick={ask}><Icon name="trash" /> {t('Discard')}</button>;
}

/** "Retry Instagram only" / "Retry Facebook only": shown when one network is live and the other is not. */
export function RetryNetworkButtons({ draft, disabled }: { draft: Draft; disabled: boolean }): ReactElement | null {
  const { command } = useStudio();
  const networks = retryableNetworks(draft);
  const states = networkStates(draft);
  const alone = states.find(item => item.network === 'instagram')?.state === 'skipped' && draft.type !== 'news'
    && !partialSummary(draft)?.live.length && postTargets(draft).includes('facebook');
  if (!networks.length && !alone) return null;
  return (
    <div className="action-bar retry-network">
      {networks.map(network => (
        <button key={network} className="btn secondary" data-action={`retry-${network}-only`} disabled={disabled}
          onClick={() => void command({ action: 'retry_network', draft_id: draft.id, network }, t('Saving…'), t('Finished'))}>
          <Icon name="refresh" /> {network === 'instagram' ? t('Retry Instagram only') : t('Retry Facebook only')}</button>))}
      {alone && (
        <button className="btn secondary" data-action="post-instagram-alone" disabled={disabled}
          onClick={() => void command({ action: 'retry_network', draft_id: draft.id, network: 'instagram', alone: true }, t('Saving…'), t('Finished'))}>
          <Icon name="send" /> {t('Post to Instagram alone')}</button>)}
    </div>
  );
}

/** "Ready to post" or the list of problems from the last check, with a button to check now. */
export function ReadyCheck({ draft, disabled }: { draft: Draft; disabled: boolean }): ReactElement | null {
  const { command } = useStudio();
  if (!['draft', 'scheduled', 'failed'].includes(draft.status)) return null;
  const check = draft.precheck;
  return (
    <div className="ready-check" data-ready={check ? String(check.ok) : 'unknown'}>
      {check?.ok && <p className="field-hint" data-state="ready"><Icon name="check" /> {t('Ready to post')} <small>({formatDate(check.at)})</small></p>}
      {check && !check.ok && (
        <div className="form-error" data-state="problems"><strong>{t('Problems found')}</strong>
          <ul>{(check.problems ?? []).map(problem => <li key={problem}>{t(sourceMessage(problem))}</li>)}</ul></div>)}
      <button type="button" className="text-link" data-action="check-ready" disabled={disabled}
        onClick={() => void command({ action: 'check_ready', draft_id: draft.id }, t('Checking the post…'), t('Check finished'))}>
        <Icon name="refresh" /> {t('Check the post')}</button>
    </div>
  );
}

/** What happened to this post, newest first. */
export function PostHistory({ draft }: { draft: Draft }): ReactElement | null {
  const events = [...(draft.history ?? [])].reverse();
  if (!events.length) return null;
  return (
    <section className="post-history" aria-label={t('History')}>
      <h3>{t('History')}</h3>
      <ol>{events.map((event, index) => {
        const href = sourceUrl(event.url);
        return (
          <li key={`${event.at}-${index}`} data-kind={event.kind}>
            <time dateTime={event.at}>{formatDate(event.at)}</time> <span>{t(sourceMessage(event.text))}</span>
            {href && <>{' '}<a className="text-link" href={href} target="_blank" rel="noopener noreferrer">{t('Open')}</a></>}
          </li>);
      })}</ol>
    </section>
  );
}

const statNumber = (value: number | undefined): string => value == null ? '–' : new Intl.NumberFormat(locale()).format(value);

/** Likes, comments and reach of a published Instagram post, or a note when the permission is missing. */
export function InstagramStats({ draft }: { draft: Draft }): ReactElement | null {
  const stats = draft.instagram?.stats;
  if (!stats || draft.instagram?.status !== 'published') return null;
  const rows: [keyof typeof stats, string][] = [['like_count', t('Likes')], ['comments_count', t('Comments')],
    ...(stats.missing_permission ? [] : [['reach', t('Reach')], ['views', t('Views')], ['saved', t('Saved')], ['shares', t('Shares')]] as [keyof typeof stats, string][])];
  return (
    <p className="instagram-note instagram-stats"><Icon name="info" /> <span><strong>{t('Instagram stats')}</strong>{' '}
      {rows.map(([key, label], i) => <span key={key} data-stat={key}>{i ? ' · ' : ''}{label}: {statNumber(stats[key] as number | undefined)}</span>)}
      {stats.missing_permission && <span className="field-hint"> {t('Stats need the instagram_manage_insights permission')}</span>}
      {stats.fetched_at && <small> {t('Updated {date}', { date: formatDate(stats.fetched_at) })}</small>}
    </span></p>
  );
}

/** Live on each network (with the time and an "Open post" link), or "Published, confirming…" while the post is still being read back. */
export function LiveStatus({ draft }: { draft: Draft }): ReactElement | null {
  const rows: ReactElement[] = [];
  const row = (network: Network, at: string | null | undefined, url: string | null | undefined): void => {
    const href = sourceUrl(url);
    rows.push(<li key={network} className="live-status live" data-live={network}>
      <NetworkIcon network={network} /> <strong>{t(network === 'facebook' ? 'Live on Facebook ✓' : 'Live on Instagram ✓')}</strong>
      {at && <span> ({formatDate(at)})</span>}
      {href && <>{' '}<a className="text-link" href={href} target="_blank" rel="noopener noreferrer">{t('Open post')} <Icon name="external" /></a></>}</li>);
  };
  const pending = (network: Network): void => {
    rows.push(<li key={network} className="live-status pending" data-pending={network}>
      <NetworkIcon network={network} /> <Icon name="clock" /> <span>{t('Published, confirming…')}</span></li>);
  };
  if (draft.facebook_confirmed_at) row('facebook', draft.published_at, draft.facebook_url);
  else if (draft.facebook_link_pending && ['published', 'processing'].includes(draft.status)) pending('facebook');
  const ig = draft.instagram;
  if (ig?.status === 'published') {
    if (ig.confirmed_at) row('instagram', ig.confirmed_at, ig.url);
    else if (ig.link_pending) pending('instagram');
  }
  return rows.length ? <ul className="live-statuses" aria-label={t('Live status')}>{rows}</ul> : null;
}

export const FacebookLink = ({ draft, className = 'text-link' }: { draft: Draft; className?: string }): ReactElement | null =>
  sourceUrl(draft.facebook_url) && !draft.facebook_confirmed_at ? (
    <a className={className} href={sourceUrl(draft.facebook_url)} target="_blank" rel="noopener noreferrer">{t('View on Facebook')} <Icon name="external" /></a>
  ) : null;

export const InstagramLink = ({ draft, className = 'text-link' }: { draft: Draft; className?: string }): ReactElement | null =>
  sourceUrl(draft.instagram?.url) && !draft.instagram?.confirmed_at ? (
    <a className={className} href={sourceUrl(draft.instagram?.url)} target="_blank" rel="noopener noreferrer">{t('View on Instagram')} <Icon name="external" /></a>
  ) : null;

/** Instagram's own result: a link, a skipped note, or its error. */
export function InstagramResult({ draft, withLink = false }: { draft: Draft; withLink?: boolean }): ReactElement | null {
  const ig = draft.instagram;
  if (!ig) return null;
  if (ig.status === 'skipped') {
    const reason = ig.reason === 'link' ? t("Link posts can't go to Instagram.")
      : ig.reason === 'facebook_uncertain' ? t('Facebook did not confirm the post, so Instagram was not tried.') : '';
    return <p className="instagram-note"><Icon name="info" /> <span><strong>{t('Skipped on Instagram')}</strong> {reason}</span></p>;
  }
  if (instagramProblem(draft)) {
    if (ig.error === draft.error && draft.error) return null;
    return <p className="activity-error instagram-error">{t('Instagram: {error}', { error: t(sourceMessage(ig.error || 'Instagram did not publish this post.')) })}</p>;
  }
  if (ig.status === 'processing' && !sourceUrl(ig.url))
    return <p className="instagram-note"><Icon name="clock" /> <span>{t('Instagram is still processing the video.')}</span></p>;
  return withLink ? <InstagramLink draft={draft} /> : null;
}

/** An inline preview we are willing to show: a JPEG data URL, or the demo's sample picture. */
const showsInline = (preview: string, demo: boolean): boolean =>
  /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(preview) || (demo && preview === './road.svg');

/** The picture of a draft: inline, or fetched once from the server. */
export function DraftImage({ draft }: { draft: Draft }): ReactElement | null {
  const { demo } = useStudio();
  const inline = draft.preview;
  const [url, setUrl] = useState('');
  const fetchable = !demo && !inline && draft.has_preview && typeof draft.id === 'string';
  useEffect(() => {
    if (!fetchable) return;
    let live = true;
    void loadPreview(draft.id).then(result => { if (live && result) setUrl(result); });
    return () => { live = false; };
  }, [draft.id, fetchable]);
  if (inline) {
    return showsInline(inline, demo)
      ? <img className="post-image" src={inline} alt={draft.source.name} /> : null;
  }
  if (!fetchable) return null;
  return <img className="post-image" data-preview-id={draft.id} {...(url ? { src: url } : {})} alt={draft.source.name} />;
}

/** The first line of what a post says: its caption, or the owner's own description of an upload. */
export function captionStart(draft: Draft): string {
  const line = (value: unknown) => typeof value === 'string' ? value.split('\n').map(l => l.trim()).find(Boolean) ?? '' : '';
  return line(draft.text) || line(draft.source.description);
}

/** A small picture of a draft, or its type icon when there is no picture. */
export function DraftThumb({ draft }: { draft: Draft }): ReactElement {
  const { demo } = useStudio();
  return hasImage(draft, demo)
    ? <span className="draft-thumb" aria-hidden="true"><DraftImage draft={draft} /></span>
    : <TypeIcon type={draft.type} />;
}

/** Whether DraftImage has a picture to show (inline, or one the server can send). */
const hasImage = (draft: Draft, demo: boolean): boolean =>
  draft.preview ? showsInline(draft.preview, demo) : Boolean(!demo && draft.has_preview);

export function MediaPreview({ draft }: { draft: Draft | null | undefined }): ReactElement {
  const { watchVideo, demo } = useStudio();
  if (!draft) return <div className="media-placeholder"><Icon name="image" /><span>{t('Your media will appear here')}</span></div>;
  const src = draft.source;
  if (draft.type === 'news') {
    return (
      <a className="news-link-preview" href={newsUrl(src.url)} target="_blank" rel="noopener noreferrer">
        {hasImage(draft, demo) && (
          <div className="news-preview-image"><DraftImage draft={draft} />
            {src.media_kind === 'video' && <span className="news-video-play"><Icon name="play" /></span>}</div>)}
        <div className="news-link-copy"><span>{src.publisher}</span><strong dir="auto">{src.name}</strong>
          <small>{t(src.media_kind === 'video' ? 'Watch original video' : 'Read original article')} <Icon name="external" /></small></div>
      </a>
    );
  }
  if (draft.type === 'video') {
    return (
      <div className="video-preview"><div className="video-pattern"></div><span className="video-play"><Icon name="play" /></span>
        <strong dir="auto">{src.name}</strong><span>{src.upload_id ? t('Your uploaded video') : demo ? t('Sample video preview') : t('Your selected Drive video')}</span>
        {(src.upload_id || sourceUrl(src.url)) && (
          <button className="btn" type="button" data-action="watch-video" onClick={() => watchVideo(draft)}>{t('Watch selected video')} <Icon name="external" /></button>)}
      </div>
    );
  }
  if (demo && src.upload_id && uploadedMedia.has(src.upload_id)) return <img className="post-image" src={uploadedMedia.get(src.upload_id)} alt={src.name} />;
  if (hasImage(draft, demo)) return <DraftImage draft={draft} />;
  return (
    <div className="media-placeholder"><Icon name={draft.type} /><span>{draft.status === 'published' ? t('No saved image preview') : src.name}</span>
      {sourceUrl(src.url) && <a className="text-link" href={sourceUrl(src.url)} target="_blank" rel="noopener noreferrer">{t('Open original')} <Icon name="external" /></a>}</div>
  );
}
