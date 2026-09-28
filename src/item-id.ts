/**
 * An item id as the store keys it.
 *
 * One function for every route that takes an id: the upload trimmed it, the
 * fingerprint check and DELETE did not. An item uploaded as `" pad "` was
 * stored as `pad`, could not be deleted by the id its owner knew it by, and
 * came back `needed` from every check — so it was re-sent on every run.
 * `readItem` in `upload.ts` trims the same way; a test holds the two together.
 */
export function normalizeItemId(id: string): string {
  return id.trim();
}
