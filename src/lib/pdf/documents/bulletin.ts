import { rubriques, type Bulletin, type Line } from '@/lib/gestion/bulletin'
import { decimal, money } from '@/lib/gestion/dossier'
import { pdfText } from '../pdf-design-system'
import { PdfDoc } from '../engine/doc'
import { loadFontBytes } from '../engine/fonts'
import { drawLineText, drawParties, hairline, installFooter, K } from '../engine/kit'
import { wrapText } from '../engine/text'
import { COLOR, CONTENT_WIDTH, PAGE } from '../engine/theme'

const date = (d: string) => d.split('-').reverse().join('/')
const percent = (rate: number) => String(rate / 1000).replace('.', ',') + ' %'
const price = (cents: number) => pdfText(money(cents)).replace(' €', '')
const optional = (l: Line) => l.code === 'prevoyance' || l.code === 'supplementaire'

// Only the archived snapshot is used, never a current profile, timesheet or private note.
export async function renderBulletin({ bulletin, version }: { bulletin: Bulletin; version: number }) {
  const { pay: p, details: d, totals: t } = bulletin
  const doc = await PdfDoc.create(await loadFontBytes(''))
  const { heading, bold, regular } = doc.fonts
  const left = PAGE.margin, right = PAGE.width - left
  const period = `Du ${date(d.start)} au ${date(d.end)}   ·   Paiement le ${date(d.paymentDate)}`
  doc.doc.setTitle('Bulletin de paie · ' + bulletin.month + ' · V' + version)
  installFooter(doc, [
    'Conservez ce bulletin de paie sans limitation de durée.',
    'Bulletin de paie : www.service-public.fr, rubrique « Cotisations salariales ».',
  ])
  doc.onNewPage = ({ page, pageIndex }) => {
    const y = PAGE.height - PAGE.headerTop
    drawLineText(page, 'Bulletin de paie', left, y - 16, { font: heading, size: K.title, color: COLOR.black })
    drawLineText(page, version === 1 ? 'Original' : 'Rectificatif · Version ' + version, left, y - 15,
      { font: bold, size: K.body, color: COLOR.secondary, width: CONTENT_WIDTH, align: 'right' })
    drawLineText(page, period, left, y - 33, { font: regular, size: K.body, color: COLOR.body })
    hairline(page, left, right, y - 43)
    if (!pageIndex) return y - 43
    const identity = wrapText(pdfText(`${p.name} · Matricule ${d.employeeCode} · SIRET ${d.siret}`), bold, K.body, CONTENT_WIDTH)
    identity.forEach((text, i) => drawLineText(page, text, left, y - 58 - i * 12, { font: bold, size: K.body, color: COLOR.body }))
    return y - 51 - identity.length * 12
  }
  doc.addPage()
  drawParties(doc,
    { label: 'EMPLOYEUR', name: d.employer, lines: [d.address, `SIRET ${d.siret} · APE ${d.ape}`, `Convention : ${d.agreement}`] },
    { label: 'SALARIÉ', name: p.name, lines: [`${d.job} · ${d.profile.contract} à temps ${d.profile.time}`, d.classification, `Matricule ${d.employeeCode}`] }, 10)
  doc.moveDown(8)

  // Payroll has five aligned columns. Keep numbers intact and repeat the column legend after a break.
  const widths = [CONTENT_WIDTH - 293, 78, 57, 78, 80]
  let legend: string[] = []
  function row(cells: string[], kind: 'heading' | 'total' | 'plain' = 'plain') {
    const isHeading = kind === 'heading'
    const size = isHeading ? K.small : K.body
    const font = kind === 'plain' ? regular : bold
    const lines = cells.map((text, i) => wrapText(pdfText(text), font, size, widths[i] - 8))
    const h = Math.max(...lines.map(part => part.length)) * 11 + (isHeading ? 7 : 2)
    if (doc.y - h - (isHeading ? 17 : 0) < doc.bottomLimit) {
      doc.addPage()
      doc.moveDown(8)
      if (!isHeading && legend.length) row(legend, 'heading')
    }
    if (isHeading) {
      legend = cells
      doc.page.drawRectangle({ x: left, y: doc.y - h, width: CONTENT_WIDTH, height: h, color: COLOR.surface })
    } else if (kind === 'total') hairline(doc.page, left, right, doc.y)
    let x = left
    lines.forEach((linesInCell, i) => {
      linesInCell.forEach((line, j) => drawLineText(doc.page, line, x + 4, doc.y - (isHeading ? 12 : 10) - j * 11,
        { font, size, width: widths[i] - 8, align: i ? 'right' : 'left', color: isHeading ? COLOR.secondary : COLOR.black }))
      x += widths[i]
    })
    doc.moveDown(h)
  }
  function focus(label: string, value: number) {
    const size = K.body * 1.5
    doc.ensureSpace(28)
    drawLineText(doc.page, label, left + 4, doc.y - 18, { font: heading, size, color: COLOR.black })
    drawLineText(doc.page, pdfText(money(value)), left, doc.y - 18,
      { font: heading, size, color: COLOR.black, width: CONTENT_WIDTH - 4, align: 'right' })
    doc.moveDown(28)
    legend = []
  }
  row(['Rémunération en euros', 'Heures', 'Taux / h', 'Montant'], 'heading')
  function hours(label: string, n: number, extra: number) {
    const rate = p.rate * (100 + extra)
    row([label, decimal(n), (rate / 10000).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 4 }), price(Math.round(n * rate / 10000))])
  }
  hours('Salaire de base', p.base, 0)
  const label = d.profile.time === 'partiel' ? 'Heures complémentaires' : 'Heures supplémentaires'
  if (p.overtime) hours(`${label} + ${p.premium} %`, p.overtime, p.premium)
  if (p.extra) hours(`${label} + ${p.extraPremium} %`, p.extra, p.extraPremium)
  if (p.bonus) row([d.bonusLabel, '', '', price(p.bonus)])
  if (p.absence || p.deduction) row([d.deductionLabel || 'Absence', p.absence ? decimal(p.absence) : '', '', price(-p.deduction)])
  if (p.leave) row([`${d.profile.fund === 'cibtp' ? 'Congés payés par la caisse BTP' : 'Dont congés payés'} · ${decimal(p.leave * 50)} j · ${d.leaveDates}`, '', '', d.profile.fund === 'cibtp' ? 'Hors brut' : price(d.leaveIncluded)])
  row(['Montant brut', '', '', price(t.gross)], 'total')
  const contributions = (title: string, lines: Line[]) => {
    row([title, 'Base', 'Taux', 'Salarié', 'Employeur'], 'heading')
    for (const l of lines) {
      if (l.code === 'maladie' || l.code === 'vieillessePlaf') {
        doc.ensureSpace(32)
        row([l.code === 'maladie' ? 'Santé' : 'Retraite'], 'total')
      }
      row([rubriques[l.code], l.base && l.code !== 'alsaceMoselle' ? price(l.base) : '–', l.rate ? percent(l.rate) : '–',
        l.employee ? price(l.employee) : '–', l.employer ? price(l.employer) : '–'])
    }
  }
  contributions('Cotisations et contributions sociales obligatoires', d.lines.filter(l => !optional(l)))
  row(['Total des cotisations obligatoires', '', '', price(t.employee), price(t.employer)], 'total')
  row(['Exonérations et allègements de cotisations', '', '', price(-d.reliefEmployee), price(-d.reliefEmployer)])
  const extras = d.lines.filter(optional)
  if (extras.length) contributions('Cotisations et contributions facultatives', extras)
  row(['Montant net social', '', '', price(d.netSocial)], 'total')
  if (p.expenses || p.advance) {
    row(['Remboursements et déductions diverses', '', '', 'Montant'], 'heading')
    if (p.expenses) row([d.expenseLabel, '', '', price(p.expenses)])
    if (p.advance) row(['Acompte versé', '', '', price(-p.advance)])
  }
  doc.ensureSpace(167)
  focus('Net à payer avant impôt sur le revenu', t.beforeTax)
  row(['Impôt sur le revenu', 'Base', 'Taux', 'Salarié', 'Cumul annuel'], 'heading')
  row(['Montant net imposable', '', '', price(d.taxable), price(t.annualTaxable)])
  row(['Net des heures complémentaires / supplémentaires exonérées', '', '', price(d.exempt), price(t.annualExempt)])
  row(['Impôt sur le revenu prélevé à la source', price(d.pasBase), percent(d.pasRate), price(t.withheld), price(t.annualPas)])
  focus('Montant net à payer au salarié', t.net)
  row(['Total versé par l’employeur', '', '', '', price(t.cost)], 'total')
  row(['Évolution liée à la suppression des cotisations chômage et maladie', '', '', '', price(d.gain)])
  return doc.save()
}
