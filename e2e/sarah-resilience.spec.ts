import { test, expect } from './fixtures'

// Transport contrôlé : aucun modèle ni envoi métier n’est appelé dans ces deux scénarios.
test('Sarah conserve la demande et la pièce jointe après une réponse perdue, même si le contexte arrive ensuite', async ({ page, qualification }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  let releaseContext!: () => void
  const contextGate = new Promise<void>(resolve => { releaseContext = resolve })
  await page.route('**/api/sarah/page-context**', async route => {
    await contextGate
    await route.fulfill({ json: { label: 'Chantiers', context: null } })
  })
  await page.route('**/api/sarah/actions', route => route.fulfill({ json: { actions: [] } }))
  const requests: { message: string; attachment?: { name: string; dataUrl: string } }[] = []
  await page.route('**/api/ai/sarah-secretary', async route => {
    requests.push(route.request().postDataJSON())
    await route.fulfill(requests.length === 1
      ? { status: 500, json: { code: 'server_error' } }
      : { json: { reply: 'Le point chantier est prêt à relire.' } })
  })
  await page.goto('/login')
  await page.getByLabel('Email', { exact: true }).fill(qualification.email)
  await page.getByLabel('Mot de passe', { exact: true }).fill(qualification.password)
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
  await page.waitForURL('**/dashboard')
  await page.getByRole('button', { name: 'Sarah', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Sarah', exact: true })
  const input = dialog.getByRole('textbox', { name: 'Votre demande', exact: true })
  await input.fill('Prépare le point du chantier Martin pour demain.')
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'photo-chantier.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5h8AAAAASUVORK5CYII=', 'base64'),
  })
  const send = dialog.getByRole('button', { name: 'Envoyer votre demande à Sarah', exact: true })
  await send.click()
  const checked = dialog.getByRole('button', { name: 'J’ai vérifié le résultat et j’autorise une nouvelle demande.', exact: true })
  await expect(checked).toBeVisible()
  await expect(input).toHaveValue('Prépare le point du chantier Martin pour demain.')
  await expect(dialog.getByText('photo-chantier.png', { exact: true })).toBeVisible()
  await expect(send).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Ouvrir la conversation vocale avec Sarah', exact: true })).toBeDisabled()
  await input.focus()
  await page.keyboard.press('ControlOrMeta+A')
  expect(await input.evaluate(element => {
    const field = element as HTMLTextAreaElement
    return field.value.slice(field.selectionStart, field.selectionEnd)
  })).toBe('Prépare le point du chantier Martin pour demain.')
  expect(await checked.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44)
  const contextResponse = page.waitForResponse(response => response.url().includes('/api/sarah/page-context'))
  releaseContext()
  await contextResponse
  await expect(checked).toBeVisible()
  await expect(dialog.getByRole('link', { name: 'Voir la page à côté', exact: true })).toHaveAttribute('target', '_blank')
  await checked.click()
  await expect(send).toBeEnabled()
  expect(requests).toHaveLength(1)
  await send.click()
  await expect(dialog.getByText('Le point chantier est prêt à relire.', { exact: true })).toBeVisible()
  await expect(input).toHaveValue('')
  await expect(dialog.getByText('photo-chantier.png', { exact: true })).toHaveCount(0)
  expect(requests).toHaveLength(2)
  expect(requests[1]).toMatchObject({ message: requests[0].message, attachment: requests[0].attachment })
})

test('une annulation refusée ne se présente pas comme une action annulée', async ({ page, qualification }) => {
  const id = 'a0cbfdab-24bb-421f-831d-929a3380d596'
  await page.route('**/api/sarah/actions', route => route.fulfill({ json: { actions: [{
    id, type: 'create_quote', risk: 'medium', title: 'Préparer un devis',
    description: 'Remplacement du chauffe-eau pour le chantier Martin.', payload: {},
    deep_link: null, created_at: '2026-12-08T09:00:00Z',
  }] } }))
  let releaseDismiss!: () => void
  const dismissGate = new Promise<void>(resolve => { releaseDismiss = resolve })
  let attempts = 0
  await page.route(`**/api/sarah/actions/${id}/dismiss`, async route => {
    attempts += 1
    if (attempts === 1) {
      await dismissGate
      await route.fulfill({ status: 503, json: { error: 'indisponible' } })
    } else await route.fulfill({ json: { ok: true } })
  })
  await page.goto('/login')
  await page.getByLabel('Email', { exact: true }).fill(qualification.email)
  await page.getByLabel('Mot de passe', { exact: true }).fill(qualification.password)
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
  await page.waitForURL('**/dashboard')
  await page.getByRole('button', { name: 'Sarah', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Sarah', exact: true })
  const confirm = dialog.getByRole('button', { name: 'Confirmer : Préparer un devis', exact: true })
  await dialog.getByRole('button', { name: 'Annuler', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Annulation', exact: true })).toBeDisabled()
  await expect(confirm).toBeDisabled()
  releaseDismiss()
  await expect(dialog.getByText(/L’annulation n’a pas été confirmée/)).toBeVisible()
  await expect(dialog.getByText('Action annulée', { exact: true })).toHaveCount(0)
  await expect(confirm).toBeEnabled()
  await dialog.getByRole('button', { name: 'Annuler', exact: true }).click()
  await expect(dialog.getByText('Action annulée', { exact: true })).toBeVisible()
  await expect(confirm).toHaveCount(0)
  expect(attempts).toBe(2)
})

for (const scenario of [
  { name: 'notification', path: '/dashboard?mois=2026-12&sarahActionId=a0cbfdab-24bb-421f-831d-929a3380d596', autoOpen: true, expected: '/dashboard?mois=2026-12' },
  { name: 'devis sans document enregistré', path: '/finances/quote-editor', autoOpen: false, expected: '/finances' },
]) {
  test(`le contrôle après incident ouvre les documents, pas une seconde conversation : ${scenario.name}`, async ({ page, qualification }) => {
    await page.route('**/api/sarah/actions', route => route.fulfill({ json: { actions: [] } }))
    await page.route('**/api/ai/sarah-secretary', route => route.fulfill({ status: 500, json: { code: 'server_error' } }))
    await page.goto('/login')
    await page.getByLabel('Email', { exact: true }).fill(qualification.email)
    await page.getByLabel('Mot de passe', { exact: true }).fill(qualification.password)
    await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
    await page.waitForURL('**/dashboard')
    await page.goto(scenario.path)
    if (scenario.path === '/finances/quote-editor') {
      await page.getByRole('button', { name: /Je fais le devis moi-même/ }).click()
      expect(new URL(page.url()).searchParams.has('id')).toBe(false)
    }
    if (!scenario.autoOpen) await page.getByRole('button', { name: 'Sarah', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Sarah', exact: true })
    await dialog.getByRole('textbox', { name: 'Votre demande', exact: true }).fill('Prépare le point du chantier.')
    await dialog.getByRole('button', { name: 'Envoyer votre demande à Sarah', exact: true }).click()
    const link = dialog.getByRole('link', { name: /à côté$/ })
    await expect(link).toHaveAttribute('href', scenario.expected)
    const popupPromise = page.waitForEvent('popup')
    await link.click()
    const popup = await popupPromise
    await popup.waitForLoadState('domcontentloaded')
    const url = new URL(popup.url())
    expect(url.pathname + url.search).toBe(scenario.expected)
    await expect(popup.getByRole('dialog', { name: 'Sarah', exact: true })).toHaveCount(0)
    await popup.close()
    await expect(dialog.getByRole('textbox', { name: 'Votre demande', exact: true })).toHaveValue('Prépare le point du chantier.')
  })
}
