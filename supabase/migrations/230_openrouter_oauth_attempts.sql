CREATE TABLE IF NOT EXISTS public.organization_openrouter_oauth_attempts (
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  owner_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  state_hash TEXT NOT NULL UNIQUE CHECK (state_hash ~ '^[A-Za-z0-9_-]{43}$'),
  code_verifier_encrypted TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (organization_id, owner_user_id),
  CHECK (expires_at > created_at)
);

ALTER TABLE public.organization_openrouter_oauth_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.organization_openrouter_oauth_attempts FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.organization_openrouter_oauth_attempts TO service_role;

COMMENT ON TABLE public.organization_openrouter_oauth_attempts IS
  'Short-lived, single-use OpenRouter OAuth PKCE attempts, bound to one Atelier owner and organization. The code verifier is encrypted with ORGANIZATION_AI_CREDENTIALS_ENCRYPTION_KEY; access is server-only through createAdminClient().';
