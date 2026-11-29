// Trello #28: which number to call for a contact.
// Priority: professional number (Phone) > personal number (Personal Phone) > company switchboard.

type PhoneContact = { phone?: string | null; personalPhone?: string | null } | null | undefined
type PhoneCompany = { phone?: string | null } | null | undefined

export type CallablePhoneKind = 'PRO' | 'PERSONAL' | 'STANDARD'

export interface CallablePhone {
  number: string
  kind: CallablePhoneKind
  label: string
}

const LABELS: Record<CallablePhoneKind, string> = {
  PRO: 'Direct',
  PERSONAL: 'Perso',
  STANDARD: 'Standard',
}

function clean(value?: string | null): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

export function getCallablePhone(contact: PhoneContact, company?: PhoneCompany): CallablePhone | null {
  const candidates: Array<[CallablePhoneKind, string | null]> = [
    ['PRO', clean(contact?.phone)],
    ['PERSONAL', clean(contact?.personalPhone)],
    ['STANDARD', clean(company?.phone)],
  ]
  for (const [kind, number] of candidates) {
    if (number) return { number, kind, label: LABELS[kind] }
  }
  return null
}
