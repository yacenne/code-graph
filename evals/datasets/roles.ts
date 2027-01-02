import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Client as LangSmithClient } from "langsmith";
import { DEFAULT_ADAPTERS } from "@/lib/adapters";
import { ALLOWED_AI_ROLES, type AllowedAiRole } from "@/lib/ai/prompts";
import { parseRepository } from "@/lib/parser";
import type { ParserResult } from "@/lib/parser/types";
import {
  fetchGitHubRepositoryArchive,
  parseGitHubRepoUrl,
} from "@/lib/pipeline/github";

export const ROLE_DATASET_NAME = "cartograph-role-accuracy";
const MAX_SOURCE_CHARS = 8_000;

/**
 * Maps conventional adapter roles to the exact subset of roles the AI
 * classifier is permitted to return. Structural/routable roles (page, route,
 * controller, middleware, module, etc.) are intentionally excluded.
 */
const ADAPTER_ROLE_TO_ALLOWED_AI_ROLE: Record<string, AllowedAiRole> = {
  components: "component",
  component: "component",
  services: "service",
  service: "service",
  models: "model",
  model: "model",
  hooks: "hook",
  hook: "hook",
  config: "config",
  configs: "config",
  repository: "repository",
  repositories: "repository",
  util: "util",
  utils: "util",
};

const ALLOWED_ROLE_SET = new Set<string>(ALLOWED_AI_ROLES);

export interface RoleDatasetExampleInput {
  filePath: string;
  framework: string;
  dependencies: string[];
  dependents: string[];
  sourceCode: string;
}

export interface RoleDatasetExampleOutput {
  expectedRole: AllowedAiRole;
  adapterRole: string;
  repo: string;
}

export interface BuiltRoleExample {
  inputs: RoleDatasetExampleInput;
  outputs: RoleDatasetExampleOutput;
}

function collectEligibleExamplesFromRepo(
  repoLabel: string,
  rootDir: string,
  parsed: ParserResult,
  perRoleCap: Record<string, number>
): BuiltRoleExample[] {
  const counts = new Map<AllowedAiRole, number>();
  const collected: BuiltRoleExample[] = [];

  // Sort deterministically by connectivity then path
  const sortedFiles = [...parsed.files].sort(
    (a, b) =>
      b.fanIn + b.fanOut - (a.fanIn + a.fanOut) || a.path.localeCompare(b.path)
  );

  for (const file of sortedFiles) {
    if (!file.role || file.roleSource === "ai") continue;
    const mapped = ADAPTER_ROLE_TO_ALLOWED_AI_ROLE[file.role];
    if (!mapped || !ALLOWED_ROLE_SET.has(mapped)) continue;

    const cap = perRoleCap[mapped] ?? 20;
    const current = counts.get(mapped) ?? 0;
    if (current >= cap) continue;

    const absPath = path.join(rootDir, file.path);
    if (!fs.existsSync(absPath)) continue;

    const rawSource = fs.readFileSync(absPath, "utf-8");
    if (!rawSource.trim()) continue;

    const dependencies = Array.from(
      new Set(
        parsed.edges
          .filter((e) => e.source === file.path)
          .map((e) => e.target)
      )
    ).sort();
    const dependents = Array.from(
      new Set(
        parsed.edges
          .filter((e) => e.target === file.path)
          .map((e) => e.source)
      )
    ).sort();

    collected.push({
      inputs: {
        filePath: file.path,
        framework: parsed.framework || "generic",
        dependencies,
        dependents,
        sourceCode: rawSource.slice(0, MAX_SOURCE_CHARS),
      },
      outputs: {
        expectedRole: mapped,
        adapterRole: file.role,
        repo: repoLabel,
      },
    });
    counts.set(mapped, current + 1);
  }

  return collected;
}

async function parsePublicRepoExamples(
  repoUrl: string,
  perRoleCap: Record<string, number>
): Promise<BuiltRoleExample[]> {
  const parsedUrl = parseGitHubRepoUrl(repoUrl);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cartograph-role-eval-"));
  try {
    await fetchGitHubRepositoryArchive(parsedUrl, tmpDir);
    const parsed = await parseRepository(tmpDir, { adapters: DEFAULT_ADAPTERS });
    return collectEligibleExamplesFromRepo(
      parsedUrl.fullName,
      tmpDir,
      parsed,
      perRoleCap
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Builds >= 30 held-out examples from real parsed repositories where
 * conventional framework adapters assigned a non-structural role inside ALLOWED_AI_ROLES.
 */
export async function buildHeldOutRoleExamples(): Promise<BuiltRoleExample[]> {
  const localRoot = process.cwd();
  const localParsed = await parseRepository(localRoot, {
    adapters: DEFAULT_ADAPTERS,
  });
  const localExamples = collectEligibleExamplesFromRepo(
    "yacenne/code-graph",
    localRoot,
    localParsed,
    { component: 14, config: 3 }
  );

  const [nestExamples, taxonomyExamples, expressExamples] = await Promise.all([
    parsePublicRepoExamples("https://github.com/brocoders/nestjs-boilerplate", {
      service: 15,
    }),
    parsePublicRepoExamples("https://github.com/shadcn-ui/taxonomy", {
      component: 4,
      config: 4,
    }),
    parsePublicRepoExamples(
      "https://github.com/gothinkster/node-express-realworld-example-app",
      { model: 4, config: 2, service: 2 }
    ),
  ]);

  const all = [
    ...localExamples,
    ...nestExamples,
    ...taxonomyExamples,
    ...expressExamples,
  ];

  if (all.length < 30) {
    throw new Error(
      `Expected at least 30 eligible role examples, collected only ${all.length}.`
    );
  }

  return all;
}

/**
 * Ensures the LangSmith held-out role dataset exists with >= 30 examples.
 */
export async function ensureRoleDataset(
  client: LangSmithClient,
  refresh = false
): Promise<{ datasetId: string; exampleCount: number }> {
  const exists = await client.hasDataset({ datasetName: ROLE_DATASET_NAME });

  if (exists && !refresh) {
    const dataset = await client.readDataset({
      datasetName: ROLE_DATASET_NAME,
    });
    const existing = [];
    for await (const ex of client.listExamples({ datasetId: dataset.id })) {
      existing.push(ex);
    }
    if (existing.length >= 30) {
      return { datasetId: dataset.id, exampleCount: existing.length };
    }
  }

  if (exists && refresh) {
    const old = await client.readDataset({ datasetName: ROLE_DATASET_NAME });
    await client.deleteDataset({ datasetId: old.id });
  }

  const examples = await buildHeldOutRoleExamples();
  const dataset = exists && !refresh
    ? await client.readDataset({ datasetName: ROLE_DATASET_NAME })
    : await client.createDataset(ROLE_DATASET_NAME, {
        description:
          "Held-out files whose conventional adapter role belongs to ALLOWED_AI_ROLES; role is hidden from the model during evaluation.",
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
