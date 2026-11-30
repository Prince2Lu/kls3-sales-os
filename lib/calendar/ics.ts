// Minimal iCalendar (RFC 5545) reader for the Planning (Trello #45).
// Read-only: turns a Google Calendar "secret iCal address" into events for a
// date window. Supports single events, all-day events, TZID times, and simple
// recurrences (DAILY / WEEKLY / MONTHLY / YEARLY with INTERVAL, COUNT, UNTIL,
// BYDAY for WEEKLY), EXDATE and RECURRENCE-ID overrides. Anything more exotic
// is shown at its first occurrence only, never invented.

export interface CalendarEvent {
  /** Stable id for one occurrence: UID + start instant */
  id: string
  uid: string
  title: string
  location: string | null
  start: string // ISO instant
  end: string | null // ISO instant
  allDay: boolean
  /** Sales OS task id when the event was created from Sales OS (marker in DESCRIPTION) */
  salesOsTaskId: string | null
  /** Event notes, without the Sales OS technical marker */
  description: string | null
  organizer: CalendarPerson | null
  attendees: CalendarAttendee[]
  url: string | null
}

export interface CalendarPerson {
  name: string | null
  email: string | null
}

export interface CalendarAttendee extends CalendarPerson {
  /** ACCEPTED | DECLINED | TENTATIVE | NEEDS-ACTION | DELEGATED */
  status: string | null
  optional: boolean
}

interface IcsDate {
  /** UTC instant in ms */
  ms: number
  allDay: boolean
  /** Wall-clock parts, used to repeat a time across DST changes */
  wall: { y: number; m: number; d: number; h: number; mi: number; s: number }
  tzid: string | null
  utc: boolean
}

interface RawEvent {
  uid: string
  summary: string
  location: string | null
  description: string | null
  organizer: CalendarPerson | null
  attendees: CalendarAttendee[]
  url: string | null
  status: string | null
  start: IcsDate
  end: IcsDate | null
  rrule: Record<string, string> | null
  exdates: number[]
  recurrenceId: number | null
}

const DEFAULT_TZ = 'Europe/Paris'
const MAX_OCCURRENCES = 1000

/** Unfold folded lines (RFC 5545 §3.1). */
function unfold(text: string): string[] {
  return text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n')
}

function unescapeText(value: string): string {
  return value
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
}

/** Offset (ms) between a time zone's wall clock and UTC at a given instant. */
function tzOffsetMs(instantMs: number, timeZone: string): number {
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    })
  } catch {
    return tzOffsetMs(instantMs, DEFAULT_TZ)
  }
  const parts = formatter.formatToParts(new Date(instantMs))
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0)
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return asUtc - Math.floor(instantMs / 1000) * 1000
}

/** Wall-clock time in a time zone → UTC instant (ms). */
export function zonedWallToUtc(
  wall: { y: number; m: number; d: number; h: number; mi: number; s: number },
  timeZone: string
): number {
  const guess = Date.UTC(wall.y, wall.m - 1, wall.d, wall.h, wall.mi, wall.s)
  let result = guess - tzOffsetMs(guess, timeZone)
  result = guess - tzOffsetMs(result, timeZone)
  return result
}

function parseIcsDate(value: string, params: Record<string, string>): IcsDate | null {
  const match = value.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/)
  if (!match) return null
  const wall = {
    y: Number(match[1]), m: Number(match[2]), d: Number(match[3]),
    h: Number(match[4] ?? 0), mi: Number(match[5] ?? 0), s: Number(match[6] ?? 0),
  }
  const allDay = params.VALUE === 'DATE' || match[4] === undefined
  const utc = match[7] === 'Z'
  const tzid = params.TZID || null
  let ms: number
  if (utc) ms = Date.UTC(wall.y, wall.m - 1, wall.d, wall.h, wall.mi, wall.s)
  else ms = zonedWallToUtc(wall, tzid || DEFAULT_TZ)
  return { ms, allDay, wall, tzid, utc }
}

function parseLine(line: string): { name: string; params: Record<string, string>; value: string } | null {
  const colon = line.search(/:(?=(?:[^"]*"[^"]*")*[^"]*$)/)
  if (colon < 0) return null
  const head = line.slice(0, colon)
  const value = line.slice(colon + 1)
  const [rawName, ...rawParams] = head.split(';')
  const params: Record<string, string> = {}
  for (const param of rawParams) {
    const eq = param.indexOf('=')
    if (eq > 0) params[param.slice(0, eq).toUpperCase()] = param.slice(eq + 1).replace(/^"|"$/g, '')
  }
  return { name: rawName.toUpperCase(), params, value }
}

function personFrom(value: string, params: Record<string, string>): CalendarPerson {
  const email = value.trim().replace(/^mailto:/i, '') || null
  return { name: params.CN ? unescapeText(params.CN) : null, email: email && email.includes('@') ? email : null }
}

const SALES_OS_MARKER_LINE = /\n*SALESOS:rec[A-Za-z0-9]+\s*$/

/**
 * Repair UTF-8 text that was read as Latin-1 somewhere upstream ("DÃ©couverte" → "Découverte").
 * Only applied when the text looks double-encoded and re-decodes as valid UTF-8; anything else is left as is.
 */
export function repairMojibake(text: string): string {
  if (!/[Â-ô][\u0080-¿]/.test(text)) return text
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code > 0xff) return text
    bytes[index] = code
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return text
  }
}

const HTML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
/** Google's "Join with Google Meet" block, between two -::~:~::~ separator lines */
const MEET_BLOCK = /-::~[:~]*::-[\s\S]*?(?:-::~[:~]*::-|$)/g

/** Readable notes: Google stores descriptions as HTML and appends a Meet block; keep only the text written by people. */
export function cleanNotes(raw: string | null | undefined): string | null {
  if (!raw) return null
  let text = raw.replace(/\r\n?/g, '\n').replace(MEET_BLOCK, '')
  if (/<\/?[a-z][^>]*>/i.test(text)) {
    text = text
      .replace(/\n/g, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li[^>]*>/gi, '\n• ')
      .replace(/<\/li>/gi, '')
      .replace(/<\/(p|div|ul|ol|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  }
  text = text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&([a-z]+);/gi, (match, name) => HTML_ENTITIES[name.toLowerCase()] ?? match)
    .replace(/[ \t ]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
  return text.trim() || null
}

/** First Google Meet / visio link found in raw notes (used when the event has no URL). */
export function meetLink(raw: string | null | undefined): string | null {
  return raw?.match(/https:\/\/meet\.google\.com\/[a-z0-9-]+/i)?.[0] ?? null
}

export function parseIcs(text: string): RawEvent[] {
  const events: RawEvent[] = []
  let current: Partial<RawEvent> | null = null
  let depth = 0 // nested components inside VEVENT (VALARM)

  for (const rawLine of unfold(text)) {
    if (!rawLine) continue
    const line = repairMojibake(rawLine)
    if (line === 'BEGIN:VEVENT') {
      current = { exdates: [], rrule: null, recurrenceId: null, location: null, description: null, organizer: null, attendees: [], url: null, status: null, summary: '' }
      depth = 0
      continue
    }
    if (!current) continue
    if (line.startsWith('BEGIN:')) { depth += 1; continue }
    if (line.startsWith('END:') && line !== 'END:VEVENT') { depth -= 1; continue }
    if (line === 'END:VEVENT') {
      if (current.uid && current.start) events.push(current as RawEvent)
      current = null
      continue
    }
    if (depth > 0) continue

    const parsed = parseLine(line)
    if (!parsed) continue
    const { name, params, value } = parsed
    switch (name) {
      case 'UID': current.uid = value.trim(); break
      case 'SUMMARY': current.summary = unescapeText(value); break
      case 'LOCATION': current.location = unescapeText(value) || null; break
      case 'DESCRIPTION': current.description = unescapeText(value) || null; break
      case 'URL': current.url = value.trim() || null; break
      case 'ORGANIZER': current.organizer = personFrom(value, params); break
      case 'ATTENDEE':
        current.attendees!.push({
          ...personFrom(value, params),
          status: params.PARTSTAT?.toUpperCase() || null,
          optional: params.ROLE?.toUpperCase() === 'OPT-PARTICIPANT',
        })
        break
      case 'STATUS': current.status = value.trim().toUpperCase(); break
      case 'DTSTART': current.start = parseIcsDate(value, params) ?? undefined; break
      case 'DTEND': current.end = parseIcsDate(value, params); break
      case 'RRULE': {
        const rule: Record<string, string> = {}
        for (const part of value.split(';')) {
          const [key, val] = part.split('=')
          if (key && val) rule[key.toUpperCase()] = val
        }
        current.rrule = rule
        break
      }
      case 'EXDATE':
        for (const item of value.split(',')) {
          const date = parseIcsDate(item, params)
          if (date) current.exdates!.push(date.ms)
        }
        break
      case 'RECURRENCE-ID': {
        const date = parseIcsDate(value, params)
        if (date) current.recurrenceId = date.ms
        break
      }
    }
  }
  return events
}

const WEEKDAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

function addWall(
  wall: IcsDate['wall'],
  unit: 'day' | 'month' | 'year',
  amount: number
): IcsDate['wall'] {
  const base = new Date(Date.UTC(wall.y, wall.m - 1, wall.d))
  if (unit === 'day') base.setUTCDate(base.getUTCDate() + amount)
  if (unit === 'month') base.setUTCMonth(base.getUTCMonth() + amount)
  if (unit === 'year') base.setUTCFullYear(base.getUTCFullYear() + amount)
  return { ...wall, y: base.getUTCFullYear(), m: base.getUTCMonth() + 1, d: base.getUTCDate() }
}

function wallToMs(start: IcsDate, wall: IcsDate['wall']): number {
  if (start.utc) return Date.UTC(wall.y, wall.m - 1, wall.d, wall.h, wall.mi, wall.s)
  return zonedWallToUtc(wall, start.tzid || DEFAULT_TZ)
}

/** Start instants of a recurring event, from DTSTART up to windowEnd. */
function expandStarts(event: RawEvent, windowEnd: number): number[] {
  const rule = event.rrule
  if (!rule) return [event.start.ms]
  const freq = rule.FREQ
  const interval = Math.max(1, Number(rule.INTERVAL) || 1)
  const count = rule.COUNT ? Number(rule.COUNT) : Infinity
  const until = rule.UNTIL ? parseIcsDate(rule.UNTIL, {})?.ms ?? Infinity : Infinity
  const limit = Math.min(until, windowEnd)
  const starts: number[] = []

  const push = (ms: number) => {
    if (ms < event.start.ms) return true
    if (ms > limit || starts.length >= count) return false
    starts.push(ms)
    return starts.length < MAX_OCCURRENCES
  }

  if (freq === 'WEEKLY') {
    const byDay = (rule.BYDAY || WEEKDAY_CODES[new Date(Date.UTC(event.start.wall.y, event.start.wall.m - 1, event.start.wall.d)).getUTCDay()])
      .split(',')
      .map((code) => WEEKDAY_CODES.indexOf(code.slice(-2)))
      .filter((day) => day >= 0)
      .sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
    // Monday of DTSTART's week (wall clock)
    const startDay = new Date(Date.UTC(event.start.wall.y, event.start.wall.m - 1, event.start.wall.d)).getUTCDay()
    let weekStart = addWall(event.start.wall, 'day', -((startDay + 6) % 7))
    for (let guard = 0; guard < 5000; guard += 1) {
      for (const day of byDay) {
        const wall = addWall(weekStart, 'day', (day + 6) % 7)
        if (!push(wallToMs(event.start, wall))) return starts
      }
      weekStart = addWall(weekStart, 'day', 7 * interval)
    }
    return starts
  }

  const unit = freq === 'DAILY' ? 'day' : freq === 'MONTHLY' ? 'month' : freq === 'YEARLY' ? 'year' : null
  if (!unit) return [event.start.ms]
  for (let index = 0; index < 5000; index += 1) {
    const wall = addWall(event.start.wall, unit, index * interval)
    if (unit !== 'day' && wall.d !== event.start.wall.d) continue // e.g. 31st in a short month
    if (!push(wallToMs(event.start, wall))) return starts
  }
  return starts
}

/**
 * Events overlapping [from, to). Cancelled events and excluded occurrences are
 * dropped; modified occurrences (RECURRENCE-ID) replace the original one.
 */
export function eventsInWindow(raw: RawEvent[], from: Date, to: Date): CalendarEvent[] {
  const fromMs = from.getTime()
  const toMs = to.getTime()
  const overrides = new Map<string, RawEvent>()
  for (const event of raw) {
    if (event.recurrenceId !== null) overrides.set(`${event.uid}|${event.recurrenceId}`, event)
  }

  const result: CalendarEvent[] = []
  const add = (event: RawEvent, startMs: number) => {
    if (event.status === 'CANCELLED') return
    const duration = event.end ? event.end.ms - event.start.ms : event.start.allDay ? 86_400_000 : 0
    const endMs = startMs + Math.max(0, duration)
    if (startMs >= toMs || (endMs || startMs) < fromMs) return
    if (endMs === startMs && startMs < fromMs) return
    result.push({
      id: `${event.uid}|${startMs}`,
      uid: event.uid,
      title: event.summary || 'Sans titre',
      location: event.location,
      start: new Date(startMs).toISOString(),
      end: duration > 0 ? new Date(endMs).toISOString() : null,
      allDay: event.start.allDay,
      salesOsTaskId: event.description?.match(/SALESOS:(rec[A-Za-z0-9]+)/)?.[1] ?? null,
      description: cleanNotes(event.description?.replace(SALES_OS_MARKER_LINE, '')),
      organizer: event.organizer,
      attendees: event.attendees,
      url: event.url || meetLink(event.description),
    })
  }

  for (const event of raw) {
    if (event.recurrenceId !== null) continue
    const excluded = new Set(event.exdates)
    for (const startMs of expandStarts(event, toMs)) {
      if (excluded.has(startMs)) continue
      const override = overrides.get(`${event.uid}|${startMs}`)
      if (override) continue // added below with its own times
      add(event, startMs)
    }
  }
  for (const override of overrides.values()) add(override, override.start.ms)

  return result.sort((a, b) => a.start.localeCompare(b.start))
}
