// Contact detail page (Phase 2.5)

import { ArchiveControls } from '@/components/crm/archive-controls'
import {
  getContactById,
  getCompanyById,
  getOpportunities,
  getActivities,
  getTasks,
  getBusinessLines,
  getColdCallTargets,
} from '@/lib/airtable'
import { loadContactRelationships } from '@/app/relationships/actions'
import { RelationshipCard } from '@/components/relationships/relationship-card'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getCurrentOwner } from '@/lib/utils/current-owner'
import { AddToProspectingButton } from './add-to-prospecting-button'
import { ContactWorkActions } from '@/components/crm/contact-work-actions'
import { EditActivityButton } from '@/components/crm/edit-activity-button'
import { getContactHistory } from '@/lib/utils/contact-history'
import { getFrenchActivityType, getFrenchTaskType } from '@/lib/utils/french-labels'
import { getCallablePhone } from '@/lib/utils/contact-phone'
import { currentBusinessLineScope } from '@/lib/auth/business-line-scope-server'
import { scopeCrmData } from '@/lib/auth/business-line-scope'

interface ContactPageProps {
  params: Promise<{ id: string }>
}

export default async function ContactPage({ params }: ContactPageProps) {
  const { id } = await params

  try {
    const contact = await getContactById(id)

    // Business Line scope of the signed-in user (Trello #4 part 2)
    const scope = await currentBusinessLineScope()
    let [company, opportunities, allActivities, allTasks, businessLines, currentOwner, relationshipsResult, prospectingTargets] = await Promise.all([
      contact.companyId
        ? getCompanyById(contact.companyId).catch(() => null)
        : Promise.resolve(null),
      getOpportunities(),
      getActivities(),
      getTasks({ status: 'TODO' }),
      getBusinessLines(),
      getCurrentOwner(),
      loadContactRelationships(id),
      getColdCallTargets({ includeArchived: true }),
    ])
    ;({ opportunities: opportunities, activities: allActivities, tasks: allTasks, businessLines: businessLines, coldCallTargets: prospectingTargets } = scopeCrmData(scope, { opportunities: opportunities, activities: allActivities, tasks: allTasks, businessLines: businessLines, coldCallTargets: prospectingTargets }))

    const activities = getContactHistory(allActivities, id, prospectingTargets, opportunities)
    const tasks = getContactHistory(allTasks, id, prospectingTargets, opportunities)

    const relationships = relationshipsResult.success ? relationshipsResult.data : []

    // Filter opportunities related to this contact
    const contactOpportunities = opportunities.filter(
      (opp) => opp.primaryContactId === id
    )

    const callable = getCallablePhone(contact, company)

    return (
      <div className="space-y-8">
        {/* Header */}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <div className="flex items-center gap-3 mb-2">
              <Link
                href="/contacts"
                className="text-text-muted hover:text-text-primary text-sm"
              >
                ← Contacts
              </Link>
            </div>
            <h1 className="text-3xl sm:text-4xl font-bold font-syne break-words">
              {contact.firstName} {contact.lastName}
            </h1>
            {contact.jobTitle && (
              <p className="text-text-muted mt-2 text-lg">{contact.jobTitle}</p>
            )}
            {contact.businessLineIds.length > 0 && (
              <div className="flex items-center gap-2 mt-3 flex-wrap">
                {contact.businessLineIds.map((blId) => {
                  const bl = businessLines.find((b) => b.id === blId)
                  return bl ? (
                    <Badge key={blId} variant="accent">
                      {bl.name}
                    </Badge>
                  ) : null
                })}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <ArchiveControls kind="contact" id={contact.id} archived={contact.archived} archivedAt={contact.archivedAt} archivedBy={contact.archivedBy} />
            <ContactWorkActions contacts={[contact]} />
            {(contact.email || company?.email) && (
              <Link href={`/contacts/${id}/email`}>
                <Button>Envoyer un mail</Button>
              </Link>
            )}
            {company && (
              <AddToProspectingButton
                companyId={company.id}
                companyName={company.name}
                contact={contact}
                businessLines={businessLines}
                currentOwner={currentOwner}
              />
            )}
            <Link href={`/contacts/${id}/edit`}>
              <Button variant="ghost">Modifier</Button>
            </Link>
          </div>
        </div>

        <div className="grid gap-6 lg:grid-cols-3">
          {/* Contact Info */}
          <Card className="lg:col-span-1">
            <CardHeader>
              <CardTitle className="text-lg">Contact</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {contact.jobTitle && (
                <div>
                  <div className="text-text-muted text-xs mb-1">Fonction</div>
                  <div className="text-sm">{contact.jobTitle}</div>
                </div>
              )}

              {contact.email && (
                <div>
                  <div className="text-text-muted text-xs mb-1">Email direct</div>
                  <a
                    href={`mailto:${contact.email}`}
                    className="text-accent hover:underline text-sm break-all"
                  >
                    {contact.email}
                  </a>
                </div>
              )}

              {!contact.email && company?.email && (
                <div>
                  <div className="text-text-muted text-xs mb-1">Email de l’entreprise</div>
                  <a
                    href={`mailto:${company.email}`}
                    className="text-accent hover:underline text-sm break-all"
                  >
                    {company.email}
                  </a>
                </div>
              )}

              {contact.phone && (
                <div>
                  <div className="text-text-muted text-xs mb-1">Téléphone professionnel</div>
                  <a
                    href={`tel:${contact.phone}`}
                    className="text-accent hover:underline text-sm"
                  >
                    {contact.phone}
                  </a>
                </div>
              )}

              {contact.personalPhone && (
                <div>
                  <div className="text-text-muted text-xs mb-1">Téléphone personnel</div>
                  <a
                    href={`tel:${contact.personalPhone}`}
                    className="text-accent hover:underline text-sm"
                  >
                    {contact.personalPhone}
                  </a>
                </div>
              )}

              {contact.linkedin && (
                <div>
                  <div className="text-text-muted text-xs mb-1">LinkedIn</div>
                  <a
                    href={contact.linkedin}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-accent hover:underline text-sm"
                  >
                    Voir le profil
                  </a>
                </div>
              )}

              {contact.notes && (
                <div>
                  <div className="text-text-muted text-xs mb-1">Notes</div>
                  <div className="text-sm whitespace-pre-wrap">{contact.notes}</div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Company Info */}
          {company && (
            <Card className="lg:col-span-1">
              <CardHeader>
                <CardTitle className="text-lg">Entreprise</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div>
                  <div className="text-text-muted text-xs mb-1">Nom</div>
                  <Link
                    href={`/companies/${company.id}`}
                    className="text-accent hover:underline text-sm"
                  >
                    {company.name}
                  </Link>
                </div>

                {company.city && (
                  <div>
                    <div className="text-text-muted text-xs mb-1">Ville</div>
                    <div className="text-sm">{company.city}</div>
                  </div>
                )}

                {company.phone && (
                  <div>
                    <div className="text-text-muted text-xs mb-1">Standard entreprise</div>
                    <a
                      href={`tel:${company.phone}`}
                      className="text-accent hover:underline text-sm"
                    >
                      {company.phone}
                    </a>
                  </div>
                )}

                {company.website && (
                  <div>
                    <div className="text-text-muted text-xs mb-1">Site web</div>
                    <a
                      href={company.website}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-accent hover:underline text-sm truncate block"
                    >
                      {company.website}
                    </a>
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {/* Call Action Section */}
          {callable && (
            <Card className="lg:col-span-1">
              <CardHeader>
                <CardTitle className="text-lg">Action rapide</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="flex items-center gap-3">
                  <a
                    href={`tel:${callable.number}`}
                    className="inline-flex items-center gap-2 px-4 py-2 bg-accent hover:bg-accent/90 text-white rounded-full transition-colors"
                  >
                    <span>📞</span>
                    <span>
                      {callable.kind === 'STANDARD'
                        ? 'Appeler le standard'
                        : callable.kind === 'PERSONAL'
                          ? 'Appeler (perso)'
                          : 'Appeler le contact'}
                    </span>
                  </a>
                  {callable.kind === 'STANDARD' && (
                    <span className="text-xs text-text-muted">
                      Téléphone direct non renseigné
                    </span>
                  )}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Opportunities and Activities */}
          <div className="lg:col-span-3 space-y-6">
            {/* Relationships */}
            {relationships.length > 0 && (
              <Card>
                <CardHeader className="flex flex-row items-center justify-between">
                  <CardTitle className="text-lg">
                    Relations stratégiques ({relationships.length})
                  </CardTitle>
                  <Link href={`/relationships/new?contactId=${id}`}>
                    <Button size="sm" variant="ghost">
                      + Créer
                    </Button>
                  </Link>
                </CardHeader>
                <CardContent>
                  <div className="space-y-3">
                    {relationships.map((relationship) => (
                      <RelationshipCard
                        key={relationship.id}
                        relationship={relationship}
                      />
                    ))}
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Opportunities */}
            <Card>
              <CardHeader className="flex flex-row items-center justify-between">
                <CardTitle className="text-lg">
                  Opportunités ({contactOpportunities.length})
                </CardTitle>
                <Link href={`/prospects/new?contactId=${id}`}>
                  <Button size="sm" variant="ghost">
                    + Créer
                  </Button>
                </Link>
              </CardHeader>
              <CardContent>
                {contactOpportunities.length === 0 ? (
                  <p className="text-text-muted text-sm">Aucune opportunité</p>
                ) : (
                  <div className="space-y-3">
                    {contactOpportunities.map((opportunity) => (
                      <Link
                        key={opportunity.id}
                        href={`/prospects/${opportunity.id}`}
                        className="block p-3 rounded-lg hover:bg-white/5 transition-colors"
                      >
                        <div className="flex items-start justify-between">
                          <div className="flex-1">
                            <div className="font-medium">{opportunity.name}</div>
                            <div className="flex items-center gap-2 mt-1">
                              <Badge variant="default">{opportunity.stage}</Badge>
                              {opportunity.potentialValue && (
                                <span className="text-text-muted text-sm">
                                  {opportunity.potentialValue.toLocaleString('fr-FR')}€
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      </Link>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Recent Activities */}
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">
                  Activités récentes ({activities.length})
                </CardTitle>
              </CardHeader>
              <CardContent>
                {activities.length === 0 ? (
                  <p className="text-text-muted text-sm">Aucune activité</p>
                ) : (
                  <div className="space-y-3">
                    {activities.slice(0, 10).map((activity) => (
                      <div
                        key={activity.id}
                        className="p-3 rounded-lg bg-white/5 space-y-1"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 text-sm min-w-0">
                            <Badge variant="muted">{getFrenchActivityType(activity.type)}</Badge>
                            <span className="text-text-muted">
                              {new Date(activity.date).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', dateStyle: 'short', timeStyle: 'short' })}
                            </span>
                          </div>
                          <div className="shrink-0">
                            <EditActivityButton activity={activity} />
                          </div>
                        </div>
                        {activity.result && (
                          <div className="text-sm text-text-muted">
                            Résultat : {activity.result}
                          </div>
                        )}
                        {activity.notes && (
                          <div className="text-sm">{activity.notes}</div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Open Tasks */}
            {tasks.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">
                    Tâches à faire ({tasks.length})
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="space-y-3">
                    {tasks.map((task) => (
                      <div
                        key={task.id}
                        className="p-3 rounded-lg border border-accent/30 bg-accent/5 space-y-1"
                      >
                        <div className="flex items-center gap-2">
                          <Badge variant="accent">{getFrenchTaskType(task.type)}</Badge>
                          {task.dueAt && (
                            <span className="text-sm text-text-muted">
                              {new Date(task.dueAt).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', dateStyle: 'short', timeStyle: 'short' })}
                            </span>
                          )}
                        </div>
                        {task.notes && <div className="text-sm">{task.notes}</div>}
                      </div>
                    ))}
                  </div>
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      </div>
    )
  } catch (error) {
    notFound()
  }
}
