import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let cachedClient: SupabaseClient | undefined;

/**
 * Creates the service-role client on first use. Reading env vars lazily keeps
 * the app independent of module evaluation order: `ConfigModule.forRoot()`
 * loads `.env` before any provider is instantiated.
 */
export function getSupabaseAdmin(): SupabaseClient {
  if (cachedClient) return cachedClient;

  const url = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceRoleKey) {
    throw new Error(
      'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set to use the Supabase admin client.',
    );
  }

  cachedClient = createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  return cachedClient;
}

let cachedAnonClient: SupabaseClient | undefined;

/**
 * Anon-key client — respects RLS instead of bypassing it. Use this (not the
 * admin client) for anything that should run AS the logged-in user, e.g.
 * verifying a customer's JWT in a guard, or a query you want RLS to filter.
 */
export function getSupabaseAnon(): SupabaseClient {
  if (cachedAnonClient) return cachedAnonClient;

  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;

  if (!url || !anonKey) {
    throw new Error('SUPABASE_URL and SUPABASE_ANON_KEY must be set to use the Supabase anon client.');
  }

  cachedAnonClient = createClient(url, anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  return cachedAnonClient;
}

/** Anon client, but authenticated as a specific user's JWT (e.g. inside your Supabase AuthGuard) — RLS runs as that user. */
export function getSupabaseAsUser(accessToken: string): SupabaseClient {
  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error('SUPABASE_URL and SUPABASE_ANON_KEY must be set to use the Supabase anon client.');
  }
  // Not cached — each call is scoped to one request's token.
  return createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}