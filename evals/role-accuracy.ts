#!/usr/bin/env node
import "@/lib/env/load";
import { evaluate } from "langsmith/evaluation";
import { parseAllowedRole } from "@/lib/ai/classify";
import {
  flushTraces,
  getAIClient,
  getLangSmithClient,
  PINNED_CLASSIFY_MODEL,
} from "@/lib/ai/client";
import { buildClassifyRoleMessages } from "@/lib/ai/prompts";
import {
  ensureRoleDataset,
  ROLE_DATASET_NAME,
  type RoleDatasetExampleInput,
} from "./datasets/roles";
import { callWithRateLimitRetry } from "./lib/rate-limit";

function parseArgs(argv: string[]): { refresh: boolean; maxConcurrency: number } {
  let refresh = false;
  let maxConcurrency = 2;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--refresh") {
      refresh = true;
    } else if (argv[i] === "--concurrency" && argv[i + 1]) {
      maxConcurrency = Math.max(1, Number.parseInt(argv[++i], 10) || 2);
    } else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log(`
Usage: pnpm eval:roles [options]

Options:
  --refresh            Rebuild the held-out dataset from parsed repositories
  --concurrency <n>    Max parallel classification calls (default: 4)
`);
      process.exit(0);
    }
  }

  return { refresh, maxConcurrency };
}

async function main(): Promise<void> {
  const { refresh, maxConcurrency } = parseArgs(process.argv.slice(2));

  console.log("========================================================");
  console.log("Cartograph Phase 11 — Held-Out Role Accuracy Eval");
  console.log("========================================================\n");

  const client = getLangSmithClient();
  if (!client) {
    throw new Error(
      "LANGSMITH_API_KEY is required to run and record the role accuracy experiment."
    );
  }

  // Verify Gemini key is present before launching experiment
  getAIClient();

  console.log(`Preparing dataset "${ROLE_DATASET_NAME}"...`);
  const { datasetId, exampleCount } = await ensureRoleDataset(client, refresh);
  console.log(
    `Dataset ready: ${exampleCount} files (all mapped to ALLOWED_AI_ROLES; ground truth hidden from model).\n`
  );

  if (exampleCount < 30) {
    throw new Error(`Expected >= 30 dataset files, got ${exampleCount}.`);
  }

  const experiment = await evaluate(
    async (inputs: RoleDatasetExampleInput) => {
      const messages = buildClassifyRoleMessages({
        filePath: inputs.filePath,
        framework: inputs.framework,
        dependencies: inputs.dependencies ?? [],
        dependents: inputs.dependents ?? [],
        sourceCode: inputs.sourceCode,
      });

      const completion = await callWithRateLimitRetry(() =>
        getAIClient().chat.completions.create({
          model: PINNED_CLASSIFY_MODEL,
          messages,
          temperature: 0,
          max_tokens: 60,
        })
      );

      const raw = completion.choices[0]?.message?.content ?? "";
      let predictedRole: string;
      try {
        predictedRole = parseAllowedRole(raw);
      } catch {
        predictedRole = "invalid";
      }
      return { predictedRole, model: PINNED_CLASSIFY_MODEL };
    },
    {
      client,
      data: ROLE_DATASET_NAME,
      experimentPrefix: `role-accuracy-${PINNED_CLASSIFY_MODEL}`,
      maxConcurrency,
      metadata: {
        model: PINNED_CLASSIFY_MODEL,
        datasetSize: exampleCount,
      },
      evaluators: [
        ({
          outputs,
          referenceOutputs,
        }: {
          outputs?: Record<string, unknown>;
          referenceOutputs?: Record<string, unknown>;
        }) => {
          const predicted = String(outputs?.predictedRole ?? "");
          const expected = String(referenceOutputs?.expectedRole ?? "");
          const match = predicted === expected;
          return {
            key: "role_accuracy",
            score: match ? 1 : 0,
            value: match ? "correct" : "incorrect",
            comment: match
              ? `Matched conventional role "${expected}"`
              : `Expected "${expected}", predicted "${predicted}"`,
          };
        },
      ],
    }
  );

  await flushTraces();

  const perRole = new Map<string, { total: number; correct: number }>();
  const mismatches: Array<{
    filePath: string;
    repo: string;
    expected: string;
    predicted: string;
  }> = [];

  let total = 0;
  let correct = 0;

  for (const row of experiment.results) {
    const inputs = (row.example.inputs ?? {}) as Partial<RoleDatasetExampleInput>;
    const ref = (row.example.outputs ?? {}) as {
      expectedRole?: string;
      repo?: string;
    };
    const out = (row.run.outputs ?? {}) as { predictedRole?: string };

    const expected = ref.expectedRole ?? "unknown";
    const predicted = out.predictedRole ?? "unknown";
    const isCorrect = expected === predicted;

    total++;
    if (isCorrect) correct++;

    const stats = perRole.get(expected) ?? { total: 0, correct: 0 };
    stats.total++;
    if (isCorrect) stats.correct++;
    perRole.set(expected, stats);

    if (!isCorrect) {
      mismatches.push({
        filePath: inputs.filePath ?? "(unknown)",
        repo: ref.repo ?? "(unknown)",
        expected,
        predicted,
      });
    }
  }

  const accuracyPct = total > 0 ? ((correct / total) * 100).toFixed(1) : "0.0";

  console.log("\n--------------------------------------------------------");
  console.log(`Experiment: ${experiment.experimentName}`);
  console.log(`Dataset ID: ${datasetId}`);
  console.log(`Overall role accuracy: ${correct} / ${total} (${accuracyPct}%)`);
  console.log("\nPer-role breakdown:");
  for (const [role, stats] of Array.from(perRole.entries()).sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    const rolePct = ((stats.correct / stats.total) * 100).toFixed(1);
    console.log(
      `  - ${role.padEnd(12)} ${stats.correct} / ${stats.total} (${rolePct}%)`
    );
  }

  if (mismatches.length > 0) {
    console.log(`\nMisclassifications (${mismatches.length}):`);
    for (const m of mismatches) {
      console.log(
        `  - [${m.repo}] ${m.filePath}: expected=${m.expected}, predicted=${m.predicted}`
      );
    }
  }
  console.log("--------------------------------------------------------");
}

main().catch((err) => {
  console.error("Role accuracy eval failed:", err);
  process.exit(1);
});
