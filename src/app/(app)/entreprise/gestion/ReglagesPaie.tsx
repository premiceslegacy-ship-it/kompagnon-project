import { useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/Button'
import { Sheet } from '@/components/ui/Sheet'
import { paySettingsSchema, type PaySettings } from '@/lib/gestion/dossier'
import { monthLabel } from '@/lib/gestion/periode'
import s from './Gestion.module.css'
import b from './Bulletin.module.css'

type Props = { company:string; current?:PaySettings; previous:{month:string;settings:PaySettings}|null;
  save:(v:PaySettings)=>Promise<void>; close:()=>void; busy:boolean; error:string }
export function ReglagesPaie({company,current,previous,save,close,busy,error}:Props) {
  const [message,setMessage] = useState('')
  const seed = current ?? previous?.settings
  const accident = current?.accidentRate
  function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    const data = new FormData(e.currentTarget)
    const text = (key:string)=>String(data.get(key) ?? '').trim()
    const rate = text('accident').replace(',','.')
    const result = paySettingsSchema.safeParse({
      ape:text('ape').replace('.',''), agreement:text('agreement'), fund:text('fund'), regime:text('regime'),
      day:Number(text('day')), nextMonth:text('timing')==='following', accidentRate:rate ? Math.round(Number(rate)*1000) : null,
    })
    if (!result.success) return setMessage('Vérifie le code APE, la convention, le jour de paiement et le taux AT/MP.')
    void save(result.data)
  }
  return <Sheet title="Réglages de paie" open onOpenChange={v=>{if (!v) close()}} dismissible={!busy} cancelLabel="Fermer">
    <form className={s.form} autoComplete="off" onSubmit={submit} onChange={()=>setMessage('')}>
      <h3 className={b.step}>{company}</h3>
      <p>{!current && previous ? `Réglages repris du mois précédent (${monthLabel(previous.month)}). Renseigne le taux AT/MP en vigueur.` : 'Ces valeurs préremplissent les nouveaux bulletins du mois. Tu peux les adapter à chaque contrat.'}</p>
      <label>Convention ou référence légale<input name="agreement" required maxLength={120} defaultValue={seed?.agreement}/></label>
      <div className={b.pair}>
        <label>Code APE<input name="ape" required maxLength={6} defaultValue={seed?.ape}/></label>
        <label>AT/MP notifié (%)<input name="accident" inputMode="decimal" pattern="[0-9]{1,3}([.,][0-9]{1,3})?" placeholder="Facultatif" defaultValue={accident ? String(accident/1000).replace('.',',') : ''}/></label>
      </div>
      <label>Congés payés par<select name="fund" required defaultValue={seed?.fund ?? ''}><option disabled value="">Choisir</option><option value="entreprise">L’entreprise</option><option value="cibtp">La caisse CIBTP</option></select></label>
      <label>Assurance maladie<select name="regime" required defaultValue={seed?.regime ?? ''}><option disabled value="">Choisir</option><option value="general">Régime général</option><option value="local">Alsace-Moselle</option></select></label>
      <div className={b.pair}>
        <label>Jour de paie<input name="day" type="number" min="1" max="31" required defaultValue={seed?.day}/></label>
        <label>Paiement<select name="timing" required defaultValue={seed?.nextMonth?'following':'current'}><option value="current">Ce mois</option><option value="following">Mois suivant</option></select></label>
      </div>
      <p>Le 31 correspond au dernier jour du mois. Vérifie la date réelle avant émission.</p>
      {(message || error) && <p role="alert">{message || error}</p>}
      <Button type="submit" loading={busy} disabled={busy}>Appliquer à ce mois</Button>
    </form>
  </Sheet>
}
