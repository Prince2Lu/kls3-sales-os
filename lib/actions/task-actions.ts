// Server actions for Task operations

'use server'

import { createTask, getTaskById, updateTask } from '@/lib/airtable'
import { getCurrentOwner } from '@/lib/utils/current-owner'
import { revalidateCrmContext } from './crm-revalidation'
import type { TaskType, Priority } from '@/types/domain'

/** Trello #45: the task is saved; tell the user when its Google Calendar copy failed. */
function calendarWarning(status: string | undefined): string | undefined {
  return status === 'error'
    ? 'RDV enregistré dans Sales OS, mais pas dans l’agenda Google. Il n’apparaîtra pas dans Thunderbird pour le moment.'
    : undefined
}

/**
 * Create a manual task
 * Links to a contact, prospecting target or opportunity
 */
export async function createManualTask(data: {
  coldCallTargetId?: string
  opportunityId?: string
  contactId?: string
  type: TaskType
  dueAt: string
  priority: Priority
  notes?: string
}) {
  try {
    // Get owner server-side from session
    const owner = await getCurrentOwner()

    // A contact is sufficient; planning must not require prospecting or an opportunity.
    if (!data.coldCallTargetId && !data.opportunityId && !data.contactId) {
      return {
        success: false,
        error: 'Choisissez un contact, une opportunité ou une cible de prospection.',
      }
    }

    if (!Number.isFinite(Date.parse(data.dueAt))) throw new Error('Échéance invalide.')
    if (!['CALL','EMAIL','LINKEDIN','MEETING','DEMO','PROPOSAL','DOCUMENT','FOLLOW_UP','OTHER'].includes(data.type)) throw new Error('Type de tâche invalide.')
    if (!['LOW','MEDIUM','HIGH','URGENT'].includes(data.priority)) throw new Error('Priorité invalide.')

    // Create task with status TODO
    const task = await createTask({
      coldCallTargetId: data.coldCallTargetId,
      opportunityId: data.opportunityId,
      contactId: data.contactId,
      type: data.type,
      dueAt: data.dueAt,
      priority: data.priority,
      status: 'TODO',
      notes: data.notes,
      owner,
    })

    await revalidateCrmContext()

    return { success: true, warning: calendarWarning(task?.calendarSync) }
  } catch (error: any) {
    console.error('Error creating manual task:', error.message)

    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }
  }
}

/**
 * Trello #46: move a TODO task to another date/time from the Planning.
 * Only the due date changes: no Activity, no Opportunity, no stage change.
 */
export async function rescheduleTaskAction(taskId: string, dueAt: string) {
  try {
    await getCurrentOwner()
    if (!Number.isFinite(Date.parse(dueAt))) return { success: false, error: 'Date invalide.' }
    const task = await getTaskById(taskId)
    if (task.status !== 'TODO') return { success: false, error: 'Seule une tâche à faire peut être replanifiée.' }
    const updated = await updateTask(taskId, { dueAt })
    await revalidateCrmContext()
    return { success: true, warning: calendarWarning(updated?.calendarSync) }
  } catch (error) {
    console.error('Error rescheduling task:', error instanceof Error ? error.message : error)
    return { success: false, error: 'Impossible de replanifier la tâche.' }
  }
}
