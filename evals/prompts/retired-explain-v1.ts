/**
 * Retired v1 explanation prompt kept strictly inside `evals/` for offline
 * prompt-version comparison against the current production prompt in `lib/ai/prompts.ts`.
 * Never import this file from application code (`app/`, `components/`, or `lib/`).
 */
export function buildRetiredFileExplanationMessagesV1(params: {
  filePath: string;
  sourceCode: string;
  truncated: boolean;
}) {
  return [
    {
      role: "system" as const,
      content:
        "You are a helpful coding assistant. Summarize what the given TypeScript or JavaScript file does in a concise paragraph.",
    },
    {
      role: "user" as const,
      content: `Summarize ${params.filePath}${params.truncated ? " (truncated)" : ""}:\n\n${params.sourceCode}`,
    },
  ];
}
