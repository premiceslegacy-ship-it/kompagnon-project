'use client'

import { useId, useMemo, useState } from 'react'
import { ArrowDownToLine } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { ListGroup, ListRow } from '@/components/ui/ListGroup'
import { achatACompleter, achatTitre, controlerCloture, etatAvance, etatEcheance, genererCsvCloture, statutRecoupement } from '@/lib/gestion/cloture'
import { money, type Draft } from '@/lib/gestion/dossier'
import type { Livre } from '@/lib/gestion/livre-model'
import { gestionPath } from '@/lib/gestion/periode'
import { todayParis } from '@/lib/utils'
import s from './Cloture.module.css'

const date = (d: string) => d.split('-').reverse().join('/')

export function Cloture({ ledger, draft, company }: { ledger: Livre; draft: Draft | null; company: string }) {
  const titreId = useId()
  const [inclureSaisies, setInclureSaisies] = useState(false)
  const [detailOuvert, setDetailOuvert] = useState(false)
  const aujourdhui = todayParis()
  const controle = useMemo(() => controlerCloture(ledger, draft, aujourdhui), [ledger, draft, aujourdhui])
  const { achats, avances, echeances, recoupements, sourcesIndisponibles, alertes } = controle
  const moisHref = `${gestionPath}?mois=${ledger.mois}&vue=`
  const references = achats?.referencesRepetees
  const prochaine = echeances?.ouvertes.find(t => t.due > aujourdhui)
  const afficheDetail = Boolean(achats?.points.length || avances?.points.length || echeances?.ouvertes.length ||
    references?.length || recoupements?.length || alertes.length)

  function telecharger() {
    const csv = genererCsvCloture(controle, company, inclureSaisies)
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const lien = document.createElement('a')
    lien.href = url
    lien.download = `Cloture-${ledger.mois}.csv`
    lien.click()
    setTimeout(() => URL.revokeObjectURL(url), 1500)
  }

  return <section className={s.root} aria-labelledby={titreId}>
    <h2 id={titreId}>Préparer la clôture</h2>
    <ListGroup className={s.liste}>
      <ListRow title="Achats et justificatifs" trailing={achats ? achats.nombre : 'Indisponibles'}
        description={achats?.nombre ? `${achats.piecesManquantes} sans pièce · ${achats.piecesAVerifier} pièces à vérifier · ${achats.montantsManquants} montants non vérifiés`
          : achats ? 'Aucun achat dans le livre du mois.' : 'Factures fournisseur ou dépenses de chantier non vérifiées.'} />
      <ListRow title="Frais avancés" href={moisHref + 'frais'} trailing={<span className={s.solde}>{avances ? money(avances.centimesARembourser) : 'Indisponibles'}</span>}
        description={avances ? `${avances.aRembourser} sur ${avances.nombre} à rembourser · ${avances.sansPiece} sans pièce signalée`
          : 'Le dossier du mois n’a pas pu être lu.'} />
      <ListRow title="Échéances saisies" href={moisHref + 'echeances'} trailing={echeances ? echeances.ouvertes.length : 'Indisponibles'}
        description={echeances?.ouvertes.length
          ? [`${echeances.enRetard} en retard`, `${echeances.ceJour} aujourd’hui`, prochaine && `Prochaine : ${date(prochaine.due)}`].filter(Boolean).join(' · ')
          : echeances ? (echeances.terminees ? 'Toutes les échéances saisies sont terminées.' : 'Aucune date saisie dans ce dossier.') : 'Le dossier du mois n’a pas pu être lu.'} />
      <ListRow title="Recoupements à vérifier" trailing={recoupements === null ? (references?.length ?? 'Indisponibles') : recoupements.length + (references?.length ?? 0)}
        description={recoupements === null ? (references ? `${references.length} références répétées · comparaison des avances indisponible.`
          : 'Achats indisponibles pour la comparaison.')
          : `${recoupements.length} groupes de même date et TTC · ${references?.length ?? 0} références fournisseur répétées`} />
      <ListRow title="Signalements du livre" trailing={alertes.length}
        description={sourcesIndisponibles.length ? `Indisponibles : ${sourcesIndisponibles.join(', ')}.` : undefined} />
    </ListGroup>

    {afficheDetail && <details className={s.detail} onToggle={e => setDetailOuvert(e.currentTarget.open)}>
      <summary>Voir les points à traiter</summary>
      {detailOuvert && <>
        {!!achats?.points.length && <ListGroup title="Achats à compléter" headingLevel={3} className={s.liste}>
          {achats.points.map(a => <ListRow key={a.source + a.id} title={a.libelle || achatTitre(a)}
            description={[date(a.date), a.fournisseur, a.chantier, achatACompleter(a)].filter(Boolean).join(' · ')}
            href={a.source === 'facture_fournisseur' ? '/finances?tab=received' : '/chantiers'} />)}
        </ListGroup>}
        {!!avances?.points.length && <ListGroup title="Frais à traiter" headingLevel={3} className={s.liste}>
          {avances.points.map(a => <ListRow key={a.id} title={a.label} trailing={money(a.cents)}
            description={`${date(a.date)} · ${a.payer} · ${etatAvance(a)}`} href={moisHref + 'frais'} />)}
        </ListGroup>}
        {!!echeances?.ouvertes.length && <ListGroup title="Échéances ouvertes" headingLevel={3} className={s.liste}>
          {echeances.ouvertes.map(t => <ListRow key={t.id} title={t.label} description={`${date(t.due)} · ${etatEcheance(t, aujourdhui)}`}
            href={moisHref + 'echeances'} />)}
        </ListGroup>}
        {!!references?.length && <ListGroup title="Références fournisseur répétées" headingLevel={3} className={s.liste}>
          {references.map(([a, ...autres]) => <ListRow key={a.id} title={[a.fournisseur, a.libelle].filter(Boolean).join(' · ')}
            description={[a, ...autres].map(ligne => date(ligne.date)).join(' · ')} trailing={autres.length + 1} href="/finances?tab=received" />)}
        </ListGroup>}
        {!!recoupements?.length && <ListGroup title="Avances et factures de même date et montant" headingLevel={3} className={s.liste}
          description="Compare les justificatifs. Atelier ne confirme aucun doublon et ne compare pas les dépenses connues seulement en HT.">
          {recoupements.map(g => <ListRow key={g.date + ':' + g.cents} title={`${date(g.date)} · ${money(g.cents)}`}
            description={`Avances : ${g.avances.map(a => a.label).join(', ')}. Factures : ${g.achats.map(a => [a.fournisseur, a.libelle].filter(Boolean).join(' ')).join(', ')}.`}
            trailing={statutRecoupement(g)} />)}
        </ListGroup>}
        {!!alertes.length && <ListGroup title="Données à relire" headingLevel={3} className={s.liste}>
          {alertes.map((a, i) => <ListRow key={i} title={a.source} description={a.message} />)}
        </ListGroup>}
      </>}
    </details>}

    <div className={s.export}>
      <p>Avant l’envoi, compare les règlements au relevé bancaire. Joins le livre et les justificatifs à ce dossier, qui ne contient pas les variables de paie.</p>
      {!!(avances?.points.length || recoupements?.length || echeances?.ouvertes.length) && <label className={s.choix}>
        <input type="checkbox" checked={inclureSaisies} onChange={e => setInclureSaisies(e.target.checked)} />
        Inclure les noms et libellés saisis dans Frais et Échéances
      </label>}
      <Button variant="secondary" className={s.bouton} onClick={telecharger}><ArrowDownToLine size={17} aria-hidden="true" />Télécharger le dossier CSV</Button>
    </div>
  </section>
}
