// The generic-cli engine: spawn the binary, pass the rendered prompt via stdin or argv,
// and stream stdout as `content` deltas. This is the universal fallback every provider
// can fall back to, and the basis for the generic-cli adapter.

import { randomUUID } from "node:crypto";
import { spawnStream } from "./runner.ts";
import type { ProcessEvent } from "./runner.ts";
import { renderPrompt } from "./context.ts";
import type {
  AgentAdapter,
  AgentEntry,
  AgentProvider,
  ChatRequest,
  RunContext,
  RuntimeEvent,
} from "./types.ts";

export const MAX_ARG_PROMPT_BYTES = 128 * 1024;

/**
 * Native CLI args for a request's model / effort selection, via the provider's declared
 * arg-builders. Empty when unset or when the provider doesn't support that knob — so an
 * omitted model leaves the CLI on its own default. Shared by every engine; provider
 * knowledge stays declarative (no per-provider switch in the engines).
 */
export function modelInjectionArgs(
  provider: AgentProvider,
  options: ChatRequest["options"],
): string[] {
  const args: string[] = [];
  if (options?.model && provider.modelArgs) args.push(...provider.modelArgs(options.model));
  if (options?.effort && provider.effortArgs) args.push(...provider.effortArgs(options.effort));
  return args;
}

/** Native permission arguments for one request. Read-only wins and fails closed when the
 * provider cannot enforce it; merely omitting auto-edit flags is not a safety boundary. */
export function permissionInjectionArgs(
  provider: AgentProvider,
  options: ChatRequest["options"],
): string[] | undefined {
  if (options?.readOnly) return provider.readOnlyArgs?.length ? [...provider.readOnlyArgs] : undefined;
  return options?.autoEdit ? [...(provider.autoEditArgs ?? [])] : [];
}

/** Wrap a provider's static metadata into a generic-cli AgentAdapter. */
export function createGenericCliAdapter(provider: AgentProvider): AgentAdapter {
  return {
    provider,
    buildPrompt(request: ChatRequest): Promise<string> {
      return Promise.resolve(renderPrompt(request));
    },
    run(request: ChatRequest, entry: AgentEntry, context?: RunContext): AsyncIterable<RuntimeEvent> {
      return runGenericCli(provider, request, entry, context);
    },
  };
}

export async function* runGenericCli(
  provider: AgentProvider,
  request: ChatRequest,
  entry: AgentEntry,
  context: RunContext = {},
): AsyncIterable<RuntimeEvent> {
  const sessionId = context.sessionId ?? randomUUID();
  yield { type: "start", sessionId, provider: provider.id };

  if (!entry.available || !entry.path) {
    yield {
      type: "error",
      error: entry.reason ?? `${provider.displayName} is not available on this machine.`,
      code: "agent_unavailable",
    };
    return;
  }

  const prompt = renderPrompt(request);
  const permissionArgs = permissionInjectionArgs(provider, request.options);
  if (permissionArgs === undefined) {
    yield {
      type: "error",
      error: `${provider.displayName} does not declare a provider-native read-only mode.`,
      code: "read_only_unsupported",
    };
    return;
  }
  const promptMode = provider.promptMode ?? "stdin";

  if (promptMode === "argument" && Buffer.byteLength(prompt, "utf8") > MAX_ARG_PROMPT_BYTES) {
    yield {
      type: "error",
      error: `Prompt exceeds maximum argument size. Please use a provider that supports stdin.`,
      code: "prompt_too_long",
    };
    return;
  }

  const args = [...(provider.defaultArgs ?? []), ...permissionArgs, ...modelInjectionArgs(provider, request.options)];
  if (promptMode === "argument") args.push(prompt);

  let full = "";
  let stderr = "";
  let failed = false;

  for await (const event of spawnStream(entry.path, args, {
    input: promptMode === "stdin" ? prompt : undefined,
    cwd: request.options?.cwd,
    timeoutMs: request.options?.timeoutMs,
    maxOutputBytes: request.options?.maxOutputChars,
    env: context.env,
    signal: context.signal,
  })) {
    if (event.type === "stdout") {
      context.onActivity?.();
      full += event.chunk;
      yield { type: "content", delta: event.chunk };
    } else if (event.type === "stderr") {
      context.onActivity?.();
      stderr += event.chunk;
    } else {
      const failure = classifyExit(event, stderr);
      if (failure) {
        failed = true;
        yield failure;
      }
    }
  }

  if (!failed) {
    yield { type: "done", message: full };
  }
}

export type ExitEvent = Extract<ProcessEvent, { type: "exit" }>;

/** Map a process exit (timeout / cancel / output cap / non-zero) onto an error event. */
export function classifyExit(event: ExitEvent, stderr: string): RuntimeEvent | null {
  if (event.cancelled) return { type: "error", error: "Run cancelled by caller.", code: "cancelled" };
  if (event.timedOut) return { type: "error", error: "Agent process timed out.", code: "timeout" };
  if (event.outputLimited)
    return { type: "error", error: "Agent exceeded the maximum output size.", code: "output_limit" };
  if (event.error) return { type: "error", error: event.error, code: "spawn_failed" };
  const cliError = detectCliError(stderr);
  if (cliError) return { type: "error", error: cliError, code: "cli_error" };
  if (event.code !== 0 && event.code !== null) {
    const detail = stderr.trim() || `Process exited with code ${event.code}.`;
    return { type: "error", error: detail, code: "spawn_failed" };
  }
  return null;
}

function detectCliError(stderr: string): string | null {
  const detail = stderr.trim();
  if (!detail) return null;
  if (/^CLI error:/im.test(detail)) return detail;
  if (/bubbletea:.*(?:open(?:ing)?|could not open).*TTY/im.test(detail)) return detail;
  if (/\/dev\/tty/im.test(detail)) return detail;
  return null;
}
