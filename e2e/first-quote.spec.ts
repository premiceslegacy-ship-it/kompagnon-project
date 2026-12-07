import { test, expect } from './fixtures'

test('un premier devis se saisit directement et se retrouve au nom du particulier', async ({ page, qualification }) => {
  test.setTimeout(300_000)
  await page.setViewportSize({ width: 390, height: 844 })
  const { error } = await qualification.admin.from('clients').update({
    type: 'individual', company_name: null, contact_name: null,
    first_name: 'Client', last_name: 'Qualification particulier',
  }).eq('id', qualification.clientId).eq('organization_id', qualification.orgId)
  if (error) throw new Error('Impossible de préparer le particulier de qualification.')

  await page.goto('/login')
  await page.getByLabel('Email', { exact: true }).fill(qualification.email)
  await page.getByLabel('Mot de passe', { exact: true }).fill(qualification.password)
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
  await page.waitForURL('**/dashboard')
  await page.goto('/finances/quote-editor?returnTo=%2Ffinances')
  await page.getByRole('button', { name: /Je fais le devis moi-même/ }).click()
  await page.getByRole('button', { name: 'Client', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: /Client Qualification particulier/ }).click()
  await page.getByRole('textbox', { name: 'Titre', exact: true }).fill('Premier devis qualification')

  await page.getByRole('button', { name: /Ajouter une prestation/ }).click()
  const line = page.getByRole('dialog', { name: 'Prestation', exact: true })
  await line.getByRole('textbox', { name: 'Désignation', exact: true }).fill('Remplacement du chauffe-eau')
  await line.getByRole('textbox', { name: 'Prix unitaire', exact: true }).fill('850')
  await line.getByRole('combobox', { name: 'Unité', exact: true }).selectOption('forfait')
  await line.getByRole('button', { name: 'OK', exact: true }).click()

  let quoteId: string | undefined
  await expect.poll(async () => {
    const { data: quotes, error: quoteError } = await qualification.admin.from('quotes')
      .select('id,total_ht,total_ttc').eq('organization_id', qualification.orgId).eq('title', 'Premier devis qualification')
    if (quoteError || quotes?.length !== 1) return false
    const quote = quotes[0]
    const { data: items, error: itemsError } = await qualification.admin.from('quote_items')
      .select('description,quantity,unit,unit_price').eq('quote_id', quote.id)
    if (itemsError || items?.length !== 1) return false
    quoteId = quote.id
    return Number(quote.total_ht) === 850 && Number(quote.total_ttc) === 1020
      && items[0].description === 'Remplacement du chauffe-eau'
      && Number(items[0].quantity) === 1 && items[0].unit === 'forfait' && Number(items[0].unit_price) === 850
  }, { timeout: 30_000 }).toBe(true)
  if (!quoteId) throw new Error('Devis non enregistré.')

  await page.reload()
  await expect(page.getByRole('button', { name: /Remplacement du chauffe-eau/ })).toBeVisible()
  await page.getByRole('button', { name: 'Envoyer le devis', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: 'Envoyer le devis', exact: true })
  await expect(confirmation).toContainText(qualification.clientEmail)
  await confirmation.getByRole('button', { name: 'Annuler', exact: true }).click()

  await page.goto('/finances')
  await page.getByRole('searchbox', { name: 'Rechercher', exact: true }).fill('Qualification particulier')
  await expect(page.getByRole('button', { name: /Client Qualification particulier.*Premier devis qualification/ })).toBeVisible()
  await page.getByRole('searchbox', { name: 'Rechercher', exact: true }).fill(qualification.clientEmail)
  await expect(page.getByRole('button', { name: /Client Qualification particulier.*Premier devis qualification/ })).toBeVisible()
})
