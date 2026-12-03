/**
 * Single entrypoint for the compiled `t3modal` binary: runs both the laptop service
 * (`t3modal service`) and all CLI commands (implementation.md §4.3, §8.2, §14).
 */
import { runCli } from "./cli/index.ts";

const exitCode = await runCli(process.argv.slice(2));
if (exitCode !== 0) {
  process.exit(exitCode);
}
