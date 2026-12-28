function requireEnv(key: string): string {
  const val = process.env[key];
  if (!val || val.trim() === "") {
    throw new Error(
      `[FATAL CONFIG ERROR] Environment variable "${key}" is missing or empty. Startup aborted.`
    );
  }
  return val.trim();
}

export const env = {
  get NEXT_PUBLIC_SUPABASE_URL(): string {
    return requireEnv("NEXT_PUBLIC_SUPABASE_URL");
  },
  get NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY(): string {
    return (
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
      requireEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY")
    );
  },
  get NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY(): string {
    return requireEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY");
  },
  get CLERK_SECRET_KEY(): string {
    return requireEnv("CLERK_SECRET_KEY");
  },
  get SUPABASE_SECRET_KEY(): string | undefined {
    const val = process.env.SUPABASE_SECRET_KEY?.trim();
    return val || undefined;
  },
  get NEXT_PUBLIC_CLERK_SIGN_IN_URL(): string {
    return process.env.NEXT_PUBLIC_CLERK_SIGN_IN_URL?.trim() || "/sign-in";
  },
  get NEXT_PUBLIC_CLERK_SIGN_UP_URL(): string {
    return process.env.NEXT_PUBLIC_CLERK_SIGN_UP_URL?.trim() || "/sign-up";
  },
  get GEMINI_API_KEY(): string | undefined {
    const val = (process.env.GEMINI_API_KEY ?? process.env["GEMINI_API_KEY "])?.trim();
    return val || undefined;
  },
  get LANGSMITH_API_KEY(): string | undefined {
    const val = (process.env.LANGSMITH_API_KEY ?? process.env["LANGSMITH_API_KEY "])?.trim();
    return val || undefined;
  },
  get LANGSMITH_PROJECT(): string {
    return process.env.LANGSMITH_PROJECT?.trim() || "cartograph";
  },
  get LANGSMITH_ENDPOINT(): string | undefined {
    const val = process.env.LANGSMITH_ENDPOINT?.trim();
    return val || undefined;
  },
};

export function validateEnv(): void {
  const required = [
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
  ];

  if (typeof window === "undefined") {
    required.push(env.CLERK_SECRET_KEY);
  }
}

// Execute immediately when module is loaded
validateEnv();
