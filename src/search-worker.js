// Registratie binnen de worker: de tsx-loader van de hoofdthread wordt niet overal geërfd.
import { register } from 'tsx/esm/api';
register();
await import('./search-worker-main.ts');
