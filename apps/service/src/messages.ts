/** Sentences the CLI and the MCP server both say, so an agent reads what a person reads. */

export function formatUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** The first sentence of a wake or create the budget refused. */
export function budgetReachedSentence(monthlyUsd: number, spentUsd: number): string {
  return `The ${formatUsd(monthlyUsd)} monthly budget is reached, with ${formatUsd(spentUsd)} spent this month.`;
}

/** Why a sleep the daemon refused or cancelled didn't happen. The machine was in use, which the daemon protects. */
export function sleepRefusedSentence(name: string): string {
  return (
    `${name} was working, for example right after the last action or because an agent or a process was busy. ` +
    "The sleep was not done, and nothing was lost."
  );
}

/** Adds a sentence after a message that may or may not end with a period. */
export function withSentence(message: string, sentence: string): string {
  return `${message}${message.endsWith(".") ? "" : "."} ${sentence}`;
}

/** What the proxy tells T3 Code about a sleeping machine. The proxy wakes nothing (#30 adds waking). */
export function machineAsleepMessage(name: string): string {
  return `${name} is asleep. Run "t3modal wake ${name}", then try again.`;
}

export function machineStartingMessage(name: string): string {
  return `${name} is waking. Try again in a moment.`;
}
