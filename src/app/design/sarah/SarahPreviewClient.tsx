'use client';

// @atelier-migrated
import { SarahPanelPreview, type SarahPreviewScenario } from '@/components/sarah/SarahWidget';
import { SarahSheet } from '@/components/sarah/SarahSheet';

/** Sarah ouverte telle qu'un artisan la voit, sur un faux moteur. Scénario : ?s=accueil|brief|conversation. */
export function SarahPreviewClient({ scenario }: { scenario: SarahPreviewScenario }) {
  return (
    <SarahSheet open onOpenChange={() => {}}>
      <SarahPanelPreview key={scenario} scenario={scenario} />
    </SarahSheet>
  );
}
