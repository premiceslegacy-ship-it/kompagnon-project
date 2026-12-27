'use client'

import { useEffect, useRef, useState } from 'react'
import { AuthSubmit } from '@/components/auth/AuthParts'

export function SetupClaimForm({ autoSubmit, attempt = 0, sessionId }: { autoSubmit: boolean; attempt?: number; sessionId?: string }) {
  const formRef = useRef<HTMLFormElement>(null)
  const submittedRef = useRef(false)
  const [pending, setPending] = useState(autoSubmit)

  useEffect(() => {
    if (!autoSubmit || submittedRef.current) return
    submittedRef.current = true
    setPending(true)
    formRef.current?.requestSubmit()
  }, [autoSubmit])

  return (
    <form ref={formRef} method="post" action={`/api/stripe/setup-claim?attempt=${attempt}${sessionId ? `&session_id=${sessionId}` : ''}`} onSubmit={() => setPending(true)}>
      <AuthSubmit pending={pending} pendingLabel="Vérification en cours">Vérifier mon achat</AuthSubmit>
    </form>
  )
}
