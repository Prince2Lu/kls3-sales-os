// Airtable API client
// Provides server-side data access functions
// NEVER import this in client components

import { cache } from 'react'
import { unstable_cache } from 'next/cache'
import { getTableUrl, getHeaders, TABLE_NAMES } from './config'
import { formulaString } from './formula'
import { shouldSyncTaskUpdate, syncMeetingTask, type MeetingContext } from '@/lib/calendar/meeting-sync'
import type {
  AirtableRecord,
  AirtableListResponse,
  AirtableBusinessLineFields,
  AirtableCompanyFields,
  AirtableContactFields,
  AirtableOpportunityFields,
  AirtableActivityFields,
  AirtableTaskFields,
  AirtableValueEventFields,
  AirtableGoalFields,
  AirtableStageHistoryFields,
  AirtableUserFields,
  AirtableColdCallTargetFields,
  AirtableCallStatusHistoryFields,
  AirtableRelationshipFields,
  AirtableImportBatchFields,
  AirtableEmailSuppressionFields,
  AirtableEmailCampaignFields,
  AirtableEmailRecipientFields,
  AirtableEmailEventFields,
} from './types'
import {
  mapBusinessLine,
  mapCompany,
  mapContact,
  mapOpportunity,
  mapActivity,
  mapTask,
  mapValueEvent,
  mapGoal,
  mapStageHistory,
  mapUser,
  mapColdCallTarget,
  mapCallStatusHistory,
  mapRelationship,
  mapImportBatch,
  mapEmailSuppression,
  mapEmailCampaign,
  mapEmailRecipient,
  mapEmailEvent,
} from './mappers'

import type {
  BusinessLine,
  Company,
  Contact,
  Opportunity,
  Activity,
  Task,
  ValueEvent,
  Goal,
  StageHistory,
  User,
  ColdCallTarget,
  CallStatusHistory,
  Relationship,
  CallStatus,
  Owner,
  RelationshipType,
  RelationshipStatus,
  RelationshipImportance,
  ImportBatch,
  EmailSuppression,
  EmailSuppressionReason,
  EmailCampaign,
  EmailRecipient,
  EmailEvent,
  EmailRecipientStatus,
} from '@/types/domain'

// ============================================================================
// ERROR HANDLING
// ============================================================================

export class AirtableError extends Error {
  constructor(
    message: string,
    public statusCode?: number,
    public details?: unknown
  ) {
    super(message)
    this.name = 'AirtableError'
  }
}

async function handleAirtableResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let errorDetails: any = {}
    try {
      const parsed = JSON.parse(await response.text())
      errorDetails = parsed.error || parsed
    } catch {
      // Body is not JSON (or unreadable): keep empty details
    }

    throw new AirtableError(
      `Airtable API error: ${response.statusText}`,
      response.status,
      errorDetails
    )
  }
  return response.json()
}

// ============================================================================
// HTTP LAYER (rate limit: 5 req/s per base, 429 then 30 s lockout)
// ============================================================================

const MAX_CONCURRENT_REQUESTS = 4
const RETRY_DELAYS_MS = [1000, 2000, 4000]
const MAX_RETRY_AFTER_MS = 30000

let activeRequests = 0
const waitingRequests: Array<() => void> = []

async function acquireRequestSlot(): Promise<void> {
  if (activeRequests < MAX_CONCURRENT_REQUESTS) {
    activeRequests++
    return
  }
  // The slot is handed over directly by releaseRequestSlot
  await new Promise<void>((resolve) => waitingRequests.push(resolve))
}

function releaseRequestSlot(): void {
  const next = waitingRequests.shift()
  if (next) next()
  else activeRequests--
}

function getRetryDelayMs(response: Response, attempt: number): number {
  const retryAfter = response.headers.get('Retry-After')
  if (retryAfter) {
    const seconds = Number(retryAfter)
    const delay = Number.isFinite(seconds)
      ? seconds * 1000
      : Date.parse(retryAfter) - Date.now()
    if (Number.isFinite(delay)) {
      return Math.min(Math.max(delay, 0), MAX_RETRY_AFTER_MS)
    }
  }
  return RETRY_DELAYS_MS[attempt]
}

/**
 * Single entry point for every HTTP call to Airtable.
 * - At most MAX_CONCURRENT_REQUESTS in flight per server instance
 * - Retries 429 (any method) and 5xx (GET only: a failed write may have
 *   been applied, replaying it could create duplicates)
 * Never logs the URL (formulas may contain emails), headers or bodies.
 */
export async function airtableFetch(
  url: string,
  init: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
    body?: string
    cache?: RequestCache
  } = {}
): Promise<Response> {
  const method = init.method ?? 'GET'

  for (let attempt = 0; ; attempt++) {
    await acquireRequestSlot()
    let response: Response
    try {
      response = await fetch(url, { ...init, method, headers: getHeaders() })
    } finally {
      releaseRequestSlot()
    }

    const retryable =
      response.status === 429 || (method === 'GET' && response.status >= 500)
    if (!retryable || attempt >= RETRY_DELAYS_MS.length) {
      return response
    }

    const delay = getRetryDelayMs(response, attempt)
    await response.body?.cancel().catch(() => {})
    console.warn(
      `[airtable] ${method} ${response.status}, retry ${attempt + 1}/${RETRY_DELAYS_MS.length} in ${delay}ms`
    )
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
}

// ============================================================================
// READ CACHING
// ============================================================================

/**
 * Deduplicates identical reads within one server render (React.cache scope).
 * Keyed on serialized arguments because callers pass fresh option objects.
 * Outside a render (Server Actions, Route Handlers, scripts) it is a no-op.
 */
function dedupeRead<TArgs extends unknown[], TResult>(
  read: (...args: TArgs) => Promise<TResult>
): (...args: TArgs) => Promise<TResult> {
  const getRenderStore = cache(() => new Map<string, Promise<TResult>>())
  return (...args) => {
    const store = getRenderStore()
    const key = JSON.stringify(args)
    let pending = store.get(key)
    if (!pending) {
      pending = read(...args)
      store.set(key, pending)
    }
    return pending
  }
}

export const AIRTABLE_CACHE_TAGS = {
  BUSINESS_LINES: 'airtable:business-lines',
  GOALS: 'airtable:goals',
  USERS: 'airtable:users',
} as const

const REFERENCE_CACHE_SECONDS = 300

/**
 * Cross-request cache (5 min + tag) for reference tables only.
 * Operational tables must never go through this.
 * Falls back to a direct read outside the Next.js runtime (tsx scripts),
 * where the incremental cache does not exist.
 */
function cacheReference<TArgs extends unknown[], TResult>(
  read: (...args: TArgs) => Promise<TResult>,
  keyParts: string[],
  tag: string
): (...args: TArgs) => Promise<TResult> {
  if (!process.env.NEXT_RUNTIME) return read
  return unstable_cache(read, keyParts, {
    revalidate: REFERENCE_CACHE_SECONDS,
    tags: [tag],
  })
}

// ============================================================================
// GENERIC FETCH FUNCTIONS
// ============================================================================

async function fetchRecords<TFields>(
  tableName: string,
  options?: {
    filterByFormula?: string
    sort?: Array<{ field: string; direction: 'asc' | 'desc' }>
    maxRecords?: number
  }
): Promise<AirtableRecord<TFields>[]> {
  let allRecords: AirtableRecord<TFields>[] = []
  let offset: string | undefined

  do {
    const url = new URL(getTableUrl(tableName))

    if (options?.filterByFormula) {
      url.searchParams.set('filterByFormula', options.filterByFormula)
    }

    if (options?.sort) {
      options.sort.forEach((sort, index) => {
        url.searchParams.set(`sort[${index}][field]`, sort.field)
        url.searchParams.set(`sort[${index}][direction]`, sort.direction)
      })
    }

    if (options?.maxRecords) {
      url.searchParams.set('maxRecords', options.maxRecords.toString())
    }

    url.searchParams.set('pageSize', '100')

    if (offset) {
      url.searchParams.set('offset', offset)
    }

    const response = await airtableFetch(url.toString())

    const data =
      await handleAirtableResponse<AirtableListResponse<TFields>>(response)

    allRecords = allRecords.concat(data.records)
    offset = data.offset

    // If maxRecords is specified and we've reached it, stop
    if (options?.maxRecords && allRecords.length >= options.maxRecords) {
      allRecords = allRecords.slice(0, options.maxRecords)
      break
    }
  } while (offset)

  return allRecords
}

async function fetchRecordById<TFields>(
  tableName: string,
  recordId: string
): Promise<AirtableRecord<TFields>> {
  const url = `${getTableUrl(tableName)}/${recordId}`

  const response = await airtableFetch(url)

  return handleAirtableResponse<AirtableRecord<TFields>>(response)
}

// ============================================================================
// BUSINESS_LINES
// ============================================================================

async function getBusinessLinesUncached(): Promise<BusinessLine[]> {
  const records = await fetchRecords<AirtableBusinessLineFields>(
    TABLE_NAMES.BUSINESS_LINES,
    {
      filterByFormula: '{Active} = TRUE()',
    }
  )
  return records.map(mapBusinessLine)
}
export const getBusinessLines = dedupeRead(
  cacheReference(getBusinessLinesUncached, ['airtable', 'business-lines'], AIRTABLE_CACHE_TAGS.BUSINESS_LINES)
)

async function getBusinessLineByIdUncached(id: string): Promise<BusinessLine> {
  const record = await fetchRecordById<AirtableBusinessLineFields>(
    TABLE_NAMES.BUSINESS_LINES,
    id
  )
  return mapBusinessLine(record)
}
export const getBusinessLineById = dedupeRead(
  cacheReference(getBusinessLineByIdUncached, ['airtable', 'business-line-by-id'], AIRTABLE_CACHE_TAGS.BUSINESS_LINES)
)

async function getBusinessLineByCodeUncached(
  code: string
): Promise<BusinessLine | null> {
  const records = await fetchRecords<AirtableBusinessLineFields>(
    TABLE_NAMES.BUSINESS_LINES,
    {
      filterByFormula: `{Code} = ${formulaString(code)}`,
      maxRecords: 1,
    }
  )
  return records.length > 0 ? mapBusinessLine(records[0]) : null
}
export const getBusinessLineByCode = dedupeRead(
  cacheReference(getBusinessLineByCodeUncached, ['airtable', 'business-line-by-code'], AIRTABLE_CACHE_TAGS.BUSINESS_LINES)
)

// ============================================================================
// COMPANIES
// ============================================================================

async function getCompaniesUncached(options?: {
  importBatchId?: string
  maxRecords?: number
}): Promise<Company[]> {
  const records = await fetchRecords<AirtableCompanyFields>(
    TABLE_NAMES.COMPANIES,
    {
      sort: [{ field: 'Created At', direction: 'desc' }],
      maxRecords: options?.maxRecords,
    }
  )

  const filteredRecords = options?.importBatchId
    ? records.filter((record) =>
        record.fields['Import Batch']?.includes(options.importBatchId!)
      )
    : records

  return filteredRecords.map(mapCompany)
}
export const getCompanies = dedupeRead(getCompaniesUncached)

async function getCompanyByIdUncached(id: string): Promise<Company> {
  const record = await fetchRecordById<AirtableCompanyFields>(
    TABLE_NAMES.COMPANIES,
    id
  )
  return mapCompany(record)
}
export const getCompanyById = dedupeRead(getCompanyByIdUncached)

// ============================================================================
// CONTACTS
// ============================================================================

async function getContactsUncached(options?: {
  companyId?: string
  importBatchId?: string
  maxRecords?: number
}): Promise<Contact[]> {
  const records = await fetchRecords<AirtableContactFields>(
    TABLE_NAMES.CONTACTS,
    {
      sort: [{ field: 'Created At', direction: 'desc' }],
      maxRecords: options?.maxRecords,
    }
  )

  // Filter in-memory since Airtable formula filtering on linked records is unreliable
  let filteredRecords = records
  if (options?.companyId) {
    const companyId = options.companyId
    filteredRecords = filteredRecords.filter(record =>
      record.fields.Company?.includes(companyId)
    )
  }

  if (options?.importBatchId) {
    const importBatchId = options.importBatchId
    filteredRecords = filteredRecords.filter(record =>
      record.fields['Import Batch']?.includes(importBatchId)
    )
  }

  return filteredRecords.map(mapContact)
}
export const getContacts = dedupeRead(getContactsUncached)

async function getContactByIdUncached(id: string): Promise<Contact> {
  const record = await fetchRecordById<AirtableContactFields>(
    TABLE_NAMES.CONTACTS,
    id
  )
  return mapContact(record)
}
export const getContactById = dedupeRead(getContactByIdUncached)

// ============================================================================
// OPPORTUNITIES
// ============================================================================

async function getOpportunitiesUncached(options?: {
  businessLineId?: string
  companyId?: string
  owner?: string
  stage?: string
  maxRecords?: number
}): Promise<Opportunity[]> {
  const filters: string[] = []

  // Only use formula filtering for non-linked-record fields
  if (options?.owner) {
    filters.push(`{Owner} = ${formulaString(options.owner)}`)
  }

  if (options?.stage) {
    filters.push(`{Stage} = ${formulaString(options.stage)}`)
  }

  const filterByFormula =
    filters.length > 0 ? `AND(${filters.join(', ')})` : undefined

  const records = await fetchRecords<AirtableOpportunityFields>(
    TABLE_NAMES.OPPORTUNITIES,
    {
      filterByFormula,
      sort: [{ field: 'Updated At', direction: 'desc' }],
      maxRecords: options?.maxRecords,
    }
  )

  // Filter linked records in-memory since Airtable formula filtering is unreliable
  let filteredRecords = records

  if (options?.businessLineId) {
    const businessLineId = options.businessLineId
    filteredRecords = filteredRecords.filter(record =>
      record.fields['Business Line']?.includes(businessLineId)
    )
  }

  if (options?.companyId) {
    const companyId = options.companyId
    filteredRecords = filteredRecords.filter(record =>
      record.fields.Company?.includes(companyId)
    )
  }

  return filteredRecords.map(mapOpportunity)
}
export const getOpportunities = dedupeRead(getOpportunitiesUncached)

async function getOpportunityByIdUncached(id: string): Promise<Opportunity> {
  const record = await fetchRecordById<AirtableOpportunityFields>(
    TABLE_NAMES.OPPORTUNITIES,
    id
  )
  return mapOpportunity(record)
}
export const getOpportunityById = dedupeRead(getOpportunityByIdUncached)

// ============================================================================
// ACTIVITIES
// ============================================================================

async function getActivitiesUncached(options?: {
  opportunityId?: string
  contactId?: string
  maxRecords?: number
}): Promise<Activity[]> {
  const records = await fetchRecords<AirtableActivityFields>(
    TABLE_NAMES.ACTIVITIES,
    {
      sort: [{ field: 'Date', direction: 'desc' }],
      maxRecords: options?.maxRecords,
    }
  )

  // Filter linked records in-memory since Airtable formula filtering is unreliable
  let filteredRecords = records

  if (options?.opportunityId) {
    const opportunityId = options.opportunityId
    filteredRecords = filteredRecords.filter(record =>
      record.fields.Opportunity?.includes(opportunityId)
    )
  }

  if (options?.contactId) {
    const contactId = options.contactId
    filteredRecords = filteredRecords.filter(record =>
      record.fields.Contact?.includes(contactId)
    )
  }

  return filteredRecords.map(mapActivity)
}
export const getActivities = dedupeRead(getActivitiesUncached)

async function getActivityByIdUncached(id: string): Promise<Activity> {
  const record = await fetchRecordById<AirtableActivityFields>(
    TABLE_NAMES.ACTIVITIES,
    id
  )
  return mapActivity(record)
}
export const getActivityById = dedupeRead(getActivityByIdUncached)

// ============================================================================
// TASKS
// ============================================================================

async function getTasksUncached(options?: {
  opportunityId?: string
  contactId?: string
  coldCallTargetId?: string
  status?: string
  owner?: string
  maxRecords?: number
}): Promise<Task[]> {
  const filters: string[] = []

  // Only use formula filtering for non-linked-record fields
  if (options?.status) {
    filters.push(`{Status} = ${formulaString(options.status)}`)
  }

  if (options?.owner) {
    filters.push(`{Owner} = ${formulaString(options.owner)}`)
  }

  const filterByFormula =
    filters.length > 0 ? `AND(${filters.join(', ')})` : undefined

  const records = await fetchRecords<AirtableTaskFields>(TABLE_NAMES.TASKS, {
    filterByFormula,
    sort: [{ field: 'Due At', direction: 'asc' }],
    maxRecords: options?.maxRecords,
  })

  // Filter linked records in-memory since Airtable formula filtering is unreliable
  let filteredRecords = records

  if (options?.opportunityId) {
    const opportunityId = options.opportunityId
    filteredRecords = filteredRecords.filter(record =>
      record.fields.Opportunity?.includes(opportunityId)
    )
  }

  if (options?.contactId) {
    const contactId = options.contactId
    filteredRecords = filteredRecords.filter(record =>
      record.fields.Contact?.includes(contactId)
    )
  }
  if (options?.coldCallTargetId) {
    const targetId = options.coldCallTargetId
    filteredRecords = filteredRecords.filter(record => record.fields['Cold Call Target']?.includes(targetId))
  }

  return filteredRecords.map(mapTask)
}
export const getTasks = dedupeRead(getTasksUncached)

async function getTaskByIdUncached(id: string): Promise<Task> {
  const record = await fetchRecordById<AirtableTaskFields>(
    TABLE_NAMES.TASKS,
    id
  )
  return mapTask(record)
}
export const getTaskById = dedupeRead(getTaskByIdUncached)

// ============================================================================
// VALUE_EVENTS
// ============================================================================

async function getValueEventsUncached(options?: {
  businessLineId?: string
  opportunityId?: string
  status?: string
  maxRecords?: number
}): Promise<ValueEvent[]> {
  const filters: string[] = []

  // Only use formula filtering for non-linked-record fields
  if (options?.status) {
    filters.push(`{Status} = ${formulaString(options.status)}`)
  }

  const filterByFormula =
    filters.length > 0 ? `AND(${filters.join(', ')})` : undefined

  const records = await fetchRecords<AirtableValueEventFields>(
    TABLE_NAMES.VALUE_EVENTS,
    {
      filterByFormula,
      sort: [{ field: 'Event Date', direction: 'desc' }],
      maxRecords: options?.maxRecords,
    }
  )

  // Filter linked records in-memory since Airtable formula filtering is unreliable
  let filteredRecords = records

  if (options?.businessLineId) {
    const businessLineId = options.businessLineId
    filteredRecords = filteredRecords.filter(record =>
      record.fields['Business Line']?.includes(businessLineId)
    )
  }

  if (options?.opportunityId) {
    const opportunityId = options.opportunityId
    filteredRecords = filteredRecords.filter(record =>
      record.fields.Opportunity?.includes(opportunityId)
    )
  }

  return filteredRecords.map(mapValueEvent)
}
export const getValueEvents = dedupeRead(getValueEventsUncached)

async function getValueEventByIdUncached(id: string): Promise<ValueEvent> {
  const record = await fetchRecordById<AirtableValueEventFields>(
    TABLE_NAMES.VALUE_EVENTS,
    id
  )
  return mapValueEvent(record)
}
export const getValueEventById = dedupeRead(getValueEventByIdUncached)

// ============================================================================
// GOALS
// ============================================================================

async function getGoalsUncached(options?: {
  businessLineId?: string
}): Promise<Goal[]> {
  const records = await fetchRecords<AirtableGoalFields>(TABLE_NAMES.GOALS, {})

  // Filter linked records in-memory since Airtable formula filtering is unreliable
  let filteredRecords = records

  if (options?.businessLineId) {
    const businessLineId = options.businessLineId
    filteredRecords = records.filter(record =>
      record.fields['Business Line']?.includes(businessLineId)
    )
  }

  return filteredRecords.map(mapGoal)
}
export const getGoals = dedupeRead(
  cacheReference(getGoalsUncached, ['airtable', 'goals'], AIRTABLE_CACHE_TAGS.GOALS)
)

async function getGoalByIdUncached(id: string): Promise<Goal> {
  const record = await fetchRecordById<AirtableGoalFields>(
    TABLE_NAMES.GOALS,
    id
  )
  return mapGoal(record)
}
export const getGoalById = dedupeRead(
  cacheReference(getGoalByIdUncached, ['airtable', 'goal-by-id'], AIRTABLE_CACHE_TAGS.GOALS)
)

// ============================================================================
// STAGE_HISTORY
// ============================================================================

async function getStageHistoryUncached(options?: {
  opportunityId?: string
  maxRecords?: number
}): Promise<StageHistory[]> {
  const records = await fetchRecords<AirtableStageHistoryFields>(
    TABLE_NAMES.STAGE_HISTORY,
    {
      sort: [{ field: 'Changed At', direction: 'desc' }],
      maxRecords: options?.maxRecords,
    }
  )

  // Filter linked records in-memory since Airtable formula filtering is unreliable
  let filteredRecords = records

  if (options?.opportunityId) {
    const opportunityId = options.opportunityId
    filteredRecords = records.filter(record =>
      record.fields.Opportunity?.includes(opportunityId)
    )
  }

  // mapStageHistory returns null for invalid records (missing Opportunity)
  // Filter them out before returning
  return filteredRecords.map(mapStageHistory).filter((sh): sh is StageHistory => sh !== null)
}
export const getStageHistory = dedupeRead(getStageHistoryUncached)

async function getStageHistoryByIdUncached(id: string): Promise<StageHistory> {
  const record = await fetchRecordById<AirtableStageHistoryFields>(
    TABLE_NAMES.STAGE_HISTORY,
    id
  )
  const mapped = mapStageHistory(record)

  if (!mapped) {
    throw new AirtableError(`STAGE_HISTORY record ${id} is invalid (missing Opportunity link)`, 404)
  }

  return mapped
}
export const getStageHistoryById = dedupeRead(getStageHistoryByIdUncached)

// ============================================================================
// WRITE OPERATIONS
// ============================================================================

// Tables whose Owner / Changed By / Created By single select holds a user's name.
// Writing them with typecast lets Airtable add the option for a newly created
// salesperson (USERS row) on first use, so nobody edits the select by hand.
// The name itself is always checked against active USERS before writing.
const OWNER_SELECT_TABLES: ReadonlySet<string> = new Set([
  TABLE_NAMES.OPPORTUNITIES, TABLE_NAMES.ACTIVITIES, TABLE_NAMES.TASKS, TABLE_NAMES.STAGE_HISTORY,
  TABLE_NAMES.COLD_CALL_TARGETS, TABLE_NAMES.CALL_STATUS_HISTORY, TABLE_NAMES.RELATIONSHIPS,
  TABLE_NAMES.EMAIL_CAMPAIGNS,
])

// Helper to create a record
async function createRecord<TFields>(
  tableName: string,
  fields: Partial<TFields>,
  options?: { typecast?: boolean }
): Promise<AirtableRecord<TFields>> {
  const url = getTableUrl(tableName)

  const response = await airtableFetch(url, {
    method: 'POST',
    body: JSON.stringify({
      fields,
      ...(options?.typecast || OWNER_SELECT_TABLES.has(tableName) ? { typecast: true } : {}),
    }),
  })

  const data = await handleAirtableResponse<{ records?: AirtableRecord<TFields>[] }>(response)

  // Airtable returns single record creation differently
  if ('id' in data && 'fields' in data) {
    return data as AirtableRecord<TFields>
  }

  throw new AirtableError('Unexpected response format from Airtable create')
}

// Helper to update a record
async function updateRecord<TFields>(
  tableName: string,
  recordId: string,
  fields: Partial<TFields>
): Promise<AirtableRecord<TFields>> {
  const url = `${getTableUrl(tableName)}/${recordId}`

  const response = await airtableFetch(url, {
    method: 'PATCH',
    body: JSON.stringify({ fields, ...(OWNER_SELECT_TABLES.has(tableName) ? { typecast: true } : {}) }),
  })

  return handleAirtableResponse<AirtableRecord<TFields>>(response)
}

// ============================================================================
// COMPANIES - WRITE
// ============================================================================

export interface CreateCompanyInput {
  name: string
  primaryBusinessLineId?: string
  website?: string
  industry?: string
  addressLine1?: string
  addressLine2?: string
  postalCode?: string
  city?: string
  country?: string
  phone?: string
  email?: string
  vatNumber?: string
  intraCommunityVatNumber?: string
  registryNumber?: string
  notaryCount?: number
  importBatchId?: string
  companySize?: string
  linkedin?: string
  notes?: string
}

export async function createCompany(
  input: CreateCompanyInput
): Promise<Company> {
  const now = new Date().toISOString()

  const blValue = input.primaryBusinessLineId
    ? [input.primaryBusinessLineId]
    : undefined

  const fields: Partial<AirtableCompanyFields> = {
    Name: input.name,
    'Primary Business Line': blValue,
    Website: input.website,
    Industry: input.industry,
    'Address Line 1': input.addressLine1,
    'Address Line 2': input.addressLine2,
    'Postal Code': input.postalCode,
    City: input.city,
    Country: input.country,
    Phone: input.phone,
    Email: input.email,
    'VAT Number': input.vatNumber,
    'Intra-community VAT Number': input.intraCommunityVatNumber,
    'Registry Number': input.registryNumber,
    'Notary Count': input.notaryCount,
    'Import Batch': input.importBatchId ? [input.importBatchId] : undefined,
    'Company Size': input.companySize,
    LinkedIn: input.linkedin,
    Notes: input.notes,
    'Created At': now,
    'Updated At': now,
  }

  const record = await createRecord<AirtableCompanyFields>(
    TABLE_NAMES.COMPANIES,
    fields
  )
  return mapCompany(record)
}

export async function updateCompany(
  id: string,
  input: Partial<CreateCompanyInput>
): Promise<Company> {
  const now = new Date().toISOString()

  const fields: Partial<AirtableCompanyFields> = {
    'Updated At': now,
  }

  if (input.name !== undefined) fields.Name = input.name
  if (input.primaryBusinessLineId !== undefined) {
    const blValue = input.primaryBusinessLineId
      ? [input.primaryBusinessLineId]
      : undefined

    fields['Primary Business Line'] = blValue
  }
  if (input.website !== undefined) fields.Website = input.website
  if (input.industry !== undefined) fields.Industry = input.industry
  if (input.addressLine1 !== undefined) fields['Address Line 1'] = input.addressLine1
  if (input.addressLine2 !== undefined) fields['Address Line 2'] = input.addressLine2
  if (input.postalCode !== undefined) fields['Postal Code'] = input.postalCode
  if (input.city !== undefined) fields.City = input.city
  if (input.country !== undefined) fields.Country = input.country
  if (input.phone !== undefined) fields.Phone = input.phone
  if (input.email !== undefined) fields.Email = input.email
  if (input.vatNumber !== undefined) fields['VAT Number'] = input.vatNumber
  if (input.intraCommunityVatNumber !== undefined)
    fields['Intra-community VAT Number'] = input.intraCommunityVatNumber
  if (input.registryNumber !== undefined) fields['Registry Number'] = input.registryNumber
  if (input.notaryCount !== undefined) fields['Notary Count'] = input.notaryCount
  if (input.importBatchId !== undefined) fields['Import Batch'] = input.importBatchId ? [input.importBatchId] : []
  if (input.companySize !== undefined) fields['Company Size'] = input.companySize
  if (input.linkedin !== undefined) fields.LinkedIn = input.linkedin
  if (input.notes !== undefined) fields.Notes = input.notes

  const record = await updateRecord<AirtableCompanyFields>(
    TABLE_NAMES.COMPANIES,
    id,
    fields
  )
  return mapCompany(record)
}

// ============================================================================
// CONTACTS - WRITE
// ============================================================================

export interface CreateContactInput {
  firstName: string
  lastName: string
  companyId?: string
  businessLineIds?: string[]
  jobTitle?: string
  email?: string
  phone?: string
  personalPhone?: string
  decisionMaker?: boolean
  linkedin?: string
  notes?: string
  importBatchId?: string
}

export async function createContact(
  input: CreateContactInput
): Promise<Contact> {
  const now = new Date().toISOString()

  const fields: Partial<AirtableContactFields> = {
    'First Name': input.firstName,
    'Last Name': input.lastName,
    Company: input.companyId ? [input.companyId] : undefined,
    'Business Lines': input.businessLineIds,
    'Job Title': input.jobTitle,
    Email: input.email,
    Phone: input.phone,
    'Personal Phone': input.personalPhone || undefined,
    'Decision Maker': input.decisionMaker,
    LinkedIn: input.linkedin,
    Notes: input.notes,
    'Import Batch': input.importBatchId ? [input.importBatchId] : undefined,
    'Created At': now,
    'Updated At': now,
  }

  const record = await createRecord<AirtableContactFields>(
    TABLE_NAMES.CONTACTS,
    fields
  )
  return mapContact(record)
}

export async function updateContact(
  id: string,
  input: Partial<CreateContactInput>
): Promise<Contact> {
  const now = new Date().toISOString()

  const fields: Partial<AirtableContactFields> = {
    'Updated At': now,
  }

  if (input.firstName !== undefined) fields['First Name'] = input.firstName
  if (input.lastName !== undefined) fields['Last Name'] = input.lastName
  if (input.companyId !== undefined)
    fields.Company = input.companyId ? [input.companyId] : []
  if (input.businessLineIds !== undefined)
    fields['Business Lines'] = input.businessLineIds
  if (input.jobTitle !== undefined) fields['Job Title'] = input.jobTitle
  if (input.email !== undefined) fields.Email = input.email
  if (input.phone !== undefined) fields.Phone = input.phone
  if (input.personalPhone !== undefined) fields['Personal Phone'] = input.personalPhone
  if (input.decisionMaker !== undefined) fields['Decision Maker'] = input.decisionMaker
  if (input.linkedin !== undefined) fields.LinkedIn = input.linkedin
  if (input.notes !== undefined) fields.Notes = input.notes
  if (input.importBatchId !== undefined)
    fields['Import Batch'] = input.importBatchId ? [input.importBatchId] : []

  const record = await updateRecord<AirtableContactFields>(
    TABLE_NAMES.CONTACTS,
    id,
    fields
  )
  return mapContact(record)
}

// ============================================================================
// OPPORTUNITIES - WRITE
// ============================================================================

export interface CreateOpportunityInput {
  name: string
  companyId?: string
  primaryContactId?: string
  businessLineId: string
  owner: string
  stage: string
  source?: string
  priority?: string
  potentialValue?: number
  probability?: number
  expectedCloseDate?: string
  problem?: string
  need?: string
  nextStepNotes?: string
  introducedByRelationshipId?: string
  introducedByContactId?: string
}

export async function createOpportunity(
  input: CreateOpportunityInput
): Promise<Opportunity> {
  // Validation: Referral source requires at least one introducer
  if (input.source === 'Referral') {
    if (!input.introducedByRelationshipId && !input.introducedByContactId) {
      throw new AirtableError(
        'Source "Referral" nécessite au moins un introducer (Relationship ou Contact)',
        400
      )
    }
  }

  // Validation: Introduced By fields should only be used with Referral source
  if (input.source !== 'Referral') {
    if (input.introducedByRelationshipId || input.introducedByContactId) {
      throw new AirtableError(
        'Les champs "Introduced By" ne peuvent être utilisés qu\'avec Source "Referral"',
        400
      )
    }
  }

  const now = new Date().toISOString()

  const fields: Partial<AirtableOpportunityFields> = {
    Name: input.name,
    Company: input.companyId ? [input.companyId] : undefined,
    'Primary Contact': input.primaryContactId
      ? [input.primaryContactId]
      : undefined,
    'Business Line': [input.businessLineId],
    Owner: input.owner,
    Stage: input.stage,
    Source: input.source,
    Priority: input.priority,
    'Potential Value': input.potentialValue,
    Probability: input.probability,
    'Expected Close Date': input.expectedCloseDate,
    Problem: input.problem,
    Need: input.need,
    'Next Step Notes': input.nextStepNotes,
    'Introduced By Relationship': input.introducedByRelationshipId ? [input.introducedByRelationshipId] : undefined,
    'Introduced By Contact': input.introducedByContactId ? [input.introducedByContactId] : undefined,
    'Created At': now,
    'Updated At': now,
  }

  const record = await createRecord<AirtableOpportunityFields>(
    TABLE_NAMES.OPPORTUNITIES,
    fields
  )
  return mapOpportunity(record)
}

export async function updateOpportunity(
  id: string,
  input: Partial<CreateOpportunityInput> & {
    wonAt?: string
    lostAt?: string
    lostReason?: string
  }
): Promise<Opportunity> {
  // Validation: Referral source requires at least one introducer
  if (input.source === 'Referral') {
    // For updates, need to check existing opportunity if introducers not provided in update
    if (input.introducedByRelationshipId === undefined && input.introducedByContactId === undefined) {
      // Fetch existing opportunity to check if it has introducers
      const existing = await getOpportunityById(id)
      if (!existing.introducedByRelationshipId && !existing.introducedByContactId) {
        throw new AirtableError(
          'Source "Referral" nécessite au moins un introducer (Relationship ou Contact)',
          400
        )
      }
    } else {
      // Check if at least one introducer is provided in the update
      const hasRelationship = input.introducedByRelationshipId !== undefined && input.introducedByRelationshipId !== null
      const hasContact = input.introducedByContactId !== undefined && input.introducedByContactId !== null

      if (!hasRelationship && !hasContact) {
        throw new AirtableError(
          'Source "Referral" nécessite au moins un introducer (Relationship ou Contact)',
          400
        )
      }
    }
  }

  // Validation: Introduced By fields should only be used with Referral source
  if (input.source !== undefined && input.source !== 'Referral') {
    if (input.introducedByRelationshipId || input.introducedByContactId) {
      throw new AirtableError(
        'Les champs "Introduced By" ne peuvent être utilisés qu\'avec Source "Referral"',
        400
      )
    }
  }

  const now = new Date().toISOString()

  const fields: Partial<AirtableOpportunityFields> = {
    'Updated At': now,
  }

  if (input.name !== undefined) fields.Name = input.name
  if (input.companyId !== undefined)
    fields.Company = input.companyId ? [input.companyId] : []
  if (input.primaryContactId !== undefined)
    fields['Primary Contact'] = input.primaryContactId
      ? [input.primaryContactId]
      : []
  if (input.businessLineId !== undefined)
    fields['Business Line'] = [input.businessLineId]
  if (input.owner !== undefined) fields.Owner = input.owner
  if (input.stage !== undefined) fields.Stage = input.stage
  if (input.source !== undefined) fields.Source = input.source
  if (input.priority !== undefined) fields.Priority = input.priority
  if (input.potentialValue !== undefined)
    fields['Potential Value'] = input.potentialValue
  if (input.probability !== undefined) fields.Probability = input.probability
  if (input.expectedCloseDate !== undefined)
    fields['Expected Close Date'] = input.expectedCloseDate
  if (input.problem !== undefined) fields.Problem = input.problem
  if (input.need !== undefined) fields.Need = input.need
  if (input.nextStepNotes !== undefined)
    fields['Next Step Notes'] = input.nextStepNotes
  if (input.introducedByRelationshipId !== undefined)
    fields['Introduced By Relationship'] = input.introducedByRelationshipId ? [input.introducedByRelationshipId] : []
  if (input.introducedByContactId !== undefined)
    fields['Introduced By Contact'] = input.introducedByContactId ? [input.introducedByContactId] : []
  if (input.wonAt !== undefined) fields['Won At'] = input.wonAt
  if (input.lostAt !== undefined) fields['Lost At'] = input.lostAt
  if (input.lostReason !== undefined) fields['Lost Reason'] = input.lostReason

  const record = await updateRecord<AirtableOpportunityFields>(
    TABLE_NAMES.OPPORTUNITIES,
    id,
    fields
  )
  return mapOpportunity(record)
}

// ============================================================================
// ACTIVITIES - WRITE
// ============================================================================

export interface CreateActivityInput {
  opportunityId?: string
  contactId?: string
  coldCallTargetId?: string
  relationshipId?: string
  type: string
  date: string
  result?: string
  notes?: string
  owner: string
  durationMinutes?: number
}

export async function createActivity(
  input: CreateActivityInput
): Promise<Activity> {
  const now = new Date().toISOString()

  const fields: Partial<AirtableActivityFields> = {
    Opportunity: input.opportunityId ? [input.opportunityId] : undefined,
    Contact: input.contactId ? [input.contactId] : undefined,
    'Cold Call Target': input.coldCallTargetId ? [input.coldCallTargetId] : undefined,
    Relationship: input.relationshipId ? [input.relationshipId] : undefined,
    Type: input.type,
    Date: input.date,
    Result: input.result,
    Notes: input.notes,
    Owner: input.owner,
    'Duration Minutes': input.durationMinutes,
    'Created At': now,
  }

  const record = await createRecord<AirtableActivityFields>(
    TABLE_NAMES.ACTIVITIES,
    fields,
    { typecast: true }
  )
  return mapActivity(record)
}

export async function updateActivity(
  id: string,
  input: Omit<Partial<CreateActivityInput>, 'result' | 'durationMinutes'> & { result?: string; durationMinutes?: number | null }
): Promise<Activity> {
  const fields: Partial<AirtableActivityFields> = {}

  if (input.opportunityId !== undefined)
    fields.Opportunity = input.opportunityId ? [input.opportunityId] : []
  if (input.contactId !== undefined)
    fields.Contact = input.contactId ? [input.contactId] : []
  if (input.coldCallTargetId !== undefined)
    fields['Cold Call Target'] = input.coldCallTargetId ? [input.coldCallTargetId] : []
  if (input.relationshipId !== undefined)
    fields.Relationship = input.relationshipId ? [input.relationshipId] : []
  if (input.type !== undefined) fields.Type = input.type
  if (input.date !== undefined) fields.Date = input.date
  if (input.result !== undefined) fields.Result = input.result
  if (input.notes !== undefined) fields.Notes = input.notes
  if (input.owner !== undefined) fields.Owner = input.owner
  if (input.durationMinutes !== undefined)
    fields['Duration Minutes'] = input.durationMinutes

  const record = await updateRecord<AirtableActivityFields>(
    TABLE_NAMES.ACTIVITIES,
    id,
    fields
  )
  return mapActivity(record)
}

// ============================================================================
// TASKS - WRITE
// ============================================================================

export interface CreateTaskInput {
  opportunityId?: string
  contactId?: string
  coldCallTargetId?: string
  relationshipId?: string
  type: string
  dueAt?: string
  priority?: string
  status: string
  notes?: string
  owner: string
}

export async function createTask(input: CreateTaskInput): Promise<Task> {
  const now = new Date().toISOString()

  const fields: Partial<AirtableTaskFields> = {
    Opportunity: input.opportunityId ? [input.opportunityId] : undefined,
    Contact: input.contactId ? [input.contactId] : undefined,
    'Cold Call Target': input.coldCallTargetId ? [input.coldCallTargetId] : undefined,
    Relationship: input.relationshipId ? [input.relationshipId] : undefined,
    Type: input.type,
    'Due At': input.dueAt,
    Priority: input.priority,
    Status: input.status,
    Notes: input.notes,
    Owner: input.owner,
    'Created At': now,
  }

  const record = await createRecord<AirtableTaskFields>(
    TABLE_NAMES.TASKS,
    fields
  )
  const task = mapTask(record)
  // Trello #45: copy meetings to the owner's Google Calendar (never blocks the CRM)
  if (task.type === 'MEETING') task.calendarSync = await syncMeetingTask(task, loadMeetingContext)
  return task
}

/** Title and link of a meeting for its Google Calendar copy (Trello #45). */
async function loadMeetingContext(task: Task): Promise<MeetingContext> {
  const [contact, opportunity] = await Promise.all([
    task.contactId ? getContactById(task.contactId).catch(() => null) : null,
    task.opportunityId ? getOpportunityById(task.opportunityId).catch(() => null) : null,
  ])
  const companyId = opportunity?.companyId || contact?.companyId || null
  const company = companyId ? await getCompanyById(companyId).catch(() => null) : null
  const person = contact ? [contact.firstName, contact.lastName].filter(Boolean).join(' ') : ''
  const title = [person, company?.name].filter(Boolean).join(' — ') || opportunity?.name || ''
  const base = (process.env.NEXT_PUBLIC_APP_URL || process.env.AUTH_URL || '').replace(/\/$/, '')
  const path = opportunity ? `/prospects/${opportunity.id}` : contact ? `/contacts/${contact.id}` : companyId ? `/companies/${companyId}` : null
  return { title, link: base && path ? `${base}${path}` : null }
}

export async function updateTask(
  id: string,
  input: Partial<CreateTaskInput> & { completedAt?: string | null }
): Promise<Task> {
  const fields: Partial<AirtableTaskFields> = {}

  if (input.opportunityId !== undefined)
    fields.Opportunity = input.opportunityId ? [input.opportunityId] : []
  if (input.contactId !== undefined)
    fields.Contact = input.contactId ? [input.contactId] : []
  if (input.coldCallTargetId !== undefined)
    fields['Cold Call Target'] = input.coldCallTargetId ? [input.coldCallTargetId] : []
  if (input.relationshipId !== undefined)
    fields.Relationship = input.relationshipId ? [input.relationshipId] : []
  if (input.type !== undefined) fields.Type = input.type
  if (input.dueAt !== undefined) fields['Due At'] = input.dueAt
  if (input.priority !== undefined) fields.Priority = input.priority
  if (input.status !== undefined) fields.Status = input.status
  if (input.notes !== undefined) fields.Notes = input.notes
  if (input.owner !== undefined) fields.Owner = input.owner
  if (input.completedAt !== undefined)
    fields['Completed At'] = input.completedAt

  const record = await updateRecord<AirtableTaskFields>(
    TABLE_NAMES.TASKS,
    id,
    fields
  )
  const task = mapTask(record)
  if (shouldSyncTaskUpdate(null, input, task)) task.calendarSync = await syncMeetingTask(task, loadMeetingContext)
  return task
}

// ============================================================================
// VALUE_EVENTS - WRITE
// ============================================================================

export interface CreateValueEventInput {
  opportunityId?: string
  contactId?: string
  businessLineId: string
  eventType: string
  eventDate: string
  amount: number
  revenueType: string
  status: string
  notes?: string
}

export async function createValueEvent(
  input: CreateValueEventInput
): Promise<ValueEvent> {
  const now = new Date().toISOString()

  const fields: Partial<AirtableValueEventFields> = {
    Opportunity: input.opportunityId ? [input.opportunityId] : undefined,
    Contact: input.contactId ? [input.contactId] : undefined,
    'Business Line': [input.businessLineId],
    'Event Type': input.eventType,
    'Event Date': input.eventDate,
    Amount: input.amount,
    'Revenue Type': input.revenueType,
    Status: input.status,
    Notes: input.notes,
    'Created At': now,
  }

  const record = await createRecord<AirtableValueEventFields>(
    TABLE_NAMES.VALUE_EVENTS,
    fields
  )
  return mapValueEvent(record)
}

export async function updateValueEvent(
  id: string,
  input: Partial<CreateValueEventInput>
): Promise<ValueEvent> {
  const fields: Partial<AirtableValueEventFields> = {}

  if (input.opportunityId !== undefined)
    fields.Opportunity = input.opportunityId ? [input.opportunityId] : []
  if (input.contactId !== undefined)
    fields.Contact = input.contactId ? [input.contactId] : []
  if (input.businessLineId !== undefined)
    fields['Business Line'] = [input.businessLineId]
  if (input.eventType !== undefined) fields['Event Type'] = input.eventType
  if (input.eventDate !== undefined) fields['Event Date'] = input.eventDate
  if (input.amount !== undefined) fields.Amount = input.amount
  if (input.revenueType !== undefined)
    fields['Revenue Type'] = input.revenueType
  if (input.status !== undefined) fields.Status = input.status
  if (input.notes !== undefined) fields.Notes = input.notes

  const record = await updateRecord<AirtableValueEventFields>(
    TABLE_NAMES.VALUE_EVENTS,
    id,
    fields
  )
  return mapValueEvent(record)
}

// ============================================================================
// STAGE_HISTORY - WRITE
// ============================================================================

export interface CreateStageHistoryInput {
  opportunityId: string
  fromStage?: string
  toStage: string
  changedBy: string
}

export async function createStageHistory(
  input: CreateStageHistoryInput
): Promise<StageHistory> {
  const now = new Date().toISOString()

  const fields: Partial<AirtableStageHistoryFields> = {
    Opportunity: [input.opportunityId],
    'From Stage': input.fromStage,
    'To Stage': input.toStage,
    'Changed At': now,
    'Changed By': input.changedBy,
  }

  const record = await createRecord<AirtableStageHistoryFields>(
    TABLE_NAMES.STAGE_HISTORY,
    fields
  )
  const mapped = mapStageHistory(record)

  // This should never happen since we always create with Opportunity
  // but TypeScript requires handling the null case
  if (!mapped) {
    throw new AirtableError('Failed to create STAGE_HISTORY: created record is invalid', 500)
  }

  return mapped
}

// ============================================================================
// DELETE FUNCTIONS
// ============================================================================

// Helper to delete a record
async function deleteRecord(tableName: string, recordId: string): Promise<void> {
  const url = `${getTableUrl(tableName)}/${recordId}`

  const response = await airtableFetch(url, { method: 'DELETE' })

  await handleAirtableResponse<{ deleted: boolean; id: string }>(response)
}

// Trello #22: logical archive of companies and contacts (history kept).
export interface ArchiveStateInput {
  archived: boolean
  archivedAt: string | null
  archivedBy: string | null
}

function archiveFields(input: ArchiveStateInput) {
  return {
    Archived: input.archived,
    // null clears the field in Airtable on restore
    'Archived At': input.archivedAt as string | undefined,
    'Archived By': (input.archivedBy ?? '') as string,
    'Updated At': new Date().toISOString(),
  }
}

export async function setCompanyArchiveState(id: string, input: ArchiveStateInput): Promise<void> {
  await updateRecord<AirtableCompanyFields>(TABLE_NAMES.COMPANIES, id, archiveFields(input))
}

export async function setContactArchiveState(id: string, input: ArchiveStateInput): Promise<void> {
  await updateRecord<AirtableContactFields>(TABLE_NAMES.CONTACTS, id, archiveFields(input))
}

/** Non-empty linked-record fields of a record (used to allow a hard delete only without dependencies). */
export async function getLinkedFieldCounts(
  table: 'COMPANIES' | 'CONTACTS',
  id: string,
  fieldNames: readonly string[]
): Promise<Record<string, number>> {
  const record = await fetchRecordById<Record<string, unknown>>(TABLE_NAMES[table], id)
  const counts: Record<string, number> = {}
  for (const name of fieldNames) {
    const value = record.fields[name]
    if (Array.isArray(value) && value.length > 0) counts[name] = value.length
  }
  return counts
}

export async function deleteCompany(id: string): Promise<void> {
  await deleteRecord(TABLE_NAMES.COMPANIES, id)
}

export async function deleteContact(id: string): Promise<void> {
  await deleteRecord(TABLE_NAMES.CONTACTS, id)
}

export async function deleteOpportunity(id: string): Promise<void> {
  await deleteRecord(TABLE_NAMES.OPPORTUNITIES, id)
}

export async function deleteActivity(id: string): Promise<void> {
  await deleteRecord(TABLE_NAMES.ACTIVITIES, id)
}

export async function deleteTask(id: string): Promise<void> {
  await deleteRecord(TABLE_NAMES.TASKS, id)
}

export async function deleteValueEvent(id: string): Promise<void> {
  await deleteRecord(TABLE_NAMES.VALUE_EVENTS, id)
}

export async function deleteStageHistory(id: string): Promise<void> {
  await deleteRecord(TABLE_NAMES.STAGE_HISTORY, id)
}

// ============================================================================
// USERS (Phase 8: Airtable-based Authentication)
// ============================================================================

/**
 * Get user by email (for authentication)
 * Email is normalized (trimmed, lowercase) before query
 * Returns null if user not found
 * Server-side only - NEVER expose password hash to client
 */
async function getUserByEmailUncached(email: string): Promise<User | null> {
  // Normalize email exactly as auth flow does
  const normalizedEmail = email.trim().toLowerCase()

  const records = await fetchRecords<AirtableUserFields>(TABLE_NAMES.USERS, {
    // Use exact email match in formula
    filterByFormula: `LOWER(TRIM({Email})) = ${formulaString(normalizedEmail)}`,
    maxRecords: 1,
  })

  if (records.length === 0) {
    return null
  }

  return mapUser(records[0])
}
export const getUserByEmail = dedupeRead(getUserByEmailUncached)

export type UserProfile = Omit<User, 'passwordHash'>

async function getUserProfileByEmailUncached(
  email: string
): Promise<UserProfile | null> {
  const user = await getUserByEmailUncached(email)
  if (!user) return null
  const { passwordHash: _passwordHash, ...profile } = user
  return profile
}
/**
 * Display-only user read (name, theme), cached 5 min across requests.
 * Never use for authentication: the password hash is stripped and the
 * active flag may be up to 5 min stale. Use getUserByEmail for auth.
 */
export const getUserProfileByEmail = dedupeRead(
  cacheReference(
    getUserProfileByEmailUncached,
    ['airtable', 'user-profile-by-email'],
    AIRTABLE_CACHE_TAGS.USERS
  )
)

/**
 * Get all users
 * Server-side only - used for admin/preview operations
 */
async function getUsersUncached(options?: {
  maxRecords?: number
}): Promise<User[]> {
  const records = await fetchRecords<AirtableUserFields>(TABLE_NAMES.USERS, {
    maxRecords: options?.maxRecords,
  })

  return records.map(mapUser)
}
export const getUsers = dedupeRead(getUsersUncached)

export async function updateUserPreferences(
  id: string,
  input: {
    firstName?: string
    lastName?: string
    theme?: User['theme']
  }
): Promise<User> {
  const fields: Partial<AirtableUserFields> = {
    'Updated At': new Date().toISOString(),
  }

  if (input.firstName !== undefined) fields['First Name'] = input.firstName
  if (input.lastName !== undefined) fields['Last Name'] = input.lastName
  if (input.theme !== undefined) fields.Theme = input.theme

  const record = await updateRecord<AirtableUserFields>(
    TABLE_NAMES.USERS,
    id,
    fields
  )
  return mapUser(record)
}

/** Admin only (checked by the caller). Business Lines is sent only when chosen. */
export async function createUser(input: {
  name: string
  firstName: string
  lastName: string
  email: string
  role: string
  passwordHash: string
  businessLineIds: string[]
}): Promise<User> {
  const now = new Date().toISOString()
  const fields: Partial<AirtableUserFields> = {
    Name: input.name,
    'First Name': input.firstName,
    'Last Name': input.lastName,
    Email: input.email,
    Role: input.role,
    Active: true,
    'Password Hash': input.passwordHash,
    'Created At': now,
    'Updated At': now,
  }
  if (input.businessLineIds.length) fields['Business Lines'] = input.businessLineIds
  return mapUser(await createRecord<AirtableUserFields>(TABLE_NAMES.USERS, fields))
}

export async function updateUserPasswordHash(
  id: string,
  passwordHash: string
): Promise<void> {
  await updateRecord<AirtableUserFields>(TABLE_NAMES.USERS, id, {
    'Password Hash': passwordHash,
    'Updated At': new Date().toISOString(),
  })
}

// ============================================================================
// COLD_CALL_TARGETS
// ============================================================================

async function getColdCallTargetsUncached(options?: {
  businessLineId?: string
  owner?: string
  callStatus?: string
  maxRecords?: number
  includeArchived?: boolean
}): Promise<ColdCallTarget[]> {
  const filters: string[] = []

  // Filter archived targets by default (includeArchived defaults to false)
  if (!options?.includeArchived) {
    filters.push(`{Archived} = FALSE()`)
  }

  // Only use formula filtering for non-linked-record fields
  if (options?.owner) {
    filters.push(`{Owner} = ${formulaString(options.owner)}`)
  }

  if (options?.callStatus) {
    filters.push(`{Call Status} = ${formulaString(options.callStatus)}`)
  }

  const filterByFormula =
    filters.length > 0 ? `AND(${filters.join(', ')})` : undefined

  const records = await fetchRecords<AirtableColdCallTargetFields>(
    TABLE_NAMES.COLD_CALL_TARGETS,
    {
      filterByFormula,
      sort: [{ field: 'Updated At', direction: 'desc' }],
      maxRecords: options?.maxRecords,
    }
  )

  // Filter linked records in-memory
  let filteredRecords = records

  if (options?.businessLineId) {
    const businessLineId = options.businessLineId
    filteredRecords = filteredRecords.filter((record) =>
      record.fields['Business Line']?.includes(businessLineId)
    )
  }

  return filteredRecords.map(mapColdCallTarget)
}
export const getColdCallTargets = dedupeRead(getColdCallTargetsUncached)

async function getColdCallTargetByIdUncached(
  id: string
): Promise<ColdCallTarget> {
  const record = await fetchRecordById<AirtableColdCallTargetFields>(
    TABLE_NAMES.COLD_CALL_TARGETS,
    id
  )
  return mapColdCallTarget(record)
}
export const getColdCallTargetById = dedupeRead(getColdCallTargetByIdUncached)

// ============================================================================
// COLD_CALL_TARGETS - WRITE
// ============================================================================

export interface CreateColdCallTargetInput {
  companyId: string
  contactId?: string
  businessLineId: string
  owner: string
  callStatus: string
}

/**
 * Validate Target Company/Contact integrity
 * BUSINESS RULE: If a Target has both Company and Contact,
 * then Contact.Company MUST equal Target.Company
 * (no cross-company targeting allowed)
 */
async function validateTargetCompanyContactIntegrity(
  companyId: string,
  contactId: string | null | undefined
): Promise<void> {
  // If no contact, no validation needed (generic target)
  if (!contactId) return

  // Fetch contact to verify its company
  const contact = await getContactById(contactId)

  // If contact has no company, cannot validate (should not happen but handle gracefully)
  if (!contact.companyId) {
    throw new Error(
      `Ce contact n'est rattaché à aucune entreprise`
    )
  }

  // Check integrity: Contact.Company must match Target.Company
  if (contact.companyId !== companyId) {
    const contactCompany = await getCompanyById(contact.companyId).catch(() => null)

    throw new Error(
      `Ce contact est rattaché à une autre entreprise (${contactCompany?.name ?? 'Entreprise inconnue'})`
    )
  }
}

export async function createColdCallTarget(
  input: CreateColdCallTargetInput
): Promise<ColdCallTarget> {
  const now = new Date().toISOString()

  // INTEGRITY CHECK: Validate Company/Contact consistency
  await validateTargetCompanyContactIntegrity(input.companyId, input.contactId)

  const fields: Partial<AirtableColdCallTargetFields> = {
    Company: [input.companyId],
    Contact: input.contactId ? [input.contactId] : undefined,
    'Business Line': [input.businessLineId],
    Owner: input.owner,
    'Call Status': input.callStatus,
    'Created At': now,
    'Updated At': now,
  }

  const record = await createRecord<AirtableColdCallTargetFields>(
    TABLE_NAMES.COLD_CALL_TARGETS,
    fields
  )
  return mapColdCallTarget(record)
}

export async function updateColdCallTarget(
  id: string,
  input: Partial<CreateColdCallTargetInput> & {
    opportunityId?: string
    archived?: boolean
    archivedAt?: string | null
    archivedBy?: string | null
  }
): Promise<ColdCallTarget> {
  const now = new Date().toISOString()

  // INTEGRITY CHECK: If updating Company or Contact, validate consistency
  // Need to fetch current target to determine final state
  if (input.companyId !== undefined || input.contactId !== undefined) {
    const currentTarget = await getColdCallTargetById(id)

    const finalCompanyId = input.companyId !== undefined ? input.companyId : currentTarget.companyId
    const finalContactId = input.contactId !== undefined ? input.contactId : currentTarget.contactId

    await validateTargetCompanyContactIntegrity(finalCompanyId, finalContactId)
  }

  const fields: Partial<AirtableColdCallTargetFields> = {
    'Updated At': now,
  }

  if (input.companyId !== undefined)
    fields.Company = [input.companyId]
  if (input.contactId !== undefined)
    fields.Contact = input.contactId ? [input.contactId] : []
  if (input.businessLineId !== undefined)
    fields['Business Line'] = [input.businessLineId]
  if (input.owner !== undefined) fields.Owner = input.owner
  if (input.callStatus !== undefined) fields['Call Status'] = input.callStatus
  if (input.opportunityId !== undefined)
    fields.Opportunity = input.opportunityId ? [input.opportunityId] : []
  if (input.archived !== undefined) fields.Archived = input.archived
  if (input.archivedAt !== undefined) fields['Archived At'] = input.archivedAt || undefined
  if (input.archivedBy !== undefined) fields['Archived By'] = input.archivedBy || undefined

  const record = await updateRecord<AirtableColdCallTargetFields>(
    TABLE_NAMES.COLD_CALL_TARGETS,
    id,
    fields
  )
  return mapColdCallTarget(record)
}

export async function deleteColdCallTarget(id: string): Promise<void> {
  await deleteRecord(TABLE_NAMES.COLD_CALL_TARGETS, id)
}

// ============================================================================
// CALL_STATUS_HISTORY
// ============================================================================

export interface CreateCallStatusHistoryInput {
  coldCallTargetId: string
  fromStatus: CallStatus | null
  toStatus: CallStatus
  changedAt: string
  changedBy: Owner
}

export async function createCallStatusHistory(
  input: CreateCallStatusHistoryInput
): Promise<CallStatusHistory> {
  const fields: Partial<AirtableCallStatusHistoryFields> = {
    'Cold Call Target': [input.coldCallTargetId],
    'From Status': input.fromStatus ?? undefined,
    'To Status': input.toStatus,
    'Changed At': input.changedAt,
    'Changed By': input.changedBy,
  }

  const record = await createRecord<AirtableCallStatusHistoryFields>(
    TABLE_NAMES.CALL_STATUS_HISTORY,
    fields
  )

  const mapped = mapCallStatusHistory(record)
  if (!mapped) {
    throw new Error('Failed to map created Call Status History record')
  }

  return mapped
}

export interface GetCallStatusHistoryOptions {
  coldCallTargetId?: string
  maxRecords?: number
}

async function getCallStatusHistoryUncached(
  options: GetCallStatusHistoryOptions = {}
): Promise<CallStatusHistory[]> {
  const { coldCallTargetId, maxRecords } = options

  const records = await fetchRecords<AirtableCallStatusHistoryFields>(
    TABLE_NAMES.CALL_STATUS_HISTORY,
    {
      sort: [{ field: 'Changed At', direction: 'desc' }],
      maxRecords: coldCallTargetId ? undefined : maxRecords, // Don't limit if filtering in-memory
    }
  )

  // Filter linked records in-memory since Airtable formula filtering is unreliable
  let filteredRecords = records

  if (coldCallTargetId) {
    filteredRecords = filteredRecords.filter(record =>
      record.fields['Cold Call Target']?.includes(coldCallTargetId)
    )
  }

  // Apply maxRecords after in-memory filtering
  if (coldCallTargetId && maxRecords) {
    filteredRecords = filteredRecords.slice(0, maxRecords)
  }

  return filteredRecords.map(mapCallStatusHistory).filter((h): h is CallStatusHistory => h !== null)
}
export const getCallStatusHistory = dedupeRead(getCallStatusHistoryUncached)

// ============================================================================
// RELATIONSHIPS
// ============================================================================

async function getRelationshipsUncached(options?: {
  companyId?: string
  contactId?: string
  owner?: Owner
  status?: RelationshipStatus
  maxRecords?: number
}): Promise<Relationship[]> {
  const filters: string[] = []

  if (options?.status) {
    filters.push(`{Status} = ${formulaString(options.status)}`)
  }

  if (options?.owner) {
    filters.push(`{Owner} = ${formulaString(options.owner)}`)
  }

  const filterByFormula = filters.length > 0 ? `AND(${filters.join(', ')})` : undefined

  const records = await fetchRecords<AirtableRelationshipFields>(
    TABLE_NAMES.RELATIONSHIPS,
    {
      filterByFormula,
      sort: [{ field: 'Updated At', direction: 'desc' }],
      maxRecords: (options?.companyId || options?.contactId) ? undefined : options?.maxRecords,
    }
  )

  // Filter linked records in-memory since Airtable formula filtering is unreliable
  let filteredRecords = records

  if (options?.companyId) {
    filteredRecords = filteredRecords.filter(record =>
      record.fields.Company?.includes(options.companyId!)
    )
  }

  if (options?.contactId) {
    filteredRecords = filteredRecords.filter(record =>
      record.fields.Contact?.includes(options.contactId!)
    )
  }

  // Apply maxRecords after in-memory filtering
  if ((options?.companyId || options?.contactId) && options?.maxRecords) {
    filteredRecords = filteredRecords.slice(0, options.maxRecords)
  }

  return filteredRecords.map(mapRelationship)
}
export const getRelationships = dedupeRead(getRelationshipsUncached)

async function getRelationshipByIdUncached(id: string): Promise<Relationship> {
  const record = await fetchRecordById<AirtableRelationshipFields>(
    TABLE_NAMES.RELATIONSHIPS,
    id
  )
  return mapRelationship(record)
}
export const getRelationshipById = dedupeRead(getRelationshipByIdUncached)

export interface CreateRelationshipInput {
  name: string
  companyId?: string
  contactId?: string
  owner: Owner
  relationshipType: RelationshipType
  status: RelationshipStatus
  objective?: string
  importance: RelationshipImportance
  notes?: string
}

export async function createRelationship(
  input: CreateRelationshipInput
): Promise<Relationship> {
  // Anti-duplicate check
  // Logical identity: (Contact OR Company) + Type
  // Excludes "Clos" status from duplicate detection (allows reactivation)
  const existingRelationships = await getRelationships()

  const activeDuplicate = existingRelationships.find((r) => {
    // Exclude closed relationships from duplicate detection
    if (r.status === 'Clos') return false

    // If contact provided, check Contact + Type uniqueness
    if (input.contactId && r.contactId === input.contactId) {
      return r.relationshipType === input.relationshipType
    }

    // If no contact but company provided, check Company + Type uniqueness
    if (!input.contactId && input.companyId && r.companyId === input.companyId && !r.contactId) {
      return r.relationshipType === input.relationshipType
    }

    return false
  })

  if (activeDuplicate) {
    throw new AirtableError(
      `Une Relationship "${input.relationshipType}" active existe déjà pour ce ${input.contactId ? 'Contact' : 'Company'}`,
      400,
      { existingId: activeDuplicate.id }
    )
  }

  const now = new Date().toISOString()

  const fields: Partial<AirtableRelationshipFields> = {
    Name: input.name,
    Company: input.companyId ? [input.companyId] : undefined,
    Contact: input.contactId ? [input.contactId] : undefined,
    Owner: input.owner,
    'Relationship Type': input.relationshipType,
    Status: input.status,
    Objective: input.objective,
    Importance: input.importance,
    Notes: input.notes,
    'Created At': now,
    'Updated At': now,
  }

  const record = await createRecord<AirtableRelationshipFields>(
    TABLE_NAMES.RELATIONSHIPS,
    fields
  )
  return mapRelationship(record)
}

export async function updateRelationship(
  id: string,
  updates: Partial<CreateRelationshipInput>
): Promise<Relationship> {
  const now = new Date().toISOString()

  const fields: Partial<AirtableRelationshipFields> = {
    Name: updates.name,
    Company: updates.companyId !== undefined ? (updates.companyId ? [updates.companyId] : undefined) : undefined,
    Contact: updates.contactId !== undefined ? (updates.contactId ? [updates.contactId] : undefined) : undefined,
    Owner: updates.owner,
    'Relationship Type': updates.relationshipType,
    Status: updates.status,
    Objective: updates.objective !== undefined ? updates.objective : undefined,
    Importance: updates.importance,
    Notes: updates.notes !== undefined ? updates.notes : undefined,
    'Updated At': now,
  }

  // Remove undefined fields
  const cleanedFields: Partial<AirtableRelationshipFields> = {}
  Object.entries(fields).forEach(([key, value]) => {
    if (value !== undefined) {
      cleanedFields[key as keyof AirtableRelationshipFields] = value as any
    }
  })

  const record = await updateRecord<AirtableRelationshipFields>(
    TABLE_NAMES.RELATIONSHIPS,
    id,
    cleanedFields
  )
  return mapRelationship(record)
}

// ============================================================================
// IMPORTS & EMAIL COMPLIANCE
// ============================================================================

export interface CreateImportBatchInput {
  name: string
  source: string
  criteria: string
  requestedCount: number
  importedBy: Owner
  status?: 'PREVIEWED' | 'COMPLETED' | 'FAILED'
  companiesCreated?: number
  companiesUpdated?: number
  contactsCreated?: number
  duplicatesSkipped?: number
  excluded?: number
  errors?: number
}

async function getImportBatchesUncached(options?: { maxRecords?: number }): Promise<ImportBatch[]> {
  const records = await fetchRecords<AirtableImportBatchFields>(TABLE_NAMES.IMPORT_BATCHES, {
    sort: [{ field: 'Created At', direction: 'desc' }],
    maxRecords: options?.maxRecords,
  })
  return records.map(mapImportBatch)
}
export const getImportBatches = dedupeRead(getImportBatchesUncached)

export async function createImportBatch(input: CreateImportBatchInput): Promise<ImportBatch> {
  const now = new Date().toISOString()
  const record = await createRecord<AirtableImportBatchFields>(TABLE_NAMES.IMPORT_BATCHES, {
    Name: input.name,
    Source: input.source,
    Criteria: input.criteria,
    'Requested Count': input.requestedCount,
    'Companies Created': input.companiesCreated ?? 0,
    'Companies Updated': input.companiesUpdated ?? 0,
    'Contacts Created': input.contactsCreated ?? 0,
    'Duplicates Skipped': input.duplicatesSkipped ?? 0,
    Excluded: input.excluded ?? 0,
    Errors: input.errors ?? 0,
    'Imported By': input.importedBy,
    Status: input.status ?? 'PREVIEWED',
    'Created At': now,
  })
  return mapImportBatch(record)
}

export async function completeImportBatch(
  id: string,
  stats: Pick<CreateImportBatchInput, 'companiesCreated' | 'companiesUpdated' | 'contactsCreated' | 'duplicatesSkipped' | 'excluded' | 'errors'>
): Promise<ImportBatch> {
  const record = await updateRecord<AirtableImportBatchFields>(TABLE_NAMES.IMPORT_BATCHES, id, {
    Status: (stats.errors ?? 0) > 0 ? 'FAILED' : 'COMPLETED',
    'Companies Created': stats.companiesCreated ?? 0,
    'Companies Updated': stats.companiesUpdated ?? 0,
    'Contacts Created': stats.contactsCreated ?? 0,
    'Duplicates Skipped': stats.duplicatesSkipped ?? 0,
    Excluded: stats.excluded ?? 0,
    Errors: stats.errors ?? 0,
    'Imported At': new Date().toISOString(),
  })
  return mapImportBatch(record)
}

export async function markImportBatchRolledBack(
  id: string,
  summary: string
): Promise<ImportBatch> {
  const record = await updateRecord<AirtableImportBatchFields>(
    TABLE_NAMES.IMPORT_BATCHES,
    id,
    {
      'Rolled Back At': new Date().toISOString(),
      'Rollback Summary': summary,
    }
  )
  return mapImportBatch(record)
}

async function getEmailSuppressionsUncached(options?: { activeOnly?: boolean }): Promise<EmailSuppression[]> {
  const records = await fetchRecords<AirtableEmailSuppressionFields>(TABLE_NAMES.EMAIL_SUPPRESSIONS, {
    filterByFormula: options?.activeOnly === false ? undefined : '{Active} = TRUE()',
    sort: [{ field: 'Created At', direction: 'desc' }],
  })
  return records.map(mapEmailSuppression)
}
export const getEmailSuppressions = dedupeRead(getEmailSuppressionsUncached)

export async function createEmailSuppression(input: {
  email: string
  companyId?: string
  contactId?: string
  scope: EmailSuppression['scope']
  reason: EmailSuppressionReason
  source: EmailSuppression['source']
  details?: string
}): Promise<EmailSuppression> {
  const normalizedEmail = input.email.trim().toLowerCase()
  const existing = (await getEmailSuppressions({ activeOnly: false })).find((item) =>
    item.email.toLowerCase() === normalizedEmail && item.scope === input.scope &&
    item.companyId === (input.companyId ?? null) && item.contactId === (input.contactId ?? null)
  )
  if (existing) {
    if (existing.active) return existing
    return mapEmailSuppression(await updateRecord<AirtableEmailSuppressionFields>(TABLE_NAMES.EMAIL_SUPPRESSIONS, existing.id, {
      Active: true,
      Reason: input.reason,
      Source: input.source,
      Details: input.details,
    }))
  }

  const record = await createRecord<AirtableEmailSuppressionFields>(TABLE_NAMES.EMAIL_SUPPRESSIONS, {
    Email: normalizedEmail,
    Company: input.companyId ? [input.companyId] : undefined,
    Contact: input.contactId ? [input.contactId] : undefined,
    Scope: input.scope,
    Reason: input.reason,
    Source: input.source,
    Active: true,
    Details: input.details,
    'Created At': new Date().toISOString(),
  })
  return mapEmailSuppression(record)
}

export async function setEmailSuppressionActive(id: string, active: boolean): Promise<EmailSuppression> {
  return mapEmailSuppression(await updateRecord<AirtableEmailSuppressionFields>(TABLE_NAMES.EMAIL_SUPPRESSIONS, id, { Active: active }))
}

export async function isEmailSuppressed(email: string, companyId?: string, contactId?: string): Promise<boolean> {
  const normalized = email.trim().toLowerCase()
  const suppressions = await getEmailSuppressions()
  return suppressions.some((item) =>
    item.active && (
      (item.scope === 'EMAIL' && item.email.toLowerCase() === normalized) ||
      (item.scope === 'COMPANY' && !!companyId && item.companyId === companyId) ||
      (item.scope === 'CONTACT' && !!contactId && item.contactId === contactId)
    )
  )
}

async function getEmailCampaignsUncached(options?: { maxRecords?: number }): Promise<EmailCampaign[]> {
  const records = await fetchRecords<AirtableEmailCampaignFields>(TABLE_NAMES.EMAIL_CAMPAIGNS, {
    sort: [{ field: 'Created At', direction: 'desc' }], maxRecords: options?.maxRecords,
  })
  return records.map(mapEmailCampaign)
}
export const getEmailCampaigns = dedupeRead(getEmailCampaignsUncached)

async function getEmailCampaignByIdUncached(id: string): Promise<EmailCampaign> {
  return mapEmailCampaign(await fetchRecordById<AirtableEmailCampaignFields>(TABLE_NAMES.EMAIL_CAMPAIGNS, id))
}
export const getEmailCampaignById = dedupeRead(getEmailCampaignByIdUncached)

export async function createEmailCampaign(input: {
  name: string; businessLineId: string; subject: string; templateId?: string; senderName: string; senderEmail: string; replyTo?: string; recipientCount: number; createdBy: Owner
}): Promise<EmailCampaign> {
  const record = await createRecord<AirtableEmailCampaignFields>(TABLE_NAMES.EMAIL_CAMPAIGNS, {
    Name: input.name, 'Business Line': [input.businessLineId], Status: 'DRAFT', Subject: input.subject,
    'Template ID': input.templateId, 'Sender Name': input.senderName, 'Sender Email': input.senderEmail, 'Reply To': input.replyTo,
    'Recipient Count': input.recipientCount, 'Created By': input.createdBy, 'Created At': new Date().toISOString(),
  })
  return mapEmailCampaign(record)
}

export async function updateEmailCampaign(id: string, input: { brevoCampaignId?: string; status?: EmailCampaign['status']; sentAt?: string; recipientCount?: number }): Promise<EmailCampaign> {
  const fields: Partial<AirtableEmailCampaignFields> = {}
  if (input.brevoCampaignId !== undefined) fields['Brevo Campaign ID'] = input.brevoCampaignId
  if (input.status !== undefined) fields.Status = input.status
  if (input.sentAt !== undefined) fields['Sent At'] = input.sentAt
  if (input.recipientCount !== undefined) fields['Recipient Count'] = input.recipientCount
  return mapEmailCampaign(await updateRecord<AirtableEmailCampaignFields>(TABLE_NAMES.EMAIL_CAMPAIGNS, id, fields))
}

async function getEmailRecipientsUncached(options?: { campaignId?: string }): Promise<EmailRecipient[]> {
  const records = await fetchRecords<AirtableEmailRecipientFields>(TABLE_NAMES.EMAIL_RECIPIENTS, { sort: [{ field: 'Created At', direction: 'desc' }] })
  return records.filter((record) => !options?.campaignId || record.fields.Campaign?.includes(options.campaignId)).map(mapEmailRecipient)
}
export const getEmailRecipients = dedupeRead(getEmailRecipientsUncached)

export async function createEmailRecipient(input: {
  name: string; campaignId: string; companyId: string; contactId?: string; email: string; recipientType: 'COMPANY' | 'CONTACT'; status?: EmailRecipientStatus; exclusionReason?: string
}): Promise<EmailRecipient> {
  const now = new Date().toISOString()
  return mapEmailRecipient(await createRecord<AirtableEmailRecipientFields>(TABLE_NAMES.EMAIL_RECIPIENTS, {
    Name: input.name, Campaign: [input.campaignId], Company: [input.companyId], Contact: input.contactId ? [input.contactId] : undefined,
    Email: input.email.toLowerCase(), 'Recipient Type': input.recipientType, Status: input.status ?? 'READY', 'Open Count': 0, 'Click Count': 0,
    'Exclusion Reason': input.exclusionReason, 'Card Ref': crypto.randomUUID().replace(/-/g, '').slice(0, 20), 'Created At': now, 'Updated At': now,
  }))
}

export async function updateEmailRecipient(id: string, input: {
  prospectingTargetId?: string; status?: EmailRecipientStatus; openCount?: number; clickCount?: number; lastEventAt?: string; lastClickUrl?: string; exclusionReason?: string; cardRef?: string
}): Promise<EmailRecipient> {
  const fields: Partial<AirtableEmailRecipientFields> = { 'Updated At': new Date().toISOString() }
  if (input.prospectingTargetId !== undefined) fields['Prospecting Target'] = input.prospectingTargetId ? [input.prospectingTargetId] : []
  if (input.status !== undefined) fields.Status = input.status
  if (input.openCount !== undefined) fields['Open Count'] = input.openCount
  if (input.clickCount !== undefined) fields['Click Count'] = input.clickCount
  if (input.lastEventAt !== undefined) fields['Last Event At'] = input.lastEventAt
  if (input.lastClickUrl !== undefined) fields['Last Click URL'] = input.lastClickUrl
  if (input.exclusionReason !== undefined) fields['Exclusion Reason'] = input.exclusionReason
  if (input.cardRef !== undefined) fields['Card Ref'] = input.cardRef
  return mapEmailRecipient(await updateRecord<AirtableEmailRecipientFields>(TABLE_NAMES.EMAIL_RECIPIENTS, id, fields))
}

async function getEmailEventsUncached(): Promise<EmailEvent[]> {
  return (await fetchRecords<AirtableEmailEventFields>(TABLE_NAMES.EMAIL_EVENTS)).map(mapEmailEvent)
}
export const getEmailEvents = dedupeRead(getEmailEventsUncached)

async function getEmailEventByKeyUncached(eventKey: string): Promise<EmailEvent | null> {
  const records = await fetchRecords<AirtableEmailEventFields>(TABLE_NAMES.EMAIL_EVENTS, {
    filterByFormula: `{Event Key} = ${formulaString(eventKey)}`,
    maxRecords: 1,
  })
  return records[0] ? mapEmailEvent(records[0]) : null
}
export const getEmailEventByKey = dedupeRead(getEmailEventByKeyUncached)

export async function createEmailEvent(input: Omit<EmailEvent, 'id' | 'createdAt'>): Promise<EmailEvent> {
  return mapEmailEvent(await createRecord<AirtableEmailEventFields>(TABLE_NAMES.EMAIL_EVENTS, {
    'Event Key': input.eventKey, Recipient: [input.recipientId], 'Event Type': input.eventType, 'Occurred At': input.occurredAt,
    Email: input.email, URL: input.url ?? undefined, 'Message ID': input.messageId ?? undefined, 'Raw Payload': input.rawPayload ?? undefined,
    'Created At': new Date().toISOString(),
  }))
}
