import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pass, fail, rmSync } from './helpers.mjs';
import { buildLocationFilter, appendToPipeline, persistScanOffers, shouldDedupScanHistoryRow } from '../scan.mjs';
import { annotateVerification, readVerification } from '../local-scan-policy.mjs';
import { finalPolicyPass, detailAndVerify } from '../manual-websearch-scan.mjs';

async function check(name, fn) { try { await fn(); pass(name); } catch (e) { fail(name + ': ' + e.message); } }
const dir = mkdtempSync(join(tmpdir(), 'career-local-integration-'));
try {
  await check('local exceptions preserve upstream hard blocks, URL hints and remote-title inference', () => {
    const filter = buildLocationFilter({
      always_allow: ['Singapore'], allow: ['Singapore', 'remote'], block: ['United States', 'Europe'],
      block_hard: ['restricted'], exception_allow: { locations: ['United States', 'Europe'], title_any: ['Senior Director'] },
    });
    assert.equal(filter('United States', '', 'Senior Director'), true);
    assert.equal(filter('United States', '', 'Scientist'), false);
    assert.equal(filter('restricted Singapore', '', 'Senior Director'), false);
    assert.equal(filter('', 'https://acme.wd1.myworkdayjobs.com/jobs/job/United-States/role_123', 'Scientist'), false);
    assert.equal(filter('Tokyo', '', 'Director - Remote'), true);
    assert.equal(filter('Singapore'), true);
  });
  await check('manual location ignores unrelated Singapore mention and rejects invalid URLs before navigation', async () => {
    const filter = buildLocationFilter({always_allow:['Singapore'],allow:['Singapore'],block:['United States']});
    const result = finalPolicyPass({title:'Scientist',url:'https://example.com/job/1',location:'United States',bodyPreview:'Offices in Singapore',liveness:{result:'uncertain',code:'no_apply_control'}},()=>true,filter);
    assert.equal(result.finalKeep,false);
    let navigated = false;
    const rejected = await detailAndVerify({goto:()=>{navigated=true;}},{url:'http://127.0.0.1/job/1'},true);
    assert.equal(navigated,false);
    assert.equal(rejected.liveness.code,'blocked_host');
    assert.equal(finalPolicyPass(rejected,()=>true,()=>true).finalKeep,false);
  });
  await check('verification survives serialization, reload and active promotion without losing notes', async () => {
    const pipelinePath = join(dir,'state.md');
    const base = {url:'https://example.com/job/1',title:'Director',company:'Example',note:'curated shortlist'};
    await appendToPipeline([annotateVerification(base,{result:'uncertain',code:'no_apply_control',reason:'No visible Apply control'})],{pipelinePath});
    let text=readFileSync(pipelinePath,'utf8');
    assert.equal(readVerification(text).state,'unconfirmed');
    assert.equal(readVerification(text).code,'no_apply_control');
    await appendToPipeline([annotateVerification({...base,note:''},{result:'active',code:'apply_control_visible',reason:'Visible Apply'})],{pipelinePath});
    text=readFileSync(pipelinePath,'utf8');
    assert.equal(readVerification(text).state,'active');
    assert.ok(text.includes('curated shortlist'));
    assert.equal(text.split('\n').filter(l=>l.startsWith('- [ ]')).length,1);
  });
  await check('partial pipeline/history write recovers once, keeps history added, and replay is idempotent', async () => {
    const pipelinePath=join(dir,'retry.md'),scanHistoryPath=join(dir,'history.tsv');
    writeFileSync(pipelinePath,'# Pipeline\n\n## Pendientes\n\n## Processed\n');
    const offers=[annotateVerification({url:'https://example.com/job/2',company:'Example',title:'Director',source:'test'},{result:'uncertain',code:'no_apply_control'})];
    await assert.rejects(persistScanOffers(offers,'2026-09-21',{pipelinePath,scanHistoryPath,writeHistory:async()=>{throw new Error('injected failure');}}),/injected/);
    assert.equal(existsSync(pipelinePath+'.pending-scan.json'),true);
    await persistScanOffers([],'2026-09-22',{pipelinePath,scanHistoryPath});
    const recoveredPipeline = readFileSync(pipelinePath,'utf8');
    await persistScanOffers(offers,'2026-09-21',{pipelinePath,scanHistoryPath});
    const pipeline=readFileSync(pipelinePath,'utf8'),history=readFileSync(scanHistoryPath,'utf8').trim().split('\n');
    assert.equal(pipeline, recoveredPipeline);
    assert.equal(pipeline.split('\n').filter(l=>l.startsWith('- [ ]')).length,1);
    assert.ok(pipeline.indexOf(offers[0].url)<pipeline.indexOf('## Processed'));
    assert.equal(history.length,2);
    assert.equal(history[1].split('\t')[5],'added');
    assert.equal(history[1].split('\t')[1],'2026-09-21');
    assert.equal(existsSync(pipelinePath+'.pending-scan.json'),false);
    assert.equal(shouldDedupScanHistoryRow({firstSeen:'2026-01-01',status:'added'},{today:'2026-09-21',recheckAfterDays:30}),false);
  });
  await check('concurrent ingestion of the same offer produces one row in both files', async () => {
    const pipelinePath=join(dir,'concurrent.md'),scanHistoryPath=join(dir,'concurrent.tsv');
    const offers=[{url:'https://example.com/job/3',company:'Example',title:'Scientist',source:'test'}];
    await Promise.all([1,2,3].map(()=>persistScanOffers(offers,'2026-09-21',{pipelinePath,scanHistoryPath})));
    assert.equal(readFileSync(pipelinePath,'utf8').split('\n').filter(l=>l.startsWith('- [ ]')).length,1);
    assert.equal(readFileSync(scanHistoryPath,'utf8').trim().split('\n').length,2);
  });
  await check('separate scanner processes share ingestion locks and deduplicate retries', async () => {
    const pipelinePath=join(dir,'processes.md'),scanHistoryPath=join(dir,'processes.tsv');
    const worker=join(dir,'worker.mjs');
    writeFileSync(worker, 'import {persistScanOffers} from '+JSON.stringify(new URL('../scan.mjs',import.meta.url).href)+'; await persistScanOffers([{url:"https://example.com/job/4",company:"Example",title:"Director",source:"test"}],"2026-09-21",{pipelinePath:process.argv[2],scanHistoryPath:process.argv[3]});');
    const run=promisify(execFile);
    await Promise.all([1,2,3].map(()=>run(process.execPath,[worker,pipelinePath,scanHistoryPath],{timeout:30000})));
    assert.equal(readFileSync(pipelinePath,'utf8').split('\n').filter(l=>l.startsWith('- [ ]')).length,1);
    assert.equal(readFileSync(scanHistoryPath,'utf8').trim().split('\n').length,2);
  });
} finally { rmSync(dir,{recursive:true,force:true}); }
