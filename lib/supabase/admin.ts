import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "@/lib/env";

/**
 * Constructs a privileged Supabase client using SUPABASE_SECRET_KEY.
 * Intended strictly for trusted server-side scripts / background jobs where no
 * user request JWT is present. Never import this in client code.
 */
export function createAdminClient(): SupabaseClient {
  const secretKey = env.SUPABASE_SECRET_KEY;
  if (!secretKey) {
    throw new Error(
      '[FATAL CONFIG ERROR] Environment variable "SUPABASE_SECRET_KEY" is missing or empty.'
    );
  }

  return createClient(env.NEXT_PUBLIC_SUPABASE_URL, secretKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}
