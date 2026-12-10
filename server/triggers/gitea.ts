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

interface GiteaUser { login?: string; username?: string }
interface GiteaIssue {
  number: number; title?: string; state?: string; html_url?: string; body?: string | null;
  comments?: number; created_at?: string; updated_at?: string; user?: GiteaUser | null;
  labels?: unknown[]; pull_request?: unknown;
}
interface GiteaPullRequest extends Omit<GiteaIssue, "pull_request"> {
  draft?: boolean; merged?: boolean; merged_at?: string | null; base?: { ref?: string } | null;
}
interface GiteaActionRun {
  id: number; index?: number; title?: string; display_title?: string; name?: string;
  workflow_id?: string; status?: string; conclusion?: string | null; prettyref?: string;
  head_branch?: string; html_url?: string; url?: string; created?: string; created_at?: string;
  updated?: string; updated_at?: string; actor?: GiteaUser | null; trigger_user?: GiteaUser | null;
}
interface GiteaRelease {
  id: number; tag_name?: string; name?: string | null; draft?: boolean; prerelease?: boolean;
  html_url?: string; body?: string | null; created_at?: string; published_at?: string | null;
  author?: GiteaUser | null;
}

const resolveGiteaApiBase = (baseUrl: string) => `${baseUrl.replace(/\/+$/, "").replace(/\/api\/v1$/i, "")}/api/v1`;
const buildGiteaHeaders = (credential: string) => ({ Authorization: `token ${credential}`, Accept: "application/json" });
const getGiteaLogin = (user: GiteaUser | null | undefined) => user?.login?.trim() || user?.username?.trim() || undefined;
const isGiteaDraftPr = (pr: GiteaPullRequest) =>
  typeof pr.draft === "boolean" ? pr.draft : /^(?:wip:|draft:|\[wip\]|\[draft\])/i.test(pr.title?.trim() ?? "");

function extractGiteaActionList(data: unknown, keys: readonly ("workflow_runs" | "runs" | "tasks")[], context: string): GiteaActionRun[] {
  const obj = assertJsonObject<Record<string, unknown>>(data, context);
  for (const key of keys) {
    if (key in obj) {
      const value = obj[key];
      if (value === null) return [];
      if (Array.isArray(value)) return value as GiteaActionRun[];
      throw new Error(`Invalid ${context} response: expected "${key}" to be an array.`);
    }
  }
  if (obj.total_count === 0) return [];
  throw new Error(`Invalid ${context} response: missing expected list field (${keys.join(" / ")}).`);
}

function normalizeGiteaActionItems(runs: readonly GiteaActionRun[]): ObservedTriggerItem[] {
  return runs
    .filter((r) => r && typeof r === "object")
    .map((run) => {
      const actor = getGiteaLogin(run.actor ?? run.trigger_user);
      return {
        itemKey: `actions:${run.id}`,
        resource: "actions",
        state: normalizeActionConclusion(run.status, run.conclusion ?? undefined),
        activityStamp: `${run.status ?? ""}:${run.conclusion ?? ""}:${run.updated_at ?? run.updated ?? ""}`,
        title:
          run.display_title?.trim() ||
          run.title?.trim() ||
          run.name?.trim() ||
          run.workflow_id?.trim() ||
          `Action #${run.index ?? run.id}`,
        url: run.html_url ?? run.url,
        author: actor,
        authorIsBot: isBotAccount(actor),
        number: run.index,
        ref: (run.head_branch ?? run.prettyref ?? "").replace(/^refs\/heads\//, "") || undefined,
        createdAt: run.created_at ?? run.created,
        updatedAt: run.updated_at ?? run.updated,
      };
    });
}

export const giteaTriggerAdapter: TriggerAdapter = {
  provider: "gitea",

  async testConnection(options: TriggerRequestOptions): Promise<ConnectionTestOutcome> {
    const res = await fetchTriggerJson<GiteaUser>({
      url: `${resolveGiteaApiBase(options.baseUrl)}/user`,
      headers: buildGiteaHeaders(options.credential),
      ...pickRequestOptions(options),
    });
    const login = getGiteaLogin(assertJsonObject<GiteaUser>(res.data, "Gitea user")) ?? null;
    return { ok: true, accountLogin: login, message: login ? `Connected as @${login}` : "Connected to Gitea API" };
  },

  async pollResource(request: PollResourceRequest): Promise<PollResourceOutcome> {
    const base = `${resolveGiteaApiBase(request.baseUrl)}/repos/${encodeRepoPath(request.repository)}`;
    const headers = buildGiteaHeaders(request.credential);

    if (request.resource === "issues") {
      return pollJsonEndpoint<GiteaIssue[]>(
        request,
        `${base}/issues?type=issues&state=all&sort=recentupdate&limit=30`,
        headers,
        (data): ObservedTriggerItem[] =>
          assertJsonArray<GiteaIssue>(data, "Gitea issues")
            .filter((i) => i && typeof i === "object" && !i.pull_request)
            .map((issue) => {
              const author = getGiteaLogin(issue.user);
              return {
                itemKey: `issues:${issue.number}`,
                resource: "issues",
                state: issue.state === "closed" ? "closed" : "open",
                activityStamp: `${issue.comments ?? 0}:${issue.updated_at ?? ""}`,
                title: issue.title?.trim() || `Issue #${issue.number}`,
                url: issue.html_url,
                author,
                authorIsBot: isBotAccount(author),
                number: issue.number,
                labels: extractStringLabels(issue.labels),
                bodyExcerpt: excerptBody(issue.body),
                createdAt: issue.created_at,
                updatedAt: issue.updated_at,
              };
            }),
      );
    }

    if (request.resource === "pull_requests") {
      return pollJsonEndpoint<GiteaPullRequest[]>(
        request,
        `${base}/pulls?state=all&sort=recentupdate&limit=30`,
        headers,
        (data): ObservedTriggerItem[] =>
          assertJsonArray<GiteaPullRequest>(data, "Gitea pull requests")
            .filter((pr) => pr && typeof pr === "object")
            .map((pr) => {
              const author = getGiteaLogin(pr.user);
              return {
                itemKey: `pull_requests:${pr.number}`,
                resource: "pull_requests",
                state: pr.merged || pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : "open",
                activityStamp: `${pr.comments ?? 0}:${pr.updated_at ?? ""}`,
                title: pr.title?.trim() || `PR #${pr.number}`,
                url: pr.html_url,
                author,
                authorIsBot: isBotAccount(author),
                isDraft: isGiteaDraftPr(pr),
                number: pr.number,
                labels: extractStringLabels(pr.labels),
                ref: pr.base?.ref,
                bodyExcerpt: excerptBody(pr.body),
                createdAt: pr.created_at,
                updatedAt: pr.updated_at,
              };
            }),
      );
    }

    if (request.resource === "actions") {
      try {
        return await pollJsonEndpoint(request, `${base}/actions/runs?limit=20`, headers, (data) =>
          normalizeGiteaActionItems(extractGiteaActionList(data, ["workflow_runs", "runs"], "Gitea actions")),
        );
      } catch (error) {
        if (!(error instanceof TriggerApiError) || error.status !== 404) throw error;
        return pollJsonEndpoint(request, `${base}/actions/tasks?limit=20`, headers, (data) =>
          normalizeGiteaActionItems(extractGiteaActionList(data, ["workflow_runs", "tasks"], "Gitea actions tasks")),
        );
      }
    }

    return pollJsonEndpoint<GiteaRelease[]>(
      request,
      `${base}/releases?limit=15`,
      headers,
      (data): ObservedTriggerItem[] =>
        assertJsonArray<GiteaRelease>(data, "Gitea releases")
          .filter((r) => r && typeof r === "object")
          .map((rel) => {
            const author = getGiteaLogin(rel.author);
            const tag = rel.tag_name?.trim() || String(rel.id);
            return {
              itemKey: `releases:${rel.id}`,
              resource: "releases",
              state: rel.prerelease ? "prerelease" : "published",
              activityStamp: rel.published_at ?? rel.created_at ?? tag,
              title: rel.name?.trim() || tag,
              url: rel.html_url,
              author,
              authorIsBot: isBotAccount(author),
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
