// Isolated regression tests: no production data, credentials or network.
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import assert from 'node:assert/strict'
const require = createRequire(import.meta.url)

async function load(entry, mocks = {}, globals = {}) {
  const result = await build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false,
    external: ['react', 'react/jsx-runtime', 'react-dom/server'],
    plugins: [{ name: 'fixtures', setup(b) {
      b.onResolve({ filter: /./ }, args => args.path in mocks ? { path: args.path, namespace: 'fixture' } : undefined)
      b.onLoad({ filter: /./, namespace: 'fixture' }, args => ({ contents: mocks[args.path], loader: 'js' }))
    } }],
  })
  const module = { exports: {} }
  vm.runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require, console, Date, Intl, Set, Map, URL, TextDecoder, TextEncoder, Uint8Array, state, ...globals })
  return module.exports
}
const state = { owner: 'Eric', created: [], updated: [], invalidations: [], activity: null }
const mocks = {
  '@/lib/airtable': `export async function createActivity(data) { state.created.push(data) }
    export async function getActivityById() { return state.activity }
    export async function updateActivity(id, data) { state.updated.push({id, data}) }
    export async function createTask(data) { state.created.push(data) }
    export async function getTaskById(id) { return { id, status: state.taskStatus ?? 'TODO' } }
    export async function updateTask(id, data) { state.updated.push({id, data}) }`,
  '@/lib/utils/current-owner': `export async function getCurrentOwner() { if (!state.owner) throw new Error('No session'); return state.owner }`,
  'next/cache': `export function revalidatePath(...args) { state.invalidations.push(args) }`,
}
const actions = await load('lib/actions/activity-actions.ts', mocks)
const tasks = await load('lib/actions/task-actions.ts', mocks)
const history = await load('lib/utils/contact-history.ts')
const timezone = await load('lib/utils/timezone.ts')
let tests = 0
async function test(name, run) { await run(); tests++; console.log(`OK ${name}`) }
await test('contact-only task supports a meeting without prospecting or opportunity', async () => {
  const result = await tasks.createManualTask({ contactId: 'brice', type: 'MEETING', dueAt: '2026-10-26T14:30:00Z', priority: 'MEDIUM' })
  assert.equal(result.success, true)
  const task = state.created.at(-1)
  assert.equal(task.contactId, 'brice'); assert.equal(task.status, 'TODO'); assert.equal(task.type, 'MEETING')
  assert.equal(task.opportunityId, undefined)
  assert.ok(state.invalidations.some(([p]) => p === '/planning'))
  assert.ok(state.invalidations.some(([p, kind]) => p === '/contacts/[id]' && kind === 'page'))
})
await test('future activity rejected without writing data', async () => {
  const count = state.created.length
  const result = await actions.createGenericActivity({ contactId: 'brice', type: 'MEETING', date: new Date(Date.now() + 86400000).toISOString() })
  assert.equal(result.success, false); assert.match(result.error, /Planifier/); assert.equal(state.created.length, count)
})
await test('past activity works without opportunity', async () => {
  const result = await actions.createGenericActivity({ contactId: 'brice', type: 'EMAIL', result: 'EMAIL_SENT', date: '2026-10-25T10:00:00Z', notes: 'Email externe' })
  assert.equal(result.success, true); assert.equal(state.created.at(-1).contactId, 'brice')
  assert.equal(state.created.at(-1).opportunityId, undefined)
})
await test('edit clears optional values and does not alter links or owner', async () => {
  state.activity = { id: 'a1', contactId: 'brice', coldCallTargetId: 't1', opportunityId: 'o1', relationshipId: 'r1', owner: 'Lilian', date: '2026-10-25T10:00:00Z' }
  const result = await actions.updateGenericActivity('a1', { type: 'MEETING', date: state.activity.date, result: '', notes: '', contactId: 'other', owner: 'Eric' })
  assert.equal(result.success, true)
  const patch = state.updated.at(-1).data
  assert.equal(patch.notes, ''); assert.equal(patch.result, ''); assert.equal(patch.durationMinutes, null)
  for (const key of ['owner', 'contactId', 'opportunityId', 'coldCallTargetId', 'relationshipId']) assert.ok(!(key in patch))
})
await test('legacy future activity may be corrected without silently changing its date', async () => {
  state.activity.date = new Date(Date.now() + 86400000).toISOString()
  assert.equal((await actions.updateGenericActivity('a1', { type: 'MEETING', date: state.activity.date, notes: 'Corrigé' })).success, true)
})
await test('invalid task date/type rejected', async () => {
  const n = state.created.length
  assert.equal((await tasks.createManualTask({ contactId: 'brice', type: 'BAD', dueAt: 'invalid', priority: 'MEDIUM' })).success, false)
  assert.equal(state.created.length, n)
})
await test('all mutations reject unauthenticated calls', async () => {
  state.owner = null
  const n = state.created.length, edits = state.updated.length
  assert.equal((await actions.createGenericActivity({ contactId: 'brice', type: 'NOTE', date: '2026-10-25T10:00:00Z' })).success, false)
  assert.equal((await actions.updateGenericActivity('a1', { type: 'NOTE', date: '2026-10-25T10:00:00Z' })).success, false)
  assert.equal((await tasks.createManualTask({ contactId: 'brice', type: 'MEETING', dueAt: '2026-10-26T14:30:00Z', priority: 'MEDIUM' })).success, false)
  assert.equal(state.created.length, n); assert.equal(state.updated.length, edits)
  state.owner = 'Eric'
})
await test('contact history includes archived-target and opportunity-only records without leaking other contacts', () => {
  const targets = [{ id: 't1', contactId: 'brice', archived: true }]
  const opportunities = [{ id: 'o1', primaryContactId: 'brice' }]
  const items = [{ id: 'direct', contactId: 'brice' }, { id: 'target', coldCallTargetId: 't1' }, { id: 'opp', opportunityId: 'o1' }, { id: 'other', contactId: 'other', coldCallTargetId: 't1', opportunityId: 'o1' }, { id: 'unrelated' }]
  assert.equal(history.getContactHistory(items, 'brice', targets, opportunities).map(x => x.id).join(','), 'direct,target,opp')
})
await test('Paris form dates round-trip across winter, summer and UTC midnight', () => {
  for (const [instant, date, time] of [
    ['2026-10-26T14:30:00.000Z', '2026-10-26', '15:30'],
    ['2026-07-01T13:30:00.000Z', '2026-07-01', '15:30'],
    ['2026-07-01T22:30:00.000Z', '2026-07-02', '00:30'],
  ]) {
    const form = history.getParisFormDateTime(instant)
    assert.equal(form.date, date); assert.equal(form.time, time)
    assert.equal(timezone.createISOFromParisDateTime(form.date, form.time), instant)
  }
})
await test('no CRM read is silently capped (maxRecords) except the recent import batches list', async () => {
  const { readFileSync, readdirSync, statSync } = await import('node:fs')
  const walk = (dir) => readdirSync(dir).flatMap((name) => {
    const path = `${dir}/${name}`
    return statSync(path).isDirectory() ? walk(path) : /\.tsx?$/.test(name) ? [path] : []
  })
  const allowed = ['getImportBatches({ maxRecords: 50 })']
  const offenders = [...walk('app'), ...walk('lib')].flatMap((file) =>
    readFileSync(file, 'utf8').split('\n')
      .filter((line) => /maxRecords: \d{2,}/.test(line) && !allowed.some((ok) => line.includes(ok)))
      .map((line) => `${file}: ${line.trim()}`))
  assert.equal(offenders.length, 0, offenders.join('\n'))
})
const focusState = { target: null, statusChanges: [], conversions: [], created: [], updatedOpps: [], updatedTasks: [] }
state.focus = focusState
const focus = await load('app/focus/actions.ts', {
  '@/lib/airtable': `export async function createActivity(data) { state.focus.created.push({ kind: 'activity', ...data }) }
    export async function createTask(data) { state.focus.created.push({ kind: 'task', ...data }) }
    export async function updateTask(id, data) { state.focus.updatedTasks.push({ id, data }) }
    export async function updateOpportunity(id, data) { state.focus.updatedOpps.push({ id, data }) }
    export async function createStageHistory() {}
    export async function getTasks() { return [] }
    export async function getColdCallTargetById() { return state.focus.target }`,
  '@/lib/cold-call/status-manager': `export async function changeColdCallStatus(params) { state.focus.statusChanges.push(params); return { success: true, statusChanged: true } }`,
  '@/lib/prospecting/opportunity-converter': `export async function convertProspectingTargetToOpportunity(params) { state.focus.conversions.push(params); return { success: true, opportunityId: 'opp-new' } }`,
  'next/cache': `export function revalidatePath() {}`,
})
const focusConversation = (overrides = {}) => focus.processConversation({ taskId: 'task1', opportunityId: null, contactId: 'c1', coldCallTargetId: 't1', owner: 'Lilian', currentStage: null, ...overrides })
await test('Focus conversation keeps the prospect in prospecting: no Opportunity, status Échange', async () => {
  focusState.target = { id: 't1', callStatus: 'À appeler' }
  assert.equal((await focusConversation()).success, true)
  assert.equal(focusState.conversions.length, 0)
  assert.equal(focusState.statusChanges.at(-1).targetId, 't1'); assert.equal(focusState.statusChanges.at(-1).toStatus, 'Échange')
  const activity = focusState.created.find((item) => item.kind === 'activity')
  assert.equal(activity.result, 'CONVERSATION'); assert.equal(activity.coldCallTargetId, 't1'); assert.equal(activity.opportunityId, undefined)
  assert.equal(focusState.updatedTasks.at(-1).data.status, 'DONE')
})
await test('Focus conversation never moves a qualified or converted prospect backwards', async () => {
  for (const callStatus of ['Échange', 'Qualifié', 'RDV booké', 'Converti', 'Pas intéressé', 'Mauvais numéro']) {
    const before = focusState.statusChanges.length
    focusState.target = { id: 't1', callStatus }
    await focusConversation()
    assert.equal(focusState.statusChanges.length, before, callStatus)
  }
  assert.equal(focusState.conversions.length, 0)
})
await test('Focus conversation on an existing Opportunity keeps its links and creates nothing new', async () => {
  const before = focusState.statusChanges.length
  await focusConversation({ opportunityId: 'o1', currentStage: 'RDV' })
  assert.equal(focusState.conversions.length, 0); assert.equal(focusState.statusChanges.length, before)
  assert.equal(focusState.created.at(-1).opportunityId, 'o1'); assert.equal(focusState.updatedOpps.length, 0)
})
await test('Focus booked meeting still converts the prospect at stage RDV', async () => {
  await focus.processMeetingBooked({ taskId: 'task2', opportunityId: null, contactId: 'c1', coldCallTargetId: 't1', owner: 'Lilian', currentStage: null, meetingDate: '2026-12-01', meetingTime: '10:00' })
  assert.equal(focusState.conversions.length, 1)
  assert.equal(focusState.conversions[0].initialStage, 'RDV'); assert.equal(focusState.conversions[0].activityResult, 'MEETING_BOOKED')
})
const early = await load('lib/prospecting/early-opportunities.ts')
await test('early opportunities are classified A (meeting), B (conversation only), C (economic signal)', async () => {
  const opp = (id, stage, extra = {}) => ({ id, stage, businessLineId: 'bl', owner: 'Lilian', createdAt: `2026-10-0${id.length}`, potentialValue: null, ...extra })
  const rows = early.classifyEarlyOpportunities({
    opportunities: [opp('a', 'Échange'), opp('bb', 'Échange'), opp('ccc', 'Qualifié', { potentialValue: 12000 }), opp('dddd', 'RDV'), opp('eeeee', 'Contacté')],
    activities: [
      { opportunityId: 'a', type: 'CALL', result: 'MEETING_BOOKED' },
      { opportunityId: 'bb', type: 'CALL', result: 'CONVERSATION' },
      { opportunityId: 'bb', type: 'CALL', result: 'CONVERSATION' },
    ],
    tasks: [{ opportunityId: 'bb', type: 'FOLLOW_UP', status: 'TODO' }, { opportunityId: 'eeeee', type: 'MEETING', status: 'CANCELLED' }],
    valueEvents: [],
    targets: [{ opportunityId: 'bb', callStatus: 'Converti' }],
  })
  assert.equal(rows.map((r) => `${r.id}:${r.group}`).join(' '), 'a:A bb:B ccc:C eeeee:B', 'RDV stage excluded, cancelled meeting ignored')
  const b = rows.find((r) => r.id === 'bb')
  assert.equal(b.activityResults.CONVERSATION, 2); assert.equal(b.hasTodoTask, true); assert.equal(b.linkedTargetStatuses[0], 'Converti')
  const summary = early.summarizeEarlyOpportunities(rows)
  assert.equal(summary.total, 4); assert.equal(summary.byGroup.B, 2)
})
const ownerOptionsLib = await load('lib/users/owner-options.ts')
const ownerState = { users: [] }
const ownersLib = await load('lib/users/owners.ts', { '@/lib/airtable': `export async function getUsers() { return globalThis.ownerState.users }` }, { globalThis: { ownerState } })
await test('owners come from active USERS, a third salesperson works without code change', async () => {
  ownerState.users = [
    { name: 'Lilian', active: true, passwordHash: 'x' }, { name: 'Eric', active: true, passwordHash: 'x' },
    { name: 'Camille', active: true, passwordHash: 'x' }, { name: 'Ancien', active: false, passwordHash: 'x' },
  ]
  assert.equal((await ownersLib.getActiveOwners()).join(','), 'Camille,Eric,Lilian')
  assert.equal(await ownersLib.isValidOwner('Camille'), true)
  assert.equal(await ownersLib.isValidOwner('Ancien'), false)
  await ownersLib.assertValidOwner(undefined)
  await assert.rejects(ownersLib.assertValidOwner('Inconnu'), /utilisateur actif/)
  assert.equal(ownerOptionsLib.ownerOptions(['Eric', 'Lilian'], 'Ancien', 'Eric', null).join(','), 'Eric,Lilian,Ancien', 'a stored inactive owner stays selectable')
})
const currentOwnerLib = await load('lib/utils/current-owner.ts', { '@/auth': `export async function auth() { return globalThis.ownerState.session }` }, { globalThis: { ownerState }, process: { env: { NODE_ENV: 'production' } } })
await test('the current owner is the signed-in user name, whatever the name', async () => {
  ownerState.session = { user: { name: 'Camille' } }
  assert.equal(await currentOwnerLib.getCurrentOwner(), 'Camille')
  ownerState.session = null
  await assert.rejects(currentOwnerLib.getCurrentOwner(), /No authenticated user session/)
})
const throttle = await load('lib/auth/login-throttle.ts')
await test('login is refused after 5 failures for 15 minutes, then allowed again', async () => {
  const t0 = Date.UTC(2026, 10, 27, 9, 0)
  for (let i = 0; i < 5; i++) { assert.equal(throttle.isLoginBlocked('x@kls3.test', t0), false); throttle.recordLoginFailure('x@kls3.test', t0) }
  assert.equal(throttle.isLoginBlocked('x@kls3.test', t0 + 60000), true)
  assert.equal(throttle.isLoginBlocked('other@kls3.test', t0), false, 'other accounts are not affected')
  assert.equal(throttle.isLoginBlocked('x@kls3.test', t0 + 15 * 60000), false)
  throttle.recordLoginFailure('y@kls3.test', t0); throttle.clearLoginFailures('y@kls3.test')
  assert.equal(throttle.isLoginBlocked('y@kls3.test', t0), false)
})
const sessionCheck = await load('lib/auth/session-check.ts')
await test('a session ends within 15 minutes once the user is deactivated, and survives an Airtable outage', async () => {
  const now = Date.UTC(2026, 10, 27, 9, 0)
  const token = { email: 'lilian@kls3.test', name: 'Lilian', role: 'SALES', checkedAt: now - 60000 }
  let reads = 0
  const inactive = async () => { reads++; return { name: 'Lilian', role: 'SALES', active: false } }
  assert.equal(await sessionCheck.recheckSessionUser(token, inactive, now), token, 'checked less than 15 min ago: no read')
  assert.equal(reads, 0)
  const stale = { ...token, checkedAt: now - 16 * 60000 }
  assert.equal(await sessionCheck.recheckSessionUser(stale, inactive, now), null)
  assert.equal(await sessionCheck.recheckSessionUser(stale, async () => null, now), null, 'removed user')
  const outage = async () => { throw new Error('Airtable down') }
  assert.equal(await sessionCheck.recheckSessionUser(stale, outage, now), stale)
  const refreshed = await sessionCheck.recheckSessionUser(stale, async () => ({ name: 'Lilian S', role: 'SALES_DIRECTOR', active: true }), now)
  assert.equal(refreshed.role, 'SALES_DIRECTOR'); assert.equal(refreshed.name, 'Lilian S'); assert.equal(refreshed.checkedAt, now)
})
const formula = await load('lib/airtable/formula.ts')
await test('values put in Airtable formulas cannot break out of the string', async () => {
  assert.equal(formula.formulaString('eric@kls3.test'), '"eric@kls3.test"')
  assert.equal(formula.formulaString('x" OR "1"="1'), '"x\\" OR \\"1\\"=\\"1"')
  assert.equal(formula.formulaString('a\\'), '"a\\\\"')
  assert.equal(formula.formulaString(null), '""')
})
const rateLimit = await load('lib/auth/rate-limit.ts')
await test('public card events are limited per visitor and card', async () => {
  const t0 = 1_000_000
  for (let i = 0; i < 60; i++) assert.equal(rateLimit.allowRequest('k', 60, 60000, t0), true)
  assert.equal(rateLimit.allowRequest('k', 60, 60000, t0 + 1), false)
  assert.equal(rateLimit.allowRequest('other', 60, 60000, t0 + 1), true)
  assert.equal(rateLimit.allowRequest('k', 60, 60000, t0 + 60000), true)
})
const roleState = { session: null }
const roles = await load('lib/auth/roles.ts', { '@/auth': `export async function auth() { return globalThis.roleState.session }` }, { globalThis: { roleState } })
await test('sensitive actions are reserved to ADMIN and SALES_DIRECTOR roles', async () => {
  roleState.session = { user: { name: 'Eric', role: 'ADMIN' } }; assert.equal(await roles.denyUnlessRole(), null)
  roleState.session = { user: { name: 'Lilian', role: 'SALES_DIRECTOR' } }; assert.equal(await roles.denyUnlessRole(), null)
  roleState.session = { user: { name: 'Camille', role: 'SALES' } }; assert.match(await roles.denyUnlessRole(), /réservée/)
  roleState.session = null; assert.match(await roles.denyUnlessRole(), /réservée/)
})
const { renderToStaticMarkup } = require('react-dom/server')
const today = await load('app/today/today-tasks-section.tsx', {
  '@/lib/airtable': `export async function getOpportunities() { return [] }
    export async function getCompanies() { return [{id: 'c1', name: 'SIE Groupe'}] }
    export async function getContacts() { return [{id: 'brice', firstName: 'Brice', lastName: 'Miotto', companyId: 'c1', businessLineIds: []}, {id: 'solo', firstName: 'Contact', lastName: 'Solo', businessLineIds: []}] }
    export async function getColdCallTargets() { return [] }`,
  'next/navigation': `export function useRouter() { return { refresh() {} } }`,
  'next/link': `const React = require('react'); export default function Link({href, children, ...props}) { return React.createElement('a', {href, ...props}, children) }`,
  './actions': `export async function completeTaskAction() {} export async function cancelTaskAction() {}`,
})
await test('Today shows the company and contact for a standalone meeting', async () => {
  const tree = await today.TodayTasksSection({ tasks: [{id: 'm1', type: 'MEETING', contactId: 'brice', status: 'TODO', owner: 'Eric'}], businessLineMap: {} })
  const html = renderToStaticMarkup(tree)
  assert.match(html, /SIE Groupe/); assert.match(html, /Brice Miotto/)
})
await test('Today still identifies a contact with no company', async () => {
  const tree = await today.TodayTasksSection({ tasks: [{id: 'm2', type: 'MEETING', contactId: 'solo', status: 'TODO', owner: 'Eric'}], businessLineMap: {} })
  const html = renderToStaticMarkup(tree)
  assert.match(html, /Contact Solo/); assert.match(html, /href="\/contacts\/solo"/)
})
// Airtable HTTP layer: fetch mocked, retry delays recorded instead of awaited
const http = { calls: [], responses: [], delays: [], active: 0, maxActive: 0 }
function airtableResponse(status, body = {}, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers })
}
const airtable = await load('lib/airtable/client.ts', {
  './config': `export const TABLE_NAMES = new Proxy({}, { get: (_, name) => name })
    export function getTableUrl(table) { return 'https://api.airtable.test/v0/base/' + table }
    export function getHeaders() { return { Authorization: 'Bearer test', 'Content-Type': 'application/json' } }`,
  'next/cache': `export function unstable_cache(fn) { return fn }`,
}, {
  process: { env: {} }, URL, Response,
  setTimeout: (resolve, ms) => { http.delays.push(ms); setImmediate(resolve) },
  fetch: async (url, init) => {
    http.calls.push({ url, method: init.method })
    http.active++; http.maxActive = Math.max(http.maxActive, http.active)
    await new Promise(resolve => setImmediate(resolve))
    http.active--
    const next = http.responses.shift()
    return typeof next === 'function' ? next() : next ?? airtableResponse(200, { records: [] })
  },
})
const silentWarn = async (run) => { const warn = console.warn; console.warn = () => {}; try { await run() } finally { console.warn = warn } }
function resetHttp(responses) { Object.assign(http, { calls: [], responses, delays: [], active: 0, maxActive: 0 }) }
const goalRecord = { id: 'g1', fields: { 'Business Line': ['bl1'], Metric: 'PAID_MEETINGS', Target: 8 } }
await test('Airtable read retries after 429 and returns the data', () => silentWarn(async () => {
  resetHttp([airtableResponse(429), airtableResponse(200, { records: [goalRecord] })])
  const goals = await airtable.getGoals()
  assert.equal(goals.length, 1); assert.equal(goals[0].id, 'g1')
  assert.equal(http.calls.length, 2); assert.deepEqual(http.delays, [1000])
  assert.match(http.calls[0].url, /pageSize=100/)
}))
await test('Airtable 429 on every attempt throws AirtableError after 3 retries', () => silentWarn(async () => {
  resetHttp([429, 429, 429, 429, 429].map(status => () => airtableResponse(status)))
  await assert.rejects(airtable.getTasks(), error => error.name === 'AirtableError' && error.statusCode === 429)
  assert.equal(http.calls.length, 4); assert.deepEqual(http.delays, [1000, 2000, 4000])
}))
await test('Airtable honours Retry-After', () => silentWarn(async () => {
  resetHttp([airtableResponse(429, {}, { 'Retry-After': '30' }), airtableResponse(200, { records: [] })])
  await airtable.getContacts()
  assert.deepEqual(http.delays, [30000])
}))
await test('Airtable write receiving 500 is not replayed', () => silentWarn(async () => {
  resetHttp([airtableResponse(500), airtableResponse(200, { id: 't1', fields: {} })])
  await assert.rejects(airtable.createTask({ type: 'CALL', dueAt: '2026-12-01T09:00:00Z', priority: 'MEDIUM', status: 'TODO', owner: 'Eric' }), error => error.statusCode === 500)
  assert.equal(http.calls.length, 1); assert.equal(http.calls[0].method, 'POST'); assert.deepEqual(http.delays, [])
}))
await test('Airtable write is retried on 429 only', () => silentWarn(async () => {
  resetHttp([airtableResponse(429), airtableResponse(200, { id: 't1', fields: {} })])
  await airtable.deleteTask('t1')
  assert.deepEqual(http.calls.map(call => call.method), ['DELETE', 'DELETE'])
}))
await test('Airtable never runs more than 4 requests at once', async () => {
  resetHttp([])
  await Promise.all(Array.from({ length: 12 }, (_, index) => airtable.airtableFetch(`https://api.airtable.test/v0/base/T${index}`)))
  assert.equal(http.calls.length, 12); assert.equal(http.maxActive, 4)
})
const forgotten = await load('lib/prospecting/forgotten-files.ts')
await test('Forgotten files: engaged prospects idle 14+ days without open task, never in bulk', () => {
  const now = new Date('2026-11-27T12:00:00Z')
  const base = { contactId: 'c1', businessLineId: 'bl', owner: 'Lilian', archived: false, opportunityId: null, createdAt: '2026-09-01T10:00:00Z', updatedAt: '2026-10-01T10:00:00Z' }
  const targets = [
    { ...base, id: 't-old', companyId: 'co1', callStatus: 'Échange' },
    { ...base, id: 't-qualified', companyId: 'co2', callStatus: 'Qualifié', updatedAt: '2026-11-05T10:00:00Z' },
    { ...base, id: 't-recent-call', companyId: 'co3', callStatus: 'Échange' },
    { ...base, id: 't-task', companyId: 'co4', callStatus: 'À rappeler' },
    { ...base, id: 't-new', companyId: 'co5', callStatus: 'À appeler' },
    { ...base, id: 't-opp', companyId: 'co6', callStatus: 'Échange', opportunityId: 'o1' },
    { ...base, id: 't-archived', companyId: 'co7', callStatus: 'Échange', archived: true },
    { ...base, id: 't-other', companyId: 'co8', callStatus: 'Échange', owner: 'Eric' },
    { ...base, id: 't-done-task', companyId: 'co9', callStatus: 'À rappeler' },
  ]
  const tasks = [
    { id: 'k1', coldCallTargetId: 't-task', status: 'TODO' },
    { id: 'k2', coldCallTargetId: 't-done-task', status: 'DONE' },
  ]
  const activities = [
    { id: 'a1', coldCallTargetId: 't-recent-call', date: '2026-11-20T10:00:00Z' },
    { id: 'a2', coldCallTargetId: 't-old', date: '2026-10-10T10:00:00Z' },
  ]
  const files = forgotten.findForgottenFiles({ targets, tasks, activities, owner: 'Lilian', now })
  assert.equal(files.map(file => file.targetId).join(','), 't-qualified,t-old,t-done-task')
  assert.equal(files[1].idleDays, 48); assert.equal(files[1].lastTouchAt, '2026-10-10T10:00:00Z')
  assert.equal(files[0].idleDays, 22)
})
await test('Forgotten files: proposed follow-up is the next business day at 09:30', () => {
  const due = new Date(forgotten.proposedFollowUpAt(new Date(2026, 10, 27, 18, 0)))
  assert.equal(due.getDay(), 1); assert.equal(due.getDate(), 30); assert.equal(due.getHours(), 9); assert.equal(due.getMinutes(), 30)
})
const goalProgress = await load('lib/goals/goal-progress.ts')
await test('Goals: metric and period codes are normalised, unknown codes stay unknown', () => {
  assert.equal(goalProgress.normalizeGoalMetric('PAID_MEETINGS'), 'PAID_MEETINGS')
  assert.equal(goalProgress.normalizeGoalMetric('RDV rémunérés'), 'PAID_MEETINGS')
  assert.equal(goalProgress.normalizeGoalMetric('Nouveaux clients'), 'NEW_SUBSCRIPTIONS')
  assert.equal(goalProgress.normalizeGoalMetric('Signed projects'), 'SIGNATURES')
  assert.equal(goalProgress.normalizeGoalMetric('Taux de closing'), null)
  assert.equal(goalProgress.normalizeGoalPeriod('Mensuel'), 'month')
  assert.equal(goalProgress.normalizeGoalPeriod('MONTHLY'), 'month')
  assert.equal(goalProgress.normalizeGoalPeriod('Trimestre'), 'quarter')
  assert.equal(goalProgress.normalizeGoalPeriod(undefined), null)
})
await test('Goals: actuals use confirmed Value Events and attributed Activities only', () => {
  const goals = [
    { id: 'g-paul', businessLineId: 'bl-paul', metric: 'PAID_MEETINGS', period: 'Monthly', target: 8, ambitiousTarget: 12, startDate: null, endDate: null },
    { id: 'g-calls', businessLineId: 'bl-paul', metric: 'Appels', period: 'Mensuel', target: 100, ambitiousTarget: null, startDate: null, endDate: null },
    { id: 'g-revenue', businessLineId: 'bl-kls3', metric: 'CA', period: 'Month', target: 12000, ambitiousTarget: null, startDate: '2026-11-01', endDate: '2026-11-30' },
    { id: 'g-old', businessLineId: 'bl-paul', metric: 'CALLS', period: 'Month', target: 10, ambitiousTarget: null, startDate: '2026-09-01', endDate: '2026-09-30' },
    { id: 'g-unknown', businessLineId: 'bl-paul', metric: 'Taux de closing', period: 'Month', target: 30, ambitiousTarget: null, startDate: null, endDate: null },
  ]
  const data = {
    opportunities: [{ id: 'o1', businessLineId: 'bl-paul', createdAt: '2026-11-05T10:00:00' }],
    coldCallTargets: [{ id: 't1', businessLineId: 'bl-paul' }, { id: 't2', businessLineId: 'bl-kls3' }],
    activities: [
      { id: 'a1', type: 'CALL', result: 'NO_ANSWER', date: '2026-11-03T10:00:00', opportunityId: null, coldCallTargetId: 't1' },
      { id: 'a2', type: 'CALL', result: 'CONVERSATION', date: '2026-11-04T10:00:00', opportunityId: 'o1', coldCallTargetId: null },
      { id: 'a3', type: 'CALL', result: 'NO_ANSWER', date: '2026-11-04T11:00:00', opportunityId: null, coldCallTargetId: 't2' },
      { id: 'a4', type: 'CALL', result: 'NO_ANSWER', date: '2026-10-31T11:00:00', opportunityId: null, coldCallTargetId: 't1' },
      { id: 'a5', type: 'CALL', result: 'NO_ANSWER', date: '2026-11-04T11:00:00', opportunityId: null, coldCallTargetId: null },
    ],
    valueEvents: [
      { id: 'v1', businessLineId: 'bl-paul', eventType: 'PAID_MEETING', status: 'CONFIRMED', eventDate: '2026-11-10', amount: 100, revenueType: 'ONE_SHOT' },
      { id: 'v2', businessLineId: 'bl-paul', eventType: 'PAID_MEETING', status: 'PAID', eventDate: '2026-11-12', amount: 100, revenueType: 'ONE_SHOT' },
      { id: 'v3', businessLineId: 'bl-paul', eventType: 'PAID_MEETING', status: 'PENDING', eventDate: '2026-11-12', amount: 100, revenueType: 'ONE_SHOT' },
      { id: 'v4', businessLineId: 'bl-paul', eventType: 'PAID_MEETING', status: 'CANCELLED', eventDate: '2026-11-13', amount: 100, revenueType: 'ONE_SHOT' },
      { id: 'v5', businessLineId: 'bl-kls3', eventType: 'SIGNED_PROJECT', status: 'CONFIRMED', eventDate: '2026-11-20', amount: 12000, revenueType: 'PROJECT' },
    ],
  }
  const period = { start: new Date(2026, 10, 1), end: new Date(2026, 10, 27, 23, 59, 59) }
  const rows = goalProgress.buildGoalProgress(goals, period, data, new Date(2026, 10, 15, 12))
  assert.equal(rows.map(row => row.goal.id).join(','), 'g-paul,g-calls,g-revenue,g-unknown')
  const [paul, calls, revenue, unknown] = rows
  assert.equal(paul.status, 'measured'); assert.equal(paul.actual, 2); assert.equal(paul.target, 8); assert.equal(paul.percent, 25)
  assert.equal(paul.window.start.getDate(), 1); assert.equal(paul.window.end.getDate(), 30)
  assert.ok(paul.expectedByNow > 3 && paul.expectedByNow < 4.5)
  assert.equal(calls.actual, 2)
  assert.equal(revenue.actual, 12000); assert.equal(revenue.unit, 'currency'); assert.equal(revenue.percent, 100)
  assert.equal(unknown.status, 'unknown_metric')
})
await test('Goals: a goal without dates or a known period is flagged, not measured', () => {
  const rows = goalProgress.buildGoalProgress(
    [{ id: 'g1', businessLineId: 'bl', metric: 'CALLS', period: 'Sprint', target: 5, ambitiousTarget: null, startDate: null, endDate: null }],
    { start: new Date(2026, 10, 1), end: new Date(2026, 10, 27) },
    { opportunities: [], coldCallTargets: [], activities: [], valueEvents: [] }
  )
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'unknown_period')
})
const csvLib = await load('lib/imports/csv.ts')
const importPlanner = await load('lib/imports/sales-os-import.ts', {}, { URL })
await test('CSV import: parses French CSV, detects duplicates in CRM and in file, never plans an Opportunity', () => {
  const csv = '﻿Entreprise;SIREN;Site web;Code postal;Secteur;Prénom;Nom;Email;Téléphone;Mobile;Colonne X\r\n' +
    '"Fonds ""Alpha""";123 456 789;alpha.fr;75008;;Anne;Durand;anne@alpha.fr;01 23 45 67 89;06 11 22 33 44;x\r\n' +
    'Beta Capital;;https://www.beta.fr;69002;Fonds d\'Investissement;Paul;Martin;paul@beta.fr;;;\n' +
    'Beta Capital SAS;;beta.fr;;;Julie;Roux;julie@gmail.com;;;\n' +
    'Gamma;;;;;Luc;Petit;luc@gamma.io;;;\n' +
    ';;;;;Sans;Entreprise;;;;\n' +
    'Delta;98765432100012;;;;Zoé;Blanc;zoe@delta.fr;;;\n'
  const table = csvLib.parseCsv(csv)
  assert.equal(table.rows.length, 6); assert.equal(table.rows[0].Entreprise, 'Fonds "Alpha"')
  const companies = [
    { id: 'cA', name: 'Alpha Gestion', registryNumber: '123456789', website: null, phone: null, email: null, postalCode: null },
    { id: 'cD', name: 'Delta', registryNumber: null, website: null, phone: null, email: null, postalCode: null },
  ]
  const contacts = [{ id: 'kZ', firstName: 'Zoé', lastName: 'Blanc', companyId: 'cD', email: 'zoe@delta.fr', phone: null }]
  const targets = [{ id: 't1', companyId: 'cD', contactId: 'kZ', businessLineId: 'FI', archived: false }]
  const plan = importPlanner.planImport({ rows: table.rows, headers: table.headers, companies, contacts, targets, businessLineId: 'FI', createTargets: true })
  const [alpha, beta, betaSas, gamma, missing, delta] = plan.rows
  assert.equal(alpha.company.state, 'EXISTING'); assert.equal(alpha.company.matchedBy, 'SIREN')
  assert.equal(alpha.data.phone, '01 23 45 67 89'); assert.match(alpha.data.notes, /Mobile : 06 11 22 33 44/)
  assert.equal(beta.company.state, 'CREATE'); assert.equal(beta.data.industry, "Fonds d'Investissement")
  assert.equal(betaSas.company.state, 'IN_FILE'); assert.equal(betaSas.company.matchedBy, 'domaine')
  assert.equal(betaSas.contact.state, 'CREATE', 'a personal gmail address never merges companies')
  assert.equal(gamma.target, 'CREATE')
  assert.equal(missing.errors.length, 1); assert.equal(missing.target, 'NONE')
  assert.equal(delta.company.state, 'EXISTING'); assert.equal(delta.contact.state, 'EXISTING'); assert.equal(delta.target, 'EXISTING')
  assert.equal(plan.unknownColumns.join(','), 'Colonne X')
  assert.equal(plan.summary.rejected, 1); assert.equal(plan.summary.companiesToCreate, 2); assert.equal(plan.summary.targetsToCreate, 4)
  assert.ok(!JSON.stringify(plan).toLowerCase().includes('opportunit'), 'the plan never mentions an Opportunity')
})
await test('CSV import: a contact belonging to another company gets no prospecting target', () => {
  const table = csvLib.parseCsv('Entreprise,Email,Prénom,Nom\nNouvelle SAS,zoe@delta.fr,Zoé,Blanc\n')
  const plan = importPlanner.planImport({ rows: table.rows, headers: table.headers, companies: [],
    contacts: [{ id: 'kZ', firstName: 'Zoé', lastName: 'Blanc', companyId: 'cD', email: 'zoe@delta.fr' }], targets: [], businessLineId: 'FI', createTargets: true })
  assert.equal(plan.rows[0].contact.state, 'EXISTING'); assert.equal(plan.rows[0].target, 'NONE')
  assert.match(plan.rows[0].warnings.join(' '), /autre entreprise/)
})
const callQueue = await load('lib/prospecting/call-queue.ts')
await test('call queue: explainable fixed order, follow-ups first, clicks only raise priority', () => {
  const now = new Date('2026-11-27T10:00:00Z')
  const t = (id, callStatus, extra = {}) => ({ id, companyId: `c-${id}`, contactId: `p-${id}`, businessLineId: 'bl', owner: 'Lilian', callStatus,
    opportunityId: null, archived: false, createdAt: '2026-10-01T09:00:00Z', updatedAt: '2026-11-01T09:00:00Z', ...extra })
  const targets = [
    t('never', 'À appeler'), t('old', 'Échange'), t('late', 'À rappeler'), t('today', 'À appeler'),
    t('later', 'À appeler'), t('click', 'À appeler'), t('callback', 'À rappeler'), t('wrong', 'Mauvais numéro'),
    t('converted', 'Qualifié', { opportunityId: 'opp' }), t('newer', 'À appeler', { createdAt: '2026-11-20T09:00:00Z' }),
  ]
  const task = (target, dueAt) => ({ id: `task-${target}`, coldCallTargetId: target, opportunityId: null, contactId: null, type: 'CALL', status: 'TODO', dueAt })
  const tasks = [task('late', '2026-11-24T09:00:00Z'), task('today', '2026-11-27T15:00:00Z'), task('later', '2026-12-02T09:00:00Z')]
  const call = (target, date) => ({ id: `a-${target}`, coldCallTargetId: target, type: 'CALL', date })
  const activities = [call('old', '2026-11-10T09:00:00Z'), call('callback', '2026-11-20T09:00:00Z')]
  const signals = [{ businessLineId: 'bl', companyId: 'c-click', contactId: 'p-click', priority: 'HIGH', state: 'AVAILABLE', reason: '1 clic(s) sur le CTA', lastSignalAt: '2026-11-26T08:00:00Z' }]
  const queue = callQueue.buildCallQueue({ targets, tasks, activities, signals, now })
  assert.equal(queue.map((item) => item.targetId).join(','), 'late,today,click,callback,never,newer,old')
  assert.equal(queue.map((item) => item.rule).join(','), 'OVERDUE_TASK,TASK_TODAY,CAMPAIGN_CLICK,CALLBACK_NO_DATE,NEVER_CALLED,NEVER_CALLED,OLDEST_CONTACT')
  assert.match(queue[0].reason, /3 jours de retard/)
  assert.match(queue[1].reason, /16:00/, 'times are shown in Paris time')
  assert.match(queue[6].reason, /il y a 17 jours/)
  assert.ok(queue.every((item) => item.reason), 'every prospect shows its reason')
  assert.equal(callQueue.buildCallQueue({ targets: [...targets].reverse(), tasks, activities, signals, now }).map((item) => item.targetId).join(','),
    queue.map((item) => item.targetId).join(','), 'order is reproducible')
  const calledAfterClick = callQueue.buildCallQueue({ targets: [targets[5]], tasks: [], activities: [call('click', '2026-11-26T12:00:00Z')], signals, now })
  assert.equal(calledAfterClick[0].rule, 'OLDEST_CONTACT', 'a click already followed by a call no longer jumps the queue')
})
const callSeries = await load('lib/prospecting/call-series.ts')
await test('Call series: follow-up only after results that keep the prospect open', () => {
  for (const result of ['NO_ANSWER', 'VOICEMAIL', 'CONVERSATION', 'CALLBACK', 'EMAIL_REQUESTED']) assert.equal(callSeries.needsFollowUp(result), true, result)
  for (const result of ['MEETING_BOOKED', 'NOT_INTERESTED', 'WRONG_NUMBER']) assert.equal(callSeries.needsFollowUp(result), false, result)
  assert.equal(callSeries.followUpTaskType('EMAIL_REQUESTED'), 'EMAIL')
  assert.equal(callSeries.followUpTaskType('CONVERSATION'), 'CALL')
})
await test('Call series: follow-up due dates skip the weekend', () => {
  const friday = new Date(2026, 10, 27, 15, 0)
  const tomorrow = new Date(callSeries.followUpDueAt('TOMORROW', friday))
  assert.equal(tomorrow.getDay(), 1); assert.equal(tomorrow.getDate(), 30); assert.equal(tomorrow.getHours(), 9); assert.equal(tomorrow.getMinutes(), 30)
  const inThree = new Date(callSeries.followUpDueAt('IN_3_DAYS', friday))
  assert.equal(inThree.getDate(), 30)
  const inSeven = new Date(callSeries.followUpDueAt('IN_7_DAYS', friday))
  assert.equal(inSeven.getMonth(), 11); assert.equal(inSeven.getDate(), 4)
})
await test('Call series: session summary counts calls, conversations, meetings and skips', () => {
  const summary = callSeries.summarizeSeries(['NO_ANSWER', 'CONVERSATION', 'MEETING_BOOKED', 'SKIPPED'], new Date(2026, 10, 27, 10, 0), new Date(2026, 10, 27, 10, 25))
  assert.equal(summary.calls, 3); assert.equal(summary.conversations, 2); assert.equal(summary.meetings, 1); assert.equal(summary.skipped, 1); assert.equal(summary.minutes, 25)
})
const briefing = await load('lib/prospecting/call-briefing.ts')
await test('Call briefing: merges target and contact history without duplicates', () => {
  const activities = [
    { id: 'a1', coldCallTargetId: 't1', contactId: 'c1', type: 'CALL', result: 'NO_ANSWER', notes: null, date: '2026-11-01T10:00:00Z' },
    { id: 'a2', coldCallTargetId: 't1', contactId: 'c1', type: 'CALL', result: 'CONVERSATION', notes: 'Rappeler après le budget', date: '2026-11-10T10:00:00Z' },
    { id: 'a3', coldCallTargetId: null, contactId: 'c1', type: 'EMAIL', result: 'EMAIL_SENT', notes: '', date: '2026-11-15T10:00:00Z' },
    { id: 'a4', coldCallTargetId: 't2', contactId: 'c9', type: 'CALL', result: 'CONVERSATION', notes: 'autre prospect', date: '2026-11-20T10:00:00Z' },
  ]
  const tasks = [
    { id: 'k1', coldCallTargetId: 't1', contactId: 'c1', status: 'TODO', dueAt: '2026-12-02T09:30:00Z', type: 'CALL', notes: 'Relance budget' },
    { id: 'k2', coldCallTargetId: 't1', contactId: 'c1', status: 'TODO', dueAt: '2026-12-10T09:30:00Z', type: 'CALL', notes: null },
    { id: 'k3', coldCallTargetId: 't1', contactId: 'c1', status: 'DONE', dueAt: '2026-11-01T09:30:00Z', type: 'CALL', notes: null },
  ]
  const result = briefing.buildCallBriefing({ targetId: 't1', contactId: 'c1', activities, tasks })
  assert.equal(result.calls, 2); assert.equal(result.emails, 1); assert.equal(result.linkedin, 0)
  assert.equal(result.lastExchange.id, 'a2'); assert.equal(result.lastNote.id, 'a2')
  assert.equal(result.recent.map(activity => activity.id).join(','), 'a3,a2,a1')
  assert.equal(result.openTask.id, 'k1')
})
await test('Call briefing: a prospect without history is a first contact', () => {
  const result = briefing.buildCallBriefing({ targetId: 't1', contactId: null, activities: [{ id: 'x', coldCallTargetId: null, contactId: null, type: 'CALL', result: null, notes: null, date: '2026-11-01T10:00:00Z' }], tasks: [] })
  assert.equal(result.calls, 0); assert.equal(result.recent.length, 0); assert.equal(result.openTask, null); assert.equal(result.lastExchange, null)
})
const senderLib = await load('lib/users/sender-identity.ts', {
  '@/lib/airtable': `export async function getUsers() { return globalThis.ownerState.users }`,
  '@/lib/digital-cards': `export async function getDigitalCardBySlug(slug) { return globalThis.ownerState.cards[slug] ?? null }`,
}, { globalThis: { ownerState } })
await test('sender identity comes from the digital card, then USERS, never from a coded first name', async () => {
  ownerState.users = [{ name: 'Camille', firstName: 'Camille', lastName: 'Martin', email: 'Camille@Example.test', active: true }]
  ownerState.cards = { eric: { displayName: 'Eric S.', firstName: 'Eric', lastName: 'S', email: 'eric@kls3.test', title: 'Directeur de missions' } }
  assert.deepEqual({ ...(await senderLib.getSenderIdentity('Eric')) }, { name: 'Eric S.', email: 'eric@kls3.test', title: 'Directeur de missions' })
  assert.deepEqual({ ...(await senderLib.getSenderIdentity('Camille')) }, { name: 'Camille Martin', email: 'camille@example.test', title: '' })
  assert.deepEqual({ ...(await senderLib.getSenderIdentity('Inconnu')) }, { name: 'Inconnu', email: '', title: '' })
})
const callStats = await load('lib/prospecting/call-stats.ts')
await test('calls today are counted for every owner, busiest first', () => {
  const calls = [{ owner: 'Lilian' }, { owner: 'Camille' }, { owner: 'Lilian' }, { owner: null }, { owner: 'Eric' }]
  assert.equal(callStats.callsByOwner(calls), 'Lilian 2 · Camille 1 · Eric 1')
  assert.equal(callStats.callsByOwner([]), '')
})
const blScope = await load('lib/auth/business-line-scope.ts')
await test('BL scope: only SALES with listed business lines is limited; empty list keeps every line (#4)', () => {
  assert.equal(blScope.scopeFor('ADMIN', ['bl1']).all, true)
  assert.equal(blScope.scopeFor('SALES_DIRECTOR', ['bl1']).all, true)
  assert.equal(blScope.scopeFor('SALES', []).all, true)
  assert.equal(blScope.scopeFor('SALES', undefined).all, true)
  const limited = blScope.scopeFor('SALES', ['bl1'])
  assert.equal(limited.all, false)
  assert.equal(blScope.isBusinessLineAllowed(limited, 'bl1'), true)
  assert.equal(blScope.isBusinessLineAllowed(limited, 'bl2'), false)
  assert.equal(blScope.isBusinessLineAllowed(limited, null), true)
  assert.equal(blScope.filterByScope(limited, [{ businessLineId: 'bl1' }, { businessLineId: 'bl2' }, { businessLineId: null }]).length, 2)
})
const blKpis = await load('lib/dashboard/business-line-kpis.ts')
await test('Dashboard 6 KPIs per business line: activity, conversion, weighted pipeline, confirmed revenue (#62)', () => {
  const period = { start: new Date('2026-11-01T00:00:00Z'), end: new Date('2026-11-30T23:59:59Z') }
  const businessLines = [
    { id: 'p', name: 'Paul', active: true, revenueType: 'ONE_SHOT' },
    { id: 'c', name: 'Calymia', active: true, revenueType: 'MRR' },
    { id: 'x', name: 'Archivée', active: false, revenueType: 'PROJECT' },
  ]
  const data = {
    coldCallTargets: [{ id: 't1', businessLineId: 'p' }],
    opportunities: [
      { id: 'o1', businessLineId: 'p', stage: 'RDV', potentialValue: 10000, probability: 60, createdAt: '2026-11-02T00:00:00Z' },
      { id: 'o2', businessLineId: 'p', stage: 'Proposition', potentialValue: 5000, probability: null, createdAt: '2026-11-02T00:00:00Z' },
      { id: 'o3', businessLineId: 'p', stage: 'Gagné', potentialValue: 9000, probability: 100, createdAt: '2026-11-02T00:00:00Z' },
      { id: 'o4', businessLineId: 'c', stage: 'Opportunité', potentialValue: 708, probability: 0.5, createdAt: '2026-11-02T00:00:00Z' },
    ],
    activities: [
      { id: 'a1', type: 'CALL', result: 'NO_ANSWER', coldCallTargetId: 't1', opportunityId: null, date: '2026-11-03T09:00:00Z' },
      { id: 'a2', type: 'CALL', result: 'CONVERSATION', coldCallTargetId: 't1', opportunityId: null, date: '2026-11-03T10:00:00Z' },
      { id: 'a3', type: 'CALL', result: 'MEETING_BOOKED', coldCallTargetId: null, opportunityId: 'o1', date: '2026-11-04T10:00:00Z' },
      { id: 'a4', type: 'CALL', result: 'MEETING_BOOKED', coldCallTargetId: 't1', opportunityId: null, date: '2026-10-04T10:00:00Z' },
    ],
    valueEvents: [
      { businessLineId: 'p', status: 'CONFIRMED', eventType: 'PAID_MEETING', revenueType: 'ONE_SHOT', amount: 100, eventDate: '2026-11-05' },
      { businessLineId: 'p', status: 'PENDING', eventType: 'PAID_MEETING', revenueType: 'ONE_SHOT', amount: 100, eventDate: '2026-11-05' },
      { businessLineId: 'c', status: 'PAID', eventType: 'SUBSCRIPTION_STARTED', revenueType: 'MRR', amount: 59, eventDate: '2026-11-06' },
    ],
  }
  const rows = blKpis.buildBusinessLineKpis({ businessLines, period, data })
  assert.equal(rows.length, 2)
  const paul = rows[0]
  assert.equal(paul.calls, 3); assert.equal(paul.conversations, 1); assert.equal(paul.meetings, 1)
  assert.equal(Math.round(paul.meetingRate * 100), 33)
  assert.equal(paul.weightedPipeline, 6000); assert.equal(paul.openWithoutProbability, 1)
  assert.equal(paul.revenue, 100); assert.equal(paul.newMrr, 0)
  const calymia = rows[1]
  assert.equal(calymia.meetingRate, null); assert.equal(calymia.weightedPipeline, 354); assert.equal(calymia.newMrr, 59); assert.equal(calymia.revenue, 0)
})
const replies = await load('lib/email-replies/reply-matcher.ts', {}, { atob, TextDecoder })
await test('direct email replies: matched by In-Reply-To/References only, auto-replies and own mails ignored (#65)', () => {
  const lines = [
    '* 1 FETCH (UID 11 BODY[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO)] {200}',
    'Message-ID: <R1@client.fr>',
    'In-Reply-To: <ABC@kls3-dev.com>',
    'From: Jeanne Martin <Jeanne@Client.fr>',
    'Subject: =?UTF-8?B?UmU6IETDqW1v?=',
    'Date: Fri, 27 Nov 2026 10:00:00 +0100',
    '',
    ')',
    '* 2 FETCH (UID 12 BODY[HEADER.FIELDS (MESSAGE-ID)] {120}',
    'Message-ID: <R2@client.fr>',
    'References: <zzz@x>',
    ' <abc@kls3-dev.com>',
    'From: other@client.fr',
    'Auto-Submitted: auto-replied',
    '',
    ')',
    '* 3 FETCH (UID 13 BODY[HEADER.FIELDS (MESSAGE-ID)] {120}',
    'Message-ID: <R3@kls3.fr>',
    'In-Reply-To: <abc@kls3-dev.com>',
    'From: eric@kls3.fr',
    '',
    ')',
    '* 4 FETCH (UID 14 BODY[HEADER.FIELDS (MESSAGE-ID)] {120}',
    'Message-ID: <R4@client.fr>',
    'Subject: Re: Démo',
    'From: jeanne@client.fr',
    '',
    ')',
  ]
  const messages = replies.parseImapHeaderFetch(lines)
  assert.equal(messages.length, 4)
  assert.equal(messages[1].headers.references, '<zzz@x> <abc@kls3-dev.com>')
  const sentEmails = [{ id: 'd1', contactId: 'c1', owner: 'Eric', subject: 'Démo', messageId: '<ABC@kls3-dev.com>' }]
  const found = replies.matchDirectReplies({ messages: [...messages, messages[0]], sentEmails, ownAddress: 'Eric@kls3.fr' })
  assert.equal(found.length, 1)
  assert.equal(found[0].sentEmail.id, 'd1'); assert.equal(found[0].from, 'jeanne@client.fr')
  assert.equal(found[0].subject, 'Re: Démo'); assert.equal(found[0].receivedAt, '2026-11-27T09:00:00.000Z')
  assert.equal(replies.replyMarker(found[0].replyMessageId), '[DIRECT_REPLY:<r1@client.fr>]')
  assert.equal(replies.isAutomatedReply({ 'auto-submitted': 'no' }), false)
  assert.equal(replies.isAutomatedReply({ precedence: 'bulk' }), true)
  assert.equal(replies.imapSinceDate(new Date('2026-11-01T12:00:00Z')), '1-Nov-2026')
})
const blDisplay = await load('lib/business-lines/display.ts')
const blFilter = await load('lib/utils/business-line-filter.ts')
await test('business line behaviour comes from BUSINESS_LINES fields, so a new line needs no code (#27)', () => {
  assert.equal(blDisplay.outcomeLabel('PAID_MEETING'), 'RDV rémunérés')
  assert.equal(blDisplay.outcomeLabel('SUBSCRIPTION_STARTED'), 'Nouveaux abonnements')
  assert.equal(blDisplay.outcomeLabel(null), 'Résultats économiques')
  assert.equal(blDisplay.isRecurringRevenue({ revenueType: 'MRR' }), true)
  assert.equal(blDisplay.isRecurringRevenue({ revenueType: 'PROJECT' }), false)
  assert.equal(blDisplay.businessLineLabel({ code: 'NEW_LINE', name: 'Nouvelle ligne' }), 'Nouvelle ligne')
  assert.equal(blDisplay.businessLineLabel(null), '')
  assert.equal(blFilter.parseBusinessLineParam('new_line'), 'NEW_LINE')
  assert.equal(blFilter.parseBusinessLineParam('bad code;'), null)
  assert.equal(blFilter.parseBusinessLineParam(''), null)
  const lines = [{ id: 'bl1', code: 'NEW_LINE' }]
  assert.equal(blFilter.findBusinessLineByCode(lines, 'NEW_LINE').id, 'bl1')
  assert.equal(blFilter.findBusinessLineByCode(lines, 'UNKNOWN'), null)
})
await test('BL scope on screens: rows of other lines hidden, tasks/activities follow their opportunity or target (#4 part 2)', () => {
  const limited = blScope.scopeFor('SALES', ['bl1'])
  const data = {
    businessLines: [{ id: 'bl1' }, { id: 'bl2' }],
    opportunities: [{ id: 'o1', businessLineId: 'bl1' }, { id: 'o2', businessLineId: 'bl2' }],
    coldCallTargets: [{ id: 't1', businessLineId: 'bl2' }],
    valueEvents: [{ businessLineId: 'bl2' }, { businessLineId: 'bl1' }],
    tasks: [{ opportunityId: 'o1' }, { opportunityId: 'o2' }, { coldCallTargetId: 't1' }, { opportunityId: null, coldCallTargetId: null }],
    activities: [{ coldCallTargetId: 't1' }, { opportunityId: 'o1' }],
    stageHistory: [{ opportunityId: 'o2' }],
  }
  const scoped = blScope.scopeCrmData(limited, data)
  assert.deepEqual(scoped.businessLines.map((row) => row.id), ['bl1'])
  assert.deepEqual(scoped.opportunities.map((row) => row.id), ['o1'])
  assert.equal(scoped.coldCallTargets.length, 0); assert.equal(scoped.valueEvents.length, 1)
  assert.equal(scoped.tasks.length, 2); assert.equal(scoped.activities.length, 1); assert.equal(scoped.stageHistory.length, 0)
  assert.equal(blScope.scopeCrmData(blScope.scopeFor('ADMIN', []), data), data)
})
const newUser = await load('lib/users/new-user.ts')
await test('admin "Ajouter un commercial": checks input, unique email and name, known business lines only', () => {
  const existing = [{ name: 'Eric', email: 'eric@kls3-dev.com' }, { name: 'Lilian', email: 'lilian@kls3-dev.com' }]
  const ok = newUser.validateNewUser({ firstName: ' Paul ', lastName: 'Martin', email: ' Paul@KLS3-dev.com ', role: 'SALES', businessLineIds: ['bl1', 'bl1', 'ghost'] }, existing, ['bl1', 'bl2'])
  assert.equal(ok.ok, true)
  assert.equal(ok.user.name, 'Paul'); assert.equal(ok.user.email, 'paul@kls3-dev.com')
  assert.deepEqual([...ok.user.businessLineIds], ['bl1'])
  assert.equal(newUser.validateNewUser({ firstName: 'X', lastName: '', email: 'ERIC@kls3-dev.com', role: 'SALES', businessLineIds: [] }, existing, []).ok, false)
  assert.match(newUser.validateNewUser({ firstName: 'lilian', lastName: 'Durand', email: 'l2@kls3-dev.com', role: 'SALES', businessLineIds: [] }, existing, []).error, /lilian D\./i)
  assert.equal(newUser.validateNewUser({ firstName: 'Zoé', lastName: '', email: 'z@kls3-dev.com', role: 'ADMIN', businessLineIds: [] }, existing, []).ok, false)
  assert.equal(newUser.validateNewUser({ firstName: '', lastName: '', email: 'z@kls3-dev.com', role: 'SALES', businessLineIds: [] }, existing, []).ok, false)
  const pwd = newUser.temporaryPassword(new Uint8Array(12).map((_, i) => i * 37))
  assert.equal(pwd.length, 12); assert.doesNotMatch(pwd, /[0O1l]/)
})
await test('BL scope on direct links: company and relationship pages, reply marking (#4 QA)', async () => {
  const { readFileSync } = await import('node:fs')
  for (const file of ['app/companies/[id]/page.tsx', 'app/relationships/[id]/page.tsx', 'app/contacts/[id]/page.tsx']) {
    const source = readFileSync(file, 'utf8')
    assert.match(source, /currentBusinessLineScope\(\)/, file)
    assert.match(source, /scopeCrmData\(scope/, file)
  }
  assert.match(readFileSync('app/email-campaigns/actions.ts', 'utf8'), /assertBusinessLineInScope\(campaign\.businessLineId\)/)
})
const prospectingMappers = await load('lib/airtable/mappers.ts')
await test('Prospection opens when imported targets have no Created At / Updated At', () => {
  const target = prospectingMappers.mapColdCallTarget({ id: 'recImported', createdTime: '2026-11-24T10:31:11.000Z', fields: {
    Company: ['recCo'], Contact: ['recCt'], 'Business Line': ['recBl'], Owner: 'Lilian', 'Call Status': 'À appeler' } })
  assert.equal(target.createdAt, '2026-11-24T10:31:11.000Z')
  assert.equal(target.updatedAt, '2026-11-24T10:31:11.000Z')
  const bare = { ...target, createdAt: undefined, updatedAt: undefined }
  const queue = callQueue.buildCallQueue({ targets: [bare, { ...bare, id: 'recOther', callStatus: 'À rappeler' }], tasks: [],
    activities: [{ id: 'a1', coldCallTargetId: 'recOther', type: 'CALL', date: undefined }], now: new Date('2026-11-29T10:00:00Z') })
  assert.equal(queue.length, 2)
  assert.equal(queue.find((item) => item.targetId === 'recImported').reason, 'Jamais appelé')
})
const archiveRules = await load('lib/crm/archive-rules.ts')
await test('Archive company/contact: blocked by open opps, active targets, open tasks; delete needs no links (#22)', () => {
  const ctx = { opportunities: [{ companyId: 'co1', primaryContactId: 'c1', stage: 'Gagné' }], targets: [{ id: 't1', companyId: 'co1', contactId: 'c1', archived: true }], tasks: [{ contactId: 'c1', coldCallTargetId: null, status: 'DONE' }] }
  assert.equal(archiveRules.contactArchiveBlockers('c1', ctx).length, 0)
  assert.equal(archiveRules.companyArchiveBlockers('co1', [{ id: 'c1', companyId: 'co1', archived: false }], ctx).length, 0)
  const busy = { opportunities: [{ companyId: 'co1', primaryContactId: 'c1', stage: 'RDV' }], targets: [{ id: 't1', companyId: 'co1', contactId: 'c1', archived: false }], tasks: [{ contactId: null, coldCallTargetId: 't1', status: 'TODO' }] }
  assert.equal(archiveRules.contactArchiveBlockers('c1', busy).length, 3)
  assert.equal(archiveRules.companyArchiveBlockers('co1', [{ id: 'c1', companyId: 'co1', archived: false }], busy).length, 3)
  assert.equal(archiveRules.contactArchiveBlockers('c2', busy).length, 0)
  assert.equal(archiveRules.activeOnly([{ id: 1, archived: true }, { id: 2, archived: false }, { id: 3 }]).length, 2)
  assert.deepEqual([...archiveRules.describeDependencies({ ACTIVITIES: 2, TASKS: 0 })], ['2 activité(s)'])
})
const campaignAudience = await load('lib/brevo/campaign-audience.ts')
await test('Archived companies and contacts never enter a campaign audience (#22)', () => {
  const base = { suppressions: [], targets: [], activities: [], recipients: [], campaigns: [], businessLineId: 'bl', testEmail: null }
  const companies = [{ id: 'co1', primaryBusinessLineId: 'bl', email: 'office@a.fr', archived: false }, { id: 'co2', primaryBusinessLineId: 'bl', email: 'office@b.fr', archived: true }]
  const contacts = [{ id: 'c1', companyId: 'co1', decisionMaker: true, email: 'boss@a.fr', firstName: 'A', lastName: 'B', archived: true }]
  const audience = campaignAudience.buildCampaignAudience({ ...base, companies, contacts })
  assert.equal(audience.length, 1); assert.equal(audience[0].id, 'co1')
  assert.equal(audience[0].options.some((option) => option.email === 'boss@a.fr'), false)
})
const contactPhone = await load('lib/utils/contact-phone.ts')
await test('Contact phones: pro first, then personal, then company switchboard (#28)', () => {
  assert.equal(contactPhone.getCallablePhone({ phone: '01', personalPhone: '06' }, { phone: '09' }).kind, 'PRO')
  const personal = contactPhone.getCallablePhone({ phone: ' ', personalPhone: '06' }, { phone: '09' })
  assert.equal(personal.number, '06'); assert.equal(personal.kind, 'PERSONAL'); assert.equal(personal.label, 'Perso')
  assert.equal(contactPhone.getCallablePhone({ phone: null, personalPhone: null }, { phone: '09' }).kind, 'STANDARD')
  assert.equal(contactPhone.getCallablePhone(null, null), null)
  const contact = prospectingMappers.mapContact({ id: 'recC', createdTime: '2026-11-29T10:00:00Z', fields: { 'First Name': 'A', 'Last Name': 'B', Phone: '01', 'Personal Phone': '06' } })
  assert.equal(contact.phone, '01'); assert.equal(contact.personalPhone, '06')
})
const planningFilters = await load('lib/utils/planning-filters.ts')
await test('Planning: Business Line filter and Paris date parts for rescheduling (#46)', () => {
  const all = { owner: 'ALL', type: 'ALL', businessLine: 'ALL' }
  const item = { owner: 'Lilian', type: 'CALL', businessLineId: 'blFI' }
  const orphan = { owner: 'Eric', type: 'MEETING', businessLineId: null }
  assert.equal(planningFilters.matchesPlanningFilters(item, all), true)
  assert.equal(planningFilters.matchesPlanningFilters(item, { ...all, businessLine: 'blFI' }), true)
  assert.equal(planningFilters.matchesPlanningFilters(item, { ...all, businessLine: 'blAAI' }), false)
  assert.equal(planningFilters.matchesPlanningFilters(orphan, { ...all, businessLine: planningFilters.NO_BUSINESS_LINE }), true)
  assert.equal(planningFilters.matchesPlanningFilters(item, { ...all, businessLine: planningFilters.NO_BUSINESS_LINE }), false)
  assert.equal(planningFilters.matchesPlanningFilters(orphan, { ...all, type: 'TASK' }), false)
  assert.equal(planningFilters.matchesPlanningFilters(item, { ...all, owner: 'Eric' }), false)
  const winter = planningFilters.parisDateTimeParts('2026-12-01T08:30:00.000Z')
  assert.equal(winter.date, '2026-12-01'); assert.equal(winter.time, '09:30')
  const summer = planningFilters.parisDateTimeParts('2026-07-01T22:15:00.000Z')
  assert.equal(summer.date, '2026-07-02'); assert.equal(summer.time, '00:15')
})
await test('Planning reschedule only moves the due date of a TODO task (#46)', async () => {
  state.owner = 'Lilian'; state.updated = []; state.created = []
  assert.equal((await tasks.rescheduleTaskAction('recT', 'not a date')).success, false)
  state.taskStatus = 'DONE'
  assert.equal((await tasks.rescheduleTaskAction('recT', '2026-12-02T09:00:00.000Z')).success, false)
  state.taskStatus = 'TODO'
  assert.equal((await tasks.rescheduleTaskAction('recT', '2026-12-02T09:00:00.000Z')).success, true)
  assert.deepEqual(JSON.parse(JSON.stringify(state.updated)), [{ id: 'recT', data: { dueAt: '2026-12-02T09:00:00.000Z' } }])
  assert.equal(state.created.length, 0)
  state.owner = null
  assert.equal((await tasks.rescheduleTaskAction('recT', '2026-12-02T09:00:00.000Z')).success, false)
  state.owner = 'Eric'; delete state.taskStatus
})
await test('dates and times from Airtable are shown in Paris time, not server UTC', async () => {
  const dateUtils = await load('lib/utils/date.ts')
  assert.equal(dateUtils.formatFrenchTime(new Date('2026-11-30T17:00:00.000Z')), '18:00')
  assert.equal(dateUtils.formatFrenchTime(new Date('2026-07-01T22:15:00.000Z')), '00:15')
  const { readFileSync } = await import('node:fs')
  const pages = ['app/companies/[id]/page.tsx', 'app/contacts/[id]/page.tsx', 'app/prospects/[id]/page.tsx', 'app/relationships/[id]/page.tsx', 'app/cold-call/call-series.tsx']
  for (const file of pages) {
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/new Date\([^)]*\)\s*\.toLocale(?:Date|Time)?String\(([^)]*)\)/g)) {
      assert.ok(match[1].includes('timeZone'), `${file}: ${match[0].slice(0, 60)} sans timeZone`)
    }
  }
})
const ics = await load('lib/calendar/ics.ts')
const sampleIcs = [
  'BEGIN:VCALENDAR', 'VERSION:2.0',
  'BEGIN:VEVENT', 'UID:single', 'DTSTART:20261202T090000Z', 'DTEND:20261202T100000Z', 'SUMMARY:RDV Étude Martin\\, Lyon', 'LOCATION:Visio', 'BEGIN:VALARM', 'SUMMARY:alarm', 'END:VALARM', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:paris', 'DTSTART;TZID=Europe/Paris:20261203T143000', 'DTEND;TZID=Europe/Paris:20261203T153000', 'SUMMARY:Démo', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:allday', 'DTSTART;VALUE=DATE:20261204', 'DTEND;VALUE=DATE:20261205', 'SUMMARY:Salon', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:weekly', 'DTSTART;TZID=Europe/Paris:20261201T080000', 'DTEND;TZID=Europe/Paris:20261201T083000',
  'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4', 'EXDATE;TZID=Europe/Paris:20261208T080000', 'SUMMARY:Point hebdo', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:weekly', 'RECURRENCE-ID;TZID=Europe/Paris:20261215T080000', 'DTSTART;TZID=Europe/Paris:20261215T110000', 'DTEND;TZID=Europe/Paris:20261215T113000', 'SUMMARY:Point hebdo (décalé)', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:cancelled', 'DTSTART:20261202T150000Z', 'STATUS:CANCELLED', 'SUMMARY:Annulé', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:old', 'DTSTART:20250101T090000Z', 'SUMMARY:Ancien', 'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')
await test('Agenda externe: lecture iCal (fuseaux, journée, récurrence, exceptions) (#45)', () => {
  const events = ics.eventsInWindow(ics.parseIcs(sampleIcs), new Date('2026-11-30T00:00:00Z'), new Date('2027-01-31T00:00:00Z'))
  const byTitle = (title) => events.filter((event) => event.title === title)
  const single = byTitle('RDV Étude Martin, Lyon')[0]
  assert.equal(single.start, '2026-12-02T09:00:00.000Z'); assert.equal(single.end, '2026-12-02T10:00:00.000Z'); assert.equal(single.location, 'Visio')
  assert.equal(byTitle('Démo')[0].start, '2026-12-03T13:30:00.000Z')
  const salon = byTitle('Salon')[0]
  assert.equal(salon.allDay, true); assert.equal(salon.start, '2026-12-03T23:00:00.000Z')
  assert.equal(byTitle('Point hebdo').map((event) => event.start).join(','), '2026-12-01T07:00:00.000Z,2026-12-22T07:00:00.000Z')
  assert.equal(byTitle('Point hebdo (décalé)')[0].start, '2026-12-15T10:00:00.000Z')
  assert.equal(byTitle('Annulé').length, 0); assert.equal(byTitle('Ancien').length, 0)
  assert.equal(new Set(events.map((event) => event.id)).size, events.length)
  // Summer time: a Paris wall clock keeps its hour across DST
  assert.equal(new Date(ics.zonedWallToUtc({ y: 2026, m: 7, d: 1, h: 9, mi: 0, s: 0 }, 'Europe/Paris')).toISOString(), '2026-07-01T07:00:00.000Z')
})
await test('Agenda externe: désactivé sans URL, erreur propre sans fuite de l’URL secrète (#45)', async () => {
  const logs = []
  const env = { GOOGLE_CALENDAR_ICS_URL: '' }
  const fakeConsole = { ...console, error: (line) => logs.push(line), warn: (line) => logs.push(line), info: () => {} }
  let reply = { ok: true, status: 200, text: async () => sampleIcs, arrayBuffer: async () => new TextEncoder().encode(sampleIcs).buffer }
  const external = await load('lib/calendar/external-calendar.ts', {}, {
    process: { env }, console: fakeConsole, AbortSignal, fetch: async () => reply,
  })
  const from = new Date('2026-11-30T00:00:00Z'); const to = new Date('2026-12-31T00:00:00Z')
  assert.equal((await external.getExternalCalendarEvents(from, to)).status, 'disabled')
  env.GOOGLE_CALENDAR_ICS_URL = 'https://calendar.google.com/calendar/ical/secret-token/basic.ics'
  const ok = await external.getExternalCalendarEvents(from, to)
  assert.equal(ok.status, 'ok'); assert.ok(ok.events.length >= 4)
  reply = { ok: false, status: 404, text: async () => '', arrayBuffer: async () => new TextEncoder().encode('').buffer }
  assert.equal((await external.getExternalCalendarEvents(from, to)).status, 'error')
  reply = { ok: true, status: 200, text: async () => '<html>login</html>', arrayBuffer: async () => new TextEncoder().encode('<html>login</html>').buffer }
  assert.equal((await external.getExternalCalendarEvents(from, to)).status, 'error')
  assert.ok(logs.length >= 2); assert.ok(logs.every((line) => !line.includes('secret-token')))
})
await test('Planning: les RDV de l’agenda externe ignorent les filtres Business Line (#45)', () => {
  const all = { owner: 'ALL', type: 'ALL', businessLine: 'ALL' }
  const event = { owner: '', type: 'MEETING', businessLineId: null, external: true }
  assert.equal(planningFilters.matchesPlanningFilters(event, all), true)
  assert.equal(planningFilters.matchesPlanningFilters(event, { ...all, type: 'MEETING' }), true)
  assert.equal(planningFilters.matchesPlanningFilters(event, { ...all, type: 'TASK' }), false)
  assert.equal(planningFilters.matchesPlanningFilters(event, { ...all, businessLine: 'blFI' }), false)
  assert.equal(planningFilters.matchesPlanningFilters(event, { ...all, businessLine: planningFilters.NO_BUSINESS_LINE }), false)
})
await test('Agenda externe: un agenda Google par personne, un agenda en panne n’efface pas les autres (#45)', async () => {
  const env = {
    GOOGLE_CALENDAR_ICS_URL: 'https://calendar.google.com/calendar/ical/main-secret/basic.ics', GOOGLE_CALENDAR_OWNER: 'Eric',
    GOOGLE_CALENDAR_ICS_URL_LILIAN: 'https://calendar.google.com/calendar/ical/second-secret/basic.ics',
  }
  const logs = []
  const fakeConsole = { ...console, error: (line) => logs.push(line), warn: (line) => logs.push(line), info: () => {} }
  let failing = ''
  const external = await load('lib/calendar/external-calendar.ts', {}, {
    process: { env }, console: fakeConsole, AbortSignal,
    fetch: async (url) => url.includes(failing) && failing ? { ok: false, status: 500, text: async () => '', arrayBuffer: async () => new TextEncoder().encode('').buffer } : { ok: true, status: 200, text: async () => sampleIcs, arrayBuffer: async () => new TextEncoder().encode(sampleIcs).buffer },
  })
  assert.equal(external.externalCalendarSources(env).map((source) => source.owner).join(','), 'Eric,Lilian')
  assert.equal(external.externalCalendarSources({ GOOGLE_CALENDAR_ICS_URL_JEAN_PIERRE: 'https://x' })[0].owner, 'Jean Pierre')
  const from = new Date('2026-11-30T00:00:00Z'); const to = new Date('2026-12-31T00:00:00Z')
  const both = await external.getExternalCalendarEvents(from, to)
  assert.equal(both.status, 'ok')
  const owners = new Set(both.events.map((event) => event.owner))
  assert.ok(owners.has('Eric') && owners.has('Lilian'))
  assert.equal(new Set(both.events.map((event) => event.id)).size, both.events.length)
  failing = 'second-secret'
  const partial = await external.getExternalCalendarEvents(from, to)
  assert.equal(partial.status, 'error'); assert.ok(partial.events.length > 0)
  assert.ok(partial.events.every((event) => event.owner === 'Eric'))
  assert.ok(logs.every((line) => !line.includes('secret')))
})
await test('RDV Sales OS → Google : agenda du responsable, création, déplacement, annulation (#45)', async () => {
  const google = { events: [], calls: [] }
  const fakeGoogle = `
    export function readServiceAccount() { return globalThis.__env.GOOGLE_SERVICE_ACCOUNT_JSON ? { client_email: 'x', private_key: 'y' } : null }
    export async function findTaskEvents(_a, calendarId, taskId) { return globalThis.__google.events.filter(e => e.calendarId === calendarId && e.taskId === taskId).map(e => ({ id: e.id, calendarId })) }
    export async function insertEvent(_a, calendarId, input) { if (globalThis.__google.fail) throw new Error('GOOGLE_API_403'); globalThis.__google.calls.push('insert:' + calendarId); globalThis.__google.events.push({ id: 'ev' + globalThis.__google.events.length, calendarId, taskId: input.salesOsTaskId, input }) }
    export async function patchEvent(_a, event, input) { globalThis.__google.calls.push('patch:' + event.calendarId); Object.assign(globalThis.__google.events.find(e => e.id === event.id), { input }) }
    export async function deleteEvent(_a, event) { globalThis.__google.calls.push('delete:' + event.calendarId); globalThis.__google.events = globalThis.__google.events.filter(e => e.id !== event.id) }`
  const env = { GOOGLE_SERVICE_ACCOUNT_JSON: '{}', GOOGLE_CALENDAR_ID: 'eric-cal', GOOGLE_CALENDAR_OWNER: 'Eric', GOOGLE_CALENDAR_ID_LILIAN: 'lilian-cal' }
  const sync = await load('lib/calendar/meeting-sync.ts', { './google-calendar': fakeGoogle }, {
    process: { env }, console: { ...console, error: () => {} }, globalThis: { __google: google, __env: env },
  })
  assert.equal(sync.calendarIdForOwner('Eric', env), 'eric-cal')
  assert.equal(sync.calendarIdForOwner('Lilian', env), 'lilian-cal')
  assert.equal(sync.calendarIdForOwner('Paul', env), null)
  const context = async () => ({ title: 'Jean Dupont — Étude Martin', link: 'https://app.test/contacts/recC' })
  const meeting = { id: 'recT1', type: 'MEETING', status: 'TODO', dueAt: '2026-12-02T09:00:00.000Z', owner: 'Eric', notes: 'Démo', contactId: 'recC' }
  const input = sync.buildEventInput(meeting, await context())
  assert.equal(input.summary, 'RDV — Jean Dupont — Étude Martin'); assert.equal(input.end, '2026-12-02T10:00:00.000Z')
  assert.ok(input.description.includes('SALESOS:recT1'))
  assert.equal(await sync.syncMeetingTask(meeting, context), 'synced')
  assert.equal(google.events.length, 1); assert.equal(google.events[0].calendarId, 'eric-cal')
  assert.equal(await sync.syncMeetingTask({ ...meeting, dueAt: '2026-12-03T09:00:00.000Z' }, context), 'synced')
  assert.equal(google.events.length, 1); assert.equal(google.events[0].input.start, '2026-12-03T09:00:00.000Z')
  assert.equal(await sync.syncMeetingTask({ ...meeting, owner: 'Lilian' }, context), 'synced')
  assert.equal(google.events.length, 1); assert.equal(google.events[0].calendarId, 'lilian-cal')
  assert.equal(await sync.syncMeetingTask({ ...meeting, owner: 'Lilian', status: 'CANCELLED' }, context), 'synced')
  assert.equal(google.events.length, 0)
  assert.equal(await sync.syncMeetingTask({ ...meeting, id: 'recT2', type: 'CALL' }, context), 'skipped')
  google.fail = true
  assert.equal(await sync.syncMeetingTask({ ...meeting, id: 'recT3' }, context), 'error')
  google.fail = false
  env.GOOGLE_SERVICE_ACCOUNT_JSON = ''
  google.calls = []
  assert.equal(await sync.syncMeetingTask({ ...meeting, id: 'recT4' }, context), 'skipped')
  assert.equal(google.calls.length, 0)
  assert.equal(sync.shouldSyncTaskUpdate(null, { priority: 'HIGH' }, { type: 'MEETING' }), false)
  assert.equal(sync.shouldSyncTaskUpdate(null, { dueAt: 'x' }, { type: 'CALL' }), false)
  assert.equal(sync.shouldSyncTaskUpdate(null, { type: 'CALL' }, { type: 'CALL' }), true)
  assert.equal(sync.shouldSyncTaskUpdate(null, { status: 'DONE' }, { type: 'MEETING' }), true)
})
await test('Planning : un RDV créé dans Sales OS et recopié dans Google n’apparaît qu’une fois (#45)', () => {
  const feed = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:g1', 'DTSTART:20261202T090000Z', 'SUMMARY:RDV — Jean',
    'DESCRIPTION:Démo\\n\\nCréé depuis Sales OS.\\n\\nSALESOS:recT1', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
  const [event] = ics.eventsInWindow(ics.parseIcs(feed), new Date('2026-12-01T00:00:00Z'), new Date('2026-12-31T00:00:00Z'))
  assert.equal(event.salesOsTaskId, 'recT1')
})
await test('Google Agenda : jeton du compte de service signé et appels API sans secret dans l’URL (#45)', async () => {
  const { generateKeyPairSync, createVerify } = await import('node:crypto')
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const env = { GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'sales-os@test.iam.gserviceaccount.com', private_key: privateKey.replace(/\n/g, '\\n') }) }
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, init })
    if (url.includes('oauth2')) {
      const assertion = new URLSearchParams(init.body.toString()).get('assertion')
      const [h, c, sig] = assertion.split('.')
      const verifier = createVerify('RSA-SHA256'); verifier.update(`${h}.${c}`)
      assert.ok(verifier.verify(publicKey, Buffer.from(sig.replace(/-/g, '+').replace(/_/g, '/'), 'base64')))
      assert.equal(JSON.parse(Buffer.from(c, 'base64').toString()).scope, 'https://www.googleapis.com/auth/calendar.events')
      return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) }
    }
    if (init.method === 'GET') return { ok: true, status: 200, json: async () => ({ items: [{ id: 'e1' }, { id: 'e2', status: 'cancelled' }] }) }
    return { ok: true, status: 200, json: async () => ({}) }
  }
  const gc = await load('lib/calendar/google-calendar.ts', {}, { process: { env }, fetch, Buffer, URLSearchParams, AbortSignal })
  const account = gc.readServiceAccount(env)
  assert.ok(account.private_key.includes('\n-----END'))
  const found = await gc.findTaskEvents(account, 'cal@group.calendar.google.com', 'recT1')
  assert.equal(found.length, 1); assert.equal(found[0].id, 'e1')
  await gc.insertEvent(account, 'cal@group.calendar.google.com', { summary: 'RDV', description: 'd', start: '2026-12-02T09:00:00.000Z', end: '2026-12-02T10:00:00.000Z', salesOsTaskId: 'recT1' })
  const insert = calls.find((call) => call.init.method === 'POST' && call.url.includes('/events'))
  assert.ok(insert.url.endsWith('/calendars/cal%40group.calendar.google.com/events'))
  assert.equal(JSON.parse(insert.init.body).extendedProperties.private.salesOsTaskId, 'recT1')
  assert.equal(insert.init.headers.Authorization, 'Bearer tok')
  assert.equal(calls.filter((call) => call.url.includes('oauth2')).length, 1) // token reused
  assert.equal(gc.readServiceAccount({ GOOGLE_SERVICE_ACCOUNT_JSON: 'pas du json' }), null)
})
await test('Agenda externe: adresse copiée-collée tolérée et code de diagnostic sans secret (#45)', async () => {
  const env = { GOOGLE_CALENDAR_ICS_URL: '  "webcal://calendar.google.com/calendar/ical/abc-secret/basic.ics"  ', GOOGLE_CALENDAR_OWNER: 'Eric' }
  let status = 200
  const calls = []
  const external = await load('lib/calendar/external-calendar.ts', {}, {
    process: { env }, console: { ...console, error: () => {} }, AbortSignal, URL,
    fetch: async (url) => { calls.push(url); return status === 200 ? { ok: true, status, text: async () => sampleIcs, arrayBuffer: async () => new TextEncoder().encode(sampleIcs).buffer } : { ok: false, status, text: async () => '', arrayBuffer: async () => new TextEncoder().encode('').buffer } },
  })
  assert.equal(external.normalizeCalendarUrl('webcal://x.test/a.ics'), 'https://x.test/a.ics')
  assert.equal(external.normalizeCalendarUrl('http://x.test/a.ics'), null)
  assert.equal(external.normalizeCalendarUrl('Adresse secrète'), null)
  const from = new Date('2026-11-30T00:00:00Z'); const to = new Date('2026-12-31T00:00:00Z')
  assert.equal((await external.getExternalCalendarEvents(from, to)).status, 'ok')
  assert.equal(calls[0], 'https://calendar.google.com/calendar/ical/abc-secret/basic.ics')
  status = 404
  const failed = await external.getExternalCalendarEvents(from, to)
  assert.equal(failed.status, 'error')
  assert.equal(JSON.stringify(failed.failures), JSON.stringify([{ owner: 'Eric', code: 'HTTP_404' }]))
  env.GOOGLE_CALENDAR_ICS_URL = 'pas une adresse'
  assert.equal((await external.getExternalCalendarEvents(from, to)).failures[0].code, 'ADRESSE_INVALIDE')
})
await test('Planning: grille par demi-heure, RDV qui se chevauchent côte à côte', async () => {
  const layout = await load('lib/utils/planning-layout.ts')
  const placed = layout.layoutDay([
    { id: 'a', start: '2026-12-02T08:00:00Z', end: '2026-12-02T09:00:00Z', defaultMinutes: 60 }, // 09:00-10:00 Paris
    { id: 'b', start: '2026-12-02T08:30:00Z', end: '2026-12-02T09:30:00Z', defaultMinutes: 60 }, // 09:30-10:30
    { id: 'c', start: '2026-12-02T13:00:00Z', end: null, defaultMinutes: 30 }, // 14:00-14:30
  ])
  const byId = Object.fromEntries(placed.map((item) => [item.id, item]))
  assert.equal(`${byId.a.startMin}-${byId.a.endMin}`, '540-600')
  assert.equal(`${byId.a.column}/${byId.a.columns} ${byId.b.column}/${byId.b.columns}`, '0/2 1/2')
  assert.equal(`${byId.c.startMin}-${byId.c.endMin} ${byId.c.columns}`, '840-870 1')
  assert.equal(JSON.stringify(layout.visibleRange(placed)), JSON.stringify({ start: 480, end: 1200 }))
  const early = layout.layoutDay([{ id: 'e', start: '2026-12-02T06:15:00Z', end: '2026-12-02T20:10:00Z', defaultMinutes: 60 }])
  assert.equal(JSON.stringify(layout.visibleRange(early)), JSON.stringify({ start: 420, end: 1320 }))
})
await test('Agenda externe: invités, organisateur, lien et notes lus depuis le RDV', async () => {
  const ics = await load('lib/calendar/ics.ts')
  const text = [
    'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:inv1', 'SUMMARY:Démo client',
    'DTSTART:20261203T090000Z', 'DTEND:20261203T100000Z', 'LOCATION:Bureau',
    'DESCRIPTION:Ordre du jour\\nPoint budget\\n\\nSALESOS:recABC123',
    'ORGANIZER;CN=Eric:mailto:organisateur@example.test',
    'ATTENDEE;CN="Jean Dupont";PARTSTAT=ACCEPTED:mailto:jean@example.test',
    'ATTENDEE;ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:option@example.test',
    'URL:https://meet.example.test/abc', 'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n')
  const [event] = ics.eventsInWindow(ics.parseIcs(text), new Date('2026-12-01T00:00:00Z'), new Date('2026-12-10T00:00:00Z'))
  assert.equal(event.salesOsTaskId, 'recABC123')
  assert.equal(event.description, 'Ordre du jour\nPoint budget')
  assert.equal(JSON.stringify(event.organizer), JSON.stringify({ name: 'Eric', email: 'organisateur@example.test' }))
  assert.equal(event.attendees.length, 2)
  assert.equal(`${event.attendees[0].name}|${event.attendees[0].email}|${event.attendees[0].status}|${event.attendees[0].optional}`, 'Jean Dupont|jean@example.test|ACCEPTED|false')
  assert.equal(`${event.attendees[1].name}|${event.attendees[1].optional}`, 'null|true')
  assert.equal(event.url, 'https://meet.example.test/abc')
})
await test('Planning: accents réparés, notes Google lisibles (HTML, bloc Meet) et invités lus via l’API', async () => {
  const ics = await load('lib/calendar/ics.ts')
  assert.equal(ics.repairMojibake('DÃ©couverte â\u0080\u0094 Ã©change'), 'Découverte — échange')
  assert.equal(ics.repairMojibake('Déjà correct — oui'), 'Déjà correct — oui')
  const html = 'Bonjour&nbsp;Maître,<br><br>Ordre du jour :<ul><li>point 1</li><li>point 2</li></ul><a href="https://x.test">https://x.test</a>\n\n-::~:~::~:~:~:~::~:~::-\nRejoindre avec Google Meet : https://meet.google.com/abc-defg-hij\n-::~:~::~:~:~:~::~:~::-'
  assert.equal(ics.cleanNotes(html), 'Bonjour Maître,\n\nOrdre du jour :\n• point 1\n• point 2\nhttps://x.test')
  assert.equal(ics.meetLink(html), 'https://meet.google.com/abc-defg-hij')
  assert.equal(ics.cleanNotes('Ligne 1\nLigne 2'), 'Ligne 1\nLigne 2')
  const feed = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:abc@google.com', 'SUMMARY:CafÃ© dÃ©couverte', 'DTSTART:20261203T090000Z', 'DTEND:20261203T100000Z', 'DESCRIPTION:Notes', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
  const [event] = ics.eventsInWindow(ics.parseIcs(feed), new Date('2026-12-01T00:00:00Z'), new Date('2026-12-10T00:00:00Z'))
  assert.equal(event.title, 'Café découverte')
  const external = await load('lib/calendar/external-calendar.ts', {}, { process: { env: {} }, console: { ...console, error: () => {} }, AbortSignal, URL, TextDecoder })
  const [merged] = external.mergeEventDetails([event], [{
    iCalUID: 'abc@google.com', startMs: Date.parse('2026-12-03T09:00:00Z'),
    organizer: { name: 'Eric', email: 'eric@example.test' },
    attendees: [{ name: 'Jean', email: 'jean@example.test', status: 'ACCEPTED', optional: false }],
    description: '<b>autre</b>', meetLink: 'https://meet.google.com/xyz',
  }])
  assert.equal(merged.organizer.name, 'Eric')
  assert.equal(merged.attendees.length, 1)
  assert.equal(merged.description, 'Notes') // iCal notes kept
  assert.equal(merged.url, 'https://meet.google.com/xyz')
  const [calendarOwned] = external.mergeEventDetails([event], [{ iCalUID: 'abc@google.com', startMs: 0, organizer: { name: 'Agenda', email: 'x1@group.calendar.google.com' }, attendees: [], description: null, meetLink: null }])
  assert.equal(calendarOwned.organizer, null)
  const [untouched] = external.mergeEventDetails([event], [])
  assert.equal(untouched.attendees.length, 0)
})
await test('prospecting: LinkedIn status sits between À appeler and À rappeler, stays out of the call queue', async () => {
  const mapper = await load('lib/prospecting/status-mapper.ts')
  const active = mapper.getActiveProspectingStatuses()
  assert.equal(active.indexOf('LinkedIn'), active.indexOf('À appeler') + 1)
  assert.equal(active.indexOf('À rappeler'), active.indexOf('LinkedIn') + 1)
  const rules = await load('lib/prospecting/conversion-rules.ts')
  assert.equal(rules.shouldMoveToExchangeAfterConversation('LinkedIn'), true)
  const linkedIn = { id: 'li', companyId: 'c-li', contactId: 'p-li', businessLineId: 'bl', owner: 'Lilian', callStatus: 'LinkedIn',
    opportunityId: null, archived: false, createdAt: '2026-12-01T09:00:00Z', updatedAt: '2026-12-01T09:00:00Z' }
  assert.equal(callQueue.buildCallQueue({ targets: [linkedIn], tasks: [], activities: [], signals: [], now: new Date('2026-12-09T10:00:00Z') }).length, 0)
})
await test('Filtres : une business line sans aucune donnée (ex. EC) reste proposée', async () => {
  const { readFileSync } = await import('node:fs')
  const filter = await load('lib/utils/business-line-filter.ts')
  const options = filter.businessLineFilterOptions([{ id: 'recFI', name: 'FI' }, { id: 'recEC', name: 'EC' }])
  assert.equal(options.map((o) => o.label).join('|'), 'Toutes|FI|EC')
  assert.equal(options[2].value, 'recEC')
  for (const file of ['app/companies/companies-client.tsx', 'app/contacts/contacts-client.tsx', 'app/prospects/prospects-client.tsx']) {
    assert.ok(readFileSync(file, 'utf8').includes('businessLineFilterOptions(businessLines)'), file)
  }
  assert.ok(!readFileSync('app/cold-call/cold-call-board.tsx', 'utf8').includes('activeBusinessLines'))
})
await test('Kanban : les menus/modales des cartes sont hors de la carte déplaçable (espace dans Notes ne lance plus un déplacement)', async () => {
  const { readFileSync } = await import('node:fs')
  for (const file of ['app/cold-call/cold-call-column.tsx', 'app/pipeline/kanban-column.tsx']) {
    const src = readFileSync(file, 'utf8')
    const listenersAt = src.indexOf('{...listeners}')
    const cardEnd = src.indexOf('</Card>', listenersAt)
    const closeDraggable = src.indexOf('</div>', cardEnd)
    const portal = src.indexOf('<BodyPortal>', cardEnd)
    assert.ok(listenersAt > 0 && cardEnd > listenersAt, file)
    assert.ok(closeDraggable > cardEnd && portal > closeDraggable, `${file}: draggable div closes before BodyPortal`)
    assert.ok(src.indexOf('<CreateTaskModal') > portal, `${file}: CreateTaskModal inside BodyPortal`)
    assert.equal(/<[A-Z]\w*(Modal|Menu)\b/.test(src.slice(listenersAt, portal)), false, `${file}: no modal inside the draggable card`)
  }
  assert.ok(readFileSync('components/ui/body-portal.tsx', 'utf8').includes('createPortal(children, document.body)'))
})
await test('Agenda externe : lu en direct par l’API Google quand le compte de service y a accès, iCal en secours', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const env = {
    GOOGLE_CALENDAR_ICS_URL: 'https://calendar.google.com/calendar/ical/live-secret/basic.ics', GOOGLE_CALENDAR_OWNER: 'Eric',
    GOOGLE_CALENDAR_ID: 'kls3@group.calendar.google.com',
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'sales-os@test.iam.gserviceaccount.com', private_key: privateKey }),
  }
  const items = [
    { iCalUID: 'new@google.com', summary: 'D. Sacco : petit dej Metz', start: { dateTime: '2026-12-18T08:15:00+01:00' }, end: { dateTime: '2026-12-18T11:00:00+01:00' },
      organizer: { email: 'kls3@group.calendar.google.com' }, description: 'Notes' },
    { iCalUID: 'allday@google.com', summary: 'Salon', start: { date: '2026-12-21' }, end: { date: '2026-12-22' } },
    { iCalUID: 'salesos@google.com', summary: 'RDV — Jean', start: { dateTime: '2026-12-02T09:00:00Z' }, end: { dateTime: '2026-12-02T10:00:00Z' },
      description: 'Démo\n\nSALESOS:recT9', extendedProperties: { private: { salesOsTaskId: 'recT9' } },
      attendees: [{ email: 'jean@x.fr', displayName: 'Jean', responseStatus: 'accepted' }, { email: 'salle@r.fr', resource: true }] },
    { iCalUID: 'gone@google.com', status: 'cancelled', start: { dateTime: '2026-12-03T09:00:00Z' } },
  ]
  let apiDown = false
  const calls = []
  const fetch = async (url) => {
    calls.push(url)
    if (url.includes('oauth2')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) }
    if (url.includes('googleapis.com/calendar')) return apiDown ? { ok: false, status: 403, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({ items }) }
    return { ok: true, status: 200, text: async () => sampleIcs, arrayBuffer: async () => new TextEncoder().encode(sampleIcs).buffer }
  }
  const logs = []
  const external = await load('lib/calendar/external-calendar.ts', {}, {
    process: { env }, console: { ...console, error: (line) => logs.push(line), info: () => {} }, AbortSignal, URL, URLSearchParams, Buffer, fetch,
  })
  const from = new Date('2026-11-30T00:00:00Z'); const to = new Date('2026-12-31T00:00:00Z')
  const live = await external.getExternalCalendarEvents(from, to)
  assert.equal(live.status, 'ok')
  assert.equal(calls.some((url) => url.includes('live-secret')), false) // iCal not read when the API works
  assert.equal(live.events.length, 3)
  const sacco = live.events.find((event) => event.uid === 'new@google.com')
  assert.equal(sacco.start, '2026-12-18T07:15:00.000Z'); assert.equal(sacco.end, '2026-12-18T10:00:00.000Z')
  assert.equal(sacco.owner, 'Eric'); assert.equal(sacco.organizer, null); assert.equal(sacco.allDay, false)
  const allDay = live.events.find((event) => event.uid === 'allday@google.com')
  assert.equal(allDay.allDay, true); assert.equal(allDay.start, '2026-12-20T23:00:00.000Z')
  const fromSalesOs = live.events.find((event) => event.uid === 'salesos@google.com')
  assert.equal(fromSalesOs.salesOsTaskId, 'recT9'); assert.equal(fromSalesOs.description, 'Démo')
  assert.equal(fromSalesOs.attendees.length, 1); assert.equal(fromSalesOs.attendees[0].status, 'ACCEPTED')
  apiDown = true
  const fallback = await external.getExternalCalendarEvents(from, to)
  assert.equal(fallback.status, 'ok'); assert.ok(fallback.events.length >= 4)
  assert.ok(calls.some((url) => url.includes('live-secret')))
  assert.ok(logs.every((line) => !line.includes('secret') && !line.includes('kls3@group')))
})
console.log(`${tests} CRM regression tests passed`)
