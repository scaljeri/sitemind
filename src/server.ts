import { loadConfig, readEnv } from './config.js';
import { createApp } from './app.js';
import { readPort, machineBanner } from './request.js';

try { process.loadEnvFile?.('.env'); } catch { /* Environment variables stay authoritative. */ }
const cfg = await loadConfig(readEnv('CONFIG') ?? 'sitemind.config.json');

const mcpToken = readEnv('MCP_TOKEN') ?? null;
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
 * `process.on` with a latch rather than `process.once`: after `once` fires, the
 * listener is gone and a second Ctrl+C — pressed because shutdown takes a
 * moment — hits the default disposition and kills the process mid-close.
 */
let shuttingDown = false;
let started: { app: { close(): Promise<unknown> }; machine: { close(): Promise<unknown> } | null } | null = null;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // The machine port closes first: `app.close()` runs the onClose hook that
    // shuts the store, and an upload arriving after that writes into a database
    // that is already gone.
    void (started?.machine ? started.machine.close() : Promise.resolve())
      .then(() => started?.app.close())
      .then(() => process.exit(0), (err: Error) => {
        console.error(`  ⚠️  Shutting down failed: ${err.message}`);
        process.exit(1);
      });
  });
}

const { app, machine, connectModels } = await createApp(
  cfg,
  readEnv('ACCESS_TOKEN') ?? null,
  mcpToken,
  machinePort,
);

started = { app, machine };

await app.listen({ port: cfg.server.port, host: cfg.server.host });
console.log(`\n  ${cfg.title} → http://${cfg.server.host}:${cfg.server.port}`);

if (machine) {
  await machine.listen({ port: machinePort!, host: cfg.server.host });
  console.log(machineBanner(cfg.server.host, machinePort!, Boolean(readEnv('ACCESS_TOKEN')), Boolean(mcpToken)));
}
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
