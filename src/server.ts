import { loadConfig, readEnv } from './config.js';
import { createApp } from './app.js';

try { process.loadEnvFile?.('.env'); } catch { /* Omgevingsvariabelen blijven leidend. */ }
const cfg = await loadConfig(readEnv('CONFIG') ?? 'sitemind.config.json');
const { app, connectModels } = await createApp(cfg, readEnv('ACCESS_TOKEN') ?? null);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  // Sluit de app niet netjes af, dan blijft het proces anders hangen tot de
  // grace period hem met SIGKILL afmaakt — en dán staat de WAL er alsnog.
  process.once(signal, () => {
    void app.close().then(() => process.exit(0), (err: Error) => {
      console.error(`  ⚠️  Afsluiten liep stuk: ${err.message}`);
      process.exit(1);
    });
  });
}
await app.listen({ port: cfg.server.port, host: cfg.server.host });
console.log(`\n  ${cfg.title} → http://${cfg.server.host}:${cfg.server.port}\n`);
// Niet `await`: de server luistert al, en een verwerping op dit topniveau is een
// unhandledRejection die het proces beëindigt zónder dat de onClose-hook draait
// — dus zonder `store.close()` en zonder ingecheckte WAL. `connectModels` vangt
// zelf al af en plant een herkansing; dit is de laatste vangregel.
void connectModels().catch((err: Error) => {
  console.error(`\n  ⚠️  De koppeling met de modelserver liep stuk: ${err.message}\n      De site blijft bereikbaar.\n`);
});
