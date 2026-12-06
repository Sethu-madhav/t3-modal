/** Sentences the CLI and the MCP server both say, so an agent reads what a person reads. */

export function formatUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** The first sentence of a wake or create the budget refused. */
export function budgetReachedSentence(monthlyUsd: number, spentUsd: number): string {
  return `The ${formatUsd(monthlyUsd)} monthly budget is reached, with ${formatUsd(spentUsd)} spent this month.`;
}
