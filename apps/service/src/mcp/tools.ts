/**
 * The MCP tools and their input schemas. Names and arguments follow t3boat's, so agents' prompts
 * carry over (implementation.md §8.3).
 */

/** One argument. Only strings and booleans occur. */
export type ArgSpec = {
  type: "string" | "boolean";
  description: string;
  enum?: readonly string[];
  /** A regular expression the whole string must match, and what to say when it doesn't. */
  pattern?: string;
  patternProblem?: string;
};

/** A machine name: 1 to 40 lowercase letters, digits and hyphens, not starting with a hyphen (§8.2). */
const NAME_PATTERN = "^[0-9a-z][0-9a-z-]{0,39}$";
/** A machine name, or a controller id such as m_0123456789ab. */
const MACHINE_PATTERN = "^(?:m_[0-9a-z]{1,32}|[0-9a-z][0-9a-z-]{0,39})$";

export type ToolSpec = {
  name: string;
  description: string;
  properties: Record<string, ArgSpec>;
  required: readonly string[];
  annotations: Record<string, boolean>;
};

export const SIZES = ["small", "default", "large"] as const;

const machine: ArgSpec = {
  type: "string",
  description: "Machine name or id, from list_machines",
  pattern: MACHINE_PATTERN,
  patternProblem: "machine must be a machine name or id from list_machines",
};

function size(description: string): ArgSpec {
  return {
    type: "string",
    enum: SIZES,
    description:
      `${description}. small: 2 cores and 4 GiB, about $0.38 an hour at full use. ` +
      "default: 4 cores and 8 GiB, about $0.76. large: 8 cores and 16 GiB, about $1.52",
  };
}

export const TOOLS: readonly ToolSpec[] = [
  {
    name: "list_machines",
    description:
      "Lists the user's machines with name, id, size, power state, a size waiting for the next wake " +
      "(pendingSize), the local URL T3 Code uses, the last error, and the daemon's view of working agents.",
    properties: {},
    required: [],
    annotations: { readOnlyHint: true },
  },
  {
    name: "create_machine",
    description:
      "Creates a new machine with T3 on it and leaves it awake. A first create can take several minutes. " +
      "The monthly budget can refuse it, and force overrides that for this one create.",
    properties: {
      name: {
        type: "string",
        description: "A new name: 1 to 40 lowercase letters, digits and hyphens, not starting with a hyphen",
        pattern: NAME_PATTERN,
        patternProblem: "name must be 1 to 40 lowercase letters, digits and hyphens, not starting with a hyphen",
      },
      size: size("Defaults to default"),
      force: { type: "boolean", description: "Create even when the monthly budget is reached" },
    },
    required: ["name"],
    annotations: {},
  },
  {
    name: "wake_machine",
    description:
      "Wakes a sleeping machine and waits until T3 answers on it. Machines also wake when used from T3 " +
      "Code, so this is only needed to prepare one ahead of time. The monthly budget can refuse it, and " +
      "force overrides that for this one wake.",
    properties: {
      machine,
      force: { type: "boolean", description: "Wake even when the monthly budget is reached" },
    },
    required: ["machine"],
    annotations: {},
  },
  {
    name: "sleep_machine",
    description:
      "Puts a machine to sleep now instead of when it goes idle. Its disk is saved, and its next wake " +
      "may restore its running processes. Refused while an agent works on it.",
    properties: { machine },
    required: ["machine"],
    annotations: {},
  },
  {
    name: "resize_machine",
    description:
      "Changes a machine's size. A sleeping machine takes it at its next wake. An idle awake machine " +
      "sleeps and wakes onto it now. A busy one takes it after its next sleep.",
    properties: { machine, size: size("The new size") },
    required: ["machine", "size"],
    annotations: {},
  },
  {
    name: "delete_machine",
    description:
      "Permanently deletes a machine and everything on it, including work not pushed anywhere. Ask the " +
      "user first. Refused while an agent works there, unless discard is true, which loses that work.",
    properties: {
      machine,
      discard: { type: "boolean", description: "Delete even while an agent works there" },
    },
    required: ["machine"],
    annotations: { destructiveHint: true },
  },
  {
    name: "add_project",
    description:
      "Clones a GitHub repo onto a machine as a T3 project, waking the machine first, and writes the " +
      "project's .env when env is given. A clone can take several minutes. Calling it again with the " +
      "same arguments picks up a project already there and writes the .env again.",
    properties: {
      machine,
      repo: { type: "string", description: "owner/repo, or an https URL with no user, password, query or fragment" },
      env: {
        type: "string",
        description: "The .env contents, at most 16 KiB of UTF-8. Written with mode 0600 and never repeated in an answer",
      },
    },
    required: ["machine", "repo"],
    annotations: {},
  },
];

/** The tools as tools/list shows them. */
export function toolList(): Record<string, unknown>[] {
  return TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: {
      type: "object",
      // patternProblem is this server's own wording, not JSON Schema.
      properties: Object.fromEntries(
        Object.entries(tool.properties).map(([key, { patternProblem: _, ...schema }]) => [key, schema]),
      ),
      required: tool.required,
      additionalProperties: false,
    },
    annotations: tool.annotations,
  }));
}
