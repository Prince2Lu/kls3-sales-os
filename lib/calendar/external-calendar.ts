// Server-only reader of the external calendar (Trello #45).
// The external calendar (Google Calendar) is the source of truth for meetings;
// Sales OS only displays them, read-only, next to its own Tasks.
// The secret iCal address lives in GOOGLE_CALENDAR_ICS_URL (Vercel env), never in the client.

import { logger } from '@/lib/observability/logger'
import { cleanNotes, eventsInWindow, parseIcs, type CalendarEvent } from './ics'
import { listCalendarEvents, listEventDetails, readServiceAccount, type GoogleEventDetails } from './google-calendar'
import { calendarIdForOwner } from './meeting-sync'

export interface ExternalCalendarEvent extends CalendarEvent {
  /** Owner first name of the calendar (display + Responsable filter), '' if unknown */
  owner: string
}

export type ExternalCalendarResult =
  | { status: 'disabled'; events: [] }
  | { status: 'ok'; events: ExternalCalendarEvent[] }
  | { status: 'error'; events: ExternalCalendarEvent[]; failures: ExternalCalendarFailure[] }

/** Non-secret diagnostic shown to managers: which agenda failed and why (never the URL). */
export interface ExternalCalendarFailure {
  owner: string
  code: string
}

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

/** Tolerate common copy-paste variants: spaces, surrounding quotes, webcal:// scheme. */
export function normalizeCalendarUrl(raw: string): string | null {
  const url = raw.trim().replace(/^["'<]+|["'>]+$/g, '').trim().replace(/^webcals?:\/\//i, 'https://')
  if (!/^https:\/\/[^\s]+$/i.test(url)) return null
  try {
    new URL(url)
    return url
  } catch {
    return null
  }
}

/**
 * The secret iCal address leaves out invitees and organizer. When the person's calendar is also
 * shared with the service account (GOOGLE_CALENDAR_ID[_<PRENOM>]), read them with the API and
 * merge them by iCal UID + start. Any API failure keeps the iCal data as is.
 */
async function withApiDetails(events: CalendarEvent[], owner: string, from: Date, to: Date): Promise<CalendarEvent[]> {
  const account = readServiceAccount()
  const calendarId = calendarIdForOwner(owner)
  if (!account || !calendarId || events.length === 0) return events
  let details: GoogleEventDetails[]
  try {
    details = await listEventDetails(account, calendarId, from, to)
  } catch (error) {
    logger.error('external_calendar_details_failed', { owner, message: error instanceof Error ? error.message : 'unknown' })
    return events
  }
  return mergeEventDetails(events, details)
}

function isCalendarAddress(email: string | null | undefined): boolean {
  return Boolean(email && /@group\.calendar\.google\.com$/i.test(email))
}

export function mergeEventDetails(events: CalendarEvent[], details: GoogleEventDetails[]): CalendarEvent[] {
  const byOccurrence = new Map(details.map((detail) => [`${detail.iCalUID}|${detail.startMs}`, detail]))
  const byUid = new Map<string, GoogleEventDetails>()
  for (const detail of details) if (!byUid.has(detail.iCalUID)) byUid.set(detail.iCalUID, detail)
  return events.map((event) => {
    const detail = byOccurrence.get(`${event.uid}|${Date.parse(event.start)}`) ?? byUid.get(event.uid)
    if (!detail) return event
    return {
      ...event,
      // A shared calendar is its own organizer when nobody was invited: not a person, not shown
      organizer: isCalendarAddress(detail.organizer?.email) ? event.organizer : detail.organizer ?? event.organizer,
      attendees: detail.attendees.length > 0 ? detail.attendees : event.attendees,
      description: event.description ?? cleanNotes(detail.description?.replace(/\n*SALESOS:rec[A-Za-z0-9]+\s*$/, '')),
      url: event.url ?? detail.meetLink,
    }
  })
}

type SourceResult = { events: ExternalCalendarEvent[] } | { code: string }

function withOwner(events: CalendarEvent[], owner: string): ExternalCalendarEvent[] {
  return events.map((event) => ({ ...event, id: `${owner}|${event.id}`, owner }))
}

/**
 * Live read with the API when the person's calendar is shared with the service account
 * (GOOGLE_CALENDAR_ID[_<PRENOM>]): a new or moved RDV shows at the next page load.
 * Google refreshes the secret iCal address only every few hours, so it is the fallback.
 */
async function readSourceLive(source: CalendarSource, from: Date, to: Date): Promise<ExternalCalendarEvent[] | null> {
  const account = readServiceAccount()
  const calendarId = calendarIdForOwner(source.owner)
  if (!account || !calendarId) return null
  try {
    return withOwner(await listCalendarEvents(account, calendarId, from, to), source.owner)
  } catch (error) {
    logger.error('external_calendar_live_failed', { owner: source.owner, message: error instanceof Error ? error.message : 'unknown' })
    return null
  }
}

async function readSource(source: CalendarSource, from: Date, to: Date): Promise<SourceResult> {
  const live = await readSourceLive(source, from, to)
  if (live) return { events: live }
  const url = normalizeCalendarUrl(source.url)
  if (!url) {
    logger.error('external_calendar_invalid_url', { owner: source.owner })
    return { code: 'ADRESSE_INVALIDE' }
  }
  try {
    const response = await fetch(url, {
      next: { revalidate: REVALIDATE_SECONDS },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) {
      // Never log the URL: it is a secret
      logger.error('external_calendar_fetch_failed', { owner: source.owner, status: response.status })
      return { code: `HTTP_${response.status}` }
    }
    // Decode as UTF-8 explicitly: accents must survive whatever charset the response announces
    const text = new TextDecoder('utf-8').decode(await response.arrayBuffer())
    if (!text.includes('BEGIN:VCALENDAR')) {
      logger.error('external_calendar_not_ics', { owner: source.owner })
      return { code: 'PAS_UN_AGENDA_ICAL' }
    }
    const parsed = eventsInWindow(parseIcs(text), from, to)
    const enriched = await withApiDetails(parsed, source.owner, from, to)
    return { events: withOwner(enriched, source.owner) }
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown'
    logger.error('external_calendar_error', { owner: source.owner, message: name })
    return { code: name === 'TimeoutError' || name === 'AbortError' ? 'DELAI_DEPASSE' : `ERREUR_${name.toUpperCase()}` }
  }
}

/** Events of every configured calendar; 'error' if at least one could not be read (the others are still returned). */
export async function getExternalCalendarEvents(from: Date, to: Date): Promise<ExternalCalendarResult> {
  const sources = externalCalendarSources()
  if (sources.length === 0) return { status: 'disabled', events: [] }
  const results = await Promise.all(sources.map((source) => readSource(source, from, to)))
  const events = results
    .flatMap((result) => ('events' in result ? result.events : []))
    .sort((a, b) => a.start.localeCompare(b.start))
  const failures = results.flatMap((result, index) =>
    'code' in result ? [{ owner: sources[index].owner, code: result.code }] : []
  )
  return failures.length > 0 ? { status: 'error', events, failures } : { status: 'ok', events }
}

/** Planning window: 2 months back, 6 months ahead. */
export function getExternalCalendarPlanningEvents(): Promise<ExternalCalendarResult> {
  const now = Date.now()
  return getExternalCalendarEvents(new Date(now - 62 * 86_400_000), new Date(now + 183 * 86_400_000))
}
