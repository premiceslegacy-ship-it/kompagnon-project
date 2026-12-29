import { useEffect, useState } from 'react'
import { ArrowDownToLine, FileText } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { ListGroup, ListRow } from '@/components/ui/ListGroup'
import { Sheet } from '@/components/ui/Sheet'
import { money, type Pay } from '@/lib/gestion/dossier'
import { listBulletins, type Issued } from './bulletins'
import { downloadBulletin } from './bulletin-pdf'
import { BulletinForm } from './BulletinForm'
import type { PaySettings } from '@/lib/gestion/dossier'
import { activeBulletins } from '@/lib/gestion/preparation'
import s from './Gestion.module.css'

type Props = { month:string; organisationId:string; pay:Pay[]; revision:number; company:string; address:string; siret:string; settings?:PaySettings
  resume?:{person:Pay;source?:Issued}; clearResume:()=>void }
type Selection = { person:Pay; previous?:Issued } | { issued:Issued }
const offline = 'Lecture des bulletins impossible. Vérifie ta connexion.'

export function Bulletins({ pay, resume, clearResume, ...context }: Props) {
  const { month, organisationId } = context
  const [items, setItems] = useState<Issued[]>()
  const [failure, setFailure] = useState('')
  const [attempt, retry] = useState(0)
  const [selection, choose] = useState<Selection>()
  const [downloading, setDownloading] = useState('')
  const [error, fail] = useState('')
  useEffect(() => {
    let live = true
    listBulletins({ organisationId, month }).then(result => {
      if (!live) return
      if (result.ok) setItems(result.items)
      else setFailure(result.error)
    }, () => { if (live) setFailure(offline) })
    return () => { live = false }
  }, [organisationId, month, attempt])

  async function download(item: Issued) {
    if (downloading) return
    fail(''); setDownloading(item.id)
    try {
      const answer = await downloadBulletin({organisationId,month,id:item.id})
      if (!answer.ok) return fail(answer.error)
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob([answer.bytes], {type:'application/pdf'}))
      a.download = `Bulletin-${month}-${item.chainId.slice(0,8)}-v${item.version}.pdf`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href),60000)
    } catch { fail('Le PDF n’a pas pu être téléchargé. Le bulletin reste enregistré.') }
    finally { setDownloading('') }
  }
  if (failure) return <div className={s.note} role="alert">{failure} <Button variant="text" onClick={() => { setFailure(''); retry(attempt+1) }}>Réessayer</Button></div>
  if (!items) return <p className={s.status} role="status">Lecture des bulletins…</p>
  const active = activeBulletins(items)
  const match = (person:Pay, i:Issued) => i.bulletin.pay.id === person.id || Boolean(person.person && i.bulletin.pay.person === person.person)
  const pending = pay.filter(p => !active.some(i => match(p,i)))
  const sums = active.reduce((t,i)=>{
    t.net += i.bulletin.totals.net
    t.tax += i.bulletin.totals.withheld
    t.cost += i.bulletin.totals.cost
    return t
  },{net:0,tax:0,cost:0})
  const issued = selection && 'issued' in selection ? selection.issued : undefined
  const correction = issued && pay.find(p => match(p,issued))
  const history = issued ? items.filter(i => i.chainId===issued.chainId && i.version < issued.version) : []
  const manual = issued && !issued.bulletin.pay.person && !correction
    ? pending.filter(p => !p.person && p.name === issued.bulletin.pay.name) : []
  function showIssued(item:Issued) { fail(''); choose({issued:item}) }
  return <>
    {!!pending.length && <ListGroup title="Établir le bulletin" description="Choisis un salarié. Garde ton calcul de paie vérifié à portée de main.">
      {pending.map(p => <ListRow key={p.id} title={p.name} leading={<FileText size={19}/>} trailing="Établir" onClick={() => choose({person:p})} />)}
    </ListGroup>}
    {!!active.length && <details className={s.detail}>
      <summary>Net à verser · {money(sums.net)}</summary>
      <p>Impôt retenu : {money(sums.tax)}. Total employeur : {money(sums.cost)}.</p>
      <p>Dernière version de chaque bulletin émis. Ces sommes ne prouvent pas le paiement.</p>
    </details>}
    {!!active.length && <ListGroup title="Bulletins émis">
      {active.map(i => <ListRow key={i.id} title={i.bulletin.pay.name} description={`${i.bulletin.details.employeeCode} · Version ${i.version}`} trailing={money(i.bulletin.totals.net)} onClick={() => showIssued(i)} />)}
    </ListGroup>}
    {resume && <BulletinForm {...context} person={resume.person} copied={resume.source} close={clearResume}
      onIssued={i=>{clearResume();setItems([i,...items]);showIssued(i)}}/>}
    {selection && 'person' in selection && <BulletinForm {...context} {...selection} close={() => choose(undefined)}
      onIssued={i => { setItems([i,...items]); showIssued(i) }} />}
    {issued && <Sheet open cancelLabel="Fermer" title="Bulletin émis" dismissible={!downloading} onOpenChange={v => { if (!v) choose(undefined) }}>
      <div className={s.form}>
        <p>{issued.bulletin.pay.name} · Matricule {issued.bulletin.details.employeeCode} · Version {issued.version}</p>
        <div className={s.total}><span>Net à payer</span><strong>{money(issued.bulletin.totals.net)}</strong></div>
        <Button onClick={() => download(issued)} disabled={!!downloading} loading={downloading===issued.id}><ArrowDownToLine size={17}/>Télécharger le PDF</Button>
        <p>Conserve un double pendant au moins 5 ans. Remets le bulletin au salarié et traite la DSN séparément.</p>
        {issued.bulletin.details.events?.interruption && <p className={s.note}>Vérifie le signalement de l’arrêt, l’attestation de salaire et les indemnités reçues. Aucun envoi à la caisse depuis Atelier.</p>}
        {issued.bulletin.details.events?.ending && <div className={s.note}>
          <b>À remettre au départ</b>
          <p>Certificat de travail, reçu pour solde de tout compte et document d’assurance chômage. Vérifie le signalement de fin de contrat et la transmission à France Travail.</p>
          {issued.bulletin.details.profile.fund==='cibtp' && <p>Ajoute le certificat de congés CIBTP.</p>}
          <a target="_blank" rel="noreferrer" href="https://www.service-public.gouv.fr/particuliers/vosdroits/F21789">Vérifier les documents</a>
        </div>}
        {correction ? <Button variant="secondary" disabled={!!downloading} onClick={() => choose({person:correction,previous:issued})}>Établir un rectificatif</Button>
          : manual.length === 1 ? <Button variant="secondary" disabled={!!downloading} onClick={() => choose({person:manual[0],previous:issued})}>Corriger avec les heures de {manual[0].name}</Button>
          : <p>Pour corriger ce bulletin, rétablis d’abord les heures du salarié.</p>}
        {!!history.length && <ListGroup title="Versions précédentes">{history.map(i => <ListRow key={i.id} title={`Version ${i.version} · PDF`} pending={downloading===i.id} disabled={!!downloading} trailing={money(i.bulletin.totals.net)} onClick={() => download(i)} />)}</ListGroup>}
        {error && <p role="alert">{error}</p>}
      </div>
    </Sheet>}
  </>
}
