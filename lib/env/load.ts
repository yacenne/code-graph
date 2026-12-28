import * as fs from "node:fs";
import * as path from "node:path";

let loaded = false;

function parseEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) {
    return {};
  }

  const parsed: Record<string, string> = {};
  const content = fs.readFileSync(filePath, "utf-8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!key) continue;

    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    parsed[key] = value;
  }

  return parsed;
}

/**
 * Loads `.env` and `.env.local` into `process.env` for standalone scripts
 * outside the Next.js runtime, matching Next.js precedence while preserving
 * variables already set in the calling shell.
 */
export function loadScriptEnv(rootDir: string = process.cwd()): void {
  if (loaded) return;

  const baseEnv = parseEnvFile(path.resolve(rootDir, ".env"));
  const localEnv = parseEnvFile(path.resolve(rootDir, ".env.local"));
  const merged = { ...baseEnv, ...localEnv };

  for (const [key, value] of Object.entries(merged)) {
    const existing = process.env[key];
    if (!existing || existing.trim() === "") {
      process.env[key] = value;
    }
  }

  loaded = true;
}

// Load immediately so `import "@/lib/env/load"` populates `process.env`
// before `@/lib/env` evaluates `validateEnv()`.
loadScriptEnv();
