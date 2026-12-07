import { test, expect } from '@playwright/test'

for (const { width, colorScheme } of [
  { width: 390, colorScheme: 'light' },
  { width: 1280, colorScheme: 'light' },
  { width: 390, colorScheme: 'dark' },
] as const) {
  test(`la connexion garde une action repérable et un focus clavier à ${width}px en ${colorScheme}`, async ({ page }, testInfo) => {
    await page.emulateMedia({ colorScheme })
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/login')
    await expect(page.locator('html')).toHaveAttribute('data-atelier-surface', process.env.E2E_OPERATOR_MODE === 'true' ? 'cockpit' : 'app')
    await expect(page.getByRole('textbox', { name: 'Email', exact: true })).toBeVisible()
    const submit = page.getByRole('button', { name: 'Se connecter', exact: true })
    await expect(submit).toBeVisible()
    await expect(submit).toBeEnabled()

    const surface = await submit.evaluate(button => {
      const style = getComputedStyle(button)
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      const context = canvas.getContext('2d')!
      const painted = (color: string) => {
        context.clearRect(0, 0, 1, 1)
        context.fillStyle = color
        context.fillRect(0, 0, 1, 1)
        return context.getImageData(0, 0, 1, 1).data[3] > 0
      }
      const background = style.backgroundImage !== 'none' || painted(style.backgroundColor)
      const border = ['Top', 'Right', 'Bottom', 'Left'].some(side =>
        parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0
        && painted(style.getPropertyValue(`border-${side.toLowerCase()}-color`)),
      )
      return { painted: background || border, height: button.getBoundingClientRect().height }
    })
    expect(surface.painted, 'Le CTA principal ne doit pas devenir un simple texte sans surface visible').toBe(true)
    expect(surface.height).toBeGreaterThanOrEqual(44)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

    await submit.focus()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Shift+Tab')
    await expect(submit).toBeFocused()
    const focus = await submit.evaluate(button => {
      const style = getComputedStyle(button)
      return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0
    })
    const proof = testInfo.outputPath('connexion.png')
    await page.screenshot({ path: proof, fullPage: true })
    console.log(`Preuve visuelle publique : ${proof}`)
    expect(focus, 'Le clavier doit garder un repère de focus visible').toBe(true)
  })
}
