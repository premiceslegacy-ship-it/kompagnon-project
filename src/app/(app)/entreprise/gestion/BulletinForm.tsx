import { useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/Button'
import { Sheet } from '@/components/ui/Sheet'
import { cotisation, obligatoires, rubriques, validerBulletin, type Bulletin, type Details, type Line } from '@/lib/gestion/bulletin'
import { decimal, gross, hundredths, money, type Pay, type PaySettings } from '@/lib/gestion/dossier'
import { paymentDay } from '@/lib/gestion/preparation'
import { payrollItems, type PayEvents } from '@/lib/gestion/evenements-paie'
import { mayCarryAmounts } from '@/lib/gestion/reprise-paie'
import { EvenementsPaie, initialScope, readEvents, withExit, withStop } from './EvenementsPaie'
import { Complements, initialRows, toDetails } from './Complements'
import { monthLabel, shiftMonth } from '@/lib/gestion/periode'
import { lignesDuProfil, profilSchema, smicHoraire, tauxPatronal, tauxSalarial, verifierContrat, type ProfilPaie } from '@/lib/gestion/profil-paie'
import { issueBulletin, type Issued } from './bulletins'
import { ReprisePaie } from './ReprisePaie'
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
const steps = ['Situation', 'Contrat', 'Cotisations', 'Impôt et cumuls', 'Vérification']
const toDate = (d: string) => d.split('-').reverse().join('/')

function Amount({ name, label, initial, percent, signed }: { name: string; label: string; initial?: number; percent?: boolean; signed?: boolean }) {
  return <label>{label} {percent ? '(%)' : '(€)'}
    <input required inputMode="decimal" name={name} defaultValue={initial === undefined ? '' : percent ? pct(initial) : decimal(initial)}
      pattern={percent ? '[0-9]{1,3}([.,][0-9]{1,3})?' : (signed ? '-?' : '') + '[0-9]{1,7}([.,][0-9]{1,2})?'} />
  </label>
}

function Situation({month, person, seed, scope, setScope}:{month:string;person:Pay;seed?:Partial<ProfilPaie>;scope:string;setScope:(v:string)=>void}) {
  const minimum = smicHoraire(month)
  function choice(key:Exclude<keyof ProfilPaie,'minimum'|'ordinaryMonth'>, label:string, options:Record<string,string>) {
    return <label>{label}<select name={key} required defaultValue={seed?.[key] ?? ''}>
      <option value="" disabled>Choisir</option>
      {Object.entries(options).map(([v,title]) => <option key={v} value={v}>{title}</option>)}
    </select></label>
  }
  return <>
    <label>Quelle paie prépares-tu ?
      <select name="scope" required value={scope} onChange={e=>setScope(e.target.value)}>
        <option value="" disabled>Choisir</option>
        <option value="ordinary">Mois courant · salaire horaire</option>
        <option value="stop">Arrêt de travail</option>
        <option value="exit">Fin de contrat</option>
        <option value="both">Arrêt et fin de contrat</option>
        <option value="special">Autre situation</option>
      </select>
    </label>
    {scope !== 'special' && <p>Pour un salarié majeur du privé en métropole, payé à l’heure en CDI ou CDD. Prépare ton calcul de paie vérifié.</p>}
    {withStop(scope) && <p className={s.note}>Un arrêt sur la période. Dans « Heures et salaires », saisis les heures d’absence et la retenue brute avant de continuer. Pas de motif médical.</p>}
    {withExit(scope) && <p className={s.note}>Vérifie les heures de la dernière période. Prépare le solde de congés, le préavis et les indemnités de départ.</p>}
    {(!scope || scope==='special') && <p className={s.note}>Apprentissage, forfait, activité partielle, paie sans brut ou régularisation : passe par ton gestionnaire ou le <a href="https://www.letese.urssaf.fr/" target="_blank" rel="noreferrer">Tese de l’Urssaf</a> si tu es éligible.</p>}
    {scope && scope!=='special' && <>
      <div className={b.pair}>
        {choice('contract','Contrat',{CDI:'CDI',CDD:'CDD'})}
        {choice('time','Temps de travail',{plein:'Temps plein',partiel:'Temps partiel'})}
        {choice('role','Statut',{ouvrier:'Ouvrier',etam:'ETAM',cadre:'Cadre'})}
        {choice('regime','Assurance maladie',{general:'Régime général',local:'Alsace-Moselle'})}
      </div>
      {choice('health','Mutuelle',{mutuelle:'Affilié',dispense:'Dispense justifiée'})}
      {choice('fund','Qui paie les congés ?',{entreprise:'L’entreprise',cibtp:'La caisse CIBTP'})}
      {choice('retirement','Retraite · après proratisation du plafond',{t1:'Tranche 1 seule',t2:'Tranches 1 et 2'})}
      {person.overtime + person.extra > 0 && choice('overtimeRule','Heures majorées',{legal:'Règle légale',accord:'Accord applicable vérifié'})}
      <Amount name="minimum" label="Minimum horaire brut applicable" initial={seed?.minimum}/>
      <p>Taux de base : {money(person.rate)}. {minimum ? `Smic horaire : ${money(minimum)}.` : 'Smic non prérempli pour ce mois.'} Retiens le plus élevé entre le <a href="https://www.urssaf.fr/accueil/outils-documentation/taux-baremes/montant-smic.html" target="_blank" rel="noreferrer">Smic</a> et le minimum conventionnel.</p>
    </>}
  </>
}

function Charge({ code, initial, grossPay, remove, fixedRate, employerRate }: { code: Code; initial?: Partial<Line>; grossPay: number; remove?: () => void; fixedRate?:number; employerRate?:number }) {
  const [employer,setEmployer] = useState(initial?.employer === undefined ? '' : decimal(initial.employer))
  const [base, setBase] = useState(initial?.base === undefined ? '' : decimal(initial.base))
  const [percent, setPercent] = useState(initial?.rate === undefined ? '' : pct(initial.rate))
  const salaried = !['autres','atmp','famille','maladie','chomage'].includes(code)
  const amount = cotisation(hundredths(base), rate(percent))
  const automatic = employerRate !== undefined && code !== 'atmp'
  const computed = employerRate !== undefined && hundredths(base)>0 ? decimal(cotisation(hundredths(base),employerRate)) : ''
  return <fieldset className={b.charge}>
    <legend>{rubriques[code]}</legend>
    <div className={b.values}>
      {code !== 'autres' && <label>Base (€)<input name={code + '.base'} required inputMode="decimal" pattern="[0-9]{1,7}([.,][0-9]{1,2})?" value={base} onChange={e => setBase(e.target.value)} /></label>}
      {salaried && <label>Taux salarié (%)<input name={code + '.rate'} required inputMode="decimal" pattern="[0-9]{1,3}([.,][0-9]{1,3})?" readOnly={fixedRate !== undefined} value={percent} onChange={e => setPercent(e.target.value)} /></label>}
      {!code.startsWith('csg') && code !== 'alsaceMoselle' && <label>Employeur (€)<input name={code+'.employer'} required inputMode="decimal" pattern="[0-9]{1,7}([.,][0-9]{1,2})?" readOnly={automatic} value={automatic ? computed : employer} onChange={e=>setEmployer(e.target.value)}/></label>}
    </div>
    <div className={b.tools}>
      {code !== 'autres' && <Button variant="text" type="button" onClick={() => setBase(decimal(grossPay))}>Reprendre le brut</Button>}
      {automatic ? <output>Employeur : {pct(employerRate)} %</output>
        : employerRate && <Button variant="text" type="button" disabled={!computed} onClick={()=>setEmployer(computed)}>Employeur à {pct(employerRate)} %</Button>}
      {salaried && <output>Salarié : {base && percent && Number.isFinite(amount) ? money(amount) : '–'}</output>}
      {remove && <Button variant="text" type="button" onClick={remove}>Retirer</Button>}
    </div>
  </fieldset>
}

function fromForm(form: HTMLFormElement, active: Code[], profile:ProfilPaie): Details {
  const data = new FormData(form)
  const str = (k: string) => String(data.get(k) ?? '').trim()
  const value = (k: string) => hundredths(str(k))
  const lines = active.map(code => {
    const base = value(code + '.base'), r = rate(str(code + '.rate'))
    return { code, base, rate:r, employee:cotisation(base,r), employer:value(code + '.employer') }
  })
  return {
    profile,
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
  const items = payrollItems(d)
  const figures: [string,number][] = [
    ['Salaire brut',t.gross],['Cotisations salariales',-t.employee-t.optionalEmployee+d.reliefEmployee],
    ...items.adjustments.map(({label,cents,kind}):[string,number]=>[label,kind==='plus'?cents:-cents]),
    ['Frais remboursés',p.expenses],['Acompte',-p.advance],['Net avant impôt',t.beforeTax],
    ['Impôt à la source · ' + pct(d.pasRate) + ' %',-t.withheld],['Net social',d.netSocial],['Net imposable',d.taxable],['Coût employeur',t.cost],
  ]
  return <>
    <div className={s.total}><span>Net à payer le {toDate(d.paymentDate)}</span><strong>{money(t.net)}</strong></div>
    <p>{d.employer} · SIRET {d.siret}<br/>{p.name} · {d.employeeCode} · {d.job}<br/>{d.profile.contract} à temps {d.profile.time} · du {toDate(d.start)} au {toDate(d.end)}</p>
    {d.events?.interruption && <p>Absence du {toDate(d.events.interruption.start)} au {toDate(d.events.interruption.end)} · retenue de {money(p.deduction)}</p>}
    {d.events?.ending && <p>Fin du contrat le {toDate(d.end)}. Vérifie les documents à remettre au départ.</p>}
    {items.earnings.map(row=><p key={row.label}>{row.label} · {money(row.cents)} inclus dans le brut</p>)}
    <dl className={b.totals}>{figures.map(([label,amount]) => <div key={label}><dt>{label}</dt><dd>{money(amount)}</dd></div>)}</dl>
    <details className={s.more}><summary>Vérifier les cotisations</summary>{d.lines.map(l => <p key={l.code}><b>{rubriques[l.code]}</b><br/>{money(l.base)} × {pct(l.rate)} % · Salarié {money(l.employee)} · Employeur {money(l.employer)}</p>)}</details>
  </>
}

type Props = { month:string; organisationId:string; revision:number; person:Pay; company:string; address:string; siret:string; settings?:PaySettings;
  previous?:Issued; copied?:Issued; onIssued:(item:Issued) => void; close:() => void }
export function BulletinForm({ month, organisationId, revision, person:p, company, address, siret, settings, previous, copied, onIssued, close }: Props) {
  const old = previous?.bulletin.details
  const [prior, setPrior] = useState<Issued|undefined>(copied)
  const [scope,setScope] = useState(old ? initialScope(old.events) : copied ? 'ordinary' : '')
  const [events,setEvents] = useState<PayEvents|undefined>(old?.events)
  const [carry,setCarry] = useState(false)
  const [profile, setProfile] = useState<ProfilPaie>()
  const [control, setControl] = useState<{net:number;cost:number}>()
  const [active, setActive] = useState<Code[]>([])
  const required = profile ? [...obligatoires,...lignesDuProfil(profile)] : []
  const optional = codes.filter(c => !active.includes(c) && !['apec','mutuelle','alsaceMoselle','retraiteT2'].includes(c))
  const [step, setStep] = useState(0)
  const [preview, setPreview] = useState<Bulletin>()
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const [rows,setRows] = useState(()=>initialRows(old))
  const [payment, setPayment] = useState(()=>old?.paymentDate ?? paymentDay(month,settings,copied?.bulletin))
  const [sameEmployee, setSameEmployee] = useState(true)
  const [confirmed, setConfirmed] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const dirty = useRef(false)
  const seed = old ?? prior?.bulletin.details
  const supplements = toDetails(rows)
  const grossPay = gross(p) + payrollItems({...supplements,events:step>=2 ? events : undefined}).earnings.reduce((sum,row)=>sum+(Number.isFinite(row.cents)?row.cents:0),0)
  const sameYear = payment.slice(0,4) === prior?.bulletin.details.paymentDate.slice(0,4)
  const priorFigures = old?.paymentDate.slice(0,4) === payment.slice(0,4) ? old : undefined
  const adjacent = prior?.bulletin.month===shiftMonth(month,-1)
  const cumulative = sameEmployee && sameYear && adjacent ? prior?.bulletin.totals : undefined
  const carried = carry ? prior?.bulletin.details : undefined
  const amounts = old ?? carried
  const [picking,setPicking] = useState(false)
  function go(n: number) {
    setStep(n); setConfirmed(false); fail('')
    requestAnimationFrame(() => { form.current?.querySelector<HTMLElement>('h3')?.focus(); form.current?.closest('[data-sheet-scrollable]')?.scrollTo(0,0) })
  }
  function reuse(last:Issued) {
    setPicking(false)
    if (dirty.current && !window.confirm('Remplacer la saisie par le contrat sélectionné ? Les heures restent enregistrées.')) return
    fail('')
    setPrior(last)
    setActive([])
    setRows([])
    setPayment(paymentDay(month,settings,last.bulletin))
    setScope('ordinary')
    setEvents(undefined)
    setCarry(false)
    dirty.current = true
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const node = event.currentTarget
    if (!node.reportValidity()) return
    if (step === 0) {
      const inputs = new FormData(node)
      if (!scope || scope==='special') return fail('Pour cette situation, utilise le service adapté. Aucun bulletin ne sera émis ici.')
      if (withStop(scope) && (!p.absence || !p.deduction)) return fail('Ferme le bulletin et complète « Primes, arrêts et congés » dans Heures et salaires.')
      const parsed = profilSchema.safeParse({
        ...Object.fromEntries(['contract','time','role','regime','fund','health','retirement'].map(k=>[k,inputs.get(k)])),
        overtimeRule:inputs.get('overtimeRule') ?? 'legal', minimum:hundredths(String(inputs.get('minimum'))), ordinaryMonth:scope==='ordinary',
      })
      if (!parsed.success) return fail('Vérifie le profil et le minimum horaire brut.')
      const issue = verifierContrat(month,p,parsed.data)
      if (issue) return fail(issue)
      const existing = active.length ? active : seed?.lines.map(l=>l.code) ?? []
      const previousProfile = active.length ? profile : seed?.profile
      const managed = previousProfile ? lignesDuProfil(previousProfile) : []
      const extras = existing.filter(c=>!managed.includes(c))
      setProfile(parsed.data)
      setActive([...new Set([...obligatoires,...lignesDuProfil(parsed.data),...extras])])
      return go(1)
    }
    if (!profile) return
    if (step === 1) {
      const inputs = new FormData(node)
      const event = readEvents(inputs,scope,profile,p)
      if (event.error) return fail(event.error)
      if (String(inputs.get('end')) < String(inputs.get('start'))) return fail('La fin de période doit suivre le début de la paie.')
      const base = prior?.bulletin
      const matches = !!base && inputs.get('employeeCode')===base.details.employeeCode && inputs.get('siret')===base.details.siret
      setSameEmployee(matches)
      const unchanged = base && scope==='ordinary' && !rows.length &&
        mayCarryAmounts(base,p,month,base.pay.id) &&
        matches && inputs.get('agreement')===base.details.agreement &&
        inputs.get('start')===month+'-01' && inputs.get('end')===endOf(month) &&
        base.details.start===base.month+'-01' && base.details.end===endOf(base.month) &&
        (Object.keys(profile) as (keyof ProfilPaie)[]).every(k=>profile[k]===base.details.profile[k])
      if (inputs.has('copyCharges') && !unchanged) return fail('La période, le contrat ou l’identité a changé. Décoche la reprise des cotisations pour les recalculer.')
      setCarry(inputs.has('copyCharges'))
      setEvents(event.events)
      return go(2)
    }
    if (step===2) return go(3)
    if (step === 3) {
      const result = validerBulletin(month,p,{...fromForm(node,active,profile),...supplements,events})
      if (!result.ok) return fail(result.error)
      const values = new FormData(node)
      const check = { net:hundredths(String(values.get('checkNet'))), cost:hundredths(String(values.get('checkCost'))) }
      if (result.bulletin.totals.net !== check.net || result.bulletin.totals.cost !== check.cost) {
        return fail('Le net ou le total employeur diffère de ton calcul. Vérifie les heures, cotisations, allègements et l’impôt.')
      }
      setControl(check); setPreview(result.bulletin); go(4); return
    }
    if (!confirmed || !preview || !control) return
    fail(''); setBusy(true)
    try {
      const answer = await issueBulletin({organisationId,month,revision,payId:p.id,details:preview.details,control,confirmed:true,previousId:previous?.id ?? null})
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
      <h3 tabIndex={-1} className={b.step}>{step+1} sur {steps.length} · {steps[step]}</h3>
      <div className={b.progress} aria-hidden="true">{steps.map((name,i)=><span key={name} data-active={i<=step}/>)}</div>
      <p><b>{p.name}</b> · {money(grossPay)} {step<2?'brut provisoire':'brut'} · {decimal(p.base+p.overtime+p.extra)} h</p>
      {step===0 && !previous && !prior && month!=='2000-01' && <Button type="button" variant="secondary" onClick={()=>setPicking(true)}>Reprendre un contrat existant</Button>}
      {step === 0 && prior && <p className={s.note}><b>Sarah</b> · J’ai repris le contrat de {prior.bulletin.pay.name} ({monthLabel(prior.bulletin.month)}, matricule {seed?.employeeCode}). Vérifie le minimum horaire et la date de paie.</p>}
      <fieldset key={'profile'+prior?.id} className={b.panel} hidden={step!==0} disabled={step!==0}>
        <Situation month={month} person={p} seed={seed?.profile ?? settings} scope={scope} setScope={setScope}/>
      </fieldset>
      <fieldset key={'identity'+prior?.id} className={b.panel} hidden={step!==1} disabled={step!==1 && step!==3}>
        {text('employer','Employeur',old?.employer ?? (company || seed?.employer))}
        {text('address','Adresse de l’employeur et établissement concerné',old?.address ?? (address || seed?.address),350)}
        <div className={b.pair}>{text('siret','SIRET',old?.siret ?? (siret || seed?.siret),20)}{text('ape','Code APE',old?.ape ?? settings?.ape ?? seed?.ape,6)}</div>
        {text('agreement','Convention collective ou référence légale',old?.agreement ?? settings?.agreement ?? seed?.agreement)}
        {text('job','Emploi',seed?.job)}
        <div className={b.pair}>{text('classification','Niveau, coefficient',seed?.classification)}{text('employeeCode','Matricule interne',seed?.employeeCode)}</div>
        <div className={b.pair}>{(['start','end'] as const).map(k => <label key={k+String(withExit(scope))}>{k==='start'?'Du':withExit(scope)?'Fin du contrat':'Au'}<input type="date" name={k} required min={month+'-01'} max={endOf(month)} defaultValue={old?.[k] ?? (k==='start'?month+'-01':withExit(scope)?'':endOf(month))} /></label>)}</div>
        <label>Date de paiement<input type="date" name="paymentDate" required min={month+'-01'} max={endOf(shiftMonth(month,1))} value={payment} onChange={e=>setPayment(e.target.value)}/></label>
        {!!p.bonus && text('bonusLabel','Prime · ' + money(p.bonus),old?.bonusLabel)}
        {!!p.deduction && (withStop(scope) ? <input type="hidden" name="deductionLabel" value="Absence"/> : text('deductionLabel','Retenue brute · ' + money(p.deduction),old?.deductionLabel))}
        {!!p.expenses && text('expenseLabel','Remboursement · ' + money(p.expenses),old?.expenseLabel)}
        {!!p.leave && <>{text('leaveDates','Dates des congés · '+decimal(p.leave*50)+' j',old?.leaveDates,350)}
          {profile?.fund === 'cibtp' ? <p>La caisse verse l’indemnité. Vérifie qu’elle n’est pas incluse dans le brut.</p> : <Amount name="leaveIncluded" label="Indemnité déjà incluse dans le brut" initial={old?.leaveIncluded} />}</>}
        {profile && <EvenementsPaie key={scope+profile.contract+profile.fund} scope={scope} profile={profile} pay={p} old={old?.events} from={month+'-01'} to={endOf(month)}/>}
        <Complements rows={rows} change={v=>{dirty.current=true;fail('');setRows(v)}}/>
        {prior && !rows.length && scope==='ordinary' && mayCarryAmounts(prior.bulletin,p,month,prior.bulletin.pay.id) &&
          <label className={s.checkbox}><input type="checkbox" name="copyCharges"/>Si le contrat et la période complète sont inchangés, reprendre les cotisations pour les vérifier. Impôt à ressaisir.</label>}
        <p>Pas de numéro de Sécurité sociale, motif médical, mention de grève ou de mandat représentatif.</p>
      </fieldset>
      <fieldset key={'lines'+prior?.id+carry} className={b.panel} hidden={step!==2} disabled={step!==2 && step!==3}>
        {carried && <p className={s.note}><b>Sarah</b> · Montants repris du mois précédent. Contrôle les bases, les taux et les allègements avant de continuer.</p>}
        <p>Reporte les bases et les parts employeur avant allègements. Vérifie les <a href="https://www.urssaf.fr/accueil/outils-documentation/taux-baremes/taux-cotisations-secteur-prive.html" target="_blank" rel="noreferrer">taux Urssaf</a> et les accords applicables.</p>
        {events && <p className={s.note}>Recalcule le plafond et les assiettes de ce mois. Vérifie les contributions spécifiques et la CSG avant de reporter les montants.</p>}
        {codes.filter(c=>active.includes(c)).map(c => {
          const l = seed?.lines.find(l => l.code===c)
          const fixedRate = tauxSalarial(month,c)
          const employerRate = c==='atmp' ? settings?.accidentRate ?? undefined : tauxPatronal(month,c)
          return <Charge key={c} code={c} fixedRate={fixedRate} employerRate={employerRate} initial={{...(amounts ? l : undefined),rate:fixedRate ?? (amounts ? l?.rate : undefined)}} grossPay={grossPay} remove={required.includes(c) ? undefined : () => setActive(active.filter(a=>a!==c))} />
        })}
        {!!optional.length && <label>Autres cotisations<select value="" onChange={e=>setActive([...active,e.target.value as Code])}><option value="" disabled>Ajouter une cotisation</option>{optional.map(c=><option key={c} value={c}>{rubriques[c]}</option>)}</select></label>}
        <div className={b.pair}><Amount name="reliefEmployee" label="Allègement salarié" initial={amounts?.reliefEmployee ?? 0}/><Amount name="reliefEmployer" label="Allègement employeur" initial={amounts?.reliefEmployer ?? 0}/></div>
      </fieldset>
      <fieldset key={'tax'+prior?.id} className={b.panel} hidden={step!==3} disabled={step!==3}>
        <p>Reporte le net social et le net imposable vérifiés pour cette paie. Atelier ne les déduit pas du brut.</p>
        {payment >= '2027-01-01' && <p className={s.note}>Depuis janvier 2027, vérifie aussi la part employeur de la mutuelle, de la prévoyance et de la retraite supplémentaire. <a href="https://entreprendre.service-public.gouv.fr/actualites/A19192" target="_blank" rel="noreferrer">Règles du net social</a></p>}
        <div className={b.pair}><Amount name="netSocial" label="Net social" initial={old?.netSocial}/><Amount name="taxable" label="Net imposable" initial={old?.taxable}/></div>
        <Amount name="exempt" label="Heures exonérées, montant net" initial={old?.exempt ?? 0}/>
        <Amount name="gain" signed label="Effet de la suppression des cotisations chômage et maladie" initial={old?.gain}/>
        <h4>Prélèvement à la source</h4>
        <div className={b.pair}><Amount name="pasBase" label="Base" initial={old?.pasBase}/><Amount name="pasRate" label="Taux transmis" percent initial={old?.pasRate}/></div>
        <h4>Cumuls {payment.slice(0,4)} avant cette paie</h4>
        <p>{cumulative ? 'Repris du dernier bulletin. Vérifie les trois montants.' : 'Inscris 0 pour le premier versement de l’année.'}</p>
        <div key={payment.slice(0,4)+String(sameEmployee)} className={b.pair}>
          <Amount name="priorTaxable" label="Net imposable" initial={priorFigures?.priorTaxable ?? cumulative?.annualTaxable}/>
          <Amount name="priorExempt" label="Heures exonérées" initial={priorFigures?.priorExempt ?? cumulative?.annualExempt}/>
          <Amount name="priorPas" label="Impôt prélevé" initial={priorFigures?.priorPas ?? cumulative?.annualPas}/>
        </div>
        <h4>Contrôle avant émission</h4>
        <p>Reporte ces deux montants depuis ton calcul de paie validé. Un écart d’un centime bloque l’émission.</p>
        <div className={b.pair}><Amount name="checkNet" label="Net après impôt"/><Amount name="checkCost" label="Total versé par l’employeur"/></div>
      </fieldset>
      {step === 4 && preview && <>
        <Review bulletin={preview} />
        <p className={s.note}>{previous ? 'Ce rectificatif conservera les versions précédentes.' : 'Le bulletin sera archivé dans Atelier.'} Aucun envoi au salarié, virement ou dépôt de DSN.</p>
        <label className={s.checkbox}><input type="checkbox" required checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>J’ai vérifié cette paie, les règles de la convention et les cumuls. Aucun autre bulletin ne fait double emploi.</label>
      </>}
      {error && <p role="alert" ref={element=>{element?.scrollIntoView({block:'nearest'})}}>{error}</p>}
      <div className={b.footer}>{step>0 && <Button type="button" variant="secondary" disabled={busy} onClick={()=>go(step-1)}>Retour</Button>}
        <Button type="submit" disabled={busy || (step===4 && !confirmed)} loading={step===4 && busy}>{step<3?'Continuer':step===3?'Vérifier le bulletin':previous?'Émettre le rectificatif':'Émettre le bulletin'}</Button>
      </div>
    </form>
    {picking && <ReprisePaie month={month} organisationId={organisationId} target={p} onPick={reuse} close={()=>setPicking(false)}/>}
  </Sheet>
}
