import { createOperatorAdminClient } from '@/lib/supabase/operator'
import { syncClientQuotaConfig } from '@/lib/operator/trial-lifecycle'
import { DEFAULT_EINVOICING_CONFIG } from '@/lib/einvoicing-config'

export type SetupProjectionResult = 'synced' | 'pending' | 'not_active'

export async function syncActiveStripeSetupToApp(organizationId: string): Promise<SetupProjectionResult> {
  const operator = createOperatorAdminClient()
  const [{ data: settings, error: settingsError }, { data: subscription, error: subscriptionError }] = await Promise.all([
    operator.from('operator_client_settings')
      .select('app_url')
      .eq('source_instance', 'atelier-app')
      .eq('organization_id', organizationId)
      .maybeSingle(),
    operator.from('operator_client_subscriptions')
      .select('billing_model, tier, access_status, ai_billing_mode, stripe_subscription_id')
      .eq('source_instance', 'atelier-app')
      .eq('organization_id', organizationId)
      .maybeSingle(),
  ])
  if (settingsError || subscriptionError) return 'pending'
  if (!settings?.app_url || subscription?.billing_model !== 'setup' || subscription.tier !== 'setup_only'
    || subscription.access_status !== 'active' || subscription.ai_billing_mode !== 'client_owned'
    || subscription.stripe_subscription_id != null) return 'not_active'

  const synced = await syncClientQuotaConfig(
    'atelier-app',
    organizationId,
    settings.app_url,
    'setup_only',
    'block',
    'client_owned',
    DEFAULT_EINVOICING_CONFIG,
  )
  return synced.status === 'synced' ? 'synced' : 'pending'
}
