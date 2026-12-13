import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const read = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const c = read('catalog.json'), t = read('tracking.json');
const sha = x => typeof x === 'string' && /^[0-9a-f]{40}$/.test(x);
assert.equal(c.schema_version, 1); assert.equal(t.schema_version, 1);
assert.equal(c.source.repo, 'kaylum54/lean-directory');
assert.equal(c.source.path, 'registry/bounties.json');
assert(sha(c.source.commit) && sha(c.source.blob));
const spec = c.source.commit + ':' + c.source.path;
assert.equal(execFileSync('git', ['rev-parse', spec], {encoding:'utf8'}).trim(), c.source.blob);
const upstream = JSON.parse(execFileSync('git', ['show', spec], {encoding:'utf8', maxBuffer: 8*1024*1024}));
const project = x => ({id:x.id,title:x.title,listing:x.listing,status:x.status,repo:x.repo,commit:x.commit,package_dir:x.package_dir??null,toolchain:x.toolchain??null,statement:x.statement??null});
assert.deepEqual(c.bounties, upstream.bounties.map(project));
const ids = new Map(c.bounties.map(b => [b.id,b]));
assert.equal(ids.size,c.bounties.length);
assert.deepEqual(t.pin_warnings.map(w=>w.id).sort(), c.bounties.filter(b=>!sha(b.commit)).map(b=>b.id).sort());
const seen = new Set();
for (const b of c.bounties) { assert(typeof b.commit === 'string'); assert(b.statement === null || typeof b.statement === 'string'); }
for (const p of t.candidates) {
  const b = ids.get(p.id); assert(b && !seen.has(p.id)); seen.add(p.id);
  assert(sha(p.candidate_commit)); assert.equal(p.candidate_repo,'Solizardking/bounties');
  if (b.statement === null) { assert.equal(p.official_statement_match,'unavailable'); assert.equal(p.official_checker,'not_run'); }
  if (p.proof_status === 'model_ci_pass') {
    const e = p.evidence; assert.equal(e.commit,p.candidate_commit);
    assert(Number.isSafeInteger(e.run) && e.run > 0); assert(Number.isSafeInteger(e.job) && e.job > 0);
    assert.equal(e.url,'https://github.com/'+p.candidate_repo+'/actions/runs/'+e.run);
    assert(e.theorems.length > 0 && new Set(e.theorems).size === e.theorems.length);
    assert(Object.values(e.source_blobs).every(sha)); assert(sha(e.mathlib_commit));
    assert(e.allowed_axioms.every(a=>['propext','Classical.choice','Quot.sound'].includes(a)));
  }
  if (p.submission.state === 'not_submitted') assert([p.submission.pr,p.submission.verdict,p.submission.payout].every(v=>v===null));
  else { assert(b.statement && sha(b.commit) && p.official_statement_match === 'confirmed'); assert.equal(p.official_checker,'passed'); assert.equal(t.admission.state,'approved'); assert(p.submission.pr); }
}
console.log('AXIOM workspace metadata consistent: '+ids.size+' pinned bounties, '+seen.size+' candidates. No proof verification performed.');
