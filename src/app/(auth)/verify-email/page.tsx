import { redirect } from 'next/navigation'
import VerifyOtpForm from './VerifyOtpForm'
import { safeAuthReturnPath } from '@/lib/auth-return'

export default async function VerifyEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string; next?: string }>
}) {
  const { email, next: rawNext } = await searchParams
  const next = safeAuthReturnPath(rawNext)
  if (!email) redirect(next ? `/login?next=${encodeURIComponent(next)}` : '/login')

  return <VerifyOtpForm email={decodeURIComponent(email)} next={next ?? ''} mode="signup" />
}
