import { loadConfig, readEnv, readToken } from './config.js';
import { createApp } from './app.js';
import { readPort, machineBanner, displayUrl } from './request.js';
import { createShutdown } from './shutdown.js';
import { authConfigFromEnv } from './auth-config.js';

try { process.loadEnvFile?.('.env'); } catch { /* Environment variables stay authoritative. */ }
const cfg = await loadConfig(readEnv('CONFIG') ?? 'sitemind.config.json');
const auth = authConfigFromEnv();

const mcpToken = readToken('MCP_TOKEN');
let machinePort: number | null = null;
try {
  machinePort = readPort(readEnv('MCP_PORT'), 'SITEMIND_MCP_PORT');
  if (machinePort !== null && machinePort === cfg.server.port) {
    throw new Error(`SITEMIND_MCP_PORT equals server.port (${machinePort}); choose a different port or leave it out.`);
  }
} catch (err) {
  console.error(`  ⚠️  ${(err as Error).message}`);
  process.exit(1);
}

/**
 * The signal handlers go in *before* `createApp`, not after.
 *
 * `createApp` opens the WAL store and prunes whole sources that have left the
 * config — measured at 612 ms and 107 MiB of WAL for ten thousand pages. A
 * signal in that window used to get Node's default behavior, so `store.close()`
 * never ran and the WAL was never checkpointed. Same reasoning as for
 * `connectModels()` below; `createApp` is now the slower of the two.
 *
 * A signal during `createApp` waits for it to finish and then closes properly;
 * the logic is in `createShutdown`. A second signal exits at once with 130:
 * `process.on` rather than `process.once`, so that second Ctrl+C is ours to
 * handle and not the default disposition's.
 */
const shutdown = createShutdown((code) => process.exit(code));
// SIGHUP as well: it is what a closing terminal or a dying session sends, and
// Node's default for it is to terminate on the spot. Measured on 2026-09-29:
// SIGHUP to the process group with an upload in flight left `index.db-wal`
// behind in 9 of 9 tries.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => shutdown.onSignal());
}

const startup = createApp(
  cfg,
  readToken('ACCESS_TOKEN'),
  mcpToken,
  machinePort,
  auth,
);
shutdown.starting(startup);
const { app, machine, connectModels, startHelp } = await startup;

// A signal that came in during startup is closing the app right now; listening
// on a closed instance would only throw, and the handler exits when it is done.
let listening = false;
try {
  if (!shutdown.requested) {
    await app.listen({ port: cfg.server.port, host: cfg.server.host });
    console.log(`\n  ${cfg.title} → ${displayUrl(cfg.server.host, cfg.server.port)}`);

    if (machine && !shutdown.requested) {
      await machine.listen({ port: machinePort!, host: cfg.server.host });
      console.log(machineBanner(cfg.server.host, machinePort!, Boolean(readToken('ACCESS_TOKEN')), Boolean(mcpToken)));
    }
    listening = !shutdown.requested;
  }
} catch (err) {
  // The same race one step later: a signal during `listen`. Without one, this
  // is a real failure (EADDRINUSE): `createApp` already opened the store and
  // its threads, so close them before exiting, or the WAL stays behind.
  if (!shutdown.requested) shutdown.fail(err as Error);
}
if (listening) {
  startHelp();
  if (mcpToken && !machine) console.log(`  MCP → POST /mcp on the same port`);
  console.log('');

  // Not `await`: the server is already listening, and a rejection at this top
  // level is an unhandledRejection that ends the process without the onClose hook
  // running — so without `store.close()` and without a checkpointed WAL.
  // `connectModels` already catches and schedules a retry itself; this is the last
  // safety net.
  void connectModels().catch((err: Error) => {
    console.error(`\n  ⚠️  The connection to the model server failed: ${err.message}\n      The site stays reachable.\n`);
  });
}
