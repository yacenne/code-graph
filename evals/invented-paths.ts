#!/usr/bin/env node
import "@/lib/env/load";
import { evaluate } from "langsmith/evaluation";
import type { Client as LangSmithClient } from "langsmith";
import type { Run as QueryRun } from "langsmith/resources/runs/runs";
import { getLangSmithClient } from "@/lib/ai/client";
import {
  evaluateInventedPaths,
  type InventedPathCheckResult,
} from "@/lib/ai/invented-paths";
import { foldRepository } from "@/lib/canvas/folding";
import { env } from "@/lib/env";
import type { ParserResult } from "@/lib/parser/types";
import { createAdminClient } from "@/lib/supabase/admin";
import { getAnalysisGraphData } from "@/lib/supabase/analyses";

interface CliOptions {
  limit: number;
  days: number;
  recordFeedback: boolean;
  splicePath: string | null;
  text: string | null;
  shown: string[] | null;
  runDataset: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    limit: 20,
    days: 30,
    recordFeedback: true,
    splicePath: null,
    text: null,
    shown: null,
    runDataset: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--limit" && argv[i + 1]) {
      opts.limit = Math.max(1, Number.parseInt(argv[++i], 10) || 20);
    } else if (arg === "--days" && argv[i + 1]) {
      opts.days = Math.max(1, Number.parseInt(argv[++i], 10) || 30);
    } else if (arg === "--no-feedback") {
      opts.recordFeedback = false;
    } else if (arg === "--splice" && argv[i + 1]) {
      opts.splicePath = argv[++i];
    } else if (arg === "--text" && argv[i + 1]) {
      opts.text = argv[++i];
    } else if (arg === "--shown" && argv[i + 1]) {
      opts.shown = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--dataset") {
      opts.runDataset = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`
Usage: pnpm eval:invented-paths [options]

Options:
  --limit <n>          Maximum recent explanation runs to evaluate (default: 20)
  --days <n>           Lookback window in days for LangSmith runs (default: 30)
  --no-feedback        Skip writing invented_paths feedback back to LangSmith
  --splice <path>      Splice a made-up filename into a real explanation and run the check
  --text <prose>       Check a custom explanation string (pair with --shown)
  --shown <p1,p2,...>  Comma-separated exact paths shown to the model
  --dataset            Also run the deterministic check over a saved LangSmith dataset
`);
      process.exit(0);
    }
  }

  return opts;
}

const analysisCache = new Map<string, ParserResult | null>();

async function loadAnalysisData(analysisId: string): Promise<ParserResult | null> {
  if (analysisCache.has(analysisId)) {
    return analysisCache.get(analysisId) ?? null;
  }
  if (!env.SUPABASE_SECRET_KEY) {
    analysisCache.set(analysisId, null);
    return null;
  }
  const admin = createAdminClient();
  const stored = await getAnalysisGraphData(analysisId, admin);
  const data = stored?.data ?? null;
  analysisCache.set(analysisId, data);
  return data;
}

async function resolveShownPathsForRun(run: QueryRun): Promise<string[] | null> {
  const inputs = (run.inputs ?? {}) as Record<string, unknown>;
  if (Array.isArray(inputs.shownPaths)) {
    const list = inputs.shownPaths.filter(
      (item): item is string => typeof item === "string"
    );
    if (list.length > 0) return list;
  }

  const analysisId =
    typeof inputs.analysisId === "string" ? inputs.analysisId : null;
  if (!analysisId) return null;

  const data = await loadAnalysisData(analysisId);
  if (!data) return null;

  if (run.name === "explain_file" && typeof inputs.filePath === "string") {
    const filePath = inputs.filePath;
    const deps = data.edges
      .filter((e) => e.source === filePath)
      .map((e) => e.target);
    const dependents = data.edges
      .filter((e) => e.target === filePath)
      .map((e) => e.source);
    return Array.from(new Set([filePath, ...deps, ...dependents])).sort();
  }

  if (run.name === "explain_folder" && typeof inputs.dir === "string") {
    const dir = inputs.dir;
    const folding = foldRepository(data.files, data.edges, 24);
    const node = folding.nodeMap.get(dir);
    if (!node) return null;

    const memberPaths = new Set(node.files.map((f) => f.path));
    const incoming = data.edges.filter(
      (e) => memberPaths.has(e.target) && !memberPaths.has(e.source)
    );
    const outgoing = data.edges.filter(
      (e) => memberPaths.has(e.source) && !memberPaths.has(e.target)
    );
    const sortedFiles = [...node.files].sort(
      (a, b) =>
        b.fanIn - a.fanIn ||
        b.fanOut - a.fanOut ||
        a.path.localeCompare(b.path)
    );

    return Array.from(
      new Set([
        node.dir,
        ...sortedFiles.slice(0, 60).map((f) => f.path),
        ...incoming.slice(0, 35).flatMap((e) => [e.source, e.target]),
        ...outgoing.slice(0, 35).flatMap((e) => [e.source, e.target]),
      ])
    ).sort();
  }

  return null;
}

async function fetchRecentExplanationRuns(
  client: LangSmithClient,
  limit: number,
  days: number
): Promise<{ projectId: string; runs: QueryRun[] }> {
  const project = await client.readProject({
    projectName: env.LANGSMITH_PROJECT,
  });
  const minStartTime = new Date(
    Date.now() - days * 24 * 60 * 60 * 1000
  ).toISOString();

  const runs: QueryRun[] = [];
  for await (const run of client.runs.query({
    project_ids: [project.id],
    is_root: true,
    filter: '(name:explain_file OR name:explain_folder) AND status:success',
    min_start_time: minStartTime,
    selects: [
      "ID",
      "NAME",
      "START_TIME",
      "INPUTS",
      "OUTPUTS",
      "FEEDBACK_STATS",
      "TOTAL_TOKENS",
    ],
    page_size: limit,
  })) {
    runs.push(run);
    if (runs.length >= limit) break;
  }

  return { projectId: project.id, runs };
}

function printCheckReport(
  label: string,
  result: InventedPathCheckResult,
  shownPaths: readonly string[]
): void {
  const status = result.passed ? "PASS" : "FAIL";
  console.log(`  [${status}] ${label}`);
  console.log(
    `         score=${result.score} | checkedTokens=${result.checkedTokens.length} | shownPaths=${result.shownPathsCount}`
  );
  if (result.checkedTokens.length > 0) {
    console.log(`         tokens: ${result.checkedTokens.join(", ")}`);
  }
  if (!result.passed) {
    console.log(`         INVENTED: ${result.inventedPaths.join(", ")}`);
    console.log(
      `         shown sample (${shownPaths.length} total): ${shownPaths.slice(0, 6).join(", ")}${shownPaths.length > 6 ? ", ..." : ""}`
    );
  }
}

async function runSavedDatasetMode(
  client: LangSmithClient,
  runs: Array<{
    targetKey: string;
    content: string;
    shownPaths: string[];
  }>
): Promise<void> {
  const datasetName = "cartograph-invented-paths-check";
  let dataset;
  const exists = await client.hasDataset({ datasetName });
  if (exists) {
    dataset = await client.readDataset({ datasetName });
  } else {
    dataset = await client.createDataset(datasetName, {
      description:
        "Saved explanation samples with exact shownPaths for deterministic invented-path verification.",
    });
  }

  const existingExamples = [];
  for await (const ex of client.listExamples({ datasetId: dataset.id })) {
    existingExamples.push(ex);
  }

  if (existingExamples.length === 0 && runs.length > 0) {
    const sample = runs.slice(0, 10);
    await client.createExamples(
      sample.map((r) => ({
        dataset_id: dataset.id,
        inputs: {
          targetKey: r.targetKey,
          explanation: r.content,
          shownPaths: r.shownPaths,
        },
        outputs: { expectedPassed: true },
      }))
    );
  }

  const results = await evaluate(
    (input: { explanation: string; shownPaths: string[] }) => ({
      explanation: input.explanation,
      shownPaths: input.shownPaths,
    }),
    {
      client,
      data: datasetName,
      experimentPrefix: "invented-paths-deterministic",
      evaluators: [
        ({
          inputs,
          outputs,
        }: {
          inputs: Record<string, unknown>;
          outputs: Record<string, unknown>;
        }) => {
          const check = evaluateInventedPaths(
            String(outputs.explanation ?? ""),
            Array.isArray(inputs.shownPaths)
              ? inputs.shownPaths.filter(
                  (p): p is string => typeof p === "string"
                )
              : []
          );
          return {
            key: "invented_paths",
            score: check.score,
            value: check.passed ? "pass" : "fail",
            comment: check.summary,
          };
        },
      ],
    }
  );

  console.log(`\nDataset experiment: ${results.experimentName}`);
  console.log(`Rows evaluated: ${results.results.length}`);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  console.log("========================================================");
  console.log("Cartograph Phase 11 — Deterministic Invented-Path Check");
  console.log("========================================================\n");

  // Mode 1: Direct custom text check
  if (opts.text !== null) {
    const shown = opts.shown ?? [];
    const check = evaluateInventedPaths(opts.text, shown);
    printCheckReport("Custom explanation input", check, shown);
    if (!check.passed) {
      process.exitCode = 1;
    }
    return;
  }

  const client = getLangSmithClient();
  if (!client) {
    throw new Error(
      "LANGSMITH_API_KEY is required to query recent real explanation runs."
    );
  }

  const { projectId, runs: recentRuns } = await fetchRecentExplanationRuns(
    client,
    opts.limit,
    opts.days
  );

  // Mode 2: Splice a made-up filename into a real explanation (Acceptance check #2)
  if (opts.splicePath !== null) {
    let baseExplanation = "";
    let shownPaths: string[] = [];
    let sourceLabel = "sample";

    for (const run of recentRuns) {
      const content =
        typeof run.outputs?.content === "string" ? run.outputs.content : "";
      const resolved = await resolveShownPathsForRun(run);
      if (content && resolved) {
        baseExplanation = content;
        shownPaths = resolved;
        sourceLabel = String(
          run.inputs?.filePath ?? run.inputs?.dir ?? run.id ?? "run"
        );
        break;
      }
    }

    if (!baseExplanation) {
      baseExplanation =
        "The file `lib/ai/client.ts` constructs the wrapped OpenAI client used by `lib/ai/explain.ts`.";
      shownPaths = ["lib/ai/client.ts", "lib/ai/explain.ts"];
      sourceLabel = "fallback-example";
    }

    const splicedExplanation = `${baseExplanation}\n\nIt also delegates helper formatting to \`${opts.splicePath}\`.`;
    const check = evaluateInventedPaths(splicedExplanation, shownPaths);

    console.log(`Splicing made-up path "${opts.splicePath}" into "${sourceLabel}":`);
    printCheckReport(`Spliced explanation (${sourceLabel})`, check, shownPaths);

    if (check.passed || !check.inventedPaths.includes(opts.splicePath)) {
      console.error("\nFAILED: Spliced filename was NOT caught.");
      process.exit(1);
    }
    console.log(
      `\nPASS: Deterministic check caught spliced path "${opts.splicePath}".`
    );
    return;
  }

  // Mode 3: Live evaluator against recent real traffic in LangSmith
  if (recentRuns.length === 0) {
    console.log(
      `No completed explain_file / explain_folder runs found in project "${env.LANGSMITH_PROJECT}" in the last ${opts.days} day(s).`
    );
    return;
  }

  console.log(
    `Evaluating ${recentRuns.length} recent real explanation run(s) from LangSmith project "${env.LANGSMITH_PROJECT}":\n`
  );

  let evaluatedCount = 0;
  let passedCount = 0;
  let feedbackRecorded = 0;
  const datasetCandidates: Array<{
    targetKey: string;
    content: string;
    shownPaths: string[];
  }> = [];

  for (const run of recentRuns) {
    const runId = run.id ?? "";
    const targetKey = String(
      run.inputs?.filePath ?? run.inputs?.dir ?? run.outputs?.targetKey ?? runId
    );
    const content =
      typeof run.outputs?.content === "string" ? run.outputs.content : "";
    const cached = Boolean(run.outputs?.cached);
    const shownPaths = await resolveShownPathsForRun(run);

    if (!content || !shownPaths) {
      console.log(
        `  [SKIP] ${targetKey} (run ${runId.slice(0, 8)}): missing output content or shownPaths`
      );
      continue;
    }

    const check = evaluateInventedPaths(content, shownPaths);
    evaluatedCount++;
    if (check.passed) passedCount++;

    datasetCandidates.push({ targetKey, content, shownPaths });

    const label = `${targetKey} (${run.name}, ${cached ? "cached" : "live"}, run ${runId.slice(0, 8)})`;
    printCheckReport(label, check, shownPaths);

    const hasExistingFeedback = Boolean(
      run.feedback_stats && "invented_paths" in run.feedback_stats
    );
    if (opts.recordFeedback && runId && !hasExistingFeedback) {
      await client.createFeedback({
        runId,
        sessionId: projectId,
        key: "invented_paths",
        score: check.score,
        value: check.passed ? "pass" : "fail",
        comment: check.summary,
      });
      feedbackRecorded++;
    }
  }

  const pct =
    evaluatedCount > 0
      ? ((passedCount / evaluatedCount) * 100).toFixed(1)
      : "0.0";

  console.log("\n--------------------------------------------------------");
  console.log(
    `Invented-path check score: ${passedCount} / ${evaluatedCount} (${pct}%) passed`
  );
  if (opts.recordFeedback) {
    console.log(
      `LangSmith feedback recorded on ${feedbackRecorded} unscored live run(s).`
    );
  }
  console.log("--------------------------------------------------------");

  if (opts.runDataset && datasetCandidates.length > 0) {
    await runSavedDatasetMode(client, datasetCandidates);
  }
}

main().catch((err) => {
  console.error("Invented-path evaluation failed:", err);
  process.exit(1);
});
