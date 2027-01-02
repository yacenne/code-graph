#!/usr/bin/env node
import "@/lib/env/load";
import { evaluate, type EvaluatorT } from "langsmith/evaluation";
import {
  flushTraces,
  getAIClient,
  getLangSmithClient,
  PINNED_EXPLAIN_MODEL,
} from "@/lib/ai/client";
import { evaluateInventedPaths } from "@/lib/ai/invented-paths";
import { buildFileExplanationMessages } from "@/lib/ai/prompts";
import {
  ensureExplainDataset,
  EXPLAIN_DATASET_NAME,
  type ExplainDatasetExampleInput,
} from "./datasets/explain";
import { callWithRateLimitRetry } from "./lib/rate-limit";
import { buildRetiredFileExplanationMessagesV1 } from "./prompts/retired-explain-v1";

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
Usage: pnpm eval:prompts [options]

Options:
  --refresh            Rebuild the shared explanation dataset
  --concurrency <n>    Max parallel calls per experiment (default: 3)
`);
      process.exit(0);
    }
  }

  return { refresh, maxConcurrency };
}

function checkFormatCompliance(rawText: string): {
  passed: boolean;
  score: 0 | 1;
  issues: string[];
} {
  const issues: string[] = [];
  if (/^\s{0,3}#{1,6}\s+/m.test(rawText)) {
    issues.push("contains markdown headings (#)");
  }
  if (rawText.includes("```")) {
    issues.push("contains fenced code blocks (```)");
  }
  if (/^\s*(?:\*|\+|•)\s+/m.test(rawText)) {
    issues.push("uses non-hyphen bullets (*, +, or •)");
  }
  const passed = issues.length === 0;
  return { passed, score: passed ? 1 : 0, issues };
}

async function judgeSpecificityAndUsefulness(params: {
  inputs: ExplainDatasetExampleInput;
  explanation: string;
}): Promise<{ score: number; rating: number; reason: string }> {
  const { inputs, explanation } = params;
  const depsList =
    inputs.dependencies.map((d) => `- ${d.path}`).join("\n") || "- (none)";
  const dependentsList =
    inputs.dependents.map((d) => `- ${d.path}`).join("\n") || "- (none)";

  const system = [
    "You evaluate a codebase file explanation for specificity and usefulness.",
    "This is a subjective LLM-as-judge assessment: score strictly on whether a developer opening this file in a dependency map learns concrete, actionable information.",
    "Rubric (1 to 5):",
    "1 = Vague generic boilerplate, misses what the file actually implements or ignores its dependency connections.",
    "2 = Mentions surface purpose but lacks concrete symbol/behaviour detail or ignores how it connects to neighbours.",
    "3 = Reasonably accurate summary of the file, partial coverage of imports/importers.",
    "4 = Specific about what the file does and clearly explains its place between dependencies and dependents.",
    "5 = Crisp, concrete, grounded in the real code and exact neighbour paths, immediately useful without filler.",
    'Respond with JSON only: {"rating": <integer 1-5>, "reason": "<one concise sentence>"}',
  ].join("\n");

  const user = [
    `File: ${inputs.filePath} (role=${inputs.role}, lines=${inputs.lines}, fanIn=${inputs.fanIn}, fanOut=${inputs.fanOut})`,
    "Real dependencies:",
    depsList,
    "Real dependents:",
    dependentsList,
    "",
    "Source code excerpt:",
    inputs.sourceCode.slice(0, 4_000),
    "",
    "Candidate explanation to judge:",
    explanation,
  ].join("\n");

  const completion = await callWithRateLimitRetry(() =>
    getAIClient().chat.completions.create({
      model: PINNED_EXPLAIN_MODEL,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      temperature: 0,
      max_tokens: 180,
    })
  );

  const raw = completion.choices[0]?.message?.content?.trim() ?? "";
  let rating = 3;
  let reason = "Could not parse structured judge JSON.";

  try {
    const cleaned = raw
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```$/i, "")
      .trim();
    const parsed = JSON.parse(cleaned) as { rating?: unknown; reason?: unknown };
    if (
      typeof parsed.rating === "number" &&
      Number.isFinite(parsed.rating) &&
      parsed.rating >= 1 &&
      parsed.rating <= 5
    ) {
      rating = Math.round(parsed.rating);
    }
    if (typeof parsed.reason === "string" && parsed.reason.trim()) {
      reason = parsed.reason.trim();
    }
  } catch {
    const digitMatch = raw.match(/\b([1-5])\b/);
    if (digitMatch) {
      rating = Number.parseInt(digitMatch[1], 10);
    }
    if (raw) {
      reason = raw.slice(0, 140);
    }
  }

  return {
    score: (rating - 1) / 4,
    rating,
    reason,
  };
}

function buildSharedEvaluators(): EvaluatorT[] {
  const specificityJudgeEvaluator: EvaluatorT = async ({
    inputs,
    outputs,
  }: {
    inputs: Record<string, unknown>;
    outputs?: Record<string, unknown>;
  }) => {
    const typedInputs = inputs as unknown as ExplainDatasetExampleInput;
    const explanation = String(outputs?.rawContent ?? "");
    const judged = await judgeSpecificityAndUsefulness({
      inputs: typedInputs,
      explanation,
    });
    return {
      key: "specificity_usefulness",
      score: judged.score,
      value: `${judged.rating}/5`,
      comment: `[LLM-as-judge, subjective estimate] ${judged.reason}`,
    };
  };

  const inventedPathsEvaluator: EvaluatorT = ({
    inputs,
    outputs,
  }: {
    inputs: Record<string, unknown>;
    outputs?: Record<string, unknown>;
  }) => {
    const typedInputs = inputs as unknown as ExplainDatasetExampleInput;
    const explanation = String(outputs?.rawContent ?? "");
    const check = evaluateInventedPaths(explanation, typedInputs.shownPaths ?? []);
    return {
      key: "invented_paths",
      score: check.score,
      value: check.passed ? "pass" : "fail",
      comment: check.summary,
    };
  };

  const formatComplianceEvaluator: EvaluatorT = ({
    outputs,
  }: {
    outputs?: Record<string, unknown>;
  }) => {
    const explanation = String(outputs?.rawContent ?? "");
    const check = checkFormatCompliance(explanation);
    return {
      key: "format_compliance",
      score: check.score,
      value: check.passed ? "pass" : "fail",
      comment: check.passed
        ? "Complies with inline-code, bold, and hyphen-bullet rules."
        : `Violations: ${check.issues.join("; ")}`,
    };
  };

  return [
    specificityJudgeEvaluator,
    inventedPathsEvaluator,
    formatComplianceEvaluator,
  ];
}

interface MetricAverages {
  specificity_usefulness: number;
  invented_paths: number;
  format_compliance: number;
}

function computeAverages(
  results: Array<{
    evaluationResults: { results: Array<{ key: string; score?: number | boolean | null }> };
  }>
): MetricAverages {
  const sums = {
    specificity_usefulness: 0,
    invented_paths: 0,
    format_compliance: 0,
  };
  const counts = {
    specificity_usefulness: 0,
    invented_paths: 0,
    format_compliance: 0,
  };

  for (const row of results) {
    for (const item of row.evaluationResults.results) {
      if (
        item.key === "specificity_usefulness" ||
        item.key === "invented_paths" ||
        item.key === "format_compliance"
      ) {
        if (typeof item.score === "number") {
          sums[item.key] += item.score;
          counts[item.key] += 1;
        }
      }
    }
  }

  return {
    specificity_usefulness:
      counts.specificity_usefulness > 0
        ? sums.specificity_usefulness / counts.specificity_usefulness
        : 0,
    invented_paths:
      counts.invented_paths > 0
        ? sums.invented_paths / counts.invented_paths
        : 0,
    format_compliance:
      counts.format_compliance > 0
        ? sums.format_compliance / counts.format_compliance
        : 0,
  };
}

function formatPct(score: number): string {
  return `${(score * 100).toFixed(1)}%`;
}

function formatDelta(v2: number, v1: number): string {
  const diff = (v2 - v1) * 100;
  const sign = diff >= 0 ? "+" : "";
  return `${sign}${diff.toFixed(1)} pp`;
}

async function main(): Promise<void> {
  const { refresh, maxConcurrency } = parseArgs(process.argv.slice(2));

  console.log("========================================================");
  console.log("Cartograph Phase 11 — Prompt Version Comparison");
  console.log("========================================================\n");

  const client = getLangSmithClient();
  if (!client) {
    throw new Error(
      "LANGSMITH_API_KEY is required to run side-by-side LangSmith experiments."
    );
  }
  getAIClient();

  console.log(`Preparing shared dataset "${EXPLAIN_DATASET_NAME}"...`);
  const { datasetId, exampleCount } = await ensureExplainDataset(
    client,
    refresh
  );
  console.log(`Dataset ready (${exampleCount} files).\n`);

  const evaluators = buildSharedEvaluators();

  console.log("Running Experiment 1: v1 (retired prompt in evals/prompts/retired-explain-v1.ts)...");
  const v1Experiment = await evaluate(
    async (inputs: ExplainDatasetExampleInput) => {
      const messages = buildRetiredFileExplanationMessagesV1({
        filePath: inputs.filePath,
        sourceCode: inputs.sourceCode,
        truncated: inputs.truncated,
      });
      const completion = await callWithRateLimitRetry(() =>
        getAIClient().chat.completions.create({
          model: PINNED_EXPLAIN_MODEL,
          messages,
          temperature: 0.2,
          max_tokens: 700,
        })
      );
      const rawContent = completion.choices[0]?.message?.content?.trim() ?? "";
      return { rawContent, promptVersion: "v1-retired", model: PINNED_EXPLAIN_MODEL };
    },
    {
      client,
      data: EXPLAIN_DATASET_NAME,
      experimentPrefix: "explain-prompt-v1-retired",
      maxConcurrency,
      metadata: { promptVersion: "v1-retired", model: PINNED_EXPLAIN_MODEL },
      evaluators,
    }
  );

  console.log("\nRunning Experiment 2: v2 (current production prompt in lib/ai/prompts.ts)...");
  const v2Experiment = await evaluate(
    async (inputs: ExplainDatasetExampleInput) => {
      const messages = buildFileExplanationMessages({
        filePath: inputs.filePath,
        framework: inputs.framework,
        role: inputs.role,
        lines: inputs.lines,
        fanIn: inputs.fanIn,
        fanOut: inputs.fanOut,
        dependencies: inputs.dependencies,
        dependents: inputs.dependents,
        sourceCode: inputs.sourceCode,
        truncated: inputs.truncated,
      });
      const completion = await callWithRateLimitRetry(() =>
        getAIClient().chat.completions.create({
          model: PINNED_EXPLAIN_MODEL,
          messages,
          temperature: 0.2,
          max_tokens: 700,
        })
      );
      const rawContent = completion.choices[0]?.message?.content?.trim() ?? "";
      return { rawContent, promptVersion: "v2-current", model: PINNED_EXPLAIN_MODEL };
    },
    {
      client,
      data: EXPLAIN_DATASET_NAME,
      experimentPrefix: "explain-prompt-v2-current",
      maxConcurrency,
      metadata: { promptVersion: "v2-current", model: PINNED_EXPLAIN_MODEL },
      evaluators,
    }
  );

  await flushTraces();

  const v1Avg = computeAverages(v1Experiment.results);
  const v2Avg = computeAverages(v2Experiment.results);

  const projects = [];
  for await (const proj of client.listProjects({
    referenceDatasetId: datasetId,
  })) {
    projects.push(proj);
  }
  const v1Proj = projects.find((p) => p.name === v1Experiment.experimentName);
  const v2Proj = projects.find((p) => p.name === v2Experiment.experimentName);
  const datasetUrl = await client.getDatasetUrl({ datasetId });
  const compareUrl =
    v1Proj && v2Proj
      ? `${datasetUrl}/compare?selectedSessions=${v1Proj.id},${v2Proj.id}`
      : datasetUrl;

  console.log("\n========================================================");
  console.log("Side-by-Side Prompt Comparison Results");
  console.log("========================================================");
  console.log(`v1 (retired): ${v1Experiment.experimentName}`);
  console.log(`v2 (current): ${v2Experiment.experimentName}`);
  console.log("");
  console.log(
    "Metric                           v1 (retired)   v2 (current)   Delta (v2 - v1)   Method"
  );
  console.log(
    "-----------------------------------------------------------------------------------------------"
  );
  console.log(
    `specificity_usefulness           ${formatPct(v1Avg.specificity_usefulness).padEnd(14)} ${formatPct(v2Avg.specificity_usefulness).padEnd(14)} ${formatDelta(v2Avg.specificity_usefulness, v1Avg.specificity_usefulness).padEnd(17)} LLM-as-judge (subjective)`
  );
  console.log(
    `invented_paths                   ${formatPct(v1Avg.invented_paths).padEnd(14)} ${formatPct(v2Avg.invented_paths).padEnd(14)} ${formatDelta(v2Avg.invented_paths, v1Avg.invented_paths).padEnd(17)} Deterministic set check`
  );
  console.log(
    `format_compliance                ${formatPct(v1Avg.format_compliance).padEnd(14)} ${formatPct(v2Avg.format_compliance).padEnd(14)} ${formatDelta(v2Avg.format_compliance, v1Avg.format_compliance).padEnd(17)} Deterministic regex check`
  );

  const usefulnessDiff = (v2Avg.specificity_usefulness - v1Avg.specificity_usefulness) * 100;
  const winner =
    usefulnessDiff > 0
      ? `v2 (current) outperforms v1 (retired) by +${usefulnessDiff.toFixed(1)} percentage points on specificity/usefulness`
      : usefulnessDiff < 0
      ? `v1 (retired) scored ${Math.abs(usefulnessDiff).toFixed(1)} percentage points higher than v2 (current) on specificity/usefulness`
      : "v1 and v2 tied on specificity/usefulness";

  console.log("");
  console.log(`Conclusion: ${winner}.`);
  console.log(
    "Caveat: specificity_usefulness is scored by an LLM-as-judge rubric (subjective model judgment, not an exact measurement); invented_paths and format_compliance are deterministic."
  );
  console.log(`Dashboard compare URL: ${compareUrl}`);
  console.log("========================================================");
}

main().catch((err) => {
  console.error("Prompt comparison eval failed:", err);
  process.exit(1);
});
