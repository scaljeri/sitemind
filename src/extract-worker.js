// Registration inside the worker: the tsx loader of the main thread is not inherited everywhere.
import { register } from 'tsx/esm/api';
register();
await import('./extract-worker-main.ts');
