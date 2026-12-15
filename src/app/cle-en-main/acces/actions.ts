'use server'

import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { safeAuthReturnPath } from '@/lib/auth-return'

export async function signOutForSetupPurchase(formData: FormData) {
  const next = safeAuthReturnPath(formData.get('next')) ?? '/cle-en-main/acces'
  const supabase = await createClient()
  await supabase.auth.signOut({ scope: 'local' })
  redirect(`/login?${new URLSearchParams({ next, source: 'atelier-setup' })}`)
}

