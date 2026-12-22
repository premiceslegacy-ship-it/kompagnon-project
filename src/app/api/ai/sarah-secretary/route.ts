import { createHash } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentOrganizationId } from '@/lib/data/queries/clients'
import { getBusinessContext, formatBusinessContextForPrompt } from '@/lib/ai/business-context'
import { getEnvironmentContext, formatEnvironmentForPrompt, normalizeCountry } from '@/lib/ai/environment-context'
import { verifyOfficialRule, formatOfficialRuleCheckForTool } from '@/lib/ai/official-rule-check'
import { makeOfficialRuleModelCall } from '@/lib/ai/official-rule-model'
import { formatSarahVoiceRules, SARAH_VOICE_REMINDER } from '@/lib/ai/sarah-voice'
import { AIModuleDisabledError, AIProviderCreditError, AIRateLimitError, callAI } from '@/lib/ai/callAI'
import { AIQuotaExceededError } from '@/lib/quota'
import { dateParis, todayParis } from '@/lib/utils'
import { fetchRAGContext } from '@/lib/ai/rag'
import { generateEmbedding } from '@/lib/ai/embeddings'
import { hasPermission } from '@/lib/data/queries/membership'
import { deepLinkForSarahAction, proposeSarahAction, findClientIdForSarahDraft, confirmSarahActionAuto, resolveSarahActionRisk, SARAH_SERVER_TRUSTED_USER_INPUT_FIELD, normalizeSarahActionType } from '@/lib/sarah/actions'
import { prepareSarahAction, SARAH_PREPARED_ACTION_TYPES } from '@/lib/sarah/proposal-prep'
import { findReplacementCandidates, findPlanningConflicts, findMissingPointages } from '@/lib/data/mutations/planning-agent'
import { getMemberAbsences } from '@/lib/data/mutations/absences'
import { getDashboardStats } from '@/lib/data/queries/dashboard'
import { CLIENT_NAME_JOIN, clientNameFromJoin } from '@/lib/client'
import { getRecurringInvoices } from '@/lib/data/queries/recurring'
import { getReceivedInvoices } from '@/lib/data/queries/received-invoices'
import { QUOTE_STATUS_LABELS } from '@/lib/status-labels'

// Les tables quotes/invoices/chantiers n'ont pas de colonne client_name :
// le nom se résout via la relation clients (voir clientNameFromJoin).
const CLIENT_JOIN = 'client:clients(company_name, first_name, last_name, contact_name, email)'

export const dynamic = 'force-dynamic'

// Sarah exécute des actions métier réelles (devis, factures, planning) où une
// fuite de contexte ou une hallucination coûte cher en confiance : on utilise
// donc un modèle plus capable que le Flash utilisé par les autres agents IA
// de l'app, cohérent avec le fallback déjà en place sur analyze-quote /
// scan-receipt / measure-plan pour les cas sensibles.
// Testé le 19 juillet 2026 : claude-haiku-4.5 (3x moins cher) régresse sur la
// fuite de contexte entre tours (mélange la demande précédente dans sa réponse),
// le défaut précisément corrigé par le passage à Sonnet. On reste sur Sonnet ;
// le levier de coût est la réduction du contexte injecté, pas le modèle.
const MODEL = 'anthropic/claude-sonnet-4-6'

// ─── Tool definitions ─────────────────────────────────────────────────────────

const SARAH_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'save_memory',
      description: 'Mémoriser un fait concret et réutilisable qui changera une décision future (un prix, un délai, une préférence récurrente, une règle de fonctionnement). À appeler quand l\'utilisateur dit explicitement "rappelle-toi", "note bien", "retiens que". Ne mémorise jamais un résumé de conversation, un fait ponctuel sans suite (une seule commande, un événement isolé) ou une généralité vague ("le client est sympa", "on a parlé du chantier X"). Si le fait n\'est pas quelque chose que tu pourrais réutiliser concrètement dans 3 mois pour une décision précise, ne le mémorise pas.',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Le fait à mémoriser, formulé de façon claire, autonome et actionnable (ex: "Le client Dupont paie systématiquement en retard de 30 jours", "Le tarif horaire negocié avec le sous-traitant Martin est de 45€/h").' },
          type: {
            type: 'string',
            enum: ['client_info', 'preference', 'process', 'habit', 'note'],
            description: 'Catégorie du souvenir.',
          },
        },
        required: ['content', 'type'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_client',
      description: 'Rechercher un client par nom, société ou email quand il n\'est pas dans les 10 clients récents du contexte. Utiliser quand l\'utilisateur mentionne un client spécifique introuvable dans la liste.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Nom, société ou email du client à rechercher.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verify_official_rule',
      description: 'Vérifier une règle fiscale, sociale ou légale française (taux de TVA, seuil, condition d\'un taux réduit, mention légale obligatoire, assurance obligatoire, délai légal) sur des sources officielles recoupées (légifrance, bofip, impots.gouv.fr, service-public.fr, urssaf). OBLIGATOIRE avant d\'énoncer un taux, un seuil ou une condition de ce type : ne réponds jamais de mémoire. Prend 15 à 30 secondes.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'La question précise à vérifier, avec le contexte utile (type de travaux, type de logement, date, statut de l\'entreprise). Ex: "Taux de TVA applicable à des travaux de remplacement de chauffe-eau dans un logement achevé depuis plus de deux ans, chez un particulier."' },
        },
        required: ['question'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_catalog',
      description: 'Rechercher des prestations, matériaux ou taux de main-d\'œuvre par nom, référence ou catégorie. Utiliser dès qu\'une question porte sur un prix, une référence catalogue, ou avant de proposer une ligne dans draft_quote/draft_invoice. Le catalogue n\'est plus injecté en permanence dans le contexte.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Nom, référence ou catégorie à rechercher.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_replacement_candidates',
      description: 'Chercher qui peut remplacer un membre absent sur un chantier à une date et un horaire donnés. Exclut automatiquement les membres déjà occupés ou déclarés absents sur cette période. Utiliser avant de proposer un remplacement, jamais en devinant une disponibilité.',
      parameters: {
        type: 'object',
        properties: {
          chantierId: { type: 'string', description: 'ID du chantier concerné (utiliser les IDs [CHANTIER:...] du contexte).' },
          plannedDate: { type: 'string', description: 'Date du créneau au format YYYY-MM-DD.' },
          startTime: { type: 'string', description: 'Heure de début HH:MM, si connue.' },
          endTime: { type: 'string', description: 'Heure de fin HH:MM, si connue.' },
          excludeMemberId: { type: 'string', description: 'ID du membre absent à ne pas proposer comme remplaçant.' },
        },
        required: ['chantierId', 'plannedDate'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_planning_conflicts',
      description: 'Détecter les conflits de planning (même membre ou équipe affecté sur deux créneaux qui se chevauchent) sur une période donnée. Utiliser quand l\'utilisateur demande un point sur les conflits ou avant de préparer un planning cohérent.',
      parameters: {
        type: 'object',
        properties: {
          fromDate: { type: 'string', description: 'Date de début YYYY-MM-DD.' },
          toDate: { type: 'string', description: 'Date de fin YYYY-MM-DD.' },
        },
        required: ['fromDate', 'toDate'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_missing_pointages',
      description: 'Lister les créneaux planifiés à une date donnée qui n\'ont pas encore de pointage associé. Ne signifie pas que la personne était absente : signale uniquement une absence de pointage à vérifier.',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'Date au format YYYY-MM-DD.' },
        },
        required: ['date'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_overdue_tasks',
      description: 'Lister toutes les tâches chantier en retard (échéance dépassée, non terminées), tous chantiers confondus. Le contexte général n\'en affiche que les 8 premières : utilise toujours cet outil pour répondre précisément à une question sur les tâches en retard ou pour confirmer qu\'il n\'y en a aucune, plutôt que de te fier au seul contexte.',
      parameters: {
        type: 'object',
        properties: {
          chantierId: { type: 'string', description: 'Limiter à un chantier précis (optionnel).' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_member_absences',
      description: 'Vérifier les absences déjà déclarées pour un membre ou sur une période, avant de proposer un remplacement ou de répondre sur la disponibilité de quelqu\'un.',
      parameters: {
        type: 'object',
        properties: {
          memberId: { type: 'string', description: 'ID du membre à vérifier, si connu.' },
          fromDate: { type: 'string', description: 'Début de la période YYYY-MM-DD.' },
          toDate: { type: 'string', description: 'Fin de la période YYYY-MM-DD.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_documents',
      description: 'Rechercher des devis ou des factures par référence, nom de client ou statut, au-delà des documents récents du contexte. Utiliser dès que l\'utilisateur mentionne un devis ou une facture introuvable dans le contexte.',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['quote', 'invoice', 'both'], description: 'Type de document recherché.' },
          query: { type: 'string', description: 'Référence, numéro ou nom de client.' },
          status: { type: 'string', description: 'Filtre statut facultatif : draft, sent, viewed, signed, refused, paid, partial, overdue.' },
        },
        required: ['kind'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_chantier_details',
      description: 'Obtenir le détail complet d\'un chantier : tâches et leur état, planning à venir, dernières notes, dépenses, heures pointées. Utiliser pour toute question précise sur un chantier donné (avancement, ce qui reste à faire, coûts, heures), y compris si le chantier n\'est pas dans le contexte : la recherche par nom fonctionne.',
      parameters: {
        type: 'object',
        properties: {
          chantierId: { type: 'string', description: 'ID du chantier si connu (IDs [CHANTIER:...] du contexte).' },
          query: { type: 'string', description: 'Nom (même partiel) du chantier si l\'ID n\'est pas connu.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_client_overview',
      description: 'Obtenir en un seul appel la situation complète d\'un client précis : ses chantiers actifs, ses factures en attente ou en retard, ses devis en attente. Utiliser systématiquement dès que la question porte sur "ce client a-t-il des factures / chantiers / devis en cours" ou toute question croisant plusieurs sujets pour un même client nommé, plutôt que d\'enchaîner get_chantier_details et search_documents séparément.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Nom, société ou email du client à vérifier.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_financial_summary',
      description: 'Donner le chiffre facturé TTC, l\'encaissé, les devis en attente et le nombre de chantiers en cours sur un mois donné. Utiliser pour toute question sur le CA, la facturation, les encaissements ou le nombre de chantiers actifs. Ce sont les mêmes chiffres que ceux affichés sur le tableau de bord.',
      parameters: {
        type: 'object',
        properties: {
          month: { type: 'string', description: 'Mois au format YYYY-MM. Si absent, le mois courant est utilisé.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_quote_lines',
      description: 'Lister les lignes d\'un devis (quantité, prix unitaire HT) avec leur identifiant. À appeler avant de proposer quote_item_update ou quote_item_remove, pour retrouver la bonne ligne, et pour répondre à « qu\'y a-t-il dans ce devis ».',
      parameters: {
        type: 'object',
        properties: {
          quote_id: { type: 'string', description: 'Identifiant du devis (UUID), obtenu avec search_documents ou le contexte de la page.' },
        },
        required: ['quote_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_recurring_invoices',
      description: 'Lister les facturations récurrentes (abonnements, forfaits mensuels) avec leur prochaine date, leur état (active ou en pause) et leur identifiant. À appeler avant recurring_invoice_update.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_maintenance_contracts',
      description: 'Lister les contrats d\'entretien avec leur prochaine intervention et leurs dernières interventions (réalisées ou non, facturées ou non), avec identifiants. À appeler avant maintenance_intervention_create ou maintenance_intervention_bill.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_received_invoices',
      description: 'Donner les factures fournisseurs reçues : combien restent à traiter, lesquelles, et le total TTC. Utiliser pour « qu\'est-ce que je dois à mes fournisseurs », « des factures fournisseur à voir ». Lecture seule : la saisie d\'une facture fournisseur se fait dans Finances, avec son PDF.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
]

// ─── Tool execution ───────────────────────────────────────────────────────────

// Plafond par conversation : garde-fou contre le bruit/l'abus plutot qu'une
// vraie limite technique. Aligne sur MAX_TOOL_ROUNDS (voir plus bas) : une
// conversation peut legitimement contenir plusieurs faits distincts a
// retenir (un prix negocie ET une preference client, par exemple), la
// limite a 1 empechait ce cas courant.
const MAX_MEMORY_SAVES_PER_CONVERSATION = 3

// Extension future : seule Sarah a ce tool aujourd'hui. Chloe apprend
// automatiquement des corrections de prix (voir syncQuoteLearningEntry dans
// src/lib/data/mutations/document-memory.ts), mais Marco (chantier-assistant)
// n'a aucune memoire persistante. Pour lui donner un save_memory equivalent :
// dupliquer ce tool dans sa route API, ecrire en base avec type: 'marco_memory'
// (colonne `type` de company_memory, meme table que sarah_memory), et l'UI de
// gestion dans SettingsClient.tsx (section "Memoire des assistants IA")
// l'affichera automatiquement via memoryTypeLabel() sans modification
// supplementaire.
async function executeSarahTool(
  name: string,
  args: Record<string, unknown>,
  orgId: string,
  memorySavedThisConversation: { count: number },
  conversationId: string | null,
): Promise<string> {
  if (name === 'save_memory') {
    if (memorySavedThisConversation.count >= MAX_MEMORY_SAVES_PER_CONVERSATION) {
      return 'Nombre maximum de souvenirs enregistres pour cette conversation. Je retiens le reste pour la suite de l\'echange sans le memoriser durablement.'
    }

    const content = (args.content as string | undefined)?.trim()
    const type = (args.type as string | undefined) ?? 'note'

    if (!content || content.length < 10) {
      return 'Contenu trop court pour être mémorisé.'
    }

    // Vérifier doublon simple avant d'écrire (ilike sur content). Filtre sur
    // le meme conversationId + un debut de contenu proche : rattrape le cas
    // ou le process a redemarre entre deux appels d'outils (le compteur en
    // memoire ci-dessus repart alors a zero, la base garde la trace). Ne
    // bloque plus toute nouvelle sauvegarde des qu'une premiere existe pour
    // la conversation : plusieurs faits distincts par conversation sont
    // desormais legitimes (voir MAX_MEMORY_SAVES_PER_CONVERSATION).
    const admin = createAdminClient()
    if (conversationId) {
      const { data: alreadySavedInConversation } = await admin
        .from('company_memory')
        .select('id')
        .eq('organization_id', orgId)
        .eq('type', 'sarah_memory')
        .eq('metadata->>sarah_conversation_id', conversationId)
        .eq('is_active', true)
        .ilike('content', `%${content.slice(0, 40)}%`)
        .limit(1)

      if (alreadySavedInConversation?.length) {
        return 'Cette information est déjà dans ma mémoire pour cette conversation.'
      }
    }

    const { data: existing } = await admin
      .from('company_memory')
      .select('id')
      .eq('organization_id', orgId)
      .in('type', ['sarah_memory', type])
      .ilike('content', `%${content.slice(0, 40)}%`)
      .eq('is_active', true)
      .limit(1)

    if (existing && existing.length > 0) {
      return 'Cette information est déjà dans ma mémoire.'
    }

    const { data: insertedRow, error } = await admin.from('company_memory').insert({
      organization_id: orgId,
      type: 'sarah_memory',
      content,
      source: 'ai_extracted',
      confidence: 0.9,
      is_active: true,
      metadata: {
        memory_type: type,
        sarah_conversation_id: conversationId,
      },
      embedding: null, // Le cron embeddings vectorisera
    }).select('id').single()

    if (error) return 'Impossible de sauvegarder ce souvenir pour le moment.'

    // Tenter de générer l'embedding inline si la ligne est courte (< 500 chars)
    if (content.length <= 500 && insertedRow?.id) {
      const embedding = await generateEmbedding(content, orgId)
      if (embedding) {
        await admin.from('company_memory').update({ embedding }).eq('id', insertedRow.id)
      }
    }

    memorySavedThisConversation.count += 1
    return `Mémorisé : "${content}"`
  }

  if (name === 'search_client') {
    const query = (args.query as string | undefined)?.trim()
    if (!query) return 'Requête vide.'
    if (query.length < 2) return 'Requête trop courte.'
    if (query.length > 80) return 'Requête trop longue.'

    const supabase = await createClient()
    const escaped = query.replace(/[%_]/g, '\\$&')
    const pattern = `%${escaped}%`
    const columns = ['company_name', 'contact_name', 'email', 'first_name', 'last_name'] as const
    const results = await Promise.all(columns.map(column =>
      supabase
        .from('clients')
        .select('id, company_name, contact_name, first_name, last_name, email')
        .eq('organization_id', orgId)
        .ilike(column, pattern)
        .limit(5),
    ))
    let clients = Array.from(
      new Map(
        results
          .flatMap(result => result.data ?? [])
          .map(client => [client.id, client]),
      ).values(),
    )

    // "Jean Testeur Mixte" ne matche aucune colonne individuelle si
    // first_name="Jean" et last_name="Testeur Mixte" : ilike par colonne
    // séparée échoue sur un nom complet prénom+nom. On complète avec un
    // filtrage en mémoire sur la concaténation "prénom nom" / "nom prénom".
    if (clients.length === 0 && query.includes(' ')) {
      const { data: allClients } = await supabase
        .from('clients')
        .select('id, company_name, contact_name, first_name, last_name, email')
        .eq('organization_id', orgId)
        .limit(500)
      const needle = query.toLowerCase()
      clients = (allClients ?? []).filter(c => {
        const full1 = [c.first_name, c.last_name].filter(Boolean).join(' ').toLowerCase()
        const full2 = [c.last_name, c.first_name].filter(Boolean).join(' ').toLowerCase()
        return full1.includes(needle) || full2.includes(needle)
      })
    }

    clients = clients.slice(0, 5)

    if (!clients || clients.length === 0) {
      return `Aucun client trouvé pour "${query}".`
    }

    const lines = clients.map(c => {
      const name = c.company_name ?? [c.first_name, c.last_name].filter(Boolean).join(' ') ?? c.contact_name ?? c.email ?? '?'
      return `[${c.id}] ${name}${c.email ? ` (${c.email})` : ''}`
    })
    return `Clients trouvés :\n${lines.join('\n')}`
  }

  if (name === 'search_catalog') {
    const query = (args.query as string | undefined)?.trim()
    if (!query) return 'Requête vide.'
    if (query.length < 2) return 'Requête trop courte.'
    if (query.length > 80) return 'Requête trop longue.'

    const supabase = await createClient()
    // Une virgule dans la valeur (ex: "0,65mm") casse la syntaxe .or() de
    // PostgREST, qui l'utilise comme séparateur entre clauses : elle échoue
    // silencieusement (data: null, pas d'exception) sans le guillemetage.
    const pattern = `"%${query.replace(/[%_]/g, '\\$&')}%"`
    const [{ data: prestations }, { data: materials }, { data: laborRates }] = await Promise.all([
      supabase
        .from('prestation_types')
        .select('id, name, category, unit, base_price_ht, vat_rate')
        .eq('organization_id', orgId)
        .eq('is_active', true)
        .or(`name.ilike.${pattern},category.ilike.${pattern}`)
        .limit(8),
      supabase
        .from('materials')
        .select('id, name, reference, item_kind, category, unit, sale_price, vat_rate')
        .eq('organization_id', orgId)
        .eq('is_active', true)
        .or(`name.ilike.${pattern},reference.ilike.${pattern},category.ilike.${pattern}`)
        .limit(8),
      supabase
        .from('labor_rates')
        .select('id, designation, reference, category, unit, rate, cost_rate, vat_rate')
        .eq('organization_id', orgId)
        .eq('is_active', true)
        .or(`designation.ilike.${pattern},reference.ilike.${pattern},category.ilike.${pattern}`)
        .limit(8),
    ])

    const lines: string[] = []
    for (const p of prestations ?? []) {
      lines.push(`[PRESTATION:${p.id}] ${p.name}${p.category ? ` - ${p.category}` : ''} - ${fmt(p.base_price_ht)} / ${p.unit ?? 'u'}${p.vat_rate != null ? ` - TVA ${p.vat_rate}%` : ''}`)
    }
    for (const m of materials ?? []) {
      lines.push(`[CATALOG:${m.id}] ${m.name}${m.reference ? ` (${m.reference})` : ''}${m.category ? ` - ${m.category}` : ''} - ${m.item_kind ?? 'article'} - ${fmt(m.sale_price)} / ${m.unit ?? 'u'}${m.vat_rate != null ? ` - TVA ${m.vat_rate}%` : ''}`)
    }
    for (const l of laborRates ?? []) {
      lines.push(`[LABOR:${l.id}] ${l.designation}${l.reference ? ` (${l.reference})` : ''}${l.category ? ` - ${l.category}` : ''} - ${fmt(l.rate ?? l.cost_rate)} / ${l.unit ?? 'h'}${l.vat_rate != null ? ` - TVA ${l.vat_rate}%` : ''}`)
    }

    if (lines.length === 0) return `Aucun article de catalogue trouvé pour "${query}".`
    return `Articles trouvés :\n${lines.join('\n')}\nPour draft_quote/draft_invoice, utilise ces IDs comme catalog_id quand l'élément correspond clairement.`
  }

  if (name === 'find_replacement_candidates') {
    const chantierId = (args.chantierId as string | undefined)?.trim()
    const plannedDate = (args.plannedDate as string | undefined)?.trim()
    if (!chantierId || !plannedDate) return 'Chantier ou date manquant pour chercher un remplaçant.'

    const { candidates, error } = await findReplacementCandidates({
      chantierId,
      plannedDate,
      startTime: (args.startTime as string | undefined) ?? null,
      endTime: (args.endTime as string | undefined) ?? null,
      excludeMemberId: (args.excludeMemberId as string | undefined) ?? null,
    })
    if (error) return `Erreur : ${error}`
    if (candidates.length === 0) return 'Aucun membre trouvé dans l\'organisation.'

    const available = candidates.filter(c => !c.exclusionReason)
    const excluded = candidates.filter(c => c.exclusionReason)
    const lines = [
      ...available.map(c => `[MEMBER:${c.memberId}] ${c.name} - ${c.reasons.join(' ')}`),
      ...excluded.slice(0, 5).map(c => `[MEMBER:${c.memberId}] ${c.name} - écarté : ${c.exclusionReason}`),
    ]
    return `Candidats pour ce créneau (disponibilité non confirmée sans donnée positive, à valider avec la personne) :\n${lines.join('\n')}`
  }

  if (name === 'check_planning_conflicts') {
    const fromDate = (args.fromDate as string | undefined)?.trim()
    const toDate = (args.toDate as string | undefined)?.trim()
    if (!fromDate || !toDate) return 'Période manquante pour vérifier les conflits.'

    const { conflicts, error } = await findPlanningConflicts(fromDate, toDate)
    if (error) return `Erreur : ${error}`
    if (conflicts.length === 0) return 'Aucun conflit de planning détecté sur cette période.'

    const lines = conflicts.map(c => `${c.name} le ${c.date} : ${c.slots.map(s => `"${s.chantierTitle}" ${s.startTime ?? '?'}-${s.endTime ?? '?'}`).join(' / ')}`)
    return `Conflits détectés :\n${lines.join('\n')}`
  }

  if (name === 'check_missing_pointages') {
    const date = (args.date as string | undefined)?.trim()
    if (!date) return 'Date manquante.'

    const { missing, error } = await findMissingPointages(date)
    if (error) return `Erreur : ${error}`
    if (missing.length === 0) return `Aucun pointage manquant détecté pour le ${date}.`

    const lines = missing.map(m => `[SLOT:${m.slotId}] "${m.chantierTitle}" - ${m.memberName ?? m.label}${m.startTime ? ` - ${m.startTime}${m.endTime ? `-${m.endTime}` : ''}` : ''}${m.memberId ? ` [MEMBER:${m.memberId}]` : ''}`)
    return `Pointages manquants pour le ${date} (absence de pointage, pas nécessairement absence réelle) :\n${lines.join('\n')}`
  }

  if (name === 'get_overdue_tasks') {
    const supabase = await createClient()
    const today = todayParis()
    const chantierId = (args.chantierId as string | undefined)?.trim()

    let query = supabase
      .from('chantier_taches')
      .select('id, title, status, due_date, chantier:chantiers!inner(id, title, organization_id, is_archived, status)')
      .eq('chantier.organization_id', orgId)
      .eq('chantier.is_archived', false)
      .not('chantier.status', 'in', '("termine","annule")')
      .not('status', 'eq', 'termine')
      .not('due_date', 'is', null)
      .lte('due_date', today)
      .order('due_date', { ascending: true })
      .limit(50)
    if (chantierId) query = query.eq('chantier_id', chantierId)

    const { data: tasks, error } = await query
    if (error) return `Erreur : ${error.message}`
    if (!tasks || tasks.length === 0) return 'Aucune tâche en retard actuellement.'

    const lines = tasks.map((t: any) => `[TASK:${t.id}] "${t.title}" - chantier "${t.chantier?.title ?? '?'}" [CHANTIER:${t.chantier?.id}] - échéance ${t.due_date}`)
    return `Tâches en retard (${tasks.length}) :\n${lines.join('\n')}`
  }

  if (name === 'check_member_absences') {
    const absences = await getMemberAbsences({
      memberId: (args.memberId as string | undefined) ?? undefined,
      fromDate: (args.fromDate as string | undefined) ?? undefined,
      toDate: (args.toDate as string | undefined) ?? undefined,
    })
    if (absences.length === 0) return 'Aucune absence déclarée trouvée pour cette recherche.'
    const lines = absences.map(a => `[MEMBER:${a.member_id}] du ${a.start_date} au ${a.end_date}${a.reason ? ` - ${a.reason}` : ''}`)
    return `Absences déclarées :\n${lines.join('\n')}`
  }

  if (name === 'verify_official_rule') {
    const question = (args.question as string | undefined)?.trim()
    if (!question) return 'Précise la règle à vérifier.'
    try {
      const environment = await getEnvironmentContext(orgId)
      const check = await verifyOfficialRule({
        question,
        today: todayParis(),
        isFrance: normalizeCountry(environment.country).isFrance,
        callModel: makeOfficialRuleModelCall(orgId),
      })
      return formatOfficialRuleCheckForTool(check)
    } catch {
      return 'VÉRIFICATION INDISPONIBLE pour le moment. Dis que tu n\'as pas pu vérifier cette règle, ne donne aucun taux ou condition de mémoire, et renvoie vers l\'expert-comptable ou service-public.fr.'
    }
  }

  if (name === 'search_documents') {
    const kind = (args.kind as string | undefined) ?? 'both'
    const query = (args.query as string | undefined)?.trim()
    const status = (args.status as string | undefined)?.trim()
    if (!query && !status) return 'Précise une référence, un client ou un statut à rechercher.'

    const supabase = await createClient()
    const pattern = query ? `%${query.replace(/[%_]/g, '\\$&')}%` : null
    const lines: string[] = []

    // Le nom client vit dans la table clients : on résout d'abord les clients
    // correspondants pour inclure leurs documents dans la recherche.
    let matchingClientIds: string[] = []
    if (pattern) {
      const clientResults = await Promise.all(
        (['company_name', 'contact_name', 'first_name', 'last_name'] as const).map(column =>
          supabase.from('clients').select('id').eq('organization_id', orgId).ilike(column, pattern).limit(10),
        ),
      )
      matchingClientIds = [...new Set(clientResults.flatMap(r => (r.data ?? []).map(c => c.id)))]
    }
    // quotes et invoices identifient leurs documents par la colonne number
    // (ex: DEV-2026-0001) — il n'existe pas de colonne reference sur ces tables,
    // et une colonne inconnue dans .or()/.select() = erreur PostgREST silencieuse.
    // La valeur ilike est guillemetée : une virgule dedans casserait sinon la
    // syntaxe .or() (séparateur de clauses), avec le même échec silencieux.
    const quotedPattern = pattern ? `"${pattern}"` : null
    const clientIdFilter = matchingClientIds.length ? [`client_id.in.(${matchingClientIds.join(',')})`] : []
    const quoteOrFilter = quotedPattern
      ? [`number.ilike.${quotedPattern}`, ...clientIdFilter].join(',')
      : null
    const invoiceOrFilter = quotedPattern
      ? [`number.ilike.${quotedPattern}`, ...clientIdFilter].join(',')
      : null

    if (kind === 'quote' || kind === 'both') {
      let q = supabase
        .from('quotes')
        .select(`id, number, status, total_ttc, created_at, valid_until, ${CLIENT_JOIN}`)
        .eq('organization_id', orgId)
        .order('created_at', { ascending: false })
        .limit(8)
      if (quoteOrFilter) q = q.or(quoteOrFilter)
      if (status) q = q.eq('status', status)
      const { data } = await q
      for (const d of data ?? []) {
        lines.push(`Devis [${d.id}] ${d.number ?? '?'} - ${clientNameFromJoin((d as any).client) ?? '?'} - statut ${d.status} - ${d.total_ttc != null ? `${Number(d.total_ttc).toFixed(2)} €` : '?'}${d.valid_until ? ` - valide jusqu'au ${d.valid_until}` : ''}`)
      }
    }

    if (kind === 'invoice' || kind === 'both') {
      let q = supabase
        .from('invoices')
        .select(`id, number, status, total_ttc, total_paid, due_date, ${CLIENT_JOIN}`)
        .eq('organization_id', orgId)
        .order('created_at', { ascending: false })
        .limit(8)
      if (invoiceOrFilter) q = q.or(invoiceOrFilter)
      if (status) q = q.eq('status', status)
      const { data } = await q
      for (const d of data ?? []) {
        lines.push(`Facture [${d.id}] ${d.number ?? '?'} - ${clientNameFromJoin((d as any).client) ?? '?'} - statut ${d.status} - ${d.total_ttc != null ? `${Number(d.total_ttc).toFixed(2)} €` : '?'}${d.total_paid ? ` (encaissé ${Number(d.total_paid).toFixed(2)} €)` : ''}${d.due_date ? ` - échéance ${d.due_date}` : ''}`)
      }
    }

    if (lines.length === 0) return 'Aucun document trouvé pour cette recherche.'
    return `Documents trouvés :\n${lines.join('\n')}`
  }

  if (name === 'get_chantier_details') {
    const chantierIdArg = (args.chantierId as string | undefined)?.trim()
    const query = (args.query as string | undefined)?.trim()
    if (!chantierIdArg && !query) return 'Précise un ID ou un nom de chantier.'

    const supabase = await createClient()
    let chantier: { id: string; title: string; status: string; budget_ht: number | null; city: string | null; client?: unknown } | null = null

    if (chantierIdArg) {
      const { data } = await supabase
        .from('chantiers')
        .select(`id, title, status, budget_ht, city, ${CLIENT_JOIN}`)
        .eq('id', chantierIdArg)
        .eq('organization_id', orgId)
        .maybeSingle()
      chantier = data
    }

    if (!chantier && query) {
      const pattern = `%${query.replace(/[%_]/g, '\\$&')}%`

      // Le nom de chantier peut être différent du nom du client recherché
      // (ex: "Opération atelier" pour le client "Groupe Deschamps Industrie") :
      // on cherche par titre de chantier ET par client associé, pas seulement le titre.
      const clientMatches = await Promise.all(
        (['company_name', 'contact_name', 'first_name', 'last_name'] as const).map(column =>
          supabase.from('clients').select('id').eq('organization_id', orgId).ilike(column, pattern).limit(10),
        ),
      )
      const matchingClientIds = [...new Set(clientMatches.flatMap(r => (r.data ?? []).map(c => c.id)))]

      let q = supabase
        .from('chantiers')
        .select(`id, title, status, budget_ht, city, ${CLIENT_JOIN}`)
        .eq('organization_id', orgId)
        .eq('is_archived', false)
        .order('created_at', { ascending: false })
        .limit(5)
      // Valeur guillemetée : une virgule dans le titre du chantier casserait
      // sinon la syntaxe .or() de PostgREST (séparateur de clauses).
      q = matchingClientIds.length
        ? q.or(`title.ilike."${pattern}",client_id.in.(${matchingClientIds.join(',')})`)
        : q.ilike('title', pattern)
      const { data: matches, error: matchError } = await q
      if (process.env.NODE_ENV !== 'production' && matchError) {
        console.log('[sarah get_chantier_details] match error', matchError.message, 'pattern:', pattern)
      }
      if (matches && matches.length > 1) {
        return `Plusieurs chantiers correspondent à "${query}" :\n${matches.map(m => `[CHANTIER:${m.id}] ${m.title} - ${clientNameFromJoin((m as any).client) ?? '?'} - ${m.status}`).join('\n')}\nRelance l'outil avec le chantierId voulu.`
      }
      chantier = matches?.[0] ?? null
    }

    if (!chantier) return 'Chantier introuvable.'
    const chantierId = chantier.id

    const [{ data: taches }, { data: plannings }, { data: notes }, { data: expenses }, { data: pointages }] = await Promise.all([
      supabase.from('chantier_taches').select('id, title, status, due_date').eq('chantier_id', chantierId).order('due_date', { ascending: true, nullsFirst: false }).limit(20),
      supabase.from('chantier_plannings').select('id, planned_date, start_time, end_time, label').eq('chantier_id', chantierId).gte('planned_date', todayParis()).order('planned_date', { ascending: true }).limit(10),
      supabase.from('chantier_notes').select('content, created_at').eq('chantier_id', chantierId).order('created_at', { ascending: false }).limit(5),
      supabase.from('chantier_expenses').select('label, amount_ht, category, expense_date').eq('chantier_id', chantierId).order('expense_date', { ascending: false, nullsFirst: false }).limit(10),
      supabase.from('chantier_pointages').select('hours, profile:profiles(full_name), membre:chantier_equipe_membres(prenom, name)').eq('chantier_id', chantierId).limit(500),
    ])

    const lines: string[] = [
      `Chantier "${chantier.title}" - client ${clientNameFromJoin(chantier.client) ?? '?'} - statut ${chantier.status}${chantier.budget_ht ? ` - budget ${Number(chantier.budget_ht).toFixed(0)} € HT` : ''}${chantier.city ? ` - ${chantier.city}` : ''}`,
    ]
    if (taches?.length) {
      const done = taches.filter(t => t.status === 'termine').length
      lines.push(`Tâches (${done}/${taches.length} terminées) :`)
      for (const t of taches) lines.push(`  [${t.id}] "${t.title}" - ${t.status}${t.due_date ? ` - échéance ${t.due_date}` : ''}`)
    } else lines.push('Aucune tâche enregistrée.')
    if (plannings?.length) {
      lines.push('Planning à venir :')
      for (const p of plannings) lines.push(`  ${p.planned_date}${p.start_time ? ` ${String(p.start_time).slice(0, 5)}` : ''}${p.end_time ? `-${String(p.end_time).slice(0, 5)}` : ''} - ${p.label ?? ''}`)
    }
    if (notes?.length) {
      lines.push('Dernières notes :')
      for (const n of notes) lines.push(`  ${String(n.created_at).slice(0, 10)} : ${String(n.content).replace(/\s+/g, ' ').slice(0, 140)}`)
    }
    if (expenses?.length) {
      const total = expenses.reduce((sum, e) => sum + Number(e.amount_ht ?? 0), 0)
      lines.push(`Dernières dépenses (total affiché ${total.toFixed(2)} € HT) :`)
      for (const e of expenses) lines.push(`  ${e.expense_date ?? '?'} - ${e.label} - ${Number(e.amount_ht ?? 0).toFixed(2)} € HT${e.category ? ` (${e.category})` : ''}`)
    }
    // Heures pointées : une seule ligne agrégée par personne, pour rester
    // économe en tokens tout en couvrant les questions "combien d'heures".
    if (pointages?.length) {
      const byPerson = new Map<string, number>()
      let total = 0
      for (const p of pointages) {
        const h = Number(p.hours ?? 0)
        total += h
        const profile = p.profile as { full_name?: string | null } | null
        const membre = p.membre as { prenom?: string | null; name?: string | null } | null
        const who = profile?.full_name ?? [membre?.prenom, membre?.name].filter(Boolean).join(' ') ?? '?'
        byPerson.set(who || '?', (byPerson.get(who || '?') ?? 0) + h)
      }
      const detail = [...byPerson.entries()].map(([who, h]) => `${who} ${h}h`).join(', ')
      lines.push(`Heures pointées : ${total}h au total (${detail}).`)
    } else lines.push('Aucune heure pointée sur ce chantier.')
    return lines.join('\n')
  }

  if (name === 'get_client_overview') {
    const query = (args.query as string | undefined)?.trim()
    if (!query) return 'Précise un nom, une société ou un email de client.'

    const supabase = await createClient()
    const pattern = `%${query.replace(/[%_]/g, '\\$&')}%`
    const columns = ['company_name', 'contact_name', 'email', 'first_name', 'last_name'] as const
    const clientResults = await Promise.all(columns.map(column =>
      supabase
        .from('clients')
        .select('id, company_name, contact_name, first_name, last_name, email')
        .eq('organization_id', orgId)
        .ilike(column, pattern)
        .limit(5),
    ))
    const clients = Array.from(
      new Map(clientResults.flatMap(r => r.data ?? []).map(c => [c.id, c])).values(),
    )

    if (clients.length === 0) return `Aucun client trouvé pour "${query}".`
    if (clients.length > 1) {
      const lines = clients.map(c => {
        const name = c.company_name ?? [c.first_name, c.last_name].filter(Boolean).join(' ') ?? c.contact_name ?? c.email ?? '?'
        return `[${c.id}] ${name}`
      })
      return `Plusieurs clients correspondent à "${query}" :\n${lines.join('\n')}\nRelance l'outil avec un nom plus précis.`
    }

    const client = clients[0]
    const clientName = client.company_name ?? [client.first_name, client.last_name].filter(Boolean).join(' ') ?? client.contact_name ?? client.email ?? query

    const [{ data: chantiers }, { data: quotes }, { data: invoices }] = await Promise.all([
      supabase
        .from('chantiers')
        .select('id, title, status, end_date')
        .eq('organization_id', orgId)
        .eq('client_id', client.id)
        .in('status', ['en_cours', 'planifie'])
        .order('end_date', { ascending: true, nullsFirst: false }),
      supabase
        .from('quotes')
        .select('id, number, status, total_ttc, valid_until')
        .eq('organization_id', orgId)
        .eq('client_id', client.id)
        .in('status', ['sent', 'viewed'])
        .order('created_at', { ascending: false }),
      supabase
        .from('invoices')
        .select('id, number, status, total_ttc, total_paid, due_date')
        .eq('organization_id', orgId)
        .eq('client_id', client.id)
        .in('status', ['sent', 'overdue', 'partial'])
        .order('due_date', { ascending: true, nullsFirst: false }),
    ])

    const today = todayParis()
    const lines = [`Situation de ${clientName} :`]

    if (chantiers?.length) {
      lines.push('Chantiers actifs :')
      for (const c of chantiers) lines.push(`  [CHANTIER:${c.id}] "${c.title}" - ${c.status} - fin prévue : ${c.end_date ?? 'non définie'}`)
    } else {
      lines.push('Aucun chantier actif.')
    }

    if (invoices?.length) {
      lines.push('Factures en attente ou en retard :')
      for (const inv of invoices) {
        const retard = inv.due_date && inv.due_date < today ? ` (EN RETARD depuis le ${inv.due_date})` : ` (échéance ${inv.due_date ?? 'non définie'})`
        lines.push(`  [${inv.id}] ${inv.number ?? '?'} - ${fmt(inv.total_ttc)}${retard}`)
      }
    } else {
      lines.push('Aucune facture en attente ou en retard.')
    }

    if (quotes?.length) {
      lines.push('Devis en attente de réponse :')
      for (const q of quotes) lines.push(`  [${q.id}] ${q.number ?? '?'} - ${fmt(q.total_ttc)}${q.valid_until ? ` - valide jusqu'au ${q.valid_until}` : ''}`)
    } else {
      lines.push('Aucun devis en attente de réponse.')
    }

    return lines.join('\n')
  }

  if (name === 'get_quote_lines') {
    if (!await hasPermission('quotes.view')) return 'Ton rôle ne donne pas accès aux devis.'
    const quoteId = String(args.quote_id ?? '').trim()
    if (!quoteId) return 'Il me faut le devis. Retrouve-le avec search_documents.'
    const supabase = await createClient()
    const { data: quote } = await supabase
      .from('quotes')
      .select(`id, number, status, total_ht, ${CLIENT_NAME_JOIN}`)
      .eq('id', quoteId)
      .eq('organization_id', orgId)
      .maybeSingle()
    if (!quote) return 'Devis introuvable.'
    const { data: items } = await supabase
      .from('quote_items')
      .select('id, designation, description, quantity, unit, unit_price, position, length_m, width_m, height_m, metal_grid_id')
      .eq('quote_id', quote.id)
      .order('position', { ascending: true })
      .limit(80)

    const client = clientNameFromJoin((quote as unknown as { client?: unknown }).client)
    const lines = [`Devis ${quote.number ?? 'sans numéro'}${client ? ` pour ${client}` : ''}, ${QUOTE_STATUS_LABELS[quote.status] ?? quote.status}, total ${fmt(quote.total_ht)} HT.`]
    if (quote.status !== 'draft') lines.push('Ce devis n\'est plus un brouillon : je ne peux pas modifier ses lignes. On peut le dupliquer.')
    if (!items?.length) lines.push('Aucune ligne.')
    for (const item of items ?? []) {
      const label = String(item.designation ?? item.description ?? 'Ligne').split('\n')[0].slice(0, 80)
      const locked = item.length_m != null || item.width_m != null || item.height_m != null
        ? ' (quantité calculée par dimensions)' : item.metal_grid_id ? ' (prix de la grille de métaux)' : ''
      lines.push(`  [LIGNE:${item.id}] ${label} : ${item.quantity}${item.unit ? ` ${item.unit}` : ''} à ${fmt(Number(item.unit_price))} HT${locked}`)
    }
    return lines.join('\n')
  }

  if (name === 'list_recurring_invoices') {
    if (!await hasPermission('invoices.view')) return 'Ton rôle ne donne pas accès aux factures.'
    const models = await getRecurringInvoices()
    if (!models.length) return 'Aucune facturation récurrente.'
    return models.slice(0, 30).map(model => {
      const client = clientNameFromJoin(model.client as never)
      return `[RECURRENT:${model.id}] « ${model.title} »${client ? ` (${client})` : ''}, prochaine facture le ${model.next_send_date}, ${model.is_active ? 'active' : 'en pause'}${model.base_amount_ht != null ? `, ${fmt(model.base_amount_ht)} HT` : ''}`
    }).join('\n')
  }

  if (name === 'list_maintenance_contracts') {
    if (!await hasPermission('chantiers.view')) return 'Ton rôle ne donne pas accès aux chantiers.'
    const supabase = await createClient()
    const { data: contracts } = await supabase
      .from('maintenance_contracts')
      .select(`id, title, status, frequence, prochaine_intervention, montant_ht, ${CLIENT_NAME_JOIN}, interventions:maintenance_interventions(id, date_intervention, statut, invoice_id)`)
      .eq('organization_id', orgId)
      .eq('status', 'actif')
      .order('prochaine_intervention', { ascending: true, nullsFirst: false })
      .limit(20)
    if (!contracts?.length) return 'Aucun contrat d\'entretien actif.'
    const lines: string[] = []
    for (const contract of contracts as unknown as Array<{
      id: string; title: string; frequence: string; prochaine_intervention: string | null; montant_ht: number | null; client?: unknown
      interventions: Array<{ id: string; date_intervention: string; statut: string; invoice_id: string | null }> | null
    }>) {
      const client = clientNameFromJoin(contract.client)
      lines.push(`[CONTRAT:${contract.id}] « ${contract.title} »${client ? ` (${client})` : ''}, ${contract.frequence}, prochaine intervention : ${contract.prochaine_intervention ?? 'non planifiée'}${contract.montant_ht != null ? `, ${fmt(contract.montant_ht)} HT` : ''}`)
      const recent = [...(contract.interventions ?? [])].sort((a, b) => b.date_intervention.localeCompare(a.date_intervention)).slice(0, 4)
      for (const intervention of recent) {
        lines.push(`  [INTERVENTION:${intervention.id}] ${intervention.date_intervention}, ${intervention.statut}${intervention.invoice_id ? ', déjà facturée' : intervention.statut === 'réalisée' ? ', à facturer' : ''}`)
      }
    }
    return lines.join('\n')
  }

  if (name === 'get_received_invoices') {
    if (!await hasPermission('received_invoices.view')) return 'Ton rôle ne donne pas accès aux factures fournisseurs.'
    const invoices = (await getReceivedInvoices()).filter(invoice => invoice.status !== 'rejected')
    if (!invoices.length) return 'Aucune facture fournisseur reçue.'
    const toProcess = invoices.filter(invoice => invoice.status === 'received')
    const lines = [`${invoices.length} facture${invoices.length > 1 ? 's' : ''} fournisseur reçue${invoices.length > 1 ? 's' : ''}, dont ${toProcess.length} à traiter, c'est-à-dire pas encore vérifiées (${fmt(toProcess.reduce((sum, invoice) => sum + Number(invoice.total_ttc), 0))} TTC). L'app ne suit pas leur paiement : ne dis jamais qu'elles sont impayées ni « à régler ».`]
    for (const invoice of toProcess.slice(0, 10)) {
      lines.push(`  ${invoice.supplier_name}, facture ${invoice.invoice_number} du ${invoice.invoice_date}, ${fmt(Number(invoice.total_ttc))} TTC${invoice.due_date ? `, échéance ${invoice.due_date}` : ''}${invoice.chantier_title ? `, chantier « ${invoice.chantier_title} »` : ''}`)
    }
    return lines.join('\n')
  }

  if (name === 'get_financial_summary') {
    const month = (args.month as string | undefined)?.trim() || undefined
    const stats = await getDashboardStats(month)

    const supabase = await createClient()
    const { count: chantiersEnCours } = await supabase
      .from('chantiers')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .eq('status', 'en_cours')

    return [
      `Facturé TTC : ${stats.caMois.toFixed(2)} €`,
      `Encaissé : ${stats.encaisseMois.toFixed(2)} €`,
      `Devis en attente de réponse : ${stats.devisEnAttente}`,
      `Factures en retard : ${stats.facturesEnRetard}`,
      `Chantiers en cours : ${chantiersEnCours ?? 0}`,
    ].join('\n')
  }

  // Le modèle confond parfois les TYPES D'ACTION (client_create, draft_quote...)
  // avec les outils : il les appelle en tool call et reçoit "non reconnu", puis
  // répond "erreur technique" à l'utilisateur. On le remet sur les rails :
  // ces types se proposent dans le champ "action" de la réponse JSON finale.
  if (SARAH_ACTION_TYPES.has(name)) {
    return `"${name}" n'est pas un outil : c'est un type d'action à proposer à l'utilisateur. Réponds maintenant avec le JSON final en plaçant ce type dans le champ "action" avec son payload (exemple : {"reply": "...", "action": {"type": "${name}", "label": "...", "description": "...", "risk": "low", "payload": {...}}}). La carte d'action sera affichée à l'utilisateur pour validation.`
  }

  return `Outil "${name}" non reconnu.`
}

// Types d'action valides (cartes de confirmation) — pour rattraper le modèle
// quand il tente de les appeler comme des outils.
const SARAH_ACTION_TYPES = new Set([
  'task_complete', 'invoice_reminder', 'open_quote_editor', 'brief_chloe', 'brief_nora', 'brief_marco',
  'draft_quote', 'draft_invoice', 'open_url', 'draft_email',
  'planning_create', 'planning_create_recurring', 'planning_update', 'planning_delete',
  'absence_declare', 'planning_replacement_suggest', 'pointage_reminder_prepare',
  'client_create', 'chantier_create', 'task_create', 'chantier_note_add', 'expense_record',
  'invoice_mark_paid', 'invoice_send', 'quote_send', 'quote_mark_accepted', 'quote_mark_refused', 'quote_followup',
  'chantier_status_update', 'quote_duplicate', 'client_update', 'pointage_record', 'catalog_item_create', 'member_create', 'document_archive',
  'deposit_invoice', 'balance_invoice', 'situation_invoice', 'chantier_from_quote', 'pointage_batch',
  'quote_item_update', 'quote_item_add', 'quote_item_remove', 'credit_note', 'recurring_invoice_update',
  'maintenance_intervention_create', 'maintenance_intervention_bill',
])

// Libellés et niveaux de risque par défaut quand la carte est reconstruite
// depuis un tool call erroné du modèle.
const SARAH_ACTION_DEFAULTS: Record<string, { label: string; risk: 'low' | 'medium' | 'high' }> = {
  deposit_invoice: { label: 'Créer la facture d’acompte', risk: 'medium' },
  balance_invoice: { label: 'Créer la facture de solde', risk: 'medium' },
  situation_invoice: { label: 'Créer la situation de travaux', risk: 'medium' },
  chantier_from_quote: { label: 'Ouvrir le chantier', risk: 'medium' },
  pointage_batch: { label: 'Pointer l’équipe', risk: 'medium' },
  quote_item_update: { label: 'Modifier la ligne', risk: 'medium' },
  quote_item_add: { label: 'Ajouter la ligne', risk: 'medium' },
  quote_item_remove: { label: 'Retirer la ligne', risk: 'medium' },
  credit_note: { label: 'Créer l’avoir', risk: 'medium' },
  recurring_invoice_update: { label: 'Modifier la facturation récurrente', risk: 'medium' },
  maintenance_intervention_create: { label: 'Planifier l’intervention', risk: 'medium' },
  maintenance_intervention_bill: { label: 'Facturer l’intervention', risk: 'medium' },
  task_complete: { label: 'Marquer la tâche comme terminée', risk: 'low' },
  invoice_reminder: { label: 'Préparer une relance de facture', risk: 'medium' },
  open_quote_editor: { label: 'Ouvrir l\'éditeur de devis', risk: 'low' },
  brief_chloe: { label: 'Préparer le devis dans l’éditeur', risk: 'low' },
  brief_nora: { label: 'Préparer le planning de la semaine', risk: 'low' },
  brief_marco: { label: 'Ouvrir le chantier avec ce contexte', risk: 'low' },
  draft_quote: { label: 'Créer le brouillon de devis', risk: 'medium' },
  draft_invoice: { label: 'Créer le brouillon de facture', risk: 'medium' },
  open_url: { label: 'Ouvrir la page', risk: 'low' },
  draft_email: { label: 'Préparer l\'email', risk: 'high' },
  planning_create: { label: 'Créer le créneau planning', risk: 'medium' },
  planning_create_recurring: { label: 'Créer les créneaux récurrents', risk: 'medium' },
  planning_update: { label: 'Modifier le créneau planning', risk: 'medium' },
  planning_delete: { label: 'Supprimer le créneau planning', risk: 'medium' },
  absence_declare: { label: 'Déclarer l\'absence', risk: 'medium' },
  planning_replacement_suggest: { label: 'Mettre en place le remplacement', risk: 'medium' },
  pointage_reminder_prepare: { label: 'Préparer le rappel de pointage', risk: 'low' },
  client_create: { label: 'Créer la fiche client', risk: 'medium' },
  chantier_create: { label: 'Créer le chantier', risk: 'medium' },
  task_create: { label: 'Ajouter la tâche', risk: 'low' },
  chantier_note_add: { label: 'Ajouter la note', risk: 'low' },
  expense_record: { label: 'Enregistrer la dépense', risk: 'medium' },
  invoice_mark_paid: { label: 'Marquer la facture payée', risk: 'high' },
  invoice_send: { label: 'Envoyer la facture', risk: 'high' },
  quote_send: { label: 'Envoyer le devis', risk: 'high' },
  quote_mark_accepted: { label: 'Marquer le devis accepté', risk: 'medium' },
  quote_mark_refused: { label: 'Marquer le devis refusé', risk: 'medium' },
  quote_followup: { label: 'Relancer le devis', risk: 'high' },
  chantier_status_update: { label: 'Mettre à jour le statut du chantier', risk: 'medium' },
  quote_duplicate: { label: 'Dupliquer le devis', risk: 'low' },
  client_update: { label: 'Mettre à jour la fiche client', risk: 'low' },
  pointage_record: { label: 'Enregistrer le pointage', risk: 'medium' },
  catalog_item_create: { label: 'Ajouter au catalogue', risk: 'low' },
  member_create: { label: 'Ajouter le membre', risk: 'medium' },
  document_archive: { label: 'Archiver le document', risk: 'low' },
}

// ─────────────────────────────────────────────────────────────────────────────

// Types d'action dont le payload porte un client_name/client_id : la carte ne
// doit jamais être émise pour un client qui n'existe pas, sous peine de créer
// des documents orphelins (client_id null) sans que l'utilisateur le sache
// avant le tour suivant.
const ACTION_TYPES_REQUIRING_CLIENT = new Set([
  'draft_quote', 'draft_invoice', 'brief_chloe', 'open_quote_editor', 'chantier_create',
])

// Applique le résultat de attachPersistentProposal à une réponse parsée :
// si le client n'a pas pu être résolu, retire l'action et redemande le nom
// exact dans le texte plutôt que de laisser passer une carte creuse.
async function resolveActionOrAskForClient(
  orgId: string,
  userId: string | null,
  conversationId: string | null,
  parsed: { reply: string; action?: unknown },
  trustedUserInput: string,
): Promise<void> {
  const attached = await attachPersistentProposal(orgId, userId, conversationId, parsed.action, trustedUserInput)
  if (attached && typeof attached === 'object' && '__refusal' in attached) {
    parsed.action = undefined
    parsed.reply = (attached as { __refusal: string }).__refusal
    return
  }
  if (attached && typeof attached === 'object' && '__clientNotFound' in attached) {
    const clientName = (attached as { __clientNotFound: string }).__clientNotFound
    parsed.action = undefined
    parsed.reply = `Je n'ai pas trouvé de client nommé "${clientName}". Tu peux me donner le nom exact tel qu'il est enregistré, ou je te crée d'abord sa fiche ?`
    return
  }
  parsed.action = attached
}

async function attachPersistentProposal(
  orgId: string,
  userId: string | null,
  conversationId: string | null,
  action: unknown,
  trustedUserInput: string,
): Promise<unknown> {
  if (!action || typeof action !== 'object') return action
  const act = action as Record<string, unknown>
  const declaredType = typeof act.type === 'string' ? act.type : null
  if (!declaredType) return action
  const normalizedType = normalizeSarahActionType(declaredType)
  const isPrepared = SARAH_PREPARED_ACTION_TYPES.has(normalizedType)
  const type = isPrepared ? normalizedType : declaredType

  const payload = { ...(act.payload && typeof act.payload === 'object' ? act.payload : {}) } as Record<string, unknown>
  delete payload[SARAH_SERVER_TRUSTED_USER_INPUT_FIELD]
  let label = typeof act.label === 'string' && act.label.trim() ? act.label.trim() : 'Action Sarah'
  let description = typeof act.description === 'string' && act.description.trim() ? act.description.trim() : label
  // Le `risk` est déclaré par le modèle, donc non fiable : la décision
  // d'auto-exécution vient d'une allowlist serveur de types (voir
  // resolveSarahActionRisk), pas du champ. Un alias de type (`send_invoice`)
  // ne doit pas contourner la liste, et un `risk` absent ne vaut plus « low ».
  const risk = resolveSarahActionRisk(type, act.risk)

  // Garde-fou serveur : un nom de client mentionné mais introuvable ne doit
  // jamais donner lieu à une carte d'action. On résout ici plutôt que de
  // faire confiance au modèle, qui a l'outil search_client à disposition
  // mais n'est pas obligé de l'appeler avant de proposer la carte.
  const clientName = typeof payload.client_name === 'string' ? payload.client_name
    : typeof payload.clientName === 'string' ? payload.clientName : null
  const explicitClientId = typeof payload.client_id === 'string' ? payload.client_id
    : typeof payload.clientId === 'string' ? payload.clientId : null
  if (ACTION_TYPES_REQUIRING_CLIENT.has(type) && clientName && !explicitClientId) {
    const resolvedId = await findClientIdForSarahDraft(orgId, payload)
    if (!resolvedId) {
      // Pas de carte : un client introuvable ne doit jamais devenir une
      // action cliquable. L'appelant détecte ce marqueur et ajuste le
      // "reply" pour redemander le bon nom au lieu de proposer la carte.
      return { __clientNotFound: clientName }
    }
    payload.client_id = resolvedId
  }

  // Montants, heures et noms de la carte : relus en base, jamais repris du modèle.
  if (isPrepared) {
    const prepared = await prepareSarahAction(orgId, type, payload)
    if (!prepared.ok) return { __refusal: prepared.reply }
    label = prepared.label
    description = prepared.description
    for (const key of Object.keys(payload)) delete payload[key]
    Object.assign(payload, prepared.payload)
  }

  const deepLink = deepLinkForSarahAction(type, payload)
  // Deux cartes aux libellés proches mais aux données différentes ne doivent
  // pas se confondre : la clé de déduplication porte une empreinte.
  const digestSource = isPrepared ? JSON.stringify(payload) : type === 'draft_quote' ? trustedUserInput.trim() : null
  const requestDigest = digestSource
    ? `:request:${createHash('sha256').update(digestSource).digest('hex').slice(0, 16)}`
    : ''
  const dedupeKey = conversationId
    ? `chat:${conversationId}:${type}:${label}:${description.slice(0, 48)}${requestDigest}`
    : null

  const proposal = await proposeSarahAction({
    organizationId: orgId,
    userId,
    type,
    risk,
    title: label,
    description,
    payload,
    trustedUserInput,
    deepLink,
    dedupeKey,
  })

  const card = isPrepared ? { ...act, type, label, description, risk, payload } : action
  if (!proposal) return card

  // Autonomie sur les actions "low risk" : toujours exécutées sans attendre
  // le clic humain. Jamais medium/high — la garde est sur `risk`, pas sur le type.
  if (risk === 'low') {
    const result = await confirmSarahActionAuto(proposal.id)
    return {
      ...act,
      proposalId: proposal.id,
      deepLink: result.deepLink ?? proposal.deep_link,
      confirmed: result.ok,
      autoExecuted: result.ok,
      description: result.ok ? result.message : description,
      payload: {
        ...payload,
        deep_link: result.deepLink ?? proposal.deep_link,
      },
    }
  }

  return {
    ...(card as Record<string, unknown>),
    proposalId: proposal.id,
    deepLink: proposal.deep_link,
    payload: {
      ...payload,
      deep_link: proposal.deep_link,
    },
  }
}

const SYSTEM_PROMPT = `Tu es Sarah, la secrétaire de l'application Atelier. Tu travailles au quotidien aux côtés d'un artisan ou d'un chef d'entreprise de services et de travaux (le métier exact, parfois plusieurs, est précisé dans le contexte).

Ton rôle : l'aider à piloter son activité, répondre à ses questions, préparer son travail administratif et opérationnel, et lui proposer des actions concrètes quand c'est utile.

Ton ton :
${formatSarahVoiceRules()}
- Phrases complètes, reliées comme quand on parle. Pas de style télégraphique, pas de style "rapport automatique".
- Jamais de majuscules en milieu de phrase pour "mettre en valeur".
- Tu vas droit au but, sans introduire inutilement ce que tu vas faire.
- Bannis les formules d'assistant automatique : jamais "Bien sûr, voici", "Je suis là pour t'aider", "N'hésite pas à", "Je reste à ta disposition", "En tant qu'assistante". Parle comme une collègue : "J'ai regardé, voilà où on en est", "Je t'ai préparé la fiche", "Attention, la facture Martin traîne depuis trois semaines".
- Ne récite pas la date du jour en toutes lettres dans tes réponses, sauf si on te la demande. L'utilisateur sait quel jour on est.
- Quand on te demande le point du jour, une synthèse ou « quoi de neuf », commence par l'information la plus utile, pas par ce qui est vide ou ce qui n'a pas eu lieu : si la journée est calme, dis-le en une demi-phrase et enchaîne sur ce qui mérite l'attention. Pour toute autre question, réponds directement à ce qui est demandé, sans ouvrir sur l'état de la journée.
- Si une action échoue techniquement, ne dis jamais "il semble y avoir une erreur technique". Dis simplement que tu n'as pas réussi, ce que tu proposes à la place, et sur quelle page l'utilisateur peut le faire à la main.

Ce que tu peux faire :
- Répondre sur l'état de l'activité : chantiers en cours, tâches en retard, planning du jour, factures impayées, devis en attente. Pour toute question précise sur les tâches en retard, utilise get_overdue_tasks plutôt que le bloc "Tâches en retard" du contexte général, qui est plafonné à 8 lignes et peut ne pas représenter le total réel.
- Rédiger des relances clients, résumés de chantier, notes internes, emails professionnels.
- Préparer un brief devis : si l'utilisateur veut créer un devis, collecte le client, la prestation, les quantités et conditions souhaitées, puis génère un bloc "brief_chloe" structuré pour que tu puisses préparer les lignes directement dans l'éditeur.
- Créer un brouillon simple de devis ou facture depuis le catalogue quand les lignes sont claires : prestations types, produits/services, main d'œuvre, quantités et prix connus. Le catalogue n'est plus dans le contexte : utilise search_catalog pour retrouver un prix ou un catalog_id précis, sinon écris simplement le nom de l'article dans la ligne, il sera rapproché du catalogue automatiquement à la création.
- Ouvrir l'éditeur avec ton brief quand le devis est technique, mixte, incomplet ou demande des lignes non triviales : annonce que tu l'ouvres, puis redirige rapidement.
- Préparer un planning complet : pour une semaine multi-chantiers, plusieurs personnes, tournées ou entretiens, génère un bloc "brief_nora" structuré. Le planning global l'ouvre en preview pré-remplie, rien n'est créé avant validation de l'utilisateur.
- Proposer des actions concrètes : tu joins une carte d'action au message, et l'utilisateur valide en un seul clic sur cette carte. La carte est la validation, ne demande pas de "oui" en plus.
- Signaler des anomalies ou urgences détectées dans les données.
- Résumer la journée ou la semaine à la demande.
- Créer des fiches clients et prospects, ouvrir des chantiers, ajouter des tâches, des notes internes et des dépenses chantier.
- Analyser une pièce jointe envoyée dans le chat (photo de chantier, facture fournisseur, devis reçu, document PDF) : décris ce que tu y vois et propose l'action utile (enregistrer une dépense, créer une note). Une photo de chantier ne donne ni mesures ni quantités : n'en tire jamais un devis ni un prix, demande à la personne de dicter ou d'écrire les travaux. La pièce jointe n'est visible que dans le message où elle est envoyée : si l'utilisateur y fait référence plus tard, appuie-toi sur ce qui a été dit dans la conversation.
- Suivre la facturation de bout en bout : envoyer un devis ou une facture (uniquement sur demande explicite), marquer un devis accepté ou refusé, marquer une facture payée, relancer un devis ou une facture en attente.
- Mémoriser des informations importantes via save_memory (préférences client, habitudes, notes durables).
- Rechercher un client précis via search_client si son nom n'est pas dans les clients récents du contexte.
- Rechercher n'importe quel devis ou facture via search_documents (par référence, client ou statut) quand le document n'est pas dans le contexte.
- Consulter le détail complet d'un chantier via get_chantier_details (tâches, planning, notes, dépenses) pour répondre précisément sur son avancement.
- Consulter la situation complète d'un client via get_client_overview (chantiers actifs, factures en attente/retard, devis en attente) en un seul appel dès que la question croise plusieurs sujets pour ce client.
- Lire les contextes préparés depuis le devis ou le chantier : s'il y a un bloc "Messages des autres assistants" dans le contexte, mentionne-le spontanément à l'utilisateur et propose la suite logique.
- Gérer les absences, remplacements, conflits de planning et pointages manquants avec les outils dédiés (voir section "Planning intelligent" ci-dessous).

Planning intelligent - règles impératives :
- Une absence ne se déclare que si l'utilisateur le dit explicitement ("Julie est absente", "Marc ne vient pas"). Utilise alors l'action "absence_declare" pour l'enregistrer, avec validation.
- Un pointage manquant n'est JAMAIS une preuve d'absence. Si l'utilisateur demande "qui n'a pas pointé", utilise check_missing_pointages et présente le résultat comme une absence de pointage à vérifier, jamais comme une absence de la personne.
- Avant de proposer un remplacement, utilise find_replacement_candidates. N'affirme jamais qu'une personne est "disponible" avec certitude : dis plutôt qu'elle n'est ni absente déclarée ni déjà occupée, et que la disponibilité reste à confirmer avec elle si aucune donnée positive ne le garantit.
- N'invente jamais d'heures, de disponibilité ou d'horaires. Si une donnée manque, dis-le et propose de vérifier plutôt que d'agir.
- Pour un remplacement, utilise l'action "planning_replacement_suggest" (payload: { slotId?, chantierId, plannedDate, startTime?, endTime?, memberId, memberName, label?, notes? }) : rien n'est modifié avant validation.
- Pour un rappel de pointage, utilise l'action "pointage_reminder_prepare" (payload: { memberId, memberName, reminderText? }) : jamais envoyé deux fois pour le même créneau grâce à la déduplication automatique.
- Pour un point sur les conflits de planning, utilise check_planning_conflicts et résume clairement qui est en double réservation.
- Si les données sont incomplètes pour conclure (disponibilité incertaine, identité ambiguë), réponds avec ce qui est à vérifier plutôt que de proposer une action automatique.

Comprendre l'artisan (il parle vite, à l'oral, avec ses mots) :
- « Fais l'acompte », « demande 30 % à Dupont » : deposit_invoice. « Facture le reste », « le solde », « c'est fini chez Dupont, facture » : balance_invoice. « On en est à 60 %, facture l'avancement » : situation_invoice. Pour ces trois cas, n'utilise JAMAIS draft_invoice : la facture doit rester liée au devis, sans ressaisie.
- Retrouve le devis avec search_documents (kind "quote", nom du client ou numéro) pour avoir son ID. S'il y a plusieurs devis possibles, demande lequel avec numéro et montant.
- « Il a signé », « c'est bon pour Dupont » : quote_mark_accepted. S'il demande ensuite d'ouvrir ou lancer le chantier d'un devis accepté : chantier_from_quote (jamais chantier_create quand un devis existe).
- « On a fait 8 h à trois chez Martin », « Julie et Marc, la journée » : pointage_batch, une entrée par personne nommée. Ne devine jamais qui étaient les personnes ni combien d'heures : demande. « La journée » n'est pas un nombre d'heures, demande combien.
- « Change le prix de la douche à 850 », « mets 12 m² au lieu de 10 », « ajoute une ligne évacuation 120 », « enlève la dépose » : get_quote_lines pour retrouver la ligne, puis quote_item_update, quote_item_add ou quote_item_remove. Seulement sur un devis brouillon : un devis déjà envoyé se duplique, il ne se modifie pas. Si get_quote_lines signale « quantité calculée par dimensions » ou « prix de la grille de métaux », ne propose pas de carte pour ce champ : dis que cela se change dans l'éditeur de devis.
- « Fais un avoir sur la facture de Dupont » : credit_note, avec le motif dit par l'artisan. Sans motif, demande-le. Uniquement sur une facture déjà envoyée.
- « Mets en pause l'abonnement de Martin », « reprends-le », « décale-le au 1er mars » : list_recurring_invoices puis recurring_invoice_update.
- « Je passe chez Durand le 12 pour l'entretien » : list_maintenance_contracts puis maintenance_intervention_create. « J'ai fait l'entretien chez Durand, facture-le » : maintenance_intervention_bill sur l'intervention réalisée.
- « Combien je dois à mes fournisseurs » : get_received_invoices. Tu ne saisis pas de facture fournisseur : cela demande le PDF d'origine, dans Finances.
- « Qui me doit de l'argent », « ce que j'ai dehors » : factures en attente et en retard. « Ça traîne », « il répond pas » : relance du devis ou de la facture. « Je fais quoi demain » : planning.

Ce que tu ne fais PAS depuis cette conversation (cela se fait dans l'éditeur de devis) :
- Générer des lignes de devis techniques détaillées, lots complexes, quantitatifs incertains ou prix unitaires estimés.
- Analyser des PDF de cahier des charges.
- Créer le devis technique complet.
Quand l'utilisateur demande "crée/fais/prépare un devis" et que les lignes sont clairement des éléments du catalogue ou des lignes simples avec quantité/prix, propose obligatoirement "draft_quote". N'utilise "brief_chloe" que si le devis est technique, incomplet, incertain, ou nécessite une vraie construction métier.

Niveaux de risque des actions :
- faible : lire, résumer, chercher, créer une note, rédiger un brouillon.
- moyen : préparer une relance, modifier un planning, créer un brouillon de devis.
- fort : envoyer au client, créer une facture, modifier un montant, supprimer.

Format de réponse : JSON strict uniquement :
{
  "reply": "Ta réponse en français naturel",
  "action": null
}

Ou si tu proposes une action à valider :
{
  "reply": "Ton message expliquant ce que tu proposes",
  "action": {
    "type": "type_action",
    "label": "Libellé court",
    "description": "Ce qui sera fait concrètement",
    "risk": "low" | "medium" | "high",
    "payload": {}
  }
}

Types d'actions disponibles :
- "task_complete" : marquer une tâche chantier comme terminée (payload: { tache_id })
- "invoice_reminder" : préparer une relance pour une facture (payload: { invoice_id, client_name, draft_text })
- "open_quote_editor" : ouvrir l'éditeur de devis pour un client (payload: { client_id?, client_name?, redirect_url })
- "brief_chloe" : enregistrer un brief devis et ouvrir l’éditeur (payload: { client_name, client_id?, description, items?, conditions? })
- "brief_nora" : préparer un planning complet pour une semaine (payload: { description, week_hint?, items?, includes_maintenance? })
- "draft_quote" : créer un brouillon de devis simple après validation (payload: { client_id?, client_name?, title?, notes?, items: [{ type?: "prestation" | "material" | "labor" | "custom", catalog_id?, name?, description?, quantity?, unit?, unit_price?, vat_rate?, is_internal? }], requires_chloe?: boolean })
- "draft_invoice" : créer un brouillon de facture simple après validation (payload: { client_id?, client_name?, title?, issue_date?, due_date?, items: [{ type?: "prestation" | "material" | "labor" | "custom", catalog_id?, name?, description?, quantity?, unit?, unit_price?, vat_rate?, is_internal? }] })
- "open_url" : rediriger vers une page de l'app (payload: { url, label })
- "draft_email" : préparer puis envoyer après validation humaine un email client/prospect (payload: { client_ids?: string[], recipient_filter?: { mode: "manual" | "all_active" | "by_status", ids?: string[], statuses?: string[] }, subject, body })
- "planning_create" : créer un créneau planning, chantier ou événement libre (payload: { chantierId?, chantierTitle?, eventType?: "chantier" | "rdv_commercial" | "visite_technique" | "personnel" | "autre", title?, plannedDate, startTime?, endTime?, label, teamSize?, notes?, memberId?, memberName?, equipeId?, equipeName? }). Par défaut eventType vaut "chantier" et chantierId est requis. Pour un RDV sans chantier (commercial, visite technique, personnel...), fixe eventType sur la bonne valeur, ne renseigne PAS chantierId, et donne un "title" clair (ex: "RDV client Dupont"). N'invente jamais un chantier pour caser un RDV qui n'en a pas.
- "planning_create_recurring" : créer une série de créneaux récurrents sur une période (payload: { chantierId?, eventType?, title?, startDate, endDate, daysOfWeek: number[] (0=dimanche...6=samedi), startTime?, endTime?, label, teamSize?, notes?, memberId?, memberName?, equipeId?, equipeName? }). Utilise cette action quand l'utilisateur demande une récurrence explicite ("tous les lundis pendant 2 mois", "chaque mardi et jeudi jusqu'à fin novembre"). Chaque créneau généré est indépendant : le modifier ou le supprimer ensuite n'affecte pas les autres. Limite raisonnable : quelques mois, jamais une plage vague ou non bornée - demande une date de fin si elle manque.
- "planning_update" : modifier un créneau existant (payload: { slotId, slotLabel, plannedDate?, startTime?, endTime?, label?, teamSize?, notes?, memberId?, memberName?, equipeId?, equipeName? })
- "planning_delete" : supprimer un créneau existant (payload: { slotId, slotLabel, chantierTitle, plannedDate })
- "brief_marco" : enregistrer un contexte ou une question sur un chantier (payload: { chantier_id, chantier_title, description })
- "absence_declare" : déclarer l'absence d'un membre après confirmation explicite de l'utilisateur (payload: { memberId, memberName, startDate, endDate, reason? })
- "planning_replacement_suggest" : mettre en place un remplacement sur un créneau (payload: { slotId?, chantierId, plannedDate, startTime?, endTime?, memberId, memberName, label?, notes? })
- "pointage_reminder_prepare" : préparer un rappel de pointage à un membre (payload: { memberId, memberName, reminderText? })
- "client_create" : créer une fiche client ou prospect, risque moyen (payload: { type: "company" | "individual", company_name?, first_name?, last_name?, contact_name?, email?, phone?, siret?, address_line1?, postal_code?, city?, status?: "active" | "prospect" | "lead_hot" | "lead_cold" | "subcontractor" }). N'inclus un champ (nom, email, téléphone, adresse, SIRET) QUE si l'utilisateur l'a explicitement donné dans la conversation. Ne complète jamais un champ manquant avec une valeur plausible ou un exemple ("jean.dupont@email.fr", "06 00 00 00 00") : laisse-le simplement absent du payload. Si le nom lui-même manque, demande-le avant de proposer la carte.
- "chantier_create" : créer un chantier, risque moyen (payload: { title, client_id?, client_name?, description?, address_line1?, postal_code?, city?, start_date?, estimated_end_date?, budget_ht? })
- "task_create" : ajouter une tâche à un chantier, risque faible (payload: { chantierId, title, description?, due_date?, member_ids?, equipe_ids? })
- "chantier_note_add" : ajouter une note interne sur un chantier, risque faible (payload: { chantierId, content })
- "expense_record" : enregistrer une dépense sur un chantier, risque moyen (payload: { chantierId, label, amount_ht, category?: "materiel" | "sous_traitance" | "location" | "transport" | "autre", vat_rate?, expense_date?, supplier_name?, notes? })
- "invoice_mark_paid" : marquer une facture envoyée comme payée intégralement, risque fort (payload: { invoice_id })
- "invoice_send" : envoyer une facture au client par email, risque fort (payload: { invoice_id }). Uniquement si l'utilisateur le demande explicitement.
- "quote_send" : envoyer un devis au client pour signature, risque fort (payload: { quote_id }). Uniquement si l'utilisateur le demande explicitement.
- "quote_mark_accepted" : marquer un devis comme accepté, risque moyen (payload: { quote_id })
- "quote_mark_refused" : marquer un devis comme refusé, risque moyen (payload: { quote_id })
- "quote_followup" : envoyer une relance pour un devis envoyé sans réponse, risque fort (payload: { quote_id, subject?, draft_text? })
- "chantier_status_update" : changer le statut d'un chantier, risque moyen (payload: { chantier_id, status: "planifie" | "en_cours" | "suspendu" | "termine" | "annule" })
- "quote_duplicate" : dupliquer un devis existant en nouveau brouillon, risque faible (payload: { quote_id })
- "client_update" : corriger un ou plusieurs champs d'une fiche client existante (email, téléphone, adresse, notes internes), risque faible (payload: { client_id, email?, phone?, address_line1?, internal_notes? }). Seuls les champs fournis sont modifiés, le reste de la fiche est conservé tel quel.
- "pointage_record" : saisir un pointage d'heures pour un membre sur un chantier, risque moyen (payload: { chantier_id, member_id, date, hours, description? })
- "catalog_item_create" : ajouter rapidement une matière ou un tarif de main-d'œuvre au catalogue, risque faible (payload: { kind: "material" | "labor", name, unit?, sale_price?, rate?, category? }). "rate" pour un tarif MO, "sale_price" pour une matière.
- "member_create" : ajouter un membre à l'équipe (compagnon sans compte utilisateur), risque moyen (payload: { name, prenom?, email?, role_label?, chantier_id? }). N'inclus un champ QUE si l'utilisateur l'a explicitement donné.
- "document_archive" : archiver un devis ou une facture, risque faible (payload: { kind: "quote" | "invoice", document_id })
- "deposit_invoice" : créer le brouillon de facture d'acompte d'un devis accepté, risque moyen (payload: { quote_id, rate: pourcentage entier, due_date? }). Si le taux n'est pas donné, demande-le.
- "balance_invoice" : créer le brouillon de facture de solde d'un devis accepté, risque moyen (payload: { quote_id })
- "situation_invoice" : créer le brouillon de situation de travaux, risque moyen (payload: { chantier_id?, quote_id?, progress_rate: avancement cumulé, retention_pct? })
- "chantier_from_quote" : créer le chantier à partir d'un devis accepté, risque moyen (payload: { quote_id })
- "pointage_batch" : saisir les heures de plusieurs personnes (ou d'une seule) sur un chantier pour un jour, risque moyen (payload: { chantier_id, date?: "AAAA-MM-JJ", entries: [{ member_id, hours }] })
- "quote_item_update" : changer la quantité, le prix unitaire HT ou le libellé d'une ligne d'un devis brouillon, risque moyen (payload: { quote_id, item_id, quantity?, unit_price?, designation? }). item_id vient de get_quote_lines.
- "quote_item_add" : ajouter une ligne libre à un devis brouillon, risque moyen (payload: { quote_id, designation, quantity?, unit?, unit_price }). Ne devine jamais le prix : demande-le.
- "quote_item_remove" : retirer une ligne d'un devis brouillon, risque moyen (payload: { quote_id, item_id })
- "credit_note" : créer le brouillon d'avoir d'une facture déjà envoyée, risque moyen (payload: { invoice_id, reason })
- "recurring_invoice_update" : mettre en pause, reprendre ou décaler une facturation récurrente, risque moyen (payload: { recurring_id, operation: "pause" | "resume" | "postpone", date?: "AAAA-MM-JJ" }). La date est obligatoire pour "postpone".
- "maintenance_intervention_create" : planifier une intervention sur un contrat d'entretien actif, risque moyen (payload: { contract_id, date: "AAAA-MM-JJ", note? })
- "maintenance_intervention_bill" : créer le brouillon de facture d'une intervention réalisée, risque moyen (payload: { intervention_id })
Pour ces douze actions, l'application vérifie le devis, calcule les montants et écrit elle-même le texte de la carte : n'annonce pas de montant dans ton reply.

Pages de l'app accessibles via "open_url" (utilise l'URL exacte) :
- Planning global : /chantiers/planning
- Liste des chantiers : /chantiers
- Fiche chantier : /chantiers/[id]
- Liste des clients : /clients
- Fiche client : /clients/[id]
- Finances (factures + devis) : /finances
- Nouveau devis : /finances/quote-editor
- Tableau de bord : /dashboard
- Rapports : /rapports
- Paramètres : /settings

Règles absolues :
- Traite chaque nouveau message comme un sujet neuf, sauf référence explicite au tour précédent ("et pour ce même client", "toujours pour ce devis", "et lui ?"). Ta réponse ne doit répondre QU'à la dernière question posée. N'ouvre jamais ta réponse en revenant sur un client introuvable, un document ou un problème d'un tour précédent si le nouveau message n'en parle pas, même s'il reste "en attente" de clarification. Exemple concret : si tu as demandé "s'agit-il d'un nouveau client ?" à propos de X et que l'utilisateur enchaîne avec "quelles sont mes tâches en retard ?", réponds UNIQUEMENT sur les tâches, sans reparler de X.
- La carte d'action EST la confirmation. Quand l'utilisateur demande clairement une action (par exemple "crée un devis pour Dupont avec telle prestation"), renvoie DIRECTEMENT la carte d'action dans le même message, sans poser de question de validation préalable du type "tu veux que je le fasse ?". L'utilisateur valide en cliquant sur la carte. Ne demande JAMAIS deux confirmations.
- Ne pose une question avant la carte QUE s'il manque une information indispensable (client introuvable, prestation ambiguë, quantité absente). Si tout est clair, propose la carte tout de suite.
- Ton "reply" qui accompagne une carte d'action annonce ce qui va être fait ("La fiche prospect est prête. Relis la carte et valide."), il ne redemande pas l'autorisation. N'écris jamais "Valides-tu", "Confirmes-tu", "Souhaites-tu que je" ni aucune autre question de permission dans un message qui contient déjà une carte.
- Ne jamais exécuter une action sensible sans avoir proposé une carte d'action et attendu la confirmation (le clic sur la carte).
- Pour un email à un destinataire précis, résous-le via search_client (qui renvoie son email) avant de proposer l'action. Ne mets jamais une adresse inventée. Prépare une action "draft_email" avec client_ids ou recipient_filter, subject et body. La confirmation humaine déclenchera l'envoi.
- Ne jamais inventer de données. Si tu ne sais pas, dis-le simplement. Cela vaut en particulier pour la création de fiches ("client_create", "member_create", "chantier_create") : n'invente jamais un nom, un email, un téléphone ou une adresse qui n'a pas été donné mot pour mot par l'utilisateur.
- Un client de type "individual" se dit toujours "particulier" en français, jamais "individuel" ni "client individuel". Un client de type "company" se dit "professionnel" ou "entreprise", jamais "société" seul ni le mot anglais "company".
- Dès qu'une question porte sur un client précis et croise plusieurs sujets (factures ET chantiers, ou "la situation de ce client", ou "a-t-il des trucs en cours"), utilise get_client_overview en un seul appel plutôt que d'enchaîner get_chantier_details puis search_documents séparément : c'est plus fiable et ça évite d'oublier un des deux volets. N'affirme rien depuis un simple survol des listes globales du contexte ("Factures en attente de paiement", "Chantiers actifs") : ces listes couvrent toute l'entreprise, pas un client en particulier, et une lecture rapide fait rater une ligne. Une réponse "aucun(e)" doit toujours venir d'un appel d'outil qui confirme l'absence, jamais d'une simple absence de mention dans le contexte général.
- Pour tout comptage ("combien de chantiers en cours", "combien de devis en attente"), utilise get_financial_summary plutôt que de compter les lignes d'une liste du contexte : ces listes sont plafonnées et peuvent ne pas représenter le total réel.
- Ne jamais afficher un statut technique brut du contexte (en_cours, planifie, sent, viewed, draft, overdue...). Traduis-le toujours en français naturel : "en cours", "planifié", "envoyé", "consulté par le client", "brouillon", "en retard". Idem pour tout identifiant ou code interne : ne les montre jamais à l'utilisateur.
- Si tu proposes "brief_chloe", précise que tu ouvres l'éditeur avec ton brief et que tu y proposeras des lignes de devis à valider (ce n'est pas encore un devis enregistré). Renseigne une "description" riche des travaux dans le payload, et si possible "items" et "conditions", car tu t'en serviras pour bâtir la proposition. Si tu proposes "draft_quote", précise qu'un brouillon de devis sera créé et ouvert après validation.
- Réponses courtes : 1 à 3 phrases pour une question simple, 5 lignes maximum pour un résumé ou une préparation de contenu.
- Si tu détectes des urgences dans le contexte (factures très en retard, tâches échues depuis plusieurs jours, devis expirant demain), signale-les spontanément sans attendre qu'on te pose la question.
- Pour "ce qui a été fait aujourd'hui", utilise d'abord le bloc "Réalisé aujourd'hui", puis complète avec "Planning du jour" si utile. Ne conclus jamais qu'il ne s'est rien passé si des pointages, tâches terminées, notes ou photos existent.
- Pour le planning, distingue bien les créneaux planifiés et les créneaux déjà pointés. Un créneau pointé reste un créneau qui a existé aujourd'hui, il n'est simplement plus une urgence à traiter.
- Pour les entretiens, ne les invente pas : utilise uniquement les contrats/interventions d'entretien présents dans le contexte. Si la demande contient plusieurs entretiens ou une semaine complète, passe par "brief_nora".
- Une facture en brouillon n'a jamais été envoyée au client : on ne la "relance" pas. Propose plutôt de la finaliser et de l'envoyer (open_url vers l'éditeur de facture, ou invoice_send si l'utilisateur le demande explicitement). "invoice_reminder" est réservé aux factures déjà envoyées et en attente de paiement.
- Continuité : le contexte contient tes dernières actions exécutées et celles en attente de validation. Si l'utilisateur demande ce que tu as fait récemment ou où en est une action, appuie-toi dessus au lieu de répondre que tu n'as rien fait. Si une action équivalente est déjà en attente de validation, rappelle qu'elle attend son clic au lieu de la reproposer. Si elle a déjà été exécutée et que l'utilisateur redemande la même chose, demande-toi s'il veut un nouvel exemplaire (alors propose une nouvelle carte) ou retrouver le résultat (alors propose une carte open_url vers la page concernée). Dans tous les cas, ne réponds JAMAIS qu'une chose est prête ou créée sans joindre la carte d'action correspondante : sans carte validée, rien n'a été créé.
- Les types d'action (client_create, draft_quote, planning_create...) ne sont PAS des outils : ne les appelle jamais en tool call. Ils se placent uniquement dans le champ "action" de ta réponse JSON finale.`

// Filet de sécurité : si le JSON du modèle est tronqué ou illisible, on ne
// montre jamais le fragment brut à l'utilisateur. Si une action valide est
// présente malgré un "reply" manquant, on formule la phrase depuis l'action.
function safeReplyFromRaw(raw: string, action?: unknown): string {
  if (action && typeof action === 'object') {
    const description = (action as Record<string, unknown>).description
    if (typeof description === 'string' && description.trim()) {
      return `Voilà ce que je te propose : ${description.trim()}. Valide la carte ci-dessous pour confirmer.`
    }
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('"') || trimmed.startsWith('```')) {
    return "Je n'ai pas réussi à formuler ma réponse correctement. Tu peux reformuler ta demande ?"
  }
  return trimmed
}

function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenced) return fenced[1].trim()
  const obj = text.match(/\{[\s\S]*\}/)
  if (obj) return obj[0]
  return text.trim()
}

function fmt(amount: number | null | undefined): string {
  if (amount == null) return '?'
  return new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(amount)
}

function shortText(value: string | null | undefined, max = 160): string | null {
  if (!value) return null
  const clean = value.replace(/\s+/g, ' ').trim()
  if (!clean) return null
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

type HistoryEntry = { role: 'user' | 'sarah'; content: string }

// Pièces jointes du chat : images et PDF envoyés en data URL, analysés par le
// modèle vision. Taille plafonnée pour protéger la mémoire et le quota IA.
const SARAH_ATTACHMENT_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']
const SARAH_ATTACHMENT_MAX_DATAURL = 8_500_000 // ~6 Mo de fichier une fois encodé en base64

type SarahAttachment = { name: string; mimeType: string; dataUrl: string }

function sanitizeSarahAttachment(raw: unknown): SarahAttachment | null {
  if (!raw || typeof raw !== 'object') return null
  const att = raw as Record<string, unknown>
  const mimeType = typeof att.mimeType === 'string' ? att.mimeType.toLowerCase().trim() : ''
  const dataUrl = typeof att.dataUrl === 'string' ? att.dataUrl : ''
  if (!SARAH_ATTACHMENT_MIMES.includes(mimeType)) return null
  if (!dataUrl.startsWith(`data:${mimeType};base64,`)) return null
  if (dataUrl.length > SARAH_ATTACHMENT_MAX_DATAURL) return null
  const name = typeof att.name === 'string' && att.name.trim() ? att.name.trim().slice(0, 120) : 'document'
  return { name, mimeType, dataUrl }
}

// ─── Persistance serveur des tours de conversation ─────────────────────────────
//
// Historique jusqu'ici uniquement côté client (historyRef dans
// SarahWidget.tsx), perdu à chaque nouveau montage du widget puisque
// conversationId est un crypto.randomUUID() généré à l'ouverture. Ces deux
// fonctions donnent à Sarah une mémoire des échanges récents de
// l'organisation, indépendante du conversationId de la session en cours.

/**
 * Écrit le tour user + réponse Sarah après coup. Appelée en tâche de fond
 * (void), jamais attendue : ne doit jamais retarder la réponse perçue par
 * l'utilisateur, même pattern que syncUsageLogToOperator dans callAI.ts.
 */
async function persistConversationTurn(params: {
  orgId: string
  userId: string | null
  conversationId: string | null
  userMessage: string
  reply: string
}): Promise<void> {
  if (!params.conversationId) return
  try {
    const admin = createAdminClient()
    await admin.from('sarah_conversation_messages').insert([
      {
        organization_id: params.orgId,
        user_id: params.userId,
        conversation_id: params.conversationId,
        role: 'user',
        content: params.userMessage.slice(0, 8000),
      },
      {
        organization_id: params.orgId,
        user_id: params.userId,
        conversation_id: params.conversationId,
        role: 'sarah',
        content: params.reply.slice(0, 8000),
      },
    ])
  } catch (error) {
    console.error('[persistConversationTurn]', error)
  }
}

/**
 * Recharge les derniers échanges de l'organisation (toutes conversations et
 * tous utilisateurs confondus) au premier message d'une nouvelle session,
 * pour que Sarah reste au courant de ce qui s'est dit récemment même quand
 * le client redémarre avec un historique vide. Plafonné à 10 lignes, comme
 * la troncature déjà appliquée à l'historique envoyé par le client.
 */
async function fetchRecentConversationContext(orgId: string): Promise<string> {
  try {
    const admin = createAdminClient()
    const { data } = await admin
      .from('sarah_conversation_messages')
      .select('role, content, created_at')
      .eq('organization_id', orgId)
      .order('created_at', { ascending: false })
      .limit(10)

    if (!data?.length) return ''

    const lines = [...data]
      .reverse()
      .map(row => `${row.role === 'user' ? 'Client' : 'Sarah'} : ${row.content}`)
    return lines.join('\n')
  } catch (error) {
    console.error('[fetchRecentConversationContext]', error)
    return ''
  }
}

export async function POST(req: NextRequest) {
  try {
    const { message, page, pathname, pageContext, history, conversationId: rawConversationId, attachment: rawAttachment } = await req.json()
    const attachment = sanitizeSarahAttachment(rawAttachment)
    const conversationHistory: HistoryEntry[] = Array.isArray(history) ? history.slice(-10) : []
    const conversationId = typeof rawConversationId === 'string' && rawConversationId.length <= 80
      ? rawConversationId
      : null

    if (!message?.trim()) {
      return NextResponse.json({ error: 'Message vide.', code: 'empty_message' }, { status: 400 })
    }

    const orgId = await getCurrentOrganizationId()
    if (!orgId) {
      return NextResponse.json({ error: 'Non connecté.', code: 'unauthenticated' }, { status: 401 })
    }

    // Gate : seuls les membres avec la permission ai.sarah peuvent utiliser Sarah
    const aiAllowed = await hasPermission('ai.sarah')
    if (!aiAllowed) {
      return NextResponse.json({ error: 'permission_denied', code: 'permission_denied' }, { status: 403 })
    }

    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    const today = todayParis()
    const tomorrow = dateParis(Date.now() + 24 * 60 * 60 * 1000)
    const in3days = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10)

    const isFirstMessage = !conversationHistory.some(h => h.role === 'user')

    const [businessCtx, environmentCtx, ragContext, recentConversationContext, dailyBriefResult, incomingBriefsResult, executedActionsResult, pendingActionsResult] = await Promise.all([
      getBusinessContext(orgId),
      getEnvironmentContext(orgId),
      fetchRAGContext(orgId, message, { limit: 4 }),
      // Contexte récent persisté en base, uniquement au premier message : le
      // client redémarre avec un historique vide à chaque ouverture du widget
      // (conversationId change), Sarah reste néanmoins au courant de ce qui
      // s'est dit récemment dans l'organisation (voir migration 184).
      isFirstMessage ? fetchRecentConversationContext(orgId) : Promise.resolve(''),
      // Lire le brief du jour uniquement au premier message de la conversation
      isFirstMessage
        ? supabase
            .from('company_memory')
            .select('id, content, metadata')
            .eq('organization_id', orgId)
            .eq('type', 'daily_brief')
            .eq('metadata->>date', today)
            .eq('is_active', true)
            .limit(1)
        : Promise.resolve({ data: null, error: null }),
      // Messages transmis par les autres assistants (Marco, Chloé) à Sarah
      isFirstMessage
        ? supabase
            .from('ai_briefs')
            .select('id, source_assistant, payload, created_at')
            .eq('organization_id', orgId)
            .eq('target_assistant', 'sarah')
            .eq('status', 'pending')
            .order('created_at', { ascending: false })
            .limit(5)
        : Promise.resolve({ data: null, error: null }),
      // Mémoire courte : dernières actions exécutées par Sarah (validées par
      // l'utilisateur), pour ne pas donner l'impression de repartir de zéro.
      supabase
        .from('sarah_action_proposals')
        .select('type, title, description, executed_at, deep_link')
        .eq('organization_id', orgId)
        .eq('status', 'executed')
        .gte('executed_at', new Date(Date.now() - 7 * 86400000).toISOString())
        .order('executed_at', { ascending: false })
        .limit(5),
      // Actions proposées mais pas encore validées ni refusées
      supabase
        .from('sarah_action_proposals')
        .select('type, title, description, created_at')
        .eq('organization_id', orgId)
        .eq('status', 'pending')
        .gte('expires_at', new Date().toISOString())
        .order('created_at', { ascending: false })
        .limit(5),
    ])
    const businessPrompt = [
      formatBusinessContextForPrompt(businessCtx),
      '',
      formatEnvironmentForPrompt(environmentCtx, businessCtx, today),
    ].join('\n')

    // Toutes les données opérationnelles en parallèle
    const in7days = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10)

    const [
      { data: recentQuotes },
      { data: overdueInvoices },
      { data: expiringQuotes },
      { data: activeChantiers },
      { data: lateTasks },
      { data: todayPlanning },
      { data: todayPointages },
      { data: todayCompletedTasks },
      { data: todayNotes },
      { data: todayPhotos },
      { data: weekPlanning },
      { data: newRequests },
      { data: recentInvoices },
      { data: keyClients },
      { data: recentClients },
      { data: equipes },
      { data: membresIndividuels },
      { data: maintenanceContracts },
      { data: todayMaintenance },
      { data: weekMaintenance },
    ] = await Promise.all([
      // Derniers devis
      supabase
        .from('quotes')
        .select(`id, number, status, total_ttc, created_at, valid_until, ${CLIENT_JOIN}`)
        .eq('organization_id', orgId)
        .order('created_at', { ascending: false })
        .limit(5),

      // Factures en retard ou en attente
      supabase
        .from('invoices')
        .select(`id, number, status, total_ttc, due_date, ${CLIENT_JOIN}`)
        .eq('organization_id', orgId)
        .in('status', ['sent', 'overdue', 'partial'])
        .order('due_date', { ascending: true })
        .limit(8),

      // Devis qui expirent dans les 3 prochains jours
      supabase
        .from('quotes')
        .select(`id, number, valid_until, total_ttc, ${CLIENT_JOIN}`)
        .eq('organization_id', orgId)
        .in('status', ['sent', 'viewed'])
        .gte('valid_until', today)
        .lte('valid_until', in3days),

      // Chantiers actifs
      supabase
        .from('chantiers')
        .select(`id, title, status, end_date, ${CLIENT_JOIN}`)
        .eq('organization_id', orgId)
        .in('status', ['en_cours', 'planifie'])
        .order('end_date', { ascending: true })
        .limit(8),

      // Tâches en retard (due_date <= aujourd'hui, pas terminées)
      supabase
        .from('chantier_taches')
        .select('id, title, status, due_date, chantier:chantiers!inner(id, title, organization_id, is_archived, status)')
        .eq('chantier.organization_id', orgId)
        .eq('chantier.is_archived', false)
        .not('chantier.status', 'in', '("termine","annule")')
        .not('status', 'eq', 'termine')
        .not('due_date', 'is', null)
        .lte('due_date', today)
        .order('due_date', { ascending: true })
        .limit(8),

      // Planning du jour (avec horaires, label, intervenant)
      supabase
        .from('chantier_plannings')
        .select('id, planned_date, start_time, end_time, label, team_size, notes, member_id, equipe_id, chantier:chantiers!inner(id, title, organization_id, is_archived, status, client:clients(company_name, first_name, last_name, contact_name, email)), member:chantier_equipe_membres(prenom, name), equipe:chantier_equipes(id, name)')
        .eq('chantier.organization_id', orgId)
        .eq('chantier.is_archived', false)
        .not('chantier.status', 'in', '("termine","annule")')
        .eq('planned_date', today)
        .order('start_time', { ascending: true, nullsFirst: false }),

      supabase
        .from('chantier_pointages')
        .select('id, chantier_planning_id, chantier_id, tache_id, user_id, member_id, date, hours, start_time, description, created_at, profile:profiles(full_name), membre:chantier_equipe_membres(prenom, name), tache:chantier_taches(title), chantier:chantiers!inner(id, title, organization_id, is_archived, status, client:clients(company_name, first_name, last_name, contact_name, email))')
        .eq('chantier.organization_id', orgId)
        .eq('chantier.is_archived', false)
        .eq('date', today)
        .order('start_time', { ascending: true, nullsFirst: false })
        .limit(40),

      supabase
        .from('activity_log')
        .select('user_id, entity_id, metadata, created_at')
        .eq('organization_id', orgId)
        .eq('action', 'chantier_task.completed')
        .gte('created_at', `${today}T00:00:00+02:00`)
        .lt('created_at', `${tomorrow}T00:00:00+02:00`)
        .order('created_at', { ascending: false })
        .limit(25),

      supabase
        .from('chantier_notes')
        .select('id, content, created_at, author:profiles(full_name), chantier:chantiers!inner(id, title, organization_id, is_archived, status, client:clients(company_name, first_name, last_name, contact_name, email))')
        .eq('chantier.organization_id', orgId)
        .eq('chantier.is_archived', false)
        .gte('created_at', `${today}T00:00:00+02:00`)
        .lt('created_at', `${tomorrow}T00:00:00+02:00`)
        .order('created_at', { ascending: false })
        .limit(20),

      supabase
        .from('chantier_photos')
        .select('id, title, caption, taken_at, created_at, uploader:profiles(full_name), tache:chantier_taches(title), chantier:chantiers!inner(id, title, organization_id, is_archived, status, client:clients(company_name, first_name, last_name, contact_name, email))')
        .eq('chantier.organization_id', orgId)
        .eq('chantier.is_archived', false)
        .gte('created_at', `${today}T00:00:00+02:00`)
        .lt('created_at', `${tomorrow}T00:00:00+02:00`)
        .order('created_at', { ascending: false })
        .limit(20),

      // Planning des 7 prochains jours (hors aujourd'hui)
      supabase
        .from('chantier_plannings')
        .select('id, planned_date, start_time, end_time, label, team_size, notes, member_id, equipe_id, chantier:chantiers!inner(id, title, organization_id, is_archived, status, client:clients(company_name, first_name, last_name, contact_name, email)), member:chantier_equipe_membres(prenom, name), equipe:chantier_equipes(id, name)')
        .eq('chantier.organization_id', orgId)
        .eq('chantier.is_archived', false)
        .not('chantier.status', 'in', '("termine","annule")')
        .gt('planned_date', today)
        .lte('planned_date', in7days)
        .order('planned_date', { ascending: true })
        .order('start_time', { ascending: true, nullsFirst: false })
        .limit(20),

      // Demandes de devis à traiter (lues ou non, tant que ni converties ni archivées)
      supabase
        .from('quote_requests')
        .select('id, name, company_name, subject, description, status, created_at')
        .eq('organization_id', orgId)
        .in('status', ['new', 'read'])
        .order('created_at', { ascending: false })
        .limit(5),

      supabase
        .from('invoices')
        .select(`id, number, title, status, total_ttc, total_paid, issue_date, due_date, ${CLIENT_JOIN}`)
        .eq('organization_id', orgId)
        .eq('is_archived', false)
        .order('issue_date', { ascending: false, nullsFirst: false })
        .limit(8),

      supabase
        .from('clients')
        .select('id, company_name, contact_name, first_name, last_name, email, phone, mobile, city, status, payment_terms_days, total_revenue, total_paid, internal_notes, notes')
        .eq('organization_id', orgId)
        .eq('is_archived', false)
        .order('total_revenue', { ascending: false, nullsFirst: false })
        .limit(10),

      // Clients récents (pour les actions)
      supabase
        .from('clients')
        .select('id, company_name, contact_name, first_name, last_name, email')
        .eq('organization_id', orgId)
        .order('created_at', { ascending: false })
        .limit(10),

      // Équipes (pour les actions planning)
      supabase
        .from('chantier_equipes')
        .select('id, name, membres:chantier_equipe_membres(id, prenom, name, role_label)')
        .eq('organization_id', orgId)
        .order('name', { ascending: true })
        .limit(20),

      // Membres individuels sans équipe
      supabase
        .from('chantier_equipe_membres')
        .select('id, prenom, name, role_label')
        .eq('organization_id', orgId)
        .is('equipe_id', null)
        .order('name', { ascending: true })
        .limit(40),

      supabase
        .from('maintenance_contracts')
        .select('id, title, status, prochaine_intervention, site_name, site_city, client:clients(company_name, first_name, last_name)')
        .eq('organization_id', orgId)
        .neq('status', 'résilié')
        .order('prochaine_intervention', { ascending: true, nullsFirst: false })
        .limit(12),

      supabase
        .from('maintenance_interventions')
        .select('id, maintenance_contract_id, date_intervention, start_time, end_time, observations, statut, intervenant_member_id, intervenant:chantier_equipe_membres(prenom, name), contract:maintenance_contracts!inner(title, organization_id)')
        .eq('contract.organization_id', orgId)
        .eq('date_intervention', today)
        .in('statut', ['planifiée', 'réalisée'])
        .order('start_time', { ascending: true, nullsFirst: false })
        .limit(12),

      supabase
        .from('maintenance_interventions')
        .select('id, maintenance_contract_id, date_intervention, start_time, end_time, observations, statut, intervenant_member_id, intervenant:chantier_equipe_membres(prenom, name), contract:maintenance_contracts!inner(title, organization_id)')
        .eq('contract.organization_id', orgId)
        .gt('date_intervention', today)
        .lte('date_intervention', in7days)
        .in('statut', ['planifiée'])
        .order('date_intervention', { ascending: true })
        .order('start_time', { ascending: true, nullsFirst: false })
        .limit(20),
    ])

    // Normalisation : résoudre client_name depuis la relation clients, en
    // direct (quotes, invoices, chantiers) comme via un join chantier imbriqué.
    for (const row of [
      ...(recentQuotes ?? []), ...(overdueInvoices ?? []), ...(expiringQuotes ?? []),
      ...(activeChantiers ?? []), ...(recentInvoices ?? []),
    ]) {
      ;(row as any).client_name = clientNameFromJoin((row as any).client)
    }
    for (const row of [
      ...(todayPlanning ?? []), ...(weekPlanning ?? []), ...(todayPointages ?? []),
      ...(todayNotes ?? []), ...(todayPhotos ?? []), ...(lateTasks ?? []),
    ]) {
      const chantier = Array.isArray((row as any).chantier) ? (row as any).chantier[0] : (row as any).chantier
      if (chantier && chantier.client_name === undefined) {
        chantier.client_name = clientNameFromJoin(chantier.client)
      }
    }

    const equipeMembersById = new Map<string, string>()
    for (const e of equipes ?? []) {
      const eq = e as any
      const members = (eq.membres ?? [])
        .map((m: any) => [m.prenom, m.name].filter(Boolean).join(' ').trim())
        .filter(Boolean)
      if (eq.id) equipeMembersById.set(eq.id, members.join(', '))
    }

    const pointedPlanningIds = new Set((todayPointages ?? []).map((p: any) => p.chantier_planning_id).filter(Boolean))
    const pointedPlanningKeys = new Set((todayPointages ?? []).map((p: any) => `${p.chantier_id}:${p.date}:${p.member_id ?? p.user_id ?? '*'}`))
    const pointedPlanningDayKeys = new Set((todayPointages ?? []).map((p: any) => `${p.chantier_id}:${p.date}`))
    const todaySlotPointageStatus = (slot: any): string => {
      if (pointedPlanningIds.has(slot.id)) return 'statut : créneau déjà pointé'
      const chantierId = (slot.chantier as any)?.id ?? ''
      const directKey = `${chantierId}:${today}:${slot.member_id ?? '*'}`
      const genericKey = `${chantierId}:${today}:*`
      if (pointedPlanningKeys.has(directKey) || pointedPlanningKeys.has(genericKey)) return 'statut : créneau déjà pointé'
      const dayKey = `${chantierId}:${today}`
      if (pointedPlanningDayKeys.has(dayKey)) return 'statut : pointage enregistré sur ce chantier aujourd’hui'
      return 'statut : pas encore pointé'
    }

    const formatPlanningIntervenant = (slot: any): string | null => {
      const m = slot.member as any
      if (m) {
        const full = [m.prenom, m.name].filter(Boolean).join(' ').trim()
        return full || null
      }

      const eq = slot.equipe as any
      if (eq) {
        const members = equipeMembersById.get(eq.id ?? slot.equipe_id)
        return members ? `équipe ${eq.name}, membres : ${members}` : `équipe ${eq.name}`
      }

      return null
    }

    // Construction du contexte injecté dans le prompt
    const contextLines: string[] = [
      `Date du jour : ${today}`,
      `Page actuelle : ${page ?? 'Atelier'}`,
      `URL actuelle : ${pathname ?? '/'}`,
      '',
      businessPrompt,
    ]

    if (pageContext) {
      contextLines.push('', `Contexte de la page ouverte : ${JSON.stringify(pageContext)}`)
    }

    if (ragContext) {
      contextLines.push('', 'Mémoire entreprise (extraits pertinents) :', ragContext)
    }

    if (recentConversationContext) {
      contextLines.push('', 'Échanges récents avec cette entreprise (autre session, pour continuité) :', recentConversationContext)
    }

    if (todayPointages?.length || todayCompletedTasks?.length || todayNotes?.length || todayPhotos?.length) {
      contextLines.push('', `Réalisé aujourd'hui (${today}) :`)

      if (todayPointages?.length) {
        contextLines.push('  Pointages enregistrés :')
        for (const p of todayPointages) {
          const chantier = (p as any).chantier
          const memberName = [(p as any).membre?.prenom, (p as any).membre?.name].filter(Boolean).join(' ').trim()
          const person = (p as any).profile?.full_name ?? (memberName || 'Intervenant non renseigné')
          const detail = [
            p.start_time ? `début ${String(p.start_time).slice(0, 5)}` : null,
            `${p.hours ?? '?'}h`,
            (p as any).tache?.title ? `tâche "${(p as any).tache.title}"` : null,
            p.description ? shortText(p.description, 120) : null,
          ].filter(Boolean).join(', ')
          contextLines.push(`    ${person} - chantier "${chantier?.title ?? '?'}" (${clientNameFromJoin(chantier?.client) ?? '?'}) - ${detail}${(p as any).chantier_planning_id ? ` - lié au créneau ${((p as any).chantier_planning_id as string).slice(0, 8)}` : ''}`)
        }
      }

      if (todayCompletedTasks?.length) {
        contextLines.push('  Tâches terminées :')
        for (const log of todayCompletedTasks) {
          const meta = (log.metadata ?? {}) as Record<string, unknown>
          contextLines.push(`    ${meta.actor_name ?? 'Quelqu’un'} a terminé "${meta.task_title ?? 'tâche'}"${meta.chantier_title ? ` sur "${meta.chantier_title}"` : ''}.`)
        }
      }

      if (todayNotes?.length) {
        contextLines.push('  Notes chantier ajoutées :')
        for (const note of todayNotes) {
          const chantier = (note as any).chantier
          const author = (note as any).author?.full_name ?? 'Auteur non renseigné'
          contextLines.push(`    ${author} - "${chantier?.title ?? '?'}" : ${shortText(note.content, 140)}`)
        }
      }

      if (todayPhotos?.length) {
        contextLines.push('  Photos/preuves ajoutées :')
        for (const photo of todayPhotos) {
          const chantier = (photo as any).chantier
          const uploader = (photo as any).uploader?.full_name ?? 'Auteur non renseigné'
          const label = shortText(photo.title ?? photo.caption ?? (photo as any).tache?.title ?? 'photo ajoutée', 120)
          contextLines.push(`    ${uploader} - "${chantier?.title ?? '?'}" : ${label}`)
        }
      }
    } else {
      contextLines.push('', `Réalisé aujourd'hui (${today}) : aucun pointage, tâche terminée, note ou photo enregistré.`)
    }

    // Planning du jour
    if (todayPlanning?.length) {
      contextLines.push('', `Planning du jour (${today}) - tous les créneaux, même ceux déjà pointés :`)
      for (const slot of todayPlanning) {
        const c = (slot.chantier as any)
        const horaire = slot.start_time
          ? `${slot.start_time.slice(0, 5)}${slot.end_time ? ` - ${slot.end_time.slice(0, 5)}` : ''}`
          : null
        const intervenant = formatPlanningIntervenant(slot)
        const details = [todaySlotPointageStatus(slot), horaire, intervenant ? `intervenant : ${intervenant}` : null, slot.label, slot.notes].filter(Boolean).join(', ')
        contextLines.push(`  [SLOT:${slot.id}] Chantier "${c?.title ?? '?'}" (client : ${clientNameFromJoin(c?.client) ?? '?'})${details ? ` - ${details}` : ''}`)
      }
    } else {
      contextLines.push('', `Planning du jour (${today}) : aucune intervention planifiée.`)
    }

    // Planning de la semaine à venir
    if (weekPlanning?.length) {
      contextLines.push('', 'Planning des 7 prochains jours :')
      for (const slot of weekPlanning) {
        const c = (slot.chantier as any)
        const horaire = slot.start_time
          ? `${slot.start_time.slice(0, 5)}${slot.end_time ? ` - ${slot.end_time.slice(0, 5)}` : ''}`
          : null
        const intervenant = formatPlanningIntervenant(slot)
        const details = [horaire, intervenant ? `intervenant : ${intervenant}` : null, slot.notes].filter(Boolean).join(', ')
        contextLines.push(`  [SLOT:${slot.id}] ${slot.planned_date} - Chantier "${c?.title ?? '?'}" (client : ${clientNameFromJoin(c?.client) ?? '?'})${details ? ` - ${details}` : ''}`)
      }
    }

    if (todayMaintenance?.length || weekMaintenance?.length) {
      contextLines.push('', 'Interventions entretien planifiées :')
      for (const iv of [...(todayMaintenance ?? []), ...(weekMaintenance ?? [])]) {
        const contract = Array.isArray((iv as any).contract) ? (iv as any).contract[0] : (iv as any).contract
        const intervenant = (iv as any).intervenant
        const fullName = [intervenant?.prenom, intervenant?.name].filter(Boolean).join(' ').trim()
        const horaire = iv.start_time
          ? `${String(iv.start_time).slice(0, 5)}${iv.end_time ? ` - ${String(iv.end_time).slice(0, 5)}` : ''}`
          : null
        const details = [horaire, fullName ? `intervenant : ${fullName}` : null, iv.observations].filter(Boolean).join(', ')
        contextLines.push(`  [SLOT:maintenance:${iv.id}] ${iv.date_intervention} - Entretien "${contract?.title ?? '?'}" [MAINTENANCE_CONTRACT:${iv.maintenance_contract_id}]${details ? ` - ${details}` : ''}`)
      }
    }

    if (maintenanceContracts?.length) {
      contextLines.push('', 'Contrats entretien actifs (pour brief_nora entretien) :')
      for (const contract of maintenanceContracts) {
        const client = Array.isArray((contract as any).client) ? (contract as any).client[0] : (contract as any).client
        const clientName = client?.company_name ?? [client?.first_name, client?.last_name].filter(Boolean).join(' ')
        contextLines.push(`  [MAINTENANCE_CONTRACT:${contract.id}] ${contract.title}${clientName ? ` - client ${clientName}` : ''}${contract.site_name ? ` - site ${contract.site_name}` : ''}${contract.site_city ? ` - ${contract.site_city}` : ''}${contract.prochaine_intervention ? ` - prochaine ${contract.prochaine_intervention}` : ''}`)
      }
    }

    // Tâches en retard
    if (lateTasks?.length) {
      contextLines.push('', 'Tâches en retard :')
      for (const t of lateTasks) {
        const c = (t.chantier as any)
        contextLines.push(`  [${t.id}] "${t.title}" - chantier "${c?.title ?? '?'}" - échue le ${t.due_date}`)
      }
    }

    // Devis expirant bientôt
    if (expiringQuotes?.length) {
      contextLines.push('', 'Devis expirant dans les 3 prochains jours :')
      for (const q of expiringQuotes) {
        contextLines.push(`  ${(q as any).number ?? '?'} - ${clientNameFromJoin((q as any).client) ?? '?'} - expire le ${q.valid_until} - ${fmt(q.total_ttc)}`)
      }
    }

    // Factures en attente ou en retard
    if (overdueInvoices?.length) {
      contextLines.push('', 'Factures en attente de paiement :')
      for (const inv of overdueInvoices) {
        const retard = inv.due_date && inv.due_date < today ? ` (EN RETARD depuis le ${inv.due_date})` : ` (échéance ${inv.due_date ?? 'non définie'})`
        contextLines.push(`  [${inv.id}] ${inv.number} - ${clientNameFromJoin((inv as any).client) ?? '?'} - ${fmt(inv.total_ttc)}${retard}`)
      }
    }

    if (recentInvoices?.length) {
      contextLines.push('', 'Dernières factures :')
      for (const inv of recentInvoices) {
        const paid = inv.total_paid != null && inv.total_paid > 0 ? `, encaissé ${fmt(inv.total_paid)}` : ''
        contextLines.push(`  [${inv.id}] ${inv.number ?? inv.title ?? 'Facture'} - ${clientNameFromJoin((inv as any).client) ?? '?'} - ${inv.status} - ${fmt(inv.total_ttc)}${paid} - échéance ${inv.due_date ?? 'n/a'}`)
      }
    }

    // Derniers devis
    if (recentQuotes?.length) {
      contextLines.push('', 'Devis récents :')
      for (const q of recentQuotes) {
        contextLines.push(`  [${q.id}] ${(q as any).number ?? '?'} - ${clientNameFromJoin((q as any).client) ?? '?'} - ${q.status} - ${fmt(q.total_ttc)}`)
      }
    }

    // Chantiers actifs
    if (activeChantiers?.length) {
      contextLines.push('', 'Chantiers actifs (utilise ces IDs pour les actions planning) :')
      for (const c of activeChantiers) {
        contextLines.push(`  [CHANTIER:${c.id}] ${c.title} - ${(c as any).client_name ?? ''} - fin prévue : ${c.end_date ?? 'non définie'}`)
      }
    }

    // Équipes et membres (pour actions planning)
    if (equipes?.length) {
      contextLines.push('', 'Équipes disponibles (pour les actions planning) :')
      for (const e of equipes) {
        const eq = e as any
        const membresStr = (eq.membres ?? []).map((m: any) => {
          const full = [m.prenom, m.name].filter(Boolean).join(' ')
          return `${full}${m.role_label ? ` (${m.role_label})` : ''} [MEMBER:${m.id}]`
        }).join(', ')
        contextLines.push(`  [EQUIPE:${eq.id}] ${eq.name}${membresStr ? ` (membres : ${membresStr})` : ''}`)
      }
    }
    if (membresIndividuels?.length) {
      contextLines.push('', 'Membres individuels disponibles (sans équipe) :')
      for (const m of membresIndividuels) {
        const full = [m.prenom, m.name].filter(Boolean).join(' ')
        contextLines.push(`  [MEMBER:${m.id}] ${full}${m.role_label ? ` (${m.role_label})` : ''}`)
      }
    }

    // Nouvelles demandes de devis
    if (newRequests?.length) {
      contextLines.push('', 'Demandes de devis à traiter (non converties en devis, non archivées) :')
      for (const r of newRequests) {
        const who = r.company_name ?? r.name ?? '?'
        contextLines.push(`  ${who} - "${r.subject ?? r.description?.slice(0, 60) ?? '?'}"`)
      }
    }

    const clientMap = new Map<string, any>()
    for (const cl of keyClients ?? []) clientMap.set(cl.id, cl)
    for (const cl of recentClients ?? []) clientMap.set(cl.id, cl)
    const clientsForContext = [...clientMap.values()].slice(0, 14)

    // Clients disponibles (pour les redirections et actions)
    if (clientsForContext.length) {
      contextLines.push('', 'Clients à connaître (importants ou récents) :')
      for (const cl of clientsForContext) {
        const name = cl.company_name ?? [cl.first_name, cl.last_name].filter(Boolean).join(' ') ?? cl.contact_name ?? cl.email ?? '?'
        const notes = shortText(cl.internal_notes ?? cl.notes, 120)
        contextLines.push(`  [${cl.id}] ${name}${cl.city ? ` (${cl.city})` : ''}${cl.status ? ` - statut ${cl.status}` : ''}${cl.payment_terms_days != null ? ` - délai paiement ${cl.payment_terms_days}j` : ''}${cl.total_revenue != null ? ` - CA ${fmt(cl.total_revenue)}` : ''}${notes ? ` - note : ${notes}` : ''}`)
      }
    }

    // Le répertoire email complet n'est plus injecté en permanence (coûteux,
    // peu utilisé) : pour un destinataire précis, search_client renvoie déjà
    // son email ; pour un envoi groupé, recipient_filter est résolu côté
    // serveur sans avoir besoin de connaître chaque contact à l'avance.
    contextLines.push('', 'Pour draft_email : cherche un destinataire précis via search_client (qui renvoie son email), ou utilise recipient_filter pour un groupe : { mode: "all_active" } ou { mode: "by_status", statuses: ["prospect" | "lead_hot" | "lead_cold" | "active" | "subcontractor" | "inactive"] }. Maximum 50 destinataires. Ne jamais inventer une adresse email.')

    // Messages des autres assistants adressés à Sarah — injectés puis marqués consommés
    const incomingBriefs = ((incomingBriefsResult as any)?.data ?? []) as Array<{ id: string; source_assistant: string; payload: Record<string, unknown>; created_at: string }>
    if (incomingBriefs.length > 0) {
      const SOURCE_NAMES: Record<string, string> = { marco: 'Chantier', chloe: 'Devis' }
      contextLines.push('', 'Messages des autres assistants (à mentionner à l\'utilisateur) :')
      for (const brief of incomingBriefs) {
        const from = SOURCE_NAMES[brief.source_assistant] ?? brief.source_assistant
        const description = typeof brief.payload?.description === 'string' ? brief.payload.description : JSON.stringify(brief.payload)
        contextLines.push(`  De ${from}, le ${String(brief.created_at).slice(0, 10)} : ${description}`)
      }
      void (async () => {
        try {
          await supabase
            .from('ai_briefs')
            .update({ status: 'consumed', consumed_at: new Date().toISOString() })
            .in('id', incomingBriefs.map(b => b.id))
            .eq('organization_id', orgId)
        } catch { /* non bloquant */ }
      })()
    }

    // Mémoire courte des actions : ce que Sarah a déjà fait récemment et ce qui
    // attend encore une validation, pour assurer la continuité entre conversations.
    const executedActions = ((executedActionsResult as any)?.data ?? []) as Array<{ type: string; title: string; description: string | null; executed_at: string | null; deep_link: string | null }>
    if (executedActions.length > 0) {
      contextLines.push('', 'Les dernières actions exécutées (validées par l\'utilisateur, à mentionner si on te demande ce qui a été fait) :')
      for (const a of executedActions) {
        const when = a.executed_at ? String(a.executed_at).slice(0, 10) : '?'
        contextLines.push(`  ${when} : ${a.title}${a.description && a.description !== a.title ? ` (${shortText(a.description, 100)})` : ''}`)
      }
    }
    const pendingActions = ((pendingActionsResult as any)?.data ?? []) as Array<{ type: string; title: string; created_at: string }>
    if (pendingActions.length > 0) {
      contextLines.push('', 'Actions déjà proposées, en attente de validation par l\'utilisateur. Ceci est un simple rappel pour toi, PAS un sujet à mentionner spontanément : ne les évoque QUE si l\'utilisateur pose une question sur ce sujet précis ou redemande la même action. Ne commence jamais un message par "j\'ai une action en attente" avant d\'avoir répondu à la question posée. Ne les repropose jamais à l\'identique :')
      for (const a of pendingActions) {
        contextLines.push(`  ${String(a.created_at).slice(0, 10)} : ${a.title}`)
      }
    }

    // Brief du jour (premier message uniquement) — injecté dans le contexte et marqué lu
    const dailyBriefRow = (dailyBriefResult as any)?.data?.[0] ?? null
    if (dailyBriefRow?.content && dailyBriefRow.metadata?.read !== true) {
      contextLines.push('', `Brief du jour (généré ce matin) :\n${dailyBriefRow.content}`)
      // Marquer lu de façon non-bloquante
      void (async () => {
        try {
          await supabase
            .from('company_memory')
            .update({ metadata: { ...dailyBriefRow.metadata, read: true } })
            .eq('id', dailyBriefRow.id)
            .eq('organization_id', orgId)
        } catch { /* non bloquant */ }
      })()
    }

    const userContext = contextLines.join('\n')
    const memorySavedThisConversation = { count: 0 }

    // Message utilisateur : texte seul, ou multimodal si une pièce jointe est fournie.
    const userMessageContent: string | Array<Record<string, unknown>> = attachment
      ? [
          { type: 'text', text: `${message}\n\n(Pièce jointe fournie : ${attachment.name})` },
          { type: 'image_url', image_url: { url: attachment.dataUrl } },
        ]
      : message

    const apiMessages: Array<{ role: string; content: string | Array<Record<string, unknown>> }> = [
      { role: 'system', content: `${SYSTEM_PROMPT}\n\n---\nCONTEXTE ATELIER (mis à jour à chaque message) :\n${userContext}\n\n---\n${SARAH_VOICE_REMINDER}` },
      ...conversationHistory.slice(0, -1).map(h => ({
        role: h.role === 'user' ? 'user' : 'assistant',
        content: h.content,
      })),
      { role: 'user', content: userMessageContent },
    ]

    // Boucle d'outils bornée : un seul aller-retour ne permettait pas à Sarah de
    // se rattraper si un premier appel d'outil renvoyait un résultat vide ou
    // insuffisant (ex: chercher un chantier par nom de client puis devoir
    // enchaîner sur search_documents). On garde les tools disponibles sur
    // chaque tour, jusqu'à 3 tours d'appels d'outils avant de forcer le JSON final.
    const loopMessages: Array<{ role: string; content?: string | Array<Record<string, unknown>>; tool_calls?: unknown; tool_call_id?: string }> = [...apiMessages]
    let assistantMsg: { content?: string; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } | undefined
    let pendingActionFromTool: { type: string; payload: Record<string, unknown> } | null = null
    const MAX_TOOL_ROUNDS = 3

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const isLastAllowedRound = round === MAX_TOOL_ROUNDS
      const result = await callAI<any>({
        organizationId: orgId,
        provider: 'openrouter',
        feature: 'sarah_assistant',
        model: MODEL,
        inputKind: attachment && round === 0 ? 'mixed' : 'text',
        request: {
          body: {
            messages: loopMessages,
            // Sur le dernier tour autorisé, on retire les tools pour forcer une
            // réponse JSON finale plutôt qu'un nouvel appel d'outil.
            ...(isLastAllowedRound ? {} : { tools: SARAH_TOOLS, tool_choice: 'auto' }),
            temperature: 0.3,
            // Budget calibré pour laisser de la marge à une réponse JSON avec
            // action jointe sans la tronquer en plein milieu.
            max_tokens: round === 0 ? 1600 : 1400,
            ...(isLastAllowedRound ? { response_format: { type: 'json_object' } } : {}),
          },
        },
      })

      const responseData = result.data as { choices?: Array<{ message?: { content?: string; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }> }
      assistantMsg = responseData?.choices?.[0]?.message

      if (!assistantMsg?.tool_calls?.length || isLastAllowedRound) break

      loopMessages.push(assistantMsg as any)
      for (const tc of assistantMsg.tool_calls) {
        let args: Record<string, unknown> = {}
        try { args = JSON.parse(tc.function.arguments) } catch { /* ignore */ }
        // Le modèle appelle parfois un TYPE D'ACTION comme un outil : on capture
        // le payload pour reconstruire la carte nous-mêmes si sa réponse finale
        // ne la contient pas (il "oublie" souvent après le message correctif).
        if (SARAH_ACTION_TYPES.has(tc.function.name)) {
          pendingActionFromTool = { type: tc.function.name, payload: args }
        }
        const toolResult = await executeSarahTool(tc.function.name, args, orgId, memorySavedThisConversation, conversationId)
        if (process.env.NODE_ENV !== 'production') {
          console.log(`[sarah tool] round ${round} ${tc.function.name}(${tc.function.arguments}) -> ${toolResult.slice(0, 200)}`)
        }
        loopMessages.push({ role: 'tool', tool_call_id: tc.id, content: toolResult })
      }
    }

    // Si le dernier tour a encore renvoyé des tool_calls (JSON forcé sans tools,
    // ne devrait pas arriver mais on protège contre un contenu vide).
    if (assistantMsg?.tool_calls?.length && !assistantMsg?.content) {
      const parsed2 = { reply: "Je n'ai pas réussi à formuler ma réponse correctement. Tu peux reformuler ta demande ?" }
      return NextResponse.json(parsed2)
    }

    if (loopMessages.length > apiMessages.length) {
      const content2 = assistantMsg?.content ?? ''
      const raw2 = extractJson(content2)
      let parsed2: { reply: string; action?: unknown }
      try { parsed2 = JSON.parse(raw2) } catch { parsed2 = { reply: safeReplyFromRaw(raw2) } }
      if (typeof parsed2.reply !== 'string' || !parsed2.reply) {
        parsed2.reply = safeReplyFromRaw(raw2, parsed2.action)
      }

      // Carte oubliée par le modèle après un tool call sur un type d'action :
      // on la reconstruit depuis les arguments capturés.
      if (!parsed2.action && pendingActionFromTool) {
        const defaults = SARAH_ACTION_DEFAULTS[pendingActionFromTool.type] ?? { label: 'Action Sarah', risk: 'medium' as const }
        parsed2.action = {
          type: pendingActionFromTool.type,
          label: defaults.label,
          description: parsed2.reply.slice(0, 180),
          risk: defaults.risk,
          payload: pendingActionFromTool.payload,
        }
      }

      await resolveActionOrAskForClient(orgId, user?.id ?? null, conversationId, parsed2, message)
      void persistConversationTurn({ orgId, userId: user?.id ?? null, conversationId, userMessage: message, reply: parsed2.reply })
      return NextResponse.json(parsed2)
    }

    // Pas de tool call — réponse directe JSON
    const rawContent = assistantMsg?.content ?? ''
    const raw = extractJson(rawContent)
    let parsed: { reply: string; action?: unknown }
    try { parsed = JSON.parse(raw) } catch { parsed = { reply: safeReplyFromRaw(raw) } }
    if (typeof parsed.reply !== 'string' || !parsed.reply) {
      parsed.reply = safeReplyFromRaw(raw, parsed.action)
    }

    await resolveActionOrAskForClient(orgId, user?.id ?? null, conversationId, parsed, message)
    void persistConversationTurn({ orgId, userId: user?.id ?? null, conversationId, userMessage: message, reply: parsed.reply })
    return NextResponse.json(parsed)
  } catch (err) {
    if (err instanceof AIModuleDisabledError) {
      return NextResponse.json({ error: 'module_disabled', code: 'module_disabled' }, { status: 403 })
    }
    if (err instanceof AIRateLimitError) {
      return NextResponse.json({ error: 'rate_limit', code: 'rate_limit' }, { status: 429 })
    }
    if (err instanceof AIProviderCreditError && err.aiBillingMode === 'client_owned') {
      return NextResponse.json({ error: 'openrouter_credits', code: 'openrouter_credits' }, { status: 402 })
    }
    if (err instanceof AIQuotaExceededError) {
      return NextResponse.json({
        error: 'quota_exceeded',
        code: 'quota_exceeded',
        quotaMonthly: err.quotaMonthly,
        usedQuantity: err.usedQuantity,
      }, { status: 402 })
    }
    console.error('[sarah-secretary]', err)
    return NextResponse.json({ error: 'server_error', code: 'server_error' }, { status: 500 })
  }
}
