/**
 * Opening an index: the connection pragmas, the schema, every migration an
 * older database needs, and the keyword index that may or may not exist on
 * this Node build. `Store`'s constructor calls the three entry points in
 * order — `openDatabase`, `migrateSchema`, `openKeywordIndex` — and lends
 * itself through `SchemaHost`, because some steps write through the same
 * transaction and statement cache as the store itself.
 */
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_sources (
  id    TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  url   TEXT,
  roles TEXT
);
CREATE TABLE IF NOT EXISTS pages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  url         TEXT NOT NULL,
  source      TEXT NOT NULL,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  language    TEXT,
  fetched_at  INTEGER NOT NULL,
  -- What the source itself says about the last change (lastUpdated in an
  -- upload item), in ms since epoch. NULL when the source sends no date.
  -- Two users: the recency weighting in search, and the skipping of an
  -- unchanged item when pushing — without that last one a nightly run
  -- embeds everything again for a handful of changes.
  source_updated INTEGER,
  -- SHA-256 over exactly what determines the result: the content, the
  -- format and the title. This makes "has this already been done?" a fact
  -- instead of a claim by the source. That is what lets an aborted upload
  -- resume without embedding everything again, and what recognizes a real
  -- change even when the source does not update its lastUpdated.
  content_hash TEXT,
  input_hash TEXT,
  -- The id the source gives this item, unique within that source. It is the
  -- identity, not the URL: renaming a Confluence page changes the URL (the
  -- title is in it), and comparing on the URL then gave a second page with the
  -- same content while the old one stayed — both citable. NULL when the
  -- source sends no id; the comparison then falls back to the URL.
  external_id TEXT,
  -- Which model the vectors of this page were made with. Without this field a
  -- half model switch (run aborted, then a different embed model) could leave
  -- old and new vectors mixed together: with an equal dimension they were
  -- simply compared with each other, with a different dimension loadVectors
  -- silently dropped the minority. Both times without any notice.
  embed_model TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS chunks (
  id         INTEGER PRIMARY KEY,
  page_id    INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  ordinal    INTEGER NOT NULL,
  heading    TEXT NOT NULL DEFAULT '',
  anchor_url TEXT NOT NULL,
  text       TEXT NOT NULL,
  embedding  BLOB
);
CREATE INDEX IF NOT EXISTS chunks_page_idx ON chunks(page_id);
-- stats() groups by source and is requested every 15 seconds by every open
-- tab. Without this index that is a full scan: on 800,000 pages 95 ms per
-- call, and that for every visitor.
CREATE INDEX IF NOT EXISTS pages_source_idx ON pages(source);
CREATE INDEX IF NOT EXISTS pages_source_url_idx ON pages(source, url);
CREATE INDEX IF NOT EXISTS pages_model_source_idx ON pages(embed_model, source);
CREATE INDEX IF NOT EXISTS pages_fetched_idx ON pages(fetched_at);
CREATE TABLE IF NOT EXISTS vector_changes (
  page_id INTEGER PRIMARY KEY,
  revision INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS vector_changes_revision_idx ON vector_changes(revision);
`;

/**
 * The migration level `migrateSchema` stamps into `PRAGMA user_version`.
 *
 * **Bump it whenever you add a step to `migrateSchema`** — a column, an index
 * that has to be built from existing rows, a table rebuild. A database stamped
 * with the current number skips the introspection (`table_info`, `index_list`)
 * and the duplicate scan, and a step added without a bump would therefore
 * never run on an index that was opened once before. `SCHEMA` itself and the
 * keyword-index checks run on every open regardless: they are cheap, and the
 * keyword index depends on the SQLite build, not on the file.
 */
export const SCHEMA_VERSION = 4;

/**
 * May `migrateSchema` skip its checks?
 *
 * Only on an exact match. A database from before `user_version` was used reads
 * 0 and runs every check once. A higher number comes from a newer build that
 * was rolled back: the checks are idempotent, so running them costs one slower
 * open, and stamping this build's number makes the newer build check again
 * when it returns — never the other way round.
 */
export function schemaIsCurrent(userVersion: number): boolean {
  return userVersion === SCHEMA_VERSION;
}

/**
 * The BM25 half of search. Not every Node build has FTS5 in its built-in
 * SQLite; that is why this is a separate step that is allowed to fail.
 *
 * Contentless where SQLite allows it. Nothing reads a text column back out of
 * `chunks_fts` — search wants the rowid and `bm25()`, and the text itself comes
 * from `chunks` — so storing it a second time only cost disk and page cache:
 * measured 51.6 MB against 10.3 MB for the keyword index on 20,000 chunks.
 * `contentless_delete=1` is what keeps deleting by rowid possible, and that
 * option only exists from SQLite 3.43 onwards; an older build keeps the old
 * table. Never add `highlight()` or `snippet()` on this table: on a contentless
 * table they return NULL, without an error.
 */
export function ftsSchema(sqliteVersion: string): { sql: string; contentless: boolean } {
  const [major = 0, minor = 0] = sqliteVersion.split('.').map(Number);
  const contentless = major > 3 || (major === 3 && minor >= 43);
  const options = contentless ? ", content='', contentless_delete=1" : '';
  return {
    sql: `CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text, heading, title, tokenize='unicode61'${options});`,
    contentless,
  };
}

/**
 * Does the existing keyword table have to be dropped and recreated?
 *
 * `CREATE ... IF NOT EXISTS` does nothing to a table that is already there, so
 * an index from before the contentless schema would keep its 5x larger copy of
 * the text forever. Dropping is safe: the table is derived from `chunks`, and
 * the open path rebuilds it (`repairFtsIfStale`).
 */
export function ftsNeedsRecreate(existingSql: string | null, contentless: boolean): boolean {
  if (!existingSql) return false;
  return /content\s*=\s*''/i.test(existingSql) !== contentless;
}

/**
 * Does the keyword index have to be rebuilt?
 *
 * Two independent reasons. The `ftsDirty` flag is there when *we* stopped
 * halfway through a write. The count difference catches the other side: a
 * writer outside this app. The old version looked only at the counts and
 * thereby missed every divergence with an equal number of rows.
 */
export function needsFtsRebuild(dirty: boolean, chunks: number, indexed: number): boolean {
  return dirty || chunks !== indexed;
}

/**
 * What the open path borrows from `Store`. The migrations write through the
 * store's own `transaction` (so `noteForeignWrites` and the commit count stay
 * right) and its statement cache; `deletePage` is the store's, because a page
 * that goes also has to leave its FTS rows and its change marker behind.
 */
export interface SchemaHost {
  readonly db: DatabaseSync;
  prepare(sql: string): ReturnType<DatabaseSync['prepare']>;
  transaction<T>(work: () => T): T;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  deletePage(id: number): void;
  /**
   * "This commit was ours, and no vector moved." A migration that commits
   * without it looks like a foreign writer to a search worker whose cache is
   * already warm, and that resets the whole cache.
   */
  bumpRevision(): void;
  /** After DDL replaced a table, cached statements on it are stale. */
  clearStatements(): void;
}

/** How long a write waits for a lock another connection holds. */
export const BUSY_TIMEOUT_MS = 5000;

/** The connection with the pragmas every open needs, before any schema is touched. */
export function openDatabase(abs: string, busyTimeoutMs = BUSY_TIMEOUT_MS): DatabaseSync {
  // Without a busy timeout a write immediately throws "database is locked"
  // as soon as the CLI and the server work on the same index at once.
  const db = new DatabaseSync(abs, { timeout: busyTimeoutMs });
  // The option above only exists since Node 24.0 (and 22.16) and is silently
  // ignored before that — so the promise held exactly not on the versions
  // where it is needed most. The PRAGMA works on every build; setting it
  // twice can do no harm.
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`);
  db.exec('PRAGMA journal_mode = WAL');
  // NORMAL instead of FULL: in WAL mode that skips the fsync per commit and
  // only syncs at a checkpoint. Measured 5-10x faster per-item commit on an SD
  // card. The price: a power cut or an OS crash can lose the last commits —
  // never corrupt the database — and the hash-based resume re-sends exactly
  // those on the next push. A crash of the process alone loses nothing.
  db.exec('PRAGMA synchronous = NORMAL');
  // The automatic checkpoint runs inside whichever commit crosses the
  // threshold, on the committing thread. This (~40 MiB at 4 KiB pages) is the
  // setting until a store's first commit starts its checkpoint worker, which
  // turns it off for that connection; see `Store.afterCommit`. Not 0 here: a
  // connection without a worker would then never checkpoint.
  db.exec('PRAGMA wal_autocheckpoint = 10000');
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

/**
 * The tables, and everything an index written by an older build needs to
 * match them. Skipped, apart from `SCHEMA` itself, on a database that already
 * carries `SCHEMA_VERSION`: on 20,000 pages the duplicate scan alone was 10 ms
 * of every open, and the search worker opens the file again on every restart.
 * Closes the connection before it throws, so a refused index is not left open.
 */
export function migrateSchema(host: SchemaHost, abs: string): void {
  const { db } = host;
  const userVersion = (host.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (schemaIsCurrent(userVersion)) {
    db.exec(SCHEMA);
    return;
  }
  // Before `SCHEMA`, because after that `source` always exists and this can
  // no longer be seen. An index from before the conversion to sources carries
  // `pages.site`: a key that was derived from a URL or a path, and which
  // therefore cannot be mapped one-to-one onto a `sources[].id`. Guessing
  // would be the worst thing here — a wrong guess leaves the app running with
  // content under a source where it does not belong. So one clear error that
  // names the next step.
  const oldColumns = host.prepare('PRAGMA table_info(pages)').all() as { name: string }[];
  if (oldColumns.some((c) => c.name === 'site') && !oldColumns.some((c) => c.name === 'source')) {
    db.close();
    throw new Error(
      `The index in ${abs} predates the conversion to sources: it still has a column "site" ` +
        `with a derived key. That cannot be mapped onto a "sources[].id" automatically. ` +
        `Remove the index (index.db, index.db-wal and index.db-shm) and push the content again.`,
    );
  }
  db.exec(SCHEMA);
  // An existing database from before this column: adding it cannot happen in
  // SCHEMA, because CREATE TABLE IF NOT EXISTS does nothing to a table that
  // already exists.
  const columns = host.prepare('PRAGMA table_info(pages)').all() as { name: string }[];
  const has = (name: string) => columns.some((c) => c.name === name);
  if (!has('embed_model')) {
    db.exec("ALTER TABLE pages ADD COLUMN embed_model TEXT NOT NULL DEFAULT ''");
  }
  if (!has('source_updated')) {
    db.exec('ALTER TABLE pages ADD COLUMN source_updated INTEGER');
  }
  if (!has('content_hash')) {
    db.exec('ALTER TABLE pages ADD COLUMN content_hash TEXT');
  }
  if (!has('input_hash')) db.exec('ALTER TABLE pages ADD COLUMN input_hash TEXT');
  if (!has('external_id')) {
    db.exec('ALTER TABLE pages ADD COLUMN external_id TEXT');
  }
  const sourceColumns = host.prepare('PRAGMA table_info(api_sources)').all() as { name: string }[];
  if (!sourceColumns.some((c) => c.name === 'roles')) {
    db.exec('ALTER TABLE api_sources ADD COLUMN roles TEXT');
  }
  migratePageIdentity(host);
  dedupeIdentities(host);
  // Unique per source, not globally: "PROJ-123" in Jira and "PROJ-123" in a
  // wiki are two things. A partial index, because NULL means "this source
  // sends no id" and that may occur as often as it likes.
  try {
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS pages_source_extid_idx
       ON pages(source, external_id) WHERE external_id IS NOT NULL`,
    );
  } catch (err) {
    // Never let a bare SQLite line escape: this is the path an existing index
    // falls over on, and then a next step belongs with it.
    db.close();
    throw new Error(
      `The index in ${abs} contains two items with the same id within one source and cannot be ` +
        `converted. Remove the index (index.db, index.db-wal and index.db-shm) and push the content ` +
        `again. (${(err as Error).message})`,
    );
  }
  stampSchemaVersion(db);
}

/**
 * Records that every step above has run. Last, so a migration that throws
 * halfway leaves the old number and runs again on the next open — the
 * duplicate that `dedupeIdentities` exists for was exactly such a half run.
 *
 * Without waiting for the write lock. Opening must not block on it (see
 * `repairFtsIfStale`), and an index that has only to be stamped is otherwise
 * fine: when another connection holds the lock, the stamp is simply left for
 * the next open, which runs the checks once more.
 */
function stampSchemaVersion(db: DatabaseSync): void {
  const { timeout } = db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
  db.exec('PRAGMA busy_timeout = 0');
  try {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  } catch (err) {
    if (!/locked|busy/i.test((err as Error).message)) throw err;
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
}

/**
 * Creates the keyword table when this Node build has FTS5, brings an old one
 * up to date and repairs it when it drifted. Returns whether FTS5 is there.
 */
export function openKeywordIndex(host: SchemaHost): boolean {
  // A Node without FTS5 must not block the app: the semantic half of search
  // simply works, only exact terms then count for less.
  const version = (host.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
  const fts = ftsSchema(version);
  try {
    host.db.exec(fts.sql);
  } catch (err) {
    if (!/no such module: fts5/i.test((err as Error).message)) throw err;
    return false;
  }
  migrateFtsSchema(host, fts);
  repairFtsIfStale(host, fts.contentless);
  // Temporary, so per connection: it writes nothing to the database file,
  // and the search worker — which runs the keyword queries — may create it
  // too. Created here and not on first use, because DDL inside the read
  // snapshot of `searchCandidates` would invalidate its statements.
  host.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.chunks_fts_vocab USING fts5vocab(main, chunks_fts, 'row')");
  return true;
}

/**
 * Replaces a keyword table whose schema is not the one this SQLite should
 * have (see `ftsSchema`). Checked again under the write lock, because the
 * search worker opens the same file.
 */
function migrateFtsSchema(host: SchemaHost, fts: { sql: string; contentless: boolean }): void {
  const existing = () => (host.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='chunks_fts'")
    .get() as { sql: string } | undefined)?.sql ?? null;
  if (!ftsNeedsRecreate(existing(), fts.contentless)) return;
  host.transaction(() => {
    if (!ftsNeedsRecreate(existing(), fts.contentless)) return;
    host.db.exec('DROP TABLE chunks_fts');
    host.db.exec(fts.sql);
    // An explicit mark rather than relying on the count difference: the
    // rebuild in `repairFtsIfStale` must happen even on an empty index.
    host.setMeta('ftsDirty', '1');
    host.bumpRevision();
  });
  host.clearStatements();
}

/**
 * Cleans up the phantom duplicate that the old `UNIQUE(url)` could create.
 *
 * Under that index a renamed page produced a second row: same `external_id`,
 * different URL. That is exactly why the identity moved to
 * `(source, external_id)` — but the unique index that enforces it then failed
 * on those duplicates. Measured: the table rebuild committed, the index
 * creation threw, and at the *next* start `migratePageIdentity` saw no
 * `UNIQUE(url)` any more, skipped, and failed identically. The database was
 * thereby permanently unstartable.
 *
 * The newest row wins: that is the version the source delivered last.
 */
function dedupeIdentities(host: SchemaHost): void {
  const duplicates = host.prepare(
    `SELECT source, external_id FROM pages WHERE external_id IS NOT NULL
     GROUP BY source, external_id HAVING COUNT(*) > 1`,
  ).all() as { source: string; external_id: string }[];
  if (!duplicates.length) return;
  let removed = 0;
  host.transaction(() => {
    const sameId = host.prepare(
      `SELECT id FROM pages WHERE source=? AND external_id=? ORDER BY fetched_at DESC, id DESC`,
    );
    for (const row of duplicates) {
      const ids = sameId.all(row.source, row.external_id) as { id: number }[];
      for (const { id } of ids.slice(1)) { host.deletePage(id); removed++; }
    }
  });
  console.warn(
    `  ℹ️  ${removed} duplicate page(s) cleaned up: ${duplicates.length} item id(s) were in there more\n` +
      `      than once, a remnant of the old URL identity. The newest version has been kept.`,
  );
}

function needsPageIdentityMigration(host: SchemaHost): boolean {
  const { sql } = host.prepare("SELECT sql FROM sqlite_schema WHERE name='pages' AND type='table'").get() as { sql: string };
  if (!/\bAUTOINCREMENT\b/i.test(sql)) return true;
  const indexes = host.prepare('PRAGMA index_list(pages)').all() as { name: string; unique: number }[];
  return indexes.some((index) => {
    if (!index.unique) return false;
    const columns = host.prepare('SELECT name FROM pragma_index_info(?)').all(index.name) as { name: string }[];
    return columns.length === 1 && columns[0]?.name === 'url';
  });
}

/** Both removing UNIQUE(url) and adding AUTOINCREMENT require a table rebuild. */
function migratePageIdentity(host: SchemaHost): void {
  if (!needsPageIdentityMigration(host)) return;
  const { db } = host;
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    host.transaction(() => {
      if (!needsPageIdentityMigration(host)) return;
      const definition = SCHEMA.slice(SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS pages ('), SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS chunks ('));
      db.exec(definition.replace('IF NOT EXISTS pages', 'pages_new'));
      db.exec(`INSERT INTO pages_new(id,url,source,title,description,language,fetched_at,source_updated,content_hash,input_hash,external_id,embed_model)
        SELECT id,url,source,title,description,language,fetched_at,source_updated,content_hash,input_hash,external_id,embed_model FROM pages;
        DROP TABLE pages;
        ALTER TABLE pages_new RENAME TO pages;`);
      // Copying the live ids seeds the sequence. Keep deleted handles from
      // change markers too; the revision also counts inserts whose markers were pruned.
      db.exec(`UPDATE sqlite_sequence SET seq = max(seq,
        coalesce((SELECT max(page_id) FROM vector_changes), 0),
        coalesce((SELECT cast(value AS INTEGER) FROM meta WHERE key = 'vectorRevision'), 0))
        WHERE name = 'pages'`);
      db.exec(SCHEMA);
      if (host.prepare('PRAGMA foreign_key_check').all().length) {
        throw new Error('Page identity migration broke a reference; changes rolled back.');
      }
      // Page ids, chunks and vectors are kept as they were.
      host.bumpRevision();
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/**
 * Chunks that were written by a Node without FTS5 have no keyword rows, and
 * deletions without FTS5 leave orphans behind instead. Anyone who switches
 * between Node builds would then permanently get half search results, without
 * anything reporting it. If they diverge: rebuild.
 */
function repairFtsIfStale(host: SchemaHost, contentless: boolean): void {
  // Two signals, because they cover different cases. The marker catches our
  // own writes on a Node without FTS5: those leave the count the same but
  // produce dead rowids, and a count does not see that. The count catches
  // what happened outside the app — another process, a manual intervention —
  // because no marker knows about that.
  //
  // Counting happens outside a transaction. It used to be inside `BEGIN
  // IMMEDIATE`, so every open grabbed the write lock, even when there was
  // nothing to repair: measured 5183 ms before the constructor gave up while
  // a bulk upload held the lock. A restart of the server or of the search
  // worker thereby fell over on something that was otherwise fine. If the
  // counts differ, they are established again inside the transaction.
  const dirty = host.getMeta('ftsDirty') === '1';
  const count = () => ({
    chunks: (host.prepare('SELECT COUNT(*) n FROM chunks').get() as { n: number }).n,
    // `_docsize` has exactly one row per indexed chunk and is a plain table;
    // counting the FTS table itself walks the index. Measured 42 ms at
    // 100,000 chunks against 1 ms (old schema; 10 ms contentless).
    indexed: (host.prepare('SELECT COUNT(*) n FROM chunks_fts_docsize').get() as { n: number }).n,
  });
  // And nothing is written on the clean path. Clearing a flag that is already
  // clear still takes the write lock, because `setMeta` runs in autocommit:
  // measured with another connection holding `BEGIN IMMEDIATE`, the
  // constructor gave up after 5233 ms with "database is locked" while a plain
  // read on the same file took 0 ms throughout. The search worker is supposed
  // to restart after an OOM, and an OOM is most likely *during* a bulk
  // upload — exactly when that lock is held.
  if (!dirty) {
    const first = count();
    if (!needsFtsRebuild(dirty, first.chunks, first.indexed)) return;
  }

  let repaired: { chunks: number; indexed: number } | null = null;
  host.transaction(() => {
    // Count again inside the lock: a concurrent index run may have committed
    // between the check above and this point, and then the server would do a
    // full rebuild on the basis of a difference that no longer exists.
    const { chunks, indexed } = count();
    host.setMeta('ftsDirty', '0');
    // Every path through here commits, and only keyword rows change.
    host.bumpRevision();
    if (!needsFtsRebuild(dirty, chunks, indexed)) return;

    // On a contentless table a plain DELETE removes row by row, each one
    // read back out of the index to know what to remove; 'delete-all' drops
    // the index in one step. A table with content does not accept it.
    host.db.exec(contentless ? "INSERT INTO chunks_fts(chunks_fts) VALUES('delete-all')" : 'DELETE FROM chunks_fts');
    host.db.exec(
      `INSERT INTO chunks_fts(rowid, text, heading, title)
       SELECT c.id, c.text, c.heading, p.title
       FROM chunks c JOIN pages p ON p.id = c.page_id`,
    );
    repaired = { chunks, indexed };
  });

  // Report outside the transaction: writing to the console while you hold the
  // write lock holds up a concurrent index run unnecessarily.
  const h = repaired as { chunks: number; indexed: number } | null;
  if (h) {
    console.warn(
      `  ℹ️  Keyword index was out of step (${h.indexed} of ${h.chunks} chunks); rebuilt.`,
    );
  }
}
