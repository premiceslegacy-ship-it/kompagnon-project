import { getQuotes } from '@/lib/data/queries/quotes'
import { getInvoices } from '@/lib/data/queries/invoices'
import { hasPermission } from '@/lib/data/queries/membership'
import { getReceivedInvoices } from '@/lib/data/queries/received-invoices'
import { getChantiers } from '@/lib/data/queries/chantiers'
import FinancesClient from './FinancesClient'

export default async function FinancesPage() {
  const [quotes, invoices, canCreateQuote, canEditQuote, canSendQuote, canDeleteQuote, canCreateInvoice, canSendInvoice, canRecordPayment, canDeleteInvoice, canCreateSituation, canCreateSolde, canCreateCredit, canViewReceivedInvoices, canProcessReceivedInvoices, canEditExpenses] = await Promise.all([
    getQuotes(),
    getInvoices(),
    hasPermission('quotes.create'),
    hasPermission('quotes.edit'),
    hasPermission('quotes.send'),
    hasPermission('quotes.delete'),
    hasPermission('invoices.create'),
    hasPermission('invoices.send'),
    hasPermission('invoices.record_payment'),
    hasPermission('invoices.delete'),
    hasPermission('invoices.create_situation'),
    hasPermission('invoices.create_solde'),
    hasPermission('invoices.create_credit'),
    hasPermission('received_invoices.view'),
    hasPermission('received_invoices.process'),
    hasPermission('chantiers.expenses.edit'),
  ])

  const [receivedInvoices, chantiers] = canViewReceivedInvoices
    ? await Promise.all([getReceivedInvoices(), getChantiers()])
    : [[], []]

  const linkableChantiers = chantiers.map(c => ({
    id: c.id,
    title: c.title,
  }))

  return (
    <FinancesClient
      initialQuotes={quotes}
      initialInvoices={invoices}
      canCreateQuote={canCreateQuote}
      canEditQuote={canEditQuote}
      canSendQuote={canSendQuote}
      canDeleteQuote={canDeleteQuote}
      canCreateInvoice={canCreateInvoice}
      canSendInvoice={canSendInvoice}
      canRecordPayment={canRecordPayment}
      canDeleteInvoice={canDeleteInvoice}
      canCreateSituation={canCreateSituation}
      canCreateSolde={canCreateSolde}
      canCreateCredit={canCreateCredit}
      canViewReceivedInvoices={canViewReceivedInvoices}
      initialReceivedInvoices={receivedInvoices}
      linkableChantiers={linkableChantiers}
      canProcessReceivedInvoices={canProcessReceivedInvoices}
      canAllocateReceivedInvoices={canProcessReceivedInvoices && canEditExpenses}
    />
  )
}
