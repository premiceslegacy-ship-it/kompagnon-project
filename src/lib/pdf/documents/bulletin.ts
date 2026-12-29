import { rubriques, type Bulletin, type Line } from '@/lib/gestion/bulletin'
import { payrollItems } from '@/lib/gestion/evenements-paie'
import { decimal, money } from '@/lib/gestion/dossier'
import { pdfText } from '../pdf-design-system'
import { PdfDoc } from '../engine/doc'
import { loadFontBytes } from '../engine/fonts'
import { drawCard, drawLineText, hairline, installFooter, K, paragraph, textWidth } from '../engine/kit'
import { wrapText } from '../engine/text'
import { COLOR, CONTENT_WIDTH, PAGE, SPACE } from '../engine/theme'

const date = (d: string) => d.split('-').reverse().join('/')
const percent = (rate: number) => String(rate / 1000).replace('.', ',') + ' %'
const price = (cents: number) => pdfText(money(cents)).replace(' €', '')
const optional = (l: Line) => l.code === 'prevoyance' || l.code === 'supplementaire'

type Row = { cells: string[]; kind?: 'total' | 'group' }
const line = (...cells: string[]): Row => ({ cells })
const total = (...cells: string[]): Row => ({ cells, kind: 'total' })
const rowLeading = 11
const rowHeight = rowLeading + 2
const title = 'Bulletin de paie'
const netLabel = 'Montant net à payer au salarié'

// Only the archived snapshot is used, never a current profile, timesheet or private note.
export async function renderBulletin({ bulletin, version }: { bulletin: Bulletin; version: number }) {
  const { pay: p, details: d, totals: t } = bulletin
  const doc = await PdfDoc.create(await loadFontBytes(''))
  const { heading, medium, bold, regular } = doc.fonts
  const left = PAGE.margin, right = PAGE.width - left
  const period = `Du ${date(d.start)} au ${date(d.end)}`
  const payment = `Paiement le ${date(d.paymentDate)}`
  const edition = version === 1 ? 'Original · Version 1' : `Rectificatif · Version ${version}`
  doc.doc.setTitle(`${title} · ${bulletin.month} · V${version}`)
  doc.doc.setLanguage('fr-FR')
  installFooter(doc, [
    'Conservez ce bulletin de paie sans limitation de durée.',
    'Bulletin de paie : www.service-public.fr, rubrique « Cotisations salariales ».',
  ])
  const colWidth = (CONTENT_WIDTH - SPACE.xl) / 2
  const rightCol = right - colWidth
  const identity = { font: regular, size: K.body, color: COLOR.body }
  const rightIdentity = { ...identity, align: 'right' as const }
  const name = { font: heading, size: K.name, color: COLOR.black }
  const caption = { font: bold, size: K.small, color: COLOR.secondary }

  doc.onNewPage = ({ page, pageIndex }) => {
    const top = PAGE.height - PAGE.headerTop
    // Same typographic masthead as the sales documents, without their monogram fallback.
    let bottom: number
    if (pageIndex === 0) {
      const employerHeight = paragraph(page, d.employer, left, top, colWidth, {
        ...name, size: K.title, leading: 1.2,
      })
      drawLineText(page, title, rightCol, top - K.title + 2, {
        font: medium, size: K.title, color: COLOR.black, width: colWidth, align: 'right',
      })
      drawLineText(page, edition, rightCol, top - K.title - K.subtitle - 4, {
        font: medium, size: K.subtitle, color: COLOR.secondary, width: colWidth, align: 'right',
      })
      bottom = top - Math.max(employerHeight, K.title + K.subtitle + 7)
    } else {
      const leftHeight = paragraph(page, `${p.name} · Matricule ${d.employeeCode}`, left, top, colWidth, {
        ...name, size: K.body,
      })
      const rightHeight = paragraph(page, `${title} · Version ${version}`, rightCol, top, colWidth, rightIdentity)
      const periodHeight = paragraph(page, period, rightCol, top - rightHeight, colWidth, rightIdentity)
      bottom = top - Math.max(leftHeight, rightHeight + periodHeight)
      hairline(page, left, right, bottom - SPACE.xs, COLOR.rule)
      bottom -= SPACE.sm
    }
    return bottom
  }
  doc.addPage()

  function party(label: string, lines: string[], person?: string) {
    const x = person === undefined ? left : rightCol
    const style = person === undefined ? identity : rightIdentity
    const top = doc.y - SPACE.xs
    let y = top - paragraph(doc.page, label, x, top, colWidth, { ...style, ...caption })
    if (person !== undefined) y -= paragraph(doc.page, person, x, y, colWidth, { ...style, ...name })
    for (const text of lines) y -= paragraph(doc.page, text, x, y, colWidth, { ...style, leading: 1.25 })
    return y
  }
  doc.y = Math.min(
    party('EMPLOYEUR', [d.address, `SIRET ${d.siret} · APE ${d.ape}`, `Convention : ${d.agreement}`]),
    party('SALARIÉ', [`${d.job} · ${d.profile.contract} à temps ${d.profile.time}`, d.classification, `Matricule ${d.employeeCode}`], p.name),
  )
  const periodY = doc.y - SPACE.sm - K.body
  drawLineText(doc.page, period, left, periodY, { ...identity, font: bold, color: COLOR.black })
  drawLineText(doc.page, payment, rightCol, periodY, { ...rightIdentity, width: colWidth })
  doc.y = periodY - SPACE.sm
  hairline(doc.page, left, right, doc.y, COLOR.rule)

  function table(headers: string[], rows: Row[], { lead, tail = 0 }: { lead?: Row; tail?: number } = {}) {
    const gap = 7.5
    // Size numeric columns to their largest value, not just their heading. Only labels wrap.
    const widths = [0, ...[66, 42, 68].slice(0, headers.length - 2), 74]
    for (let i = 1; i < widths.length; i++) {
      let width = Math.max(widths[i], textWidth(bold, K.small, headers[i]))
      for (const row of rows) {
        if (row.cells[i]) width = Math.max(width, textWidth(row.kind ? bold : regular, K.body, row.cells[i]))
      }
      if (lead?.cells[i]) width = Math.max(width, textWidth(bold, K.body, lead.cells[i]))
      widths[i] = width
    }
    widths[0] = CONTENT_WIDTH - widths.reduce((a, b) => a + b, 0) - gap * (widths.length - 1)

    function measure(cells: string[], font: typeof regular, size: number, header = false) {
      const labels = wrapText(pdfText(cells[0]), font, size, widths[0])
      const height = labels.length * rowLeading + (header ? 3 : 2)
      return {
        height,
        draw() {
          const base = doc.y - (header ? 9 : 9.5)
          const color = header ? COLOR.secondary : COLOR.black
          for (let i = 0; i < labels.length; i++)
            drawLineText(doc.page, labels[i], left, base - i * rowLeading, { font, size, color })
          let x = left + widths[0] + gap
          for (let i = 1; i < widths.length; i++) {
            if (cells[i]) drawLineText(doc.page, cells[i], x, base, { font, size, color, width: widths[i], align: 'right' })
            x += widths[i] + gap
          }
          doc.moveDown(height)
          hairline(doc.page, left, right, doc.y, header ? COLOR.black : COLOR.divider, header ? 0.45 : K.hair)
        },
      }
    }
    const head = measure(headers, bold, K.small, true)
    const intro = lead && measure(lead.cells, bold, K.body)
    const layout = rows.map(row => measure(row.cells, row.kind ? bold : regular, K.body))
    // Keep headings with their first row, subtotals with the preceding row and the final balance together.
    function reserve(index: number) {
      let height = layout[index].height
      while (index + 1 < rows.length && (rows[index].kind === 'group' || rows[index + 1].kind === 'total')) {
        height += layout[++index].height
      }
      return height + (index === rows.length - 1 ? tail : 0)
    }
    // Keep the entire tax table with both net amounts, even on a long payslip.
    const firstBlock = intro ? intro.height + layout.reduce((sum,row)=>sum+row.height,tail) : reserve(0)
    if (doc.y - SPACE.xs - head.height - firstBlock < doc.bottomLimit) doc.addPage()
    else doc.moveDown(SPACE.xs)
    intro?.draw()
    head.draw()
    layout.forEach((row, i) => {
      if (doc.y - reserve(i) < doc.bottomLimit) {
        doc.addPage()
        head.draw()
      }
      row.draw()
    })
  }

  function hours(label: string, n: number, extra: number): Row {
    const rate = p.rate * (100 + extra)
    const rateText = (rate / 10000).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
    return line(label, decimal(n), pdfText(rateText), price(Math.round(n * rate / 10000)))
  }
  const earnings = [hours('Salaire de base', p.base, 0)]
  const items = payrollItems(d)
  const label = d.profile.time === 'partiel' ? 'Heures complémentaires' : 'Heures supplémentaires'
  if (p.overtime) earnings.push(hours(`${label} + ${p.premium} %`, p.overtime, p.premium))
  if (p.extra) earnings.push(hours(`${label} + ${p.extraPremium} %`, p.extra, p.extraPremium))
  if (p.bonus) earnings.push(line(d.bonusLabel, '', '', price(p.bonus)))
  for (const item of items.earnings) earnings.push(line(item.label, '', '', price(item.cents)))
  const absence = d.events?.interruption
  const deduction = absence ? `Absence du ${date(absence.start)} au ${date(absence.end)}` : d.deductionLabel || 'Absence'
  if (p.absence || p.deduction) earnings.push(line(deduction, p.absence ? decimal(p.absence) : '', '', price(-p.deduction)))
  if (p.leave) earnings.push(line(`${d.profile.fund === 'cibtp' ? 'Congés payés par la caisse BTP' : 'Dont congés payés'} · ${decimal(p.leave * 50)} j · ${d.leaveDates}`, '', '', d.profile.fund === 'cibtp' ? 'Hors brut' : price(d.leaveIncluded)))
  earnings.push(total('Montant brut', '', '', price(t.gross)))
  table(['Rémunération en euros', 'Heures', 'Taux / h', 'Montant'], earnings)

  const required: Row[] = []
  const extras: Row[] = []
  for (const l of d.lines) {
    if (l.code === 'maladie' || l.code === 'vieillessePlaf') {
      required.push({ cells: [l.code === 'maladie' ? 'Santé' : 'Retraite'], kind: 'group' })
    }
    const rows = optional(l) ? extras : required
    rows.push(line(rubriques[l.code], l.base && l.code !== 'alsaceMoselle' ? price(l.base) : '–', l.rate ? percent(l.rate) : '–',
      l.employee ? price(l.employee) : '–', l.employer ? price(l.employer) : '–'))
  }
  required.push(
    total('Total des cotisations obligatoires', '', '', price(t.employee), price(t.employer)),
    line('Exonérations et allègements de cotisations', '', '', price(-d.reliefEmployee), price(-d.reliefEmployer)),
  )
  const netSocial = total('Montant net social', '', '', price(d.netSocial))
  if (extras.length) extras.push(netSocial)
  else required.push(netSocial)
  const contributionColumns = ['Base', 'Taux', 'Salarié', 'Employeur']
  table(['Cotisations et contributions sociales obligatoires', ...contributionColumns], required)
  if (extras.length) table(['Cotisations et contributions facultatives', ...contributionColumns], extras)

  const adjustments: Row[] = []
  if (p.expenses) adjustments.push(line(d.expenseLabel, price(p.expenses)))
  if (p.advance) adjustments.push(line('Acompte versé', price(-p.advance)))
  for (const item of items.adjustments) {
    adjustments.push(line(item.label, item.kind === 'minus' ? price(-item.cents) : `+${price(item.cents)}`))
  }
  if (adjustments.length) table(['Remboursements et déductions diverses', 'Montant'], adjustments)
  const netHeight = 32
  table(['Impôt sur le revenu', 'Base', 'Taux', 'Salarié', 'Cumul annuel'], [
    line('Montant net imposable', '', '', price(d.taxable), price(t.annualTaxable)),
    line('Net des heures complémentaires / supplémentaires exonérées', '', '', price(d.exempt), price(t.annualExempt)),
    line('Impôt sur le revenu prélevé à la source', price(d.pasBase), percent(d.pasRate), price(t.withheld), price(t.annualPas)),
  ], {
    lead: total('Net à payer avant impôt sur le revenu', '', '', '', pdfText(money(t.beforeTax))),
    tail: SPACE.sm + netHeight + SPACE.xs + 2 * rowHeight,
  })

  doc.moveDown(SPACE.sm)
  drawCard(doc.page, { x: left, top: doc.y, w: CONTENT_WIDTH, h: netHeight, fill: COLOR.surface })
  const inset = 13.5
  const netY = doc.y - 22
  drawLineText(doc.page, netLabel, left + inset, netY, { font: bold, size: K.strong, color: COLOR.black })
  drawLineText(doc.page, pdfText(money(t.net)), left + inset, netY, {
    font: heading, size: K.big, color: COLOR.black, width: CONTENT_WIDTH - 2 * inset, align: 'right',
  })
  hairline(doc.page, right - inset - 16, right - inset, doc.y - 6, COLOR.accent, 0.75)
  doc.moveDown(netHeight + SPACE.xs)
  function closing(label: string, cents: number, font: typeof regular) {
    const y = doc.y - K.body
    drawLineText(doc.page, label, left, y, { font, size: K.body, color: COLOR.black })
    drawLineText(doc.page, price(cents), left, y, { font, size: K.body, color: COLOR.black, width: CONTENT_WIDTH, align: 'right' })
    doc.moveDown(rowHeight)
  }
  closing('Total versé par l’employeur', t.cost, bold)
  closing('Évolution liée à la suppression des cotisations chômage et maladie', d.gain, regular)
  return doc.save()
}
