import type { Draft, MissedRun, Network, Schedule, State } from '../../lib/state.ts';
import { locale, t } from '../i18n/i18n.ts';

export const dayNames = (): string[] => ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(day => t(day));
export const typeName = (type: string): string =>
  ({ image: t('Photo'), video: t('Video'), question: t('Question'), news: t('News post') } as Record<string, string>)[type] ?? type;
export const editable = (draft: Draft | undefined | null): boolean =>
  ['draft', 'scheduled', 'failed'].includes(draft?.status ?? '');
let displayZone = 'Asia/Jerusalem';
/** The studio timezone every shown time uses. Set by Layout before the pages draw. */
export const setDisplayZone = (zone: string): void => { displayZone = zone || 'Asia/Jerusalem'; };
/** A friendly timezone name: "Israel time" for Jerusalem, otherwise the long name from Intl. */
export function zoneName(zone: string): string {
  if (zone === 'Asia/Jerusalem') return t('Israel time');
  try {
    return new Intl.DateTimeFormat(locale(), { timeZone: zone, timeZoneName: 'long' }).formatToParts(new Date()).find(p => p.type === 'timeZoneName')?.value ?? zone;
  } catch { return zone; }
}
export const studioZone = (): string => displayZone;
/** The clock time (HH:MM) of a moment in the studio timezone. */
export const formatClock = (value: string | Date): string =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: displayZone }).format(new Date(value));
export const formatDate = (value: string | Date | null | undefined): string =>
  value ? new Intl.DateTimeFormat(locale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: displayZone }).format(new Date(value)) : '—';

export function zonedParts(date: Date, timezone: string): Record<string, string> {
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(p => [p.type, p.value])) as Record<string, string>;
}

const partsToUtc = (p: Record<string, string>): number =>
  Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!);
const partsText = (p: Record<string, string>): string => `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;

/** The moment when the clock in `zone` shows `value` (YYYY-MM-DDTHH:MM). */
export function inZone(value: string, zone: string): Date {
  const [date = '', time = ''] = value.split('T');
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let result = target;
  for (let i = 0; i < 3; i++) result += target - partsToUtc(zonedParts(new Date(result), zone));
  // Pick the first occurrence of a repeated fall-back time, like Python fold=0.
  const before = new Date(result - 36 * 3600000);
  const beforeOffset = partsToUtc(zonedParts(before, zone)) - before.getTime();
  const earlier = target - beforeOffset;
  if (earlier < result && partsText(zonedParts(new Date(earlier), zone)) === value) result = earlier;
  if (partsText(zonedParts(new Date(result), zone)) !== value)
    throw new Error(t('This local time does not exist because of a clock change. Choose another time.'));
  return new Date(result);
}

export function nextOccurrence(schedule: Schedule, now: Date = new Date()): Date | null {
  const parts = zonedParts(now, schedule.timezone);
  const base = new Date(Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!));
  for (let i = 0; i < 8; i++) {
    const date = new Date(base.getTime() + i * 86400000);
    if (!schedule.days.includes((date.getUTCDay() + 6) % 7)) continue;
    try {
      const result = inZone(`${date.toISOString().slice(0, 10)}T${schedule.time}`, schedule.timezone);
      if (result > now) return result;
    } catch { /* skip a nonexistent DST time */ }
  }
  return null;
}

/** Keep the latest occurrence visible while it is waiting for a late check. */
export function latestOccurrence(schedule: Schedule, now: Date = new Date()): { date: Date; slot: string } | null {
  if (!schedule.enabled) return null;
  const parts = zonedParts(now, schedule.timezone);
  const base = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!);
  const starts = schedule.starts_at || schedule.created_at;
  for (let i = 0; i < 8; i++) {
    const date = new Date(base - i * 86400000);
    if (!schedule.days.includes((date.getUTCDay() + 6) % 7)) continue;
    const day = date.toISOString().slice(0, 10);
    try {
      const time = inZone(`${day}T${schedule.time}`, schedule.timezone);
      if (time <= now && (!starts || time >= new Date(starts))) return { date: time, slot: `${day}@${schedule.time}` };
    } catch { /* skip a nonexistent DST time */ }
  }
  return null;
}

export interface ScheduleRun { date: Date; slot: string; status: string; error?: string | null }

export function scheduleRun(schedule: Schedule, drafts: Draft[] = [], now: Date = new Date(),
  missedRuns: Pick<MissedRun, 'schedule_id' | 'slot' | 'status'>[] = []): ScheduleRun | null {
  const latest = latestOccurrence(schedule, now);
  if (!latest) return null;
  if (latest.slot <= (schedule.last_slot || '')) {
    const draft = drafts.find(d => d.id === schedule.last_draft_id);
    return { ...latest,
      status: draft?.status === 'draft' && schedule.last_error ? 'failed' : draft?.status || schedule.last_status || 'running',
      error: draft?.error || schedule.last_error };
  }
  if (missedRuns.some(r => r.schedule_id === schedule.id && r.slot === latest.slot && r.status === 'discarded')) return { ...latest, status: 'discarded' };
  const age = now.getTime() - latest.date.getTime();
  return { ...latest, status: age > 24 * 3600000 ? 'missed' : age > 5 * 60000 ? 'overdue' : 'waiting' };
}

export interface DueTask { kind: 'draft' | 'schedule'; id: string; name: string | undefined; type: string; mode: string; date: Date; slot?: string }

export function dueTasks(state: Pick<State, 'drafts' | 'schedules'>, now: Date = new Date()): DueTask[] {
  const posts: DueTask[] = state.drafts
    .filter(d => d.status === 'scheduled' && d.scheduled_at && new Date(d.scheduled_at) <= now)
    .map(d => ({ kind: 'draft' as const, id: d.id, name: d.source.name, type: d.type, mode: 'publish', date: new Date(d.scheduled_at!) }));
  const schedules: DueTask[] = state.schedules.flatMap(s => {
    const run = scheduleRun(s, state.drafts, now);
    return run && ['waiting', 'overdue'].includes(run.status) && run.slot > (s.last_missed_slot || '')
      ? [{ kind: 'schedule' as const, id: s.id, name: s.name, type: s.type, mode: s.mode, date: run.date, slot: run.slot }] : [];
  });
  return [...posts, ...schedules].sort((a, b) => a.date.getTime() - b.date.getTime());
}

/** The networks a post can go to. Drafts and schedules without `targets` are older ones: Facebook only. */
export const NETWORKS: Network[] = ['facebook', 'instagram'];
export const INSTAGRAM_CAPTION_LIMIT = 2200;
export const postTargets = (item: { targets?: Network[] | null } | null | undefined): Network[] => {
  const chosen = Array.isArray(item?.targets) ? NETWORKS.filter(network => item!.targets!.includes(network)) : [];
  return chosen.length ? chosen : ['facebook'];
};
/** Instagram failed or is unconfirmed: the post needs a look even when Facebook worked. */
export const instagramProblem = (draft: Draft | undefined | null): boolean =>
  ['failed', 'uncertain'].includes(draft?.instagram?.status ?? '');

const SOURCE_HOSTS = ['drive.google.com', 'docs.google.com', 'www.facebook.com', 'facebook.com', 'www.instagram.com', 'instagram.com'];
export const sourceUrl = (value: string | null | undefined): string => {
  try { const u = new URL(String(value)); return u.protocol === 'https:' && SOURCE_HOSTS.includes(u.hostname) ? u.href : ''; }
  catch { return ''; }
};
export const newsUrl = (value: string | null | undefined): string => {
  try {
    const u = new URL(String(value));
    return u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443')
      && u.hostname.includes('.') && !/^(?:127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(u.hostname)
      && !/(?:\.local|\.localhost|\.internal)$/.test(u.hostname) ? u.href : '';
  } catch { return ''; }
};
