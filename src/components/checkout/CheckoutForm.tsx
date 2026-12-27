'use client'

import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { loadStripe } from '@stripe/stripe-js/pure'
import type { Appearance, StripeCheckoutLoadActionsSuccess, StripeCheckoutSession, StripeExpressCheckoutElementConfirmEvent } from '@stripe/stripe-js'
import { ArrowRight, CreditCard, LoaderCircle, LockKeyhole } from 'lucide-react'
import { ATELIER_SALES_TERMS_URL } from '@/lib/pricing'
import { ATELIER_TERMS_VERSION, checkoutReturnPath, elementsSession, type CheckoutStart, type ElementsSession } from '@/lib/stripe-elements'
import styles from './Checkout.module.css'

type Kind = 'setup' | 'subscription'
const amounts = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', minimumFractionDigits: 0 })
// Leave submit disabled until React can intercept the form and request the session.
const noSubscription = () => () => {}
const appearance: Appearance = {
  theme: 'stripe',
  variables: {
    colorPrimary: '#8b470e', colorBackground: '#fffcf6', colorText: '#2b1d13', colorDanger: '#9a3521',
    borderRadius: '12px', fontFamily: 'system-ui, sans-serif', fontSizeBase: '16px', spacingUnit: '4px',
  },
  rules: {
    // The ring only fades: same geometry at rest, so it stays calm with reduced motion.
    '.Input': { borderColor: '#a69887', boxShadow: '0 0 0 2px rgba(139, 71, 14, 0)', transition: 'border-color 160ms ease, box-shadow 160ms ease' },
    '.Input:hover': { borderColor: '#8a7461' },
    '.Input--invalid': { borderColor: '#9a3521', boxShadow: '0 0 0 1px #9a3521' },
    '.Input:focus': { borderColor: '#8b470e', boxShadow: '0 0 0 2px #8b470e' },
    '.Label': { fontSize: '13px', fontWeight: '600' },
  },
}

async function openSetupCheckout(terms: string): Promise<CheckoutStart> {
  const response = await fetch('/api/stripe/setup-checkout-session', {
    method: 'POST', body: new URLSearchParams({ terms }), redirect: 'error', signal: AbortSignal.timeout(35_000),
  })
  if (!response.ok) throw new Error('Checkout unavailable')
  return response.json()
}

export function CheckoutForm({ kind, amount, checkoutAction }: {
  kind: Kind; amount: number; checkoutAction?: (terms: string) => Promise<CheckoutStart>;
}) {
  const inFlight = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const [session, setSession] = useState<ElementsSession>()
  const interactive = useSyncExternalStore(noSubscription, () => true, () => false)

  useEffect(() => {
    // A client-side navigation keeps the previous document's CSP. Enter
    // checkout as a fresh document before mounting provider frames.
    if (document.documentElement.dataset.atelierBilling !== 'checkout') window.location.reload()
  }, [])
  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError(undefined)
    try {
      const result = await (checkoutAction ?? openSetupCheckout)(ATELIER_TERMS_VERSION)
      if ('checkout' in result) {
        const parsed = elementsSession.safeParse(result.checkout)
        if (!parsed.success) throw new Error('Invalid checkout')
        setSession(parsed.data)
      } else if ('next' in result) {
        const url = new URL(result.next, window.location.origin)
        if (url.origin !== window.location.origin || !result.next.startsWith('/')) throw new Error('Invalid destination')
        if (url.pathname === '/cle-en-main/commande' && ['unavailable', 'temporary-error', 'rate-limited'].includes(url.searchParams.get('state') ?? '')) {
          setError(url.searchParams.get('state') === 'rate-limited'
            ? 'Patientez quelques minutes avant de réessayer.'
            : 'Le formulaire Stripe est momentanément indisponible.')
        } else {
          window.location.assign(url)
        }
      } else {
        setError(result.error)
      }
    } catch {
      setError('Le formulaire ne s’est pas ouvert. Réessayez.')
    } finally {
      setPending(false)
      inFlight.current = false
    }
  }

  if (session) return <StripeFields kind={kind} amount={amount} session={session} restart={() => setSession(undefined)} />
  return (
    <form className={styles.paymentForm} method="post" onSubmit={prepare} aria-busy={pending}>
      {error && <p className={styles.notice} role="alert">{error}</p>}
      <label className={styles.consent}>
        <input type="checkbox" required name="terms" value={ATELIER_TERMS_VERSION} />
        <span>J’accepte les <a href={ATELIER_SALES_TERMS_URL} target="_blank" rel="noreferrer" aria-label="Conditions de vente (nouvel onglet)">conditions de vente</a>.</span>
      </label>
      <button className={styles.pay} disabled={!interactive || pending} type="submit">
        {pending ? 'Un instant' : error ? 'Réessayer' : 'Continuer'}
        {pending ? <LoaderCircle className={styles.spinner} aria-hidden="true" size={17} /> : <ArrowRight aria-hidden="true" size={17} />}
      </button>
      <p className={styles.processNote} role="status">{pending ? 'Ouverture du paiement.' : 'Aucun débit à cette étape.'}</p>
      <noscript>Activez JavaScript pour payer.</noscript>
    </form>
  )
}

function StripeFields({ session, kind, amount, restart }: { session: ElementsSession; kind: Kind; amount: number; restart: () => void }) {
  const paymentMount = useRef<HTMLDivElement>(null)
  const paymentHeading = useRef<HTMLHeadingElement>(null)
  const walletMount = useRef<HTMLDivElement>(null)
  const addressMount = useRef<HTMLDivElement>(null)
  const taxIdMount = useRef<HTMLDivElement>(null)
  const contactMount = useRef<HTMLDivElement>(null)
  const confirmCheckout = useRef<(event?: StripeExpressCheckoutElementConfirmEvent) => Promise<void>>(null)
  const confirming = useRef(false)
  const [frameReady, setFrameReady] = useState(false)
  const [wallet, setWallet] = useState(false)
  const [needsContact, setNeedsContact] = useState(false)
  const [pending, setPending] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [uncertain, setUncertain] = useState(false)
  const [price, setPrice] = useState<string>()
  const [error, setError] = useState<string>()
  const returnPath = checkoutReturnPath(kind, session.sessionId)
  const ready = frameReady && Boolean(price) && !unavailable

  useEffect(() => { paymentHeading.current?.focus({ preventScroll: true }) }, [])

  useEffect(() => {
    let mounted = true
    const elements: { destroy(): void }[] = []
    let iframeReady = false
    let billingReady = kind !== 'setup'
    let sdkReady = false
    const timeout = window.setTimeout(loadFailed, 18_000)
    function updateReady() {
      if (!mounted || !iframeReady || !billingReady || !sdkReady) return
      window.clearTimeout(timeout)
      setFrameReady(true)
    }
    function loadFailed() {
      if (!mounted) return
      setUnavailable(true)
      setError('Champs indisponibles. Vérifiez votre connexion, puis rechargez.')
    }
    function amountOf(snapshot: StripeCheckoutSession) {
      // Stripe requires rendering the actual Session total, even for a fixed catalogue.
      const minor = snapshot.total.total.minorUnitsAmount
      const currency = snapshot.currency.toLowerCase()
      const divisor = snapshot.minorUnitsAmountDivisor
      return currency === 'eur' && divisor === 100 && minor === amount * divisor ? amounts.format(minor / divisor) : null
    }
    function update(snapshot: StripeCheckoutSession) {
      if (!mounted) return
      const display = amountOf(snapshot)
      if (!display || snapshot.id !== session.sessionId) {
        setUnavailable(true)
        setError('Le total ne correspond pas à l’offre choisie. Paiement bloqué.')
      } else if (!confirming.current && snapshot.status.type === 'expired') {
        setUnavailable(true)
        setError('Session expirée. Rechargez pour reprendre.')
      } else {
        setPrice(display)
      }
    }
    async function confirm(active: StripeCheckoutLoadActionsSuccess, event?: StripeExpressCheckoutElementConfirmEvent) {
      const current = active.getSession()
      if (!mounted || confirming.current || current.id !== session.sessionId
        || current.status.type !== 'open' || !amountOf(current)) {
        event?.paymentFailed()
        return
      }
      confirming.current = true
      setPending(true)
      setError(undefined)
      try {
        const result = await active.confirm({ redirect: 'if_required', ...(event ? { expressCheckoutConfirmEvent: event } : {}) })
        if (!mounted) return
        if (result.type === 'success') {
          window.location.assign(returnPath)
          return
        }
        event?.paymentFailed({ reason: 'fail' })
        setError(result.error.message)
      } catch {
        event?.paymentFailed({ reason: 'fail' })
        if (mounted) setUncertain(true)
      }
      if (mounted) setPending(false)
      confirming.current = false
    }
    async function mount() {
      const stripe = await loadStripe(session.publishableKey, { locale: 'fr' })
      if (!mounted || !paymentMount.current) return
      if (!stripe) return loadFailed()
      const checkout = stripe.initCheckoutElementsSdk({
        clientSecret: session.clientSecret, elementsOptions: { appearance }, adaptivePricing: { allowed: false },
      })
      checkout.on('change', update)
      const payment = checkout.createPaymentElement({ layout: 'tabs', wallets: { applePay: 'never', googlePay: 'never', link: 'never' } })
      elements.push(payment)
      payment.on('ready', () => { iframeReady = true; updateReady() })
      payment.on('loaderror', loadFailed)
      payment.mount(paymentMount.current)
      if (kind === 'setup' && addressMount.current) {
        const address = checkout.createBillingAddressElement()
        elements.push(address)
        address.on('ready', () => { billingReady = true; updateReady() })
        address.on('loaderror', loadFailed)
        address.mount(addressMount.current)
        if (taxIdMount.current) {
          // Optional business tax ID: some accounts do not yet have the Element.
          try {
            const taxId = checkout.createTaxIdElement()
            elements.push(taxId)
            taxId.mount(taxIdMount.current)
          } catch { /* Billing address and card remain required. */ }
        }
      }
      const loaded = await checkout.loadActions()
      if (!mounted) return
      if (loaded.type === 'error') return loadFailed()
      const active = loaded.actions
      const snapshot = active.getSession()
      if (snapshot.status.type === 'complete') {
        window.location.replace(returnPath)
        return
      }
      confirmCheckout.current = event => confirm(active, event)
      sdkReady = true
      updateReady()
      update(snapshot)
      if (!snapshot.email && contactMount.current) {
        const contact = checkout.createContactDetailsElement()
        elements.push(contact)
        contact.on('loaderror', loadFailed)
        contact.mount(contactMount.current)
        setNeedsContact(true)
      }
      if (walletMount.current) {
        try {
          const walletElement = checkout.createExpressCheckoutElement({
            buttonHeight: 52, buttonType: { applePay: kind === 'subscription' ? 'subscribe' : 'plain', googlePay: kind === 'subscription' ? 'subscribe' : 'plain' },
            layout: { maxColumns: 1, maxRows: 2, overflow: 'never' },
            buttonTheme: { applePay: 'black', googlePay: 'black' },
            paymentMethodOrder: ['applePay', 'googlePay'],
            paymentMethods: { applePay: 'auto', googlePay: 'auto', link: 'never', paypal: 'never', klarna: 'never', amazonPay: 'never' },
          })
          elements.push(walletElement)
          walletElement.on('ready', ({ availablePaymentMethods }) => {
            if (mounted) setWallet(Boolean(availablePaymentMethods?.applePay || availablePaymentMethods?.googlePay))
          })
          walletElement.on('cancel', () => { if (mounted) setError('Paiement express interrompu. Réessayez ou choisissez un autre moyen de paiement.') })
          walletElement.on('confirm', event => { void confirm(active, event) })
          walletElement.on('loaderror', () => { if (mounted) setWallet(false) })
          walletElement.mount(walletMount.current)
        } catch { setWallet(false) }
      }
    }
    void mount().catch(loadFailed)
    return () => {
      mounted = false
      window.clearTimeout(timeout)
      confirmCheckout.current = null
      for (const element of elements) element.destroy()
    }
  }, [amount, kind, returnPath, session])

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (ready && !uncertain) void confirmCheckout.current?.()
  }

  return (
    <form className={`${styles.paymentForm} ${styles.cardStep}`} onSubmit={submit} aria-busy={pending || (!ready && !unavailable)}>
      <div className={styles.wallet} data-available={wallet && !unavailable && !uncertain} inert={!wallet || pending || unavailable || uncertain}>
        <div ref={walletMount} />
        <p className={styles.separator}>ou</p>
      </div>
      <div className={styles.cardHead}>
        <h2 className={styles.sectionTitle} ref={paymentHeading} tabIndex={-1}><CreditCard aria-hidden="true" size={19} /> Moyen de paiement</h2>
        <p className={styles.status} role="status">{!ready && !unavailable && 'Chargement'}</p>
      </div>
      {error && <p className={styles.notice} role="alert">{error}</p>}
      <fieldset className={styles.stripeFields} disabled={pending || unavailable || uncertain} inert={pending || unavailable || uncertain}>
        <div ref={paymentMount} />
        <div ref={contactMount} className={styles.contact} data-active={needsContact} />
        {kind === 'setup' && <div className={styles.billing}>
          <h3 hidden={!ready}>Adresse de facturation</h3>
          <div ref={addressMount} />
          <div ref={taxIdMount} />
        </div>}
      </fieldset>
      {uncertain ? <>
        <p className={styles.notice} role="alert">La confirmation n’est pas revenue. Vérifiez le paiement avant de réessayer.</p>
        <a className={styles.pay} href={returnPath}>Vérifier mon paiement</a>
      </> : unavailable ? (
        <button className={styles.pay} type="button" onClick={restart}>Recharger</button>
      ) : <button className={styles.pay} type="submit" disabled={!ready || pending}>
        {pending ? 'Confirmation en cours' : !price ? 'Chargement' : kind === 'setup' ? `Payer ${price}` : `S’abonner · ${price} / mois`}
        {pending ? <LoaderCircle className={styles.spinner} aria-hidden="true" size={17} /> : <LockKeyhole aria-hidden="true" size={16} />}
      </button>}
    </form>
  )
}
