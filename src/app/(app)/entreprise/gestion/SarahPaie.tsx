import { ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { ListGroup, ListRow } from '@/components/ui/ListGroup'
import { decimal, money, type Person } from '@/lib/gestion/dossier'
import { prepareHours, type PriorBase } from '@/lib/gestion/preparation'
import { shiftMonth } from '@/lib/gestion/periode'
import { listPayBases } from './bulletins'
import s from './Gestion.module.css'

type Props = { candidates:Person[]; month:string; organisationId:string; prepared:boolean;
  review:(person:string,proposal?:ReturnType<typeof prepareHours>)=>void }
export function SarahPaie({candidates,month,organisationId,prepared,review}:Props) {
  const [requested,request] = useState(prepared)
  const [prior,setPrior] = useState<PriorBase[]|undefined>(month==='2000-01' ? [] : undefined)
  const [error,setError] = useState('')
  useEffect(()=>{
    if (!requested || month==='2000-01') return
    let live = true
    listPayBases({organisationId,month:shiftMonth(month,-1)}).then(result=>{
      if (!live) return
      if (!result.ok) return setError(result.error)
      setPrior(result.items)
    },()=>{ if (live) setError('Le mois précédent est indisponible. Tu peux saisir les heures à la main.') })
    return ()=>{live=false}
  },[requested,month,organisationId])
  if (requested && !error && !prior) return <p role="status">Sarah rapproche les pointages et la dernière paie…</p>
  const bases = requested && !error ? prior : undefined
  return <>
    {!requested && <Button variant="secondary" onClick={()=>request(true)}>Préparer les salaires avec Sarah</Button>}
    {error && <p role="alert" className={s.note}>{error} <Button variant="text" onClick={()=>{request(false);setError('')}}>Retour</Button></p>}
    <ListGroup title={bases ? 'À vérifier avec Sarah' : 'Heures du chantier'} description={bases
      ? 'Je compare les pointages au dernier bulletin. Rien n’est enregistré sans ton accord.' : 'Vérifie le contrat avant de reprendre les heures pointées.'}>
      {candidates.map(person=>{
        const proposal = bases && prepareHours(person,bases)
        const text = !proposal ? `${person.days} j` : proposal.ambiguous ? 'Plusieurs contrats : renseigne le taux.'
          : proposal.rate && proposal.base !== undefined ? `Dernière base : ${decimal(proposal.base)} h à ${money(proposal.rate)}/h` : 'Base et salaire à confirmer'
        return <ListRow key={person.id} title={person.name} description={`${decimal(person.hours)} h pointées · ${text}`} trailing={<ChevronRight size={17} aria-hidden="true"/>} onClick={()=>review(person.id,proposal)}/>
      })}
    </ListGroup>
  </>
}
