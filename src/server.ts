import { loadConfig, readEnv } from './config.js';
import { createApp } from './app.js';

try { process.loadEnvFile?.('.env'); } catch { /* Omgevingsvariabelen blijven leidend. */ }
const cfg = await loadConfig(readEnv('CONFIG') ?? 'sitemind.config.json');
const { app, connectModels } = await createApp(cfg, readEnv('ACCESS_TOKEN') ?? null);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void app.close().then(() => process.exit(0)); });
}
await app.listen({ port: cfg.server.port, host: cfg.server.host });
console.log(`\n  ${cfg.title} → http://${cfg.server.host}:${cfg.server.port}\n`);
await connectModels();
