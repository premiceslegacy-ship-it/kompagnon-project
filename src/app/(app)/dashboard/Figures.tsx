import type { DashboardStats } from '@/lib/data/queries/dashboard';
import type { MonthBilling } from '@/lib/data/queries/dashboard';
import { CountUp } from '@/components/ui/CountUp';
import { DotCount, MiniBars } from '@/components/ui/Diagrams';
import { IconTile } from '@/components/ui/IconTile';
import { Euro, FileText, HardHat } from 'lucide-react';
import { SplitBar } from '@/components/ui/SplitBar';
import Link from 'next/link';
import MonthNav from './MonthNav';
import styles from '@/components/layout/Screen.module.css';
import figures from './DashboardFigures.module.css';

const NB = '\u00a0'

const fmt = (n: number) =>
  new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(n)

/** Évolution par rapport au mois précédent, sans inventer de chute quand le mois commence. */
function Delta({ current, prev }: { current: number; prev: number }) {
  if (prev === 0 && current === 0) return null
  if (prev === 0) return <span className={styles.up}>Nouveau ce mois-ci</span>
  if (current === 0) return <>Rien encore ce mois-ci</>
  const pct = Math.round(((current - prev) / prev) * 100)
  if (pct === 0) return <>Comme le mois précédent</>
  return (
    <>
      <span className={pct > 0 ? styles.up : styles.down}>{pct > 0 ? '+' : '−'}{Math.abs(pct)}{NB}%</span> vs mois précédent
    </>
  )
}

function monthTick(month: string): string {
  const [year, index] = month.split('-').map(Number)
  return new Date(year, index - 1, 1).toLocaleDateString('fr-FR', { month: 'short' })
}

export default function Figures({
  stats, prevStats, chantiersEnCours, month, trend,
}: {
  stats: Pick<DashboardStats, 'caMois' | 'encaisseMois' | 'devisEnAttente'>
  prevStats: Pick<DashboardStats, 'caMois' | 'encaisseMois'>
  chantiersEnCours: number
  month: string
  trend: MonthBilling[]
}) {
  const due = Math.max(0, stats.caMois - stats.encaisseMois)
  const showTrend = trend.length >= 2 && trend.some(t => t.caMois > 0)
  return (
    <>
      <MonthNav currentMonth={month} />
      <section className={`at-feutre ${styles.card} ${styles.hero}`} aria-labelledby="today-billed">
        <div className={styles.label}><span id="today-billed" className={figures.titled}><IconTile icon={Euro} tone="orange" size={24} />Facturé TTC</span></div>
        <div className={figures.heroRow}>
          <div className={styles.big}><CountUp value={stats.caMois} /></div>
          {showTrend && (
            <MiniBars
              className={figures.trend}
              label={`Facturé sur les ${trend.length} derniers mois`}
              bars={trend.map(t => ({ key: t.month, tick: monthTick(t.month), value: t.caMois, display: fmt(t.caMois) }))}
            />
          )}
        </div>
        <div className={styles.sub}>
          {stats.caMois === 0 && prevStats.caMois === 0 ? 'Aucune facture sur ce mois' : <Delta current={stats.caMois} prev={prevStats.caMois} />}
        </div>
        {stats.caMois > 0 && (
          <SplitBar
            className={figures.split}
            label="Encaissement des factures du mois"
            segments={[
              { key: 'paid', label: 'Encaissé', value: stats.encaisseMois, tone: 'success', display: fmt(stats.encaisseMois) },
              { key: 'due', label: 'À encaisser', value: due, tone: 'accent', display: fmt(due) },
            ]}
          />
        )}
      </section>
      <div className={styles.duo}>
        <Link href="/finances?tab=quotes" className={`${styles.card} ${styles.tappable}`}>
          <div className={styles.label}><span className={figures.titled}><IconTile icon={FileText} tone="orange" size={24} />Devis en attente</span></div>
          <div className={styles.big}>{stats.devisEnAttente}</div>
          <DotCount count={stats.devisEnAttente} label={`${stats.devisEnAttente} devis en attente`} />
        </Link>
        <Link href="/chantiers" className={`${styles.card} ${styles.tappable}`}>
          <div className={styles.label}><span className={figures.titled}><IconTile icon={HardHat} tone="blue" size={24} />Chantiers en cours</span></div>
          <div className={styles.big}>{chantiersEnCours}</div>
          <DotCount count={chantiersEnCours} tone="info" label={`${chantiersEnCours} chantiers en cours`} />
        </Link>
      </div>
    </>
  )
}
