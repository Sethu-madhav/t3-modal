/**
 * Agent and GitHub accounts that every machine shares (implementation.md §11.2, §12.2).
 * The service sends them to the controller's PUT /credentials/{kind}. It never logs a token.
 */
import { ValidationError, type Cloud } from "../cloud/index.ts";
import { GitHubClient } from "../github/index.ts";
import type { StateStore } from "../state/index.ts";

/** Shows the user a notice. #35 sends these to macOS. */
export type Notifier = (title: string, body: string) => void;

/** With the laptop identity, name and email are the laptop's git config --global values. */
export type GitHubAccountRequest =
  | { token: string; gitIdentity: "github" }
  | { token: string; gitIdentity: "laptop"; name: string; email: string };

export type GitHubAccountView = {
  login: string;
  name: string;
  email: string;
  expiresAt: number | null;
};

/** A token that fails its shape check. The message states the rule and never the value. */
export class InvalidTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidTokenError";
  }
}

// Lenient, so a later token format still passes: the prefix, 40 or more characters, printable ASCII
// with no whitespace. A cut-off or wrapped paste fails it.
const CLAUDE_TOKEN_SHAPE = /^sk-ant-[!-~]{33,}$/;

/** Raises InvalidTokenError unless token looks like a Claude Code token (§11.2). */
export function validateClaudeToken(token: string): void {
  if (!CLAUDE_TOKEN_SHAPE.test(token)) {
    throw new InvalidTokenError(
      "The Claude Code token must start with sk-ant-, be at least 40 characters, and hold only printable ASCII with no spaces.",
    );
  }
}

// Same lenient rule for GitHub: a known prefix, 36 or more characters, printable ASCII, no whitespace.
const GITHUB_TOKEN_SHAPE = /^(github_pat_|ghp_|gho_|ghu_|ghs_)[!-~]+$/;

/** Raises InvalidTokenError unless token looks like a GitHub token (§12.2). */
export function validateGithubToken(token: string): void {
  if (token.length < 36 || !GITHUB_TOKEN_SHAPE.test(token)) {
    throw new InvalidTokenError(
      "The GitHub token must start with github_pat_, ghp_, gho_, ghu_ or ghs_, be at least 36 characters, and hold only printable ASCII with no spaces.",
    );
  }
}

// Mirrors _GIT_NAME in modal/controller/t3modal_controller/controller.py. Change both together.
// 1 to 256 code points with no control characters and no < or >, and at least 1 character that
// isn't whitespace or the punctuation git strips from a name's ends.
const GIT_NAME = /^(?=.*[^\s.,:;"\\'])[^\x00-\x1f\x7f-\x9f<>]{1,256}$/su;

/** Whether the controller accepts name as GIT_USER_NAME. */
export function gitNameIsValid(name: string): boolean {
  return GIT_NAME.test(name);
}

const DAY_MS = 24 * 3600_000;
const WARN_BEFORE_MS = 7 * DAY_MS;

/** The timer calls the daily expiry check uses. Tests pass their own. */
export type ExpiryTimers = {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
};

export type AccountsOptions = {
  cloud: Pick<Cloud, "putCredential">;
  log?: (line: string) => void;
  github?: GitHubClient;
  stateStore: StateStore;
  clock?: () => number;
  notify?: Notifier;
};

export class Accounts {
  private readonly cloud: Pick<Cloud, "putCredential">;
  private readonly log: (line: string) => void;
  private readonly github: GitHubClient;
  private readonly stateStore: StateStore;
  private readonly clock: () => number;
  private readonly notify: Notifier;

  constructor(opts: AccountsOptions) {
    this.cloud = opts.cloud;
    this.log = opts.log ?? (() => {});
    this.github = opts.github ?? new GitHubClient();
    this.stateStore = opts.stateStore;
    this.clock = opts.clock ?? (() => Date.now());
    this.notify = opts.notify ?? ((title, body) => this.log(`notice: ${title}: ${body}`));
  }

  /** Stores the token from `claude setup-token` for all machines (§11.2). */
  async setClaude(token: string): Promise<void> {
    await this.cloud.putCredential("claude", { CLAUDE_CODE_OAUTH_TOKEN: token });
    this.log("stored the Claude Code token");
  }

  /**
   * Stores a GitHub token with the commit name and email for all machines (§12.2). By default
   * they come from the token's GitHub profile, with the noreply address.
   */
  async setGithub(req: GitHubAccountRequest): Promise<GitHubAccountView> {
    const profile = await this.github.profile(req.token);
    const { name, email } =
      req.gitIdentity === "laptop"
        ? req
        : {
            name: profile.name !== null && gitNameIsValid(profile.name) ? profile.name : profile.login,
            email: `${profile.id}+${profile.login}@users.noreply.github.com`,
          };
    try {
      await this.cloud.putCredential("github", { GH_TOKEN: req.token, GIT_USER_NAME: name, GIT_USER_EMAIL: email });
    } catch (err) {
      if (
        req.gitIdentity === "github" &&
        err instanceof ValidationError &&
        err.code === "invalid_credential" &&
        err.message.includes("GIT_USER_")
      ) {
        throw new ValidationError(err.code, `${err.message} Try t3modal accounts github --git-identity laptop.`);
      }
      throw err;
    }
    this.log(`stored the GitHub token for ${profile.login}`);
    if (profile.unreadableExpiry !== null) {
      this.log(`GitHub's token expiry ${JSON.stringify(profile.unreadableExpiry)} could not be read, so no expiry check runs`);
    }
    try {
      const { githubTokenExpiresAt: _old, ...state } = this.stateStore.load();
      this.stateStore.save(profile.expiresAt === null ? state : { ...state, githubTokenExpiresAt: profile.expiresAt });
    } catch (err) {
      this.log(`saving the GitHub token expiry failed: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("The token is stored, but t3modal couldn't save its expiry date. Run t3modal accounts github again.");
    }
    return { login: profile.login, name, email, expiresAt: profile.expiresAt };
  }

  /**
   * Notifies when the stored GitHub token expires within 7 days or has expired (§8.4, §12.2). It
   * reads the expiry that setGithub saved, so the laptop never keeps the token itself.
   */
  checkGithubExpiry(): void {
    let expiresAt: number | undefined;
    try {
      expiresAt = this.stateStore.load().githubTokenExpiresAt;
    } catch (err) {
      this.log(`GitHub token expiry check failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (expiresAt === undefined) {
      return;
    }
    const left = expiresAt - this.clock();
    if (left > WARN_BEFORE_MS) {
      return;
    }
    const day = new Date(expiresAt).toISOString().slice(0, 10);
    if (left <= 0) {
      this.notify(
        "GitHub token expired",
        `The GitHub token that machines use expired on ${day}. Make a new one and run t3modal accounts github.`,
      );
    } else {
      this.notify(
        "GitHub token expires soon",
        `The GitHub token that machines use expires on ${day}. Make a new one and run t3modal accounts github.`,
      );
    }
  }

  /** Runs the expiry check now and then every 24 hours. Returns a function that stops it. */
  startExpiryChecks(
    timers: ExpiryTimers = {
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
    },
  ): () => void {
    this.checkGithubExpiry();
    const handle = timers.setInterval(() => this.checkGithubExpiry(), DAY_MS);
    return () => timers.clearInterval(handle);
  }
}
