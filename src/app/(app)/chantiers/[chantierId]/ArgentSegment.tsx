'use client'
// @atelier-migrated
// Segment Argent, en trois vues : Bilan (marge, budget, prévu/réel), Facturation (factures, situations, jalons), Coûts (dépenses, heures, fournisseurs).

import { useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ChevronDown, ScanLine } from 'lucide-react'
import SituationsSection from '@/components/situations/SituationsSection'
import { AlertDialog } from '@/components/ui/AlertDialog'
import { Button } from '@/components/ui/Button'
import { FilterChips } from '@/components/ui/FilterChips'
import { SplitBar, type SplitBarSegment } from '@/components/ui/SplitBar'
import { ListGroup, ListRow } from '@/components/ui/ListGroup'
import { Menu } from '@/components/ui/Menu'
import { StatusPill } from '@/components/ui/StatusPill'
import type { ChantierExpense } from '@/lib/data/queries/chantier-profitability'
import type { InvoiceStub } from '@/lib/data/queries/invoices'
import { fmtHours } from '../chantiersModel'
import { InvoiceSheet, LinkInvoiceSheet, MarginSheet, RateSheet, ReceiptSheet } from './ArgentSheets'
import ExpenseSheet from './ExpenseSheet'
import JalonsSection from './JalonsSection'
import { catLabel, fmtAverageLaborRate, fmtMoney, fmtPct, marginTone } from './rentabiliteModel'
import { EXPENSE_CATEGORIES } from '@/lib/chantier-expense-categories'
import type { ChantierDetailState } from './useChantierDetail'
import { useRentabilite } from './useRentabilite'
import screen from '@/components/layout/Screen.module.css'
import styles from '../../finances/quote-editor/QuoteEditor.module.css'
import docs from '../../finances/Documents.module.css'
import fiche from './ChantierFiche.module.css'

const NB = ' '

/** Trois questions, trois vues : est-ce que ça rapporte, qu'est-ce que je facture, qu'est-ce que je dépense. */
const ARGENT_VIEWS = [
  { value: 'bilan', label: 'Bilan' },
  { value: 'facturation', label: 'Facturation' },
  { value: 'couts', label: 'Coûts' },
] as const
type ArgentView = typeof ARGENT_VIEWS[number]['value']

export default function ArgentSegment({ q, onOpenDetails }: { q: ChantierDetailState; onOpenDetails: () => void }) {
  const c = q.chantier
  const showProfit = q.canViewExpenses || q.canCreateExpenses
  return (
    <>
      {showProfit && <ProfitSection q={q} onOpenDetails={onOpenDetails} />}
      {!showProfit && q.canEditChantier && (
        <JalonsSection initialJalons={q.initialJalons} chantierId={c.id} budgetHt={c.budget_ht ?? 0} taches={q.taches} canSuggestAi={q.canSuggestAiMilestones} />
      )}
    </>
  )
}

function ProfitSection({ q, onOpenDetails }: { q: ChantierDetailState; onOpenDetails: () => void }) {
  const c = q.chantier
  const r = useRentabilite({
    chantierId: c.id,
    initialProfitability: q.initialProfitability,
    orgSector: q.orgSector,
    materials: q.materials,
    invoiceStubs: q.invoiceStubs,
    targetMarginPct: c.target_margin_pct ?? 30,
    permissions: {
      canCreateExpenses: q.canCreateExpenses,
      canEditExpenses: q.canEditExpenses,
      canDeleteExpenses: q.canDeleteExpenses,
      canEditRates: q.canEditRates,
      canEditChantier: q.canEditChantier,
    },
    deletedPointages: q.deletedPointages,
  })
  const scanInputRef = useRef<HTMLInputElement>(null)
  const [invoice, setInvoice] = useState<InvoiceStub | null>(null)
  const [linking, setLinking] = useState(false)
  const [deleting, setDeleting] = useState<ChantierExpense | null>(null)
  const view: ArgentView = q.argentView
  const setView = q.setArgentView
  const router = useRouter()
  const a = r.alerts
  const own = r.ownExpensesOnly
  const filterLabel = r.expenseFilter === 'all' ? 'Toutes les catégories' : catLabel(r.expenseFilter)
  const budgetMargin = a.budgetMargin
  const tone = marginTone(budgetMargin?.marginPct ?? r.marginPct)
  const supplierCosts = r.profitability.supplierInvoiceCosts ?? []
  const amendmentCount = r.profitability.budgetAmendmentCount ?? 0
  const budgetLabel = r.profitability.budgetIsContract ? amendmentCount > 0 ? 'Devis + avenants HT' : 'Devis accepté HT' : 'Budget HT'

  const costSegments: SplitBarSegment[] = [
    { key: 'material', label: 'Matériel', value: r.costMaterial, tone: 'accent', display: fmtMoney(r.costMaterial) },
    { key: 'labor', label: 'Main-d’œuvre', value: r.costLabor, tone: 'info', display: fmtMoney(r.costLabor) },
    { key: 'other', label: 'Sous-traitance et frais', value: r.costSubcontract + r.costOther, tone: 'neutral', display: fmtMoney(r.costSubcontract + r.costOther) },
    { key: 'left', label: 'Reste sur le budget', value: Math.max(0, r.budgetHt - r.costTotal), tone: 'success', display: fmtMoney(Math.max(0, r.budgetHt - r.costTotal)) },
  ]
  const leftToInvoice = Math.max(0, r.budgetHt - r.revenueHt)
  const views = own ? [] : ARGENT_VIEWS

  return (
    <>
      {r.actionError && <p className={screen.error} role="alert">{r.actionError}</p>}

      {own && <p className={screen.note}>Vous voyez uniquement vos propres dépenses. Les indicateurs financiers du chantier ne sont pas accessibles avec votre rôle.</p>}

      {views.length > 0 && (
        <div className={fiche.argentViews}>
          <FilterChips
            label="Vue de l’argent du chantier, un seul choix"
            options={views}
            value={[view]}
            onChange={next => setView((next.find(v => v !== view) ?? view) as ArgentView)}
          />
        </div>
      )}

      {/* Bilan : est-ce que ce chantier rapporte ? */}
      {!own && view === 'bilan' && (
        <>
          <div className={fiche.kpis}>
            <section className={fiche.kpi} aria-label="Marge sur budget">
              <p className={fiche.kpiLabel}>Marge sur budget</p>
              <p className={fiche.kpiValue}>{budgetMargin && r.costTotal > 0 ? fmtPct(budgetMargin.marginPct) : '-'}</p>
              <p className={fiche.kpiSub}>{budgetMargin && r.costTotal > 0 ? <StatusPill status={tone}>{fmtMoney(budgetMargin.marginEur)}</StatusPill> : r.budgetHt > 0 ? 'Ajoutez vos achats et heures' : 'Renseignez le budget'}</p>
            </section>
            <section className={fiche.kpi} aria-label="Budget">
              {r.canEditChantier ? (
                <button type="button" className={fiche.kpiButton} onClick={() => { r.setMarginOpen(true) }}>
                  <p className={fiche.kpiLabel}>{budgetLabel}</p>
                  <p className={fiche.kpiValue}>{fmtMoney(r.budgetHt)}</p>
                  <p className={fiche.kpiSub}>Marge cible {r.targetMarginPct}{NB}% - modifier</p>
                </button>
              ) : (
                <>
                  <p className={fiche.kpiLabel}>{budgetLabel}</p>
                  <p className={fiche.kpiValue}>{fmtMoney(r.budgetHt)}</p>
                  <p className={fiche.kpiSub}>Marge cible {r.targetMarginPct}{NB}%</p>
                </>
              )}
            </section>
          </div>

          {a.targetMarginAlert && budgetMargin ? (
            <p className={screen.alert} data-expired="true"><span>Les coûts saisis ramènent la marge sur budget à {fmtPct(budgetMargin.marginPct)}, sous votre cible de {r.targetMarginPct}{NB}%. Vérifiez les dépenses et le prix des travaux supplémentaires.</span></p>
          ) : a.budgetAlert ? (
            <p className={screen.alert}><span>Vous approchez du plafond de coûts de {fmtMoney(a.costBudget)} HT pour votre cible de {r.targetMarginPct}{NB}% de marge.</span></p>
          ) : null}
          {a.subcontractAlert && <p className={screen.alert}><span>La sous-traitance représente {fmtPct(a.subcontractPct)} du budget du chantier. Vérifiez les montants rattachés au chantier.</span></p>}

          <section className={fiche.kpi} aria-label="Où part le budget">
            <p className={fiche.kpiLabel}>Où part le budget</p>
            <p className={fiche.kpiValue}>{r.costTotal > 0 ? fmtMoney(r.costTotal) : '0 €'}<span className={fiche.kpiUnit}> engagés</span></p>
            <SplitBar label="Coûts engagés et reste sur le budget" segments={costSegments} />
            <p className={fiche.kpiSub}>Budget HT moins coûts saisis. Les travaux restant à engager ne sont pas encore déduits.</p>
          </section>

          {amendmentCount > 0 && <p className={screen.note}>{amendmentCount} avenant{amendmentCount > 1 ? 's' : ''} accepté{amendmentCount > 1 ? 's' : ''} inclus dans ce budget : {fmtMoney(r.profitability.budgetAmendmentsHt ?? 0, 2)} HT.</p>}

          {r.budgetCostTotal > 0 && (
            <ListGroup title="Prévu au devis, comparé au réel" description={r.budgetHt > 0 ? `Marge du devis : ${Math.round(((r.budgetHt - r.budgetCostTotal) / r.budgetHt) * 100)}${NB}%.` : undefined}>
              {r.budgetCostMaterial > 0 && <ListRow title="Matériel" description={r.costMaterial > 0 ? `Réel ${fmtMoney(r.costMaterial)} - ${r.costMaterial <= r.budgetCostMaterial ? 'sous' : 'au-dessus de'} la prévision` : 'Aucun achat saisi'} trailing={<span className={styles.amount}>{fmtMoney(r.budgetCostMaterial)}</span>} />}
              {r.budgetCostLabor > 0 && <ListRow title="Main-d’œuvre" description={r.costLabor > 0 ? `Réel ${fmtMoney(r.costLabor)} - ${r.costLabor <= r.budgetCostLabor ? 'sous' : 'au-dessus de'} la prévision` : 'Aucune heure pointée'} trailing={<span className={styles.amount}>{fmtMoney(r.budgetCostLabor)}</span>} />}
              <ListRow title="Total prévu" trailing={<span className={styles.amount}>{fmtMoney(r.budgetCostTotal)}</span>} />
            </ListGroup>
          )}

          {r.periods.length > 0 && (
            <ListGroup title="Mois par mois" description="Facturé, coûts et marge de chaque mois.">
              {r.periods.slice(0, 18).map(p => (
                <ListRow
                  key={p.period}
                  title={p.label.charAt(0).toUpperCase() + p.label.slice(1)}
                  description={`Facturé ${fmtMoney(p.revenueHt)} - coûts ${fmtMoney(p.costTotal)}${p.hoursLogged > 0 ? ` - ${fmtHours(p.hoursLogged)}` : ''}`}
                  trailing={<span className={styles.trailStack}><span className={styles.amount}>{fmtMoney(p.marginEur)}</span>{p.revenueHt > 0 && <StatusPill status={marginTone(p.marginPct)}>{fmtPct(p.marginPct)}</StatusPill>}</span>}
                />
              ))}
            </ListGroup>
          )}
        </>
      )}

      {/* Facturation : ce qui est facturé, encaissé, et ce qu'il reste à facturer. */}
      {!own && view === 'facturation' && (
        <>
          <div className={fiche.kpis}>
            <section className={fiche.kpi} aria-label="Facturé">
              <p className={fiche.kpiLabel}>Facturé HT</p>
              <p className={fiche.kpiValue}>{r.revenueHt !== 0 ? fmtMoney(r.revenueHt) : '-'}</p>
              <p className={fiche.kpiSub}>{r.collectedRevenueHt > 0 ? `Encaissé ${fmtMoney(r.collectedRevenueHt)}` : 'Aucun règlement'}</p>
            </section>
            <section className={fiche.kpi} aria-label="Reste à facturer">
              <p className={fiche.kpiLabel}>Reste à facturer HT</p>
              <p className={fiche.kpiValue}>{r.budgetHt > 0 ? fmtMoney(leftToInvoice) : '-'}</p>
              <p className={fiche.kpiSub}>{r.revenueHt !== 0 ? `Marge facturée ${fmtMoney(r.marginEur)}${r.revenueHt > 0 ? ` (${fmtPct(r.marginPct)})` : ''}` : 'Aucune facture émise'}</p>
            </section>
          </div>

          {(q.canCreateInvoice || (r.canEditChantier && r.availableToLink.length > 0)) && (
            <div className={fiche.argentActions}>
              {q.canCreateInvoice && <Button type="button" onClick={() => router.push(`/finances/invoice-editor?chantier=${c.id}&returnTo=${encodeURIComponent(`/chantiers/${c.id}?tab=argent&view=facturation`)}`)}>Créer une facture</Button>}
              {r.canEditChantier && r.availableToLink.length > 0 && <Button type="button" variant="secondary" onClick={() => setLinking(true)}>Rattacher une facture</Button>}
            </div>
          )}

          <ListGroup title="Factures du chantier" description={r.linkedInvoices.length === 0 ? 'Aucune facture pour l’instant. Les acomptes, situations et soldes s’ajoutent ici.' : undefined}>
            {r.linkedInvoices.map(inv => (
              <ListRow
                key={inv.id}
                title={[inv.number, inv.title].filter(Boolean).join(' - ') || '(sans titre)'}
                description={inv.status === 'draft' || inv.status === 'sending' ? 'Pas encore émise - non comptée dans le facturé' : inv.invoice_type === 'avoir' || inv.is_credit_note ? 'Avoir - déduit du facturé' : inv.status === 'paid' ? 'Encaissée' : inv.status === 'partial' ? 'Partiellement encaissée' : 'Non encaissée'}
                trailing={inv.total_ht != null ? <span className={styles.amount}>{fmtMoney(inv.total_ht)}</span> : undefined}
                onClick={() => setInvoice(inv)}
              />
            ))}
            {q.billingPeriod !== 'none' && Number(q.billingAmount) > 0 && (
              <ListRow title="Facturation périodique" description={`${q.billingAmount}${NB}€ HT - prochaine le ${new Date(q.selectedBillingDate).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })}`} onClick={onOpenDetails} />
            )}
            {Number(q.retentionPct) > 0 && (
              <ListRow title={`Retenue de garantie - ${q.retentionPct}${NB}%`} description="Pré-remplie sur les nouvelles factures" onClick={onOpenDetails} />
            )}
          </ListGroup>

          {q.situationsSummary && c.quote_id && (
            <SituationsSection
              chantierId={c.id}
              summary={q.situationsSummary}
              canCreateSituation={q.canCreateSituation}
              canCreateSolde={q.canCreateSolde}
              returnTo={`/chantiers/${c.id}?tab=argent&view=facturation`}
              defaultRetentionPct={c.default_retention_pct ?? 0}
            />
          )}

          {q.canEditChantier && <JalonsSection initialJalons={q.initialJalons} chantierId={c.id} budgetHt={r.budgetHt} taches={q.taches} canSuggestAi={q.canSuggestAiMilestones} />}
        </>
      )}

      {/* Coûts : ce que le chantier consomme (achats, fournisseurs, heures). */}
      {(own || view === 'couts') && (
        <>
          {r.canCreateExpenses && (
            <div className={fiche.argentActions}>
              <Button type="button" onClick={() => { r.setScanError(null); r.setExpenseSheet({ expense: null, override: null }) }}>Ajouter une dépense</Button>
              <Button type="button" variant="secondary" loading={r.scanning} loadingText="Analyse du ticket…" onClick={() => scanInputRef.current?.click()}>
                <ScanLine size={18} aria-hidden="true" /> Scanner un ticket
              </Button>
            </div>
          )}
          {r.scanError && <p className={screen.note} role="status">{r.scanError}</p>}

          <ListGroup
            title="Dépenses"
            description={r.expenses.length === 0 ? 'Aucune dépense. Ajoutez matériaux, sous-traitance ou autres frais, ou photographiez un ticket.' : undefined}
            action={r.expenses.length > 0 ? (
              <Menu
                title="Catégorie"
                items={[{ value: 'all', label: 'Toutes les catégories' }, ...EXPENSE_CATEGORIES].map(o => ({ label: o.label, checked: r.expenseFilter === o.value, onSelect: () => r.setExpenseFilter(o.value as ChantierExpense['category'] | 'all') }))}
                trigger={<button type="button" className={docs.chip} data-on={r.expenseFilter !== 'all' ? 'true' : 'false'}>{filterLabel}<ChevronDown size={14} aria-hidden="true" /></button>}
              />
            ) : undefined}
          >
            {r.filteredExpenses.map(exp => {
              const description = [catLabel(exp.category), exp.supplier_name, new Date(exp.expense_date).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }), !own ? exp.created_by_name : null].filter(Boolean).join(' - ')
              const trailing = <span className={styles.amount}>{fmtMoney(exp.amount_ht)}</span>
              if (r.canEditExpenses) return <ListRow key={exp.id} title={exp.label} description={description} trailing={trailing} onClick={() => r.setExpenseSheet({ expense: exp, override: null })} />
              if (exp.receipt_storage_path) return <ListRow key={exp.id} title={exp.label} description={description} trailing={trailing} onClick={() => r.handleViewReceipt(exp.receipt_storage_path!)} />
              return <ListRow key={exp.id} title={exp.label} description={description} trailing={trailing} />
            })}
          </ListGroup>

          {!own && (
            <ListGroup
              title="Main-d’œuvre"
              description={r.laborByMember.length === 0 ? 'Aucun pointage enregistré. Les heures pointées et les taux horaires alimentent ce coût.' : 'Coût calculé sur les heures pointées et les taux horaires.'}
            >
              {r.laborByMember.map(entry => {
                const text = `${fmtHours(entry.hours)} - ${fmtAverageLaborRate(entry)}`
                const trailing = <span className={styles.amount}>{fmtMoney(entry.cost)}</span>
                const key = entry.user_id ?? entry.member_id ?? entry.membership_id
                return r.canEditRates && entry.membership_id && entry.rateEdit
                  ? <ListRow key={key} title={entry.full_name ?? 'Inconnu'} description={text} trailing={trailing} onClick={() => r.handleEditRate(entry)} />
                  : <ListRow key={key} title={entry.full_name ?? 'Inconnu'} description={text} trailing={trailing} />
              })}
            </ListGroup>
          )}

          {!own && supplierCosts.length > 0 && (
            <ListGroup title="Factures fournisseurs" description="Seule la part HT de ce chantier est comptée dans ses coûts.">
              {supplierCosts.map((cost, index) => {
                const sourceDescription = cost.sourceAvailable
                  ? 'Ouvrir la pièce d’origine'
                  : cost.sourceExists === true
                  ? 'Pièce disponible - accès réservé'
                  : cost.sourceExists === false
                  ? 'Pièce non fournie'
                  : 'Disponibilité de la pièce non vérifiée'
                const row = {
                  title: cost.label || `Facture ${cost.invoiceNumber}`,
                  description: [catLabel(cost.category), cost.supplierName, cost.invoiceNumber, sourceDescription].filter(Boolean).join(' - '),
                  trailing: <span className={styles.amount}>{fmtMoney(cost.amountHt, 2)}</span>,
                }
                const key = `${cost.invoiceId}-${index}`
                return cost.sourceAvailable
                  ? <ListRow key={key} {...row} href={`/api/received-invoices/${cost.invoiceId}/source`} target="_blank" rel="noreferrer" />
                  : <ListRow key={key} {...row} />
              })}
            </ListGroup>
          )}
        </>
      )}

      {r.canCreateExpenses && (
        <input
          ref={scanInputRef}
          className={fiche.fileInput}
          type="file"
          accept="image/*,application/pdf"
          capture="environment"
          tabIndex={-1}
          aria-label="Scanner un ticket"
          onChange={e => {
            const file = e.target.files?.[0]
            if (file) r.handleScan(file)
            e.target.value = ''
          }}
        />
      )}

      {r.expenseSheet && (
        <ExpenseSheet
          chantierId={c.id}
          expense={r.expenseSheet.expense}
          override={r.expenseSheet.override}
          today={r.today}
          orgSector={r.orgSector ?? null}
          materials={r.materials}
          canDelete={r.canDeleteExpenses}
          onDelete={setDeleting}
          onViewReceipt={r.handleViewReceipt}
          onSaved={r.handleExpenseSaved}
          onClose={() => r.setExpenseSheet(null)}
        />
      )}
      {invoice && <InvoiceSheet q={r} invoice={invoice} onClose={() => setInvoice(null)} />}
      {linking && <LinkInvoiceSheet q={r} onClose={() => setLinking(false)} />}
      <RateSheet q={r} />
      <MarginSheet q={r} />
      <ReceiptSheet q={r} />
      <AlertDialog
        open={deleting !== null}
        onOpenChange={o => { if (!o) setDeleting(null) }}
        title="Supprimer cette dépense ?"
        description="Elle sera retirée des coûts du chantier."
        confirmLabel="Supprimer"
        onConfirm={() => { if (deleting) r.handleDelete(deleting.id); setDeleting(null) }}
      />
    </>
  )
}
