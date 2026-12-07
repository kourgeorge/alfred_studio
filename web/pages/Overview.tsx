import { useState, type ReactElement } from 'react';
import { canDiscard, INSTAGRAM_STATS_DAYS, type Draft } from '../../lib/state.ts';
import { Icon } from '../components/icons.tsx';
import { locale, t } from '../i18n/i18n.ts';
import { PauseBanner } from '../components/PauseAll.tsx';
import { Badge, DiscardButton, EmptyState, FacebookLink, Heading, InstagramLink, InstagramResult, LiveStatus, NetworkBadges, TargetIcons, TypeIcon } from '../components/Shared.tsx';
import { WeeklyCalendar } from '../components/WeeklyCalendar.tsx';
import { DraftRow } from '../components/DraftRow.tsx';
import { useTypeLabel } from '../components/useTypeLabel.ts';
import { useStudio } from '../lib/studio.ts';
import { formatDate, nextOccurrence, postTargets, scheduleRun, typeName } from '../lib/utils.ts';

export function instagramTotals(drafts: Draft[], now: Date = new Date()): { posts: number; likes: number; comments: number; reach: number } {
  const totals = { posts: 0, likes: 0, comments: 0, reach: 0 };
  const since = now.getTime() - INSTAGRAM_STATS_DAYS * 86_400_000;
  for (const d of drafts) {
    const s = d.instagram?.status === 'published' ? d.instagram.stats : undefined;
    const at = d.published_at ? new Date(d.published_at).getTime() : NaN;
    if (s && at >= since) { totals.posts++; totals.likes += s.like_count || 0; totals.comments += s.comments_count || 0; totals.reach += s.reach || 0; }
  }
  return totals;
}

function InstagramTotals(): ReactElement | null {
  const { state } = useStudio();
  const totals = instagramTotals(state.drafts);
  if (!totals.posts) return null;
  const fmt = (n: number) => new Intl.NumberFormat(locale()).format(n);
  return (
    <p className="instagram-note instagram-totals" id="instagram-totals"><Icon name="info" /> <span><strong>{t('Instagram, last 30 days')}</strong>{' '}
      {t('Likes')}: {fmt(totals.likes)} · {t('Comments')}: {fmt(totals.comments)} · {t('Reach')}: {fmt(totals.reach)}</span></p>
  );
}

function UpcomingRows(): ReactElement {
  const { state } = useStudio();
  const typeLabel = useTypeLabel();
  const items = [
    ...state.schedules.filter(s => s.enabled).map(s => {
      const run = scheduleRun(s, state.drafts, new Date(), state.missed_runs);
      const pendingRun = Boolean(run && ['waiting', 'overdue', 'missed'].includes(run.status));
      return { name: s.name, type: s.type, label: typeLabel(s.type, s.post_type_id), date: pendingRun ? run!.date : nextOccurrence(s),
        mode: s.mode, targets: postTargets(s), status: pendingRun ? run!.status : null };
    }),
    ...state.drafts.filter(d => d.status === 'scheduled').map(d => ({ name: d.source.name ?? '', type: d.type,
      label: typeLabel(d.type, d.post_type_id), date: new Date(d.scheduled_at!), mode: 'publish', targets: postTargets(d), status: null as string | null })),
  ].filter((x): x is typeof x & { date: Date } => Boolean(x.date)).sort((a, b) => a.date.getTime() - b.date.getTime()).slice(0, 3);
  if (!items.length) return <EmptyState icon="calendar" title={t('Find your rhythm')} description={t('Add a recurring schedule or choose a time for a finished draft.')} />;
  const statusText: Record<string, string> = { waiting: t('Waiting for the next check'), overdue: t('Overdue · waiting for the next check'), missed: t('Missed · needs attention') };
  return (
    <>{items.map((item, i) => (
      <div className="upcoming-row" key={i}><TypeIcon type={item.type} />
        <div><strong dir="auto">{item.name}</strong>
          <span className="upcoming-details" dir="auto">{[item.label, formatDate(item.date), item.status ? statusText[item.status] : item.mode === 'draft' ? t('Prepare draft') : t('Auto-publish')]
            .filter(part => part && String(part).trim()).join(' · ')}</span></div>
        <TargetIcons targets={item.targets} /></div>))}</>
  );
}

function RecentPosts(): ReactElement | null {
  const { state } = useStudio();
  const recent = state.drafts.filter(d => ['published', 'failed', 'uncertain', 'processing'].includes(d.status))
    .sort((a, b) => new Date(b.published_at || b.created_at).getTime() - new Date(a.published_at || a.created_at).getTime()).slice(0, 3);
  if (!recent.length) return null;
  return (
    <section className="panel recent-panel">
      <div className="section-title"><h2>{t('Recent posts')}</h2><a href="#activity" className="text-link">{t('View all')} <Icon name="arrow" /></a></div>
      {recent.map(d => (
        <div className="recent-post" data-post-id={d.id} key={d.id}><TypeIcon type={d.type} />
          <div className="recent-post-main"><strong dir="auto">{d.source.name}</strong>
            <span>{typeName(d.type)} <b>·</b> {formatDate(d.published_at || d.created_at)}</span>
            {NetworkBadges({ draft: d }) ?? <Badge status={d.status} draft={d} />}<LiveStatus draft={d} /><InstagramResult draft={d} />
            <div className="recent-links"><FacebookLink draft={d} /><InstagramLink draft={d} /></div></div>
        </div>))}
    </section>
  );
}

export function Overview(): ReactElement {
  const { state, newPost } = useStudio();
  const attention = state.drafts.filter(d => canDiscard(d));
  const [seeAll, setSeeAll] = useState(false);
  const drafts = state.drafts.filter(d => d.status === 'draft');
  const published = state.drafts.filter(d => d.status === 'published');
  const scheduled = state.schedules.filter(s => s.enabled);
  const two = new Intl.NumberFormat(locale(), { minimumIntegerDigits: 2 });
  const stats: [number, string, string, string][] = [
    [published.length, t('Posts published'), 'send', t('Sent to your pages')],
    [drafts.length, t('Drafts to review'), 'edit', t('Waiting for your review')],
    [scheduled.length, t('Active schedules'), 'calendar', t('Repeating posts that are turned on')],
  ];
  return (
    <>
      <Heading title={t('Overview')} description={t('What needs you today, and what is coming up.')}
        action={<button className="btn primary" data-action="new" onClick={() => newPost()}><Icon name="plus" /> {t('Create a post')}</button>} />
      <PauseBanner />
      <section className="stats-grid" aria-label={t('Workspace totals')}>{stats.map(([n, label, icon, note]) => (
        <div className="stat-card" key={label}><div><span className="stat-label">{label}</span><strong>{two.format(n)}</strong><small>{note}</small></div><span className="stat-icon"><Icon name={icon} /></span></div>))}</section>
      {attention.length > 0 && (
        <section className="panel attention-panel"><div className="section-title"><div><h2>{t('Needs attention')} <span className="count-chip">{attention.length}</span></h2><p>{t('These posts did not go out. Open one to fix it.')}</p></div></div>
          {(seeAll ? attention : attention.slice(0, 3)).map(d => <div className="attention-item" key={d.id}><DraftRow draft={d} /><DiscardButton draft={d} /></div>)}
          {attention.length > 3 && <button type="button" className="text-link" data-action="see-all-attention" aria-expanded={seeAll} onClick={() => setSeeAll(v => !v)}>{seeAll ? t('Show fewer') : t('See all ({count})', { count: attention.length })}</button>}</section>)}
      <section className="panel drafts-panel"><div className="section-title"><div><h2>{t('On your desk')} <span className="count-chip">{drafts.length}</span></h2><p>{t('A few words away from ready.')}</p></div>
        <a className="text-link" href="#activity?filter=drafts">{t('Open drafts')} <Icon name="arrow" /></a></div>
        {drafts.length ? drafts.slice(0, 3).map(d => <DraftRow key={d.id} draft={d} />) : <EmptyState icon="edit" title={t('Room for your next idea')} description={t('Create a photo, video, or question post to get started.')} />}</section>
      <WeeklyCalendar /><InstagramTotals />
      <div className="overview-grid">
        <section className="panel next-panel"><div className="section-title"><h2>{t('Coming up next')}</h2><a href="#schedule" className="text-link">{t('View all')} <Icon name="arrow" /></a></div>
          <UpcomingRows /></section>
        <RecentPosts />
      </div>
    </>
  );
}
