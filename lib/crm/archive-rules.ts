// Trello #22: rules for archiving or deleting a Company / Contact from the app.
// Archive = logical, reversible, history kept. Hard delete = ADMIN only, and only
// when the record has no linked data at all.
import type { ColdCallTarget, Company, Contact, Opportunity, Task } from '@/types/domain'

const CLOSED_STAGES = new Set(['Gagné', 'Perdu'])

/** Linked-record fields that must all be empty before a physical delete. */
export const COMPANY_DEPENDENCY_FIELDS = [
  'CONTACTS', 'OPPORTUNITIES', 'COLD_CALL_TARGETS', 'RELATIONSHIPS',
  'EMAIL_SUPPRESSIONS', 'EMAIL_RECIPIENTS', 'DIRECT_EMAILS',
] as const

export const CONTACT_DEPENDENCY_FIELDS = [
  'OPPORTUNITIES', 'OPPORTUNITIES 2', 'ACTIVITIES', 'TASKS', 'VALUE_EVENTS', 'COLD_CALL_TARGETS',
  'RELATIONSHIPS', 'EMAIL_SUPPRESSIONS', 'EMAIL_RECIPIENTS', 'DIRECT_EMAILS',
] as const

const DEPENDENCY_LABELS: Record<string, string> = {
  CONTACTS: 'contact(s)',
  OPPORTUNITIES: 'opportunité(s)',
  'OPPORTUNITIES 2': 'opportunité(s) apportée(s)',
  COLD_CALL_TARGETS: 'cible(s) de prospection',
  RELATIONSHIPS: 'relation(s)',
  ACTIVITIES: 'activité(s)',
  TASKS: 'tâche(s)',
  VALUE_EVENTS: 'événement(s) de valeur',
  EMAIL_SUPPRESSIONS: 'opposition(s) email',
  EMAIL_RECIPIENTS: 'envoi(s) de campagne',
  DIRECT_EMAILS: 'email(s) direct(s)',
}

export function describeDependencies(counts: Record<string, number>): string[] {
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([field, count]) => `${count} ${DEPENDENCY_LABELS[field] ?? field}`)
}

export interface ArchiveContext {
  opportunities: Pick<Opportunity, 'companyId' | 'primaryContactId' | 'stage'>[]
  targets: Pick<ColdCallTarget, 'companyId' | 'contactId' | 'archived' | 'id'>[]
  tasks: Pick<Task, 'contactId' | 'coldCallTargetId' | 'status'>[]
}

/** Reasons that block archiving a contact (empty = allowed). */
export function contactArchiveBlockers(contactId: string, ctx: ArchiveContext): string[] {
  const reasons: string[] = []
  const openOpps = ctx.opportunities.filter((o) => o.primaryContactId === contactId && !CLOSED_STAGES.has(o.stage))
  if (openOpps.length) reasons.push(`${openOpps.length} opportunité(s) en cours : passez-les en Gagné ou Perdu.`)
  const activeTargets = ctx.targets.filter((t) => t.contactId === contactId && !t.archived)
  if (activeTargets.length) reasons.push(`${activeTargets.length} cible(s) de prospection active(s) : retirez-les de la prospection.`)
  const targetIds = new Set(ctx.targets.filter((t) => t.contactId === contactId).map((t) => t.id))
  const openTasks = ctx.tasks.filter(
    (t) => t.status === 'TODO' && (t.contactId === contactId || (!!t.coldCallTargetId && targetIds.has(t.coldCallTargetId)))
  )
  if (openTasks.length) reasons.push(`${openTasks.length} tâche(s) à faire : terminez-les ou annulez-les.`)
  return reasons
}

/** Reasons that block archiving a company and its contacts (empty = allowed). */
export function companyArchiveBlockers(
  companyId: string,
  contacts: Pick<Contact, 'id' | 'companyId' | 'archived'>[],
  ctx: ArchiveContext
): string[] {
  const reasons: string[] = []
  const openOpps = ctx.opportunities.filter((o) => o.companyId === companyId && !CLOSED_STAGES.has(o.stage))
  if (openOpps.length) reasons.push(`${openOpps.length} opportunité(s) en cours : passez-les en Gagné ou Perdu.`)
  const activeTargets = ctx.targets.filter((t) => t.companyId === companyId && !t.archived)
  if (activeTargets.length) reasons.push(`${activeTargets.length} cible(s) de prospection active(s) : retirez-les de la prospection.`)
  const contactIds = new Set(contacts.filter((c) => c.companyId === companyId).map((c) => c.id))
  const targetIds = new Set(ctx.targets.filter((t) => t.companyId === companyId).map((t) => t.id))
  const openTasks = ctx.tasks.filter(
    (t) => t.status === 'TODO' &&
      ((!!t.contactId && contactIds.has(t.contactId)) || (!!t.coldCallTargetId && targetIds.has(t.coldCallTargetId)))
  )
  if (openTasks.length) reasons.push(`${openTasks.length} tâche(s) à faire sur ses contacts : terminez-les ou annulez-les.`)
  return reasons
}

/** Keeps archived companies / contacts out of lists, pickers and campaign audiences. */
export function activeOnly<T extends { archived?: boolean }>(items: T[]): T[] {
  return items.filter((item) => !item.archived)
}
