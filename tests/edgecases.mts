import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { extractPage, ExtractionError } from '../src/extract.js';
import { indexPage } from '../src/indexer.js';
import { leesItems, inputHash } from '../src/upload.js';
import { embedDocuments } from '../src/embed-batcher.js';
import { ModelError, readJson } from '../src/model.js';

export async function testEdgeCases(check: (name: string, ok: boolean, detail?: string) => void) {
  console.log('\nRandgevallen bij extractie, identiteit en modelresponses');
  const run = async (name: string, work: () => unknown | Promise<unknown>) => {
    try { await work(); check(name, true); }
    catch (err) { check(name, false, (err as Error).stack); }
  };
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
    await run('Inline tekst blijft compleet, in volgorde en onder de juiste kop staan', () => {
      const page = extractPage(url, '<main>Intro <strong>important</strong>.' +
        '<h2 id="terms">Terms</h2><div>Before <span>the list</span>.<p>Paragraph.</p>After <a href="#">the paragraph</a>.</div>' +
        '<ul><li>Parent<ul><li>Child</li></ul></li></ul><span>Conclusion.</span></main>');
      assert.deepEqual(page.blocks.map(b=>b.text), ['Intro important.','Before the list.','Paragraph.','After the paragraph.','- Parent','- Child','Conclusion.']);
      assert.deepEqual(page.blocks.slice(1).map(b=>b.headingPath),Array(6).fill(['','Terms']));
      assert(page.blocks.slice(1).every(b=>b.anchor === 'terms'));
      assert.deepEqual(extractPage(url,'<main><span>Complete inline content.</span></main>').blocks.map(b=>b.text),['Complete inline content.']);
      assert.deepEqual(extractPage(url,'<div class="content">Root <em>inline</em> text.</div>').blocks.map(b=>b.text),['Root inline text.']);
    });
    await run('HTML-update met uitsluitend inline tekst vervangt de oude inhoud', async () => {
      assert.equal((await upload(item)).new,1);
      const changed = {...item,body:'<main><span>Replacement onboarding training takes thirty days.</span></main>'};
      assert.equal((await upload(changed)).updated,1);
      assert.equal(store.keywordSearch('replacement',10).length,1);
      assert.equal(store.keywordSearch('original',10).length,0);
      assert.equal((await upload(changed)).skipped,1);
    });
    await run('Lege of te grote extractie bewaart metadata en inhoud; DELETE blijft expliciet', async () => {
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
    await run('Normale tabellen behouden kolommen; expansie, rijen en tekst zijn begrensd', () => {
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
    await run('Een te grote tabel laat andere items in dezelfde upload slagen', async () => {
      const response=await upload([{...item,id:'oversized',body:'<table><tr><td colspan="999999999">X</td></tr></table>'},
        {...item,id:'valid',body:'<p>Valid content from another independent item.</p>'}]);
      assert.equal(response.failed,1); assert.equal(response.new,1);
      assert.equal(store.pageState({source:'a',externalId:'oversized'}),null);
      assert.equal(store.keywordSearch('independent',10).length,1);
    });
    await run('Meerdere IDs met één URL werken in dezelfde batch en bij herhalen', async () => {
      const batch=['one','two'].map(id=>({...item,id}));
      assert.equal((await upload(batch)).new,2);
      assert.equal((await upload(batch)).skipped,2);
      assert.equal((await upload([{...item,id:'one'},{...item,id:'one'}])).failed,1);
    });
    await run('Legacy-record met dezelfde datum én verkeerde fingerprint wordt werkelijk bijgewerkt', async () => {
      const lastUpdated=Date.parse('2026-09-01T00:00:00Z');
      const fresh={...item,id:'legacy',body:'<p>New policy grants thirty days of annual leave.</p>',lastUpdated};
      const fingerprint=inputHash(leesItems(fresh).items[0]!);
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

  let attempts=0;
  let failure='disconnect';
  let started: (()=>void) | undefined;
  const model=http.createServer(async (req,res)=>{
    let raw=''; for await (const data of req) raw+=data;
    if(req.method==='GET') return res.end(JSON.stringify(req.url==='/api/tags' ? {models:[{name:'embed'}]} : {data:[{id:'embed'}]}));
    attempts++;
    if (attempts===1) {
      if(failure==='invalid-json') return res.end('{');
      res.writeHead(failure==='error-body' ? 503 : 200,{'content-type':'application/json'});
      res.write('{');
      if (failure==='cancel') { started?.(); return; }
      setTimeout(()=>res.destroy(),20);
      return;
    }
    const body=JSON.parse(raw) as {input:string[]};
    res.end(JSON.stringify(req.url==='/api/embed' ? {embeddings:body.input.map(()=>[3,4])} :
      {data:body.input.map((_,index)=>({index,embedding:[3,4]}))}));
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const host=`http://127.0.0.1:${(model.address() as {port:number}).port}`;
  const embedCfg=(protocol:string)=>({...cfg,embed:{host,protocol,model:'embed',keepAlive:'5m'}});
  try {
    for (const protocol of ['openai','ollama']) {
      for(const mode of ['disconnect','invalid-json','error-body']) await run(`${protocol}: ${mode} na headers krijgt een herkansing en levert juiste vectoren`,async()=>{
        attempts=0; failure=mode;
        const vectors=await embedDocuments(embedCfg(protocol),['First document','Second document']);
        assert.equal(attempts,2); assert.equal(vectors.length,2);
        assert(Math.abs(vectors[0]![0]!-.6)<1e-6); assert(Math.abs(vectors[1]![1]!-.8)<1e-6);
      });
    }
    await run('Annulering tijdens de responsebody stopt embedding zonder retry',async()=>{
      attempts=0; failure='cancel';
      const controller=new AbortController();
      const ready=new Promise<void>(resolve=>{started=resolve;});
      const work=embedDocuments(embedCfg('openai'),['Cancelled document'],controller.signal);
      const rejected=assert.rejects(work,{name:'AbortError'});
      await ready; controller.abort(); await rejected;
      await delay(1100); assert.equal(attempts,1);
    });
    await run('AbortError zonder geannuleerde afnemer is een modelfout; echte annulering behoudt de reden',async()=>{
      const broken=()=>new Response(new ReadableStream({start(c){c.error(new DOMException('Deadline','AbortError'));}}));
      await assert.rejects(readJson(broken(),new AbortController().signal),ModelError);
      const controller=new AbortController(); controller.abort(new Error('User cancelled'));
      await assert.rejects(readJson(broken(),controller.signal),err=>err===controller.signal.reason);
    });
  } finally { model.closeAllConnections(); await new Promise<void>(resolve=>model.close(()=>resolve())); }
}
