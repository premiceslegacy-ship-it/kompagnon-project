import { notFound } from 'next/navigation'
import { Suspense } from 'react'
import { ArriveePreviewClient } from './ArriveePreviewClient'

export default async function ArriveePreviewPage({ searchParams }: { searchParams: Promise<{ s?: string }> }) {
  if (process.env.NODE_ENV !== 'development' || process.env.OPERATOR_MODE === 'true') notFound()
  const { s } = await searchParams
  return (
    <Suspense>
      <ArriveePreviewClient scenario={s ?? 'atelier'} />
    </Suspense>
  )
}
