import {
  assertJsonArray,
  assertJsonObject,
  encodeRepoPath,
  excerptBody,
  extractStringLabels,
  fetchTriggerJson,
  isBotAccount,
  normalizeActionConclusion,
  pickRequestOptions,
  pollJsonEndpoint,
  TriggerApiError,
  type ConnectionTestOutcome,
  type ObservedTriggerItem,
  type PollResourceOutcome,
  type PollResourceRequest,
  type TriggerAdapter,
  type TriggerRequestOptions,
} from "./types";

interface GitHubUser { login?: string; type?: string }
interface GitHubIssue {
  number: number; title?: string; state?: string; html_url?: string; body?: string | null;
  comments?: number; created_at?: string; updated_at?: string; user?: GitHubUser | null;
  labels?: unknown[]; pull_request?: unknown;
}
interface GitHubPullRequest extends Omit<GitHubIssue, "comments" | "pull_request"> {
  draft?: boolean; merged_at?: string | null; base?: { ref?: string } | null;
}
interface GitHubWorkflowRun {
  id: number; name?: string; display_title?: string; run_number?: number; status?: string;
  conclusion?: string | null; head_branch?: string; html_url?: string; created_at?: string;
  updated_at?: string; actor?: GitHubUser | null;
}
interface GitHubRelease {
  id: number; tag_name?: string; name?: string | null; draft?: boolean; prerelease?: boolean;
  html_url?: string; body?: string | null; created_at?: string; published_at?: string | null;
  author?: GitHubUser | null;
}

const resolveGitHubApiBase = (baseUrl: string) => {
  const cleaned = baseUrl.replace(/\/+$/, "");
  return cleaned === "https://api.github.com" || /\/api\/v3$/i.test(cleaned) ? cleaned : `${cleaned}/api/v3`;
};

const buildGitHubHeaders = (credential: string) => ({
  Authorization: `Bearer ${credential}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
});

export const githubTriggerAdapter: TriggerAdapter = {
  provider: "github",

  async testConnection(options: TriggerRequestOptions): Promise<ConnectionTestOutcome> {
    const apiBase = resolveGitHubApiBase(options.baseUrl);
    const headers = buildGitHubHeaders(options.credential);
    try {
      const res = await fetchTriggerJson<GitHubUser>({ url: `${apiBase}/user`, headers, ...pickRequestOptions(options) });
      const user = assertJsonObject<GitHubUser>(res.data, "GitHub user");
      const login = typeof user.login === "string" ? user.login.trim() || null : null;
      return { ok: true, accountLogin: login, message: login ? `Connected as @${login}` : "Connected to GitHub API" };
    } catch (error) {
      if (
        !(error instanceof TriggerApiError) ||
        error.status !== 403 ||
        error.rateLimitResetAt ||
        /rate[\s_-]?limit/i.test(error.message)
      ) {
        throw error;
      }
      const rateRes = await fetchTriggerJson<Record<string, unknown>>({
        url: `${apiBase}/rate_limit`,
        headers,
        ...pickRequestOptions(options),
      });
      const rateData = assertJsonObject<Record<string, unknown>>(rateRes.data, "GitHub rate_limit");
      const isObj = (v: unknown) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
      if (!isObj(rateData.resources) && !isObj(rateData.rate)) {
        throw new Error("Invalid GitHub rate_limit response: expected resources or rate object.");
      }
      return {
        ok: true,
        accountLogin: null,
        message: "Connected to GitHub API (verified via /rate_limit; /user is restricted for this fine-grained token)",
      };
    }
  },

  async pollResource(request: PollResourceRequest): Promise<PollResourceOutcome> {
    const base = `${resolveGitHubApiBase(request.baseUrl)}/repos/${encodeRepoPath(request.repository)}`;
    const headers = buildGitHubHeaders(request.credential);

    if (request.resource === "issues") {
      return pollJsonEndpoint<GitHubIssue[]>(
        request,
        `${base}/issues?state=all&sort=updated&direction=desc&per_page=30`,
        headers,
        (data): ObservedTriggerItem[] =>
          assertJsonArray<GitHubIssue>(data, "GitHub issues")
            .filter((i) => i && typeof i === "object" && !i.pull_request)
            .map((issue) => ({
              itemKey: `issues:${issue.number}`,
              resource: "issues",
              state: issue.state === "closed" ? "closed" : "open",
              activityStamp: `${issue.comments ?? 0}:${issue.updated_at ?? ""}`,
              title: issue.title?.trim() || `Issue #${issue.number}`,
              url: issue.html_url,
              author: issue.user?.login,
              authorIsBot: isBotAccount(issue.user?.login, issue.user?.type),
              number: issue.number,
              labels: extractStringLabels(issue.labels),
              bodyExcerpt: excerptBody(issue.body),
              createdAt: issue.created_at,
              updatedAt: issue.updated_at,
            })),
      );
    }

    if (request.resource === "pull_requests") {
      return pollJsonEndpoint<GitHubPullRequest[]>(
        request,
        `${base}/pulls?state=all&sort=updated&direction=desc&per_page=30`,
        headers,
        (data): ObservedTriggerItem[] =>
          assertJsonArray<GitHubPullRequest>(data, "GitHub pull requests")
            .filter((pr) => pr && typeof pr === "object")
            .map((pr) => ({
              itemKey: `pull_requests:${pr.number}`,
              resource: "pull_requests",
              state: pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : "open",
              activityStamp: pr.updated_at ?? "",
              title: pr.title?.trim() || `PR #${pr.number}`,
              url: pr.html_url,
              author: pr.user?.login,
              authorIsBot: isBotAccount(pr.user?.login, pr.user?.type),
              isDraft: Boolean(pr.draft),
              number: pr.number,
              labels: extractStringLabels(pr.labels),
              ref: pr.base?.ref,
              bodyExcerpt: excerptBody(pr.body),
              createdAt: pr.created_at,
              updatedAt: pr.updated_at,
            })),
      );
    }

    if (request.resource === "actions") {
      return pollJsonEndpoint<{ workflow_runs?: GitHubWorkflowRun[] }>(
        request,
        `${base}/actions/runs?per_page=20`,
        headers,
        (data): ObservedTriggerItem[] => {
          const payload = assertJsonObject<{ workflow_runs?: GitHubWorkflowRun[] }>(data, "GitHub actions");
          return assertJsonArray<GitHubWorkflowRun>(payload.workflow_runs, "GitHub workflow_runs")
            .filter((r) => r && typeof r === "object")
            .map((run) => {
              const wf = run.name?.trim() || "Workflow";
              const dt = run.display_title?.trim();
              return {
                itemKey: `actions:${run.id}`,
                resource: "actions",
                state: normalizeActionConclusion(run.status, run.conclusion ?? undefined),
                activityStamp: `${run.status ?? ""}:${run.conclusion ?? ""}:${run.updated_at ?? ""}`,
                title: dt && dt !== wf ? `${wf}: ${dt}` : `${wf}${run.run_number ? ` #${run.run_number}` : ""}`,
                url: run.html_url,
                author: run.actor?.login,
                authorIsBot: isBotAccount(run.actor?.login, run.actor?.type),
                number: run.run_number,
                ref: run.head_branch,
                createdAt: run.created_at,
                updatedAt: run.updated_at,
              };
            });
        },
      );
    }

    return pollJsonEndpoint<GitHubRelease[]>(
      request,
      `${base}/releases?per_page=15`,
      headers,
      (data): ObservedTriggerItem[] =>
        assertJsonArray<GitHubRelease>(data, "GitHub releases")
          .filter((r) => r && typeof r === "object")
          .map((rel) => {
            const tag = rel.tag_name?.trim() || String(rel.id);
            return {
              itemKey: `releases:${rel.id}`,
              resource: "releases",
              state: rel.prerelease ? "prerelease" : "published",
              activityStamp: rel.published_at ?? rel.created_at ?? tag,
              title: rel.name?.trim() || tag,
              url: rel.html_url,
              author: rel.author?.login,
              authorIsBot: isBotAccount(rel.author?.login, rel.author?.type),
              isDraft: Boolean(rel.draft),
              ref: tag,
              bodyExcerpt: excerptBody(rel.body),
              createdAt: rel.created_at,
              updatedAt: rel.published_at ?? rel.created_at,
            };
          }),
    );
  },
};
