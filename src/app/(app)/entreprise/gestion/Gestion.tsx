'use client'

import { useState } from 'react'
import { ArrowDownToLine, ChevronLeft, ChevronRight, Plus } from 'lucide-react'
import screen from '@/components/layout/Screen.module.css'
import { Button } from '@/components/ui/Button'
import { ListGroup, ListRow } from '@/components/ui/ListGroup'
import { type Draft, type Tab, type PayrollInputs, money, gross, decimal, payrollCsv, expensesCsv, reminders } from '@/lib/gestion/dossier'
import { gestionPath, monthLabel, shiftMonth } from '@/lib/gestion/periode'
import { genererCsvLivre, type Livre } from '@/lib/gestion/livre-model'
import { saveMonth } from './actions'
import { Editor, type Edit } from './Editor'
import { Bulletins } from './BulletinList'
import { Cloture } from './Cloture'
import { ReglagesPaie } from './ReglagesPaie'
import { SarahPaie } from './SarahPaie'
import { ReprisePaie } from './ReprisePaie'
import { copiedPay } from '@/lib/gestion/reprise-paie'
import type { Issued } from './bulletins'
import type { PaySettings } from '@/lib/gestion/dossier'
import s from './Gestion.module.css'

const tabs = { bilan: 'Bilan', paie: 'Paie', frais: 'Frais', echeances: 'Échéances' }
const date = (d: string) => d.slice(0,10).split('-').reverse().join('/')
function amount(value: number | null, currency = 'EUR') {
  if (value === null) return 'À vérifier'
  return value.toLocaleString('fr-FR', {style:'currency', currency})
}
function download(file: string, text: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], {type: file.endsWith('.ics') ? 'text/calendar;charset=utf-8' : 'text/csv;charset=utf-8'}))
  a.download = file
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1500)
}
function Journal({ ledger:l }: { ledger: Livre }) {
  return <>
    <div className={s.numbers}>
      <div><span>Encaissé TTC</span><strong>{amount(l.totalEncaissementsTtc)}</strong></div>
      <div><span>TVA collectée estimée</span><strong>{amount(l.tvaCollectee?.total ?? null)}</strong></div>
    </div>
    {l.alertes.length > 0 && <div className={s.note} role="status">{l.alertes.map((a,i) => <p key={i}>{a.message}</p>)}</div>}
    {!!l.justificatifsManquants?.length && <ListGroup title="Pièces à retrouver" description="À joindre à la facture fournisseur ou à la dépense du chantier.">
      {l.justificatifsManquants.map(a => <ListRow key={a.source + a.id} title={a.libelle} description={[date(a.date),a.fournisseur,a.chantier].filter(Boolean).join(' · ')}
        href={a.source === 'facture_fournisseur' ? '/finances?tab=received' : '/chantiers'} trailing={a.justificatif === 'manquant' ? 'Manquant' : 'À vérifier'} />)}
    </ListGroup>}
    {l.tvaCollectee && <ListGroup title="TVA par taux" description="Avant déduction des achats. Ce n’est pas le montant à déclarer.">
      {l.tvaCollectee.parTaux.length ? l.tvaCollectee.parTaux.map(t => <ListRow key={t.taux} title={t.taux.toLocaleString('fr-FR') + ' %'} description={'Base HT · ' + amount(t.baseHt)} trailing={amount(t.montantTva)} />)
        : <ListRow title="Aucune TVA collectée sur la période" />}
    </ListGroup>}
    <ListGroup title="Livre du mois">
      <details className={s.detail}><summary>Règlements clients <span>{l.encaissements?.length ?? 'Indisponible'}</span></summary>
        {l.encaissements?.map(r => <ListRow key={r.id} title={[r.client,r.numeroFacture].filter(Boolean).join(' · ')} description={[date(r.date),r.mode,r.chantier].filter(Boolean).join(' · ')} trailing={amount(r.montantTtc,r.devise)} />)}
        {!l.encaissements?.length && <p>{l.encaissements ? 'Aucun règlement enregistré.' : 'Impossible de lire les règlements.'}</p>}
      </details>
      <details className={s.detail}><summary>Achats et dépenses <span>{l.achats?.length ?? 'Indisponible'}</span></summary>
        {l.achats?.map(a => <ListRow key={a.source + a.id} title={a.libelle} description={[date(a.date),a.chantier,a.fournisseur].filter(Boolean).join(' · ')} trailing={a.montantTtc === null ? amount(a.montantHt) + ' HT' : amount(a.montantTtc) + ' TTC'} />)}
        {!l.achats?.length && <p>{l.achats ? 'Aucun achat enregistré.' : 'Achats indisponibles.'}</p>}
      </details>
      <details className={s.detail}><summary>Avoirs émis <span>{l.avoirs?.length ?? 'Indisponible'}</span></summary>
        {l.avoirs?.map(a => <ListRow key={a.id} title={a.numeroFacture} description={date(a.date) + ' · ' + a.client} trailing={amount(a.montantTtc,a.devise)} />)}
        <p>Un avoir ne prouve pas qu’un virement a été effectué.</p>
      </details>
    </ListGroup>
    <div className={s.actions}>
      <Button onClick={() => download('Livre-' + l.mois + '.csv', genererCsvLivre(l))}><ArrowDownToLine size={17} />Livre CSV</Button>
      <a href={'/api/exports/fec?format=fec&preset=period&from=' + l.debut + '&to=' + l.fin}>Écritures FEC</a>
      <a href="https://www.impots.gouv.fr/professionnel" target="_blank" rel="noreferrer">Impôts pro</a>
    </div>
  </>
}

type Props = { month: string; organisationId: string; company: string; address: string; siret: string; ledger: Livre; payroll: PayrollInputs | null;
  priorSettings: {month:string;settings:PaySettings}|null;
  work: {revision: number; draft: Draft} | null; initialTab: Tab; prepared: boolean }
export function Gestion({ month, organisationId, company, address, siret, ledger, work, payroll, initialTab, prepared, priorSettings }: Props) {
  const [settings, configure] = useState(false)
  const [picking,pick] = useState(prepared && initialTab==='paie' && month!=='2000-01' && !work?.draft.pay.length && !payroll?.people.some(p=>p.hours))
  const [resume,setResume] = useState<{person:Draft['pay'][number];source?:Issued}>()
  const [tab, select] = useState(initialTab)
  const [saved, update] = useState(work)
  const [edit, open] = useState<Edit | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const [notice, notify] = useState('')
  const title = monthLabel(month)
  const monthHref = (n: number) => gestionPath + '?mois=' + shiftMonth(month,n) + '&vue=' + tab
  function editor(next: Edit | null) { if (!busy) { fail(''); notify(''); open(next) } }
  async function save(draft: Draft) {
    if (busy || !saved) return
    fail(''); setBusy(true)
    try {
      const answer = await saveMonth({organisationId, month, revision:saved.revision, draft})
      if (!answer.revision) { fail(answer.error ?? 'Enregistrement indisponible.'); return }
      update({draft, revision:answer.revision})
      if (edit?.type==='pay' && (edit.copy || edit.proposal)) {
        const person = draft.pay.find(p=>edit.copy ? p.id===edit.copy.person.id : p.person===edit.person)
        if (person) setResume({person,source:edit.copy?.source})
      }
      open(null); configure(false); notify('Dossier enregistré.')
    } catch { fail('Enregistrement non confirmé. Vérifie ta connexion et réessaie.') }
    finally { setBusy(false) }
  }
  const d = saved?.draft
  const expenses = d?.expenses ?? []
  const pending = expenses.filter(x => !x.reimbursed)
  const tasks = d?.tasks.slice().sort((a,b) => Number(a.done)-Number(b.done) || a.due.localeCompare(b.due)) ?? []
  const candidates = payroll?.people.filter(p => p.hours && !d?.pay.some(r => r.person === p.id ||
    (!r.person && r.name.trim().toLowerCase() === p.name.trim().toLowerCase()))) ?? []
  const missing = ledger.justificatifsManquants?.length
  const guidance = tab === 'paie' ? (!payroll ? 'Pointages indisponibles. Reprends un bulletin ou saisis le salaire à la main.' : d?.pay.length ? 'Pour terminer une fiche, choisis le salarié. Pour corriger une fiche émise, ouvre-la et crée un rectificatif.' : 'Reprends une fiche ou ajoute un salarié. Je prépare la paie à partir de tes données.')
    : tab === 'frais' ? (expenses.some(e => !e.receipt) ? 'Il reste des justificatifs à récupérer avant de rembourser les frais.' : 'Ajoute les dépenses avancées puis marque les remboursements effectués.')
    : tab === 'echeances' ? (tasks.find(t => !t.done) ? 'Prochaine échéance : ' + tasks.find(t => !t.done)!.label + '.' : 'Note ici les échéances indiquées sur tes espaces Urssaf et impôts.')
    : missing ? (missing === 1 ? 'Une pièce à vérifier avant de transmettre ton livre.' : missing + ' pièces à vérifier avant de transmettre ton livre.') : ledger.alertes.length ? 'Certaines opérations restent à vérifier avant l’export.' : 'J’ai rapproché les achats et les dépenses de chantier. Le livre est prêt à relire.'
  return <main className={screen.root} aria-labelledby="gestion-title"><div className={screen.page}>
    <header className={screen.header}><div><h1 id="gestion-title" className={screen.title}>Comptabilité et paie</h1><a className={screen.kicker} href="/entreprise">Entreprise</a></div></header>
    <div className={s.content}>
      <nav className={s.period} aria-label="Période">
        {month === '2000-01' ? <span/> : <a href={monthHref(-1)} aria-label="Mois précédent"><ChevronLeft size={18}/></a>}
        <label>{title}<input type="month" min="2000-01" max="2099-12" aria-label="Choisir le mois" value={month} onChange={e => { if (e.target.value && e.target.validity.valid) location.assign(gestionPath + '?mois=' + e.target.value + '&vue=' + tab) }} /></label>
        {month === '2099-12' ? <span/> : <a href={monthHref(1)} aria-label="Mois suivant"><ChevronRight size={18}/></a>}
      </nav>
      <nav className={s.tabs} aria-label="Dossier mensuel">{(Object.keys(tabs) as Tab[]).map(t => <button key={t} aria-pressed={t === tab} onClick={() => { select(t);notify('');history.replaceState(null,'',gestionPath + '?mois=' + month + '&vue=' + t) }}>{tabs[t]}</button>)}</nav>
      {prepared && tab === initialTab && (tab !== 'paie' || !candidates.length) && (d || tab === 'bilan') && <p className={s.note}><b>Sarah</b> · {guidance}</p>}
      {notice && <span role="status" className={s.status}>{notice}</span>}
      {tab === 'bilan' && <><Journal ledger={ledger} /><Cloture ledger={ledger} draft={d ?? null} company={company}/></>}
      {tab !== 'bilan' && !d && <p className={s.note} role="alert">Dossier indisponible. <a href={monthHref(0)}>Réessayer</a></p>}
      {tab === 'paie' && <>
        {d && <div className={s.intro}>
          <div><h2>Fiches de paie</h2>{d.paySettings && <p>{d.paySettings.agreement} · APE {d.paySettings.ape}</p>}</div>
          <div className={s.actions}>
            {month!=='2000-01' && <Button onClick={()=>pick(true)}>Reprendre un bulletin</Button>}
            <Button variant="secondary" onClick={() => editor({type:'pay'})}><Plus size={17}/>Ajouter un salarié</Button>
          </div>
          <Button variant="text" onClick={()=>{fail('');configure(true)}}>Réglages de paie</Button>
        </div>}
        {d && candidates.length>0 && <SarahPaie month={month} organisationId={organisationId} candidates={candidates} prepared={prepared && initialTab==='paie'}
          review={(person,proposal)=>editor({type:'pay',person,proposal})}/>}
        <Bulletins month={month} organisationId={organisationId} company={company} address={address} siret={siret}
          resume={resume} clearResume={()=>setResume(undefined)}
          pay={d?.pay ?? []} settings={d?.paySettings} revision={saved?.revision ?? 0} />
        {d && <>
        {!!d.pay.length && <ListGroup title="Heures et salaires" description={'Brut préparatoire, hors compléments des bulletins · ' + money(d.pay.reduce((sum,p) => sum + gross(p),0))}>
          {d.pay.map(p => <ListRow key={p.id} title={p.name} description={decimal(p.base) + ' h de base · ' + decimal(p.overtime + p.extra) + ' h majorées'} trailing={money(gross(p))} onClick={() => editor({type:'pay',row:p})} />)}
        </ListGroup>}
        {!payroll && <p className={s.note}>Pointages indisponibles. La saisie manuelle reste ouverte.</p>}
        {!!payroll?.unassigned && <p className={s.note}>{decimal(payroll.unassigned)} h sans rattachement individuel. Vérifie les pointages.</p>}
        {!!d.pay.length && <div className={s.actions}><Button variant="secondary" onClick={() => download('Paie-' + month + '.csv', payrollCsv(month,d.pay))}><ArrowDownToLine size={17}/>Variables de paie</Button></div>}
        </>}
        <ListGroup title="Déclaration sociale" description="Atelier ne transmet pas la DSN. Si tu utilises le TESE, évite d’établir le même bulletin deux fois. Vérifie les règles de ta caisse de congés BTP.">
          <ListRow title="Accéder au TESE" href="https://www.letese.urssaf.fr/" trailing="Urssaf" />
        </ListGroup>
      </>}
      {d && tab === 'frais' && <>
        <div className={s.intro}><div><h2>{money(pending.reduce((sum,r) => sum + r.cents,0))} à rembourser</h2><p>Les avances restent à part du livre pour éviter les doublons.</p></div><Button onClick={() => editor({type:'expense'})}><Plus size={17}/>Ajouter un frais</Button></div>
        <ListGroup title="Notes de frais">{expenses.length ? expenses.map(r => <ListRow key={r.id} title={r.label} description={[r.payer,date(r.date),r.reimbursed ? 'Remboursé' : 'À rembourser', !r.receipt && 'Justificatif manquant'].filter(Boolean).join(' · ')} trailing={money(r.cents)} onClick={() => editor({type:'expense',row:r})}/>) : <ListRow title="Aucune avance ce mois-ci" />}</ListGroup>
        {!!expenses.length && <div className={s.actions}><Button variant="secondary" onClick={() => download('Frais-' + month + '.csv',expensesCsv(expenses))}>Exporter les frais</Button></div>}
      </>}
      {d && tab === 'echeances' && <>
        <div className={s.intro}><div><h2>Échéances du dossier</h2><p>Reprends les dates de tes avis, même si elles tombent le mois suivant.</p></div><Button onClick={() => editor({type:'task'})}><Plus size={17}/>Ajouter une date</Button></div>
        {!!tasks.length && <ListGroup title="À suivre">{tasks.map(r => <ListRow key={r.id} title={r.label} description={date(r.due)} trailing={r.done ? 'Fait' : 'À faire'} onClick={() => editor({type:'task',row:r})}/>)}</ListGroup>}
        {tasks.some(t => !t.done) && <div className={s.actions}><Button variant="secondary" onClick={() => download('Échéances-' + month + '.ics',reminders(tasks))}>Ajouter au calendrier</Button></div>}
        <ListGroup title="Dates à renseigner">{['Déclaration de TVA','Cotisations Urssaf','Paie et DSN','Caisse de congés BTP','Cotisation foncière des entreprises'].filter(label => !tasks.some(t => t.label === label)).map(label => <ListRow key={label} title={label} onClick={() => editor({type:'task',label})} trailing={<Plus size={17}/>} />)}</ListGroup>
      </>}
    </div>
    {picking && d && <ReprisePaie month={month} organisationId={organisationId} pay={d.pay} close={()=>pick(false)}
      add={()=>{pick(false);editor({type:'pay'})}} onPick={source=>{
      pick(false)
      editor({type:'pay',copy:{person:copiedPay(source.bulletin.pay,crypto.randomUUID()),source}})
    }}/>}
    {settings && d && <ReglagesPaie company={company} current={d.paySettings} previous={priorSettings} error={error} busy={busy}
      close={()=>configure(false)} save={paySettings=>save({...d,paySettings})}/>}
    {edit && d && <Editor edit={edit} draft={d} payroll={payroll} ledger={ledger} month={month} title={title} company={company} save={save} close={() => editor(null)} error={error} busy={busy} />}
  </div></main>
}
