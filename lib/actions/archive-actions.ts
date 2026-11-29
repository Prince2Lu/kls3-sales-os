// Server actions for archiving / deleting a Company or Contact from the app (Trello #22)

'use server'

import {
  deleteCompany,
  deleteContact,
  getColdCallTargets,
  getCompanyById,
  getContactById,
  getContacts,
  getLinkedFieldCounts,
  getOpportunities,
  getTasks,
  setCompanyArchiveState,
  setContactArchiveState,
} from '@/lib/airtable'
import { currentRole, denyUnlessRole, MANAGER_ROLES } from '@/lib/auth/roles'
import { getCurrentOwner } from '@/lib/utils/current-owner'
import { revalidateCrmContext } from './crm-revalidation'
import {
  COMPANY_DEPENDENCY_FIELDS,
  CONTACT_DEPENDENCY_FIELDS,
  companyArchiveBlockers,
  contactArchiveBlockers,
  describeDependencies,
} from '@/lib/archive/archive-rules'

export type ArchiveKind = 'company' | 'contact'

export interface ArchivePreview {
  name: string
  archived: boolean
  canArchive: boolean
  archiveBlockers: string[]
  /** Contacts archived together with the company */
  cascadeContacts: number
  canDelete: boolean
  deleteBlockers: string[]
}

type Result<T = undefined> = { success: true; data?: T; message?: string } | { success: false; error: string }

async function archiveContext() {
  const [opportunities, targets, tasks] = await Promise.all([
    getOpportunities(),
    getColdCallTargets({ includeArchived: true }),
    getTasks({ status: 'TODO' }),
  ])
  return { opportunities, targets, tasks }
}

async function buildPreview(kind: ArchiveKind, id: string): Promise<ArchivePreview> {
  const role = await currentRole()
  const ctx = await archiveContext()
  if (kind === 'company') {
    const [company, contacts, links] = await Promise.all([
      getCompanyById(id),
      getContacts({ companyId: id }),
      getLinkedFieldCounts('COMPANIES', id, COMPANY_DEPENDENCY_FIELDS),
    ])
    const archiveBlockers = companyArchiveBlockers(id, contacts, ctx)
    const deleteBlockers = describeDependencies(links)
    return {
      name: company.name,
      archived: company.archived,
      canArchive: !!role && MANAGER_ROLES.includes(role) && archiveBlockers.length === 0,
      archiveBlockers,
      cascadeContacts: contacts.filter((c) => !c.archived).length,
      canDelete: role === 'ADMIN' && deleteBlockers.length === 0,
      deleteBlockers,
    }
  }
  const [contact, links] = await Promise.all([
    getContactById(id),
    getLinkedFieldCounts('CONTACTS', id, CONTACT_DEPENDENCY_FIELDS),
  ])
  const archiveBlockers = contactArchiveBlockers(id, ctx)
  const deleteBlockers = describeDependencies(links)
  return {
    name: `${contact.firstName} ${contact.lastName}`.trim(),
    archived: contact.archived,
    canArchive: !!role && MANAGER_ROLES.includes(role) && archiveBlockers.length === 0,
    archiveBlockers,
    cascadeContacts: 0,
    canDelete: role === 'ADMIN' && deleteBlockers.length === 0,
    deleteBlockers,
  }
}

function failure(error: unknown): { success: false; error: string } {
  console.error('Archive action failed:', error)
  return { success: false, error: error instanceof Error ? error.message : 'Erreur inconnue' }
}

export async function previewArchiveAction(kind: ArchiveKind, id: string): Promise<Result<ArchivePreview>> {
  try {
    await getCurrentOwner()
    return { success: true, data: await buildPreview(kind, id) }
  } catch (error) {
    return failure(error)
  }
}

export async function archiveAction(kind: ArchiveKind, id: string): Promise<Result> {
  try {
    const owner = await getCurrentOwner()
    const denied = await denyUnlessRole(MANAGER_ROLES)
    if (denied) return { success: false, error: denied }
    const preview = await buildPreview(kind, id)
    if (preview.archived) return { success: false, error: 'Déjà archivé.' }
    if (preview.archiveBlockers.length) {
      return { success: false, error: `Archivage impossible : ${preview.archiveBlockers.join(' ')}` }
    }
    const state = { archived: true, archivedAt: new Date().toISOString(), archivedBy: owner }
    if (kind === 'company') {
      // Same timestamp on the company and its contacts, so a restore brings them back together.
      const contacts = (await getContacts({ companyId: id })).filter((c) => !c.archived)
      for (const contact of contacts) await setContactArchiveState(contact.id, state)
      await setCompanyArchiveState(id, state)
    } else {
      await setContactArchiveState(id, state)
    }
    await revalidateCrmContext()
    return { success: true, message: kind === 'company' && preview.cascadeContacts
      ? `Entreprise et ${preview.cascadeContacts} contact(s) archivés.`
      : 'Archivé.' }
  } catch (error) {
    return failure(error)
  }
}

export async function restoreAction(kind: ArchiveKind, id: string): Promise<Result> {
  try {
    await getCurrentOwner()
    const denied = await denyUnlessRole(MANAGER_ROLES)
    if (denied) return { success: false, error: denied }
    const cleared = { archived: false, archivedAt: null, archivedBy: null }
    if (kind === 'company') {
      const company = await getCompanyById(id)
      const contacts = await getContacts({ companyId: id })
      for (const contact of contacts) {
        if (contact.archived && company.archivedAt && contact.archivedAt === company.archivedAt) {
          await setContactArchiveState(contact.id, cleared)
        }
      }
      await setCompanyArchiveState(id, cleared)
    } else {
      await setContactArchiveState(id, cleared)
    }
    await revalidateCrmContext()
    return { success: true, message: 'Restauré.' }
  } catch (error) {
    return failure(error)
  }
}

export async function deletePermanentlyAction(kind: ArchiveKind, id: string): Promise<Result> {
  try {
    await getCurrentOwner()
    const denied = await denyUnlessRole(['ADMIN'])
    if (denied) return { success: false, error: 'Suppression définitive réservée au rôle ADMIN.' }
    const preview = await buildPreview(kind, id)
    if (!preview.canDelete) {
      return { success: false, error: `Suppression refusée : données liées (${preview.deleteBlockers.join(', ')}). Archivez plutôt.` }
    }
    if (kind === 'company') await deleteCompany(id)
    else await deleteContact(id)
    await revalidateCrmContext()
    return { success: true, message: 'Supprimé définitivement.' }
  } catch (error) {
    return failure(error)
  }
}
