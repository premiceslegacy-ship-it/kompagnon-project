import { Button } from '@/components/ui/Button'
import { decimal, hundredths } from '@/lib/gestion/dossier'
import type { Details } from '@/lib/gestion/bulletin'
import b from './Bulletin.module.css'

export type Supplement = { id:string; kind:'gross'|'plus'|'minus'; label:string; amount:string }
export function initialRows(old?:Details):Supplement[] {
  return [
    ...(old?.earnings ?? []).map(({label,cents},i)=>({id:'g'+i,kind:'gross' as const,label,amount:decimal(cents)})),
    ...(old?.adjustments ?? []).map(({label,cents,kind},i)=>({id:'n'+i,kind,label,amount:decimal(cents)})),
  ]
}
export function toDetails(rows:Supplement[]) {
  const earnings:NonNullable<Details['earnings']> = []
  const adjustments:NonNullable<Details['adjustments']> = []
  for (const {kind,label,amount} of rows) {
    const cents = hundredths(amount)
    if (kind === 'gross') earnings.push({label,cents})
    else adjustments.push({label,cents,kind})
  }
  return { earnings,adjustments }
}
export function Complements({rows,change}:{rows:Supplement[];change:(rows:Supplement[])=>void}) {
  function update(id:string,patch:Partial<Supplement>) { change(rows.map(row=>row.id === id ? {...row,...patch} : row)) }
  return <>
    {rows.map((row,i)=><fieldset className={b.charge} key={row.id}>
      <legend>Complément {i+1}</legend>
      <label>Traitement<select value={row.kind} onChange={e=>update(row.id,{kind:e.target.value as Supplement['kind']})}>
        <option value="gross">Prime soumise à cotisations</option><option value="plus">Versement hors brut</option><option value="minus">Retenue hors brut</option>
      </select></label>
      <div className={b.pair}>
        <label>Libellé<input required maxLength={120} value={row.label} onChange={e=>update(row.id,{label:e.target.value})}/></label>
        <label>Montant (€)<input required inputMode="decimal" pattern="[0-9]{1,7}([.,][0-9]{1,2})?" value={row.amount} onChange={e=>update(row.id,{amount:e.target.value})}/></label>
      </div>
      <Button variant="text" type="button" onClick={()=>change(rows.filter(item=>item.id!==row.id))}>Retirer ce complément</Button>
    </fieldset>)}
    {rows.length<24 && <Button variant="secondary" type="button" onClick={()=>change([...rows,{id:crypto.randomUUID(),kind:'gross',label:'',amount:''}])}>Ajouter une prime, un versement ou une retenue</Button>}
    {!!rows.length && <p>Uniquement les montants absents de la préparation. Vérifie les bases de cotisation et le traitement fiscal.</p>}
  </>
}
