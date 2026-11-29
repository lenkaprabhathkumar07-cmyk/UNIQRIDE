import { createClient, type SupabaseClient } from '@supabase/supabase-js';

function getSupabaseConfig() {
  const supabaseUrl = (
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    ''
  ).trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const publishableKey = (
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    ''
  ).trim();
  return { supabaseUrl, serviceRoleKey, publishableKey };
}

export function isSupabaseServerConfigured(): boolean {
  const { supabaseUrl, serviceRoleKey } = getSupabaseConfig();
  return Boolean(supabaseUrl && serviceRoleKey);
}

let adminClient: SupabaseClient | null = null;
let cachedAdminKey = '';

/**
 * Server-only Supabase Admin client using service_role.
 * Never import this file in browser components or expose SUPABASE_SERVICE_ROLE_KEY.
 */
export function getSupabaseAdmin(): SupabaseClient | null {
  const { supabaseUrl, serviceRoleKey } = getSupabaseConfig();
  if (!supabaseUrl || !serviceRoleKey) {
    return null;
  }
  const cacheKey = `${supabaseUrl}::${serviceRoleKey}`;
  if (!adminClient || cachedAdminKey !== cacheKey) {
    adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
    cachedAdminKey = cacheKey;
  }
  return adminClient;
}

export function requireSupabaseAdmin(): SupabaseClient {
  const client = getSupabaseAdmin();
  if (!client) {
    throw new Error(
      'Supabase server configuration missing. Set VITE_SUPABASE_URL (or SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY in environment variables.'
    );
  }
  return client;
}

/**
 * Ephemeral non-persisting client for verifying user email+password against Supabase Auth
 * without mutating the shared service_role singleton's authorization headers.
 */
export function createEphemeralAuthClient(): SupabaseClient {
  const { supabaseUrl, serviceRoleKey, publishableKey } = getSupabaseConfig();
  if (!supabaseUrl || !(publishableKey || serviceRoleKey)) {
    throw new Error(
      'Supabase Auth configuration missing. Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY.'
    );
  }
  return createClient(supabaseUrl, publishableKey || serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

/**
 * Creates a user-scoped Supabase client carrying a verified user's JWT
 * so RLS policies and auth.uid() RPCs run under that user's identity.
 */
export function createSupabaseUserClient(accessToken: string): SupabaseClient {
  const { supabaseUrl, serviceRoleKey, publishableKey } = getSupabaseConfig();
  if (!supabaseUrl || !(publishableKey || serviceRoleKey)) {
    throw new Error(
      'Supabase configuration missing. Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY.'
    );
  }
  return createClient(supabaseUrl, publishableKey || serviceRoleKey, {
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}
