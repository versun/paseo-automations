import {
  assertJsonArray,
  assertJsonObject,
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

interface GitLabUser { username?: string; name?: string; bot?: boolean }
interface GitLabIssue {
  iid: number; title?: string; state?: string; web_url?: string; description?: string | null;
  user_notes_count?: number; created_at?: string; updated_at?: string; author?: GitLabUser | null; labels?: unknown[];
}
interface GitLabMergeRequest extends GitLabIssue {
  draft?: boolean; work_in_progress?: boolean; target_branch?: string;
}
interface GitLabPipeline {
  id: number; iid?: number; status?: string; ref?: string; web_url?: string; created_at?: string; updated_at?: string;
}
interface GitLabRelease {
  tag_name?: string; name?: string | null; description?: string | null; created_at?: string;
  released_at?: string | null; author?: GitLabUser | null; _links?: { self?: string } | null;
}

const resolveGitLabApiBase = (baseUrl: string) => `${baseUrl.replace(/\/+$/, "").replace(/\/api\/v4$/i, "")}/api/v4`;
const buildGitLabHeaders = (credential: string) => ({ "PRIVATE-TOKEN": credential, Accept: "application/json" });
const isGitLabBot = (user: GitLabUser | null | undefined) => Boolean(user?.bot) || isBotAccount(user?.username);

export const gitlabTriggerAdapter: TriggerAdapter = {
  provider: "gitlab",

  async testConnection(options: TriggerRequestOptions): Promise<ConnectionTestOutcome> {
    const apiBase = resolveGitLabApiBase(options.baseUrl);
    const headers = buildGitLabHeaders(options.credential);
    try {
      const res = await fetchTriggerJson<GitLabUser>({ url: `${apiBase}/user`, headers, ...pickRequestOptions(options) });
      const user = assertJsonObject<GitLabUser>(res.data, "GitLab user");
      const login =
        (typeof user.username === "string" ? user.username.trim() : "") ||
        (typeof user.name === "string" ? user.name.trim() : "") ||
        null;
      return { ok: true, accountLogin: login, message: login ? `Connected as @${login}` : "Connected to GitLab API" };
    } catch (error) {
      if (!(error instanceof TriggerApiError) || (error.status !== 403 && error.status !== 404)) throw error;
      const selfRes = await fetchTriggerJson<{ name?: string }>({
        url: `${apiBase}/personal_access_tokens/self`,
        headers,
        ...pickRequestOptions(options),
      });
      const info = assertJsonObject<{ name?: string }>(selfRes.data, "GitLab token info");
      const tokenName = typeof info.name === "string" ? info.name.trim() || null : null;
      return {
        ok: true,
        accountLogin: tokenName,
        message: tokenName ? `Connected via scoped credential (${tokenName})` : "Connected to GitLab API",
      };
    }
  },

  async pollResource(request: PollResourceRequest): Promise<PollResourceOutcome> {
    const base = `${resolveGitLabApiBase(request.baseUrl)}/projects/${encodeURIComponent(request.repository)}`;
    const headers = buildGitLabHeaders(request.credential);

    if (request.resource === "issues") {
      return pollJsonEndpoint<GitLabIssue[]>(
        request,
        `${base}/issues?scope=all&order_by=updated_at&sort=desc&per_page=30`,
        headers,
        (data): ObservedTriggerItem[] =>
          assertJsonArray<GitLabIssue>(data, "GitLab issues")
            .filter((i) => i && typeof i === "object")
            .map((issue) => ({
              itemKey: `issues:${issue.iid}`,
              resource: "issues",
              state: issue.state === "closed" ? "closed" : "open",
              activityStamp: `${issue.user_notes_count ?? 0}:${issue.updated_at ?? ""}`,
              title: issue.title?.trim() || `Issue #${issue.iid}`,
              url: issue.web_url,
              author: issue.author?.username,
              authorIsBot: isGitLabBot(issue.author),
              number: issue.iid,
              labels: extractStringLabels(issue.labels),
              bodyExcerpt: excerptBody(issue.description),
              createdAt: issue.created_at,
              updatedAt: issue.updated_at,
            })),
      );
    }

    if (request.resource === "pull_requests") {
      return pollJsonEndpoint<GitLabMergeRequest[]>(
        request,
        `${base}/merge_requests?scope=all&order_by=updated_at&sort=desc&per_page=30`,
        headers,
        (data): ObservedTriggerItem[] =>
          assertJsonArray<GitLabMergeRequest>(data, "GitLab merge requests")
            .filter((mr) => mr && typeof mr === "object")
            .map((mr) => ({
              itemKey: `pull_requests:${mr.iid}`,
              resource: "pull_requests",
              state: mr.state === "merged" ? "merged" : mr.state === "closed" ? "closed" : "open",
              activityStamp: `${mr.user_notes_count ?? 0}:${mr.updated_at ?? ""}`,
              title: mr.title?.trim() || `MR !${mr.iid}`,
              url: mr.web_url,
              author: mr.author?.username,
              authorIsBot: isGitLabBot(mr.author),
              isDraft: Boolean(mr.draft || mr.work_in_progress),
              number: mr.iid,
              labels: extractStringLabels(mr.labels),
              ref: mr.target_branch,
              bodyExcerpt: excerptBody(mr.description),
              createdAt: mr.created_at,
              updatedAt: mr.updated_at,
            })),
      );
    }

    if (request.resource === "actions") {
      return pollJsonEndpoint<GitLabPipeline[]>(
        request,
        `${base}/pipelines?order_by=updated_at&sort=desc&per_page=20`,
        headers,
        (data): ObservedTriggerItem[] =>
          assertJsonArray<GitLabPipeline>(data, "GitLab pipelines")
            .filter((p) => p && typeof p === "object")
            .map((pipe) => ({
              itemKey: `actions:${pipe.id}`,
              resource: "actions",
              state: normalizeActionConclusion(pipe.status),
              activityStamp: `${pipe.status ?? ""}:${pipe.updated_at ?? ""}`,
              title: `Pipeline #${pipe.iid ?? pipe.id}${pipe.ref ? ` (${pipe.ref})` : ""}`,
              url: pipe.web_url,
              number: pipe.iid ?? pipe.id,
              ref: pipe.ref,
              createdAt: pipe.created_at,
              updatedAt: pipe.updated_at,
            })),
      );
    }

    return pollJsonEndpoint<GitLabRelease[]>(
      request,
      `${base}/releases?per_page=15`,
      headers,
      (data): ObservedTriggerItem[] =>
        assertJsonArray<GitLabRelease>(data, "GitLab releases")
          .filter((r) => r && typeof r === "object")
          .map((rel) => {
            const tag = rel.tag_name?.trim() || "release";
            return {
              itemKey: `releases:${tag}`,
              resource: "releases",
              state: "published",
              activityStamp: rel.released_at ?? rel.created_at ?? tag,
              title: rel.name?.trim() || tag,
              url: rel._links?.self,
              author: rel.author?.username,
              authorIsBot: isGitLabBot(rel.author),
              ref: tag,
              bodyExcerpt: excerptBody(rel.description),
              createdAt: rel.created_at,
              updatedAt: rel.released_at ?? rel.created_at,
            };
          }),
    );
  },
};
