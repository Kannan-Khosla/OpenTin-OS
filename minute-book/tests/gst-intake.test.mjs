import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGst } from '../server/gst.mjs';
import { openDatabase } from '../server/database.mjs';
import { renderGstReport } from '../server/gst-reports.mjs';
import { fixtureDatabase } from './fixture-database.mjs';
const actor = { id:'synthetic-owner', role:'owner', displayName:'Synthetic owner' };
const sha = value => createHash('sha256').update(value).digest('hex');
const doc = (path='folder/invoice.txt', data='Synthetic original') => ({ path, name:path.split('/').at(-1), mime:'text/plain', size:Buffer.byteLength(data), digest:sha(data), kind:'text', text:data, tables:[], warnings:[] });
const source = { kind:'sale', netCents:1000, taxCents:50, otherTaxCents:0, grossCents:1050 };
async function fixture(t) {
 const f=fixtureDatabase(), directory=await mkdtemp(join(tmpdir(),'gst-intake-domain-'));
 const db=await openDatabase(f.options.databaseUrl ? {databaseUrl:f.options.databaseUrl, namespace:`${f.options.namespacePrefix}_auth`} : {dbPath:join(directory,'auth.sqlite')});
 const gst=await createGst({database:db,audit:async()=>{},clock:()=>new Date('2026-10-29T18:00:00Z')});
 t.after(async()=>{await db.close();await f.cleanup();await rm(directory,{recursive:true,force:true});});
 const detail=await gst.create({profile:{}},actor);
 return {gst,db,detail};
}
const status = code => error=>error.status===code;
test('committed intake is additive, repeat safe, digest deduplicated with every path and parent alias',async t=>{
 const {gst,detail}=await fixture(t), id=detail.file.id;
 let d=await gst.commitIntake(id,{revision:1,uploadId:'upload-1',documents:[doc(),doc('archive.zip/invoice.txt')]},actor);
 assert.equal(d.file.intakeDocuments.length,1);assert.equal(d.file.entries.length,0);assert.equal(d.file.bankRows.length,0);
 const saved=d.file.intakeDocuments[0];assert.equal(saved.decision,'pending');assert.equal(saved.reviewed,false);
 assert.deepEqual(saved.aliases.map(x=>x.path),['folder/invoice.txt','archive.zip/invoice.txt']);
 assert.ok(d.calculation.issues.some(x=>x.code==='intake_pending'));
 assert.deepEqual(await gst.commitIntake(id,{revision:1,uploadId:'upload-1',documents:[doc()]},actor),d);
 await assert.rejects(gst.commitIntake(id,{revision:1,uploadId:'upload-2',documents:[doc()]},actor),status(409));
 d=await gst.commitIntake(id,{revision:2,uploadId:'upload-2',documents:[{...doc('second/invoice.txt'),parentPath:'second/archive.zip'}]},actor);
 assert.equal(d.file.intakeDocuments.length,1);assert.equal(d.file.intakeDocuments[0].aliases.length,3);
 assert.equal(d.file.intakeDocuments[0].aliases[2].parentPath,'second/archive.zip');
 assert.ok(Object.values(d.file.attestations).every(x=>x===false));
 assert.deepEqual((await gst.get(id)).file.intakeDocuments,d.file.intakeDocuments);
});
test('strict extraction schema preserves failure rows, never deduplicates null hashes and rejects excess capacity',async t=>{
 const {gst,detail}=await fixture(t), id=detail.file.id;
 for(const bad of [{...doc(),unknown:true},{...doc(),digest:'bad'},{...doc(),path:'../escape'},{...doc(),digest:null},{...doc(),tables:[{name:'sheet',rows:[{number:1,values:[1],formulas:[]}]}]}]) {
  await assert.rejects(gst.commitIntake(id,{revision:1,uploadId:'bad',documents:[bad]},actor),status(400));
 }
 await assert.rejects(gst.commitIntake(id,{revision:1,uploadId:'huge',documents:Array.from({length:2001},()=>doc())},actor),status(409));
 const broken={...doc('bad.bin'),digest:null,kind:'unsupported',warnings:['Document extraction failed.']};
 const d=await gst.commitIntake(id,{revision:1,uploadId:'failed',documents:[broken,{...broken,path:'other.bin'}]},actor);
 assert.equal(d.file.intakeDocuments.length,2);assert.ok(d.calculation.issues.some(x=>x.code==='intake_pending'));
});
test('review is explicit and atomic, uses existing financial validators, retains links, and deletion blocks readiness',async t=>{
 const {gst,detail}=await fixture(t), id=detail.file.id;
 let d=await gst.commitIntake(id,{revision:1,uploadId:'review',documents:[doc()]},actor), documentId=d.file.intakeDocuments[0].id;
 const review=patch=>gst.reviewIntake(id,{revision:d.file.revision,documentId,decision:'included',reason:'Reviewed original invoice',reviewed:true,...patch},actor);
 for(const patch of [{reviewed:false},{reason:''},{entries:[{...source,taxReviewed:'true'}]},{entryIds:['missing']},{decision:'duplicate',entries:[source]},{decision:'excluded',extra:true}]) await assert.rejects(review(patch));
 assert.deepEqual((await gst.get(id)).file,d.file);
 d=await review({entries:[source]});assert.equal(d.file.entries.length,1);assert.equal(d.file.entries[0].taxReviewed,undefined);
 assert.equal(d.file.entries[0].evidenceVerified,undefined);assert.equal(d.file.intakeDocuments[0].entryIds[0],d.file.entries[0].id);
 assert.ok(!d.calculation.issues.some(x=>x.code.startsWith('intake_')));
 const before=d;
 await assert.rejects(gst.reviewIntake(id,{revision:d.file.revision,documentId,decision:'included',reason:'Duplicate batch',reviewed:true,entries:[{...source,party:'Same',documentNumber:'X'},{...source,party:'Same',documentNumber:'X'}]},actor),status(409));
 assert.deepEqual((await gst.get(id)).file,before.file);
 d=await gst.deleteEntry(id,d.file.entries[0].id,{revision:d.file.revision},actor);
 assert.ok(d.calculation.issues.some(x=>x.code==='intake_link_missing'));
});
test('archive decisions cannot hide unresolved children and every duplicate alias is accounted for',async t=>{
 const {gst,detail}=await fixture(t),id=detail.file.id;
 let d=await gst.commitIntake(id,{revision:1,uploadId:'archive',documents:[{...doc('batch.zip','archive'),kind:'archive'}, {...doc('batch.zip/a.txt'),parentPath:'batch.zip'}, {...doc('batch.zip/b.txt'),parentPath:'batch.zip'}]},actor);
 assert.equal(d.file.intakeDocuments.length,2);
 const archive=d.file.intakeDocuments.find(x=>x.kind==='archive'), child=d.file.intakeDocuments.find(x=>x.kind==='text');
 d=await gst.reviewIntake(id,{revision:d.file.revision,documentId:archive.id,decision:'supporting',reason:'Archive container reviewed',reviewed:true},actor);
 assert.ok(d.calculation.issues.some(x=>x.code==='intake_archive_unresolved'));
 d=await gst.reviewIntake(id,{revision:d.file.revision,documentId:child.id,decision:'excluded',reason:'Reviewed both aliases: irrelevant correspondence',reviewed:true},actor);
 assert.ok(!d.calculation.issues.some(x=>x.code.startsWith('intake_')));
 const bundle=await gst.exportFiles(id);
 assert.match(renderGstReport(bundle,'html').body.toString(),/batch.zip\/a.txt/);
 assert.match(renderGstReport(bundle,'csv').body.toString(),/batch.zip\/b.txt/);
 assert.match(renderGstReport(bundle,'json').body.toString(),/intakeDocuments/);
 assert.ok(renderGstReport(bundle,'zip').body.includes(Buffer.from('intake-index.csv')));
});
test('reviewed digests preserve reviewed extraction facts and decisions on repeat uploads',async t=>{
 const {gst,detail}=await fixture(t),id=detail.file.id;
 let d=await gst.commitIntake(id,{revision:1,uploadId:'one',documents:[doc()]},actor),documentId=d.file.intakeDocuments[0].id;
 d=await gst.reviewIntake(id,{revision:2,documentId,decision:'supporting',reason:'Original reviewed',reviewed:true},actor);
 d=await gst.commitIntake(id,{revision:3,uploadId:'two',documents:[{...doc('newalias.txt'),warnings:['Text truncated; review original.']}]},actor);
 assert.deepEqual(d.file.intakeDocuments[0].warnings,[]);
 assert.equal(d.file.intakeDocuments[0].decision,'supporting');assert.equal(d.file.intakeDocuments[0].reviewed,true);assert.equal(d.file.intakeDocuments[0].aliases.length,2);
});
test('strict durable intake validation blocks forged resolved states and unknown nested fields',async t=>{
 const {gst,db,detail}=await fixture(t),id=detail.file.id;
 const committed=await gst.commitIntake(id,{revision:1,uploadId:'validate',documents:[doc()]},actor);
 for(const change of [d=>{d.kind='malware';},d=>{d.actor.unknown=true;},d=>{d.aliases[0].path='../outside';},d=>{d.entryIds=['bad/record'];},d=>{d.tables=[{name:'bad',rows:[{number:1,values:['cell'],formulas:[1]}]}];}]) {
  const file=structuredClone(committed.file);change(file.intakeDocuments[0]);await db.prepare('UPDATE gst_files SET file_json=? WHERE id=?').run(JSON.stringify(file),id);
  await assert.rejects(gst.get(id),status(400));
 }
 await db.prepare('UPDATE gst_files SET file_json=? WHERE id=?').run(JSON.stringify(committed.file),id);
});
test('pending intake blocks approval and later intake mutations preserve every exact frozen approval byte',async t=>{
 const {gst,detail}=await fixture(t),id=detail.file.id;
 const profile={businessName:'Synthetic intake approval Ltd.',gstNumber:'123456789RT0001',province:'AB',currency:'CAD',method:'regular',periodStart:'2025-01-01',periodEnd:'2025-12-31',reportingFrequency:'annual',periodConfirmed:true,registrationDate:'2020-01-01',intendedFilingDate:'2027-01-01',originalReturnConfirmed:true,ordinaryBusinessConfirmed:true};
 const attestations={recordsComplete:true,taxTreatmentReviewed:true,priorClaimsChecked:true,adjustmentsReviewed:true,bankAccountsComplete:true};
 let d=await gst.saveProfile(id,{revision:1,profile},actor);
 d=await gst.saveEntry(id,{revision:d.file.revision,entry:{...source,taxDate:'2025-08-01',documentDate:'2025-08-01',documentNumber:'S-1',party:'Synthetic customer',taxCode:'gst5',taxPointConfirmed:true,taxReviewed:true,evidenceReference:'Retained synthetic original',evidenceVerified:true,settlementType:'unpaid',settlementReason:'Unpaid invoice',settlementReviewed:true}},actor);
 d=await gst.commitIntake(id,{revision:d.file.revision,uploadId:'approval-intake',documents:[doc()]},actor);
 d=await gst.saveAttestations(id,{revision:d.file.revision,attestations},actor);await assert.rejects(gst.approve(id,{revision:d.file.revision},actor),status(409));
 d=await gst.reviewIntake(id,{revision:d.file.revision,documentId:d.file.intakeDocuments[0].id,decision:'duplicate',entryIds:[d.file.entries[0].id],reason:'Same represented invoice; exact retained original checked',reviewed:true},actor);
 d=await gst.saveAttestations(id,{revision:d.file.revision,attestations},actor);d=await gst.approve(id,{revision:d.file.revision},actor);
 const approvalId=d.currentApprovalId,frozen=await gst.exportFiles(id);
 await assert.rejects(gst.commitIntake(id,{revision:d.file.revision,uploadId:'blocked',documents:[doc('new.txt','new synthetic bytes')]},actor),status(409));
 d=await gst.reopen(id,{revision:d.file.revision,reason:'Additional synthetic source review'},actor);
 d=await gst.commitIntake(id,{revision:d.file.revision,uploadId:'new',documents:[doc('new.txt','new synthetic bytes')]},actor);
 assert.equal(d.file.intakeDocuments.length,2);assert.equal((await gst.exportFiles(id,{approvalId})).snapshotJson,frozen.snapshotJson);
 assert.equal((await gst.exportFiles(id,{approvalId})).snapshot.file.intakeDocuments.length,1);
});
test('durable reviews require operator identity/time and nonempty complete alias provenance',async t=>{
 const {gst,db,detail}=await fixture(t),id=detail.file.id;
 const committed=await gst.commitIntake(id,{revision:1,uploadId:'strict-stored',documents:[doc()]},actor);
 for(const change of [d=>{Object.assign(d,{decision:'excluded',reviewed:true,reason:'Unattributed review'});},d=>{d.aliases=[];},d=>{d.aliases[0].path='different.txt';},d=>{d.aliases.push({...d.aliases[0]});}]) {
  const file=structuredClone(committed.file);change(file.intakeDocuments[0]);await db.prepare('UPDATE gst_files SET file_json=? WHERE id=?').run(JSON.stringify(file),id);
  await assert.rejects(gst.get(id),status(400));
 }
 await db.prepare('UPDATE gst_files SET file_json=? WHERE id=?').run(JSON.stringify(committed.file),id);
});
test('intake metadata honors existing 16 MiB durable file capacity without partial writes',async t=>{
 const {gst,detail}=await fixture(t),id=detail.file.id;
 const documents=Array.from({length:80},(_,i)=>doc(`large/${i}.txt`,'x'.repeat(220*1024)+i));
 await assert.rejects(gst.commitIntake(id,{revision:1,uploadId:'large-file',documents},actor),error=>error.status===409&&/16 MiB/.test(error.message));
 assert.equal((await gst.get(id)).file.revision,1);assert.equal((await gst.get(id)).file.intakeDocuments,undefined);
});
test('HTML intake provenance previews 100 aliases while portable exports retain every original path',async t=>{
 const {gst,detail}=await fixture(t),id=detail.file.id;
 await gst.commitIntake(id,{revision:1,uploadId:'many-aliases',documents:Array.from({length:201},(_,i)=>doc(`folder/alias-${i}.txt`))},actor);
 const bundle=await gst.exportFiles(id),html=renderGstReport(bundle,'html').body.toString();
 assert.match(html,/Showing first 100 of 201/);assert.doesNotMatch(html,/folder\/alias-200.txt/);
 assert.match(renderGstReport(bundle,'csv').body.toString(),/folder\/alias-200.txt/);
});

test('successful retry refreshes pending failed and partial extraction facts without changing identity or financial records',async t=>{
 const {gst,detail}=await fixture(t),id=detail.file.id,original=doc();
 let d=await gst.commitIntake(id,{revision:1,uploadId:'failure-first',documents:[{...original,kind:'unsupported',mime:'application/octet-stream',text:'',warnings:['Document extraction failed.']}]},actor);
 const documentId=d.file.intakeDocuments[0].id;
 d=await gst.commitIntake(id,{revision:2,uploadId:'retry-success',documents:[{...original,path:'retry/invoice.txt'}]},actor);
 assert.equal(d.file.intakeDocuments[0].id,documentId);assert.equal(d.file.intakeDocuments[0].kind,'text');assert.equal(d.file.intakeDocuments[0].text,original.text);assert.deepEqual(d.file.intakeDocuments[0].warnings,[]);
 assert.equal(d.file.intakeDocuments[0].aliases.length,2);assert.equal(d.file.intakeDocuments[0].decision,'pending');assert.equal(d.file.intakeDocuments[0].reviewed,false);assert.equal(d.file.entries.length,0);assert.equal(d.file.bankRows.length,0);
 const pdf={...doc('scan.pdf','Synthetic PDF bytes'),mime:'application/pdf',kind:'pdf',text:'Partial text',pages:[{number:1,text:'Partial text',method:'text',warnings:['OCR failed.']}],warnings:['OCR failed.']};
 d=await gst.commitIntake(id,{revision:3,uploadId:'partial-first',documents:[pdf]},actor);
 const pdfId=d.file.intakeDocuments[1].id;
 d=await gst.commitIntake(id,{revision:4,uploadId:'partial-retry',documents:[{...pdf,text:'Complete synthetic text',pages:[{number:1,text:'Complete synthetic text',method:'ocr',warnings:[]}],warnings:[]}]},actor);
 assert.equal(d.file.intakeDocuments[1].id,pdfId);assert.equal(d.file.intakeDocuments[1].text,'Complete synthetic text');assert.equal(d.file.intakeDocuments[1].pages[0].method,'ocr');assert.deepEqual(d.file.intakeDocuments[1].warnings,[]);
});

test('an image OCR failure cannot overwrite usable pending text from an earlier same-digest extraction',async t=>{
 const {gst,detail}=await fixture(t),id=detail.file.id,source={...doc('scan.png','Synthetic image bytes'),mime:'image/png',kind:'image',text:'Usable synthetic receipt text'};
 let d=await gst.commitIntake(id,{revision:1,uploadId:'image-first',documents:[source]},actor),documentId=d.file.intakeDocuments[0].id;
 d=await gst.commitIntake(id,{revision:2,uploadId:'image-failed-retry',documents:[{...source,path:'retry/scan.png',text:'',warnings:['OCR timed out; review original image.']}]},actor);
 assert.equal(d.file.intakeDocuments[0].id,documentId);assert.equal(d.file.intakeDocuments[0].text,source.text);assert.equal(d.file.intakeDocuments[0].aliases.length,2);assert.equal(d.file.intakeDocuments[0].decision,'pending');assert.equal(d.file.entries.length,0); d=await gst.commitIntake(id,{revision:3,uploadId:'image-empty-retry',documents:[{...source,text:'',warnings:['OCR recognized no text; extraction is incomplete and requires review.']}]},actor);
 assert.equal(d.file.intakeDocuments[0].text,source.text);assert.ok(d.file.intakeDocuments[0].warnings.some(warning=>warning.includes('no text')));
});
test('included review with a valid existing link requires explicit review and rejects atomically',async t=>{
 const {gst,detail}=await fixture(t),id=detail.file.id;
 let d=await gst.saveEntry(id,{revision:1,entry:{...source,party:'Synthetic existing customer',documentNumber:'EXISTING-1'}},actor),entryId=d.file.entries[0].id;
 d=await gst.commitIntake(id,{revision:d.file.revision,uploadId:'explicit-review-guard',documents:[doc()]},actor);
 d=await gst.saveAttestations(id,{revision:d.file.revision,attestations:{recordsComplete:true,taxTreatmentReviewed:true,priorClaimsChecked:true,adjustmentsReviewed:true,bankAccountsComplete:true}},actor);
 const body={revision:d.file.revision,documentId:d.file.intakeDocuments[0].id,decision:'included',reason:'Reviewed retained synthetic source and both represented records',entryIds:[entryId],entries:[{...source,party:'Synthetic new customer',documentNumber:'NEW-1'}],reviewed:false};
 await assert.rejects(gst.reviewIntake(id,body,actor),error=>error.status===400&&/explicit reviewed intake decision/.test(error.message));
 assert.deepEqual(await gst.get(id),d);
 const reviewed=await gst.reviewIntake(id,{...body,reviewed:true},actor);
 assert.equal(reviewed.file.revision,d.file.revision+1);assert.equal(reviewed.file.entries.length,d.file.entries.length+1);
 const document=reviewed.file.intakeDocuments[0];assert.equal(document.decision,'included');assert.equal(document.reviewed,true);
 assert.equal(document.entryIds.length,2);assert.ok(document.entryIds.includes(entryId));assert.ok(document.entryIds.includes(reviewed.file.entries.find(entry=>entry.documentNumber==='NEW-1').id));
 assert.ok(Object.values(reviewed.file.attestations).every(value=>value===false));
});
