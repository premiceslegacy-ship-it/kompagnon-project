import 'server-only'

import { randomUUID } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import type { RepriseStoredRecord } from './reprise-types'

type ExistingClient = {
  id: string
  company_name: string | null
  first_name: string | null
  last_name: string | null
  email: string | null
}

type ExistingQuote = { id: string; number: string | null }

const normalized = (value: string | null | undefined) => value?.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase() ?? ''

async function existingClientsFor(organizationId: string, records: RepriseStoredRecord[]): Promise<ExistingClient[]> {
  const admin = createAdminClient()
  const emails = [...new Set(records.flatMap((record) => {
    const email = record.kind === 'client' ? record.data.email : record.kind === 'quote' ? record.data.client.email : null
    return email ? [email.trim()] : []
  }).filter(Boolean))]
  const names = [...new Set(records.flatMap((record) => {
    if (record.kind === 'client') {
      const name = record.data.company_name || [record.data.first_name, record.data.last_name].filter(Boolean).join(' ')
      return name ? [name.trim()] : []
    }
    return record.kind === 'quote' && record.data.client.name ? [record.data.client.name.trim()] : []
  }).filter(Boolean))]
  const firstNames = [...new Set(names.map((name) => name.split(/\s+/)[0]).filter(Boolean))]
  const result = new Map<string, ExistingClient>()
  for (const [field, values] of [['email', emails], ['company_name', names], ['first_name', firstNames]] as const) {
    for (let offset = 0; offset < values.length; offset += 40) {
      const valuesPart = values.slice(offset, offset + 40)
      const { data, error } = await admin.from('clients')
        .select('id, company_name, first_name, last_name, email')
        .eq('organization_id', organizationId)
        .eq('is_archived', false)
        .in(field, valuesPart)
        .limit(1000)
      if (error) throw new Error('Unable to verify reprise client ambiguity.')
      if ((data ?? []).length >= 1000) throw new Error('Reprise client ambiguity result exceeded the verification limit.')
      for (const client of data ?? []) result.set(client.id, client as ExistingClient)
    }
  }
  return [...result.values()]
}

async function existingQuotesFor(organizationId: string, records: RepriseStoredRecord[]): Promise<ExistingQuote[]> {
  const numbers = [...new Set(records.flatMap((record) => record.kind === 'quote' && record.data.number ? [record.data.number.trim()] : []))]
  const admin = createAdminClient()
  const result = new Map<string, ExistingQuote>()
  for (let offset = 0; offset < numbers.length; offset += 40) {
    const valuesPart = numbers.slice(offset, offset + 40)
    const { data, error } = await admin.from('quotes')
      .select('id, number')
      .eq('organization_id', organizationId)
      .eq('is_archived', false)
      .in('number', valuesPart)
      .limit(1000)
    if (error) throw new Error('Unable to verify reprise quote ambiguity.')
    for (const quote of data ?? []) result.set(quote.id, quote as ExistingQuote)
  }
  return [...result.values()]
}

export async function annotateRepriseAmbiguities(
  organizationId: string,
  records: RepriseStoredRecord[],
): Promise<RepriseStoredRecord[]> {
  if (!records.length) return records
  const [existingClients, existingQuotes] = await Promise.all([
    existingClientsFor(organizationId, records),
    existingQuotesFor(organizationId, records),
  ])
  const activeQuoteNumbers = records.flatMap((record) => record.kind === 'quote' && !record.excluded && record.data.number ? [normalized(record.data.number)] : [])
  const quoteNumbers = [...existingQuotes.map((quote) => normalized(quote.number)), ...activeQuoteNumbers]
  const clientIdentities = records.filter((record) => record.kind === 'client' && !record.excluded).map((record) => {
    if (record.kind !== 'client') return { email: '', name: '' }
    return {
      email: normalized(record.data.email),
      name: normalized(record.data.company_name || [record.data.first_name, record.data.last_name].filter(Boolean).join(' ')),
    }
  })

  return records.map((record) => {
    const questions = [...record.questions]
    const attach = (fieldPath: string, message: string, conflict: boolean, requiresAcknowledgement = false) => {
      const index = questions.findIndex((item) => item.fieldPath === fieldPath)
      if (!conflict && index < 0 && !requiresAcknowledgement) return
      const current = index < 0 ? {
        id: randomUUID(), fieldPath, question: message, resolved: false,
      } : questions[index]
      const resolved = requiresAcknowledgement ? current.resolved : !conflict
      const updated = { ...current, resolved, ...(resolved ? { resolution: 'value' as const } : {}) }
      if (index >= 0) questions[index] = updated
      else questions.push(updated)
    }

    if (record.kind === 'client') {
      const email = normalized(record.data.email)
      const name = normalized(record.data.company_name || [record.data.first_name, record.data.last_name].filter(Boolean).join(' '))
      const exists = existingClients.some((client) => (email && normalized(client.email) === email) || (name && normalized(client.company_name?.trim() || [client.first_name, client.last_name].filter(Boolean).join(' ')) === name))
      const inBatch = clientIdentities.filter((identity) => (email && identity.email === email) || (name && identity.name === name)).length > 1
      attach('_duplicate_client', 'Cette fiche correspond à un client déjà présent ou à une autre ligne du fichier. Vérifiez la source, corrigez les coordonnées ou excluez le doublon.', exists || inBatch)
    } else if (record.kind === 'quote') {
      const number = normalized(record.data.number)
      const duplicateNumber = Boolean(number) && quoteNumbers.filter((candidate) => candidate === number).length > 1
      attach('_duplicate_quote', 'Ce numéro de devis existe déjà ou apparaît plusieurs fois. Vérifiez le numéro d’origine ou excluez le devis.', duplicateNumber)
      const email = normalized(record.data.client.email)
      const name = normalized(record.data.client.name)
      const matches = existingClients.filter((client) => (email && normalized(client.email) === email) || (name && normalized(client.company_name?.trim() || [client.first_name, client.last_name].filter(Boolean).join(' ')) === name))
      attach('_ambiguous_quote_client', 'Plusieurs clients correspondent à ce nom ou à cet e-mail. Corrigez la valeur depuis la source ou excluez le devis.', matches.length > 1)
    }
    if (record.confidence < 0.75) {
      attach('_confidence', 'La lecture est incertaine. Comparez les valeurs à la page indiquée, corrigez-les si besoin, puis confirmez la vérification.', false, true)
    }
    return { ...record, questions }
  })
}
