/**
 * Operator CLI entrypoint — thin shell over src/cli/commands.ts.
 *
 *   pnpm cli pending
 *   pnpm cli approve <intent-id> --approver paul
 *   pnpm cli deny <intent-id>
 *   pnpm cli audit
 *   pnpm cli policy get <agent-id>
 *   pnpm cli policy set <agent-id> decisionTtlSeconds=300
 *   pnpm cli verify-archive audit-archives/*.json --live
 *
 * All the parsing, formatting, and exit-code logic lives in commands.ts
 * and is unit-tested there; this file only builds the real transport
 * from the flags/env and prints the result.
 */
import { CliClient } from './cli/client.js';
import { parseArgs, runCli } from './cli/commands.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const env = { RVN_API_URL: process.env.RVN_API_URL, RVN_API_KEY: process.env.RVN_API_KEY };
  const parsed = parseArgs(argv, env);
  const client = new CliClient(parsed.apiUrl, parsed.apiKey);
  const result = await runCli(client, argv, env);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}

main().catch((err) => {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
