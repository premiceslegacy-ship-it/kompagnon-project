import { useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/Button'
import { Sheet } from '@/components/ui/Sheet'
import { cotisation, obligatoires, rubriques, validerBulletin, type Bulletin, type Details, type Line } from '@/lib/gestion/bulletin'
import { decimal, gross, hundredths, money, type Pay } from '@/lib/gestion/dossier'
import { shiftMonth } from '@/lib/gestion/periode'
import { issueBulletin, listBulletins, type Issued } from './bulletins'
import s from './Gestion.module.css'
import b from './Bulletin.module.css'

type Code = Line['code']
const codes = Object.keys(rubriques) as Code[]
const pct = (n: number) => String(n / 1000).replace('.', ',')
function rate(raw: string) {
  const [whole, fraction = ''] = raw.replace(',', '.').split('.')
  return Number(whole) * 1000 + Number(fraction.padEnd(3,'0'))
}
const endOf = (month: string) => new Date(Date.parse(shiftMonth(month, 1) + '-01') - 86400000).toISOString().slice(0,10)
const steps = ['Contrat', 'Cotisations', 'Impôt et cumuls', 'Vérification']
const toDate = (d: string) => d.split('-').reverse().join('/')

function Amount({ name, label, initial, percent, signed }: { name: string; label: string; initial?: number; percent?: boolean; signed?: boolean }) {
  return <label>{label} {percent ? '(%)' : '(€)'}
    <input required inputMode="decimal" name={name} defaultValue={initial === undefined ? '' : percent ? pct(initial) : decimal(initial)}
      pattern={percent ? '[0-9]{1,3}([.,][0-9]{1,3})?' : (signed ? '-?' : '') + '[0-9]{1,7}([.,][0-9]{1,2})?'} />
  </label>
}

function Charge({ code, initial, grossPay, remove }: { code: Code; initial?: Partial<Line>; grossPay: number; remove: () => void }) {
  const [base, setBase] = useState(initial?.base === undefined ? '' : decimal(initial.base))
  const [percent, setPercent] = useState(initial?.rate === undefined ? '' : pct(initial.rate))
  const salaried = !['autres','atmp','famille'].includes(code)
  const amount = cotisation(hundredths(base), rate(percent))
  return <fieldset className={b.charge}>
    <legend>{rubriques[code]}</legend>
    <div className={b.values}>
      {code !== 'autres' && <label>Base (€)<input name={code + '.base'} required inputMode="decimal" pattern="[0-9]{1,7}([.,][0-9]{1,2})?" value={base} onChange={e => setBase(e.target.value)} /></label>}
      {salaried && <label>Taux salarié (%)<input name={code + '.rate'} required inputMode="decimal" pattern="[0-9]{1,3}([.,][0-9]{1,3})?" value={percent} onChange={e => setPercent(e.target.value)} /></label>}
      {!code.startsWith('csg') && <Amount label="Employeur" name={code + '.employer'} initial={initial?.employer} />}
    </div>
    <div className={b.tools}>
      {code !== 'autres' && <Button variant="text" type="button" onClick={() => setBase(decimal(grossPay))}>Reprendre le brut</Button>}
      {salaried && <output>Salarié : {base && percent && Number.isFinite(amount) ? money(amount) : '–'}</output>}
      {!obligatoires.includes(code) && <Button variant="text" type="button" onClick={remove}>Retirer</Button>}
    </div>
  </fieldset>
}

function fromForm(form: HTMLFormElement, active: Code[]): Details {
  const data = new FormData(form)
  const str = (k: string) => String(data.get(k) ?? '').trim()
  const value = (k: string) => hundredths(str(k))
  const lines = active.map(code => {
    const base = value(code + '.base'), r = rate(str(code + '.rate'))
    return { code, base, rate:r, employee:cotisation(base,r), employer:value(code + '.employer') }
  })
  return {
    employer:str('employer'), address:str('address'), siret:str('siret').replaceAll(' ',''), ape:str('ape').replace('.',''),
    agreement:str('agreement'), job:str('job'), classification:str('classification'), employeeCode:str('employeeCode'),
    start:str('start'), end:str('end'), paymentDate:str('paymentDate'), bonusLabel:str('bonusLabel'),
    expenseLabel:str('expenseLabel'), deductionLabel:str('deductionLabel'), leaveDates:str('leaveDates'), leaveIncluded:value('leaveIncluded'),
    lines, reliefEmployee:value('reliefEmployee'), reliefEmployer:value('reliefEmployer'), netSocial:value('netSocial'),
    taxable:value('taxable'), exempt:value('exempt'), pasBase:value('pasBase'), pasRate:rate(str('pasRate')),
    priorTaxable:value('priorTaxable'), priorExempt:value('priorExempt'), priorPas:value('priorPas'),
    gain:str('gain').startsWith('-') ? -hundredths(str('gain').slice(1)) : value('gain'),
  }
}

function Review({ bulletin }: { bulletin: Bulletin }) {
  const { pay:p, details:d, totals:t } = bulletin
  const figures: [string,number][] = [
    ['Salaire brut',t.gross],['Cotisations salariales',-t.employee-t.optionalEmployee+d.reliefEmployee],
    ['Frais remboursés',p.expenses],['Acompte',-p.advance],['Net avant impôt',t.beforeTax],
    ['Impôt à la source · ' + pct(d.pasRate) + ' %',-t.withheld],['Net social',d.netSocial],['Net imposable',d.taxable],['Coût employeur',t.cost],
  ]
  return <>
    <div className={s.total}><span>Net à payer le {toDate(d.paymentDate)}</span><strong>{money(t.net)}</strong></div>
    <p>{d.employer} · SIRET {d.siret}<br/>{p.name} · {d.employeeCode} · {d.job}<br/>Du {toDate(d.start)} au {toDate(d.end)}</p>
    <dl className={b.totals}>{figures.map(([label,amount]) => <div key={label}><dt>{label}</dt><dd>{money(amount)}</dd></div>)}</dl>
    <details className={s.more}><summary>Vérifier les cotisations</summary>{d.lines.map(l => <p key={l.code}><b>{rubriques[l.code]}</b><br/>{money(l.base)} × {pct(l.rate)} % · Salarié {money(l.employee)} · Employeur {money(l.employer)}</p>)}</details>
  </>
}

type Props = { month:string; organisationId:string; revision:number; person:Pay; company:string; address:string; siret:string;
  previous?:Issued; onIssued:(item:Issued) => void; close:() => void }
export function BulletinForm({ month, organisationId, revision, person:p, company, address, siret, previous, onIssued, close }: Props) {
  const old = previous?.bulletin.details
  const [prior, setPrior] = useState<Issued>()
  const [active, setActive] = useState<Code[]>(() => old ? old.lines.map(l => l.code) : [...obligatoires])
  const [step, setStep] = useState(0)
  const [preview, setPreview] = useState<Bulletin>()
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const [payment, setPayment] = useState(old?.paymentDate ?? '')
  const [confirmed, setConfirmed] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const dirty = useRef(false)
  const seed = old ?? prior?.bulletin.details
  const grossPay = gross(p)
  const sameYear = payment.slice(0,4) === prior?.bulletin.details.paymentDate.slice(0,4)
  const priorFigures = old?.paymentDate.slice(0,4) === payment.slice(0,4) ? old : undefined
  const cumulative = sameYear ? prior?.bulletin.totals : undefined
  const previousMonth = shiftMonth(month,-1)
  function go(n: number) {
    setStep(n); setConfirmed(false); fail('')
    requestAnimationFrame(() => { form.current?.querySelector<HTMLElement>('h3')?.focus(); form.current?.closest('[data-sheet-scrollable]')?.scrollTo(0,0) })
  }
  async function reuse() {
    if (busy || (dirty.current && !window.confirm('Remplacer la saisie par le contrat du mois précédent ?'))) return
    fail(''); setBusy(true)
    try {
      const answer = await listBulletins({ organisationId, month:previousMonth })
      if (!answer.ok) return fail(answer.error)
      const candidates = answer.items.filter(i => p.person ? i.bulletin.pay.person === p.person : !i.bulletin.pay.person && i.bulletin.pay.name === p.name)
      if (!candidates.length || new Set(candidates.map(i => i.chainId)).size !== 1) return fail('Aucun bulletin identifié avec certitude le mois précédent. Saisis les informations du contrat.')
      const last = candidates.reduce((a,i) => i.version > a.version ? i : a)
      setPrior(last); setActive(last.bulletin.details.lines.map(l => l.code)); setPayment(''); dirty.current = true
    } catch { fail('Impossible de lire le mois précédent. Tu peux continuer à la main.') }
    finally { setBusy(false) }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const node = event.currentTarget
    if (!node.reportValidity()) return
    if (step < 2) return go(step+1)
    if (step === 2) {
      const result = validerBulletin(month,p,fromForm(node,active))
      if (!result.ok) return fail(result.error)
      setPreview(result.bulletin); go(3); return
    }
    if (!confirmed || !preview) return
    fail(''); setBusy(true)
    try {
      const answer = await issueBulletin({organisationId,month,revision,payId:p.id,details:preview.details,confirmed:true,previousId:previous?.id ?? null})
      if (!answer.ok) return fail(answer.error)
      onIssued(answer.issued)
    } catch { fail('Émission non confirmée. Vérifie les bulletins du mois avant de réessayer.') }
    finally { setBusy(false) }
  }
  function text(name:keyof Details, label:string, initial?:string, length=120) {
    return <label>{label}<input required name={name} maxLength={length} defaultValue={initial} /></label>
  }
  return <Sheet title={previous ? 'Rectificatif' : 'Bulletin de paie'} open dismissible={!busy} cancelLabel="Fermer"
    onOpenChange={v => { if (!v && !busy && (!dirty.current || window.confirm('Fermer sans conserver les champs du bulletin ? Les heures restent enregistrées.'))) close() }}>
    <form className={s.form} autoComplete="off" ref={form} onSubmit={submit} noValidate onChange={() => { dirty.current = true; fail('') }}>
      <h3 tabIndex={-1} className={b.step}>{step+1} sur 4 · {steps[step]}</h3>
      <p><b>{p.name}</b> · {money(grossPay)} brut · {decimal(p.base+p.overtime+p.extra)} h</p>
      {step === 0 && !previous && !prior && month !== '2000-01' && <Button type="button" variant="secondary" loading={busy} onClick={reuse}>Reprendre le mois passé</Button>}
      {step === 0 && prior && <p className={s.note}>Contrat et taux repris pour {prior.bulletin.pay.name} · {seed?.employeeCode}. Vérifie le matricule et les taux. Les bases et montants du mois restent à saisir.</p>}
      <fieldset key={'identity'+prior?.id} className={b.panel} hidden={step!==0} disabled={step!==0 && step!==2}>
        {text('employer','Employeur',old?.employer ?? (company || seed?.employer))}
        {text('address','Adresse de l’établissement',old?.address ?? (address || seed?.address),350)}
        <div className={b.pair}>{text('siret','SIRET',old?.siret ?? (siret || seed?.siret),20)}{text('ape','Code APE',seed?.ape,6)}</div>
        {text('agreement','Convention collective ou référence légale',seed?.agreement)}
        {text('job','Emploi',seed?.job)}
        <div className={b.pair}>{text('classification','Niveau, coefficient',seed?.classification)}{text('employeeCode','Matricule interne',seed?.employeeCode)}</div>
        <div className={b.pair}>{(['start','end'] as const).map(k => <label key={k}>{k==='start'?'Du':'Au'}<input type="date" name={k} required min={month+'-01'} max={endOf(month)} defaultValue={old?.[k] ?? (k==='start'?month+'-01':endOf(month))} /></label>)}</div>
        <label>Date de paiement<input type="date" name="paymentDate" required min={month+'-01'} max={endOf(shiftMonth(month,1))} value={payment} onChange={e=>setPayment(e.target.value)}/></label>
        {!!p.bonus && text('bonusLabel','Prime · ' + money(p.bonus),old?.bonusLabel)}
        {!!p.deduction && text('deductionLabel','Retenue brute · ' + money(p.deduction),old?.deductionLabel)}
        {!!p.expenses && text('expenseLabel','Remboursement · ' + money(p.expenses),old?.expenseLabel)}
        {!!p.leave && <>{text('leaveDates','Dates des congés · '+decimal(p.leave*50)+' j',old?.leaveDates,350)}<Amount name="leaveIncluded" label="Indemnité déjà incluse dans le brut" initial={old?.leaveIncluded} /></>}
        <p>Salarié payé à l’heure. Ne saisis ni numéro de Sécurité sociale ni motif médical.</p>
      </fieldset>
      <fieldset key={'lines'+prior?.id} className={b.panel} hidden={step!==1} disabled={step!==1 && step!==2}>
        <p>Utilise les bases et taux validés pour l’entreprise, avant allègements. Inscris 0 si une part est nulle.</p>
        {codes.filter(c=>active.includes(c)).map(c => {
          const l = seed?.lines.find(l => l.code===c)
          return <Charge key={c} code={c} initial={old ? l : {rate:l?.rate}} grossPay={grossPay} remove={() => setActive(active.filter(a=>a!==c))} />
        })}
        {active.length < codes.length && <label>Mutuelle, caisse BTP, prévoyance…<select value="" onChange={e=>setActive([...active,e.target.value as Code])}><option value="" disabled>Ajouter une cotisation</option>{codes.filter(c=>!active.includes(c)).map(c=><option key={c} value={c}>{rubriques[c]}</option>)}</select></label>}
        <div className={b.pair}><Amount name="reliefEmployee" label="Allègement salarié" initial={old?.reliefEmployee ?? 0}/><Amount name="reliefEmployer" label="Allègement employeur" initial={old?.reliefEmployer ?? 0}/></div>
      </fieldset>
      <fieldset key={'tax'+prior?.id} className={b.panel} hidden={step!==2} disabled={step!==2}>
        <p>Reporte le net social et le net imposable vérifiés pour cette paie. Atelier ne les déduit pas du brut.</p>
        {payment >= '2027-01-01' && <p className={s.note}>Depuis janvier 2027, vérifie aussi la part employeur de la mutuelle, de la prévoyance et de la retraite supplémentaire. <a href="https://entreprendre.service-public.gouv.fr/actualites/A19192" target="_blank" rel="noreferrer">Règles du net social</a></p>}
        <div className={b.pair}><Amount name="netSocial" label="Net social" initial={old?.netSocial}/><Amount name="taxable" label="Net imposable" initial={old?.taxable}/></div>
        <Amount name="exempt" label="Heures exonérées, montant net" initial={old?.exempt ?? 0}/>
        <Amount name="gain" signed label="Effet de la suppression des cotisations chômage et maladie" initial={old?.gain}/>
        <h4>Prélèvement à la source</h4>
        <div className={b.pair}><Amount name="pasBase" label="Base" initial={old?.pasBase}/><Amount name="pasRate" label="Taux transmis" percent initial={old?.pasRate}/></div>
        <h4>Cumuls {payment.slice(0,4)} avant cette paie</h4>
        <p>{cumulative ? 'Repris du dernier bulletin. Vérifie les trois montants.' : 'Inscris 0 pour le premier versement de l’année.'}</p>
        <div key={payment.slice(0,4)} className={b.pair}>
          <Amount name="priorTaxable" label="Net imposable" initial={priorFigures?.priorTaxable ?? cumulative?.annualTaxable}/>
          <Amount name="priorExempt" label="Heures exonérées" initial={priorFigures?.priorExempt ?? cumulative?.annualExempt}/>
          <Amount name="priorPas" label="Impôt prélevé" initial={priorFigures?.priorPas ?? cumulative?.annualPas}/>
        </div>
      </fieldset>
      {step === 3 && preview && <>
        <Review bulletin={preview} />
        <p className={s.note}>{previous ? 'Ce rectificatif conservera les versions précédentes.' : 'Le bulletin sera archivé dans Atelier.'} Aucun envoi au salarié, virement ou dépôt de DSN.</p>
        <label className={s.checkbox}><input type="checkbox" required checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>J’ai vérifié le contrat, les cotisations, les montants et les cumuls.</label>
      </>}
      {error && <p role="alert">{error}</p>}
      <div className={b.tools}>{step>0 && <Button type="button" variant="secondary" disabled={busy} onClick={()=>go(step-1)}>Retour</Button>}
        <Button type="submit" disabled={busy || (step===3 && !confirmed)} loading={step===3 && busy}>{step<2?'Continuer':step===2?'Vérifier le bulletin':previous?'Émettre le rectificatif':'Émettre le bulletin'}</Button>
      </div>
    </form>
  </Sheet>
}
