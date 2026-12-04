/**
 * Agent and GitHub accounts that every machine shares (implementation.md §11.2, §12.2).
 * The service sends them to the controller's PUT /credentials/{kind}. It never logs a token.
 */
import type { Cloud } from "../cloud/index.ts";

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

export type AccountsOptions = {
  cloud: Pick<Cloud, "putCredential">;
  log?: (line: string) => void;
};

export class Accounts {
  private readonly cloud: Pick<Cloud, "putCredential">;
  private readonly log: (line: string) => void;

  constructor(opts: AccountsOptions) {
    this.cloud = opts.cloud;
    this.log = opts.log ?? (() => {});
  }

  /** Stores the token from `claude setup-token` for all machines (§11.2). */
  async setClaude(token: string): Promise<void> {
    await this.cloud.putCredential("claude", { CLAUDE_CODE_OAUTH_TOKEN: token });
    this.log("stored the Claude Code token");
  }
}
