/**
 * The shape of a repo the daemon clones, checked on the laptop before a wake so a typo never
 * wakes a sleeping machine. It copies parseRepo in apps/daemon/src/projects.ts, which stays the
 * final check. Both pass the same table, packages/shared/fixtures/repo-cases.json.
 */

/** One path segment of a repo: letters, digits, dot, underscore and hyphen, not starting with a dot or hyphen. */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/** The clone URL and folder name for `owner/repo` or an https URL, or null for anything else. */
export function parseRepo(repo: unknown): { remoteUrl: string; name: string } | null {
  if (typeof repo !== "string") return null;
  if (!repo.includes(":")) {
    const parts = repo.split("/");
    if (parts.length !== 2 || !parts.every((p) => SEGMENT.test(p))) return null;
    const name = parts[1]!.replace(/\.git$/, "");
    return { remoteUrl: `https://github.com/${parts[0]}/${name}`, name };
  }
  let url: URL;
  try {
    url = new URL(repo);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return null;
  const parts = url.pathname.replace(/\/$/, "").split("/").slice(1);
  if (parts.length < 2 || !parts.every((p) => SEGMENT.test(p))) return null;
  const last = parts.at(-1)!.replace(/\.git$/, "");
  parts[parts.length - 1] = last;
  return { remoteUrl: `https://${url.host}/${parts.join("/")}`, name: last };
}
