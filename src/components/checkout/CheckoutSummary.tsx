import type { ReactNode } from 'react'
import { ArrowUpRight, Check, ChevronDown, LockKeyhole, X } from 'lucide-react'
import { APP_SIGNATURE, BRAND_ASSETS } from '@/lib/brand'
import { ATELIER_PRICING, SELLABLE_PLANS, subscriptionCheckoutPath, type SellablePlanId } from '@/lib/pricing'
import styles from './Checkout.module.css'

type Props = {
  title: string
  description: string
  amount: number
  cadence: string
  kind: 'setup' | 'subscription'
  selected?: SellablePlanId
  items: readonly string[]
  account?: string | null
  back: { href: string; label: string }
  terms: string
  notice?: string | null
  children?: ReactNode
}

export function CheckoutSummary({ title, description, amount, cadence, kind, selected, items, account, back, terms, notice, children }: Props) {
  const price = `${amount.toLocaleString('fr-FR')}\u00a0€`
  return (
    <main className={styles.page} aria-labelledby="checkout-title">
      <div className={styles.backdrop} aria-hidden="true">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={BRAND_ASSETS.wordmark.light} alt="" width={142} height={22} />
        <span>Atelier</span>
      </div>
      <div className={styles.sheet}>
        <div className={styles.handle} aria-hidden="true" />
        <header className={styles.ticket}>
          <div className={styles.ticketBar}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className={styles.wordmark} src={BRAND_ASSETS.wordmark.dark} alt={APP_SIGNATURE} width={142} height={22} />
            <a className={styles.close} href={back.href} aria-label={back.label} title={back.label}><X size={19} aria-hidden="true" /></a>
          </div>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className={styles.key} src="/brand/atelier/checkout-key.svg" alt="" width={170} height={104} />
          <div className={styles.ticketTotal} key={selected ?? kind}>
            <h1 id="checkout-title">{title}</h1>
            <p className={styles.total}><strong>{price}</strong><span>{cadence}</span></p>
          </div>
        </header>
        <div className={styles.body}>
          {selected ? (
            <nav className={styles.segments} aria-label="Formules Atelier">
              {SELLABLE_PLANS.map(({ id, label, amountEur }) => (
                <a key={id} href={subscriptionCheckoutPath(id)} aria-current={selected === id ? 'page' : undefined}>
                  {selected === id && <Check size={14} aria-hidden="true" />}
                  {label}<span>{amountEur} €</span>
                </a>
              ))}
            </nav>
          ) : (
            <p className={styles.settlement}><Check size={15} aria-hidden="true" /> Sans abonnement Atelier</p>
          )}
          {account && <dl className={styles.account}><dt>{kind === 'setup' ? 'Email de facturation' : 'Espace Atelier'}</dt><dd>{account}</dd></dl>}
          <details className={styles.details}>
            <summary>Détails <ChevronDown size={16} aria-hidden="true" /></summary>
            <p>{description}</p>
            <ul>{items.map(item => <li key={item}>{item}</li>)}</ul>
          </details>
          <p className={styles.terms}>{terms}</p>
          {notice && <p className={styles.notice} role="status">{notice}</p>}
          {children}
          <footer className={styles.footer}>
            <div><LockKeyhole size={13} aria-hidden="true" /> Sécurisé par Stripe</div>
            <a href="mailto:contact@orsayn.fr">Aide<ArrowUpRight size={13} aria-hidden="true" /></a>
          </footer>
        </div>
      </div>
    </main>
  )
}
