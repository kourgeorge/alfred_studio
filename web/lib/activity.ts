import type { Draft, MissedRun, State } from '../../lib/state.ts';
import { inZone, instagramProblem, nextOccurrence, scheduleRun } from './utils.ts';

export interface ActivityItem {
  kind: 'post' | 'task';
  id: string;
  status: string;
  date: string | Date | null | undefined;
  attention: boolean;
  // A plain draft: listed under the Drafts filter only.
  plainDraft?: boolean;
  // Posts
  draft?: Draft;
  // Tasks
  missedId?: string | null;
  scheduleId?: string;
  slot?: string | null;
  name?: string;
  type?: string;
  mode?: string;
  error?: string | null;
}

type Activityfilter = 'all' | 'published' | 'attention' | 'scheduled' | string;
const time = (value: string | Date | null | undefined): number => new Date(value ?? 0).getTime();

/** Posts, missed runs and upcoming schedule runs in one list, newest first. */
export function activityItems(
  state: Pick<State, 'drafts' | 'schedules' | 'operations' | 'missed_runs'>, now: Date = new Date(),
): ActivityItem[] {
  const records = new Map<string, ActivityItem>();
  const postItem = (draft: Draft): ActivityItem => {
    const status = draft.status === 'scheduled' && now.getTime() - time(draft.scheduled_at) > 5 * 60000
      ? 'overdue' : draft.status;
    return { kind: 'post', id: draft.id, draft, status,
      date: draft.published_at || draft.scheduled_at || draft.created_at,
      attention: !['published', 'scheduled'].includes(status) || instagramProblem(draft) };
  };
  const drafts = new Map(state.drafts.map(d => [d.id, d]));
  const recovered = new Set<string>();
  const missed = new Map<string, Omit<Partial<MissedRun>, 'id'> & { id: string | null; schedule_id: string; slot: string }>(
    (state.missed_runs || []).map(r => [`${r.schedule_id}:${r.slot}`, { ...r }]));
  // Older installations only kept missed receipts in the operation log.
  for (const op of state.operations) {
    if (op.action !== 'missed_schedule' || !op.slot || !op.schedule_id) continue;
    const s = state.schedules.find(item => item.id === op.schedule_id);
    if (!s || missed.has(`${s.id}:${op.slot}`)) continue;
    missed.set(`${s.id}:${op.slot}`, { id: null, schedule_id: s.id, name: s.name, type: s.type, mode: s.mode,
      timezone: s.timezone, slot: op.slot, status: 'missed',
      scheduled_at: inZone(op.slot.replace('@', 'T'), s.timezone).toISOString() });
  }
  for (const run of missed.values()) {
    if (run.status === 'discarded') { recovered.add(`${run.schedule_id}:${run.slot}`); continue; }
    const draft = drafts.get(run.draft_id || run.id || '');
    if (draft) {
      recovered.add(`${run.schedule_id}:${run.slot}`);
      if (['deleted', 'discarded'].includes(draft.status)) continue;
      records.set(`post:${draft.id}`, postItem(draft));
    } else {
      records.set(`schedule:${run.schedule_id}:${run.slot}`, { kind: 'task', id: `missed:${run.schedule_id}:${run.slot}`,
        missedId: run.id, scheduleId: run.schedule_id, slot: run.slot, name: run.name, type: run.type, mode: run.mode,
        status: run.status === 'failed' ? 'failed' : 'missed', error: run.error, date: run.scheduled_at, attention: true });
    }
  }
  for (const draft of state.drafts) {
    if (['deleted', 'discarded'].includes(draft.status)) continue;
    if (draft.status === 'draft') {
      if (!records.has(`post:${draft.id}`)) records.set(`post:${draft.id}`, { ...postItem(draft), attention: false, plainDraft: true });
      continue;
    }
    records.set(`post:${draft.id}`, postItem(draft));
  }
  for (const schedule of state.schedules.filter(s => s.enabled)) {
    const run = scheduleRun(schedule, state.drafts, now, state.missed_runs);
    const pending = Boolean(run && ['waiting', 'overdue', 'missed'].includes(run.status) && !recovered.has(`${schedule.id}:${run.slot}`));
    const date = pending ? run!.date : nextOccurrence(schedule, now);
    const key = pending ? `schedule:${schedule.id}:${run!.slot}` : `next:${schedule.id}`;
    if (date && !records.has(key)) records.set(key, { kind: 'task', id: key, scheduleId: schedule.id,
      slot: pending ? run!.slot : null, name: schedule.name, type: schedule.type, mode: schedule.mode,
      status: pending ? run!.status : 'scheduled', date,
      attention: Boolean(pending && ['overdue', 'missed'].includes(run!.status)) });
  }
  return [...records.values()].sort((a, b) => time(b.date) - time(a.date));
}

export function filterActivity(items: ActivityItem[], filter: Activityfilter): ActivityItem[] {
  if (filter === 'drafts') return items.filter(item => item.plainDraft);
  items = items.filter(item => !item.plainDraft);
  if (filter === 'published') return items.filter(item => item.status === 'published');
  if (filter === 'attention') return items.filter(item => item.attention);
  // Upcoming work reads best in the order it will happen.
  if (filter === 'scheduled') return items.filter(item => ['scheduled', 'waiting', 'overdue'].includes(item.status))
    .sort((a, b) => time(a.date) - time(b.date));
  return items;
}
