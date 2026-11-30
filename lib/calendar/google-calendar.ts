// Minimal Google Calendar API client (server only) for Trello #45 write-back.
// Auth: a Google service account (JSON key in GOOGLE_SERVICE_ACCOUNT_JSON) to which
// each person shares their calendar with "Make changes to events".
// No SDK dependency: JWT signed with node:crypto, REST calls with fetch.

import { createSign } from 'node:crypto'

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const API = 'https://www.googleapis.com/calendar/v3'
const SCOPE = 'https://www.googleapis.com/auth/calendar.events'
const TIMEOUT_MS = 6000

interface ServiceAccount {
  client_email: string
  private_key: string
}

export interface GoogleEventInput {
  summary: string
  description: string
  location?: string | null
  start: string // ISO instant
  end: string // ISO instant
  salesOsTaskId: string
}

export interface GoogleEvent {
  id: string
  calendarId: string
}

let cachedToken: { value: string; expiresAt: number } | null = null

export function readServiceAccount(env: Record<string, string | undefined> = process.env): ServiceAccount | null {
  const raw = env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim()
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<ServiceAccount>
    if (!parsed.client_email || !parsed.private_key) return null
    // Vercel may keep "\n" escaped in the key
    return { client_email: parsed.client_email, private_key: parsed.private_key.replace(/\\n/g, '\n') }
  } catch {
    return null
  }
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
}

async function accessToken(account: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  if (cachedToken && cachedToken.expiresAt - 60 > now) return cachedToken.value
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = base64url(JSON.stringify({ iss: account.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }))
  const signer = createSign('RSA-SHA256')
  signer.update(`${header}.${claims}`)
  const assertion = `${header}.${claims}.${base64url(signer.sign(account.private_key))}`
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`GOOGLE_AUTH_${response.status}`)
  const data = (await response.json()) as { access_token: string; expires_in: number }
  cachedToken = { value: data.access_token, expiresAt: now + (data.expires_in || 3600) }
  return data.access_token
}

async function api(account: ServiceAccount, method: string, path: string, body?: unknown): Promise<Response> {
  const token = await accessToken(account)
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!response.ok && !(method === 'DELETE' && (response.status === 404 || response.status === 410))) {
    throw new Error(`GOOGLE_API_${response.status}`)
  }
  return response
}

function eventBody(input: GoogleEventInput) {
  return {
    summary: input.summary,
    description: input.description,
    location: input.location || undefined,
    start: { dateTime: input.start, timeZone: 'Europe/Paris' },
    end: { dateTime: input.end, timeZone: 'Europe/Paris' },
    extendedProperties: { private: { salesOsTaskId: input.salesOsTaskId } },
  }
}

/** Events created by Sales OS for a task, found by their private property (no Airtable field). */
export async function findTaskEvents(account: ServiceAccount, calendarId: string, taskId: string): Promise<GoogleEvent[]> {
  const query = new URLSearchParams({ privateExtendedProperty: `salesOsTaskId=${taskId}`, showDeleted: 'false', maxResults: '10' })
  const response = await api(account, 'GET', `/calendars/${encodeURIComponent(calendarId)}/events?${query}`)
  const data = (await response.json()) as { items?: { id: string; status?: string }[] }
  return (data.items ?? []).filter((item) => item.status !== 'cancelled').map((item) => ({ id: item.id, calendarId }))
}

export async function insertEvent(account: ServiceAccount, calendarId: string, input: GoogleEventInput): Promise<void> {
  await api(account, 'POST', `/calendars/${encodeURIComponent(calendarId)}/events`, eventBody(input))
}

export async function patchEvent(account: ServiceAccount, event: GoogleEvent, input: GoogleEventInput): Promise<void> {
  await api(account, 'PATCH', `/calendars/${encodeURIComponent(event.calendarId)}/events/${encodeURIComponent(event.id)}`, eventBody(input))
}

export async function deleteEvent(account: ServiceAccount, event: GoogleEvent): Promise<void> {
  await api(account, 'DELETE', `/calendars/${encodeURIComponent(event.calendarId)}/events/${encodeURIComponent(event.id)}`)
}

/** Invitees, organizer and notes of one event occurrence, read with the API (the secret iCal address leaves them out). */
export interface GoogleEventDetails {
  iCalUID: string
  /** Start instant in ms (all-day: midnight UTC of the date) */
  startMs: number
  organizer: { name: string | null; email: string | null } | null
  attendees: { name: string | null; email: string | null; status: string | null; optional: boolean }[]
  description: string | null
  meetLink: string | null
}

interface ApiPerson { email?: string; displayName?: string; responseStatus?: string; optional?: boolean; resource?: boolean }
interface ApiEvent {
  iCalUID?: string
  status?: string
  start?: { dateTime?: string; date?: string }
  organizer?: ApiPerson
  attendees?: ApiPerson[]
  description?: string
  hangoutLink?: string
}

const RESPONSE_STATUS: Record<string, string> = {
  accepted: 'ACCEPTED', declined: 'DECLINED', tentative: 'TENTATIVE', needsAction: 'NEEDS-ACTION',
}

/** Occurrences between two instants (recurrences expanded), at most 5 pages of 250. */
export async function listEventDetails(account: ServiceAccount, calendarId: string, from: Date, to: Date): Promise<GoogleEventDetails[]> {
  const details: GoogleEventDetails[] = []
  let pageToken: string | undefined
  for (let page = 0; page < 5; page += 1) {
    const query = new URLSearchParams({
      timeMin: from.toISOString(),
      timeMax: to.toISOString(),
      singleEvents: 'true',
      maxResults: '250',
      fields: 'nextPageToken,items(iCalUID,status,start,organizer,attendees,description,hangoutLink)',
    })
    if (pageToken) query.set('pageToken', pageToken)
    const response = await api(account, 'GET', `/calendars/${encodeURIComponent(calendarId)}/events?${query}`)
    const data = (await response.json()) as { items?: ApiEvent[]; nextPageToken?: string }
    for (const item of data.items ?? []) {
      if (!item.iCalUID || item.status === 'cancelled') continue
      const start = item.start?.dateTime ?? (item.start?.date ? `${item.start.date}T00:00:00Z` : null)
      if (!start) continue
      details.push({
        iCalUID: item.iCalUID,
        startMs: Date.parse(start),
        organizer: item.organizer ? { name: item.organizer.displayName || null, email: item.organizer.email || null } : null,
        attendees: (item.attendees ?? [])
          .filter((person) => !person.resource)
          .map((person) => ({
            name: person.displayName || null,
            email: person.email || null,
            status: (person.responseStatus && RESPONSE_STATUS[person.responseStatus]) || null,
            optional: Boolean(person.optional),
          })),
        description: item.description || null,
        meetLink: item.hangoutLink || null,
      })
    }
    pageToken = data.nextPageToken
    if (!pageToken) break
  }
  return details
}
