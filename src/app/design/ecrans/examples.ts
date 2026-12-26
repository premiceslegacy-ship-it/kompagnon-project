import type { Client } from '@/lib/data/queries/clients'
import type { ChantierDetail, GlobalPlanning, Tache } from '@/lib/data/queries/chantiers'
import type { Quote, QuoteWithItems } from '@/lib/data/queries/quotes'
import type { Invoice } from '@/lib/data/queries/invoices'

export function examples(today: string) {
  const created_at = today + 'T09:00:00Z'
  const clients: Client[] = ['Maison Lafitte', 'Les Terrasses', 'Studio Millet', 'Atelier Lenoir'].map((company_name, i) => ({
    id: 'ex-client-' + i, company_name, type: 'company', organization_id: 'exemple', created_at,
    contact_name: null, first_name: null, last_name: null, email: null, phone: null, siret: null,
    address_line1: null, postal_code: null, city: ['Nantes', 'Rezé', 'Orvault', 'Nantes'][i],
    status: i === 3 ? 'prospect' : 'active', source: null, total_revenue: [1840, 6200, 3260, 0][i],
    payment_terms_days: 30, internal_notes: null, last_activity_at: today,
  }))
  const sites: ChantierDetail[] = ['Peinture du salon', 'Terrasse en bois', 'Pose du parquet', 'Façade sur cour'].map((title, i) => ({
    id: 'ex-chantier-' + i, title, created_at, description: null, status: i < 2 ? 'en_cours' : 'planifie',
    address_line1: null, postal_code: null, city: clients[i].city, start_date: today, end_date: null, estimated_end_date: null,
    budget_ht: [1770, 6700, 2840, 4010][i], target_margin_pct: 25, montant_periode_ht: null,
    libelle_facturation_periode: null, periode_facturation: null, jour_facturation: null, prochaine_facturation: null,
    default_retention_pct: 0, quote_id: null, reception_status: null, reception_at: null, reception_notes: null,
    contact_name: null, contact_phone: null, contact_email: null, recurrence: null, recurrence_times: null,
    recurrence_team_size: null, recurrence_duration_h: null, recurrence_notes: null, client: clients[i],
    taches_count: 3, taches_done: [1, 2, 0, 0][i], total_hours: 0, photos_count: 0,
  }))
  const quotes: Quote[] = sites.map(({title, budget_ht, client}, i) => ({
    id: 'ex-devis-' + i, number: 'D-00' + (i + 1), title, created_at, client,
    status: i === 0 ? 'draft' : i === 1 ? 'accepted' : 'sent', total_ht: budget_ht,
    total_ttc: budget_ht * 1.1, currency: 'EUR', validity_days: 30, valid_until: null,
    sent_at: i ? created_at : null, signed_at: i === 1 ? created_at : null,
  }))
  const invoices: Invoice[] = quotes.map((quote, i) => ({
    ...quote, id: 'ex-facture-' + i, number: 'F-00' + (i + 1), status: i === 1 ? 'paid' : 'sent',
    invoice_type: 'standard', total_paid: i === 1 ? quote.total_ttc : 0, issue_date: today, due_date: null,
    balance_due_date: null, paid_at: i === 1 ? created_at : null, quote_id: quote.id, chantier_id: sites[i].id,
    period_from: null, period_to: null, billing_period_key: null,
  }))
  const tasks: Tache[] = ['Protéger les sols', 'Préparer les murs', 'Appliquer deux couches'].map((title, i) => ({
    id: 'ex-tache-' + i, chantier_id: sites[0].id, title, description: null, progress_note: null, position: i,
    status: i === 0 ? 'termine' : i === 1 ? 'en_cours' : 'a_faire', assigned_to: null, due_date: today,
    completed_at: i === 0 ? created_at : null, created_at, jalon_id: null, assignments: [],
  }))
  const draft: QuoteWithItems = {
    ...quotes[0], client_request_description: null, client_request_visible_on_pdf: true, notes_client: null,
    payment_conditions: null, discount_rate: null, deposit_rate: null, aid_label: null, aid_amount: null,
    show_section_subtotals: false, variant_group_id: null, variant_label: null, technical_checklist: null,
    unsectionedItems: [], sections: [{ id: 'ex-lot', title: 'Peinture', quote_id: quotes[0].id, position: 0,
      items: tasks.map(({ title }, i) => ({
        id: 'ex-ligne-' + i, quote_id: quotes[0].id, section_id: 'ex-lot', type: 'custom', material_id: null,
        labor_rate_id: null, designation: title, details: null, description: title, quantity: i ? 70 : 1,
        unit: i ? 'm²' : 'forfait', unit_price: [90, 6, 18][i], unit_cost_ht: null, ai_confidence: null,
        ai_source: null, ai_warnings: null, vat_rate: 10, total_ht: [90, 420, 1260][i], position: i,
        length_m: null, width_m: null, height_m: null, dim_quantity: 1, is_internal: false, metal_grid_id: null,
        price_pending: false, labor_category: null,
      })),
    }],
  }
  const slots = sites.slice(0, 2).map((site, i) => ({
    id: 'ex-passage-' + i, chantier_id: site.id, chantier_title: site.title, chantier_address: site.city,
    start_time: i ? '14:00' : '08:30', end_time: i ? '17:00' : '11:30', label: i ? 'Pose' : 'Préparation', notes: null,
  }))
  const planning: GlobalPlanning[] = slots.map((slot, i) => ({
    ...slot, event_type: 'chantier', title: null, planned_date: today, equipe_id: null, member_id: null, team_size: 2,
    created_at, route_id: null, route_order: null, duration_min: null, travel_from_prev_min: null, arrived_at: null,
    chantier_city: sites[i].city, chantier_status: sites[i].status, chantier_color_idx: i,
    chantier_address_line1: null, chantier_postal_code: null,
  }))
  return { clients, sites, tasks, draft, quotes, invoices, slots, planning }
}
