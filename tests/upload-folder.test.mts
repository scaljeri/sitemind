import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import { createApp } from '../src/app.js';
import { folderSettings, optionalModule, readDocument, uploadFolder } from '../scripts/upload-folder.js';
import { baseConfig, close, listen, settlesWithin, until } from './helpers.mjs';

function pdf(pages: string[]): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  pages.forEach((text, i) => {
    const stream = text ? `BT /F1 14 Tf 50 750 Td (${text.replace(/[\\()]/g, '\\$&')}) Tj ET` : '';
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  let text = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, i) => {
    offsets.push(Buffer.byteLength(text));
    text += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const start = Buffer.byteLength(text);
  text += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) text += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return Buffer.from(`${text}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
}

function zip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const filename = Buffer.from(name), data = Buffer.from(text);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    header.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    parts.push(header, filename, data);
    directory.push(central, filename);
    offset += header.length + filename.length + data.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}

function docx(): Buffer {
  return zip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/styles.xml': '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Wordheading</w:t></w:r></w:p><w:p><w:r><w:t>A Word document with enough readable content to store and find again.</w:t></w:r></w:p></w:body></w:document>',
  });
}

test('Folder document extraction preserves formats, PDF pages, Word headings and file identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-documents-'));
  try {
    for (const [filename, body, format] of [
      ['space #?.MD', '# Notes\n\nThese notes contain useful markdown content.', 'markdown'],
      ['page.htm', '<h1>HTML heading</h1><p>HTML content.</p>', 'html'],
      ['plain.txt', 'A plain text document.', 'text'],
    ]) {
      const file = join(dir, filename!);
      writeFileSync(file, body!);
      const { item } = await readDocument(file, dir);
      assert.equal(item.body, body);
      assert.equal(item.format, format);
      assert.equal(item.url, pathToFileURL(file).href);
      assert.equal(item.title, filename);
      assert.equal(item.id, createHash('sha256').update(item.url).digest('hex'));
      assert.ok(Number.isFinite(Date.parse(item.lastUpdated)));
      assert.equal((await readDocument(file, dir)).item.id, item.id);
    }
    // A directory swapped for a symlink after the walk listed it: O_NOFOLLOW
    // only guards the last path component, so the file behind it used to be read.
    const outside = mkdtempSync(join(tmpdir(), 'sitemind-outside-'));
    try {
      writeFileSync(join(outside, 'secret.txt'), 'Never leave the selected folder.');
      symlinkSync(outside, join(dir, 'swapped'));
      await assert.rejects(readDocument(join(dir, 'swapped', 'secret.txt'), dir), /outside the selected folder/);
    } finally { rmSync(outside, { recursive: true, force: true }); }
    const utf16 = join(dir, 'utf16.txt');
    writeFileSync(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Unicode notes: café.', 'utf16le')]));
    assert.equal((await readDocument(utf16, dir)).item.body, 'Unicode notes: café.');
    const paper = join(dir, 'paper.pdf');
    writeFileSync(paper, pdf(['First PDF page.', 'Second PDF page.']));
    const extracted = await readDocument(paper, dir);
    assert.match(extracted.item.body, /First PDF page\.\n\nSecond PDF page\./);
    assert.equal(extracted.item.format, 'text');
    const word = join(dir, 'word.docx');
    writeFileSync(word, docx());
    const result = await readDocument(word, dir);
    assert.equal(result.item.format, 'html');
    assert.match(result.item.body, /<h1>Wordheading<\/h1>/);
    assert.match(result.item.body, /<p>A Word document/);
    assert.deepEqual(result.warnings, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Folder extraction rejects unsupported, corrupt, empty, binary and oversized inputs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-documents-invalid-'));
  try {
    for (const [name, body, message] of [
      ['old.doc', Buffer.from('old Word'), /Unsupported/],
      ['broken.pdf', Buffer.from('not a PDF'), /PDF|format/i],
      ['broken.docx', Buffer.from('not a ZIP'), /zip|directory/i],
      ['scan.pdf', pdf(['']), /OCR/],
      ['empty.txt', Buffer.from(' \n'), /No readable text/],
      ['binary.txt', Buffer.from('binary\0data'), /binary data/],
      ['encoding.txt', Buffer.from([0xff]), /UTF-8/],
    ] as const) {
      const file = join(dir, name);
      writeFileSync(file, body);
      await assert.rejects(readDocument(file, dir), message);
    }
    const large = join(dir, 'large.txt');
    const descriptor = openSync(large, 'w');
    try { ftruncateSync(descriptor, 64 * 1024 * 1024 + 1); } finally { closeSync(descriptor); }
    await assert.rejects(readDocument(large, dir), /64 MiB/);
    const link = join(dir, 'link.txt');
    symlinkSync(large, link);
    await assert.rejects(readDocument(link, dir), /ELOOP|symbolic/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Folder uploader indexes real documents recursively, resumes and never deletes missing files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-folder-api-'));
  const input = join(dir, 'input');
  mkdirSync(join(input, 'nested'), { recursive: true });
  mkdirSync(join(input, '.hidden'));
  writeFileSync(join(input, '.hidden', 'secret.txt'), 'Do not upload hidden documents.');
  writeFileSync(join(dir, 'outside.txt'), 'Do not follow links outside the folder.');
  symlinkSync(join(dir, 'outside.txt'), join(input, 'outside.txt'));
  symlinkSync(input, join(input, 'loop'));
  writeFileSync(join(input, 'a-broken.pdf'), 'not a PDF');
  writeFileSync(join(input, 'notes.md'), '# Markdownheading\n\nMarkdown notes with enough useful content to index properly.');
  writeFileSync(join(input, 'nested', 'plain.txt'), 'A useful document describing how to install and configure this application.');
  writeFileSync(join(input, 'page.HTML'), '<h1>Htmlheading</h1><p>An HTML document with enough content to appear in the index.</p>');
  writeFileSync(join(input, 'paper.pdf'), pdf(['Pdfuniqueterm appears in this useful document about reading local files.']));
  writeFileSync(join(input, 'word.docx'), docx());
  writeFileSync(join(input, 'old.doc'), 'Unsupported legacy Word file.');
  writeFileSync(join(input, 'image.png'), 'Not a text document.');
  const cfg = await baseConfig();
  cfg.dbPath = join(dir, 'index.db');
  cfg.embed = null;
  cfg.sources = [];
  const { app, store } = await createApp(cfg, 'folder-test-token');
  const logs: string[] = [];
  try {
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const options = { directory: input, source: 'files', sourceTitle: 'Local documents', base, token: 'folder-test-token' };
    const first = await uploadFolder(options, (line: string) => logs.push(line));
    assert.deepEqual(first, { new: 5, updated: 0, skipped: 2, failed: 1, total: 8, notSent: 0, empty: false });
    assert.deepEqual(store.sources(), [{ id: 'files', title: 'Local documents' }]);
    assert.equal(store.countPages('files'), 5);
    assert.ok(logs.some((line) => /failed a-broken.pdf/.test(line)));
    assert.ok(logs.some((line) => /old.doc.*export as .docx/.test(line)));
    await t.test('PDF text and DOCX headings are searchable with local citations', (t) => {
      if (!store.hasFts) return t.skip('FTS5 is not available in this Node build.');
      const wordHits = store.keywordSearch('Wordheading', 5);
      assert.ok(wordHits.length);
      assert.ok([...store.getChunks(wordHits.map((hit) => hit.id)).values()]
        .some((chunk) => chunk.heading.includes('Wordheading') && chunk.anchorUrl.startsWith('file://')));
      assert.ok(store.keywordSearch('Pdfuniqueterm', 5).length);
    });
    const second = await uploadFolder(options, () => {});
    assert.equal(second.new, 0);
    assert.equal(second.skipped, 7);
    assert.equal(second.failed, 1);
    writeFileSync(join(input, 'nested', 'plain.txt'), 'An updated document with new instructions and enough useful content for the index.');
    const third = await uploadFolder(options, () => {});
    assert.equal(third.updated, 1);
    assert.equal(store.countPages('files'), 5);
    rmSync(join(input, 'notes.md'));
    await uploadFolder(options, () => {});
    assert.equal(store.countPages('files'), 5, 'missing local files do not remove stored content');
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Folder uploader stops after repeated connection loss and leaves remaining files unsent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-folder-unreachable-'));
  for (let i = 0; i < 5; i++) writeFileSync(join(dir, `${i}.txt`), 'A readable document with enough text to upload.');
  let requests = 0;
  const api = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.setHeader('content-type', 'application/json');
      return res.end('{"sources":[{"id":"files"}]}');
    }
    requests++;
    req.socket.destroy();
  });
  try {
    const base = `http://127.0.0.1:${await listen(api)}`;
    const logs: string[] = [];
    const result = await uploadFolder({ directory: dir, source: 'files', base, token: 'test-token',
      batchSize: 1, concurrency: 1 },
      (line: string) => logs.push(line));
    assert.equal(requests, 3);
    assert.equal(result.failed, 3);
    assert.equal(result.notSent, 2);
    assert.ok(logs.some((line) => /App unreachable/.test(line)));
  } finally {
    await close(api);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Folder uploader batches files and a refused token ends the run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-folder-batch-'));
  for (let i = 0; i < 5; i++) writeFileSync(join(dir, `${i}.txt`), `Readable document number ${i} with enough text.`);
  const bodies: unknown[] = [];
  let refuse = false;
  const api = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') return res.end('{"sources":[{"id":"files","pages":0}]}');
    let raw = '';
    for await (const part of req) raw += part;
    if (refuse) { res.statusCode = 401; return res.end('{"message":"Invalid token"}'); }
    const body = JSON.parse(raw);
    bodies.push(body);
    const items = Array.isArray(body) ? body : [body];
    res.end(JSON.stringify({ results: items.map((item: { id: string }) => ({ id: item.id, status: 'new' })) }));
  });
  try {
    const base = `http://127.0.0.1:${await listen(api)}`;
    const result = await uploadFolder({ directory: dir, source: 'files', base, token: 't', batchSize: 3, concurrency: 1 }, () => {});
    assert.equal(result.new, 5);
    assert.equal(bodies.length, 2, 'five files go out in two requests');
    assert.equal((bodies[0] as unknown[]).length, 3);
    refuse = true;
    await assert.rejects(uploadFolder({ directory: dir, source: 'files', base, token: 't', batchSize: 1, concurrency: 1 }, () => {}),
      /refused the upload.*Invalid token.*SITEMIND_ACCESS_TOKEN/);
  } finally {
    await close(api);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Folder settings prefer flags over the saved source record and expand a home path', () => {
  const saved = { folder: '/srv/notes', title: 'Notes', timeout: 30 };
  assert.deepEqual(folderSettings({ source: 'notes' }, [], saved, {}), {
    source: 'notes', title: 'Notes', folder: '/srv/notes', timeout: 30, timeoutMs: 30_000 });
  const flags = folderSettings({ source: 'notes', title: 'New', timeout: '2' }, ['~/docs'], saved, {});
  assert.deepEqual(flags, { source: 'notes', title: 'New', folder: join(homedir(), 'docs'), timeout: 2, timeoutMs: 2000 });
  assert.equal(folderSettings({ source: 'n' }, ['/a'], {}, { SITEMIND_TIMEOUT_MS: '5000' }).timeoutMs, 5000);
  assert.equal(folderSettings({ source: 'n' }, ['/a'], {}, {}).timeout, undefined, 'the .env timeout is not saved');
  assert.throws(() => folderSettings({ source: 'notes' }, [], {}, {}), /No saved folder/);
  assert.throws(() => folderSettings({ source: 'notes' }, ['/a', '/b'], {}, {}), /one folder path/);
});

test('Folder CLI reads .env, registers sources, streams uploads and reports failures without tokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-folder-cli-'));
  const input = join(dir, 'input');
  mkdirSync(input);
  writeFileSync(join(input, 'notes.md'), '# Notes\n\nUseful notes for a local folder import.');
  let deny = false, uploads = 0;
  const registrations: unknown[] = [];
  // What the stub saw, checked after each run: an assertion thrown inside the
  // handler never reaches the test, it only leaves the client hanging.
  const authorizations = new Set<string | undefined>();
  const posted: { url: string | undefined; format: unknown; itemUrl: unknown }[] = [];
  const api = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    authorizations.add(req.headers.authorization);
    if (deny) { res.statusCode = 401; return res.end('{"message":"Unauthorized"}'); }
    if (req.method === 'GET') return res.end('{"sources":[]}');
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    if (req.url === '/api/upload') {
      registrations.push(body);
      res.statusCode = 201;
      return res.end(JSON.stringify({ source: body }));
    }
    posted.push({ url: req.url, format: body.format, itemUrl: body.url });
    uploads++;
    res.setHeader('content-type', 'application/x-ndjson');
    res.end(`${JSON.stringify({ type: 'item', id: body.id, status: 'new' })}\n{"type":"summary","new":1,"failed":0}\n`);
  });
  const base = `http://127.0.0.1:${await listen(api)}`;
  writeFileSync(join(dir, '.env'), `SITEMIND_URL=${base}\nSITEMIND_ACCESS_TOKEN=folder-env-secret\n`);
  const script = fileURLToPath(new URL('../scripts/upload-folder.js', import.meta.url));
  const run = (args: string[]) => new Promise<{ code: number; output: string }>((resolve) => {
    execFile(process.execPath, [script, ...args], { cwd: dir, timeout: 15_000,
      env: { ...process.env, SITEMIND_URL: undefined, SITEMIND_ACCESS_TOKEN: undefined } },
    (error, stdout, stderr) => resolve({ code: Number(error?.code ?? 0), output: stdout + stderr }));
  });
  try {
    const first = await run(['--source', 'files', '--title', 'Local files', input]);
    assert.equal(first.code, 0, first.output);
    assert.match(first.output, /1 new, 0 updated, 0 skipped, 0 failed/);
    assert.doesNotMatch(first.output, /folder-env-secret|\x1b/);
    assert.deepEqual(registrations, [{ id: 'files', title: 'Local files' }]);
    assert.equal(uploads, 1);
    assert.deepEqual(posted, [{ url: '/api/upload/files', format: 'markdown', itemUrl: posted[0]!.itemUrl }]);
    assert.match(String(posted[0]!.itemUrl), /^file:/);
    const runFile = JSON.parse(readFileSync(join(dir, '.upload-folder.json'), 'utf8'));
    const record = runFile.sources.files;
    assert.equal(record.folder, input);
    assert.equal(record.title, 'Local files');
    assert.equal(runFile.url, undefined, 'no --url, no saved default');
    assert.equal(record.lastRun.status, 'completed');
    assert.equal(record.lastRun.new, 1);
    assert.doesNotMatch(readFileSync(join(dir, '.upload-folder.json'), 'utf8'), /folder-env-secret|Useful notes/);
    const again = await run(['--source', 'files']);
    assert.equal(again.code, 0, again.output);
    assert.equal(uploads, 2, 'only --source reuses the saved folder');
    const unknown = await run(['--source', 'nowhere']);
    assert.equal(unknown.code, 1);
    assert.match(unknown.output, /No saved folder for source "nowhere"/);
    const noTerminal = await run([]);
    assert.equal(noTerminal.code, 1);
    assert.match(noTerminal.output, /No terminal to ask/);
    deny = true;
    const refused = await run(['--source', 'files', input]);
    assert.equal(refused.code, 1);
    assert.match(refused.output, /token is not accepted/);
    assert.doesNotMatch(refused.output, /folder-env-secret/);
    assert.equal(uploads, 2, 'authentication fails before any file is uploaded');
    deny = false;
    writeFileSync(join(input, 'broken.pdf'), 'not a PDF');
    const partial = await run(['--source', 'files', input]);
    assert.equal(partial.code, 1);
    assert.match(partial.output, /1 new, 0 updated, 0 skipped, 1 failed/);
    const invalid = await run(['--source', 'files', '--timeout', '0', input]);
    assert.equal(invalid.code, 1);
    assert.match(invalid.output, /positive/);
    rmSync(join(input, 'broken.pdf'));
    rmSync(join(input, 'notes.md'));
    const empty = await run(['--source', 'files', input]);
    assert.equal(empty.code, 1);
    assert.match(empty.output, /No supported documents/);
    assert.equal(JSON.parse(readFileSync(join(dir, '.upload-folder.json'), 'utf8')).sources.files.lastRun.status, 'failed');
    assert.equal((await run(['--help'])).code, 0);
    assert.deepEqual([...authorizations], ['Bearer folder-env-secret'], 'every request carried the token from .env');
  } finally {
    await close(api);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Folder CLI prints a summary on SIGTERM and saves the run as interrupted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-folder-signal-'));
  const input = join(dir, 'input');
  mkdirSync(input);
  writeFileSync(join(input, 'notes.md'), '# Notes\n\nUseful notes for a local folder import.');
  let stalled = 0;
  const api = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') return res.end('{"sources":[{"id":"files","title":"Files"}]}');
    stalled++;
  });
  const base = `http://127.0.0.1:${await listen(api)}`;
  const script = fileURLToPath(new URL('../scripts/upload-folder.js', import.meta.url));
  try {
    const child = spawn(process.execPath, [script, '--source', 'files', '--url', base, input], {
      cwd: dir, env: { ...process.env, SITEMIND_ACCESS_TOKEN: 'secret' } });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
    try {
      await until(() => stalled > 0, 'the upload reached the stub');
      child.kill('SIGTERM');
      assert.equal(await settlesWithin(exited, 'the uploader exiting after SIGTERM'), 143, output);
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
    assert.match(output, /Interrupted: 0 new/);
    assert.match(output, /1 in flight/);
    assert.equal(JSON.parse(readFileSync(join(dir, '.upload-folder.json'), 'utf8')).sources.files.lastRun.status, 'interrupted');
  } finally {
    await close(api);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A PDF or Word reader missing from the image says how to get it', async () => {
  const missing = Object.assign(new Error("Cannot find package 'mammoth'"), { code: 'ERR_MODULE_NOT_FOUND' });
  await assert.rejects(optionalModule('mammoth', () => Promise.reject(missing)), /mammoth is not installed\. Run npm ci/);
  const other = new Error('broken');
  await assert.rejects(optionalModule('mammoth', () => Promise.reject(other)), (error) => error === other);
  // The image prunes them; package.json must keep them for a checkout.
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /npm uninstall --no-save --offline[^\n]* pdfjs-dist mammoth/);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.dependencies['pdfjs-dist'] && pkg.dependencies.mammoth);
});
