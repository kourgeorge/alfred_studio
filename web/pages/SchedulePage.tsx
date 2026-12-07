import type { ReactElement } from 'react';
import type { Schedule } from '../../lib/state.ts';
import { Icon } from '../components/icons.tsx';
import { t } from '../i18n/i18n.ts';
import { WeeklyCalendar } from '../components/WeeklyCalendar.tsx';
import { DraftRow } from '../components/DraftRow.tsx';
import { PauseAllSwitch, PauseBanner } from '../components/PauseAll.tsx';
import { useTypeLabel } from '../components/useTypeLabel.ts';
import { openScheduleModal } from '../components/ScheduleForm.tsx';
import { networkNames, Badge, EmptyState, Heading, TargetIcons, TypeIcon } from '../components/Shared.tsx';
import { useStudio } from '../lib/studio.ts';
import { zoneName, dayNames, formatDate, postTargets, scheduleRun } from '../lib/utils.ts';

function ScheduleCard({ schedule: s }: { schedule: Schedule }): ReactElement {
  const studio = useStudio();
  const { state, blocked, command } = studio;
  const typeLabel = useTypeLabel();
  const run = scheduleRun(s, state.drafts);
  const targets = postTargets(s);
  const message = run?.error || ({
    waiting: t('Waiting for the next check.'),
    overdue: t('This run is late. It can still catch up within 24 hours.'),
    missed: t('This run needs review. Open Needs attention in Activity to prepare a missed draft.'),
  } as Record<string, string>)[run?.status ?? ''] || t('Latest run');
  return (
    <article className={`schedule-card ${s.enabled ? '' : 'paused-card'}`}><TypeIcon type={s.type} />
      <div className="schedule-card-main">
        <div><h3 dir="auto">{s.name}</h3><TargetIcons targets={targets} />
          <span className={`badge ${s.enabled ? 'active' : 'paused'}`}><i></i>{s.enabled ? t('Active') : t('Paused')}</span></div>
        <ul className="schedule-chips">
          <li className="chip post-type-name" dir="auto">{typeLabel(s.type, s.post_type_id)}</li>
          <li className="chip">{s.days.map(d => dayNames()[d]).join(', ')}</li>
          <li className="chip">{s.time}</li>
          <li className="chip">{zoneName(s.timezone)}</li>
          <li className="chip">{s.mode === 'draft' ? t('Prepare a draft') : t('Publish automatically')}</li>
          {targets.includes('instagram') && <li className="chip">{targets.map(n => networkNames[n]).join(' + ')}</li>}
          {s.instructions && <li className="chip schedule-instructions-marker" title={s.instructions}>{t('Extra instructions')}</li>}
        </ul>
        {run && <div className="schedule-run"><Badge status={run.status} /><span>{formatDate(run.date)} · {message}</span></div>}
      </div>
      <div className="schedule-card-actions">
        <button className="icon-btn" data-action="edit-schedule" data-id={s.id} aria-label={t('Edit {name}', { name: s.name })} disabled={blocked} onClick={() => openScheduleModal(studio, s.id)}><Icon name="edit" /></button>
        <button className={`switch ${s.enabled ? 'on' : ''}`} role="switch" aria-checked={s.enabled} aria-label={t('Enable {name}', { name: s.name })} data-action="toggle-schedule" data-id={s.id} disabled={blocked}
          onClick={() => void command({ action: 'toggle_schedule', schedule_id: s.id, enabled: !s.enabled }, t('Updating your schedule…'), s.enabled ? t('Schedule paused') : t('Schedule resumed'))}><span></span></button>
      </div>
    </article>
  );
}

export function SchedulePage(): ReactElement {
  const studio = useStudio();
  const { state, blocked } = studio;
  const queued = state.drafts.filter(d => d.status === 'scheduled').sort((a, b) => new Date(a.scheduled_at ?? 0).getTime() - new Date(b.scheduled_at ?? 0).getTime());
  const lateRuns = state.schedules.filter(s => ['overdue', 'missed'].includes(scheduleRun(s, state.drafts)?.status ?? ''));
  return (
    <>
      <Heading title={t('A little planning. A lot of freedom.')}
        description={state.scheduler?.last_finished_at ? t('Checks every minute · last post ran {date}', { date: formatDate(state.scheduler.last_finished_at) }) : t('Checks every minute · No post has run yet')}
        action={<><PauseAllSwitch /><button className="btn primary" data-action="new-schedule" disabled={blocked} onClick={() => openScheduleModal(studio)}><Icon name="plus" /> {t('Add a schedule')}</button></>} />
      <PauseBanner />
      {lateRuns.length > 0 && (
        <div className="schedule-info schedule-warning" role="alert"><Icon name="info" />
          <div><strong>{t('Some posts missed their time.')}</strong>
            <span>{t('They will go out on the next check, or open Needs attention in Activity to prepare a missed draft.')}</span></div></div>)}
      <WeeklyCalendar />
      <section className="schedules-list"><div className="section-title"><h2>{t('Recurring schedules')} <span className="count-chip">{state.schedules.length}</span></h2></div>
        {state.schedules.length ? state.schedules.map(s => <ScheduleCard key={s.id} schedule={s} />)
          : <EmptyState icon="calendar" title={t('Make room for consistency')} description={t('Add your first schedule. You can prepare drafts or publish automatically.')} />}</section>
      {queued.length > 0 && (
        <section className="panel"><div className="section-title"><h2>{t('One-time posts')}</h2><span className="muted">{t('Ready for their moment')}</span></div>
          {queued.map(d => <div className="one-time-row" key={d.id}><DraftRow draft={d} /><span className="muted">{formatDate(d.scheduled_at)}</span></div>)}</section>)}
    </>
  );
}
