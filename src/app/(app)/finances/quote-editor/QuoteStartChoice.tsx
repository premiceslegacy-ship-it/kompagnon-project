'use client'
// @atelier-migrated

import { Sheet } from '@/components/ui/Sheet'
import { ListGroup, ListRow } from '@/components/ui/ListGroup'
import { AI_NAME } from '@/lib/brand'

/**
 * Choix à la création d'un nouveau devis : soit l'artisan remplit lui-même,
 * soit il confie l'analyse d'un document ou d'une dictée à l'assistante.
 * Fermer la feuille revient à « Je fais le devis moi-même ».
 */
export function QuoteStartChoice({ onSelectManual, onSelectAI }: { onSelectManual: () => void; onSelectAI: () => void }) {
  return (
    <Sheet
      open
      onOpenChange={open => { if (!open) onSelectManual() }}
      title="Nouveau devis"
      description="Comment veux-tu le préparer ?"
      cancelLabel="Fermer"
    >
      <ListGroup>
        <ListRow
          title="Je fais le devis moi-même"
          description="Ajoute tes lignes, prix et conditions directement dans l'éditeur."
          onClick={onSelectManual}
        />
        <ListRow
          title={`Assisté par ${AI_NAME}`}
          description={`Décris le besoin à l'oral, colle un email ou importe un document : ${AI_NAME} prépare les lignes.`}
          onClick={onSelectAI}
        />
      </ListGroup>
    </Sheet>
  )
}
