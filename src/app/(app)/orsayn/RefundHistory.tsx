import { getOperatorUser } from '@/lib/operator-auth'
import { createOperatorAdminClient } from '@/lib/supabase/operator'

const status: Record<string,string> = { pending: 'En cours', requires_action: 'Action requise', succeeded: 'Remboursé', failed: 'Échec', canceled: 'Annulé' }
const euros = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' })
const date = new Intl.DateTimeFormat('fr-FR', { dateStyle:'medium', timeZone:'Europe/Paris' })
const unavailable = <p role="status" className="text-sm text-secondary">Historique des remboursements indisponible.</p>

export async function RefundHistory({ source, organization }: { source: string; organization: string | null }) {
  if (!organization || !await getOperatorUser()) return null
  const key = process.env.STRIPE_SECRET_KEY?.trim()
  if (!key || !/^sk_(live|test)_/.test(key)) return unavailable
  const live = key.startsWith('sk_live_')
  const db = createOperatorAdminClient()
  const payments = await db.from('operator_stripe_refund_payments')
    .select('stripe_charge_id, stripe_payment_intent_id, payment_kind, captured_amount_cents, refunded_amount_cents, review_required, operator_stripe_refunds(stripe_refund_id, status, amount_cents, stripe_created_at)')
    .eq('source_instance', source).eq('organization_id', organization).eq('livemode', live)
    .eq('operator_stripe_refunds.source_instance', source).eq('operator_stripe_refunds.organization_id', organization)
    .order('updated_at', { ascending:false })
    .order('stripe_created_at', { referencedTable:'operator_stripe_refunds', ascending:false })
  if (payments.error) return unavailable
  if (!payments.data.length) return null
  return <section aria-label="Remboursements" className="space-y-3 rounded-2xl border border-default p-5">
    <h2 className="font-semibold">Remboursements{live ? '' : ' · test'}</h2>
    {payments.data.map(p => <div key={p.stripe_charge_id} className="space-y-2 border-t border-default pt-3 text-sm">
      <div className="flex flex-wrap justify-between gap-2">
        <a className="underline underline-offset-4" href={'https://dashboard.stripe.com/' + (live ? '' : 'test/') + 'payments/' + encodeURIComponent(p.stripe_payment_intent_id)} target="_blank" rel="noopener noreferrer">
          {p.payment_kind === 'subscription' ? 'Abonnement' : 'Atelier clé en main'} · Ouvrir dans Stripe</a>
        <strong>{euros.format(p.refunded_amount_cents/100)} sur {euros.format(p.captured_amount_cents/100)}</strong>
      </div>
      {p.review_required && <p className="font-medium">Paiement intégralement remboursé. Vérifie les accès : ils n’ont pas été modifiés.</p>}
      {p.operator_stripe_refunds.map(r => <div className="flex flex-wrap justify-between gap-2 text-secondary" key={r.stripe_refund_id}>
        <span>{date.format(new Date(r.stripe_created_at))} · {status[r.status]}</span><span>{euros.format(r.amount_cents/100)}</span>
      </div>)}
    </div>)}
  </section>
}
