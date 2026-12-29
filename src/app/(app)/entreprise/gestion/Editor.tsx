import { useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/Button'
import { Sheet } from '@/components/ui/Sheet'
import { decimal, money, hundredths, paySchema, taskSchema, expenseSchema, gross,
  type Draft, type Expense, type Pay, type Task, type PayrollInputs } from '@/lib/gestion/dossier'
import type { Livre } from '@/lib/gestion/livre-model'
import { weeklyOvertime, type prepareHours } from '@/lib/gestion/preparation'
import type { Issued } from './bulletins'
import { monthLabel } from '@/lib/gestion/periode'
import s from './Gestion.module.css'

export type Edit = {type:'pay'; row?:Pay; person?:string; proposal?:ReturnType<typeof prepareHours>; copy?:{person:Pay;source:Issued}} | {type:'expense'; row?:Expense} | {type:'task'; row?:Task; label?:string}
type Props = { edit: Edit; draft: Draft; payroll: PayrollInputs | null; ledger: Livre; title: string; company: string; month:string;
  save: (doc: Draft) => Promise<void>; close: () => void; busy: boolean; error: string }
const fields = { base:'Heures de base', rate:'Taux brut (€ / h)', overtime:'Heures majorées 1', premium:'Majoration 1 (%)',
  extra:'Heures majorées 2', extraPremium:'Majoration 2 (%)', bonus:'Primes brutes (€)', deduction:'Retenue brute (€)',
  absence:'Absences (h)', leave:'Congés (jours)', expenses:'Frais et paniers (€)', advance:'Acompte versé (€)' }
type Numeric = keyof typeof fields
const keys = Object.keys(fields) as Numeric[]
function units(key: Numeric) { return key === 'leave' ? 50 : key === 'premium' || key === 'extraPremium' ? 100 : 1 }
function upsert<T extends { id:string }>(rows:T[], row:T) {
  return rows.some(item => item.id === row.id) ? rows.map(item => item.id === row.id ? row : item) : [...rows,row]
}
function printPay(company:string,title:string,p:Pay) {
  // An isolated document avoids printing the app shell or another employee’s information.
  const frame = document.createElement('iframe')
  frame.title = 'Impression de la préparation de paie'
  frame.style.cssText = 'position:fixed;inset:0;width:0;height:0;border:0'
  document.body.appendChild(frame)
  const doc = frame.contentDocument!
  const view = frame.contentWindow!
  doc.title = 'Préparation de paie · ' + title
  const add = (tag:string,text:string) => {
    const el = doc.createElement(tag); el.textContent = text; doc.body.appendChild(el)
  }
  add('style', 'body{font:15px/1.5 system-ui;color:#222;margin:36px}h1{font-size:26px}p{border-bottom:1px solid #ddd;padding-bottom:7px;overflow-wrap:anywhere}')
  add('h1',doc.title); add('h2',company + ' · ' + p.name)
  add('strong','Document de travail · Ne vaut ni bulletin de salaire ni déclaration.')
  for (const k of keys) add('p',fields[k] + ' : ' + decimal(p[k] * units(k)))
  add('h2','Brut préparatoire : ' + money(gross(p)))
  if (p.notes) add('p',p.notes)
  view.addEventListener('afterprint', () => frame.remove(), {once:true})
  view.print()
  setTimeout(() => frame.remove(),60000)
}

export function Editor({ edit, draft, payroll, ledger, month, title, company, save, close, busy, error }: Props) {
  const copy = edit.type==='pay' ? edit.copy : undefined
  const [id] = useState(() => edit.row?.id ?? copy?.person.id ?? crypto.randomUUID())
  const [remove, confirm] = useState(false)
  const [problem, alert] = useState('')
  const p = edit.type === 'pay' ? edit.row ?? copy?.person : undefined
  const [person, setPerson] = useState(p?.person ?? (edit.type === 'pay' ? edit.person : '') ?? '')
  const selected = payroll?.people.find(item => item.id === person)
  const [name, rename] = useState(p?.name ?? selected?.name ?? '')
  const [notes, annotate] = useState(p?.notes ?? '')
  const proposal = edit.type==='pay' ? edit.proposal : undefined
  const split = proposal && selected ? weeklyOvertime(selected,month) : null
  const [values, change] = useState<Record<string,string>>(() => {
    const raw = Object.fromEntries(keys.map(k => [k, p ? decimal(p[k]*units(k)) : '']))
    if (proposal && !proposal.ambiguous) {
      if (proposal.base !== undefined) raw.base = decimal(proposal.base)
      if (proposal.rate !== undefined) raw.rate = decimal(proposal.rate)
    }
    return raw
  })
  const numbers = Object.fromEntries(keys.map(k => [k,hundredths(values[k]) / units(k)])) as Record<Numeric,number>
  const prepared = paySchema.safeParse({ id, name, notes, person:person || null, ...numbers })
  const completeRates = (!numbers.overtime || !!values.premium) && (!numbers.extra || !!values.extraPremium)
  const valid = prepared.success && completeRates && !!values.base
  const heading = edit.type === 'pay' ? 'Heures et salaire' : edit.type === 'expense' ? 'Note de frais' : 'Échéance'
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    const data = new FormData(e.currentTarget)
    if (edit.type === 'pay') {
      if (!valid) { alert('Vérifie le nom, les heures de base, le taux brut et les majorations. Congés par demi-journée, pourcentages entiers.'); return }
      if (person && draft.pay.some(r => r.person === person && r.id !== id)) { alert('Une fiche existe déjà pour cette personne.'); return }
      void save({ ...draft, pay: upsert(draft.pay, prepared.data) })
    } else if (edit.type === 'expense') {
      const expense = expenseSchema.safeParse({id, date:data.get('date'), label:data.get('label'), payer:data.get('payer'),
        cents:hundredths(String(data.get('amount'))), receipt:data.has('receipt'), reimbursed:data.has('reimbursed')})
      if (!expense.success) { alert('Indique qui a avancé les frais, le motif et un montant positif.'); return }
      void save({ ...draft, expenses: upsert(draft.expenses,expense.data) })
    } else {
      const task = taskSchema.safeParse({id, label:data.get('label'), due:data.get('date'), done:data.has('done')})
      if (!task.success) { alert('Indique le nom de l’échéance et sa date.'); return }
      void save({ ...draft, tasks: upsert(draft.tasks,task.data) })
    }
  }
  function erase() {
    if (!remove) { confirm(true); return }
    const key = edit.type === 'pay' ? 'pay' : edit.type === 'expense' ? 'expenses' : 'tasks'
    void save({ ...draft, [key]:draft[key].filter(r => r.id !== id) })
  }
  function numeric(k: Numeric) {
    return <label key={k}>{fields[k]}<input inputMode="decimal" maxLength={10} value={values[k]} required={k === 'rate' || k === 'base'}
      placeholder={k === 'rate' || k === 'base' ? 'À renseigner' : '0'} onChange={e => change({...values,[k]:e.target.value})} /></label>
  }
  return <Sheet title={heading} open onOpenChange={v => {if (!v) close()}} dismissible={!busy} cancelLabel="Fermer">
    <form className={s.form} autoComplete="off" onSubmit={submit} onChange={() => {alert('');confirm(false)}}>
      <p className={s.month}>{title}</p>
      {edit.type === 'pay' && <>
        {copy && <p className={s.note}><b>Sarah</b> · J’ai repris les heures de base et le taux du bulletin de {copy.source.bulletin.pay.name} ({monthLabel(copy.source.bulletin.month)}). Les primes, absences et frais repartent à zéro.</p>}
        {!!payroll?.people.length && <label>Pointages<select value={person} onChange={e => {
          const ref = e.target.value
          setPerson(ref); rename(payroll.people.find(item => item.id === ref)?.name ?? '')
        }} disabled={Boolean(p?.person || proposal || copy)}>
          <option value="">Saisie manuelle</option>
          {person && !selected && <option value={person}>Ancien intervenant</option>}
          {payroll.people.map(item => <option key={item.id} value={item.id}>{item.name} · {decimal(item.hours)} h</option>)}
        </select></label>}
        <label>Nom du salarié<input required maxLength={120} readOnly={!!copy} value={name} onChange={e => rename(e.target.value)} /></label>
        {selected && selected.hours > 0 && <div className={s.note}>
          <details><summary>{decimal(selected.hours)} h pointées · {selected.days} j</summary>
            {selected.weeks.map(w => <p key={w.monday}>Semaine du {w.monday.split('-').reverse().join('/')} · {decimal(w.hours)} h</p>)}
            <p>Seulement les jours du mois. Vérifie les semaines à cheval.</p></details>
          {proposal ? <>
            <p><b>Sarah</b> · {proposal.ambiguous || !proposal.rate ? 'Aucun contrat identifié avec certitude. Vérifie la base et saisis le taux.' : 'J’ai repris la base et le taux du dernier bulletin. Vérifie-les sur le contrat de ce mois.'}</p>
            {split?.boundary && <p>Les semaines à cheval ne sont pas incluses dans les majorations proposées. Complète-les à la main.</p>}
            {split && split.first>0 && <details><summary>Contrat 35 h · semaine du lundi au dimanche</summary>
              <p>{decimal(split.first)} h à +25 % et {decimal(split.second)} h à +50 %. Uniquement si la règle légale s’applique, hors annualisation et accord particulier.</p>
              <Button type="button" variant="text" disabled={!!(values.overtime || values.extra || values.premium || values.extraPremium)}
                onClick={()=>change({...values,overtime:decimal(split.first),premium:'25',extra:decimal(split.second),extraPremium:'50'})}>Appliquer aux semaines entières</Button>
            </details>}
          </> : <Button type="button" variant="text" onClick={() => change({...values,base:decimal(selected.hours)})}>Reprendre en heures de base</Button>}
        </div>}
        <div className={s.pair}>{numeric('base')}{numeric('rate')}</div>
        <p>Utilise les heures du contrat et le taux de salaire, pas le prix facturé au client.</p>
        <details className={s.more} open={!!(proposal || p?.overtime || p?.extra)}><summary>Heures majorées</summary><div className={s.pair}>{keys.slice(2,6).map(numeric)}</div><p>Saisis uniquement les heures hors base et la majoration convenue.</p></details>
        <details className={s.more} open={!!(p?.bonus || p?.absence || p?.leave || p?.deduction)}><summary>Primes, arrêts et congés</summary>
          <div className={s.pair}>{keys.slice(6,10).map(numeric)}</div>
          <p>Pour un arrêt, saisis les heures d’absence et la retenue brute vérifiée. Le maintien de salaire et les indemnités se renseignent ensuite sur le bulletin.</p>
        </details>
        <details className={s.more} open={!!(p?.expenses || p?.advance || p?.notes)}><summary>Paniers, frais et acomptes</summary><div className={s.pair}>{keys.slice(10).map(numeric)}</div>
          <label>Trajets, repas, précisions<textarea maxLength={350} value={notes} onChange={e => annotate(e.target.value)} /></label><p>Hors calcul du brut. Vérifie la part soumise à cotisations. N’indique ni données médicales, ni numéro de Sécurité sociale.</p>
        </details>
        <div className={s.total}><span>Brut préparatoire</span><strong>{valid ? money(gross(prepared.data)) : 'À compléter'}</strong></div>
        <p>{copy || proposal ? 'Étape suivante : vérifier le contrat et les dates.' : 'Enregistre ces montants, puis ouvre « Établir le bulletin » pour les cotisations et le net.'}</p>
      </>}
      {edit.type === 'expense' && <>
        <label>Qui a avancé les frais ?<input name="payer" required maxLength={120} defaultValue={edit.row?.payer}/></label>
        <label>Motif<input name="label" required maxLength={120} defaultValue={edit.row?.label}/></label>
        <label>Date<input type="date" name="date" required min={ledger.debut} max={ledger.fin} defaultValue={edit.row?.date}/></label>
        <label>Montant TTC (€)<input name="amount" inputMode="decimal" required defaultValue={edit.row ? decimal(edit.row.cents) : ''}/></label>
        <label className={s.checkbox}><input type="checkbox" name="receipt" defaultChecked={edit.row?.receipt}/>Justificatif conservé</label>
        <label className={s.checkbox}><input type="checkbox" name="reimbursed" defaultChecked={edit.row?.reimbursed}/>Déjà remboursé</label>
      </>}
      {edit.type === 'task' && <>
        <label>À faire<input required name="label" maxLength={120} defaultValue={edit.row?.label ?? edit.label}/></label>
        <label>Date limite<input required type="date" name="date" defaultValue={edit.row?.due}/></label>
        <label className={s.checkbox}><input type="checkbox" name="done" defaultChecked={edit.row?.done}/>C’est fait</label>
      </>}
      {(error || problem) && <p role="alert">{problem || error}</p>}
      <Button type="submit" size="lg" loading={busy}>{copy || proposal ? 'Enregistrer et continuer' : 'Enregistrer'}</Button>
      {edit.type === 'pay' && valid && <Button variant="secondary" type="button" onClick={() => printPay(company,title,prepared.data)}>Imprimer les variables</Button>}
      {edit.row && <Button type="button" variant="text" disabled={busy} onClick={erase}>{remove ? 'Confirmer la suppression' : 'Supprimer'}</Button>}
    </form>
  </Sheet>
}
