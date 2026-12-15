import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { extractPage, ExtractionError } from '../src/extract.js';
import { indexPage } from '../src/indexer.js';
import { readItems, inputHash } from '../src/upload.js';
import { embedDocuments } from '../src/embed-batcher.js';
import { ModelError, readJson } from '../src/model.js';
import { Store } from '../src/store.js';
import { itemHash } from '../src/upload.js';
import { checkedTest, close, fakeModel, listen } from './helpers.mjs';
import { ingestItem, mustExtract } from '../src/ingest.js';

test('Ingest edge cases — inline text, tables, legacy rows, model retries', async (t) => {
  console.log('\nEdge cases in extraction, identity and model responses');
  const url = 'https://example.test/policy';
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-edgecases-'));
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({sources:[{id:'a',title:'A'}],embed:null,dbPath:join(dir,'app.db')}));
  const cfg = await loadConfig(configFile);
  const {app, store} = await createApp(cfg, 'test-token');
  const headers = {authorization:'Bearer test-token'};
  const upload = async (payload: object) => (await app.inject({method:'POST',url:'/api/upload/a',headers,payload})).json();
  const item = {id:'policy',url,title:'Policy',format:'html',body:'<p>The original policy is preserved until a successful update.</p>'};
  try {
    await t.test('Inline text stays complete, in order and under the right heading', () => {
      const page = extractPage(url, '<main>Intro <strong>important</strong>.' +
        '<h2 id="terms">Terms</h2><div>Before <span>the list</span>.<p>Paragraph.</p>After <a href="#">the paragraph</a>.</div>' +
        '<ul><li>Parent<ul><li>Child</li></ul></li></ul><span>Conclusion.</span></main>');
      assert.deepEqual(page.blocks.map(b=>b.text), ['Intro important.','Before the list.','Paragraph.','After the paragraph.','- Parent','- Child','Conclusion.']);
      assert.deepEqual(page.blocks.slice(1).map(b=>b.headingPath),Array(6).fill(['','Terms']));
      assert(page.blocks.slice(1).every(b=>b.anchor === 'terms'));
      assert.deepEqual(extractPage(url,'<main><span>Complete inline content.</span></main>').blocks.map(b=>b.text),['Complete inline content.']);
      assert.deepEqual(extractPage(url,'<div class="content">Root <em>inline</em> text.</div>').blocks.map(b=>b.text),['Root inline text.']);
    });
    await t.test('An HTML update with nothing but inline text replaces the old content', async () => {
      assert.equal((await upload(item)).new,1);
      const changed = {...item,body:'<main><span>Replacement onboarding training takes thirty days.</span></main>'};
      assert.equal((await upload(changed)).updated,1);
      assert.equal(store.keywordSearch('replacement',10).length,1);
      assert.equal(store.keywordSearch('original',10).length,0);
      assert.equal((await upload(changed)).skipped,1);
    });
    await t.test('An empty or oversized extraction keeps the metadata and the content; DELETE stays explicit', async () => {
      const before = store.pageState({source:'a',externalId:item.id});
      for (const body of ['<script>nothing</script>','<table><tr><td colspan="1000000000">Huge</td></tr></table>']) {
        const response = await upload({...item,url:'https://example.test/moved',body});
        assert.equal(response.failed,1);
        assert.match(response.results[0].reason,/no text|256 columns/);
        assert.deepEqual(store.pageState({source:'a',externalId:item.id}),before);
        assert.equal(store.keywordSearch('replacement',10).length,1);
      }
      const deleted = (await app.inject({method:'DELETE',url:'/api/upload/a/policy',headers})).json();
      assert.equal(deleted.status,'deleted');
      assert.equal(store.keywordSearch('replacement',10).length,0);
    });
    await t.test('Normal tables keep their columns; expansion, rows and text are bounded', () => {
      const normal=extractPage(url,'<table><tr><th colspan="2">Name</th><th>Value</th></tr><tr><td>A</td><td>B</td><td>C</td></tr></table>');
      assert.equal(normal.blocks[0]!.text,'| Name | | Value |\n| --- | --- | --- |\n| A | B | C |');
      for (const table of [
        '<tr><td colspan="1000000000000000000000000000000">X</td></tr>',
        '<tr>'+ '<td>X</td>'.repeat(257) +'</tr>',
        '<tr><td>X</td></tr>'.repeat(10001),
        ('<tr><td colspan="100">X</td></tr>').repeat(1000),
        '<tr><td>'+ 'X'.repeat(2_000_001) +'</td></tr>',
      ]) assert.throws(()=>extractPage(url,`<table>${table}</table>`),ExtractionError);
    });
    await t.test('An oversized table still lets the other items in the same upload succeed', async () => {
      const response=await upload([{...item,id:'oversized',body:'<table><tr><td colspan="999999999">X</td></tr></table>'},
        {...item,id:'valid',body:'<p>Valid content from another independent item.</p>'}]);
      assert.equal(response.failed,1); assert.equal(response.new,1);
      assert.equal(store.pageState({source:'a',externalId:'oversized'}),null);
      assert.equal(store.keywordSearch('independent',10).length,1);
    });
    await t.test('Several ids on one URL work in the same batch and on a repeat', async () => {
      const batch=['one','two'].map(id=>({...item,id}));
      assert.equal((await upload(batch)).new,2);
      assert.equal((await upload(batch)).skipped,2);
      assert.equal((await upload([{...item,id:'one'},{...item,id:'one'}])).failed,1);
    });
    await t.test('A legacy record with the same date and a wrong fingerprint really is updated', async () => {
      const lastUpdated=Date.parse('2026-09-01T00:00:00Z');
      const fresh={...item,id:'legacy',body:'<p>New policy grants thirty days of annual leave.</p>',lastUpdated};
      const fingerprint=inputHash(readItems(fresh).items[0]!);
      await indexPage({url,externalId:'legacy',html:'<p>Old policy grants twenty days of annual leave.</p>',
        sourceUpdated:lastUpdated,inputHash:fingerprint},'a',cfg,store);
      const needed=async ()=>(await app.inject({method:'POST',url:'/api/upload/a/check',headers,
        payload:[{id:'legacy',url,hash:fingerprint,lastUpdated}]})).json().results[0].needed;
      assert.equal(await needed(),true);
      assert.equal((await upload(fresh)).updated,1);
      assert.equal(store.keywordSearch('twenty',10).length,0);
      assert.equal(store.keywordSearch('thirty',10).length,1);
      assert(store.pageState({source:'a',externalId:'legacy'})!.hash);
      assert.equal(await needed(),false);
      assert.equal((await upload(fresh)).skipped,1);
    });
  } finally { await app.close(); rmSync(dir,{recursive:true,force:true}); }

  // Each case marks its texts with its own key, and the stub fails the first
  // request of each key: the cases share the server but not their attempts,
  // so they run side by side and the file waits for the 1 s backoff once.
  const attempts=new Map<string,number>();
  const started=new Map<string,()=>void>();
  const model=http.createServer(async (req,res)=>{
    let raw=''; for await (const data of req) raw+=data;
    if(req.method==='GET') return res.end(JSON.stringify(req.url==='/api/tags' ? {models:[{name:'embed'}]} : {data:[{id:'embed'}]}));
    const body=JSON.parse(raw) as {input:string[]};
    const key=body.input[0]!.split('#')[1]!;
    const failure=key.split(':')[1];
    attempts.set(key,(attempts.get(key)??0)+1);
    if (attempts.get(key)===1) {
      if(failure==='invalid-json') return res.end('{');
      res.writeHead(failure==='error-body' ? 503 : 200,{'content-type':'application/json'});
      res.write('{');
      if (failure==='cancel') { started.get(key)?.(); return; }
      setTimeout(()=>res.destroy(),20);
      return;
    }
    res.end(JSON.stringify(req.url==='/api/embed' ? {embeddings:body.input.map(()=>[3,4])} :
      {data:body.input.map((_,index)=>({index,embedding:[3,4]}))}));
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const host=`http://127.0.0.1:${(model.address() as {port:number}).port}`;
  const embedCfg=(protocol:string)=>({...cfg,embed:{host,protocol,model:'embed',keepAlive:'5m'}});
  try {
    const cases=['openai','ollama'].flatMap(protocol=>['disconnect','invalid-json','error-body'].map(mode=>({protocol,mode})));
    // Settled outcomes, so a case that fails early is not an unhandled rejection.
    const outcomes=new Map(cases.map(({protocol,mode})=>{
      const key=`${protocol}:${mode}`;
      return [key, embedDocuments(embedCfg(protocol),[`First document #${key}`,`Second document #${key}`])
        .then(vectors=>({vectors}),(error:unknown)=>({error}))] as const;
    }));
    const cancelled=(async()=>{
      const key='openai:cancel';
      const controller=new AbortController();
      const ready=new Promise<void>(resolve=>started.set(key,resolve));
      const work=embedDocuments(embedCfg('openai'),[`Cancelled document #${key}`],controller.signal);
      const rejected=assert.rejects(work,{name:'AbortError'});
      await ready; controller.abort(); await rejected;
      return attempts.get(key);
    })().then(count=>({count}),(error:unknown)=>({error}));
    for (const {protocol,mode} of cases) {
      await t.test(`${protocol}: ${mode} after the headers gets a retry and delivers the right vectors`,async()=>{
        const key=`${protocol}:${mode}`;
        const outcome=await outcomes.get(key)!;
        if ('error' in outcome) throw outcome.error;
        const {vectors}=outcome;
        assert.equal(attempts.get(key),2); assert.equal(vectors.length,2);
        assert(Math.abs(vectors[0]![0]!-.6)<1e-6); assert(Math.abs(vectors[1]![1]!-.8)<1e-6);
      });
    }
    await t.test('Cancelling during the response body stops the embedding without a retry',async()=>{
      const outcome=await cancelled;
      if ('error' in outcome) throw outcome.error;
      assert.equal(outcome.count,1);
    });
    await t.test('An AbortError without a cancelled consumer is a model error; a real cancellation keeps the reason',async()=>{
      const broken=()=>new Response(new ReadableStream({start(c){c.error(new DOMException('Deadline','AbortError'));}}));
      await assert.rejects(readJson(broken(),new AbortController().signal),ModelError);
      const controller=new AbortController(); controller.abort(new Error('User cancelled'));
      await assert.rejects(readJson(broken(),controller.signal),err=>err===controller.signal.reason);
    });
  } finally { model.closeAllConnections(); await new Promise<void>(resolve=>model.close(()=>resolve())); }
});

/**
 * Resuming and replacing. An upload of thousands of items is broken off;
 * running the command again has to pick up where it left off instead of
 * embedding everything anew. And content that really changed has to get
 * through, even if the source does not update its `lastUpdated` — which is why
 * the hash is decisive and not the date.
 *
 * The decision itself is `ingestItem()` in `src/ingest.ts`. What is tested
 * here is the basis underneath it: that the hash changes exactly when the
 * result changes, and that the store returns the values the decision is made
 * on.
 */
checkedTest('Resuming and replacing', async (check) => {
  const item = (overrides: Record<string, unknown> = {}) =>
    readItems({
      id: '10001',
      url: 'https://jira.test/browse/PROJ-1',
      body: 'Key: PROJ-1\n\nSummary: Something',
      lastUpdated: '2026-09-07T10:03:00Z',
      ...overrides,
    }).items[0]!;

  const baseline = itemHash(item());
  check('the same content gives the same hash', itemHash(item()) === baseline);
  check(
    'changed text gives a different hash',
    itemHash(item({ body: 'Key: PROJ-1\n\nSummary: Something else' })) !== baseline,
  );
  // The title goes into the document as `<title>` and therefore decides the
  // page title in the citation list; a change there has to be processed anew.
  check('a changed title gives a different hash', itemHash(item({ title: 'New' })) !== baseline);
  check(
    'a different format gives a different hash',
    itemHash(item({ body: '<p>Something</p>', format: 'html' })) !== baseline,
  );
  // `lastUpdated` steers the ranking, not the content. If only the date
  // changes, the document is identical and nothing has to be embedded again.
  check(
    'a different lastUpdated does not change the hash',
    itemHash(item({ lastUpdated: '2026-01-01T00:00:00Z' })) === baseline,
  );

  const resumeDir = mkdtempSync(join(tmpdir(), 'sitemind-resume-'));
  const dbPath = join(resumeDir, 'index.db');
  const store = new Store(dbPath);
  try {
    const key = (url: string, externalId?: string) => ({ source: 'x', url, externalId });
    check('an unknown page has no state', store.pageState(key('https://x.test/p')) === null);

    const url = 'https://x.test/p';
    store.upsertPage(
      {
        url,
        source: 'x',
        title: 'P',
        description: '',
        language: 'nl',
        embedModel: 'bge-m3',
        sourceUpdated: 1_700_000_000_000,
        contentHash: baseline,
      },
      [{ url, anchorUrl: url, pageTitle: 'P', heading: '', ordinal: 0, text: 'Text.' }],
      [],
    );

    const state = store.pageState(key(url));
    check(
      'the store returns hash, date and embed model',
      state?.hash === baseline &&
        state?.sourceUpdated === 1_700_000_000_000 &&
        state?.embedModel === 'bge-m3',
      JSON.stringify(state),
    );

    // A page from before this column carries no hash and has to be processed
    // once at the next upload, whatever its modification date.
    const old = 'https://x.test/old';
    store.upsertPage(
      {
        url: old,
        source: 'x',
        title: 'Old',
        description: '',
        language: 'nl',
        embedModel: 'bge-m3',
        sourceUpdated: 1_700_000_000_000,
      },
      [{ url: old, anchorUrl: old, pageTitle: 'Old', heading: '', ordinal: 0, text: 'Text.' }],
      [],
    );
    check('a page without a hash returns null', store.pageState(key(old))?.hash === null);

    // The bug that `external_id` repairs. Renaming a Confluence page changes
    // its URL, because the title is in it. Comparing on the URL then gave a
    // second page with the same content while the old one stayed — both
    // citable, and from the answer there was no telling which was the real one.
    const before = 'https://wiki.test/spaces/DOCS/pages/77/Getting+started';
    const after = 'https://wiki.test/spaces/DOCS/pages/77/Getting+started+with+plugins';
    const write = (url: string, title: string) =>
      store.upsertPage(
        {
          url,
          source: 'x',
          title,
          description: '',
          language: 'nl',
          embedModel: 'bge-m3',
          externalId: '77',
        },
        [{ url, anchorUrl: url, pageTitle: title, heading: '', ordinal: 0, text: `Text ${title}.` }],
        [],
      );

    const countBefore = store.countPages('x');
    write(before, 'Getting started');
    write(after, 'Getting started with plugins');
    check(
      'a renamed page does not yield a second row',
      store.countPages('x') === countBefore + 1,
      `${store.countPages('x') - countBefore} rows added`,
    );
    check(
      'and it can be found by its id, with the new URL',
      store.pageState({ source: 'x', url: 'does not matter', externalId: '77' })?.url === after,
      String(store.pageState({ source: 'x', url: 'does not matter', externalId: '77' })?.url),
    );
    check(
      'the old URL no longer exists',
      store.pageState(key(before)) === null,
      JSON.stringify(store.pageState(key(before))),
    );

    // The same id in another source is a different thing: "PROJ-123" in Jira
    // and in a wiki have nothing to do with each other.
    store.setSources([{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }]);
    store.upsertPage(
      {
        url: 'https://other.test/77',
        source: 'y',
        title: 'Other',
        description: '',
        language: 'nl',
        embedModel: 'bge-m3',
        externalId: '77',
      },
      [
        {
          url: 'https://other.test/77',
          anchorUrl: 'https://other.test/77',
          pageTitle: 'Other',
          heading: '',
          ordinal: 0,
          text: 'Other source.',
        },
      ],
      [],
    );
    check(
      'the same id in another source is a different page',
      store.countPages('y') === 1 && store.pageState({ source: 'x', url: after, externalId: '77' })?.url === after,
      `y=${store.countPages('y')}`,
    );
  } finally {
    store.close();
    rmSync(resumeDir, { recursive: true, force: true });
  }
});

test('Ingest — embedDim and a moved page, through indexPage and ingestItem', async (t) => {
  const model = fakeModel();
  const port = await listen(model);
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-ingest-write-'));
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    sources: [{ id: 'a', title: 'A' }], dbPath: join(dir, 'index.db'),
    embed: { host: `http://127.0.0.1:${port}`, protocol: 'openai', model: 'embed' },
  }));
  const cfg = await loadConfig(configFile);
  const store = new Store(cfg.dbPath);
  try {
    await t.test('indexPage pins embedDim inside the page transaction, not as a commit of its own', async () => {
      // A bare `setMeta` commits outside any revision bump; the search worker
      // reads that as a foreign writer and resets its whole cache.
      const setMeta = store.setMeta.bind(store);
      const outside: string[] = [];
      store.setMeta = (key, value) => {
        if (!store['db'].isTransaction) outside.push(key);
        return setMeta(key, value);
      };
      try {
        await indexPage({ url: 'https://example.test/one', html: '<h2 id="x">One</h2><p>The first page of this model.</p>' },
          'a', cfg, store);
      } finally { store.setMeta = setMeta; }
      assert.equal(store.getMeta('embedDim:embed'), '3');
      assert.deepEqual(outside, []);
    });
    await t.test('ingestItem: a URL-only change keeps every chunk row and moves its anchor', async () => {
      const body = '## Setup {#setup}\n\nInstall the agent first.\n\n## Usage {#usage}\n\nRun the agent daily.';
      const item = (url: string) => readItems({ id: 'moved', url, title: 'Moved', format: 'markdown', body }).items[0]!;
      assert.equal((await ingestItem(item('https://example.test/old'), 'a', cfg, store)).status, 'new');
      const rows = () => store['db'].prepare(
        "SELECT c.id, c.anchor_url FROM chunks c JOIN pages p ON p.id = c.page_id WHERE p.external_id = 'moved' ORDER BY c.ordinal",
      ).all() as { id: number; anchor_url: string }[];
      const before = rows();
      const outcome = await ingestItem(item('https://example.test/new'), 'a', cfg, store);
      assert.equal(outcome.status, 'updated');
      const after = rows();
      assert.deepEqual(after.map((r) => r.id), before.map((r) => r.id), 'deleted and reinserted every chunk');
      assert(after.every((r) => r.anchor_url.startsWith('https://example.test/new')), JSON.stringify(after));
      assert.deepEqual(after.map((r) => r.anchor_url.split('#')[1]), before.map((r) => r.anchor_url.split('#')[1]));
    });
  } finally {
    store.close();
    await close(model);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ingest — a dimension change against a pinned index fails before re-embedding', async (t) => {
  // An OpenAI-shaped stub whose dimension can change between calls, and that
  // counts the texts it embedded.
  let dim = 3;
  let texts = 0;
  const model = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return void res.end(JSON.stringify({ data: [{ id: 'embed' }] }));
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const input = (JSON.parse(body || '{}') as { input?: string[] }).input ?? [];
      texts += input.length;
      res.end(JSON.stringify({ data: input.map((text, index) =>
        ({ index, embedding: Array.from({ length: dim }, (_, k) => (text.length + k) % 7 + 1) })) }));
    });
  });
  const port = await listen(model);
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-ingest-dim-'));
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    sources: [{ id: 'a', title: 'A' }], dbPath: join(dir, 'index.db'),
    embed: { host: `http://127.0.0.1:${port}`, protocol: 'openai', model: 'embed' },
    chunk: { targetChars: 200, overlapChars: 0 },
  }));
  const cfg = await loadConfig(configFile);
  const store = new Store(cfg.dbPath);
  const sections = (n: number) => Array.from({ length: n }, (_, i) =>
    `<h2 id="s${i}">Section ${i}</h2><p>Paragraph number ${i} talks about its own subject at some length.</p>`).join('');
  const page = (n: number) => ({ url: 'https://example.test/dims', html: sections(n), externalId: 'dims' });
  try {
    const first = await indexPage(page(6), 'a', cfg, store);
    assert(!('empty' in first) && first.chunks === 6, JSON.stringify(first));
    assert.equal(store.getMeta('embedDim:embed'), '3');

    await t.test('pinned: one new section at a new dimension embeds one text and fails', async () => {
      dim = 4; texts = 0;
      await assert.rejects(indexPage(page(7), 'a', cfg, store), /yields 4 dimensions while the index contains 3/);
      assert.equal(texts, 1, 'the whole page was re-embedded before the pin check threw');
    });

    await t.test('not pinned: only the reused vectors are embedded again', async () => {
      store['db'].prepare("DELETE FROM meta WHERE key = 'embedDim:embed'").run();
      dim = 4; texts = 0;
      const result = await indexPage(page(7), 'a', cfg, store);
      assert(!('empty' in result) && result.chunks === 7, JSON.stringify(result));
      assert.equal(texts, 7, 'the new chunk was embedded twice');
      assert.equal(store.getMeta('embedDim:embed'), '4');
    });
  } finally {
    store.close();
    await close(model);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mustExtract: the combined item job whenever the hash cannot save the extraction', () => {
  assert.equal(mustExtract(null, false), true, 'new item');
  assert.equal(mustExtract({ hash: null }, false), true, 'hash cleared by a changed indexFingerprint');
  assert.equal(mustExtract({ hash: 'abc' }, true), true, 'forced');
  assert.equal(mustExtract({ hash: 'abc' }, false), false, 'may turn out unchanged');
});
