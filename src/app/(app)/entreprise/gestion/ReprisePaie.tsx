import { useEffect, useId, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { ListGroup, ListRow } from '@/components/ui/ListGroup'
import { Sheet } from '@/components/ui/Sheet'
import { period, type Pay } from '@/lib/gestion/dossier'
import { monthLabel, shiftMonth } from '@/lib/gestion/periode'
import { activeBulletins } from '@/lib/gestion/preparation'
import { listBulletins, type Issued } from './bulletins'
import s from './Gestion.module.css'
import r from './ReprisePaie.module.css'

type Props = { month: string; organisationId: string; onPick: (item: Issued) => void; close: () => void } & (
  { pay: Pay[]; target?: never; add: () => void } | { target: Pay; pay?: never; add?: never }
)
type PickerProps = Omit<Props, 'close'>
type SourceResult = { items: Issued[] } | { error: string }
const firstMonth = '2000-01'
const comparableName = (name: string) => name.trim().replace(/\s+/g, ' ').toLocaleLowerCase('fr-FR').normalize()

export function ReprisePaie({ close, ...props }: Props) {
  return <Sheet open title={props.target ? 'Reprendre le contrat' : 'Reprendre un bulletin'} cancelLabel="Fermer" onOpenChange={open => { if (!open) close() }}>
    <SourcePicker key={`${props.organisationId}:${props.month}`} {...props} />
  </Sheet>
}

function SourcePicker({ month, organisationId, pay, target, onPick, add }: PickerProps) {
  const latest = shiftMonth(month, -1)
  const hasPriorPeriod = latest >= firstMonth
  const [sourceMonth, setSourceMonth] = useState(hasPriorPeriod ? latest : '')
  const hint = useId()
  const valid = hasPriorPeriod && sourceMonth <= latest && period.safeParse(sourceMonth).success

  return <div className={`${s.form} ${r.picker}`}>
    <p>{target ? `Contrat de ${target.name} · Les heures préparées restent inchangées.` : `Sarah prépare une copie pour ${monthLabel(month)}. La fiche d’origine ne change pas.`}</p>
    <label className={r.month}>Mois source
      <input type="month" min={firstMonth} max={latest} placeholder="AAAA-MM" value={sourceMonth}
        disabled={!hasPriorPeriod} aria-invalid={hasPriorPeriod && sourceMonth && !valid ? true : undefined}
        aria-describedby={valid ? undefined : hint} onChange={event => setSourceMonth(event.target.value)} />
    </label>
    {valid
      ? <SourceBulletins key={sourceMonth} month={sourceMonth} organisationId={organisationId} pay={pay} target={target} onPick={onPick} />
      : <p id={hint} role="status">{hasPriorPeriod ? 'Choisis un mois antérieur au mois de paie.' : 'Aucun mois antérieur disponible.'}</p>}
    {add && <Button variant="secondary" onClick={add}>Ajouter un salarié</Button>}
  </div>
}

function SourceBulletins({ month, organisationId, pay, target, onPick }: PickerProps) {
  const [result, setResult] = useState<SourceResult>()
  const [attempt, retry] = useState(0)

  useEffect(() => {
    let live = true
    listBulletins({ organisationId, month }).then(answer => {
      if (!live) return
      setResult(answer.ok ? {
        items: activeBulletins(answer.items).filter(({bulletin}) => {
          if (bulletin.details.events?.ending) return false
          if (!target) return true
          if (target.person) return target.person===bulletin.pay.person
          return !bulletin.pay.person && comparableName(target.name)===comparableName(bulletin.pay.name)
        }),
      } : answer)
    }, () => {
      if (live) setResult({ error: 'Lecture des bulletins impossible. Vérifie ta connexion.' })
    })
    return () => { live = false }
  }, [organisationId, month, target, attempt])

  if (!result) return <p role="status">Chargement des bulletins</p>
  if ('error' in result) return <div className={r.error}>
    <p role="alert">{result.error}</p>
    <Button variant="text" onClick={() => { setResult(undefined); retry(n => n + 1) }}>Réessayer</Button>
  </div>
  if (!result.items.length) return <p role="status">Aucun bulletin à reprendre pour ce mois. Choisis un autre mois.</p>

  const people = new Set<string>()
  const names = new Set<string>()
  for (const row of pay ?? []) {
    if (row.person) people.add(row.person)
    names.add(comparableName(row.name))
  }

  return <ListGroup title="Choisir un bulletin" className={r.results}>
    {result.items.map(item => {
      const { name, person } = item.bulletin.pay
      const description = `Matricule ${item.bulletin.details.employeeCode}${item.version > 1 ? ` · Version ${item.version}` : ''}${person ? '' : ' · Saisie manuelle'}`
      const conflict = person && people.has(person) ? 'Déjà dans la préparation du mois'
        : names.has(comparableName(name)) ? 'Même nom déjà saisi ce mois-ci' : ''
      return conflict
        ? <ListRow key={item.id} title={name} description={`${description} · ${conflict}`} />
        : <ListRow key={item.id} title={name} description={description}
          trailing={<ChevronRight size={18} aria-hidden="true"/>} onClick={() => onPick(item)} />
    })}
  </ListGroup>
}
