"use client";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export type ClerkGetToken = (options?: { template?: string }) => Promise<string | null>;

/**
 * Resolves the active Clerk JWT for Supabase (custom "supabase" template if present,
 * otherwise standard Clerk session token).
 */
export async function resolveBrowserSupabaseToken(
  getToken: ClerkGetToken
): Promise<string | null> {
  try {
    const templated = await getToken({ template: "supabase" });
    if (templated) return templated;
  } catch {
    // Fall back to default Clerk session token when no custom JWT template exists
  }
  return await getToken();
}

/**
 * Constructs an authenticated browser Supabase client carrying the active Clerk JWT
 * so both PostgREST queries and private Realtime Broadcast channels pass RLS checks.
 */
export function createBrowserSupabaseClient(getToken: ClerkGetToken): SupabaseClient {
  // Static NEXT_PUBLIC_* reads are required for Next.js client bundle inlining
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabasePublishableKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabasePublishableKey) {
    throw new Error(
      "Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY in browser environment."
    );
  }

  return createClient(supabaseUrl, supabasePublishableKey, {
    accessToken: async () => (await resolveBrowserSupabaseToken(getToken)) ?? "",
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

export interface RealtimeProgressPayload {
  analysis_id: string;
  project_id: string;
  status: string;
  stage: string;
  message: string | null;
  failed_stage: string | null;
  error_message: string | null;
  file_count: number;
  edge_count: number;
  coverage_percent: number;
  updated_at: string;
}
