import type { ReactElement } from 'react';
import { Icon } from './icons.tsx';
import { locale, t } from '../i18n/i18n.ts';
import { openScheduleModal } from './ScheduleForm.tsx';
import { DraftThumb, TargetIcons, captionStart } from './Shared.tsx';
import { useTypeLabel } from './useTypeLabel.ts';
import { useStudio } from '../lib/studio.ts';
import { dayNames, formatClock, postTargets, studioZone, zonedParts } from '../lib/utils.ts';

/** Weekdays in the order the calendar shows them: Sunday first. Values are JS getUTCDay numbers. */
const SUNDAY_FIRST = [0, 1, 2, 3, 4, 5, 6];

/** The week at a glance: every enabled recurring schedule and the one-time posts of the coming 7 days. */
export function WeeklyCalendar({ now = new Date() }: { now?: Date } = {}): ReactElement {
  const studio = useStudio();
  const { state } = studio;
  const typeLabel = useTypeLabel();
  const zone = studioZone();
  const names = dayNames(); // Monday first; the saved day numbers are Monday = 0
  const today = zonedParts(now, zone);
  const todayUtc = Date.UTC(+today.year!, +today.month! - 1, +today.day!);
  const dayKey = (value: string | Date): string => {
    const p = zonedParts(new Date(value), zone);
    return `${p.year}-${p.month}-${p.day}`;
  };
  const dateLabel = new Intl.DateTimeFormat(locale(), { day: 'numeric', month: 'short', timeZone: 'UTC' });
  // Each weekday column shows its next date, counting from today (so the 7 columns cover the coming 7 days).
  const columns = SUNDAY_FIRST.map(weekday => {
    const ahead = (weekday - new Date(todayUtc).getUTCDay() + 7) % 7;
    const date = new Date(todayUtc + ahead * 86400000);
    return { weekday, date, key: date.toISOString().slice(0, 10), isToday: ahead === 0 };
  });
  const oneTime = state.drafts.filter(d => d.status === 'scheduled' && d.scheduled_at)
    .sort((a, b) => new Date(a.scheduled_at!).getTime() - new Date(b.scheduled_at!).getTime());
  return (
    <section className="panel week-panel">
      <div className="section-title"><div><h2>{t('Your weekly rhythm')}</h2><p>{t('Recurring schedules and one-time posts · each in its own local time')}</p></div></div>
      <div className="week-grid">{columns.map(col => {
        const index = (col.weekday + 6) % 7;
        const events = state.schedules.filter(s => s.enabled && s.days.includes(index));
        const posts = oneTime.filter(d => dayKey(d.scheduled_at!) === col.key);
        return (
          <div className={`week-day${col.isToday ? ' today' : ''}`} key={col.weekday} data-weekday={col.weekday} data-date={col.key}
            aria-current={col.isToday ? 'date' : undefined}>
            <div className="week-day-label"><b>{names[index]}</b>
              <em className="week-date">{dateLabel.format(col.date)}{col.isToday && <span className="today-mark"> · {t('Today')}</span>}</em>
              <span>{events.length + posts.length || '—'}</span></div>
            {events.map(s => (
              <button className={`week-event ${s.type}`} key={s.id} data-action="edit-schedule" data-id={s.id} disabled={studio.blocked} onClick={() => openScheduleModal(studio, s.id)}><span><Icon name={s.type} />{s.time}</span><strong dir="auto">{s.name}</strong>
                <small><span className="post-type-name" dir="auto">{typeLabel(s.type, s.post_type_id)}</span> · {s.mode === 'draft' ? t('Draft') : t('Publish')} <TargetIcons targets={postTargets(s)} /></small></button>))}
            {posts.map(d => (
              <button className={`week-event one-time ${d.type}`} key={d.id} data-action="open-draft" data-id={d.id} onClick={() => studio.openDraft(d.id)}>
                <span><DraftThumb draft={d} />{formatClock(d.scheduled_at!)}</span><strong dir="auto">{captionStart(d) || d.source.name}</strong>
                <small>{t('One-time post')} <TargetIcons targets={postTargets(d)} /></small></button>))}
          </div>);
      })}</div>
    </section>
  );
}
