// Contacts list page (Phase 2 + Search/View/Filter UX)

import { activeOnly } from '@/lib/archive/archive-rules'
import { getContacts, getCompanies, getOpportunities, getBusinessLines } from '@/lib/airtable'
import { Button } from '@/components/ui/button'
import Link from 'next/link'
import { ContactsClient } from './contacts-client'
import { currentBusinessLineScope } from '@/lib/auth/business-line-scope-server'
import { scopeCrmData } from '@/lib/auth/business-line-scope'

export default async function ContactsPage() {
  // Business Line scope of the signed-in user (Trello #4 part 2)
  const scope = await currentBusinessLineScope()
  let [contacts, companies, opportunities, businessLines] = await Promise.all([
    getContacts().then(activeOnly), // Trello #22: archived hidden
    getCompanies(),
    getOpportunities(),
    getBusinessLines(),
  ])
  ;({ opportunities: opportunities, businessLines: businessLines } = scopeCrmData(scope, { opportunities: opportunities, businessLines: businessLines }))

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-3xl sm:text-4xl font-bold font-syne">Contacts</h1>
        </div>
        <Link href="/contacts/new">
          <Button>+ Nouveau contact</Button>
        </Link>
      </div>

      <ContactsClient
        contacts={contacts}
        companies={companies}
        opportunities={opportunities}
        businessLines={businessLines}
      />
    </div>
  )
}
