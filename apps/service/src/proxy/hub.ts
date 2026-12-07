/**
 * Runs one proxy per machine, each on the machine's own localhost port (implementation.md §10.2),
 * and hands out pairing links for them.
 */
import { startMachineProxy, type MachineProxy, type ProxyCaptures, type ProxyMachines } from "./index.ts";
import type { ProxyTokens, RevokeResult } from "./tokens.ts";

export type ProxiedMachine = { id: string; name: string; port: number };

export type PairingLink = { url: string; expiresAt: number };

export type ProxyHubOptions = {
  /** The machines that should have a proxy, from state.json. */
  list: () => ProxiedMachine[];
  machines: ProxyMachines;
  tokens: ProxyTokens;
  /** Where each proxy reads its machine's capture, to answer T3 Code while the machine sleeps (§10.4). */
  captures?: ProxyCaptures;
  log?: (line: string) => void;
};

export class ProxyNotRunningError extends Error {
  readonly code = "proxy_not_running";

  constructor(message: string) {
    super(message);
    this.name = "ProxyNotRunningError";
  }
}

export class ProxyHub {
  private readonly opts: ProxyHubOptions;
  private readonly log: (line: string) => void;
  private readonly proxies = new Map<string, MachineProxy>();
  /** Machines whose port was in use at the last sync, with that port. */
  private readonly blocked = new Map<string, number>();

  constructor(opts: ProxyHubOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
  }

  /** Starts a proxy for each listed machine that lacks one, and stops those for machines no longer listed. */
  sync(): void {
    const listed = this.opts.list();
    const ids = new Set(listed.map((machine) => machine.id));
    for (const [id, proxy] of this.proxies) {
      if (!ids.has(id)) {
        proxy.stop();
        this.proxies.delete(id);
      }
    }
    for (const id of this.blocked.keys()) {
      if (!ids.has(id)) this.blocked.delete(id);
    }
    for (const machine of listed) {
      if (this.proxies.has(machine.id)) {
        continue;
      }
      try {
        this.proxies.set(
          machine.id,
          startMachineProxy({
            machine,
            machines: this.opts.machines,
            tokens: this.opts.tokens,
            ...(this.opts.captures === undefined ? {} : { captures: this.opts.captures }),
            log: this.log,
          }),
        );
        this.blocked.delete(machine.id);
      } catch {
        this.blocked.set(machine.id, machine.port);
        this.log(`port ${machine.port} for ${machine.name} is in use, so T3 Code can't reach ${machine.name}`);
      }
    }
  }

  /** A new pairing link for the machine's proxy. It works once and lasts 15 minutes. */
  pair(machineId: string): PairingLink {
    const proxy = this.proxies.get(machineId);
    if (proxy === undefined) {
      const machine = this.opts.list().find((m) => m.id === machineId);
      const name = machine?.name ?? machineId;
      const port = this.blocked.get(machineId);
      throw new ProxyNotRunningError(
        port === undefined
          ? `${name}'s proxy isn't running`
          : `${name}'s proxy isn't running, because port ${port} is in use. Free the port, then restart the service.`,
      );
    }
    const { code, expiresAt } = this.opts.tokens.newPairingCode(machineId);
    return { url: `http://127.0.0.1:${proxy.port}/pair#token=${code}`, expiresAt };
  }

  /** Ends every proxy token and unused link of the machine, and closes its open sockets. */
  async revoke(machineId: string): Promise<RevokeResult> {
    const result = await this.opts.tokens.revoke(machineId);
    this.proxies.get(machineId)?.revoke();
    return result;
  }

  /** For a deleted machine: ends its tokens and links, and stops its proxy. */
  async remove(machineId: string): Promise<void> {
    await this.revoke(machineId);
    this.proxies.get(machineId)?.stop();
    this.proxies.delete(machineId);
    this.blocked.delete(machineId);
  }

  stop(): void {
    for (const proxy of this.proxies.values()) {
      proxy.stop();
    }
    this.proxies.clear();
  }
}
