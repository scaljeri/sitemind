// Only fixture entry points import this: a shell's database path or model
// endpoint must never override a disposable index or a local model stub.
for (const name of Object.keys(process.env)) {
  if (/^(?:SITEMIND_|AI_SITE_|KEYCLOAK_|JIRA_|CRAWL_|OLLAMA_HOST$)/.test(name)) delete process.env[name];
}

// A proxy turns a stub's intentional connection reset into its own HTTP 502.
const noProxy = [process.env.no_proxy ?? process.env.NO_PROXY, '127.0.0.1', 'localhost', '[::1]'].filter(Boolean).join(',');
process.env.NO_PROXY = process.env.no_proxy = noProxy;
