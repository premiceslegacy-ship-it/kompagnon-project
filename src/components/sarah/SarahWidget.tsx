'use client'

import React, {
  useState, useRef, useEffect, useCallback, createContext, useContext,
} from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  Send, Mic, MicOff, X,
  AlertCircle, CheckCircle2, ExternalLink, Zap, PhoneOff,
  Paperclip, FileText, ImageIcon, AudioLines, Loader2, ArrowUp,
} from 'lucide-react'
import type { NotificationsSummary } from '@/lib/data/queries/notifications'
import { useSarahVoice } from './useSarahVoice'
import type { VoiceLiveState, VoiceLiveError } from './useSarahVoice'
import { RevealText, SarahHero, SarahOrb, ThinkingBlock } from './SarahCockpit'
import { Button } from '@/components/ui/Button'
import { StatusPill } from '@/components/ui/StatusPill'
import { SarahLegacyChrome } from './SarahLegacyChrome'
import { SarahSheet } from './SarahSheet'
import styles from './SarahWidget.module.css'
import { getSarahErrorContent, type SarahErrorCode } from './errorCopy'
const UPGRADE_URL = process.env.NEXT_PUBLIC_STRIPE_UPGRADE_URL ?? 'https://orsayn.fr/tarifs'

// ─── Context ──────────────────────────────────────────────────────────────────

type SarahCtxValue = { open: () => void; close: () => void; isOpen: boolean }
const SarahCtx = createContext<SarahCtxValue>({ open: () => {}, close: () => {}, isOpen: false })
export function useSarah() { return useContext(SarahCtx) }

// ─── Types ────────────────────────────────────────────────────────────────────

type Role = 'user' | 'sarah'

type ActionProposal = {
  proposalId?: string
  type: string
  label: string
  description: string
  risk: 'low' | 'medium' | 'high'
  confirmed?: boolean
  executionStatus?: 'executing' | 'failed' | 'uncertain'
  dismissing?: boolean
  autoExecuted?: boolean
  deepLink?: string | null
  payload?: Record<string, unknown>
}

type Message = {
  id: string
  role: Role
  content: string
  timestamp: Date
  action?: ActionProposal
  errorCode?: SarahErrorCode
  deliveryStatus?: 'sending' | 'sent' | 'failed' | 'uncertain'
}


type PageContext = {
  label: string
  context: {
    type: string
    id?: string
    title?: string
    name?: string
    clientName?: string
    reference?: string
    [key: string]: unknown
  } | null
}

type SarahAlerts = Partial<NotificationsSummary> & { total?: number }

// Pièce jointe en attente d'envoi dans le chat (image ou PDF, max ~6 Mo)
type PendingAttachment = { name: string; mimeType: string; dataUrl: string }

const ATTACHMENT_ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,application/pdf'
const ATTACHMENT_MAX_BYTES = 6 * 1024 * 1024

type PersistedSarahAction = {
  id: string
  type: string
  risk: 'low' | 'medium' | 'high'
  title: string
  description: string
  payload: Record<string, unknown>
  deep_link: string | null
  created_at: string
}

const ALERTS_SEEN_KEY = 'sarah_alerts_seen_signature'
const VOICE_HINT_KEY = 'sarah_voice_hint_dismissed'

function isClient() { return typeof window !== 'undefined' }
// ─── Greeting ─────────────────────────────────────────────────────────────────

function firstName(full: string | null) { return full?.split(' ')[0] ?? null }

function plural(count: number, singular: string, pluralLabel = `${singular}s`): string {
  return `${count} ${count > 1 ? pluralLabel : singular}`
}

function fmtCurrency(value: number | string | null | undefined): string | null {
  if (value == null) return null
  const n = typeof value === 'string' ? Number(value) : value
  if (!Number.isFinite(n)) return null
  return new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(n)
}

function buildAlertLines(alerts: SarahAlerts | null | undefined): string[] {
  if (!alerts) return []
  if (alerts.sarahAlertLines?.length) return alerts.sarahAlertLines
  const lines: string[] = []

  if ((alerts.overdueInvoices ?? 0) > 0) lines.push(`${plural(alerts.overdueInvoices ?? 0, 'facture')} en retard de paiement.`)
  if ((alerts.invoiceFollowups ?? 0) > 0) lines.push(`${plural(alerts.invoiceFollowups ?? 0, 'facture')} sans échéance à relancer.`)
  if ((alerts.pendingQuotes ?? 0) > 0) lines.push(`${plural(alerts.pendingQuotes ?? 0, 'devis')} à relancer.`)
  if ((alerts.pendingRecurring ?? 0) > 0) lines.push(`${plural(alerts.pendingRecurring ?? 0, 'facture récurrente')} à confirmer.`)
  if ((alerts.recurringReady ?? 0) > 0) lines.push(`${plural(alerts.recurringReady ?? 0, 'facture récurrente')} prête à préparer.`)
  if ((alerts.chantierPeriodDrafts ?? 0) > 0) lines.push(`${plural(alerts.chantierPeriodDrafts ?? 0, 'facture de chantier')} à valider.`)
  if ((alerts.recentAutoReminders ?? 0) > 0) lines.push(`${plural(alerts.recentAutoReminders ?? 0, 'relance automatique')} envoyée récemment.`)
  if ((alerts.dueTasks ?? 0) > 0) lines.push(`${plural(alerts.dueTasks ?? 0, 'tâche chantier')} à échéance.`)
  if ((alerts.planningToday ?? 0) > 0) lines.push(`${plural(alerts.planningToday ?? 0, 'créneau planning', 'créneaux planning')} ${(alerts.planningToday ?? 0) > 1 ? 'prévus' : 'prévu'} aujourd’hui.`)
  if ((alerts.missingPointages ?? 0) > 0) lines.push(`${plural(alerts.missingPointages ?? 0, 'pointage')} à vérifier.`)
  if ((alerts.completedTasks ?? 0) > 0) lines.push(`${plural(alerts.completedTasks ?? 0, 'tâche chantier')} terminée récemment.`)
  if ((alerts.newRequests ?? 0) > 0) lines.push(`${plural(alerts.newRequests ?? 0, 'demande', 'demandes')} de devis à traiter.`)
  if ((alerts.chantiersAtRisk ?? 0) > 0) lines.push(`${plural(alerts.chantiersAtRisk ?? 0, 'chantier')} en alerte budget.`)
  if ((alerts.maintenanceDue ?? 0) > 0) lines.push(`${plural(alerts.maintenanceDue ?? 0, 'intervention maintenance')} à réaliser.`)
  if ((alerts.maintenanceBillingPending ?? 0) > 0) lines.push(`${plural(alerts.maintenanceBillingPending ?? 0, 'intervention maintenance')} à facturer.`)
  if (alerts.dailyBriefPending) lines.push('Le brief du jour est disponible.')

  return lines
}

function buildAlertSignature(alerts: SarahAlerts | null | undefined, fallbackCount: number): string {
  if (!alerts) return `count:${fallbackCount}`
  return [
    alerts.total ?? fallbackCount,
    alerts.overdueInvoices ?? 0,
    alerts.invoiceFollowups ?? 0,
    alerts.pendingQuotes ?? 0,
    alerts.pendingRecurring ?? 0,
    alerts.recurringReady ?? 0,
    alerts.chantierPeriodDrafts ?? 0,
    alerts.recentAutoReminders ?? 0,
    alerts.dueTasks ?? 0,
    alerts.planningToday ?? 0,
    alerts.missingPointages ?? 0,
    alerts.completedTasks ?? 0,
    alerts.newRequests ?? 0,
    alerts.chantiersAtRisk ?? 0,
    alerts.maintenanceDue ?? 0,
    alerts.maintenanceBillingPending ?? 0,
    alerts.dailyBriefPending ? 1 : 0,
    ...(alerts.sarahAlertLines ?? []),
  ].join(':')
}

function actionFromPersisted(row: PersistedSarahAction): ActionProposal {
  return {
    proposalId: row.id,
    type: row.type,
    label: row.title,
    description: row.description,
    risk: row.risk,
    deepLink: row.deep_link,
    payload: {
      ...(row.payload ?? {}),
      deep_link: row.deep_link,
    },
  }
}

function hasSarahUiPermission(permissionKeys: readonly string[], key: string): boolean {
  return permissionKeys.includes('*') || permissionKeys.includes(key)
}

function buildGreeting(
  ctx: PageContext,
  userName: string | null,
  alertCount: number,
  alerts: SarahAlerts | null | undefined,
  permissionKeys: readonly string[],
): string {
  const can = (key: string) => hasSarahUiPermission(permissionKeys, key)
  const prenom = firstName(userName)
  const salut = prenom ? `Bonjour ${prenom}.` : 'Bonjour.'

  if (!ctx.context) {
    const alertLines = can('dashboard.view') ? buildAlertLines(alerts) : []
    if (alertCount > 0 && can('dashboard.view')) {
      const details = alertLines.length
        ? `${alertLines.length === 1 ? 'Un point' : `${alertLines.length} points`} à régler aujourd’hui :\n\n${alertLines.map(line => `- ${line}`).join('\n')}`
        : 'Ton brief du jour est disponible.'
      return `${salut}\n\n${details}`
    }

    const subjects = [
      can('quotes.view') ? 'devis' : null,
      can('invoices.view') ? 'factures' : null,
      can('chantiers.view') ? 'chantiers' : null,
    ].filter((subject): subject is string => subject !== null)
    const nextStep = subjects.length
      ? `${subjects.join(', ').replace(/^./, letter => letter.toUpperCase())} : tu demandes, je prépare.`
      : 'Décris le travail à préparer, je m’en occupe.'
    return `${salut}\n\n${nextStep}`
  }

  const { type, title, name, clientName, reference, status, totalTtc } = ctx.context
  if (type === 'chantier') {
    if (!can('chantiers.view')) {
      return `${salut} Tu es sur une fiche chantier.\n\nDis-moi ce que tu cherches.`
    }
    const who = clientName ? `, client ${clientName}` : ''
    const areas = [
      can('chantiers.view_tasks') ? 'les tâches' : null,
      can('chantiers.planning') ? 'le planning' : null,
      can('chantiers.pointage') ? 'tes heures' : null,
      can('chantiers.profitability.view') || can('chantiers.expenses.view') ? 'le budget' : null,
    ].filter((area): area is string => area !== null)
    const guidance = areas.length ? `Je peux faire le point sur ${areas.join(', ')}.` : 'Pose une question sur cette fiche.'
    return `${salut} Chantier ${title ?? 'en cours'}${who}.\n\n${guidance}`
  }
  if (type === 'client') {
    if (!can('clients.view')) {
      return `${salut} Tu es sur une fiche client.\n\nDis-moi ce que tu cherches.`
    }
    const areas = [
      can('quotes.view') ? 'ses devis' : null,
      can('invoices.view') ? 'ses factures' : null,
      can('chantiers.view') ? 'ses chantiers' : null,
    ].filter((area): area is string => area !== null)
    const guidance = areas.length ? `Je peux retrouver ${areas.join(', ')}.` : 'Pose une question sur cette fiche.'
    return `${salut} Fiche client : ${name ?? 'client'}.\n\n${guidance}`
  }
  if (type === 'quote') {
    if (!can('quotes.view')) {
      const canPrepare = can('quotes.create') || can('quotes.edit')
      return `${salut} Tu es dans l’éditeur de devis.\n\n${canPrepare ? 'Je peux t’aider à préparer les lignes du devis.' : 'Décris le travail à préparer.'}`
    }
    const amount = fmtCurrency(typeof totalTtc === 'string' || typeof totalTtc === 'number' ? totalTtc : null)
    if (!reference && !clientName && !status && !amount) {
      const guidance = can('quotes.edit') ? 'Je peux analyser les lignes ou préparer une modification.' : 'Je peux analyser les lignes de ce devis.'
      return `${salut} Tu es dans l’éditeur de devis.\n\n${guidance}`
    }
    const total = amount ? `, ${amount}` : ''
    const guidance = can('quotes.edit') ? 'Je peux analyser les lignes ou préparer une modification.' : 'Je peux analyser les lignes de ce devis.'
    return `${salut} Devis ${reference ?? 'en cours'}${clientName ? ` pour ${clientName}` : ''}${total}.\n\n${guidance}`
  }
  if (type === 'invoice') {
    if (!can('invoices.view')) {
      const canPrepare = can('invoices.create') || can('invoices.edit')
      return `${salut} Tu es dans l’éditeur de facture.\n\n${canPrepare ? 'Je peux t’aider à préparer la facture.' : 'Décris le travail à préparer.'}`
    }
    const amount = fmtCurrency(typeof totalTtc === 'string' || typeof totalTtc === 'number' ? totalTtc : null)
    if (!reference && !clientName && !status && !amount) {
      const guidance = can('invoices.record_payment') ? 'Je peux vérifier les montants, les paiements reçus ou l’échéance.' : 'Je peux vérifier les montants et l’échéance.'
      return `${salut} Tu es dans l’éditeur de facture.\n\n${guidance}`
    }
    const total = amount ? `, ${amount}` : ''
    const guidance = can('invoices.record_payment') ? 'Je peux vérifier les paiements reçus ou l’échéance.' : 'Je peux vérifier les montants et l’échéance.'
    return `${salut} Facture ${reference ?? 'en cours'}${clientName ? ` pour ${clientName}` : ''}${total}.\n\n${guidance}`
  }
  return `${salut}\n\nPose une question ou dis-moi ce que tu veux préparer.`
}

type SarahSuggestion = { label: string; prompt: string; hint?: string; dictate?: boolean }

/** Le bouton mis en avant : les travaux dits ou écrits, Sarah prépare le devis. Rien n'est créé sans confirmation. */
function dictatedQuoteSuggestion(can: (key: string) => boolean): SarahSuggestion[] {
  return can('quotes.create')
    ? [{ label: 'Dicter un devis', hint: 'Dis les travaux, Sarah prépare les lignes', prompt: 'Prépare un devis : ', dictate: true }]
    : []
}

/** L'accueil se lit en titre : la salutation devient le titre, le reste une phrase et une liste. */
function splitGreeting(content: string): { lead: string; brief: string[] } {
  const body = content.replace(/^Bonjour[^.]*\.\s*/, '')
  const lines = body.split('\n').map(line => line.trim()).filter(Boolean)
  return {
    lead: lines.filter(line => !line.startsWith('- ')).join(' '),
    brief: lines.filter(line => line.startsWith('- ')).map(line => line.slice(2)),
  }
}

export function getSarahSuggestions(pageCtx: PageContext, permissionKeys: readonly string[]): SarahSuggestion[] {
  const can = (key: string) => hasSarahUiPermission(permissionKeys, key)
  switch (pageCtx.context?.type) {
    case 'chantier':
      return [
        ...dictatedQuoteSuggestion(can),
        ...(can('chantiers.view_tasks')
          ? [{ label: 'Tâches à suivre', prompt: 'Quelles tâches restent à faire sur ce chantier ?' }]
          : []),
        ...(can('chantiers.manage_pointages')
          ? [{ label: 'Pointer l’équipe', prompt: 'Saisis les heures de l’équipe sur ce chantier.' }]
          : []),
        ...(can('invoices.create_situation')
          ? [{ label: 'Facturer l’avancement', prompt: 'Prépare une situation de travaux pour ce chantier.' }]
          : []),
        ...(can('chantiers.profitability.view') || can('chantiers.expenses.view')
          ? [{ label: 'Point budget', prompt: 'Où en est le budget de ce chantier ?' }]
          : []),
      ]
    case 'quote': {
      if (!can('quotes.view')) return []
      // « accepté » : libellé français renvoyé par /api/sarah/page-context.
      const accepted = pageCtx.context.status === 'accepté'
      return [
        ...(accepted && can('invoices.create')
          ? [{ label: 'Facturer l’acompte', prompt: 'Prépare la facture d’acompte de ce devis.' }]
          : []),
        ...(accepted && can('invoices.create_solde')
          ? [{ label: 'Facturer le solde', prompt: 'Prépare la facture de solde de ce devis.' }]
          : []),
        ...(accepted && can('chantiers.create')
          ? [{ label: 'Ouvrir le chantier', prompt: 'Crée le chantier à partir de ce devis.' }]
          : []),
        ...(pageCtx.context.status === 'brouillon' && can('quotes.edit')
          ? [{ label: 'Changer une ligne', hint: 'Prix, quantité, ajout ou retrait', prompt: 'Sur ce devis, change la ligne : ', dictate: true }]
          : []),
        { label: 'Vérifier les lignes', prompt: 'Analyse les lignes de ce devis et signale les points à vérifier.' },
      ]
    }
    case 'invoice':
      return can('invoices.view')
        ? [
            { label: 'Échéance', prompt: 'Quelle est l’échéance de cette facture ?' },
            { label: 'Reste à encaisser', prompt: 'Quels paiements restent à recevoir pour cette facture ?' },
            ...(can('invoices.create_credit') && ['envoyée', 'payée', 'partiellement payée', 'en retard'].includes(String(pageCtx.context.status))
              ? [{ label: 'Faire un avoir', hint: 'Dis le motif, Sarah prépare le brouillon', prompt: 'Fais un avoir sur cette facture. Motif : ', dictate: true }]
              : []),
          ]
        : []
    case 'client':
      return [
        ...(can('quotes.view')
          ? [{ label: 'Devis en attente', prompt: 'Quels devis de ce client attendent une réponse ?' }]
          : []),
        ...(can('quotes.view') && can('invoices.create')
          ? [{ label: 'Facturer un devis signé', prompt: 'Facture le devis accepté de ce client.' }]
          : []),
        ...(can('invoices.view')
          ? [{ label: 'Factures à encaisser', prompt: 'Quelles factures de ce client restent à régler ?' }]
          : []),
      ]
    default:
      return [
        ...dictatedQuoteSuggestion(can),
        ...(can('dashboard.view') ? [{ label: 'Brief du jour', hint: 'Ce qui compte aujourd’hui', prompt: 'Brief du jour' }] : []),
        ...(can('chantiers.manage_pointages') ? [{ label: 'Pointer l’équipe', prompt: 'Saisis les heures de l’équipe d’aujourd’hui.' }] : []),
        ...(can('invoices.view') ? [{ label: 'Factures en retard', prompt: 'Quelles factures sont en retard de paiement ?' }] : []),
        ...(can('chantiers.view') ? [{ label: 'Chantiers à surveiller', prompt: 'Quels chantiers demandent mon attention ?' }] : []),
      ]
  }
}

// ─── Exécution réelle des actions ─────────────────────────────────────────────

type ActionResult = { status: 'executed' | 'failed' | 'uncertain'; message: string; deepLink?: string | null }

async function executeAction(action: ActionProposal): Promise<ActionResult> {
  try {
    const res = await fetch(action.proposalId
      ? `/api/sarah/actions/${encodeURIComponent(action.proposalId)}/confirm`
      : '/api/sarah/actions/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: action.proposalId ? undefined : JSON.stringify({
        type: action.type,
        title: action.label,
        description: action.description,
        risk: action.risk,
        payload: action.payload ?? {},
        deepLink: action.deepLink ?? action.payload?.deep_link ?? null,
      }),
    })
    const data = await res.json().catch(() => null)
    const status = res.ok && data?.ok === true ? 'executed' : data?.ok === false ? 'failed' : 'uncertain'
    const message = typeof data?.message === 'string'
      ? data.message
      : status === 'executed' ? 'Action confirmée.' : 'Le résultat de cette action n’a pas pu être confirmé.'
    const target = data?.deepLink ?? data?.deep_link
    return { status, message, deepLink: status === 'executed' && typeof target === 'string' ? target : null }
  } catch {
    return {
      status: 'uncertain',
      message: 'La connexion a coupé. Vérifie le résultat avant de relancer, pour éviter un doublon.',
    }
  }
}



// ─── Composant erreur inline ──────────────────────────────────────────────────

function ErrorBanner({
  code,
  presentation = 'app',
  resultUncertain = false,
  hasFailedSubmission = false,
  resendAuthorizedAfterCheck = false,
  onAuthorizeResend,
}: {
  code: SarahErrorCode
  presentation?: 'app' | 'legacy'
  resultUncertain?: boolean
  hasFailedSubmission?: boolean
  resendAuthorizedAfterCheck?: boolean
  onAuthorizeResend?: () => void
}) {
  const pathname = usePathname()
  const query = new URLSearchParams(useSearchParams().toString())
  query.delete('sarahActionId')
  const queryString = query.toString()
  const unsavedEditor = (pathname === '/finances/quote-editor' || pathname === '/finances/invoice-editor') && !query.get('id')
  const verificationHref = unsavedEditor ? '/finances' : queryString ? `${pathname}?${queryString}` : pathname
  const verificationLabel = unsavedEditor ? 'Voir les documents à côté' : 'Voir la page à côté'
  const content = getSarahErrorContent(code)
  const title = resultUncertain ? 'Résultat non confirmé' : content.title
  const body = resultUncertain
    ? `${content.title}. ${content.body} Une action a peut-être déjà eu lieu. Vérifie la page dans un autre onglet avant de renvoyer.`
    : content.body
  const acknowledgment = resultUncertain && hasFailedSubmission
    ? resendAuthorizedAfterCheck
      ? <span role="status">Vérification faite, tu peux renvoyer.</span>
      : presentation === 'legacy' ? (
          <button
            type="button"
            className="min-h-11 self-start rounded-xl border px-3 text-xs font-semibold"
            style={{ borderColor: 'rgba(255,159,28,0.4)', color: 'rgb(var(--accent-primary))' }}
            onClick={onAuthorizeResend}
            aria-label="J’ai vérifié le résultat et j’autorise une nouvelle demande."
          >
            J’ai vérifié
          </button>
        ) : (
          <Button
            variant="secondary"
            size="md"
            onClick={onAuthorizeResend}
            aria-label="J’ai vérifié le résultat et j’autorise une nouvelle demande."
            title="Autorise un nouvel envoi, sans l’envoyer automatiquement."
          >
            J’ai vérifié
          </Button>
        )
    : null
  if (presentation === 'legacy') {
    return (
      <div className="mx-4 my-2 rounded-2xl p-4 flex flex-col gap-2.5 border"
        style={{
          background: content.upgrade ? 'linear-gradient(135deg, rgba(255,159,28,0.08), rgba(255,159,28,0.04))' : 'rgba(239,68,68,0.06)',
          borderColor: content.upgrade ? 'rgba(255,159,28,0.25)' : 'rgba(239,68,68,0.2)',
        }}>
        <div className="flex items-start gap-2">
          {content.upgrade ? <Zap size={14} className="mt-0.5 flex-shrink-0 text-accent" /> : <AlertCircle size={14} className="mt-0.5 flex-shrink-0 text-danger" />}
          <div className="flex-1 min-w-0">
            <p className="text-xs font-semibold mb-0.5" style={{ color: content.upgrade ? 'rgb(var(--accent-primary))' : 'rgb(var(--danger))' }}>{title}</p>
            <p className="text-xs leading-relaxed opacity-70">{body}</p>
          </div>
        </div>
        {resultUncertain && <a href={verificationHref} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center gap-2 text-xs underline">{verificationLabel} <ExternalLink size={14} aria-hidden="true" /></a>}
        {acknowledgment}
        {content.upgrade && (
          <a href={UPGRADE_URL} target="_blank" rel="noopener noreferrer"
            className="flex items-center justify-center gap-1.5 py-2 px-4 rounded-xl text-xs font-bold transition-all hover:brightness-110 active:scale-95 text-black"
            style={{ background: 'rgb(var(--accent-primary))' }}>
            Voir les offres <ExternalLink size={11} />
          </a>
        )}
      </div>
    )
  }
  return (
    <div className={styles.errorBanner} role="alert">
      <div className="flex items-start gap-2">
        {content.upgrade ? <Zap size={18} aria-hidden="true" /> : <AlertCircle size={18} aria-hidden="true" />}
        <div className="min-w-0 flex-1">
          <p className={styles.errorTitle}>{title}</p>
          <p className={styles.errorBody}>{body}</p>
        </div>
      </div>
      <div className={styles.errorActions}>
        {resultUncertain && <a className={styles.errorLink} href={verificationHref} target="_blank" rel="noopener noreferrer">{verificationLabel} <ExternalLink size={14} aria-hidden="true" /></a>}
        {acknowledgment}
        {content.upgrade && (
          <a className={styles.errorLink} href={UPGRADE_URL} target="_blank" rel="noopener noreferrer">
            Voir les offres <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
      </div>
    </div>
  )
}

function SarahAvatar({ size = 40, pulse = false }: { size?: number; pulse?: boolean }) {
  return (
    <div className="relative flex-shrink-0" style={{ width: size, height: size }}>
      {pulse && (
        <span className="absolute inset-0 rounded-full animate-ping"
          style={{ background: 'rgb(var(--accent-primary) / 0.35)', animationDuration: '1.4s' }} />
      )}
      <div className="w-full h-full rounded-full overflow-hidden" style={{
        background: '#1a1008',
        boxShadow: 'inset 0 1.5px 0 rgba(255,255,255,0.35), 0 2px 8px rgba(0,0,0,0.35), 0 0 0 2px rgba(255,159,28,0.45)',
      }}>
        <img src="/brand/sarah-avatar.webp" alt="" width={size} height={size}
          className="block object-cover w-full h-full" draggable={false} />
      </div>
    </div>
  )
}

// ─── Carte d'action ───────────────────────────────────────────────────────────

function ActionCard({ action, onConfirm, onReject, presentation }: {
  action: ActionProposal
  onConfirm: () => void
  onReject: () => void
  presentation: 'app' | 'legacy'
}) {
  const executing = action.executionStatus === 'executing'
  const busy = executing || action.dismissing === true
  const failed = action.executionStatus === 'failed'
  const uncertain = action.executionStatus === 'uncertain'
  const completed = action.confirmed === true && !failed && !uncertain
  const statusLabel = failed ? 'Échec de l’action'
    : uncertain ? 'Résultat à vérifier'
      : completed ? action.autoExecuted ? 'Fait automatiquement' : 'C’est fait'
        : 'Action annulée'
  if (action.confirmed !== undefined || failed || uncertain) {
    if (presentation === 'legacy') {
      return (
        <div className="flex items-center gap-1.5 text-xs mt-2 opacity-50" role={failed || uncertain ? 'alert' : 'status'}>
          {completed ? <CheckCircle2 size={11} /> : <X size={11} />}
          <span>{statusLabel}</span>
        </div>
      )
    }
    return (
      <div className={styles.actionStatus} data-status={completed ? 'success' : failed || uncertain ? 'error' : 'cancelled'} role={failed || uncertain ? 'alert' : 'status'}>
        {completed ? <CheckCircle2 size={16} aria-hidden="true" /> : <X size={16} aria-hidden="true" />}
        <span>{statusLabel}</span>
      </div>
    )
  }

  const riskLabel = action.risk === 'low' ? 'Simple' : action.risk === 'medium' ? 'À confirmer' : 'Sensible'
  if (presentation === 'legacy') {
    const config = {
      low: { border: 'rgba(16,185,129,0.3)', bg: 'rgba(16,185,129,0.06)', label: 'Simple', color: 'rgb(16,185,129)' },
      medium: { border: 'rgba(249,115,22,0.3)', bg: 'rgba(249,115,22,0.06)', label: 'Confirmation', color: 'rgb(249,115,22)' },
      high: { border: 'rgba(239,68,68,0.3)', bg: 'rgba(239,68,68,0.06)', label: 'Sensible', color: 'rgb(239,68,68)' },
    }[action.risk]
    return (
      <div className="mt-3 rounded-xl p-3 flex flex-col gap-3" style={{ border: `1px solid ${config.border}`, background: config.bg }}>
        <div className="flex items-start justify-between gap-2">
          <span className="text-xs font-semibold" style={{ color: config.color }}>{action.label}</span>
          <span className="text-[10px] px-2 py-0.5 rounded-full font-medium flex-shrink-0" style={{ background: config.border, color: config.color }}>{config.label}</span>
        </div>
        <p className="text-xs leading-relaxed opacity-65">{action.description}</p>
        <div className="flex gap-2">
          <button
            onClick={onConfirm}
            disabled={busy}
            aria-busy={executing}
            aria-label={`Confirmer : ${action.label}`}
            title={action.description}
            className="flex-1 min-h-11 py-2 rounded-xl text-xs font-bold transition-all active:scale-95 disabled:opacity-60"
            style={{
              background: 'linear-gradient(to bottom, #ffb84d, rgb(255,159,28))',
              color: '#050505',
              border: '1px solid rgba(255,255,255,0.15)',
              boxShadow: 'inset 0 1.5px 0 rgba(255,255,255,0.45), 0 3px 0 0 #b45309, 0 3px 0 1px rgba(120,53,15,0.12), 0 6px 12px rgba(180,83,9,0.2)',
            }}
          >
            {executing ? 'En cours' : 'Confirmer'}
          </button>
          <button
            onClick={onReject}
            disabled={busy}
            aria-busy={action.dismissing || undefined}
            className="flex-1 min-h-11 py-2 rounded-xl text-xs font-medium transition-all active:scale-95 disabled:opacity-60"
            style={{
              background: 'var(--sarah-util-btn-bg)',
              border: '1px solid var(--sarah-util-btn-border)',
              boxShadow: 'var(--sarah-util-btn-shadow)',
            }}
          >
            {action.dismissing ? 'Annulation' : 'Annuler'}
          </button>
        </div>
      </div>
    )
  }
  return (
    <div className={styles.actionCard}>
      <div className={styles.actionHeading}>
        <span className={styles.actionLabel}>{action.label}</span>
        <StatusPill status={action.risk === 'low' ? 'success' : action.risk === 'medium' ? 'wait' : 'danger'}>{riskLabel}</StatusPill>
      </div>
      <p className={styles.actionDescription}>{action.description}</p>
      <div className={styles.actionButtons}>
        <Button variant="text" size="md" className={styles.actionButton} onClick={onReject} disabled={busy} aria-busy={action.dismissing || undefined}>{action.dismissing ? 'Annulation' : 'Annuler'}</Button>
        <Button
          variant="primary"
          size="md"
          className={styles.actionButton}
          onClick={onConfirm}
          disabled={busy}
          aria-busy={executing}
          aria-label={`Confirmer : ${action.label}`}
          title={action.description}
        >
          {executing ? 'En cours' : 'Valider'}
        </Button>
      </div>
    </div>
  )
}

// ─── Bulle de message ─────────────────────────────────────────────────────────

function Bubble({ msg, onConfirm, onReject, presentation }: {
  msg: Message
  onConfirm: (id: string) => void
  onReject: (id: string) => void
  presentation: 'app' | 'legacy'
}) {
  const isUser = msg.role === 'user'
  const deliveryLabel = msg.deliveryStatus === 'sending' ? 'Envoi en cours'
    : msg.deliveryStatus === 'uncertain' ? 'Résultat non confirmé'
      : msg.deliveryStatus === 'failed' ? 'Refusée'
        : 'Envoyé'
  if (presentation === 'legacy') {
    return (
      <div className={`flex gap-2.5 ${isUser ? 'flex-row-reverse' : ''}`} data-sarah-proposal-id={msg.action?.proposalId}>
        {!isUser && <SarahAvatar size={26} />}
        <div className={`max-w-[82%] flex flex-col ${isUser ? 'items-end' : 'items-start'}`}>
          <div className="px-3.5 py-2.5 text-sm leading-relaxed"
            style={isUser ? {
              background: 'rgb(var(--accent-primary))',
              color: '#000',
              borderRadius: '18px 4px 18px 18px',
              fontWeight: 500,
              boxShadow: '0 2px 8px rgba(255,159,28,0.25)',
            } : {
              background: 'var(--bubble-sarah-bg)',
              border: '1px solid var(--bubble-sarah-border)',
              color: 'var(--bubble-sarah-color)',
              borderRadius: '4px 18px 18px 18px',
              boxShadow: 'var(--bubble-sarah-shadow)',
            }}>
            <p className="whitespace-pre-wrap">{msg.content}</p>
            {msg.action && (
              <ActionCard
                action={msg.action}
                presentation={presentation}
                onConfirm={() => onConfirm(msg.id)}
                onReject={() => onReject(msg.id)}
              />
            )}
          </div>
          <span className="text-[10px] mt-1 opacity-35 px-0.5">
            {msg.timestamp.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}
            {msg.deliveryStatus && <span className="ml-1.5" role="status">{deliveryLabel}</span>}
          </span>
        </div>
      </div>
    )
  }
  return (
    <div className={`${styles.messageRow}${isUser ? ` ${styles.userMessageRow}` : ''}`} data-sarah-proposal-id={msg.action?.proposalId}>
      {!isUser && <SarahOrb size={28} />}
      <div className={`${styles.messageColumn}${isUser ? ` ${styles.userMessageColumn}` : ''}`}>
        <div className={`${styles.messageBubble} ${isUser ? styles.userMessageBubble : styles.sarahMessageBubble}`}>
          {isUser ? <p className={styles.messageText}>{msg.content}</p> : <RevealText id={msg.id} text={msg.content} createdAt={msg.timestamp} className={styles.messageText} />}
          {msg.action && (
            <ActionCard
              action={msg.action}
              presentation={presentation}
              onConfirm={() => onConfirm(msg.id)}
              onReject={() => onReject(msg.id)}
            />
          )}
        </div>
        <span className={styles.messageTime}>
          {msg.timestamp.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}
          {msg.deliveryStatus && (
            <span className={styles.deliveryStatus} data-status={msg.deliveryStatus} role="status">
              {deliveryLabel}
            </span>
          )}
        </span>
      </div>
    </div>
  )
}

function TypingDots({ presentation }: { presentation: 'app' | 'legacy' }) {
  if (presentation === 'legacy') {
    return (
      <div className="flex gap-2.5" role="status" aria-label="Sarah prépare une réponse">
        <SarahAvatar size={26} />
        <div className="px-4 py-3 rounded-xl rounded-tl-sm flex items-center gap-1.5"
          style={{ background: 'var(--bubble-sarah-bg)', border: '1px solid var(--bubble-sarah-border)' }}>
          <span className="text-[11px] opacity-60">Sarah prépare une réponse</span>
          {[0, 1, 2].map(index => (
            <span key={index} className="w-1.5 h-1.5 rounded-full bg-accent block"
              style={{ animation: `sarahDot 1.2s ease-in-out ${index * 0.18}s infinite` }} />
          ))}
        </div>
      </div>
    )
  }
  return <ThinkingBlock />
}


// ─── Dictée transcrite ──────────────────────────────────────────────────────────
// Alternative au vocal live (ElevenLabs, réservé Pro/Expert) : disponible pour tous
// les membres ayant accès à Sarah, y compris les setups sans abonnement mensuel.

export function getSarahDictationErrorMessage(code: unknown): string {
  if (code === 'permission_denied') return 'Ton rôle ne permet pas la transcription vocale.'
  if (code === 'unauthenticated') return 'Ta session a expiré. Recharge la page pour te reconnecter.'
  if (code === 'rate_limit') return 'Trop de demandes vocales. Réessaie dans un instant.'
  if (code === 'quota_exceeded') return 'Le quota mensuel de transcription est atteint.'
  return 'La transcription vocale n’a pas abouti. Réessaie dans un instant.'
}

function useDictation(onTranscribed: (text: string) => void) {
  const [isRecording, setIsRecording] = useState(false)
  const [isTranscribing, setIsTranscribing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const mountedRef = useRef(true)
  const chunksRef = useRef<Blob[]>([])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const recorder = recorderRef.current
      if (recorder) {
        recorder.ondataavailable = null
        recorder.onstop = null
        if (recorder.state !== 'inactive') recorder.stop()
      }
      streamRef.current?.getTracks().forEach(track => track.stop())
      streamRef.current = null
      recorderRef.current = null
      chunksRef.current = []
    }
  }, [])


  const start = useCallback(async () => {
    setError(null)
    let acquiredStream: MediaStream | null = null
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      acquiredStream = stream
      if (!mountedRef.current) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      streamRef.current = stream
      const recorder = new MediaRecorder(stream, { mimeType: 'audio/webm' })
      chunksRef.current = []

      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data) }

      recorder.onstop = async () => {
        stream.getTracks().forEach(track => track.stop())
        if (streamRef.current === stream) streamRef.current = null
        if (recorderRef.current === recorder) recorderRef.current = null
        const blob = new Blob(chunksRef.current, { type: 'audio/webm' })
        setIsTranscribing(true)
        try {
          const fd = new FormData()
          fd.append('audio', blob, 'recording.webm')
          const res = await fetch('/api/ai/transcribe-audio', { method: 'POST', body: fd })
          const data = await res.json()
          if (!res.ok) setError(getSarahDictationErrorMessage(data?.code))
          else if (data.text) onTranscribed(data.text)
        } catch {
          setError('Impossible de transcrire l\'audio.')
        } finally {
          setIsTranscribing(false)
        }
      }

      recorderRef.current = recorder
      recorder.start()
      setIsRecording(true)
    } catch {
      acquiredStream?.getTracks().forEach(track => track.stop())
      if (streamRef.current === acquiredStream) streamRef.current = null
      recorderRef.current = null
      chunksRef.current = []
      if (mountedRef.current) setError('Accès micro refusé ou non disponible.')
    }
  }, [onTranscribed])

  const stop = useCallback(() => {
    recorderRef.current?.stop()
    setIsRecording(false)
  }, [])

  return { isRecording, isTranscribing, error, start, stop }
}

// ─── Mode vocal ───────────────────────────────────────────────────────────────

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60).toString().padStart(2, '0')
  const s = (seconds % 60).toString().padStart(2, '0')
  return `${m}:${s}`
}

function voiceErrorLabel(err: VoiceLiveError): { title: string; body: string; upgrade: boolean } {
  switch (err) {
    case 'quota_exceeded':
      return { title: 'Quota vocal atteint', body: 'Tu as utilisé toutes tes minutes de ce mois-ci.', upgrade: true }
    case 'mic_denied':
      return { title: 'Microphone refusé', body: 'Autorise le micro dans les réglages de ton navigateur.', upgrade: false }
    case 'permission_denied':
      return { title: 'Accès non autorisé', body: 'Ton rôle n’a pas accès à Sarah vocale.', upgrade: false }
    case 'module_disabled':
      return { title: 'Conversation en direct non incluse', body: 'Ta formule n’inclut pas la voix en direct. Tu peux dicter ton message à la place.', upgrade: false }
    case 'configuration':
      return { title: 'Configuration vocale incomplète', body: 'Le service vocal est indisponible pour le moment. Réessaie dans un instant ou contacte le support.', upgrade: false }
    case 'network':
      return { title: 'Problème de connexion', body: 'Vérifie ton réseau puis réessaie.', upgrade: false }
    default:
      return { title: 'Erreur inattendue', body: 'Si ça recommence, contacte le support.', upgrade: false }
  }
}

function VoiceScreen({ onBack, pageCtx, pathname, userName, send, presentation }: {
  onBack: () => void
  pageCtx: PageContext
  pathname: string
  userName: string | null
  send: (override?: string) => void
  presentation: 'app' | 'legacy'
}) {
  const { voiceState, error, isMuted, elapsedSeconds, remainingMinutes, startSession, stopSession, toggleMute } = useSarahVoice({
    pageLabel: pageCtx.label,
    pathname,
    userName,
  })
  const autoStartedRef = useRef(false)
  const isActive = voiceState !== 'idle' && voiceState !== 'error'
  const isConnecting = voiceState === 'connecting' || voiceState === 'disconnecting'
  const {
    isRecording: isDictationRecording,
    isTranscribing: isDictationTranscribing,
    start: startDictation,
    stop: stopDictation,
  } = useDictation(useCallback((text: string) => {
    send(text)
    onBack()
  }, [send, onBack]))
  const useDictationFallback = error === 'module_disabled'
  const errInfo = error && !useDictationFallback ? voiceErrorLabel(error) : null

  useEffect(() => {
    if (autoStartedRef.current) return
    autoStartedRef.current = true
    startSession()
  }, [startSession])

  const status = voiceState === 'connecting' ? 'Connexion en cours'
    : voiceState === 'listening' ? (isMuted ? 'Micro coupé' : 'Je t’écoute')
      : voiceState === 'speaking' ? 'Je réponds'
        : voiceState === 'muted' ? 'Micro coupé'
          : voiceState === 'disconnecting' ? 'Déconnexion en cours'
            : voiceState === 'error' ? 'Connexion interrompue'
              : 'Appuie pour parler'
  if (presentation === 'legacy') {
    const reducedMotion = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-5 px-6 py-6 overflow-y-auto">
        <SarahAvatar size={88} pulse={isActive && !isConnecting && !reducedMotion} />
        {useDictationFallback ? (
          <>
            <div className="text-center">
              <p className="text-sm font-medium">
                {isDictationTranscribing ? 'Transcription en cours' : isDictationRecording ? 'Je t’écoute' : 'Appuie pour dicter'}
              </p>
              <p className="text-xs opacity-50 mt-1">Sarah te répond par écrit.</p>
            </div>
            <button
              onClick={isDictationRecording ? stopDictation : startDictation}
              disabled={isDictationTranscribing}
              aria-label={isDictationRecording ? 'Arrêter la dictée' : 'Commencer la dictée'}
              className="w-[72px] h-[72px] rounded-full flex items-center justify-center transition-transform active:scale-95 disabled:opacity-60"
              style={{
                background: isDictationRecording ? 'linear-gradient(to bottom, #f87171, #ef4444)' : 'linear-gradient(to bottom, #ffb84d, rgb(255,159,28))',
                boxShadow: 'inset 0 1.5px 0 rgba(255,255,255,0.35), 0 4px 0 0 #b45309, 0 6px 16px rgba(0,0,0,0.2)',
              }}
            >
              {isDictationRecording ? <MicOff size={26} color="#fff" aria-hidden="true" /> : <Mic size={26} color="#000" aria-hidden="true" />}
            </button>
          </>
        ) : (
          <>
            <div className="flex items-center gap-[3px]" style={{ height: 32 }} aria-hidden="true">
              {[0, 1, 2, 3, 4, 5, 6, 7].map(index => (
                <span key={index} className="w-[3px] rounded-full"
                  style={{
                    background: voiceState === 'speaking' ? 'rgb(var(--accent-primary))' : 'currentColor',
                    opacity: isActive && !isMuted ? 1 : 0.2,
                    animation: isActive && !isMuted && !reducedMotion ? `sarahBar 0.65s ease-in-out ${index * 0.08}s infinite alternate` : 'none',
                    height: isActive ? undefined : 3,
                  }} />
              ))}
            </div>
            <div className="text-center">
              <p className="text-sm font-medium">{status}</p>
              {isActive && (
                <p className="text-xs opacity-50 mt-1 tabular-nums">
                  {formatTimer(elapsedSeconds)}{remainingMinutes !== null && ` - ${remainingMinutes} min restantes`}
                </p>
              )}
              {!isActive && !error && <p className="text-xs opacity-50 mt-1">Conversation vocale en direct</p>}
            </div>
            {errInfo && (
              <div className="w-full rounded-2xl p-3 flex flex-col gap-2 border"
                role="alert"
                style={{
                  background: errInfo.upgrade ? 'rgba(255,159,28,0.06)' : 'rgba(239,68,68,0.06)',
                  borderColor: errInfo.upgrade ? 'rgba(255,159,28,0.25)' : 'rgba(239,68,68,0.2)',
                }}>
                <div className="flex items-start gap-2">
                  {errInfo.upgrade ? <Zap size={13} className="mt-0.5 flex-shrink-0 text-accent" /> : <AlertCircle size={13} className="mt-0.5 flex-shrink-0 text-danger" />}
                  <div>
                    <p className="text-xs font-semibold mb-0.5" style={{ color: errInfo.upgrade ? 'rgb(var(--accent-primary))' : 'rgb(var(--danger))' }}>{errInfo.title}</p>
                    <p className="text-xs opacity-70 leading-relaxed">{errInfo.body}</p>
                  </div>
                </div>
                {errInfo.upgrade && (
                  <a href={UPGRADE_URL} target="_blank" rel="noopener noreferrer"
                    className="flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl text-xs font-bold text-black"
                    style={{ background: 'rgb(var(--accent-primary))' }}>
                    Voir les offres <ExternalLink size={12} />
                  </a>
                )}
              </div>
            )}
            <div className="flex items-center gap-4">
              {isActive && (
                <button onClick={toggleMute} disabled={isConnecting}
                  className="w-12 h-12 rounded-full flex items-center justify-center transition-transform active:scale-95 disabled:opacity-60"
                  style={{
                    background: isMuted ? 'rgba(239,68,68,0.12)' : 'var(--sarah-util-btn-bg)',
                    border: isMuted ? '1px solid rgba(239,68,68,0.3)' : '1px solid var(--sarah-util-btn-border)',
                    boxShadow: 'var(--sarah-util-btn-shadow)',
                  }}
                  aria-label={isMuted ? 'Réactiver le micro' : 'Couper le micro'}
                  title={isMuted ? 'Réactiver le micro' : 'Couper le micro'}>
                  {isMuted ? <MicOff size={18} className="text-danger" /> : <Mic size={18} />}
                </button>
              )}
              <button onClick={isActive ? stopSession : startSession} disabled={isConnecting}
                className="w-[72px] h-[72px] rounded-full flex items-center justify-center transition-transform active:scale-95 disabled:opacity-60"
                style={{
                  background: isActive ? 'linear-gradient(to bottom, #f87171, #ef4444)' : 'linear-gradient(to bottom, #ffb84d, rgb(255,159,28))',
                  boxShadow: 'inset 0 1.5px 0 rgba(255,255,255,0.35), 0 4px 0 0 #b45309, 0 6px 16px rgba(0,0,0,0.2)',
                }}
                aria-label={isActive ? 'Terminer la conversation vocale' : 'Commencer la conversation vocale'}
                title={isActive ? 'Terminer la conversation vocale' : 'Commencer la conversation vocale'}>
                {isActive ? <PhoneOff size={26} color="#fff" aria-hidden="true" /> : <Mic size={26} color="#000" aria-hidden="true" />}
              </button>
            </div>
          </>
        )}
        <button onClick={onBack} className="min-h-11 px-3 text-xs opacity-60 hover:opacity-90 transition-opacity underline underline-offset-2">
          Passer en mode texte
        </button>
      </div>
    )
  }

  return (
    <section className={styles.voiceScreen} aria-label="Conversation vocale">
      <SarahOrb size={96} state={useDictationFallback ? (isDictationRecording ? 'listening' : 'idle') : isActive && !isMuted ? 'listening' : 'idle'} />
      <div>
        <p className={styles.voiceStatus}>
          {useDictationFallback
            ? isDictationTranscribing ? 'Transcription en cours' : isDictationRecording ? 'Je t’écoute' : 'Appuie pour dicter'
            : status}
        </p>
        <p className={styles.voiceDetail}>
          {useDictationFallback
            ? 'Sarah te répond par écrit.'
            : isActive && remainingMinutes !== null
              ? `${formatTimer(elapsedSeconds)} - ${remainingMinutes} min restantes`
              : isActive
                ? formatTimer(elapsedSeconds)
                : !error
                  ? 'Conversation vocale en direct'
                  : ''}
        </p>
      </div>

      {!useDictationFallback && (
        <div className={styles.voiceBars} aria-hidden="true" data-active={isActive && !isMuted}>
          {[0, 1, 2, 3, 4, 5, 6, 7].map(index => (
            <span
              key={index}
              className={styles.voiceBar}
              style={{
                height: isActive ? undefined : 3,
                opacity: isActive && !isMuted ? 1 : 0.2,
                animationDelay: `${index * 0.08}s`,
              }}
            />
          ))}
        </div>
      )}

      {errInfo && (
        <div className={styles.voiceError} role="alert">
          <div className="flex items-start gap-2">
            <AlertCircle size={18} aria-hidden="true" />
            <div>
              <p className={styles.errorTitle}>{errInfo.title}</p>
              <p className={styles.errorBody}>{errInfo.body}</p>
            </div>
          </div>
          {errInfo.upgrade && (
            <a className={styles.errorLink} href={UPGRADE_URL} target="_blank" rel="noopener noreferrer">
              Voir les offres <ExternalLink size={14} aria-hidden="true" />
            </a>
          )}
        </div>
      )}

      <div className={styles.voiceControls}>
        {useDictationFallback ? (
          <Button
            variant={isDictationRecording ? 'destructive' : 'primary'}
            size="lg"
            className={styles.voicePrimary}
            onClick={isDictationRecording ? stopDictation : startDictation}
            disabled={isDictationTranscribing}
            aria-label={isDictationRecording ? 'Arrêter la dictée' : 'Commencer la dictée'}
          >
            {isDictationRecording ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
          </Button>
        ) : (
          <>
            {isActive && (
              <Button
                variant={isMuted ? 'destructive' : 'secondary'}
                size="md"
                className={styles.voiceSecondary}
                onClick={toggleMute}
                disabled={isConnecting}
                aria-label={isMuted ? 'Réactiver le micro' : 'Couper le micro'}
              >
                {isMuted ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
              </Button>
            )}
            <Button
              variant={isActive ? 'destructive' : 'primary'}
              size="lg"
              className={styles.voicePrimary}
              onClick={isActive ? stopSession : startSession}
              disabled={isConnecting}
              aria-label={isActive ? 'Terminer la conversation vocale' : 'Commencer la conversation vocale'}
            >
              {isActive ? <PhoneOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
            </Button>
          </>
        )}
      </div>
      <Button variant="text" size="md" className={styles.voiceBack} onClick={onBack}>
        Revenir à la conversation écrite
      </Button>
    </section>
  )
}

// ─── Logique d'une conversation Sarah ──────────────────────────────────────────

function useDrawerLogic({
  pageCtx, pathname, userName, alertCount, alerts, permissionKeys, autoBriefOnOpen, highlightedActionId,
  initialText, initialTextRequest,
}: {
  pageCtx: PageContext
  pathname: string
  userName: string | null
  alertCount: number
  alerts?: SarahAlerts | null
  permissionKeys: readonly string[]
  autoBriefOnOpen: boolean
  highlightedActionId?: string | null
  initialText?: string
  initialTextRequest: number
}) {
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState(initialText ?? '')
  const [loading,  setLoading]  = useState(false)
  const [voiceMode, setVoiceMode] = useState(false)
  const [errorCode, setErrorCode] = useState<SarahErrorCode | null>(null)
  const [attachment, setAttachment] = useState<PendingAttachment | null>(null)
  const historyRef = useRef<{ role: 'user' | 'sarah'; content: string }[]>([])
  const conversationIdRef = useRef(crypto.randomUUID())
  const briefSentRef = useRef(false)
  const welcomeSignatureRef = useRef('')
  const pendingActionsLoadedRef = useRef(false)
  const router = useRouter()

  const bottomRef = useRef<HTMLDivElement>(null)
  const inputRef  = useRef<HTMLTextAreaElement>(null)

  const appliedInitialTextRequestRef = useRef(initialTextRequest)
  useEffect(() => {
    if (appliedInitialTextRequestRef.current === initialTextRequest) return
    appliedInitialTextRequestRef.current = initialTextRequest
    if (initialText !== undefined) setInput(initialText)
  }, [initialText, initialTextRequest])
  const autoBriefRef = useRef(autoBriefOnOpen)
  const alertCountRef = useRef(alertCount)
  const alertSignature = buildAlertSignature(alerts, alertCount)
  const [failedSubmission, setFailedSubmission] = useState<{ text: string; attachment: PendingAttachment | null; messageId: string; resultUncertain: boolean } | null>(null)
  const [resendAuthorizedAfterCheck, setResendAuthorizedAfterCheck] = useState(false)
  const authorizeResendAfterCheck = useCallback(() => setResendAuthorizedAfterCheck(true), [])
  const updateInput = useCallback((value: string) => {
    setInput(value)
    if (failedSubmission && !failedSubmission.resultUncertain && value !== failedSubmission.text) {
      setFailedSubmission(null)
      setErrorCode(null)
    }
  }, [failedSubmission])
  const updateAttachment = useCallback((value: PendingAttachment | null) => {
    setAttachment(value)
    if (failedSubmission && !failedSubmission.resultUncertain && value !== failedSubmission.attachment) {
      setFailedSubmission(null)
      setErrorCode(null)
    }
  }, [failedSubmission])
  useEffect(() => { autoBriefRef.current = autoBriefOnOpen }, [autoBriefOnOpen])
  useEffect(() => { alertCountRef.current = alertCount }, [alertCount])

  const push = useCallback((msg: Omit<Message, 'id' | 'timestamp'>) => {
    setMessages(prev => [...prev, { ...msg, id: crypto.randomUUID(), timestamp: new Date() }])
  }, [])

  const sendRaw = useCallback(async (
    text: string,
    pendingAttachment?: PendingAttachment | null,
    retryMessageId?: string,
  ) => {
    if (!text || loading || (failedSubmission?.resultUncertain && !resendAuthorizedAfterCheck)) return
    setErrorCode(null)
    setResendAuthorizedAfterCheck(false)
    const displayText = pendingAttachment ? `${text}\n\nPièce jointe : ${pendingAttachment.name}` : text
    const messageId = retryMessageId ?? crypto.randomUUID()
    if (retryMessageId) {
      setMessages(prev => prev.map(message => message.id === retryMessageId
        ? { ...message, content: displayText, timestamp: new Date(), deliveryStatus: 'sending' }
        : message))
    } else {
      setMessages(prev => [...prev, {
        id: messageId,
        role: 'user',
        content: displayText,
        timestamp: new Date(),
        deliveryStatus: 'sending',
      }])
    }
    const previousHistory = historyRef.current.slice(-10)
    setLoading(true)
    try {
      const res = await fetch('/api/ai/sarah-secretary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          page: pageCtx.label,
          pathname,
          pageContext: pageCtx.context,
          history: previousHistory,
          conversationId: conversationIdRef.current,
          ...(pendingAttachment ? { attachment: pendingAttachment } : {}),
        }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || typeof data?.reply !== 'string') {
        const code = typeof data?.code === 'string' ? data.code : 'server_error'
        const resultUncertain = code !== 'unauthenticated' && code !== 'permission_denied' && code !== 'empty_message'
        setFailedSubmission({ text, attachment: pendingAttachment ?? null, messageId, resultUncertain })
        setInput(text)
        setAttachment(pendingAttachment ?? null)
        setMessages(prev => prev.map(message => message.id === messageId
          ? { ...message, deliveryStatus: resultUncertain ? 'uncertain' : 'failed' }
          : message))
        setErrorCode(code as SarahErrorCode)
        return
      }

      setMessages(prev => prev.map(message => message.id === messageId ? { ...message, deliveryStatus: 'sent' } : message))
      setInput('')
      setAttachment(null)
      setFailedSubmission(null)
      setResendAuthorizedAfterCheck(false)
      push({ role: 'sarah', content: data.reply, action: data.action ?? undefined })
      historyRef.current = [
        ...historyRef.current,
        { role: 'user', content: displayText },
        { role: 'sarah', content: data.reply },
      ]
      // Action low-risk exécutée seule (autonomie activée) : même navigation
      // douce qu'après un clic Confirmer manuel.
      const autoDeepLink = data.action?.autoExecuted ? data.action?.deepLink : null
      if (autoDeepLink && typeof autoDeepLink === 'string' && autoDeepLink.startsWith('/') && !autoDeepLink.startsWith('//')) {
        setTimeout(() => router.push(autoDeepLink), 900)
      }
    } catch {
      setFailedSubmission({ text, attachment: pendingAttachment ?? null, messageId, resultUncertain: true })
      setInput(text)
      setAttachment(pendingAttachment ?? null)
      setMessages(prev => prev.map(message => message.id === messageId ? { ...message, deliveryStatus: 'uncertain' } : message))
      setErrorCode('network')
    } finally {
      setLoading(false)
    }
  }, [failedSubmission, loading, pathname, pageCtx, push, resendAuthorizedAfterCheck, router])

  const send = useCallback((override?: string) => {
    const text = (override ?? input).trim()
    const failed = failedSubmission
    if (failed?.resultUncertain && !resendAuthorizedAfterCheck) return
    if (text) {
      const retryId = failed && failed.text === text && failed.attachment === attachment ? failed.messageId : undefined
      sendRaw(text, attachment, retryId)
    } else if (attachment) {
      const fallbackText = 'Voici un document, peux-tu l’analyser ?'
      const retryId = failed && failed.text === fallbackText && failed.attachment === attachment ? failed.messageId : undefined
      sendRaw(fallbackText, attachment, retryId)
    }
  }, [input, attachment, failedSubmission, resendAuthorizedAfterCheck, sendRaw])

  const onKey = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
  }, [send])


  const confirmAction = useCallback(async (id: string) => {
    const msg = messages.find(m => m.id === id)
    if (!msg?.action || msg.action.confirmed !== undefined || msg.action.executionStatus || msg.action.dismissing) return
    setMessages(p => p.map(m => m.id === id && m.action ? { ...m, action: { ...m.action, executionStatus: 'executing' } } : m))
    const { status, message, deepLink } = await executeAction(msg.action)
    setMessages(p => p.map(m => m.id === id && m.action ? {
      ...m,
      action: { ...m.action, confirmed: status === 'executed' ? true : undefined, executionStatus: status === 'executed' ? undefined : status },
    } : m))
    push({ role: 'sarah', content: message })
    // Navigation client Next (soft navigation) : plus fiable qu'un rechargement
    // complet, et fonctionne même si un chunk JS n'est pas préchargé.
    if (status === 'executed' && deepLink && deepLink.startsWith('/') && !deepLink.startsWith('//')) {
      setTimeout(() => router.push(deepLink), 350)
    }
  }, [messages, push, router])

  const rejectAction = useCallback(async (id: string) => {
    const msg = messages.find(m => m.id === id)
    if (!msg?.action || msg.action.confirmed !== undefined || msg.action.executionStatus || msg.action.dismissing) return
    if (msg.action.proposalId) {
      setMessages(previous => previous.map(message => message.id === id && message.action ? { ...message, action: { ...message.action, dismissing: true } } : message))
      let dismissed = false
      try {
        dismissed = (await fetch(`/api/sarah/actions/${msg.action.proposalId}/dismiss`, { method: 'POST' })).ok
      } catch {
        // Une réponse perdue ne confirme pas l’annulation.
      }
      if (!dismissed) {
        setMessages(previous => previous.map(message => message.id === id && message.action ? { ...message, action: { ...message.action, dismissing: false } } : message))
        push({ role: 'sarah', content: 'L’annulation n’a pas été confirmée. La proposition reste affichée pour que tu puisses vérifier ou réessayer.' })
        return
      }
    }
    setMessages(p => p.map(m => m.id === id && m.action ? { ...m, action: { ...m.action, confirmed: false, dismissing: false } } : m))
    push({ role: 'sarah', content: 'Proposition écartée.' })
  }, [messages, push])

  const loadPendingActions = useCallback((preferredActionId?: string | null) => {
    fetch('/api/sarah/actions')
      .then(r => r.json())
      .then(({ actions }: { actions?: PersistedSarahAction[] }) => {
        if (!actions?.length) return
        const targetId = preferredActionId ?? highlightedActionId
        const sorted = [...actions].sort((a, b) => {
          if (a.id === targetId) return -1
          if (b.id === targetId) return 1
          return new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        })
        const selected = sorted.slice(0, targetId ? 6 : 4)
        setMessages(prev => {
          const seen = new Set(prev.map(m => m.action?.proposalId).filter(Boolean))
          const additions = selected
            .filter(action => !seen.has(action.id))
            .map(action => ({
              id: `proposal-${action.id}`,
              role: 'sarah' as const,
              content: action.id === targetId
                ? 'Voici la proposition à valider.'
                : 'J’ai une proposition à te faire.',
              timestamp: new Date(),
              action: actionFromPersisted(action),
            }))
          return additions.length ? [...prev, ...additions] : prev
        })
      })
      .catch(() => {})
  }, [highlightedActionId])

  // Greeting + brief auto si alertes
  useEffect(() => {
    const welcomeContent = buildGreeting(pageCtx, userName, alertCount, alerts, permissionKeys)
    const signature = `${pageCtx.label}::${userName ?? ''}::${alertSignature}::${permissionKeys.join(',')}`
    const hasUserMessage = historyRef.current.some(entry => entry.role === 'user')
    if (hasUserMessage || failedSubmission || loading || welcomeSignatureRef.current === signature) return

    const welcome: Message = {
      id: 'welcome',
      role: 'sarah',
      content: welcomeContent,
      timestamp: new Date(),
    }

    welcomeSignatureRef.current = signature
    setErrorCode(null)

    setMessages(prev => {
      if (prev.length === 0) return [welcome]
      return [{ ...prev[0], ...welcome }, ...prev.slice(1)]
    })

    if (historyRef.current.length === 0) {
      historyRef.current = [{ role: 'sarah', content: welcome.content }]
    } else {
      historyRef.current = [
        { role: 'sarah', content: welcome.content },
        ...historyRef.current.slice(1),
      ]
    }

    if (autoBriefRef.current && alertCountRef.current > 0 && !briefSentRef.current && hasSarahUiPermission(permissionKeys, 'dashboard.view')) {
      const timer = setTimeout(() => {
        if (autoBriefRef.current && !briefSentRef.current && !historyRef.current.some(entry => entry.role === 'user') && hasSarahUiPermission(permissionKeys, 'dashboard.view')) {
          briefSentRef.current = true
          sendRaw('brief du jour')
        }
      }, 700)
      return () => clearTimeout(timer)
    }
  }, [alertCount, alertSignature, alerts, failedSubmission, loading, pageCtx, permissionKeys, sendRaw, userName])

  useEffect(() => {
    if (pendingActionsLoadedRef.current) return
    pendingActionsLoadedRef.current = true
    loadPendingActions(highlightedActionId)
  }, [highlightedActionId, loadPendingActions])

  useEffect(() => {
    function onActionsUpdated(event: Event) {
      const actionId = event instanceof CustomEvent ? event.detail?.actionId as string | undefined : undefined
      loadPendingActions(actionId)
    }
    window.addEventListener('sarah-actions-updated', onActionsUpdated)
    return () => window.removeEventListener('sarah-actions-updated', onActionsUpdated)
  }, [loadPendingActions])

  useEffect(() => {
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    const initialMessages = messages.every(message => message.id === 'welcome' || message.id.startsWith('proposal-'))
    if (initialMessages && !loading) {
      if (highlightedActionId) {
        bottomRef.current?.parentElement?.querySelector(`[data-sarah-proposal-id="${CSS.escape(highlightedActionId)}"]`)?.scrollIntoView({ behavior, block: 'start' })
      }
      return
    }
    bottomRef.current?.scrollIntoView({ behavior })
  }, [messages, loading, highlightedActionId])
  useEffect(() => { if (!voiceMode) setTimeout(() => inputRef.current?.focus(), 120) }, [voiceMode])

  return {
    messages, input, setInput: updateInput, loading, voiceMode, setVoiceMode,
    errorCode, bottomRef, inputRef,
    send, authorizeResendAfterCheck, onKey, confirmAction, rejectAction,
    attachment, setAttachment: updateAttachment,
    hasFailedSubmission: Boolean(failedSubmission),
    hasUncertainSubmission: Boolean(failedSubmission?.resultUncertain),
    resendAuthorizedAfterCheck,
  }
}

// ─── Contenu du panel ─────────────────────────────────────────────────────────

function PanelContent({
  pageCtx, pathname, userName, permissionKeys, presentation, onClose, onVoiceModeChange, loading, errorCode, messages, voiceMode,
  input, setInput, onKey, send, authorizeResendAfterCheck, hasFailedSubmission, hasUncertainSubmission, resendAuthorizedAfterCheck, setVoiceMode, inputRef, bottomRef,
  confirmAction, rejectAction, attachment, setAttachment,
}: {
  pageCtx: PageContext
  pathname: string
  userName: string | null
  permissionKeys: readonly string[]
  presentation: 'app' | 'legacy'
  onClose: () => void
  onVoiceModeChange: (value: boolean) => void
  loading: boolean
  errorCode: SarahErrorCode | null
  messages: Message[]
  voiceMode: boolean
  input: string
  setInput: (v: string) => void
  onKey: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  send: (override?: string) => void
  authorizeResendAfterCheck: () => void
  hasFailedSubmission: boolean
  hasUncertainSubmission: boolean
  resendAuthorizedAfterCheck: boolean
  setVoiceMode: (v: boolean) => void
  inputRef: React.RefObject<HTMLTextAreaElement | null>
  bottomRef: React.RefObject<HTMLDivElement | null>
  confirmAction: (id: string) => void
  rejectAction: (id: string) => void
  attachment: PendingAttachment | null
  setAttachment: (a: PendingAttachment | null) => void
}) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const [composerFocused, setComposerFocused] = useState(false)
  const changeVoiceMode = useCallback((value: boolean) => {
    setVoiceMode(value)
    onVoiceModeChange(value)
  }, [onVoiceModeChange, setVoiceMode])

  // Incitation au mode vocal : visible tant que l'utilisateur ne l'a ni essayé
  // ni masquée explicitement.
  const [showVoiceHint, setShowVoiceHint] = useState(() => isClient() && localStorage.getItem(VOICE_HINT_KEY) !== 'true')
  const dismissVoiceHint = useCallback((openVoice: boolean) => {
    localStorage.setItem(VOICE_HINT_KEY, 'true')
    setShowVoiceHint(false)
    if (openVoice) changeVoiceMode(true)
  }, [changeVoiceMode])
  useEffect(() => {
    if (voiceMode && showVoiceHint) {
      localStorage.setItem(VOICE_HINT_KEY, 'true')
      setShowVoiceHint(false)
    }
  }, [voiceMode, showVoiceHint])

  const onPickFile = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setAttachmentError(null)
    if (!ATTACHMENT_ACCEPT.split(',').includes(file.type)) {
      setAttachmentError('Format non pris en charge. Envoie une image JPG, PNG, WebP ou HEIC, ou un PDF.')
      return
    }
    if (file.size > ATTACHMENT_MAX_BYTES) {
      setAttachmentError('Fichier trop volumineux : 6 Mo maximum.')
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : null
      if (dataUrl) setAttachment({ name: file.name, mimeType: file.type, dataUrl })
    }
    reader.onerror = () => setAttachmentError('Impossible de lire ce fichier.')
    reader.readAsDataURL(file)
  }, [setAttachment])

  // Dictée transcrite dans la zone de saisie : le texte s'ajoute à ce qui est déjà
  // tapé, à relire avant l'envoi (contrairement au mode vocal, où l'envoi est auto).
  // La transcription arrive après coup : on lit le brouillon du moment, pas celui
  // du début d'enregistrement.
  const draftRef = useRef(input)
  useEffect(() => { draftRef.current = input }, [input])
  const handleDictationText = useCallback((text: string) => {
    const draft = draftRef.current.trimEnd()
    setInput(draft ? `${draft} ${text}` : text)
  }, [setInput])
  const {
    isRecording: isRecordingDictation,
    isTranscribing: isTranscribingDictation,
    error: dictationError,
    start: startDictation,
    stop: stopDictation,
  } = useDictation(handleDictationText)

  // La hauteur suit le contenu, dans la limite CSS, sans perdre le brouillon.
  const resizeInput = useCallback(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [inputRef])

  useEffect(resizeInput, [input, resizeInput])

  useEffect(() => {
    if (voiceMode) return
    const el = inputRef.current
    if (!el) return
    if (!el.style.height) resizeInput()
    let previousWidth = el.clientWidth
    const resizeForWidth = () => {
      const width = el.clientWidth
      if (width === previousWidth) return
      previousWidth = width
      resizeInput()
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resizeForWidth)
    if (observer) observer.observe(el)
    else window.addEventListener('resize', resizeForWidth)
    return () => {
      observer?.disconnect()
      if (!observer) window.removeEventListener('resize', resizeForWidth)
    }
  }, [inputRef, resizeInput, voiceMode])

  const suggestions = getSarahSuggestions(pageCtx, permissionKeys)
  const sendingBlockedForReview = hasUncertainSubmission && !resendAuthorizedAfterCheck
  const pickSuggestion = (suggestion: SarahSuggestion) => {
    if (suggestion.dictate) {
      setInput(suggestion.prompt)
      inputRef.current?.focus()
      startDictation()
      return
    }
    send(suggestion.prompt)
  }
  if (presentation === 'app') {
    const welcomeOnly = messages.length <= 1 && (messages[0]?.id ?? 'welcome') === 'welcome' && !loading && !errorCode
    const greeting = welcomeOnly ? splitGreeting(messages[0]?.content ?? '') : null
    const composerState = loading ? 'sending' : errorCode ? 'error' : composerFocused ? 'focus' : 'ready'
    const canSend = (Boolean(input.trim()) || Boolean(attachment)) && !loading && !sendingBlockedForReview
    return (
      <div className={styles.appConversation} data-empty={welcomeOnly || undefined}>
        {voiceMode ? (
          <VoiceScreen onBack={() => changeVoiceMode(false)} pageCtx={pageCtx} pathname={pathname} userName={userName} send={send} presentation="app" />
        ) : (
          <>
            <div className={styles.messages} role="log" aria-label="Conversation avec Sarah" aria-live="polite">
              {greeting ? (
                <SarahHero
                  firstName={firstName(userName)}
                  context={pageCtx.label}
                  lead={greeting.lead}
                  brief={greeting.brief}
                  onPick={line => send(`Occupe-toi de ça : ${line}`)}
                  disabled={sendingBlockedForReview}
                />
              ) : (
                messages.map(message => (
                  <Bubble
                    key={message.id}
                    msg={message}
                    onConfirm={confirmAction}
                    onReject={rejectAction}
                    presentation="app"
                  />
                ))
              )}
              {loading && <TypingDots presentation="app" />}
              {errorCode && (
                <ErrorBanner
                  code={errorCode}
                  presentation="app"
                  resultUncertain={hasUncertainSubmission}
                  hasFailedSubmission={hasFailedSubmission}
                  resendAuthorizedAfterCheck={resendAuthorizedAfterCheck}
                  onAuthorizeResend={authorizeResendAfterCheck}
                />
              )}
              <div ref={bottomRef} />
            </div>

            <div className={styles.dock}>
              {welcomeOnly && !input.trim() && !attachment && suggestions.length > 0 && (
                <div className={styles.suggestions} role="group" aria-label="Demandes rapides pour cette page">
                  {suggestions.map(suggestion => (
                    <button
                      key={suggestion.label}
                      type="button"
                      className={styles.suggestion}
                      data-magic={suggestion.dictate || undefined}
                      onClick={() => pickSuggestion(suggestion)}
                      disabled={loading || sendingBlockedForReview}
                      aria-label={suggestion.dictate ? `${suggestion.label} : démarrer la dictée` : `Demander à Sarah : ${suggestion.label}`}
                    >
                      <span className={styles.suggestionLabel}>
                        {suggestion.dictate && <Mic size={14} aria-hidden="true" />}
                        {suggestion.label}
                      </span>
                      <span className={styles.suggestionPrompt}>{suggestion.hint ?? suggestion.prompt}</span>
                    </button>
                  ))}
                </div>
              )}

              <div className={styles.composer} data-state={composerState}>
                <label className={styles.composerLabel} htmlFor="sarah-message">Votre demande</label>
                <div className={styles.composerSurface} data-state={composerState}>
                  {attachmentError && <p className={styles.composerError} role="alert">{attachmentError}</p>}
                  {dictationError && <p className={styles.composerError} role="alert">{dictationError}</p>}
                  {attachment && (
                    <div className={styles.attachment}>
                      {attachment.mimeType === 'application/pdf'
                        ? <span className={styles.attachmentIcon}><FileText size={16} aria-hidden="true" /></span>
                        : attachment.dataUrl.startsWith('data:image')
                          ? <img src={attachment.dataUrl} alt="" className={styles.attachmentPreview} />
                          : <span className={styles.attachmentIcon}><ImageIcon size={16} aria-hidden="true" /></span>}
                      <span className={styles.attachmentName}>{attachment.name}</span>
                      <button
                        type="button"
                        className={styles.attachmentRemove}
                        onClick={() => setAttachment(null)}
                        aria-label="Retirer la pièce jointe"
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                  <textarea
                    id="sarah-message"
                    ref={inputRef}
                    value={input}
                    onChange={event => setInput(event.target.value)}
                    onKeyDown={onKey}
                    onFocus={() => setComposerFocused(true)}
                    onBlur={() => setComposerFocused(false)}
                    placeholder={loading ? 'Sarah s’en occupe' : 'Un devis, une relance, un planning'}
                    rows={1}
                    readOnly={loading || sendingBlockedForReview}
                    aria-busy={loading || undefined}
                    enterKeyHint="send"
                    className={styles.composerInput}
                    aria-label="Votre demande"
                  />
                  <div className={styles.composerActions}>
                    <input ref={fileInputRef} type="file" accept={ATTACHMENT_ACCEPT} className="hidden" onChange={onPickFile} />
                    <button
                      type="button"
                      className={styles.chip}
                      onClick={() => fileInputRef.current?.click()}
                      disabled={loading || sendingBlockedForReview}
                      aria-label="Joindre une image ou un PDF"
                      title="Joindre une image ou un PDF"
                    >
                      <Paperclip size={14} aria-hidden="true" />
                      <span>Joindre</span>
                    </button>
                    <button
                      type="button"
                      className={styles.chip}
                      data-active={isRecordingDictation || undefined}
                      onClick={isRecordingDictation ? stopDictation : startDictation}
                      disabled={loading || isTranscribingDictation || sendingBlockedForReview}
                      aria-label={isRecordingDictation ? 'Arrêter la dictée' : 'Dicter un message'}
                      title={isRecordingDictation ? 'Arrêter la dictée' : 'Dicter un message'}
                    >
                      {isTranscribingDictation
                        ? <Loader2 size={14} className={styles.spin} aria-hidden="true" />
                        : <AudioLines size={14} aria-hidden="true" />}
                      <span>{isRecordingDictation ? 'Arrêter' : 'Dicter'}</span>
                    </button>
                    <button
                      type="button"
                      className={styles.chip}
                      onClick={() => changeVoiceMode(true)}
                      disabled={loading || sendingBlockedForReview}
                      aria-label="Ouvrir la conversation vocale avec Sarah"
                      title="Parler en direct avec Sarah"
                    >
                      <Mic size={14} aria-hidden="true" />
                      <span>Parler</span>
                    </button>
                    <button
                      type="button"
                      className={styles.sendButton}
                      data-ready={canSend || undefined}
                      data-sending={loading || undefined}
                      onClick={() => send()}
                      disabled={!canSend}
                      aria-label="Envoyer votre demande à Sarah"
                      title="Envoyer (Entrée)"
                    >
                      {loading
                        ? <Loader2 size={16} className={styles.spin} aria-hidden="true" />
                        : <ArrowUp size={16} strokeWidth={2.4} aria-hidden="true" />}
                    </button>
                  </div>
                </div>
              </div>
              <p className={styles.footnote}>Sarah prépare, tu valides. Rien ne part sans ton accord.</p>
            </div>
          </>
        )}
      </div>
    )

  }
  return (
    <>
      <header className="flex items-center gap-3 px-4 py-3 flex-shrink-0"
        style={{
          borderBottom: '1px solid var(--sarah-divider)',
          background: 'linear-gradient(to bottom, var(--sarah-header-top), var(--sarah-header-bot))',
        }}>
        <SarahAvatar size={38} pulse={loading} />
        <div className="flex-1 min-w-0">
          <p className="font-bold text-sm leading-tight" style={{ color: 'var(--sarah-header-title, rgb(var(--accent-primary)))' }}>Sarah</p>
          <p className="text-[11px] leading-tight opacity-50 truncate">
            {loading ? 'Sarah prépare une réponse' : pageCtx.label}
          </p>
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          <button
            onClick={() => changeVoiceMode(true)}
            className="min-h-11 px-2 rounded-xl flex items-center gap-1.5 transition-opacity hover:opacity-100"
            style={{ opacity: 0.7 }}
            aria-label="Ouvrir la conversation vocale avec Sarah"
            title="Ouvrir le mode vocal"
          >
            <Mic size={15} aria-hidden="true" />
            <span className="text-xs">Mode vocal</span>
          </button>
          <button onClick={onClose} className="min-h-11 min-w-11 rounded-xl opacity-60 hover:opacity-90 transition-opacity" aria-label="Fermer Sarah">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </header>

      {voiceMode ? (
        <VoiceScreen
          onBack={() => changeVoiceMode(false)}
          pageCtx={pageCtx}
          pathname={pathname}
          userName={userName}
          send={send}
          presentation="legacy"
        />
      ) : (
        <>
          <div className="flex-1 min-h-0 overflow-y-auto py-4 space-y-4 px-4" role="log" aria-label="Conversation avec Sarah" aria-live="polite">
            {messages.map(message => (
              <Bubble
                key={message.id}
                msg={message}
                onConfirm={confirmAction}
                onReject={rejectAction}
                presentation="legacy"
              />
            ))}
            {loading && <TypingDots presentation="legacy" />}
            {errorCode && (
              <ErrorBanner
                code={errorCode}
                presentation="legacy"
                resultUncertain={hasUncertainSubmission}
                hasFailedSubmission={hasFailedSubmission}
                resendAuthorizedAfterCheck={resendAuthorizedAfterCheck}
                onAuthorizeResend={authorizeResendAfterCheck}
              />
            )}
            <div ref={bottomRef} />
          </div>

          {showVoiceHint && (
            <div className="mx-3 mb-1.5 flex items-center gap-2 rounded-xl px-3 py-2 flex-shrink-0"
              style={{ background: 'rgba(255,159,28,0.07)', border: '1px solid rgba(255,159,28,0.22)' }}>
              <Mic size={13} className="text-accent flex-shrink-0" aria-hidden="true" />
              <button onClick={() => dismissVoiceHint(true)}
                className="min-h-11 flex-1 text-left text-[11px] leading-snug opacity-75 hover:opacity-100 transition-opacity">
                Tu peux aussi parler à Sarah : ouvrir le mode vocal.
              </button>
              <button onClick={() => dismissVoiceHint(false)}
                className="min-h-11 min-w-11 rounded-lg opacity-50 hover:opacity-80 transition-opacity"
                title="Masquer" aria-label="Masquer le conseil vocal">
                <X size={11} aria-hidden="true" />
              </button>
            </div>
          )}

          {!input.trim() && !attachment && suggestions.length > 0 && (
            <div className="flex gap-1.5 px-3 pb-1 overflow-x-auto flex-shrink-0 scrollbar-none" role="group" aria-label="Questions fréquentes sur cette page">
              {suggestions.map(suggestion => (
                <button
                  key={suggestion.label}
                  onClick={() => pickSuggestion(suggestion)}
                  disabled={loading || sendingBlockedForReview}
                  aria-label={`Demander à Sarah : ${suggestion.label}`}
                  className="flex-shrink-0 min-h-11 text-[11px] px-2.5 py-1 rounded-full border transition-all whitespace-nowrap disabled:opacity-40"
                  style={{ borderColor: 'var(--sarah-divider)', color: 'inherit', opacity: 0.75 }}
                >
                  {suggestion.label}
                </button>
              ))}
            </div>
          )}

          <div className="flex-shrink-0 px-3 pb-3 pt-1.5" style={{ borderTop: '1px solid var(--sarah-divider)' }}>
            <label htmlFor="sarah-legacy-message" className="block text-[11px] font-semibold mb-1 opacity-70">Votre demande</label>
            {attachmentError && <p className="text-[11px] px-1 pb-1.5 text-danger" role="alert">{attachmentError}</p>}
            {dictationError && <p className="text-[11px] px-1 pb-1.5 text-danger" role="alert">{dictationError}</p>}
            {attachment && (
              <div className="flex items-center gap-2 mb-1.5 px-2.5 py-1.5 rounded-xl"
                style={{ background: 'rgba(255,159,28,0.08)', border: '1px solid rgba(255,159,28,0.25)' }}>
                {attachment.mimeType === 'application/pdf'
                  ? <FileText size={13} className="flex-shrink-0 text-accent" aria-hidden="true" />
                  : attachment.dataUrl.startsWith('data:image')
                    ? <img src={attachment.dataUrl} alt="" className="w-6 h-6 rounded-md object-cover flex-shrink-0" />
                    : <ImageIcon size={13} className="flex-shrink-0 text-accent" aria-hidden="true" />}
                <span className="flex-1 text-[11px] truncate opacity-75">{attachment.name}</span>
                <button onClick={() => setAttachment(null)} className="min-h-11 min-w-11 rounded-lg opacity-60 hover:opacity-90" title="Retirer la pièce jointe" aria-label="Retirer la pièce jointe">
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            )}
            <div className="flex flex-col gap-2 rounded-2xl px-3 py-2.5"
              style={{ background: 'var(--sarah-input-bg)', border: '1px solid var(--sarah-input-border)', boxShadow: 'var(--sarah-input-shadow)' }}>
              <textarea
                id="sarah-legacy-message"
                ref={inputRef}
                value={input}
                onChange={event => setInput(event.target.value)}
                onKeyDown={onKey}
                placeholder="Pose une question ou décris le travail à faire"
                rows={1}
                disabled={loading}
                readOnly={sendingBlockedForReview}
                className="w-full bg-transparent resize-none outline-none text-base leading-relaxed placeholder:opacity-50 self-center overflow-y-auto"
                style={{ minHeight: 44, maxHeight: 160, caretColor: 'rgb(var(--accent-primary))', color: 'inherit' }}
                aria-label="Votre demande"
              />
              <div className="flex items-center justify-between gap-1">
                <input ref={fileInputRef} type="file" accept={ATTACHMENT_ACCEPT} className="hidden" onChange={onPickFile} />
                <div className="flex items-center gap-1">
                  <button onClick={() => fileInputRef.current?.click()} disabled={loading || sendingBlockedForReview}
                    className="min-h-11 min-w-11 rounded-lg opacity-60 hover:opacity-100 transition-opacity disabled:opacity-30"
                    aria-label="Joindre une image ou un PDF" title="Joindre une image ou un PDF">
                    <Paperclip size={16} aria-hidden="true" />
                  </button>
                  <button
                    onClick={isRecordingDictation ? stopDictation : startDictation}
                    disabled={loading || isTranscribingDictation || sendingBlockedForReview}
                    className="min-h-11 min-w-11 rounded-lg transition-opacity disabled:opacity-30"
                    style={isRecordingDictation ? { color: 'rgb(var(--danger))', opacity: 1 } : { opacity: 0.65 }}
                    aria-label={isRecordingDictation ? 'Arrêter la dictée' : 'Dicter un message'}
                    title={isRecordingDictation ? 'Arrêter la dictée' : 'Dicter un message'}
                  >
                    {isTranscribingDictation ? <Loader2 size={16} aria-hidden="true" /> : <AudioLines size={16} aria-hidden="true" />}
                  </button>
                  <button onClick={() => changeVoiceMode(true)} disabled={loading || sendingBlockedForReview}
                    className="min-h-11 min-w-11 rounded-lg opacity-60 hover:opacity-100 transition-opacity disabled:opacity-30"
                    aria-label="Ouvrir la conversation vocale avec Sarah" title="Mode vocal">
                    <Mic size={16} aria-hidden="true" />
                  </button>
                </div>
                <button onClick={() => send()} disabled={(!input.trim() && !attachment) || loading || sendingBlockedForReview}
                  className="min-h-11 min-w-11 px-3 rounded-xl text-accent hover:bg-accent/10 active:scale-95 transition-transform disabled:opacity-30"
                  aria-label="Envoyer votre demande à Sarah" title="Envoyer">
                  <Send size={16} aria-hidden="true" />
                </button>
              </div>
            </div>
            <p className="text-[10px] text-center mt-1.5 opacity-35 hidden sm:block select-none">Entrée pour envoyer - Maj+Entrée pour saut de ligne</p>
          </div>
        </>
      )}
    </>
  )
}


type SarahConversationProps = {
  pageCtx: PageContext
  pathname: string
  userName: string | null
  alertCount: number
  alerts?: SarahAlerts | null
  permissionKeys: readonly string[]
  autoBriefOnOpen: boolean
  highlightedActionId?: string | null
  initialText?: string
  initialTextRequest: number
  presentation: 'app' | 'legacy'
  onClose: () => void
  onVoiceModeChange: (value: boolean) => void
}

function SarahConversation({
  pageCtx,
  pathname,
  userName,
  alertCount,
  alerts,
  permissionKeys,
  autoBriefOnOpen,
  highlightedActionId,
  initialText,
  initialTextRequest,
  presentation,
  onClose,
  onVoiceModeChange,
}: SarahConversationProps) {
  const logic = useDrawerLogic({
    pageCtx,
    pathname,
    userName,
    alertCount,
    alerts,
    permissionKeys,
    autoBriefOnOpen,
    highlightedActionId,
    initialText,
    initialTextRequest,
  })

  return (
    <PanelContent
      pageCtx={pageCtx}
      pathname={pathname}
      userName={userName}
      permissionKeys={permissionKeys}
      presentation={presentation}
      onClose={onClose}
      onVoiceModeChange={onVoiceModeChange}
      {...logic}
    />
  )
}

// ─── Widget principal ─────────────────────────────────────────────────────────

export function SarahWidget({ userName, permissionKeys, alertCount = 0, alerts = null }: {
  userName: string | null
  permissionKeys: readonly string[]
  alertCount?: number
  alerts?: SarahAlerts | null
}) {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const queryString = searchParams.toString()
  const fullPath = queryString ? `${pathname}?${queryString}` : pathname
  const highlightedActionId = searchParams.get('sarahActionId')
  const isLegacy = pathname === '/orsayn' || pathname.startsWith('/orsayn/')
  const [isOpen, setIsOpen] = useState(false)
  const [pageCtx, setPageCtx] = useState<PageContext>({ label: 'Atelier', context: null })
  const [autoBrief, setAutoBrief] = useState(false)
  const [viewedAlertSignature, setViewedAlertSignature] = useState<string | null>(null)
  const [legacyVoiceMode, setLegacyVoiceMode] = useState(false)
  const [openRequest, setOpenRequest] = useState<{ id: number; initialText?: string }>({ id: 0 })
  const openRequestIdRef = useRef(0)

  const alertSignature = buildAlertSignature(alerts, alertCount)
  const markAlertsViewed = useCallback(() => {
    if (alertCount <= 0) return
    setViewedAlertSignature(alertSignature)
    if (typeof window !== 'undefined') localStorage.setItem(ALERTS_SEEN_KEY, alertSignature)
  }, [alertCount, alertSignature])

  const clearInitialText = useCallback(() => {
    setOpenRequest({ id: ++openRequestIdRef.current })
  }, [])

  const openNormal = useCallback(() => {
    setAutoBrief(false)
    clearInitialText()
    markAlertsViewed()
    setIsOpen(true)
  }, [clearInitialText, markAlertsViewed])

  const openWithBrief = useCallback(() => {
    setAutoBrief(true)
    clearInitialText()
    markAlertsViewed()
    setIsOpen(true)
  }, [clearInitialText, markAlertsViewed])

  const close = useCallback(() => {
    setIsOpen(false)
    setAutoBrief(false)
    setLegacyVoiceMode(false)
  }, [])

  const ctxValue: SarahCtxValue = { open: openNormal, close, isOpen }

  useEffect(() => {
    setViewedAlertSignature(localStorage.getItem(ALERTS_SEEN_KEY))
  }, [isLegacy])

  useEffect(() => {
    let dead = false
    fetch(`/api/sarah/page-context?pathname=${encodeURIComponent(fullPath)}`)
      .then(response => response.json())
      .then((context: PageContext) => { if (!dead) setPageCtx(context) })
      .catch(() => {})
    return () => { dead = true }
  }, [fullPath])

  useEffect(() => {
    if (!highlightedActionId) return
    setAutoBrief(false)
    clearInitialText()
    setIsOpen(true)
  }, [clearInitialText, highlightedActionId])

  useEffect(() => {
    if (isLegacy) return
    function onSarahOpen(event: Event) {
      const detail = event instanceof CustomEvent
        ? event.detail as { initialText?: unknown } | undefined
        : undefined
      const initialText = typeof detail?.initialText === 'string' ? detail.initialText : undefined
      setOpenRequest({
        id: ++openRequestIdRef.current,
        ...(initialText !== undefined ? { initialText } : {}),
      })
      setAutoBrief(false)
      markAlertsViewed()
      setIsOpen(true)
    }
    window.addEventListener('sarah-open', onSarahOpen)
    return () => window.removeEventListener('sarah-open', onSarahOpen)
  }, [isLegacy, markAlertsViewed])

  const showBadge = (isLegacy || hasSarahUiPermission(permissionKeys, 'dashboard.view')) && alertCount > 0 && !isOpen && viewedAlertSignature !== alertSignature

  return (
    <SarahCtx.Provider value={ctxValue}>
      {isLegacy ? (
        <SarahLegacyChrome
          Avatar={SarahAvatar}
          open={isOpen}
          onOpen={openNormal}
          onOpenWithBrief={openWithBrief}
          onClose={close}
          alertCount={alertCount}
          showBadge={showBadge}
          voiceMode={legacyVoiceMode}
          highlightedActionId={highlightedActionId}
        >
          {isOpen ? (
            <SarahConversation
              pageCtx={pageCtx}
              pathname={pathname}
              userName={userName}
              alertCount={alertCount}
              alerts={alerts}
              permissionKeys={permissionKeys}
              autoBriefOnOpen={autoBrief}
              highlightedActionId={highlightedActionId}
              initialText={openRequest.initialText}
              initialTextRequest={openRequest.id}
              presentation="legacy"
              onClose={close}
              onVoiceModeChange={setLegacyVoiceMode}
            />
          ) : null}
        </SarahLegacyChrome>
      ) : (
        <SarahSheet open={isOpen} onOpenChange={nextOpen => { if (!nextOpen) close() }}>
          {isOpen ? (
            <SarahConversation
              pageCtx={pageCtx}
              pathname={pathname}
              userName={userName}
              alertCount={alertCount}
              alerts={alerts}
              permissionKeys={permissionKeys}
              autoBriefOnOpen={autoBrief}
              highlightedActionId={highlightedActionId}
              initialText={openRequest.initialText}
              initialTextRequest={openRequest.id}
              presentation="app"
              onClose={close}
              onVoiceModeChange={setLegacyVoiceMode}
            />
          ) : null}
        </SarahSheet>
      )}
    </SarahCtx.Provider>
  )
}

// ─── Aperçu du catalogue de design (développement seulement) ─────────────────
// Le vrai panneau, branché sur un faux moteur : aucune requête, aucune donnée réelle.

export type SarahPreviewScenario = 'accueil' | 'brief' | 'conversation'

const PREVIEW_PERMISSIONS = ['dashboard.view', 'quotes.view', 'quotes.create', 'invoices.view', 'chantiers.view']

export function SarahPanelPreview({ scenario, userName = 'Karim Benali' }: { scenario: SarahPreviewScenario; userName?: string | null }) {
  const pageCtx: PageContext = { label: 'Accueil · Atelier Benali', context: null }
  const greeting = buildGreeting(
    pageCtx,
    userName,
    scenario === 'brief' ? 3 : 0,
    scenario === 'brief' ? { overdueInvoices: 2, pendingQuotes: 1, planningToday: 3 } : null,
    PREVIEW_PERMISSIONS,
  )
  const initial: Message[] = scenario === 'conversation'
    ? [
        { id: 'welcome', role: 'sarah', content: greeting, timestamp: new Date(Date.now() - 120_000) },
        { id: 'u1', role: 'user', content: 'Prépare un devis salle de bain pour Mme Martin, 6 m², carrelage et douche italienne.', timestamp: new Date(Date.now() - 90_000), deliveryStatus: 'sent' },
        {
          id: 's1',
          role: 'sarah',
          content: 'J’ai préparé 7 lignes à partir de ton catalogue : dépose, ragréage, receveur extra-plat, paroi, carrelage 60×60, faïence, évacuation. Total 6 240 € HT.',
          timestamp: new Date(Date.now() - 60_000),
          action: { type: 'create_quote', label: 'Créer le devis Martin', description: '7 lignes, 6 240 € HT, TVA 10 %. Tu pourras tout modifier dans l’éditeur.', risk: 'medium' },
        },
      ]
    : [{ id: 'welcome', role: 'sarah', content: greeting, timestamp: new Date() }]
  const [messages, setMessages] = useState<Message[]>(initial)
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [voiceMode, setVoiceMode] = useState(false)
  const [attachment, setAttachment] = useState<PendingAttachment | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => { bottomRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }) }, [messages, loading])

  const send = useCallback((override?: string) => {
    const text = (override ?? input).trim() || (attachment ? 'Regarde cette pièce jointe et dis-moi ce qu’on peut en faire.' : '')
    if (!text) return
    setMessages(prev => [...prev, { id: `u${prev.length}`, role: 'user', content: text, timestamp: new Date(), deliveryStatus: 'sent' }])
    setInput('')
    setAttachment(null)
    setLoading(true)
    window.setTimeout(() => {
      setLoading(false)
      setMessages(prev => [...prev, {
        id: `s${prev.length}`,
        role: 'sarah',
        content: 'C’est prêt. J’ai repéré 5 lignes et un point à vérifier : la surface de faïence.',
        timestamp: new Date(),
        action: { type: 'create_quote', label: 'Créer le devis', description: '5 lignes, 3 980 € HT. Modifiable dans l’éditeur.', risk: 'medium' },
      }])
    }, 1600)
  }, [attachment, input])

  const settle = useCallback((id: string, confirmed: boolean) => {
    setMessages(prev => prev.map(message => message.id === id && message.action ? { ...message, action: { ...message.action, confirmed } } : message))
  }, [])

  return (
    <PanelContent
      pageCtx={pageCtx}
      pathname="/dashboard"
      userName={userName}
      permissionKeys={PREVIEW_PERMISSIONS}
      presentation="app"
      onClose={() => {}}
      onVoiceModeChange={() => {}}
      loading={loading}
      errorCode={null}
      messages={messages}
      voiceMode={voiceMode}
      input={input}
      setInput={setInput}
      onKey={event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send() } }}
      send={send}
      authorizeResendAfterCheck={() => {}}
      hasFailedSubmission={false}
      hasUncertainSubmission={false}
      resendAuthorizedAfterCheck={false}
      setVoiceMode={setVoiceMode}
      inputRef={inputRef}
      bottomRef={bottomRef}
      confirmAction={id => settle(id, true)}
      rejectAction={id => settle(id, false)}
      attachment={attachment}
      setAttachment={setAttachment}
    />
  )
}
