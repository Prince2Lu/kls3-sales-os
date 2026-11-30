// Server-only reader of the external calendar (Trello #45).
// The external calendar (Google Calendar) is the source of truth for meetings;
// Sales OS only displays them, read-only, next to its own Tasks.
// The secret iCal address lives in GOOGLE_CALENDAR_ICS_URL (Vercel env), never in the client.

import { logger } from '@/lib/observability/logger'
import { eventsInWindow, parseIcs, type CalendarEvent } from './ics'

export type ExternalCalendarResult =
  | { status: 'disabled'; events: [] }
  | { status: 'ok'; events: CalendarEvent[] }
  | { status: 'error'; events: [] }

const REVALIDATE_SECONDS = 300

export function isExternalCalendarConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CALENDAR_ICS_URL?.trim())
}

/** Owner label shown on external events (optional config, display only). */
export function externalCalendarOwner(): string | null {
  return process.env.GOOGLE_CALENDAR_OWNER?.trim() || null
}

export async function getExternalCalendarEvents(from: Date, to: Date): Promise<ExternalCalendarResult> {
  const url = process.env.GOOGLE_CALENDAR_ICS_URL?.trim()
  if (!url) return { status: 'disabled', events: [] }
  if (!/^https:\/\//i.test(url)) {
    logger.error('external_calendar_invalid_url')
    return { status: 'error', events: [] }
  }

  try {
    const response = await fetch(url, {
      next: { revalidate: REVALIDATE_SECONDS },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) {
      // Never log the URL: it is a secret
      logger.error('external_calendar_fetch_failed', { status: response.status })
      return { status: 'error', events: [] }
    }
    const text = await response.text()
    if (!text.includes('BEGIN:VCALENDAR')) {
      logger.error('external_calendar_not_ics')
      return { status: 'error', events: [] }
    }
    return { status: 'ok', events: eventsInWindow(parseIcs(text), from, to) }
  } catch (error) {
    logger.error('external_calendar_error', { message: error instanceof Error ? error.name : 'unknown' })
    return { status: 'error', events: [] }
  }
}

/** Planning window: 2 months back, 6 months ahead. */
export function getExternalCalendarPlanningEvents(): Promise<ExternalCalendarResult> {
  const now = Date.now()
  return getExternalCalendarEvents(new Date(now - 62 * 86_400_000), new Date(now + 183 * 86_400_000))
}
