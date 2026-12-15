import { readSources, type Source } from './config.js';
import { AppError } from './request.js';
import { malformedField } from './upload.js';

export interface RegisteredSource extends Source {
  /** Descriptive metadata only. The server never fetches this address. */
  url?: string;
}

export interface SourceRegistration {
  source: RegisteredSource;
  created: boolean;
}

export function readSourceRegistration(raw: unknown): RegisteredSource {
  const invalid = (message: string): never => { throw new AppError('error.invalidsource', message); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return invalid('Register a source with an object containing id, title and an optional URL.');
  }
  const { url, ...declaration }: Record<string, unknown> = { ...raw };
  let source: Source;
  try {
    source = readSources([declaration])[0]!;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return invalid(error.message);
  }
  if (source.id.length > 128 || source.id === '.' || source.id === '..') {
    return invalid('Source id must be at most 128 characters and cannot be "." or "..".');
  }
  if (malformedField({ title: source.title }) || source.title.length > 512) {
    return invalid('Source title must be well-formed Unicode and at most 512 characters.');
  }
  if (url === undefined) return source;
  if (typeof url !== 'string' || malformedField({ url }) || url.length > 4096) {
    return invalid('Source URL must be a well-formed HTTP(S) URL of at most 4096 characters.');
  }
  let parsed: URL;
  try { parsed = new URL(url); } catch { return invalid('Source URL must be an absolute HTTP(S) URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    return invalid('Source URL must use HTTP(S) and must not contain credentials.');
  }
  parsed.hash = '';
  return { ...source, url: parsed.href };
}
