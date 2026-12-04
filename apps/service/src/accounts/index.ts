/**
 * Agent and GitHub accounts that every machine shares (implementation.md §11.2, §12.2).
 * The service sends them to the controller's PUT /credentials/{kind}. It never logs a token.
 */
import type { Cloud } from "../cloud/index.ts";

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
