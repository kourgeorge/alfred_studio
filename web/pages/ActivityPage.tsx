import { useMemo, useState, type ReactElement } from 'react';
import { activityItems, filterActivity, type ActivityItem } from '../lib/activity.ts';
import { Icon } from '../components/icons.tsx';
import { sourceMessage, t } from '../i18n/i18n.ts';
import { Badge, DiscardButton, DiscardMissedButton, EmptyState, FacebookLink, Heading, InstagramLink, InstagramResult, InstagramStats, LiveStatus, MediaPreview, NetworkBadges, TypeIcon } from '../components/Shared.tsx';
import { useStudio } from '../lib/studio.ts';
import { explainError } from '../lib/errors.ts';
import { editable, formatDate, typeName } from '../lib/utils.ts';

export function operationName(action: string): string {
  const names: Record<string, string> = { generate: 'Generate caption', generate_upload: 'Generate caption', publish: 'Publish now',
    save_draft: 'Save draft', delete_draft: 'Delete draft', schedule_draft: 'Schedule post', cancel_draft: 'Move back to drafts',
    save_schedule: 'Save schedule', toggle_schedule: 'Schedule', delete_schedule: 'Delete schedule', save_prompt: 'Save prompt',
    save_post_type: 'Save post type', delete_post_type: 'Delete post type', save_source: 'Save source', delete_source: 'Delete source',
    refresh_models: 'Refresh models', save_model: 'Save model', check_connection: 'Test connection', test_openai: 'Test OpenAI server',
    refresh: 'Refresh', refresh_stats: 'Refresh stats', run_due: 'Scheduled check', recover_missed: 'Prepare missed draft', discard_draft: 'Discard post', discard_missed: 'Discard missed run' };
  return t(names[action] || action.replaceAll('_', ' '));
}

/** Why a run failed, in plain words, with the technical text one click away. */
function OperationReason({ error }: { error?: string | null }): ReactElement {
  const explained = explainError(new Error(error ?? ''));
  return (
    <>
      <p>{explained.message}</p>
      {error && error !== explained.message && sourceMessage(error) !== explained.message && (
        <details className="error-details"><summary>{t('Details')}</summary><pre dir="auto">{error}</pre></details>)}
    </>
  );
}

function ActivityCard({ item }: { item: ActivityItem }): ReactElement {
  const { state, blocked, openDraft, command } = useStudio();
  if (item.kind === 'post' && item.draft) {
    const d = item.draft;
    return (
      <article className="panel activity-post" data-post-id={d.id}>
        <header className="activity-post-header"><TypeIcon type={d.type} />
          <div className="activity-main"><strong dir="auto">{d.source.name}</strong><span>{typeName(d.type)} · {formatDate(item.date)}</span></div>
          <Badge status={item.status} draft={d} /></header>
        {d.error && <p className="activity-error">{explainError(new Error(d.error)).message}</p>}
        <NetworkBadges draft={d} /><LiveStatus draft={d} /><InstagramResult draft={d} /><InstagramStats draft={d} />
        <div className="activity-post-content"><div className="activity-media"><MediaPreview draft={d} /></div><p className="activity-caption" dir="auto">{d.text}</p></div>
        <footer className="activity-post-actions">
          <button className="text-link" data-action="open-draft" onClick={() => openDraft(d.id)}><Icon name={editable(d) ? 'edit' : 'chevron'} /> {editable(d) ? t('Review post') : t('Open full post')}</button>
          <FacebookLink draft={d} /><InstagramLink draft={d} /><DiscardButton draft={d} />
        </footer>
      </article>
    );
  }
  const exists = state.schedules.some(s => s.id === item.scheduleId);
  const messages: Record<string, string> = {
    scheduled: item.mode === 'draft' ? t('Will prepare a draft for review.') : t('Will publish when its time arrives.'),
    waiting: t('Ready for the next check.'), overdue: t('Running late. It should go out on the next check.'),
    missed: t('This run is saved for recovery. Prepare a draft, review it, and publish when ready.'),
    failed: (item.error && explainError(new Error(item.error)).message) || t('The draft could not be prepared. Try preparing it again after fixing the issue.'),
  };
  return (
    <article className="panel activity-task">
      <header className="activity-post-header"><TypeIcon type={item.type ?? 'image'} />
        <div className="activity-main"><strong dir="auto">{item.name}</strong><span>{typeName(item.type ?? '')} · {formatDate(item.date)}</span></div>
        <Badge status={item.status} /></header>
      <p className="activity-help">{messages[item.status]}</p>
      <div className="activity-post-actions">
        {['missed', 'failed'].includes(item.status)
          ? <button className="btn secondary" data-action="recover-missed" disabled={blocked}
            onClick={() => void command({ action: 'recover_missed', missed_id: item.missedId || undefined, schedule_id: item.scheduleId, slot: item.slot },
              t('Preparing the missed draft…'), t('The missed run is ready to review.'))}><Icon name="edit" /> {t('Prepare missed draft')}</button>
          : null}
        {['missed', 'failed'].includes(item.status) && item.missedId ? <DiscardMissedButton missedId={item.missedId} /> : null}
        {exists && <a className="text-link" href="#schedule">{t('Edit schedule')} <Icon name="chevron" /></a>}
      </div>
    </article>
  );
}

export function ActivityPage(): ReactElement {
  const { state, blocked, command } = useStudio();
  const [filter, setFilter] = useState(() => location.hash.includes('filter=drafts') ? 'drafts' : 'all');
  const all = useMemo(() => activityItems(state), [state]);
  const filtered = filterActivity(all, filter);
  const failedOps = state.operations.filter(op => op.status === 'failed' && op.action !== 'missed_schedule');
  const filters: [string, string][] = [['all', t('All activity')], ['published', t('Published')], ['scheduled', t('Scheduled')], ['attention', t('Needs attention')], ['drafts', t('Drafts')]];
  const refresh = (action: string, label: string, done: string) => () => void command({ action }, label, done);
  return (
    <>
      <Heading title={t('Every post has a story.')} description={t('See what’s published, what’s on its way, and what needs a little attention.')}
        action={<button className="btn secondary" data-action="refresh" disabled={blocked} onClick={refresh('refresh', t('Refreshing publication status and stats…'), t('Activity refreshed'))}><Icon name="refresh" /> {t('Refresh')}</button>} />
      <div className="filter-bar activity-filters" role="group" aria-label={t('Filter activity')}>{filters.map(([value, label]) => (
        <button key={value} data-action="filter" aria-pressed={filter === value} className={filter === value ? 'selected' : ''} onClick={() => setFilter(value)}>{label} <span>{filterActivity(all, value).length + (value === 'attention' ? failedOps.length : 0)}</span></button>))}</div>
      {filter === 'attention' && <p className="activity-help">{t('Overdue tasks, missed runs, and posts needing review stay here until handled. Upcoming posts appear under Scheduled.')}</p>}
      <section className="activity-feed">{filtered.length ? filtered.map(item => <ActivityCard key={item.id} item={item} />)
        : <EmptyState icon="activity" title={filter === 'published' ? t('No published posts yet') : t('Nothing here right now')}
          description={filter === 'published' ? t('Posts published through Alfred Studio appear here with their saved content.') : t('Your posts and scheduled tasks will appear here.')} />}</section>
      {filter === 'attention' && failedOps.length > 0 && (
        <section className="panel operation-panel"><div className="section-title"><h2>{t('Recent workflow issues')}</h2></div>
          {failedOps.map(op => (
            <div className="operation-row" key={op.id}><span className="error-dot"></span><div><strong>{operationName(op.action)}</strong><OperationReason error={op.error} /></div><span className="muted">{formatDate(op.created_at)}</span></div>))}</section>)}
    </>
  );
}
