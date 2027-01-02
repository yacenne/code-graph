import type { SupabaseClient } from "@supabase/supabase-js";
import type { Edge, FileNode } from "@/lib/parser/types";
import {
  createTracedOperation,
  getAIClient,
  PINNED_CLASSIFY_MODEL,
} from "./client";
import { fetchGitHubFileContent } from "./github-content";
import {
  ALLOWED_AI_ROLES,
  buildClassifyRoleMessages,
  type AllowedAiRole,
} from "./prompts";

const ALLOWED_ROLE_SET = new Set<string>(ALLOWED_AI_ROLES);

export interface ClassifyFileResult {
  path: string;
  role: AllowedAiRole;
  cached: boolean;
  model: string;
}

export function isUnidentifiedRole(role?: string | null): boolean {
  return !role || role === "generic" || role === "core";
}

export function parseAllowedRole(raw: string): AllowedAiRole {
  const trimmed = raw.trim();
  try {
    const cleaned = trimmed
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```$/i, "")
      .trim();
    const parsed = JSON.parse(cleaned) as { role?: unknown };
    if (typeof parsed.role === "string") {
      const candidate = parsed.role.trim().toLowerCase();
      if (ALLOWED_ROLE_SET.has(candidate)) {
        return candidate as AllowedAiRole;
      }
    }
  } catch {
    // Fall back to token scan below
  }

  const lower = trimmed.toLowerCase();
  for (const allowed of ALLOWED_AI_ROLES) {
    if (new RegExp(`\\b${allowed}\\b`).test(lower)) {
      return allowed;
    }
  }

  throw new Error(
    `Model returned no valid non-structural role (received: ${trimmed.slice(0, 60) || "empty"}).`
  );
}

async function readCachedFileRole(
  supabase: SupabaseClient,
  params: {
    analysisId: string;
    fileId: string;
    contentHash: string;
    model: string;
  }
): Promise<AllowedAiRole | null> {
  // Scope role cache strictly to the exact analysis + file + contentHash + model
  // so path, framework, and graph-neighbour context remain compatible.
  const { data: exact } = await supabase
    .from("file_roles")
    .select("role, source, content_hash, model")
    .eq("analysis_id", params.analysisId)
    .eq("file_id", params.fileId)
    .maybeSingle();

  if (
    exact &&
    exact.source === "ai" &&
    exact.content_hash === params.contentHash &&
    exact.model === params.model &&
    ALLOWED_ROLE_SET.has(exact.role)
  ) {
    return exact.role as AllowedAiRole;
  }

  return null;
}

async function persistFileRole(
  supabase: SupabaseClient,
  params: {
    organizationId: string;
    analysisId: string;
    fileId: string;
    role: AllowedAiRole;
    contentHash: string;
    model: string;
  }
): Promise<void> {
  // Guard against re-analysis replacing the file row mid-flight
  const { data: currentFile, error: fileCheckErr } = await supabase
    .from("files")
    .select("id, hash")
    .eq("analysis_id", params.analysisId)
    .eq("id", params.fileId)
    .maybeSingle();

  if (fileCheckErr || !currentFile || currentFile.hash !== params.contentHash) {
    throw new Error("File snapshot changed during role classification; skipping write.");
  }

  const { data: existingRole } = await supabase
    .from("file_roles")
    .select("role, source")
    .eq("analysis_id", params.analysisId)
    .eq("file_id", params.fileId)
    .maybeSingle();

  if (
    existingRole &&
    existingRole.source === "adapter" &&
    !isUnidentifiedRole(existingRole.role)
  ) {
    throw new Error("File already has an adapter-assigned role; skipping AI overwrite.");
  }

  const { error } = await supabase.from("file_roles").upsert(
    {
      organization_id: params.organizationId,
      analysis_id: params.analysisId,
      file_id: params.fileId,
      role: params.role,
      source: "ai",
      content_hash: params.contentHash,
      model: params.model,
    },
    { onConflict: "analysis_id,file_id" }
  );

  if (error) {
    throw new Error(`Failed to persist AI file role: ${error.message}`);
  }
}

export async function classifyUnidentifiedFile(params: {
  supabase: SupabaseClient;
  organizationId: string;
  analysisId: string;
  fileId: string;
  file: FileNode;
  edges: readonly Edge[];
  framework: string;
  repoUrl: string;
  commitHash: string | null;
  branch: string | null;
}): Promise<ClassifyFileResult> {
  const {
    supabase,
    organizationId,
    analysisId,
    fileId,
    file,
    edges,
    framework,
    repoUrl,
    commitHash,
    branch,
  } = params;

  const model = PINNED_CLASSIFY_MODEL;

  const runTraced = createTracedOperation(
    "classify_file_role",
    async (traceInput: {
      analysisId: string;
      filePath: string;
      contentHash: string;
      model: string;
    }): Promise<ClassifyFileResult> => {
      // Cache read strictly inside the traced call so cache hits show 0 tokens
      const cachedRole = await readCachedFileRole(supabase, {
        analysisId: traceInput.analysisId,
        fileId,
        contentHash: traceInput.contentHash,
        model: traceInput.model,
      });

      if (cachedRole) {
        // Ensure current analysis row reflects the cached role
        await persistFileRole(supabase, {
          organizationId,
          analysisId,
          fileId,
          role: cachedRole,
          contentHash: traceInput.contentHash,
          model: traceInput.model,
        });

        return {
          path: traceInput.filePath,
          role: cachedRole,
          cached: true,
          model: traceInput.model,
        };
      }

      const ref = commitHash || branch || "main";
      const fetched = await fetchGitHubFileContent(repoUrl, ref, file.path);

      const dependencies = edges
        .filter((e) => e.source === file.path)
        .map((e) => e.target);
      const dependents = edges
        .filter((e) => e.target === file.path)
        .map((e) => e.source);

      const messages = buildClassifyRoleMessages({
        filePath: file.path,
        framework,
        dependencies,
        dependents,
        sourceCode: fetched.content,
      });

      const completion = await getAIClient().chat.completions.create({
        model,
        messages,
        temperature: 0,
        max_tokens: 60,
      });

      const rawText = completion.choices[0]?.message?.content ?? "";
      const role = parseAllowedRole(rawText);

      await persistFileRole(supabase, {
        organizationId,
        analysisId,
        fileId,
        role,
        contentHash: traceInput.contentHash,
        model,
      });

      return {
        path: traceInput.filePath,
        role,
        cached: false,
        model,
      };
    },
    { targetType: "classify", model }
  );

  return runTraced({
    analysisId,
    filePath: file.path,
    contentHash: file.hash,
    model,
  });
}
