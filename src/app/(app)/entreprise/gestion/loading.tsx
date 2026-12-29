import screen from '@/components/layout/Screen.module.css'
export default function Loading() {
  return <main className={screen.root} aria-busy="true"><div className={screen.page}><p className={screen.header} role="status">Préparation du dossier…</p></div></main>
}
