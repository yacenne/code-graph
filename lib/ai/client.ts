import OpenAI from "openai";
import { Client as LangSmithClient } from "langsmith";
import { traceable, type TraceableFunction } from "langsmith/traceable";
import { wrapOpenAI } from "langsmith/wrappers/openai";
import { env } from "@/lib/env";

const GEMINI_OPENAI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta/openai/";

/**
 * Pinned Gemini model versions — never moving aliases like `-latest`.
 * Changing either string invalidates only that model's cache entries.
 */
export const PINNED_EXPLAIN_MODEL = "gemini-3.5-flash-lite" as const;
export const PINNED_CLASSIFY_MODEL = "gemini-3.5-flash-lite" as const;

export interface TracingStatus {
  configured: boolean;
  project: string;
}

let cachedGeminiKey: string | undefined;
let cachedLangSmithKey: string | undefined;
let cachedLangSmithEndpoint: string | undefined;
let cachedLangSmithClient: LangSmithClient | undefined;
let cachedWrappedOpenAI: ReturnType<typeof wrapOpenAI<OpenAI>> | undefined;

interface PendingFeedback {
  runId: string;
  key: string;
  score: number;
  value?: string;
  comment?: string;
}

const pendingFeedbackQueue: PendingFeedback[] = [];

export function getLangSmithClient(): LangSmithClient | undefined {
  const apiKey = env.LANGSMITH_API_KEY;
  if (!apiKey) {
    return undefined;
  }

  const endpoint = env.LANGSMITH_ENDPOINT;
  if (
    cachedLangSmithClient &&
    cachedLangSmithKey === apiKey &&
    cachedLangSmithEndpoint === endpoint
  ) {
    return cachedLangSmithClient;
  }

  cachedLangSmithKey = apiKey;
  cachedLangSmithEndpoint = endpoint;
  cachedLangSmithClient = new LangSmithClient({
    apiKey,
    ...(endpoint ? { apiUrl: endpoint } : {}),
  });

  // Reset wrapped OpenAI client if LangSmith client changed
  cachedWrappedOpenAI = undefined;
  return cachedLangSmithClient;
}

/**
 * Reports whether LangSmith tracing is configured with an API key.
 * When false, AI calls still execute normally without tracing.
 */
export function getTracingStatus(): TracingStatus {
  return {
    configured: Boolean(env.LANGSMITH_API_KEY),
    project: env.LANGSMITH_PROJECT,
  };
}

/**
 * The single place in the codebase that constructs the OpenAI SDK client.
 * Wrapped with LangSmith so every model call through it is traced when configured.
 */
export function getAIClient() {
  const geminiKey = env.GEMINI_API_KEY;
  if (!geminiKey) {
    throw new Error(
      'Missing "GEMINI_API_KEY" in environment. Add it to .env.local to enable explanations and role classification.'
    );
  }

  const langsmithClient = getLangSmithClient();

  if (
    cachedWrappedOpenAI &&
    cachedGeminiKey === geminiKey &&
    cachedLangSmithKey === env.LANGSMITH_API_KEY
  ) {
    return cachedWrappedOpenAI;
  }

  const rawClient = new OpenAI({
    apiKey: geminiKey,
    baseURL: GEMINI_OPENAI_BASE_URL,
  });

  cachedGeminiKey = geminiKey;
  cachedWrappedOpenAI = wrapOpenAI(rawClient, {
    client: langsmithClient,
    project_name: env.LANGSMITH_PROJECT,
    tracingEnabled: Boolean(langsmithClient),
  });

  return cachedWrappedOpenAI;
}

/**
 * Wraps an operation in a LangSmith traceable chain so cache reads happen
 * inside the traced run and cache hits record as runs with zero model tokens.
 */
export function createTracedOperation<
  Func extends (...args: never[]) => Promise<unknown>,
>(
  name: string,
  fn: Func,
  metadata?: Record<string, unknown>
): TraceableFunction<Func> {
  const langsmithClient = getLangSmithClient();
  return traceable(fn, {
    name,
    run_type: "chain",
    client: langsmithClient,
    project_name: env.LANGSMITH_PROJECT,
    tracingEnabled: Boolean(langsmithClient),
    ...(metadata ? { metadata } : {}),
  });
}

/**
 * Queues a feedback item to be attached to a traced run once trace batches flush.
 */
export function queueRunFeedback(feedback: PendingFeedback): void {
  if (!env.LANGSMITH_API_KEY) return;
  pendingFeedbackQueue.push(feedback);
}

/**
 * Flushes pending LangSmith trace batches and queued live-evaluator feedback
 * before a Next.js route response completes.
 * Returns true when trace delivery succeeded, false if unconfigured or failed.
 */
export async function flushTraces(): Promise<boolean> {
  const client = getLangSmithClient();
  if (!client) {
    pendingFeedbackQueue.length = 0;
    return false;
  }
  let delivered = true;
  try {
    await client.awaitPendingTraceBatches();
  } catch {
    // Never fail an application response because trace delivery failed
    delivered = false;
  }

  if (pendingFeedbackQueue.length === 0) return delivered;
  const items = pendingFeedbackQueue.splice(0, pendingFeedbackQueue.length);
  let sessionId: string | undefined;
  try {
    const project = await client.readProject({
      projectName: env.LANGSMITH_PROJECT,
    });
    sessionId = project.id;
  } catch {
    // Non-fatal if project lookup fails
  }
  if (!sessionId) return delivered;

  await Promise.allSettled(
    items.map((item) =>
      client.createFeedback({
        runId: item.runId,
        sessionId,
        key: item.key,
        score: item.score,
        value: item.value,
        comment: item.comment,
      })
    )
  );
  return delivered;
}
