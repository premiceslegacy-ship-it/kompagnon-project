import styles from './Skeleton.module.css'

/** Squelette d'écran Atelier : un titre, puis une liste groupée, à la place du contenu qui arrive. */
export function PageSkeleton({ rows = 6, figures = false }: { rows?: number; figures?: boolean }) {
  return (
    <div className={styles.page} role="status" aria-busy="true">
      <span className={styles.srOnly}>Chargement en cours</span>
      <span className={`${styles.line} ${styles.pageTitle}`} aria-hidden="true" />
      {figures && (
        <div className={styles.figures} aria-hidden="true">
          {['hero', 'a', 'b'].map((key) => (
            <div key={key} className={styles.figure} data-hero={key === 'hero' || undefined}>
              <span className={styles.secondaryLine} />
              <span className={styles.value} />
            </div>
          ))}
        </div>
      )}
      <div className={styles.root} aria-hidden="true">
        {Array.from({ length: rows }, (_, index) => (
          <div key={index} className={styles.row}>
            <span className={styles.avatar} />
            <span className={styles.lines}>
              <span className={styles.line} />
              <span className={styles.secondaryLine} />
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}
