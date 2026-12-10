import { createHash } from 'node:crypto'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { test, expect, type QualificationTenant } from './fixtures'

async function originalInvoicePdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const page = pdf.addPage()
  page.drawText('Facture de qualification : cuisine 600 EUR HT + salle de bain 400 EUR HT. TVA 200 EUR.', { x: 30, y: 750, size: 10, font })
  const attachment = new Uint8Array(1_150_000)
  let seed = 0x12345678
  for (let i = 0; i < attachment.length; i++) {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    attachment[i] = seed & 0xff
  }
  await pdf.attach(attachment, 'annexe-technique-qualification.bin', { mimeType: 'application/octet-stream' })
  return Buffer.from(await pdf.save())
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function acceptedBudgetQuote(tenant: QualificationTenant, amount: number, parentQuoteId?: string): Promise<string> {
  const { data: draft, error: draftError } = await tenant.admin.from('quotes').insert({
    organization_id: tenant.orgId, client_id: tenant.clientId, created_by: tenant.userId,
    status: 'draft', currency: 'EUR', parent_quote_id: parentQuoteId ?? null,
    title: parentQuoteId ? 'Avenant de qualification accepté manuellement' : 'Devis de qualification accepté manuellement',
  }).select('id').single()
  if (draftError || !draft) throw new Error('Impossible de préparer le brouillon contractuel.')
  const { error: itemError } = await tenant.admin.from('quote_items').insert({
    quote_id: draft.id, description: 'Prestation de qualification', type: 'custom',
    quantity: 1, unit: 'forfait', unit_price: amount, vat_rate: 20, position: 0,
  })
  if (itemError) throw new Error('Impossible de préparer les lignes du budget contractuel.')
  const { data: accepted, error: acceptanceError } = await tenant.admin.from('quotes')
    .update({ status: 'accepted' }).eq('id', draft.id).eq('organization_id', tenant.orgId)
    .select('id,total_ht,document_snapshot').single()
  if (acceptanceError || !accepted?.document_snapshot || Number(accepted.total_ht) !== amount) {
    throw new Error('Le budget contractuel doit être recalculé et figé par la transition d’acceptation.')
  }
  return accepted.id
}

test('une facture fournisseur répartit ses coûts sans doublon et conserve son original dans les deux chantiers', async ({ page, qualification }) => {
  test.setTimeout(300_000)
  await page.setViewportSize({ width: 390, height: 844 })
  const { data: sites, error: sitesError } = await qualification.admin.from('chantiers').insert([
    { organization_id: qualification.orgId, title: 'Qualification cuisine', budget_ht: 2000, target_margin_pct: 30, created_by: qualification.userId },
    { organization_id: qualification.orgId, title: 'Qualification salle de bain', budget_ht: 2000, target_margin_pct: 30, created_by: qualification.userId },
  ]).select('id,title')
  if (sitesError) throw new Error('Impossible de préparer les chantiers de qualification.')
  const cuisine = sites?.find(site => site.title === 'Qualification cuisine')
  const bain = sites?.find(site => site.title === 'Qualification salle de bain')
  if (!cuisine || !bain) throw new Error('Chantiers de qualification absents.')
  const pdf = await originalInvoicePdf()
  expect(pdf.byteLength).toBeGreaterThan(1024 * 1024)
  const invoiceNumber = `ST-${qualification.orgId.slice(0, 8)}`

  await page.goto('/login')
  await page.getByLabel('Email', { exact: true }).fill(qualification.email)
  await page.getByLabel('Mot de passe', { exact: true }).fill(qualification.password)
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
  await page.waitForURL('**/dashboard')
  await page.goto('/finances?tab=received')
  await page.getByRole('button', { name: 'Ajouter une facture fournisseur', exact: true }).click()
  let form = page.getByRole('dialog', { name: 'Ajouter une facture fournisseur', exact: true })
  await form.getByLabel('PDF original (obligatoire)', { exact: true }).setInputFiles({ name: 'facture-originale.pdf', mimeType: 'application/pdf', buffer: pdf })
  await form.getByRole('textbox', { name: 'Fournisseur', exact: true }).fill('Sous-traitant de qualification')
  await form.getByRole('textbox', { name: 'N° de facture', exact: true }).fill(invoiceNumber)
  await form.getByLabel('Date de facture', { exact: true }).fill('2026-12-06')
  await form.getByRole('textbox', { name: 'Montant HT (€)', exact: true }).fill('1000')
  await form.getByRole('textbox', { name: 'Montant de TVA (€)', exact: true }).fill('200')
  await form.getByRole('button', { name: 'Annuler', exact: true }).click()
  await page.getByRole('button', { name: 'Ajouter une facture fournisseur', exact: true }).click()
  form = page.getByRole('dialog', { name: 'Ajouter une facture fournisseur', exact: true })
  await expect(form.getByRole('textbox', { name: 'Fournisseur', exact: true })).toHaveValue('Sous-traitant de qualification')
  await expect(form).toContainText('facture-originale.pdf')
  await form.getByRole('button', { name: 'Ajouter la facture', exact: true }).click()
  const detail = page.getByRole('dialog', { name: `Facture ${invoiceNumber}`, exact: true })
  await expect(detail).toBeVisible({ timeout: 30_000 })

  const { data: invoice, error: invoiceError } = await qualification.admin.from('received_invoices')
    .select('id,total_ht,total_tva,total_ttc,source_type,pa_message_id')
    .eq('organization_id', qualification.orgId).eq('invoice_number', invoiceNumber).single()
  if (invoiceError || !invoice) throw new Error('Facture fournisseur non enregistrée.')
  expect(invoice).toMatchObject({ total_ht: 1000, total_tva: 200, total_ttc: 1200, source_type: 'manual', pa_message_id: null })
  const { error: expenseError } = await qualification.admin.from('chantier_expenses').insert({
    organization_id: qualification.orgId, chantier_id: cuisine.id, category: 'sous_traitance', label: 'Ancienne dépense liée à cette facture',
    amount_ht: 1000, vat_rate: 20, expense_date: '2026-12-06', received_invoice_id: invoice.id, created_by: qualification.userId,
  })
  if (expenseError) throw new Error('Impossible de préparer l’ancienne dépense liée.')
  const { error: legacyError } = await qualification.admin.from('received_invoices').update({ chantier_id: cuisine.id })
    .eq('id', invoice.id).eq('organization_id', qualification.orgId)
  if (legacyError) throw new Error('Impossible de préparer le rattachement historique.')
  let interruptedLoad = false
  await page.route('**/finances**', async (route) => {
    const request = route.request()
    if (request.method() === 'POST' && request.headers()['next-action'] && request.postData()?.includes(invoice.id)) {
      interruptedLoad = true
      await route.abort('failed')
      return
    }
    await route.continue()
  })
  await page.goto(`/finances?tab=received&received=${invoice.id}`)
  await expect(detail.getByRole('alert')).toBeVisible()
  expect(interruptedLoad).toBe(true)
  await page.unroute('**/finances**')
  await detail.getByRole('button', { name: 'Réessayer', exact: true }).click()
  await expect(detail.getByRole('combobox', { name: 'Chantier', exact: true })).toHaveValue(cuisine.id)
  await expect(detail.getByRole('combobox', { name: 'Taux de TVA', exact: true })).toHaveValue('')

  await detail.getByRole('textbox', { name: 'Libellé', exact: true }).fill('Pose cuisine')
  await detail.getByRole('combobox', { name: 'Catégorie', exact: true }).selectOption('sous_traitance')
  await detail.getByRole('combobox', { name: 'Chantier', exact: true }).selectOption(cuisine.id)
  await detail.getByRole('textbox', { name: 'Montant HT (€)', exact: true }).fill('600')
  await detail.getByRole('combobox', { name: 'Taux de TVA', exact: true }).selectOption('20')
  await expect(detail.getByRole('button', { name: 'Enregistrer la répartition', exact: true })).toBeDisabled()
  await detail.getByRole('button', { name: 'Ajouter une ligne', exact: true }).click()
  expect(Number((await detail.getByRole('textbox', { name: 'Montant HT (€)', exact: true }).nth(1).inputValue()).replace(',', '.'))).toBe(400)
  await expect(detail.getByRole('combobox', { name: 'Catégorie', exact: true }).nth(1)).toHaveValue('sous_traitance')
  await detail.getByRole('textbox', { name: 'Libellé', exact: true }).nth(1).fill('Pose salle de bain')
  await detail.getByRole('combobox', { name: 'Chantier', exact: true }).nth(1).selectOption(bain.id)
  await detail.getByRole('textbox', { name: 'Montant HT (€)', exact: true }).nth(1).fill('500')
  await detail.getByRole('combobox', { name: 'Taux de TVA', exact: true }).nth(1).selectOption('20')
  await expect(detail.getByRole('button', { name: 'Enregistrer la répartition', exact: true })).toBeDisabled()
  await detail.getByRole('button', { name: 'Annuler', exact: true }).click()
  await page.getByRole('button', { name: new RegExp(invoiceNumber) }).click()
  await expect(detail.getByRole('textbox', { name: 'Libellé', exact: true }).nth(1)).toHaveValue('Pose salle de bain')
  expect(Number((await detail.getByRole('textbox', { name: 'Montant HT (€)', exact: true }).nth(1).inputValue()).replace(',', '.'))).toBe(500)
  await expect(detail.getByRole('combobox', { name: 'Catégorie', exact: true }).nth(1)).toHaveValue('sous_traitance')
  await detail.getByRole('textbox', { name: 'Montant HT (€)', exact: true }).nth(1).fill('400')
  await detail.getByRole('button', { name: 'Enregistrer la répartition', exact: true }).click()
  await expect(detail.getByRole('button', { name: 'Modifier la répartition', exact: true })).toBeVisible()
  await expect(detail.getByRole('heading', { name: cuisine.title, exact: true })).toBeVisible()
  await expect(detail.getByRole('heading', { name: bain.title, exact: true })).toBeVisible()
  await expect(detail.getByRole('textbox', { name: 'Montant HT (€)', exact: true })).toHaveCount(0)
  await expect.poll(async () => {
    const { data, error } = await qualification.admin.from('received_invoice_allocations')
      .select('chantier_id,amount_ht_cents,vat_rate,label,category').eq('organization_id', qualification.orgId).eq('received_invoice_id', invoice.id)
    if (error || data?.length !== 2) return false
    return data.some(row => row.chantier_id === cuisine.id && Number(row.amount_ht_cents) === 60000 && Number(row.vat_rate) === 20 && row.label === 'Pose cuisine' && row.category === 'sous_traitance')
      && data.some(row => row.chantier_id === bain.id && Number(row.amount_ht_cents) === 40000 && Number(row.vat_rate) === 20 && row.label === 'Pose salle de bain' && row.category === 'sous_traitance')
  }, { timeout: 30_000 }).toBe(true)

  for (const [site, amount, label] of [[cuisine, 600, 'Pose cuisine'], [bain, 400, 'Pose salle de bain']] as const) {
    await page.goto(`/chantiers/${site.id}`)
    await expect(page.getByRole('radio', { name: 'Argent', exact: true })).toBeInViewport({ ratio: 1 })
    await page.getByRole('radio', { name: 'Argent', exact: true }).click()
    await expect(page.getByRole('region', { name: 'Où part le budget', exact: true })).toContainText(new RegExp(`${amount}\\s*€`))
    await page.getByRole('button', { name: 'Coûts', exact: true }).click()
    const source = page.getByRole('region', { name: 'Factures fournisseurs', exact: true }).getByRole('link', { name: new RegExp(label) })
    const sourceHref = await source.getAttribute('href')
    if (!sourceHref) throw new Error('Pièce originale non accessible depuis le chantier.')
    const response = await page.request.get(sourceHref)
    expect(response.status()).toBe(200)
    expect(response.headers()['content-type']).toContain('application/pdf')
    expect(sha256(await response.body())).toBe(sha256(pdf))
  }

  const rootQuoteId = await acceptedBudgetQuote(qualification, 1000)
  await acceptedBudgetQuote(qualification, 500, rootQuoteId)
  const { error: linkError } = await qualification.admin.from('chantiers').update({ quote_id: rootQuoteId })
    .eq('id', cuisine.id).eq('organization_id', qualification.orgId)
  if (linkError) throw new Error('Impossible de relier le budget contractuel de qualification.')
  const { data: membership, error: membershipError } = await qualification.admin.from('memberships')
    .select('id,role_id').eq('user_id', qualification.userId).eq('organization_id', qualification.orgId).single()
  if (membershipError || !membership) throw new Error('Appartenance de qualification introuvable.')
  const { data: readerRole, error: roleError } = await qualification.admin.from('roles')
    .insert({ organization_id: qualification.orgId, name: 'Lecteur coûts qualification', slug: 'qa-cost-reader' }).select('id').single()
  if (roleError || !readerRole) throw new Error('Impossible de préparer le lecteur de coûts.')
  const { error: permissionsError } = await qualification.admin.from('role_permissions').insert([
    { role_id: readerRole.id, permission_key: 'chantiers.view', is_allowed: true },
    { role_id: readerRole.id, permission_key: 'chantiers.expenses.view', is_allowed: true },
  ])
  if (permissionsError) throw new Error('Impossible de préparer les droits du lecteur de coûts.')
  try {
    const { error } = await qualification.admin.from('memberships').update({ role_id: readerRole.id }).eq('id', membership.id).eq('organization_id', qualification.orgId)
    if (error) throw new Error('Impossible d’activer le lecteur de coûts.')
    await page.goto(`/chantiers/${cuisine.id}`)
    await page.getByRole('radio', { name: 'Argent', exact: true }).click()
    await expect(page.getByRole('region', { name: 'Budget', exact: true })).toContainText(/1\s*500\s*€/)
    await expect(page.getByRole('region', { name: 'Où part le budget', exact: true })).toContainText(/600\s*€/)
    await page.getByRole('button', { name: 'Coûts', exact: true }).click()
    expect((await page.request.get(`/api/received-invoices/${invoice.id}/source`)).status()).toBe(403)
    await expect(page.getByRole('region', { name: 'Factures fournisseurs', exact: true }).getByRole('link')).toHaveCount(0)
  } finally {
    const { error } = await qualification.admin.from('memberships').update({ role_id: membership.role_id }).eq('id', membership.id).eq('organization_id', qualification.orgId)
    if (error) throw new Error('Impossible de rétablir le rôle propre à la fixture.')
  }
})

test('les alertes de marge exigent les droits de voir les coûts et les chantiers', async ({ page, qualification }) => {
  const { data: site, error: siteError } = await qualification.admin.from('chantiers').insert({
    organization_id: qualification.orgId, title: 'Chantier marge qualification', status: 'en_cours',
    budget_ht: 1000, target_margin_pct: 30, created_by: qualification.userId,
  }).select('id').single()
  if (siteError || !site) throw new Error('Impossible de préparer le chantier à risque.')
  const { error: expenseError } = await qualification.admin.from('chantier_expenses').insert({
    organization_id: qualification.orgId, chantier_id: site.id, category: 'materiel',
    label: 'Coût de qualification de la marge', amount_ht: 770, vat_rate: 20,
    expense_date: '2026-12-06', created_by: qualification.userId,
  })
  if (expenseError) throw new Error('Impossible de préparer le coût du chantier à risque.')
  const { data: membership, error: membershipError } = await qualification.admin.from('memberships')
    .select('id,role_id').eq('user_id', qualification.userId).eq('organization_id', qualification.orgId).single()
  const { data: role, error: roleError } = await qualification.admin.from('roles').insert({
    organization_id: qualification.orgId, name: 'Lecture marge qualification', slug: 'qa-margin-reader',
  }).select('id').single()
  if (membershipError || !membership || roleError || !role) throw new Error('Impossible de préparer le rôle de lecture.')
  const { error: permissionsError } = await qualification.admin.from('role_permissions').insert([
    { role_id: role.id, permission_key: 'chantiers.view', is_allowed: true },
    { role_id: role.id, permission_key: 'chantiers.expenses.view', is_allowed: true },
  ])
  if (permissionsError) throw new Error('Impossible de préparer les droits de marge.')
  try {
    const { error: membershipUpdateError } = await qualification.admin.from('memberships')
      .update({ role_id: role.id }).eq('id', membership.id).eq('organization_id', qualification.orgId)
    if (membershipUpdateError) throw new Error('Impossible d’activer le lecteur de marge.')
    await page.goto('/login')
    await page.getByLabel('Email', { exact: true }).fill(qualification.email)
    await page.getByLabel('Mot de passe', { exact: true }).fill(qualification.password)
    await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
    await page.waitForURL('**/dashboard')
    await expect(page.getByRole('main')).toContainText('Chantier marge qualification')
    await expect(page.getByRole('main')).toContainText(/23\s*%/)
    const { error: revokeCostError } = await qualification.admin.from('role_permissions')
      .update({ is_allowed: false }).eq('role_id', role.id).eq('permission_key', 'chantiers.expenses.view')
    if (revokeCostError) throw new Error('Impossible de limiter le lecteur sans accès aux coûts.')
    await page.reload()
    await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toHaveText('Tout est à jour')
    await expect(page.getByRole('main')).not.toContainText('Chantier marge qualification')
    const { error: costOnlyError } = await qualification.admin.from('role_permissions')
      .update({ is_allowed: true }).eq('role_id', role.id).eq('permission_key', 'chantiers.expenses.view')
    const { error: hideSitesError } = await qualification.admin.from('role_permissions')
      .update({ is_allowed: false }).eq('role_id', role.id).eq('permission_key', 'chantiers.view')
    if (costOnlyError || hideSitesError) throw new Error('Impossible de préparer le lecteur sans accès aux chantiers.')
    await page.reload()
    await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toHaveText('Tout est à jour')
    await expect(page.getByRole('main')).not.toContainText('Chantier marge qualification')
  } finally {
    const { error } = await qualification.admin.from('memberships')
      .update({ role_id: membership.role_id }).eq('id', membership.id).eq('organization_id', qualification.orgId)
    if (error) throw new Error('Impossible de rétablir le rôle propre à la fixture.')
  }
})
