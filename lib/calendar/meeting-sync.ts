// Trello #45: copy Sales OS meetings (Tasks of type MEETING) to the owner's Google Calendar,
// so they show in Thunderbird / iPhone. Sales OS stays the source for these meetings:
// create, reschedule and cancel in Sales OS update the Google event. Never blocks the CRM:
// any Google failure is logged and reported as 'error', the Task is saved anyway.
// No Airtable field: the link is the event's private property salesOsTaskId.

import { logger } from '@/lib/observability/logger'
import type { Task } from '@/types/domain'
import {
  deleteEvent,
  findTaskEvents,
  insertEvent,
  patchEvent,
  readServiceAccount,
  type GoogleEvent,
  type GoogleEventInput,
} from './google-calendar'

export type MeetingSyncStatus = 'synced' | 'skipped' | 'error'

const PER_PERSON_PREFIX = 'GOOGLE_CALENDAR_ID_'
const DEFAULT_DURATION_MIN = 60
/** Marker read back from the iCal feed to avoid showing the meeting twice in the Planning. */
export const SALES_OS_MARKER = 'SALESOS:'

function normalizeName(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[\s_-]+/g, '').toLowerCase()
}

/**
 * Writable calendars per owner, from the environment:
 * GOOGLE_CALENDAR_ID (+ GOOGLE_CALENDAR_OWNER) and GOOGLE_CALENDAR_ID_<PRENOM>.
 */
export function writableCalendars(env: Record<string, string | undefined> = process.env): { owner: string; calendarId: string }[] {
  const calendars: { owner: string; calendarId: string }[] = []
  const main = env.GOOGLE_CALENDAR_ID?.trim()
  if (main && env.GOOGLE_CALENDAR_OWNER?.trim()) calendars.push({ owner: env.GOOGLE_CALENDAR_OWNER.trim(), calendarId: main })
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(PER_PERSON_PREFIX) || !value?.trim()) continue
    const owner = key.slice(PER_PERSON_PREFIX.length)
    if (owner) calendars.push({ owner, calendarId: value.trim() })
  }
  return calendars
}

export function calendarIdForOwner(owner: string | null | undefined, env: Record<string, string | undefined> = process.env): string | null {
  if (!owner) return null
  const wanted = normalizeName(owner)
  return writableCalendars(env).find((calendar) => normalizeName(calendar.owner) === wanted)?.calendarId ?? null
}

export interface MeetingContext {
  title: string // e.g. "Jean Dupont — Étude Martin"
  link: string | null
}

export function buildEventInput(task: Task, context: MeetingContext): GoogleEventInput {
  const start = new Date(task.dueAt!)
  const end = new Date(start.getTime() + DEFAULT_DURATION_MIN * 60_000)
  const description = [
    task.notes?.trim() || null,
    context.link ? `Fiche Sales OS : ${context.link}` : null,
    `Créé depuis Sales OS. Pour déplacer ou annuler ce RDV, faites-le dans Sales OS.`,
    `${SALES_OS_MARKER}${task.id}`,
  ].filter(Boolean).join('\n\n')
  return {
    summary: context.title ? `RDV — ${context.title}` : 'RDV',
    description,
    start: start.toISOString(),
    end: end.toISOString(),
    salesOsTaskId: task.id,
  }
}

/**
 * Bring Google in line with the task:
 * - MEETING with a date, not cancelled → event in the owner's calendar (created or updated)
 * - otherwise (cancelled, type changed, no date) → events removed
 * Events left in another configured calendar (owner changed) are removed.
 */
export async function syncMeetingTask(
  task: Task,
  loadContext: (task: Task) => Promise<MeetingContext>
): Promise<MeetingSyncStatus> {
  const account = readServiceAccount()
  const calendars = writableCalendars()
  if (!account || calendars.length === 0) return 'skipped'

  const wanted = task.type === 'MEETING' && task.status !== 'CANCELLED' && Boolean(task.dueAt)
  const targetCalendar = wanted ? calendarIdForOwner(task.owner) : null

  try {
    const existing: GoogleEvent[] = []
    for (const { calendarId } of calendars) {
      existing.push(...(await findTaskEvents(account, calendarId, task.id)))
    }
    if (!wanted && existing.length === 0) return 'skipped'

    const keep = targetCalendar ? existing.find((event) => event.calendarId === targetCalendar) : undefined
    for (const event of existing) {
      if (event !== keep) await deleteEvent(account, event)
    }
    if (!targetCalendar) return existing.length > 0 ? 'synced' : 'skipped'

    const input = buildEventInput(task, await loadContext(task))
    if (keep) await patchEvent(account, keep, input)
    else await insertEvent(account, targetCalendar, input)
    return 'synced'
  } catch (error) {
    // Never log calendar ids or keys
    logger.error('meeting_calendar_sync_failed', {
      taskId: task.id,
      code: error instanceof Error ? error.message.slice(0, 40) : 'unknown',
    })
    return 'error'
  }
}

/** True when an update could change the Google copy of a meeting. */
export function shouldSyncTaskUpdate(
  before: Pick<Task, 'type'> | null,
  input: { type?: string; dueAt?: string; status?: string; owner?: string; notes?: string; contactId?: string },
  after: Pick<Task, 'type'>
): boolean {
  const touched = ['type', 'dueAt', 'status', 'owner', 'notes', 'contactId'].some(
    (key) => (input as Record<string, unknown>)[key] !== undefined
  )
  if (!touched) return false
  return after.type === 'MEETING' || before?.type === 'MEETING' || input.type !== undefined
}
