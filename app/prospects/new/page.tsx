// Create new prospect/opportunity (Phase 2.5)

import { activeOnly } from '@/lib/archive/archive-rules'
import { getBusinessLines, getCompanies, getContacts } from '@/lib/airtable'
import { getCurrentOwner } from '@/lib/utils/current-owner'
import { ProspectForm } from '../prospect-form'
import { getActiveOwners } from '@/lib/users/owners'

interface NewProspectPageProps {
  searchParams: Promise<{ companyId?: string; contactId?: string }>
}

export default async function NewProspectPage({
  searchParams,
}: NewProspectPageProps) {
  const params = await searchParams
  const currentOwner = await getCurrentOwner()

  const [businessLines, companies, contacts] = await Promise.all([
    getBusinessLines(),
    getCompanies().then(activeOnly), // Trello #22: archived hidden
    getContacts().then(activeOnly), // Trello #22: archived hidden
  ])

  return (
    <div className="max-w-4xl mx-auto space-y-8">
      <div>
        <h1 className="text-3xl sm:text-4xl font-bold font-syne">Nouvelle opportunité</h1>
        <p className="text-text-muted mt-2">
          Créer une nouvelle opportunité commerciale
        </p>
      </div>

      <ProspectForm
        owners={await getActiveOwners()}
        businessLines={businessLines}
        companies={companies}
        contacts={contacts}
        defaultCompanyId={params.companyId}
        defaultContactId={params.contactId}
        currentOwner={currentOwner}
      />
    </div>
  )
}
