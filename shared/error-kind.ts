import type { RunErrorKind } from "./schema";

export type RunErrorPhase =
  | "script"
  | "pre_run"
  | "daemon"
  | "provider"
  | "agent"
  | "target"
  | "unknown";

export interface ClassifyRunErrorInput {
  /** Structured execution phase / origin of the failure. */
  phase?: RunErrorPhase;
  /** Structured timeout flag (script / preRun / agent). */
  timedOut?: boolean;
  /** Structured process spawn failure flag (ENOENT / EACCES / etc.). */
  spawnError?: boolean;
  /** Structured status returned by PaseoAgentHandle.waitForFinish(). */
  waitStatus?: string;
  /** Raw error string or Error object for fallback matching on Agent/Provider failures. */
  error?: unknown;
}

const DAEMON_UNAVAILABLE_RE =
  /(?:\bdaemon\s+client\s+(?:is\s+)?(?:closed|disposed)\b|\btransport\s+(?:closed|not\s+connected)\b|\bwebsocket\s+(?:not\s+open|closed)\b|\b(?:managing\s+)?daemon\s+(?:is\s+)?(?:not\s+(?:reachable|connected|ready)|offline|disconnected|unavailable)\b|\bpaseo\s+daemon\b[^\n]*(?:not\s+reachable|not\s+ready|disconnected|unavailable|offline)|\beconnrefused\b|\beconnreset\b|\bsocket\s+hang\s+up\b)/i;

const RATE_LIMIT_RE =
  /(?:\b429\b|\brate[\s_-]?limit(?:ed|s|ing)?\b|\btoo\s+many\s+requests\b|\busage[\s_-]?limit\b|\bquota\b|\boverloaded\b)/i;

const AUTH_ERROR_RE =
  /(?:\b401\b|\b403\b|\bunauthorized\b|\bauthentication\b|\binvalid[\s_-]?api[\s_-]?key\b|\bapi[\s_-]?key\b[^\n]*(?:invalid|expired|missing|revoked))/i;

const CONTEXT_OVERFLOW_RE =
  /(?:\bcontext[\s_-]?length\b|\bmaximum\s+context\b|\bprompt\s+is\s+too\s+long\b|\btoken\s+limit\b|\bcontext\s+window\b|\bexceed(?:s|ed)?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:context|token)\b)/i;

const PROVIDER_ERROR_RE =
  /(?:\bprovider\b|\bmodel\b|\bupstream\b|\bapi\s+error\b|\b(?:http|status|code|error)[\s:/=-]*5\d\d\b|\binternal\s+server\s+error\b|\bservice\s+unavailable\b|\bbad\s+gateway\b|\bgateway\s+timeout\b|模型)/i;

export function formatErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  if (error == null) return "";
  return String(error);
}

/**
 * Classifies a failed automation run into a structured `RunErrorKind`.
 * Structured execution signals always take precedence over text matching;
 * regex fallback applies only to Agent/Provider-side failures.
 */
export function classifyRunError(input: ClassifyRunErrorInput): RunErrorKind {
  // 1. Structured signals (always win over message heuristics)
  if (input.timedOut || input.waitStatus === "timeout") {
    return "timeout";
  }
  if (input.spawnError) {
    return "spawn_error";
  }
  if (input.waitStatus === "permission") {
    return "permission_blocked";
  }
  if (input.phase === "script") {
    return "script_error";
  }
  if (input.phase === "pre_run") {
    return "pre_run_error";
  }
  if (input.phase === "daemon") {
    return "daemon_unavailable";
  }
  if (input.phase === "target") {
    return "target_unavailable";
  }
  if (input.phase === "unknown") {
    return "unknown";
  }

  // 2. Text fallback (Agent / Provider errors only, case-insensitive)
  const text = formatErrorMessage(input.error).trim();
  if (text) {
    if (DAEMON_UNAVAILABLE_RE.test(text)) {
      return "daemon_unavailable";
    }
    if (RATE_LIMIT_RE.test(text)) {
      return "rate_limit";
    }
    if (AUTH_ERROR_RE.test(text)) {
      return "auth_error";
    }
    if (CONTEXT_OVERFLOW_RE.test(text)) {
      return "context_overflow";
    }
  }

  if (
    input.phase === "provider" ||
    input.waitStatus === "error" ||
    (text !== "" && PROVIDER_ERROR_RE.test(text))
  ) {
    return "provider_error";
  }

  return "unknown";
}
