import * as fs from "node:fs";
import * as path from "node:path";
import type { Client as LangSmithClient } from "langsmith";
import { DEFAULT_ADAPTERS } from "@/lib/adapters";
import { parseRepository } from "@/lib/parser";

export const EXPLAIN_DATASET_NAME = "cartograph-explain-prompts";
const MAX_SOURCE_CHARS = 12_000;
const TARGET_EXAMPLE_COUNT = 10;

export interface ExplainDatasetExampleInput {
  filePath: string;
  framework: string;
  role: string;
  lines: number;
  fanIn: number;
  fanOut: number;
  dependencies: Array<{ path: string; role?: string }>;
  dependents: Array<{ path: string; role?: string }>;
  sourceCode: string;
  truncated: boolean;
  shownPaths: string[];
}

export interface ExplainDatasetExampleOutput {
  repo: string;
  targetPath: string;
}

export async function buildExplainDatasetExamples(): Promise<
  Array<{
    inputs: ExplainDatasetExampleInput;
    outputs: ExplainDatasetExampleOutput;
  }>
> {
  const rootDir = process.cwd();
  const parsed = await parseRepository(rootDir, { adapters: DEFAULT_ADAPTERS });
  const fileMap = new Map(parsed.files.map((f) => [f.path, f]));

  // Prefer files with both incoming and outgoing edges so neighbour grounding is meaningful
  const candidates = [...parsed.files]
    .filter((f) => f.fanIn > 0 || f.fanOut > 0)
    .sort(
      (a, b) =>
        Math.min(b.fanIn, 3) +
        Math.min(b.fanOut, 3) -
        (Math.min(a.fanIn, 3) + Math.min(a.fanOut, 3)) ||
        b.fanIn + b.fanOut - (a.fanIn + a.fanOut) ||
        a.path.localeCompare(b.path)
    );

  const selected: Array<{
    inputs: ExplainDatasetExampleInput;
    outputs: ExplainDatasetExampleOutput;
  }> = [];

  for (const file of candidates) {
    if (selected.length >= TARGET_EXAMPLE_COUNT) break;

    const absPath = path.join(rootDir, file.path);
    if (!fs.existsSync(absPath)) continue;

    const fullText = fs.readFileSync(absPath, "utf-8");
    if (!fullText.trim()) continue;

    const truncated = fullText.length > MAX_SOURCE_CHARS;
    const sourceCode = truncated
      ? fullText.slice(0, MAX_SOURCE_CHARS)
      : fullText;

    const dependencies = Array.from(
      new Set(
        parsed.edges
          .filter((e) => e.source === file.path)
          .map((e) => e.target)
      )
    )
      .sort()
      .map((depPath) => ({
        path: depPath,
        role: fileMap.get(depPath)?.role,
      }));

    const dependents = Array.from(
      new Set(
        parsed.edges
          .filter((e) => e.target === file.path)
          .map((e) => e.source)
      )
    )
      .sort()
      .map((depPath) => ({
        path: depPath,
        role: fileMap.get(depPath)?.role,
      }));

    const shownPaths = Array.from(
      new Set([
        file.path,
        ...dependencies.map((d) => d.path),
        ...dependents.map((d) => d.path),
      ])
    ).sort();

    selected.push({
      inputs: {
        filePath: file.path,
        framework: parsed.framework || "generic",
        role: file.role ?? "generic",
        lines: file.lines,
        fanIn: file.fanIn,
        fanOut: file.fanOut,
        dependencies,
        dependents,
        sourceCode,
        truncated,
        shownPaths,
      },
      outputs: {
        repo: "yacenne/code-graph",
        targetPath: file.path,
      },
    });
  }

  if (selected.length === 0) {
    throw new Error("Could not build any explanation evaluation examples.");
  }

  return selected;
}

export async function ensureExplainDataset(
  client: LangSmithClient,
  refresh = false
): Promise<{ datasetId: string; exampleCount: number }> {
  const exists = await client.hasDataset({ datasetName: EXPLAIN_DATASET_NAME });

  if (exists && !refresh) {
    const dataset = await client.readDataset({
      datasetName: EXPLAIN_DATASET_NAME,
    });
    const existing = [];
    for await (const ex of client.listExamples({ datasetId: dataset.id })) {
      existing.push(ex);
    }
    if (existing.length >= TARGET_EXAMPLE_COUNT) {
      return { datasetId: dataset.id, exampleCount: existing.length };
    }
  }

  if (exists && refresh) {
    const old = await client.readDataset({ datasetName: EXPLAIN_DATASET_NAME });
    await client.deleteDataset({ datasetId: old.id });
  }

  const examples = await buildExplainDatasetExamples();
  const dataset =
    exists && !refresh
      ? await client.readDataset({ datasetName: EXPLAIN_DATASET_NAME })
      : await client.createDataset(EXPLAIN_DATASET_NAME, {
          description:
            "Shared file-explanation dataset for side-by-side prompt version comparison experiments.",
        });

  if (exists && !refresh) {
    const existing = [];
    for await (const ex of client.listExamples({ datasetId: dataset.id })) {
      existing.push(ex);
    }
    if (existing.length > 0) {
      await client.deleteExamples(existing.map((e) => e.id));
    }
  }

  await client.createExamples(
    examples.map((ex) => ({
      dataset_id: dataset.id,
      inputs: ex.inputs,
      outputs: ex.outputs,
    }))
  );

  return { datasetId: dataset.id, exampleCount: examples.length };
}
