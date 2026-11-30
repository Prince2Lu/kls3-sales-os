import {
  getTasks,
  getOpportunities,
  getCompanies,
  getContacts,
  getBusinessLines,
  getColdCallTargets,
} from '@/lib/airtable'
import { PlanningClient, type ExternalCalendarStatus, type PlanningItem } from './planning-client'
import { currentRole, MANAGER_ROLES } from '@/lib/auth/roles'
import { getExternalCalendarPlanningEvents } from '@/lib/calendar/external-calendar'
import { currentBusinessLineScope } from '@/lib/auth/business-line-scope-server'
import { scopeCrmData } from '@/lib/auth/business-line-scope'

export default async function PlanningPage() {
  // Business Line scope of the signed-in user (Trello #4 part 2)
  const scope = await currentBusinessLineScope()
  // Trello #45: the external calendar is a manager's own agenda, shown to manager roles only
  const role = await currentRole()
  const showExternal = role !== null && MANAGER_ROLES.includes(role)
  const externalPromise = showExternal ? getExternalCalendarPlanningEvents() : null
  let [tasks, opportunities, companies, contacts, businessLines, targets] =
    await Promise.all([
      getTasks({ status: 'TODO' }),
      getOpportunities(),
      getCompanies(),
      getContacts(),
      getBusinessLines(),
      getColdCallTargets({ includeArchived: true }),
    ])
  ;({ tasks: tasks, opportunities: opportunities, businessLines: businessLines, coldCallTargets: targets } = scopeCrmData(scope, { tasks: tasks, opportunities: opportunities, businessLines: businessLines, coldCallTargets: targets }))

  const opportunityMap = new Map(opportunities.map((item) => [item.id, item]))
  const companyMap = new Map(companies.map((item) => [item.id, item]))
  const contactMap = new Map(contacts.map((item) => [item.id, item]))
  const businessLineMap = new Map(businessLines.map((item) => [item.id, item]))
  const targetMap = new Map(targets.map((item) => [item.id, item]))

  const taskItems: PlanningItem[] = tasks
    .filter((task) => Boolean(task.dueAt))
    .map((task) => {
      const opportunity = task.opportunityId
        ? opportunityMap.get(task.opportunityId)
        : undefined
      const target = task.coldCallTargetId
        ? targetMap.get(task.coldCallTargetId)
        : undefined
      const contact = task.contactId
        ? contactMap.get(task.contactId)
        : undefined

      const companyId =
        opportunity?.companyId || target?.companyId || contact?.companyId || null
      const businessLineId =
        opportunity?.businessLineId || target?.businessLineId || null
      const company = companyId ? companyMap.get(companyId) : undefined
      const businessLine = businessLineId
        ? businessLineMap.get(businessLineId)
        : undefined

      return {
        source: 'TASK' as const,
        id: task.id,
        dueAt: task.dueAt!,
        type: task.type,
        owner: task.owner,
        priority: task.priority,
        notes: task.notes,
        companyId,
        companyName: company?.name || null,
        contactId: contact?.id || null,
        contactName: contact
          ? [contact.firstName, contact.lastName].filter(Boolean).join(' ')
          : null,
        opportunityId: opportunity?.id || null,
        opportunityName: opportunity?.name || null,
        businessLineId,
        businessLineName: businessLine?.name || null,
        href: opportunity
          ? `/prospects/${opportunity.id}/task/${task.id}`
          : companyId
            ? `/companies/${companyId}`
            : '/today',
      }
    })

  const external = externalPromise ? await externalPromise : null
  const externalStatus: ExternalCalendarStatus = external ? external.status : 'hidden'
  const externalFailures = external?.status === 'error' ? external.failures : []
  // Meetings created in Sales OS are copied to Google: show them once, as the Sales OS task
  const taskIds = new Set(taskItems.map((item) => item.id))
  const externalItems: PlanningItem[] = (external?.events ?? [])
    .filter((event) => !event.salesOsTaskId || !taskIds.has(event.salesOsTaskId))
    .map((event) => ({
    source: 'EXTERNAL',
    external: true,
    id: `ext:${event.id}`,
    dueAt: event.start,
    endAt: event.end,
    allDay: event.allDay,
    location: event.location,
    type: 'MEETING',
    owner: event.owner as PlanningItem['owner'],
    priority: null,
    title: event.title,
    notes: event.description,
    organizer: event.organizer,
    attendees: event.attendees,
    url: event.url,
    companyId: null,
    companyName: null,
    contactId: null,
    contactName: null,
    opportunityId: null,
    opportunityName: null,
    businessLineId: null,
    businessLineName: null,
    href: '',
  }))
  const items = [...taskItems, ...externalItems]

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl sm:text-4xl font-bold font-syne">Planning</h1>
        <p className="text-text-muted mt-2">
          Vue globale des tâches et rendez-vous commerciaux de KLS3.
        </p>
      </div>

      <PlanningClient items={items} externalStatus={externalStatus} externalFailures={externalFailures} />
    </div>
  )
}
