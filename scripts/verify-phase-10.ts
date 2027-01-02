#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

function loadEnvLocal(): void {
  const envPath = path.resolve(process.cwd(), ".env.local");
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf-8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

async function main(): Promise<void> {
  loadEnvLocal();

  console.log("========================================================");
  console.log("Cartograph Phase 10 Verification Script");
  console.log("========================================================\n");

  // 1. Single OpenAI client construction site
  const sourceRoots = ["app", "components", "lib"];
  const openAiConstructionSites: string[] = [];
  for (const root of sourceRoots) {
    for (const file of collectSourceFiles(path.resolve(process.cwd(), root))) {
      const text = fs.readFileSync(file, "utf-8");
      if (/new\s+OpenAI\s*\(/.test(text)) {
        openAiConstructionSites.push(
          path.relative(process.cwd(), file).replace(/\\/g, "/")
        );
      }
    }
  }
  assert(
    openAiConstructionSites.length === 1 &&
      openAiConstructionSites[0] === "lib/ai/client.ts",
    `Expected OpenAI client constructed only in lib/ai/client.ts, found: ${openAiConstructionSites.join(", ")}`
  );
  console.log("1. PASS: Single AI client site verified (lib/ai/client.ts)");

  // 2. Pinned model names & role allowlist
  const {
    PINNED_EXPLAIN_MODEL,
    PINNED_CLASSIFY_MODEL,
    getAIClient,
    getTracingStatus,
    createTracedOperation,
    flushTraces,
  } = await import("@/lib/ai/client");
  const { ALLOWED_AI_ROLES, normalizeExplanationText } = await import(
    "@/lib/ai/prompts"
  );

  assert(
    !PINNED_EXPLAIN_MODEL.includes("latest") &&
      !PINNED_CLASSIFY_MODEL.includes("latest"),
    "Pinned models must never use -latest aliases"
  );
  for (const forbidden of ["page", "route", "controller"]) {
    assert(
      !(ALLOWED_AI_ROLES as readonly string[]).includes(forbidden),
      `Forbidden structural role found in ALLOWED_AI_ROLES: ${forbidden}`
    );
  }
  console.log(
    `2. PASS: Pinned models (${PINNED_EXPLAIN_MODEL}, ${PINNED_CLASSIFY_MODEL}) and non-structural role allowlist verified`
  );

  // 3. Explanation text normalization (no headings, code fences, or * bullets)
  const messy = [
    "# Heading One",
    "## Subheading",
    "* bullet one with `lib/a.ts` and **bold**",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");
  const normalized = normalizeExplanationText(messy);
  assert(!/^#{1,6}\s/m.test(normalized), "Headings must be stripped");
  assert(!normalized.includes("```"), "Code fences must be stripped");
  assert(!/^\*\s/m.test(normalized), "Asterisk bullets must normalize to -");
  console.log("3. PASS: Explanation normalization verified");

  // 4. Live Gemini Studio + LangSmith traced call
  const tracing = getTracingStatus();
  console.log(
    `4. Checking live AI call (tracing=${tracing.configured ? "on" : "off"}, project=${tracing.project})...`
  );
  const runProbe = createTracedOperation(
    "verify_phase_10_probe",
    async (input: { probe: string }) => {
      const client = getAIClient();
      const [explainRes, classifyRes] = await Promise.all([
        client.chat.completions.create({
          model: PINNED_EXPLAIN_MODEL,
          messages: [{ role: "user", content: `Reply with OK for ${input.probe}` }],
          max_tokens: 16,
          temperature: 0,
        }),
        client.chat.completions.create({
          model: PINNED_CLASSIFY_MODEL,
          messages: [
            {
              role: "user",
              content: 'Reply with JSON only: {"role":"util"}',
            },
          ],
          max_tokens: 24,
          temperature: 0,
        }),
      ]);
      return {
        explain: explainRes.choices[0]?.message?.content?.trim() ?? "",
        classify: classifyRes.choices[0]?.message?.content?.trim() ?? "",
      };
    }
  );
  const probeOut = await runProbe({ probe: "phase-10" });
  const delivered = await flushTraces();
  assert(probeOut.explain.length > 0, "Explain model returned empty response");
  assert(probeOut.classify.length > 0, "Classify model returned empty response");
  if (tracing.configured) {
    assert(delivered, "LangSmith trace delivery failed while tracing is configured");
  }
  console.log(
    `   PASS: Live Gemini calls succeeded (explain="${probeOut.explain.slice(0, 30)}", classify="${probeOut.classify.slice(0, 40)}", traceDelivered=${delivered})`
  );

  // 5. Verify Phase 8 + Phase 10 DB migrations are applied (fail loudly if unverified or missing)
  assert(
    process.env.SUPABASE_SECRET_KEY,
    "SUPABASE_SECRET_KEY is required to verify Supabase schema readiness"
  );
  const { createAdminClient } = await import("@/lib/supabase/admin");
  const admin = createAdminClient();
  const [analysesRes, routesRes, expRes, roleRes] = await Promise.all([
    admin.from("analyses").select("id, framework").limit(1),
    admin.from("routes").select("id, line").limit(1),
    admin
      .from("explanations")
      .select("id, target_type, target_key, content_hash, model")
      .limit(1),
    admin
      .from("file_roles")
      .select("id, source, content_hash, model")
      .limit(1),
  ]);

  const schemaError =
    analysesRes.error ?? routesRes.error ?? expRes.error ?? roleRes.error;
  assert(
    !schemaError,
    `Supabase schema check failed (apply pending migrations): ${schemaError?.message}`
  );
  console.log("5. PASS: Phase 8 + Phase 10 Supabase schema columns are present");

  console.log("\n========================================================");
  console.log("Phase 10 Verification: ALL CODE CHECKS PASSED");
  console.log("========================================================");
}

main().catch((err) => {
  console.error("\nPhase 10 verification failed:", err);
  process.exit(1);
});
