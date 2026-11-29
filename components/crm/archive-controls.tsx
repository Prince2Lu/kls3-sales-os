'use client'

// Archive / restore / permanent delete for a Company or Contact (Trello #22).
// Archive is the default (history kept). Permanent delete only for ADMIN without linked data.

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  archiveAction,
  deletePermanentlyAction,
  previewArchiveAction,
  restoreAction,
  type ArchiveKind,
  type ArchivePreview,
} from '@/lib/actions/archive-actions'

interface ArchiveControlsProps {
  kind: ArchiveKind
  id: string
  archived: boolean
  archivedAt?: string | null
  archivedBy?: string | null
}

export function ArchiveControls({ kind, id, archived, archivedAt, archivedBy }: ArchiveControlsProps) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<ArchivePreview | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const label = kind === 'company' ? 'cette entreprise' : 'ce contact'
  const listPath = kind === 'company' ? '/companies' : '/contacts'

  async function openDialog() {
    setOpen(true); setPreview(null); setError(''); setConfirmDelete(false)
    const result = await previewArchiveAction(kind, id)
    if (result.success) setPreview(result.data ?? null)
    else setError(result.error)
  }

  async function run(action: typeof archiveAction, after: 'refresh' | 'list') {
    if (pending) return
    setPending(true); setError('')
    try {
      const result = await action(kind, id)
      if (!result.success) { setError(result.error); return }
      setOpen(false)
      if (after === 'list') router.push(listPath)
      else router.refresh()
    } catch {
      setError('Action impossible. Réessayez.')
    } finally {
      setPending(false)
    }
  }

  if (archived) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
        <span>
          Archivé{archivedAt ? ` le ${new Date(archivedAt).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' })}` : ''}
          {archivedBy ? ` par ${archivedBy}` : ''}. Masqué des listes, recherches et campagnes.
        </span>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => run(restoreAction, 'refresh')}>
          {pending ? 'Restauration…' : 'Restaurer'}
        </Button>
        {error && <p role="alert" className="w-full text-red-500">{error}</p>}
      </div>
    )
  }

  return (
    <>
      <Button size="sm" variant="ghost" onClick={openDialog}>Archiver…</Button>
      {open && (
        <div className="fixed inset-0 modal-backdrop z-50 flex items-center justify-center p-4">
          <Card className="max-w-md w-full p-4 sm:p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div>
              <h3 className="text-lg font-bold font-syne">Archiver {preview?.name || label}</h3>
              <p className="text-xs text-text-muted mt-1">
                L&apos;archivage masque {label} des listes, recherches, sélecteurs et campagnes.
                L&apos;historique (activités, opportunités, KPI) est conservé et vous pouvez restaurer à tout moment.
              </p>
            </div>

            {!preview && !error && <p className="text-sm text-text-muted">Vérification des données liées…</p>}

            {preview && preview.archiveBlockers.length > 0 && (
              <div className="space-y-1 text-sm">
                <p className="font-medium">Archivage impossible pour l&apos;instant :</p>
                <ul className="list-disc pl-5 text-text-muted">
                  {preview.archiveBlockers.map((reason) => <li key={reason}>{reason}</li>)}
                </ul>
              </div>
            )}

            {preview && preview.archiveBlockers.length === 0 && !preview.canArchive && (
              <p className="text-sm text-text-muted">Archivage réservé aux rôles ADMIN et SALES_DIRECTOR.</p>
            )}

            {preview && preview.archiveBlockers.length === 0 && kind === 'company' && preview.cascadeContacts > 0 && (
              <p className="text-sm">Ses {preview.cascadeContacts} contact(s) seront archivés avec elle, et restaurés avec elle.</p>
            )}

            {preview && preview.canDelete && (
              <div className="rounded-md border border-red-500/40 p-3 text-sm space-y-2">
                <p>Aucune donnée liée : vous pouvez aussi la supprimer définitivement (erreur, doublon, test).</p>
                {!confirmDelete ? (
                  <Button size="sm" variant="ghost" className="text-red-500" onClick={() => setConfirmDelete(true)}>
                    Supprimer définitivement…
                  </Button>
                ) : (
                  <Button size="sm" className="bg-red-600 hover:bg-red-700" disabled={pending} onClick={() => run(deletePermanentlyAction, 'list')}>
                    {pending ? 'Suppression…' : 'Confirmer la suppression définitive'}
                  </Button>
                )}
              </div>
            )}

            {error && <p role="alert" className="text-sm text-red-500">{error}</p>}

            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" disabled={pending} onClick={() => setOpen(false)}>Annuler</Button>
              <Button size="sm" disabled={pending || !preview?.canArchive} onClick={() => run(archiveAction, 'refresh')}>
                {pending ? 'Archivage…' : 'Archiver'}
              </Button>
            </div>
          </Card>
        </div>
      )}
    </>
  )
}
