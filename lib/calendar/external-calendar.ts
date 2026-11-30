// Server-only reader of the external calendar (Trello #45).
// The external calendar (Google Calendar) is the source of truth for meetings;
// Sales OS only displays them, read-only, next to its own Tasks.
// The secret iCal address lives in GOOGLE_CALENDAR_ICS_URL (Vercel env), never in the client.

import { logger } from '@/lib/observability/logger'
import { eventsInWindow, parseIcs, type CalendarEvent } from './ics'

export interface ExternalCalendarEvent extends CalendarEvent {
  /** Owner first name of the calendar (display + Responsable filter), '' if unknown */
  owner: string
}

export type ExternalCalendarResult =
  | { status: 'disabled'; events: [] }
  | { status: 'ok'; events: ExternalCalendarEvent[] }
  | { status: 'error'; events: ExternalCalendarEvent[] }

interface CalendarSource {
  owner: string
  url: string
}

const REVALIDATE_SECONDS = 300
const PER_PERSON_PREFIX = 'GOOGLE_CALENDAR_ICS_URL_'

function ownerFromSuffix(suffix: string): string {
  const lower = suffix.toLowerCase().replace(/_/g, ' ')
  return lower.replace(/(^|[ -])\p{L}/gu, (match) => match.toUpperCase())
}

/**
 * One secret iCal address per person, from the environment (no Airtable field):
 * - GOOGLE_CALENDAR_ICS_URL (+ optional GOOGLE_CALENDAR_OWNER)
 * - GOOGLE_CALENDAR_ICS_URL_<PRENOM>, e.g. GOOGLE_CALENDAR_ICS_URL_LILIAN → owner "Lilian"
 * The owner is read from configuration only; no code depends on a given first name.
 */
export function externalCalendarSources(env: Record<string, string | undefined> = process.env): CalendarSource[] {
  const sources: CalendarSource[] = []
  const main = env.GOOGLE_CALENDAR_ICS_URL?.trim()
  if (main) sources.push({ owner: env.GOOGLE_CALENDAR_OWNER?.trim() || '', url: main })
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(PER_PERSON_PREFIX) || !value?.trim()) continue
    const suffix = key.slice(PER_PERSON_PREFIX.length)
    if (!suffix) continue
    sources.push({ owner: ownerFromSuffix(suffix), url: value.trim() })
  }
  return sources
}

export function isExternalCalendarConfigured(): boolean {
  return externalCalendarSources().length > 0
}

async function readSource(source: CalendarSource, from: Date, to: Date): Promise<ExternalCalendarEvent[] | null> {
  if (!/^https:\/\//i.test(source.url)) {
    logger.error('external_calendar_invalid_url', { owner: source.owner })
    return null
  }
  try {
    const response = await fetch(source.url, {
      next: { revalidate: REVALIDATE_SECONDS },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) {
      // Never log the URL: it is a secret
      logger.error('external_calendar_fetch_failed', { owner: source.owner, status: response.status })
      return null
    }
    const text = await response.text()
    if (!text.includes('BEGIN:VCALENDAR')) {
      logger.error('external_calendar_not_ics', { owner: source.owner })
      return null
    }
    return eventsInWindow(parseIcs(text), from, to).map((event) => ({
      ...event,
      id: `${source.owner}|${event.id}`,
      owner: source.owner,
    }))
  } catch (error) {
    logger.error('external_calendar_error', { owner: source.owner, message: error instanceof Error ? error.name : 'unknown' })
    return null
  }
}

/** Events of every configured calendar; 'error' if at least one could not be read (the others are still returned). */
export async function getExternalCalendarEvents(from: Date, to: Date): Promise<ExternalCalendarResult> {
  const sources = externalCalendarSources()
  if (sources.length === 0) return { status: 'disabled', events: [] }
  const results = await Promise.all(sources.map((source) => readSource(source, from, to)))
  const events = results
    .flatMap((result) => result ?? [])
    .sort((a, b) => a.start.localeCompare(b.start))
  return { status: results.some((result) => result === null) ? 'error' : 'ok', events }
}

/** Planning window: 2 months back, 6 months ahead. */
export function getExternalCalendarPlanningEvents(): Promise<ExternalCalendarResult> {
  const now = Date.now()
  return getExternalCalendarEvents(new Date(now - 62 * 86_400_000), new Date(now + 183 * 86_400_000))
}
