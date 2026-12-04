/**
 * The rules for a project's .env contents, shared by the CLI, the local API and the daemon client
 * (implementation.md §7.3, §8.2). This file imports nothing, so every layer can use it.
 */

/** The largest .env a machine takes, in bytes of UTF-8. The daemon refuses anything larger. */
export const MAX_ENV_BYTES = 16 * 1024;

/** Control characters, C1 included, other than tab, LF and CR. The daemon refuses the same set. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** The shortest line or value the redaction removes. Shorter ones would blank out common words. */
const MIN_SECRET_LENGTH = 8;

/** Why contents can't be a .env, or null when they can. The reason never quotes the contents. */
export function envProblem(contents: string): string | null {
  const bytes = Buffer.byteLength(contents);
  if (bytes > MAX_ENV_BYTES) {
    return `the .env is ${bytes} bytes, and the limit is ${MAX_ENV_BYTES}`;
  }
  if (CONTROL.test(contents)) {
    return "the .env holds a control character. Only tab, LF and CR are allowed";
  }
  return null;
}

/**
 * The strings to remove from any log line, error or answer that might repeat the .env. They are
 * the whole contents, each line, and each value, where a line or value counts at 8 characters or
 * more. A value is also taken cut off at an inline ` #` comment and without its quotes, so
 * `export K='v' # c` gives `'v' # c`, `'v'` and `v`. Each also comes JSON-escaped, the way a JSON
 * answer would repeat it. Longer strings come first, so a value inside a line never leaves the
 * rest of the line.
 */
export function envSecrets(contents: string): string[] {
  const found = new Set<string>();
  const add = (text: string) => {
    if (text.length >= MIN_SECRET_LENGTH) {
      found.add(text);
      found.add(JSON.stringify(text).slice(1, -1));
    }
  };
  const addValue = (value: string) => {
    add(value);
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted !== null) {
      add(quoted[2]!);
    }
  };
  add(contents);
  for (const raw of contents.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    add(line);
    const eq = line.indexOf("=");
    if (eq === -1) {
      continue;
    }
    const value = line.slice(eq + 1).trim();
    addValue(value);
    addValue(value.replace(/\s#.*$/, "").trim());
  }
  return [...found].sort((a, b) => b.length - a.length);
}
