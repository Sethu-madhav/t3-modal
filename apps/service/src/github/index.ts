/**
 * Reads the GitHub account a token belongs to (implementation.md §12.2).
 * The API base URL is fixed in production. Only tests pass another one, so a token never goes
 * to a host the user didn't mean.
 */
import { redactSecrets } from "../cloud/index.ts";

export const GITHUB_API_URL = "https://api.github.com";

export type GitHubProfile = {
  id: number;
  login: string;
  name: string | null;
  /** When the token expires, in ms since epoch, or null if GitHub sent no expiry. */
  expiresAt: number | null;
  /** GitHub's expiry header when the client couldn't read it. */
  unreadableExpiry: string | null;
};

const EXPIRY = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) (UTC|[+-]\d{4})$/;

/** Reads GitHub's github-authentication-token-expiration header, such as "2027-03-01 12:00:00 UTC". */
export function parseTokenExpiration(header: string): number | null {
  const m = EXPIRY.exec(header.trim());
  if (m === null) {
    return null;
  }
  const zone = m[7] === "UTC" ? "Z" : `${m[7]!.slice(0, 3)}:${m[7]!.slice(3)}`;
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${zone}`);
  return Number.isNaN(ms) ? null : ms;
}

export type GitHubClientOptions = {
  /** For tests only. The service never sets it. */
  apiBaseUrl?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

export class GitHubError extends Error {
  readonly code: string = "github_unavailable";

  constructor(message: string) {
    super(message);
    this.name = "GitHubError";
  }
}

export class GitHubTokenRejectedError extends GitHubError {
  override readonly code = "github_token_rejected";

  constructor() {
    super("GitHub refused the token. Check that it was copied whole and hasn't expired or been revoked.");
    this.name = "GitHubTokenRejectedError";
  }
}

export class GitHubClient {
  private readonly apiBaseUrl: string;
  private readonly fetchFn: (url: string, init: RequestInit) => Promise<Response>;

  constructor(opts: GitHubClientOptions = {}) {
    this.apiBaseUrl = (opts.apiBaseUrl ?? GITHUB_API_URL).replace(/\/+$/, "");
    // Looks up globalThis.fetch at each call rather than once.
    this.fetchFn = opts.fetch ?? ((url, init) => globalThis.fetch(url, init));
  }

  /** The token's account. Raises GitHubTokenRejectedError on 401, or GitHubError. */
  async profile(token: string): Promise<GitHubProfile> {
    let res: Response;
    let body: unknown;
    try {
      res = await this.fetchFn(`${this.apiBaseUrl}/user`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "t3modal",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        // A redirect would carry the token to another host, so it isn't followed.
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      body = res.ok ? await res.json() : null;
    } catch (e) {
      const detail = redactSecrets(e instanceof Error ? e.message : String(e), [token]);
      throw new GitHubError(`GitHub could not be reached: ${detail}`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw new GitHubError("GitHub answered with a redirect, so t3modal didn't follow it with the token.");
    }
    if (res.status === 401) {
      throw new GitHubTokenRejectedError();
    }
    if (!res.ok) {
      throw new GitHubError(`GitHub answered ${res.status} to GET /user`);
    }
    const obj = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    if (typeof obj.id !== "number" || typeof obj.login !== "string") {
      throw new GitHubError("GitHub's GET /user answer has no id or login");
    }
    const header = res.headers.get("github-authentication-token-expiration");
    const expiresAt = header === null ? null : parseTokenExpiration(header);
    return {
      id: obj.id,
      login: obj.login,
      name: typeof obj.name === "string" ? obj.name : null,
      expiresAt,
      unreadableExpiry: header !== null && expiresAt === null ? header : null,
    };
  }
}
