import { useState } from 'react'
import { decimal, hundredths, money, type Pay } from '@/lib/gestion/dossier'
import { endPremium, eventsSchema, verifyEvents, type PayEvents } from '@/lib/gestion/evenements-paie'
import type { ProfilPaie } from '@/lib/gestion/profil-paie'
import s from './Gestion.module.css'
import b from './Bulletin.module.css'

export const withStop = (scope:string)=>scope==='stop' || scope==='both'
export const withExit = (scope:string)=>scope==='exit' || scope==='both'
export function initialScope(events?:PayEvents) {
  return events?.interruption ? events.ending ? 'both' : 'stop' : events?.ending ? 'exit' : 'ordinary'
}

export function readEvents(data:FormData,scope:string,profile:ProfilPaie,pay:Pay):{events?:PayEvents;error?:string} {
  if (scope==='ordinary') return {}
  const text = (name:string)=>String(data.get(name) ?? '')
  const amount = (name:string)=>hundredths(text(name))
  const mode = text('premiumMode')
  const parsed = eventsSchema.safeParse({
    interruption:withStop(scope) ? {
      start:text('stopStart'),end:text('stopEnd'),supplement:amount('supplement'),
      payment:text('benefitRoute'),benefits:amount('benefits'),checked:data.has('checkStop'),
    } : undefined,
    ending:withExit(scope) ? {
      premium:profile.contract==='CDD' ? { mode,
        ...(mode==='none' ? {} : {base:amount('premiumBase')}),
        ...(mode==='agreement' ? {counterpart:data.has('counterpart')} : {}),
        ...(mode==='higher' ? {value:amount('premiumValue')} : {}),
      } : undefined,
      notice:amount('notice'),unusedLeave:amount('unusedLeave'),severance:amount('severance'),
      outsideGross:amount('outsideGross'),checked:data.has('checkExit'),
    } : undefined,
  })
  if (!parsed.success) return {error:'Vérifie les dates, les montants et les confirmations. Si la prime est due, sa base doit être positive.'}
  const error = verifyEvents(parsed.data,profile,pay,text('start'),text('end'))
  return error ? {error} : {events:parsed.data}
}

function Euros({label,name,initial=0}:{label:string;name:string;initial?:number}) {
  return <label>{label} (€)<input name={name} inputMode="decimal" required pattern="[0-9]{1,7}([.,][0-9]{1,2})?" defaultValue={decimal(initial)}/></label>
}
function Interruption({pay,old,from,to}:{pay:Pay;old?:PayEvents['interruption'];from:string;to:string}) {
  const [route,select] = useState<string>(old?.payment ?? '')
  return <fieldset className={b.event}>
    <legend>Arrêt de travail</legend>
    <p>{decimal(pay.absence)} h d’absence · {money(pay.deduction)} déjà déduits. Indique uniquement les jours de cette paie, sans motif médical.</p>
    <div className={b.pair}>
      <label>Premier jour<input name="stopStart" type="date" min={from} max={to} required defaultValue={old?.start}/></label>
      <label>Dernier jour inclus<input name="stopEnd" type="date" min={from} max={to} required defaultValue={old?.end}/></label>
    </div>
    <label>Qui reçoit les indemnités journalières ?<select name="benefitRoute" required value={route} onChange={e=>select(e.target.value)}>
      <option value="" disabled>Choisir</option><option value="direct">Le salarié, directement</option><option value="subrogation">L’entreprise, par subrogation</option><option value="none">Aucune sur cette paie</option>
    </select></label>
    {route==='direct' && <p>La caisse paie le salarié. Ne rajoute pas les indemnités au net.</p>}
    {route==='subrogation' && <Euros name="benefits" label="IJSS nettes avant impôt à reverser" initial={old?.benefits}/>}
    <Euros name="supplement" label="Complément brut de l’employeur" initial={old?.supplement}/>
    <p>Seulement la part à ajouter au brut, hors IJSS. Vérifie le maintien de salaire et la carence avec ta convention.</p>
    <label className={s.checkbox}><input type="checkbox" required name="checkStop"/>J’ai vérifié le décompte, le net social et le traitement fiscal des indemnités.</label>
    <a target="_blank" rel="noreferrer" href="https://www.ameli.fr/entreprise/vos-salaries/arret-de-travail/attestation-salaire">Attestation de salaire · Assurance Maladie</a>
  </fieldset>
}
function PremiumFields({old}:{old?:NonNullable<PayEvents['ending']>['premium']}) {
  const [mode,select] = useState<string>(old?.mode ?? '')
  const [base,setBase] = useState(old && old.mode!=='none' ? decimal(old.base) : '')
  const cents = hundredths(base)
  return <>
    <label>Prime de fin de CDD<select name="premiumMode" value={mode} onChange={e=>select(e.target.value)} required>
      <option disabled value="">Choisir selon le contrat</option><option value="standard">10 % du brut de référence</option>
      <option value="agreement">6 % sous conditions</option><option value="higher">Montant plus favorable</option><option value="none">Non due · exception vérifiée</option>
    </select></label>
    {mode==='agreement' && <label className={s.checkbox}><input type="checkbox" name="counterpart" required/>L’accord prévoit 6 % et les contreparties de formation sont proposées.</label>}
    {mode && mode!=='none' && <label>Brut de référence de tout le CDD (€)<input name="premiumBase" inputMode="decimal" required pattern="[0-9]{1,7}([.,][0-9]{1,2})?" value={base} onChange={e=>setBase(e.target.value)}/></label>}
    {mode==='higher' && <Euros name="premiumValue" label="Prime brute validée" initial={old?.mode==='higher'?old.value:0}/>}
    {(mode==='standard' || mode==='agreement') && cents>0 && <output>Prime à ajouter au brut : {money(endPremium({mode,base:cents,counterpart:true}))}</output>}
    <a target="_blank" rel="noreferrer" href="https://www.service-public.gouv.fr/particuliers/vosdroits/F40">Quand la prime est-elle due ?</a>
  </>
}
function Ending({profile,old}:{profile:ProfilPaie;old?:PayEvents['ending']}) {
  return <fieldset className={b.event}>
    <legend>Fin de {profile.contract}</legend>
    <p>Pour chaque ligne, laisse 0 si rien n’est dû. N’ajoute pas une somme déjà comprise dans la préparation.</p>
    {profile.contract==='CDD' && <PremiumFields old={old?.premium}/>}
    {profile.fund==='cibtp' ? <p>Congés gérés par la caisse : remets le certificat de congés au salarié.</p>
      : <><Euros name="unusedLeave" label="Indemnité de congés non pris" initial={old?.unusedLeave}/><p>Vérifie le solde de droits et le montant le plus favorable entre maintien de salaire et dixième.</p></>}
    <Euros name="notice" label="Indemnité de préavis" initial={old?.notice}/>
    <div className={b.pair}><Euros name="severance" label="Rupture · dans le brut" initial={old?.severance}/><Euros name="outsideGross" label="Rupture · hors brut" initial={old?.outsideGross}/></div>
    <p>Utilise la ventilation validée. La part hors brut s’ajoute au net avant impôt. Les assiettes de CSG, l’impôt et les contributions patronales se vérifient séparément.</p>
    <label className={s.checkbox}><input type="checkbox" name="checkExit" required/>J’ai vérifié les droits, la période, le préavis, les congés et les régimes social et fiscal.</label>
    <a target="_blank" rel="noreferrer" href="https://www.service-public.gouv.fr/particuliers/vosdroits/F21789">Documents à remettre au départ</a>
  </fieldset>
}
export function EvenementsPaie({scope,profile,pay,old,from,to}:{scope:string;profile:ProfilPaie;pay:Pay;old?:PayEvents;from:string;to:string}) {
  return <>
    {withStop(scope) && <Interruption pay={pay} old={old?.interruption} from={from} to={to}/>}
    {withExit(scope) && <Ending profile={profile} old={old?.ending}/>}
  </>
}
