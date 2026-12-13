// prove tests. Unit and recorded-fixture integration tests run everywhere with no toolchain.
// LEANSVM_PROVE_LIVE=1 also runs the real pipeline (needs `lean-solana prove doctor` to report a ready runner).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../bin/prove.mjs';
import { bridgeLean, crateModule, crateNamespace, fillExternals, lakefile, lintUserProof, parseAudit, parseFuns, parseLakeOutput, reachableDefs } from '../src/bridge.mjs';
import { discoverCrate, forceLibManifest, resolveFeatures, stageCrate } from '../src/discover.mjs';
import { attestation, auditAnnotations, buildReceipt, DEFAULT_LEAN_DIRS, DEFAULT_SPEC_DIRS, exitCodeFor, offlineHint, proveProgram } from '../src/index.mjs';
import { lintSource, lintWrappers } from '../src/lint.mjs';
import { bash, BUILD_SCRIPT_ALLOW, BUILD_TARGET_CHECK, buildTargets, checkArgs, detectRunner, dockerCheckArgs, dockerTranslateArgs, IMAGE, llbcFile, runCheck, runTranslate, toDockerPath, toWslPath, translateScript } from '../src/runner.mjs';
import { parseSpecArg, SPECS } from '../src/specs.mjs';
import { checkWithoutHostLint } from './live-helpers.mjs';
import { validateProgramInput } from '../../../registry/program-schema.mjs';
import { ALLOWED_BUILD_IMAGES } from '../../../registry/solana-verify-images.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');
const REC = path.join(FIX, 'recorded');
const FEATURE_CRATE = path.join(FIX, 'feature-crate');
const PACKAGES = path.join(HERE, '..', '..');
const read = (f) => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'prove-test-'));

// ---- spec selection ----

test('parseSpecArg expands families and accepts function overrides', () => {
  assert.deepEqual(parseSpecArg('escrow'), [
    { slug: 'escrow.settle', function: 'escrow::settle' }, { slug: 'escrow.cancel', function: 'escrow::cancel' }]);
  assert.equal(parseSpecArg('vault-specs').length, 6);
  assert.deepEqual(parseSpecArg('token-vault.withdraw=logic::take, fee-split'), [
    { slug: 'token-vault.withdraw', function: 'logic::take' }, { slug: 'fee-split.split', function: 'fee_splitter::split' }]);
  assert.throws(() => parseSpecArg('escrow=x::y'), /family/);
  assert.throws(() => parseSpecArg('nope'), /unknown spec/);
  assert.throws(() => parseSpecArg('fee-split=a;rm'), /bad function path/);
  assert.throws(() => parseSpecArg(''), /--spec is required/);
});

test('share-math is offered as a family', () => {
  assert.deepEqual(parseSpecArg('share-math').map((o) => o.slug), ['share-math.deposit', 'share-math.redeem']);
});

// ---- amm-cp (Raydium CP-Swap case study) ----
const CASE = path.join(PACKAGES, '..', 'docs', 'case-studies', 'raydium-cp-swap');
const CASE_CRATE = path.join(CASE, 'crate');
const gitBlob = (buf) => crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');
// Same rule as the extraction: kept 1-based inclusive ranges joined by one blank line, ending in a newline.
const takeLines = (text, ranges) => ranges.map(([a, b]) => text.split('\n').slice(a - 1, b).join('\n')).join('\n\n') + '\n';

test('amm-cp is offered as a family whose default functions exist in the committed crate', () => {
  const obs = parseSpecArg('amm-cp');
  assert.deepEqual(obs.map((o) => o.slug), ['amm-cp.trading-fee', 'amm-cp.swap-base-input', 'amm-cp.lp-to-tokens']);
  for (const { function: fn } of obs) {
    const parts = fn.split('::');
    const [type, name] = parts.slice(-2);
    const src = read(path.join(CASE_CRATE, 'src', ...parts.slice(0, -2)) + '.rs');
    assert.match(src, new RegExp(`impl ${type} \\{[\\s\\S]*pub fn ${name}\\(`), fn);
  }
});

test('amm-cp: the lakefile and proof lint accept AmmMath, and the receipt carries each domain', () => {
  assert.match(lakefile('RaydiumCpSwapCore', false), /name = "AmmMath"/);
  assert.deepEqual(lintUserProof('import AmmMath.ConstantProduct\nimport ProveLib.AmmConstantProduct'), []);
  const obligations = parseSpecArg('amm-cp');
  const c = { ...check([]), obligations: obligations.map((o, i) => ({ ...o, theorem: `ProveBridge.t${i}`, status: 'proven' })) };
  const r = buildReceipt({ crate: discoverCrate(CASE_CRATE), features: [], defaultFeatures: true, obligations, translate: { status: 0, charon: 'x' },
    check: c, runner: 'docker', images: { translate: 'sha256:aa', check: 'sha256:aa' } });
  assert.equal(r.ok, true);
  assert.equal(r.proven.length, 3);
  assert.match(r.proven[1], /swapOut \(for inputs with input \* output_vault <= u128::MAX.*outside this domain the function is not covered by this proof\)/);
  assert.match(r.proven[0], /never panics/);
  assert.doesNotMatch(JSON.stringify(r), /panics outside/);
  assert.deepEqual(r.trusted.filter((t) => /stated domain/.test(t)),
    ['Callers of raydium_cp_swap_core::curve::constant_product::ConstantProductCurve::swap_base_input_without_fees stay inside its stated domain: by reading, not proven']);
});

// ---- svm-transfer (B5-1: lamport transfer over the AccountInfo shim) ----
const SVM_CRATE = path.join(FIX, 'svm-transfer');
const SVM_MUTANTS = ['no_debit', 'no_signer_check', 'self_transfer', 'off_by_one'];

test('svm-transfer: offered as a family, SvmModel is in the workspace and the lint, and the receipt carries the shim boundary', () => {
  assert.deepEqual(parseSpecArg('svm-transfer'), [{ slug: 'svm-transfer.transfer-lamports', function: 'transfer_lamports' }]);
  assert.match(lakefile('SvmTransfer', false), /name = "SvmModel"\nsrcDir = "specs"/);
  assert.deepEqual(lintUserProof('import SvmModel.Transfer\nimport ProveLib.SvmTransfer\ntheorem t : True := trivial'), []);
  assert.ok(DEFAULT_SPEC_DIRS.some((d) => path.basename(d) === 'svm-model'));
  assert.ok(DEFAULT_LEAN_DIRS.some((d) => path.basename(d) === 'SvmModel'));
  const obligations = parseSpecArg('svm-transfer');
  const c = { ...check([]), obligations: obligations.map((o) => ({ ...o, theorem: 'ProveBridge.t', status: 'proven' })) };
  const r = buildReceipt({ crate: discoverCrate(SVM_CRATE), features: [], defaultFeatures: true, obligations, translate: { status: 0, charon: 'x' },
    check: c, runner: 'docker', images: { translate: 'sha256:aa', check: 'sha256:aa' } });
  assert.equal(r.ok, true);
  assert.match(r.proven[0], /refines SvmModel\.Transfer\.transferLamports \(all inputs; never panics\)/);
  assert.equal(r.trusted.filter((t) => /plain-field AccountInfo shim structs.*Rc<RefCell/.test(t)).length, 1);
  assert.ok(r.trusted.some((t) => /AmmMath, SvmModel\)/.test(t)));
  // The line is for proven obligations only.
  const failed = buildReceipt({ crate: discoverCrate(SVM_CRATE), features: [], defaultFeatures: true, obligations, translate: { status: 0, charon: 'x' },
    check: { ...c, obligations: c.obligations.map((o) => ({ ...o, status: 'failed' })) }, runner: 'docker', images: { translate: 'sha256:aa', check: 'sha256:aa' } });
  assert.ok(!failed.trusted.some((t) => /shim structs/.test(t)));
});

// ---- stake-pool (SPL Stake Pool case study) ----
const SP_CASE = path.join(PACKAGES, '..', 'docs', 'case-studies', 'spl-stake-pool');
const SP_CRATE = path.join(SP_CASE, 'crate');
const SP_MUTANTS = path.join(FIX, 'stake_pool_mutants.rs');
const SP_SLUG = { fee: 'stake-pool.fee-apply', dep: 'stake-pool.deposit', wd: 'stake-pool.withdraw', ref: 'stake-pool.stake-referral-fee',
  epoch: 'stake-pool.epoch-fee', lpt: 'stake-pool.lamports-per-token' };
const CASES = [CASE, SP_CASE];

test('stake-pool is offered as a family whose default functions exist in the committed crate', () => {
  const obs = parseSpecArg('stake-pool');
  assert.equal(obs.length, 11);
  for (const { function: fn } of obs) {
    const parts = fn.split('::');
    const [type, name] = parts.slice(-2);
    const src = read(path.join(SP_CRATE, 'src', ...parts.slice(0, -2)) + '.rs');
    assert.match(src, new RegExp(`impl ${type} \\{[\\s\\S]*pub fn ${name}\\(`), fn);
  }
  // The field-parametrised macros name the StakePool field their wrapper reads.
  for (const s of ['stake-referral-fee', 'sol-referral-fee', 'stake-deposit-fee', 'sol-withdrawal-fee']) {
    const { fn, macro } = SPECS[`stake-pool.${s}`];
    assert.ok(read(path.join(SP_CRATE, 'src', 'state.rs')).includes(`self.${macro.split(' ')[1]}`), fn);
  }
});

test('stake-pool mutants: at least 8, each mapped to a spec and each with a counterexample check', () => {
  const src = read(SP_MUTANTS);
  const fns = [...src.split('#[cfg(test)]')[0].matchAll(/pub fn (\w+)/g)].map((m) => m[1]);
  assert.ok(fns.length >= 8);
  for (const fn of fns) {
    assert.ok(SP_SLUG[fn.split('_')[0]], fn);
    assert.match(src, new RegExp(`check\\("${fn}",`), fn);
  }
});

for (const dir of CASES) {
  test(`case-study crate ${path.basename(dir)}: identical files and LICENSE match their upstream blob ids, and every file is listed`, () => {
    const up = JSON.parse(fs.readFileSync(path.join(dir, 'UPSTREAM.json'), 'utf8'));
    assert.equal(gitBlob(fs.readFileSync(path.join(dir, 'LICENSE'))), up.licenseBlob);
    for (const f of up.files.filter((x) => x.identical)) assert.equal(gitBlob(fs.readFileSync(path.join(dir, f.local))), f.upstreamBlob, f.local);
    const listed = [...up.files.map((x) => x.local), ...up.authored].sort();
    const crate = path.join(dir, 'crate');
    const onDisk = fs.readdirSync(crate, { recursive: true }).filter((p) => fs.statSync(path.join(crate, p)).isFile())
      .map((p) => `crate/${p.replaceAll('\\', '/')}`).sort();
    assert.deepEqual(onDisk, listed);
  });
}

// ---- crate discovery and staging ----

test('discoverCrate hashes sources deterministically and notices edits', () => {
  const a = discoverCrate(FEATURE_CRATE);
  assert.equal(a.name, 'feature_crate');
  assert.deepEqual(a.files, ['Cargo.toml', 'src/lib.rs']);
  assert.match(a.sourceSha256, /^[0-9a-f]{64}$/);
  assert.equal(discoverCrate(FEATURE_CRATE).sourceSha256, a.sourceSha256);
  const d = tmp();
  fs.cpSync(FEATURE_CRATE, d, { recursive: true });
  fs.mkdirSync(path.join(d, 'target'));
  fs.writeFileSync(path.join(d, 'target', 'junk'), 'ignored');
  assert.equal(discoverCrate(d).sourceSha256, a.sourceSha256);
  fs.appendFileSync(path.join(d, 'src', 'lib.rs'), '\n');
  assert.notEqual(discoverCrate(d).sourceSha256, a.sourceSha256);
});

test('discoverCrate refuses workspaces and missing manifests', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'Cargo.toml'), '[workspace]\nmembers = ["a"]\n');
  assert.throws(() => discoverCrate(d), /no \[package\]/);
  fs.writeFileSync(path.join(d, 'Cargo.toml'), '[package]\nname = "x"\n');
  assert.equal(discoverCrate(d).name, 'x');
  assert.throws(() => discoverCrate(path.join(d, 'missing')), /no Cargo.toml/);
});

test('discoverCrate refuses planted translation, Lean and cargo config files', () => {
  const copy = () => { const d = tmp(); fs.cpSync(FEATURE_CRATE, d, { recursive: true }); return d; };
  let d = copy();
  fs.writeFileSync(path.join(d, '000.llbc'), '{}');
  assert.throws(() => discoverCrate(d), /\(000\.llbc\)/);
  d = copy();
  fs.mkdirSync(path.join(d, 'gen'));
  fs.writeFileSync(path.join(d, 'gen', 'Funs.lean'), '');
  assert.throws(() => discoverCrate(d), /gen\/Funs\.lean/);
  d = copy();
  fs.mkdirSync(path.join(d, '.cargo'));
  fs.writeFileSync(path.join(d, '.cargo', 'config.toml'), '[build]\nrustc-wrapper = "/tmp/x"\n');
  assert.throws(() => discoverCrate(d), /\.cargo\/config\.toml/);
  for (const f of ['rust-toolchain.toml', 'rust-toolchain', 'helper/rust-toolchain.toml']) {
    d = copy();
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), '[toolchain]\nchannel = "nightly"\n');
    assert.throws(() => discoverCrate(d), new RegExp(`\\(${f.replace(/[./]/g, '\\$&')}\\)`), f);
  }
});

// cargo metadata (all features) for a crate with a path dependency, a proc-macro path dependency, a
// registry dependency with a build script, and a clean registry dependency.
const META = {
  packages: [
    { name: 'logic', version: '0.1.0', source: null, targets: [{ kind: ['lib'] }] },
    { name: 'helper', version: '0.1.0', source: null, targets: [{ kind: ['lib'] }, { kind: ['custom-build'] }] },
    { name: 'derive_it', version: '0.1.0', source: null, targets: [{ kind: ['proc-macro'] }] },
    { name: 'libc', version: '0.2.170', source: 'registry+https://github.com/rust-lang/crates.io-index', targets: [{ kind: ['lib'] }, { kind: ['custom-build'] }] },
    { name: 'clean', version: '1.0.0', source: 'registry+https://github.com/rust-lang/crates.io-index', targets: [{ kind: ['lib'] }] },
  ],
};

test('build-target check refuses build scripts and proc macros anywhere in the resolved graph', () => {
  assert.deepEqual(buildTargets(META, BUILD_SCRIPT_ALLOW), [
    'helper 0.1.0 (path)', 'derive_it 0.1.0 (path)', 'libc 0.2.170 (registry+https://github.com/rust-lang/crates.io-index)']);
  assert.deepEqual(BUILD_SCRIPT_ALLOW, []);
  // The allowlist covers registry packages only, never a path package of the same name.
  assert.deepEqual(buildTargets(META, ['libc', 'helper']), ['helper 0.1.0 (path)', 'derive_it 0.1.0 (path)']);
  assert.deepEqual(buildTargets({ packages: [META.packages[0], META.packages[4]] }, []), []);
  // The same check as it runs inside the translate stage (`node -e`).
  const f = path.join(tmp(), 'meta.json');
  fs.writeFileSync(f, JSON.stringify(META));
  const r = spawnSync(process.execPath, ['-e', BUILD_TARGET_CHECK, f], { encoding: 'utf8' });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /^@@REFUSED@@ helper 0\.1\.0 \(path\); derive_it .*; libc 0\.2\.170/m);
  fs.writeFileSync(f, JSON.stringify({ packages: [META.packages[0]] }));
  assert.equal(spawnSync(process.execPath, ['-e', BUILD_TARGET_CHECK, f]).status, 0);
});

test('stageCrate forces a lib-only crate type without touching the original', () => {
  assert.equal(forceLibManifest('[package]\nname="a"\n[lib]\ncrate-type = ["cdylib", "lib"]\n[features]\ncrate-type = 1\n'),
    '[package]\nname="a"\n[lib]\ncrate-type = ["lib"]\n[features]\ncrate-type = 1\n');
  const crate = discoverCrate(FEATURE_CRATE);
  const d = tmp();
  stageCrate(crate, d);
  assert.match(read(path.join(d, 'Cargo.toml')), /crate-type = \["lib"\]/);
  assert.match(read(path.join(FEATURE_CRATE, 'Cargo.toml')), /crate-type = \["cdylib", "lib"\]/);
  assert.equal(read(path.join(d, 'src', 'lib.rs')), read(path.join(FEATURE_CRATE, 'src', 'lib.rs')));
});

test('resolveFeatures reports names as the logic crate sees them', () => {
  assert.deepEqual(resolveFeatures(['feature_crate/signer-check'], 'feature_crate'), ['signer-check']);
  assert.deepEqual(resolveFeatures(['feature-crate/a, b', 'a'], 'feature_crate'), ['a', 'b']);
  assert.throws(() => resolveFeatures(['anchor-lang/idl-build'], 'feature_crate'), /another crate/);
  assert.throws(() => resolveFeatures(['a;b'], 'x'), /bad feature/);
  assert.deepEqual(resolveFeatures(undefined, 'x'), []);
});

// ---- runner command construction ----

test('path translation for WSL and Docker', () => {
  assert.equal(toWslPath('C:\\src\\crate'), '/mnt/c/src/crate');
  assert.equal(toWslPath('/home/k/crate'), '/home/k/crate');
  assert.equal(toDockerPath('c:\\src\\crate'), 'C:/src/crate');
  assert.equal(toDockerPath('/home/k'), '/home/k');
});

test('translate script passes features to the Charon cargo invocation', () => {
  const base = { src: '/src', out: '/out', home: '/h', llbc: llbcFile('my-crate') };
  const charon = 'charon cargo --preset=aeneas --dest-file "$D/my_crate.llbc"';
  const plain = translateScript({ ...base, features: [], defaultFeatures: true });
  assert.ok(plain.split('\n').includes(charon), plain);
  assert.ok(translateScript({ ...base, features: ['a', 'b'], defaultFeatures: false }).split('\n')
    .includes(`${charon} -- '--features' 'a,b' '--no-default-features'`));
  assert.ok(translateScript({ ...base, features: [], defaultFeatures: false }).split('\n').includes(`${charon} -- '--no-default-features'`));
  assert.match(translateScript({ ...base, src: "/it's", features: [], defaultFeatures: true }), /cp -r '\/it'\\''s'\/\./);
  // The pinned toolchain is fixed before the script enters the crate copy, and cargo is called by absolute path.
  const steps = plain.split('\n');
  assert.ok(steps.indexOf('RUSTUP_TOOLCHAIN=$(charon toolchain-version); export RUSTUP_TOOLCHAIN') < steps.indexOf('cd "$W"'));
  assert.ok(steps.indexOf('unset CHARON_TOOLCHAIN_IS_IN_PATH') < steps.indexOf('cd "$W"'));
  assert.ok(!steps.some((l) => /^cargo /.test(l)) && steps.some((l) => l.startsWith('"$TC/bin/cargo" metadata')));
  // Fresh temp dirs, the build-script refusal before Charon runs, and only the named LLBC file is copied out.
  assert.throws(() => llbcFile('a/../b'), /bad crate name/);
  assert.match(plain, /W=\$\(mktemp -d\); D=\$\(mktemp -d\)/);
  const meta = steps.indexOf('"$TC/bin/cargo" metadata --format-version 1 --offline --all-features > "$D/meta.json"');
  assert.ok(meta > 0, 'full-graph cargo metadata, no --no-deps');
  assert.ok(steps[meta + 1].startsWith('node -e ') && steps.some((l) => l.includes('custom-build')));
  assert.ok(meta < steps.findIndex((l) => l.startsWith('charon cargo')));
  assert.doesNotMatch(plain, /--no-deps/);
  assert.match(plain, /cp "\$D\/my_crate\.llbc" '\/out'\/my_crate\.llbc/);
  assert.doesNotMatch(plain, /\*\.llbc/);
});

// Catches: Charon run at the staged workspace root (it would build every member) or without --include for
// sibling crates (their functions would stay axioms), and a staged path that leaves the copy.
test('translate script enters the staged member and includes sibling crates', () => {
  const base = { src: '/src', out: '/out', home: '/h', llbc: llbcFile('logic'), features: [], defaultFeatures: true };
  const ws = translateScript({ ...base, targetRel: 'crates/logic', includes: ['math_util', 'b'] }).split('\n');
  assert.ok(ws.includes(`cd "$W"/'crates/logic'`));
  assert.ok(!ws.includes('cd "$W"'));
  assert.ok(ws.indexOf(`cd "$W"/'crates/logic'`) < ws.findIndex((l) => l.startsWith('"$TC/bin/cargo" metadata')));
  assert.ok(ws.includes(`charon cargo --preset=aeneas --include 'math_util' --include 'b' --dest-file "$D/logic.llbc"`));
  // A single crate gets today's script.
  assert.equal(translateScript({ ...base, targetRel: '.', includes: [] }), translateScript(base));
  for (const bad of ['../x', 'a/../../b', '/abs', 'a;b', 'a b', '$(x)', 'a//b', './a', '']) {
    assert.throws(() => translateScript({ ...base, targetRel: bad }), /bad staged crate path/, bad);
  }
  for (const bad of ['math-util', 'a;b', '1x', '']) assert.throws(() => translateScript({ ...base, includes: [bad] }), /bad crate name/, bad);
});

// Catches: an offline resolution failure reported with no hint about why, and the hint on unrelated failures.
test('offline guidance is added only for offline dependency failures', () => {
  assert.match(offlineHint('error: no matching package named `anchor-lang` found\nlocation searched: registry `crates-io`'), /runs offline/);
  assert.match(offlineHint('error: failed to select a version for the requirement `foo = "^1"`'), /runs offline/);
  assert.match(offlineHint('attempting to make an HTTP request, but --offline was specified'), /runs offline/);
  assert.equal(offlineHint('error[E0308]: mismatched types'), '');
});

test('docker stages are isolated: no network, translate sees only the crate, check sees only the LLBC', () => {
  const stage = '/stage';
  const t = dockerTranslateArgs(stage);
  assert.deepEqual(t.slice(0, 5), ['run', '--rm', '-i', '--network', 'none']);
  assert.deepEqual(t.filter((_, i) => t[i - 1] === '-v'), ['/stage/crate:/src:ro', '/stage/llbc:/out']);
  assert.ok(t.includes(IMAGE));
  const c = dockerCheckArgs({ stage, llbcName: 'x.llbc', specs: ['/p/vault-specs'], proofs: null });
  assert.deepEqual(c.slice(0, 4), ['run', '--rm', '--network', 'none']);
  const mounts = c.filter((_, i) => c[i - 1] === '-v');
  assert.ok(mounts.every((m) => m.endsWith(':ro')), mounts.join(' '));
  assert.ok(!mounts.some((m) => m.startsWith('/stage/crate')));
  assert.ok(mounts.includes('/stage/llbc:/in:ro'));
  assert.ok(c.includes('/in/x.llbc'));
});

test('checkArgs and detectRunner', () => {
  assert.deepEqual(checkArgs({ pkg: '/p', llbc: '/l.llbc', obligationsFile: '/o.json', specs: ['/a', '/b'], proofs: '/u', home: '/h' }),
    ['/p/src/check-stage.mjs', '--home', '/h', '--llbc', '/l.llbc', '--obligations', '@/o.json', '--specs', '/a,/b', '--proofs', '/u']);
  const probe = (ready) => ({ bash: (r) => ({ status: ready.includes(r) ? 0 : 1 }), exec: () => ({ status: ready.includes('docker') ? 0 : 1 }) });
  assert.equal(detectRunner('docker', probe(['docker'])), 'docker');
  assert.equal(detectRunner('wsl', probe(['docker'])), null);
  // detectRunner(undefined) reads LEANSVM_PROVE_RUNNER, which the live runs set; clear it for the default order.
  const saved = process.env.LEANSVM_PROVE_RUNNER;
  delete process.env.LEANSVM_PROVE_RUNNER;
  try {
    assert.equal(detectRunner(undefined, probe([])), null);
    assert.equal(detectRunner(undefined, probe(['docker'])), 'docker');
  } finally {
    if (saved !== undefined) process.env.LEANSVM_PROVE_RUNNER = saved;
  }
});

test('CLI argument parsing', () => {
  const o = parseArgs(['crate', '--spec', 'escrow', '--json', '--features', 'a', '--features', 'b,c', '--no-default-features']);
  assert.deepEqual(o.positional, ['crate']);
  assert.deepEqual(o.features, ['a', 'b,c']);
  assert.equal(o.noDefaultFeatures, true);
  assert.throws(() => parseArgs(['--spec']), /needs a value/);
  assert.throws(() => parseArgs(['--bogus']), /unknown option/);
});

// ---- recorded Aeneas and lake output ----

test('bridge generation from recorded Aeneas output reproduces the recorded Bridge.lean', () => {
  const funs = read(path.join(REC, 'Funs.lean'));
  assert.equal(crateModule(funs), 'FeatureCrate');
  assert.equal(crateNamespace(funs), 'feature_crate');
  const defs = parseFuns(funs);
  assert.deepEqual(reachableDefs(defs, 'token_vault.withdraw'), ['token_vault.withdraw']);
  const b = bridgeLean({ module: 'FeatureCrate', ns: 'feature_crate', defs, obligations: parseSpecArg('token-vault') });
  assert.equal(b.text, read(path.join(REC, 'Bridge.lean')));
  // Expected.lean: the same statements with no user imports, built before Bridge for the statement audit.
  const user = bridgeLean({ module: 'FeatureCrate', ns: 'feature_crate', defs, obligations: parseSpecArg('token-vault'),
    userProofs: { modules: ['UserProofs.Attack'], theorems: new Set() } });
  assert.match(user.text, /^import UserProofs\.Attack$/m);
  assert.doesNotMatch(user.expected, /UserProofs/);
  assert.match(user.expected, /^namespace Expected$/m);
  assert.match(user.expected, /^refines_token_vault_withdraw token_vault_withdraw_refines feature_crate\.token_vault\.withdraw := by sorry$/m);
  assert.doesNotMatch(b.text, /#print/);
  assert.match(lakefile('FeatureCrate', true), /name = "Expected"/);
  assert.deepEqual(b.ranges.map((r) => r.theorem), ['ProveBridge.token_vault_withdraw_refines', 'ProveBridge.token_vault_deposit_refines']);
  const missing = bridgeLean({ module: 'FeatureCrate', ns: 'feature_crate', defs, obligations: [{ slug: 'escrow.settle', function: 'escrow::settle' }] });
  assert.equal(missing.planned[0].status, 'not-attempted');
  assert.match(lakefile('FeatureCrate', false), /globs = \["FeatureCrate\.\+"\]/);
});

test('parseLakeOutput maps errors to theorems and ignores the sorry in Expected.lean', () => {
  const funs = read(path.join(REC, 'Funs.lean'));
  const b = bridgeLean({ module: 'FeatureCrate', ns: 'feature_crate', defs: parseFuns(funs), obligations: parseSpecArg('token-vault') });
  const p = parseLakeOutput(read(path.join(REC, 'lake-output.txt')), b.ranges);
  assert.deepEqual([...p.failures.keys()], ['ProveBridge.token_vault_withdraw_refines']);
  assert.match(p.failures.get('ProveBridge.token_vault_withdraw_refines')[0], /⊢ signer✝ = v✝\.authority/);
  const warn = (f) => `warning: gen/${f}.lean:3:0: declaration uses 'sorry'`;
  const uwarn = (f) => `warning: user/UserProofs/${f}.lean:3:0: declaration uses 'sorry'`;
  assert.equal(parseLakeOutput(`${warn('Expected')}\n${warn('Expected')}`, b.ranges).sorryWarnings, 0);
  assert.equal(parseLakeOutput(`${warn('Expected')}\n${warn('Bridge')}\n${uwarn('Withdraw')}`, b.ranges).sorryWarnings, 2);
  // Only the generated gen/Expected.lean is exempt, not a builder file of the same name.
  assert.equal(parseLakeOutput(uwarn('Expected'), b.ranges).sorryWarnings, 1);
});

test('parseAudit reads statement and axiom results', () => {
  const a = parseAudit('noise\n@@AUDIT@@ w_refines false propext,sorryAx\n@@AUDIT@@ d_refines true \n@@AUDIT@@ x_refines true Classical.choice,Quot.sound,propext\n');
  assert.deepEqual(a.get('w_refines'), { same: false, axioms: ['propext', 'sorryAx'] });
  assert.deepEqual(a.get('d_refines'), { same: true, axioms: [] });
  assert.equal(a.get('x_refines').axioms.length, 3);
  assert.equal(a.user, null);
  assert.deepEqual(parseAudit('@@AUDIT_USER@@ \n').user, []);
  assert.deepEqual(parseAudit('@@AUDIT_USER@@ propext,sorryAx\n').user, ['propext', 'sorryAx']);
});

test('proof-file lint refuses syntax changes, code execution and kernel switches', () => {
  assert.deepEqual(lintUserProof(read(path.join(FIX, 'proofs-good', 'Withdraw.lean'))), []);
  assert.match(lintUserProof(read(path.join(FIX, 'proofs-attack', 'Attack.lean'))).join('\n'), /`macro` is not allowed/);
  for (const bad of ['notation "x" => 1', 'macro_rules | `(x) => `(y)', 'set_option debug.skipKernelTC true', 'axiom cheat : False',
    'attribute [simp] foo', 'open Lean in theorem t : True := trivial', '#eval 1', 'theorem t : True := by native_decide',
    '@[implemented_by f] def g := 1', 'local instance : Inhabited Nat := ⟨0⟩', 'elab "x" : term => pure default', 'run_cmd pure ()',
    'def f := Lean.Elab.Command.elabCommand']) {
    assert.ok(lintUserProof(bad).length > 0, bad);
  }
  assert.match(lintUserProof('import Lean').join(), /import Lean is not allowed/);
  assert.deepEqual(lintUserProof('import Mathlib.Tactic\nimport ProveLib.TokenVault\nimport Foo.Funs'), []);
});

test('fillExternals replaces modelled std axioms and keeps unknown ones', () => {
  const tpl = read(path.join(REC, 'FunsExternal_Template.lean'));
  const { text, modeled } = fillExternals(tpl);
  assert.equal(modeled.length, 4);
  assert.doesNotMatch(text, /^axiom/m);
  assert.doesNotMatch(text, /This is a template file/);
  assert.match(text, /^module$/m);
  assert.match(text, /:=\n {2}core\.num\.tryFromUScalar \.U64/);
  const fmt = fillExternals([
    'axiom core.fmt.Formatter.debug_c_like_enum_write_str\n  :\n  core.fmt.Formatter → Str → Std.Usize → Result ((core.result.Result Unit\n    core.fmt.Error) × core.fmt.Formatter)',
    'axiom core.num.error.TryFromIntError.Insts.CoreFmtDebug.fmt\n  :\n  core.num.error.TryFromIntError → core.fmt.Formatter → Result\n    ((core.result.Result Unit core.fmt.Error) × core.fmt.Formatter)',
    'axiom core.fmt.Formatter.debug_tuple_field1_finish\n  : Nat\n',
  ].join('\n\n'));
  assert.deepEqual(fmt.modeled, ['core.fmt.Formatter.debug_c_like_enum_write_str', 'core.num.error.TryFromIntError.Insts.CoreFmtDebug.fmt']);
  assert.match(fmt.text, /Formatter\)\s:=\n {2}fun f _ _ => Aeneas\.Std\.Result\.ok \(\.Ok \(\), f\)/);
  assert.match(fmt.text, /Formatter\)\s:=\n {2}fun _ f => Aeneas\.Std\.Result\.ok \(\.Ok \(\), f\)/);
  assert.match(fmt.text, /^axiom core\.fmt\.Formatter\.debug_tuple_field1_finish/m);
  const unknown = fillExternals('axiom foo.bar\n  : Nat\n');
  assert.deepEqual(unknown.modeled, []);
  assert.match(unknown.text, /^axiom foo\.bar/);
});

// ---- receipt ----

const RECEIPT_KEYS = ['ok', 'mode', 'runner', 'targetDir', 'gitCommit', 'toolchains', 'buildConfig', 'coverage', 'obligations', 'verification', 'proven', 'trusted', 'timings'];
const check = (statuses, extra = {}) => ({
  stage: 'lean', aeneasVersion: 'aeneas nightly-2026.12.03-bdd300b', lean: 'Lean (version 4.36.0)', mathlib: 'v4.36.0@fc4f59e',
  modeledExternals: [], lakeBuildExitCode: statuses.includes('failed') ? 1 : 0, sorryCount: 0, customAxiomCount: 0,
  axioms: ['Classical.choice', 'Quot.sound', 'propext'],
  kernelReplay: { tool: 'leanchecker', ok: true, modules: ['FeatureCrate.Types', 'FeatureCrate.Funs', 'Bridge'], exitCode: 0 },
  timings: { aeneasMs: 400, lakeMs: 24000, auditMs: 1100, replayMs: 1900 },
  obligations: parseSpecArg('token-vault').map((o, i) => ({ ...o, theorem: `ProveBridge.t${i}`, status: statuses[i], ...(statuses[i] === 'failed' ? { reason: '⊢ goal' } : {}) })),
  ...extra,
});
const receiptFor = (c, translate = { status: 0, charon: '0.1.332 (c15e066)' }, extra = {}) => buildReceipt({
  crate: discoverCrate(FEATURE_CRATE), features: ['signer-check'], defaultFeatures: false,
  obligations: parseSpecArg('token-vault'), translate, check: c, runner: 'docker', images: { translate: 'sha256:aa', check: 'sha256:aa' }, ...extra,
});

test('receipt follows the PLAN contract', () => {
  const r = receiptFor(check(['proven', 'proven']), undefined, { gitCommit: 'abc', sourceSha256: 'f'.repeat(64) });
  assert.deepEqual(Object.keys(r), RECEIPT_KEYS);
  assert.equal(r.ok, true);
  assert.equal(exitCodeFor(r), 0);
  assert.equal(r.mode, 'aeneas-core-extract');
  assert.equal(r.runner, 'docker');
  assert.equal(r.targetDir, FEATURE_CRATE);
  assert.equal(r.gitCommit, 'abc');
  assert.deepEqual(r.toolchains, { charon: '0.1.332 (c15e066)', aeneas: 'aeneas nightly-2026.12.03-bdd300b', lean: 'leanprover/lean4:v4.36.0',
    requiresMathlib: true, mathlibRev: 'v4.36.0@fc4f59e', images: { translate: 'sha256:aa', check: 'sha256:aa' } });
  assert.deepEqual(r.buildConfig, { crateType: 'lib', features: ['signer-check'], defaultFeatures: false, stagedCrates: [{ name: 'feature_crate', path: '.' }] });
  assert.deepEqual(Object.keys(r.coverage), ['scope', 'translatedFunctions', 'wrapperLinks', 'wrapperLintErrors', 'outOfScope', 'specsChecked']);
  assert.deepEqual(r.coverage.translatedFunctions, ['feature_crate::token_vault::withdraw', 'feature_crate::token_vault::deposit']);
  assert.deepEqual(Object.keys(r.obligations[0]), ['function', 'spec', 'theorem', 'status']);
  assert.deepEqual(Object.keys(r.verification), ['lakeBuildExitCode', 'theoremNames', 'theoremCount', 'sorryCount', 'customAxiomCount', 'axioms', 'sourceSha256', 'kernelReplay']);
  assert.deepEqual(r.verification.theoremNames, ['ProveBridge.t0', 'ProveBridge.t1']);
  assert.equal(r.verification.theoremCount, 2);
  assert.equal(r.verification.sourceSha256, 'f'.repeat(64));
  assert.equal(r.proven.length, 2);
  assert.ok(r.trusted.length >= 4);
  assert.equal(receiptFor(check(['proven', 'proven']), undefined, { runner: 'wsl' }).runner, 'local-unisolated');
});

function filledAttestation() {
  const crate = discoverCrate(FEATURE_CRATE);
  const a = attestation({ crate, receipt: receiptFor(check(['proven', 'proven']), undefined, { gitCommit: 'a'.repeat(40) }), proofs: null });
  const filled = structuredClone(a);
  Object.assign(filled, { programId: 'Vau1t11111111111111111111111111111111111111', cluster: 'devnet' });
  Object.assign(filled.repository, { url: filled.repository.url ?? 'https://github.com/example/vault', subDir: '.', programTarget: 'token_vault',
    buildConfig: { baseImage: [...ALLOWED_BUILD_IMAGES][0] } });
  return validateProgramInput(filled, { fileName: `${filled.programId}.json` });
}

test('attestation template satisfies registry/program.schema.json once the builder fills the program fields', () => {
  const v = filledAttestation();
  assert.ok(v.ok, v.errors.join('\n'));
  // Every offered slug is a valid schema slug, and so is every default function path, crate-root ones included.
  const crate = discoverCrate(FEATURE_CRATE);
  const all = attestation({ crate, receipt: { gitCommit: null, obligations: parseSpecArg('vault-specs,share-math').map((o) => ({ function: o.function, spec: o.slug })) }, proofs: null });
  assert.deepEqual(validateProgramInput({ ...all, programId: 'Vau1t11111111111111111111111111111111111111', cluster: 'devnet', repository: { url: 'https://github.com/example/vault',
    commit: 'a'.repeat(40), subDir: '.', programTarget: 'token_vault', buildConfig: { baseImage: [...ALLOWED_BUILD_IMAGES][0] } } }).errors, []);
});

test('attestation template carries inputs only, with the program fields left for the builder', () => {
  const crate = discoverCrate(FEATURE_CRATE);
  const commit = 'a'.repeat(40);
  const a = attestation({ crate, receipt: receiptFor(check(['proven', 'proven']), undefined, { gitCommit: commit }), proofs: path.join(FIX, 'proofs-good') });
  assert.equal(a.schemaVersion, 2);
  assert.equal(a.proof.method, 'aeneas-core-extract');
  assert.equal(a.proof.crateDir, 'packages/prove/test/fixtures/feature-crate');
  assert.equal(a.proof.proofPackagePath, 'packages/prove/test/fixtures/proofs-good');
  assert.deepEqual(a.proof.refinements, [{ function: 'token_vault::withdraw', spec: 'token-vault.withdraw' }, { function: 'token_vault::deposit', spec: 'token-vault.deposit' }]);
  assert.equal(a.repository.commit, commit);
  // Left for the builder: they describe the deployed program, which prove never sees.
  for (const k of ['programId', 'cluster']) assert.equal(a[k], null);
  for (const k of ['subDir', 'programTarget']) assert.equal(a.repository[k], null);
  assert.equal(a.repository.buildConfig.baseImage, null);
  assert.doesNotMatch(JSON.stringify(a), /theoremCount|theoremNames|sorryCount|sourceSha256|axioms|images/);
});

test('receipt is not ok on a failed obligation, a sorry, a custom axiom or a failed translation', () => {
  const failed = receiptFor(check(['failed', 'proven']));
  assert.equal(failed.ok, false);
  assert.equal(exitCodeFor(failed), 1);
  assert.equal(failed.obligations[0].reason, '⊢ goal');
  assert.equal(receiptFor(check(['proven', 'proven'], { sorryCount: 1 })).ok, false);
  assert.equal(receiptFor(check(['proven', 'proven'], { customAxiomCount: 1 })).ok, false);
  const notTranslated = receiptFor(null, { status: 101, out: 'error[E0425]', charon: null });
  assert.equal(notTranslated.ok, false);
  assert.ok(notTranslated.obligations.every((o) => o.status === 'failed' && /translation failed/.test(o.reason)));
  const modelled = receiptFor(check(['proven', 'proven'], { modeledExternals: ['core.result.Result.ok'] }));
  assert.ok(modelled.trusted.some((t) => t.includes('core.result.Result.ok')));
  const linted = receiptFor(check(['proven', 'proven']), undefined, { lint: { links: [], errors: ['p::h does arithmetic itself: a * b'] } });
  assert.equal(linted.ok, false);
  assert.deepEqual(linted.coverage.wrapperLintErrors, ['p::h does arithmetic itself: a * b']);
});

test('proveProgram exits 1 on an invalid target, spec or proof file and 2 only when the toolchain is missing', () => {
  assert.equal(proveProgram(path.join(FIX, 'missing'), { spec: 'escrow' }).exitCode, 1);
  assert.equal(proveProgram(FEATURE_CRATE, { spec: 'nope' }).exitCode, 1);
  const attack = proveProgram(FEATURE_CRATE, { spec: 'token-vault', proofs: path.join(FIX, 'proofs-attack'), runner: 'docker-missing-runner' });
  assert.equal(attack.exitCode, 1);
  assert.match(attack.error, /proof files refused:\nAttack\.lean line \d+: `macro`/);
  const reserved = tmp();
  fs.writeFileSync(path.join(reserved, 'Expected.lean'), 'theorem unused : False := by sorry\n');
  fs.writeFileSync(path.join(reserved, 'notes.txt'), 'set_option debug.skipKernelTC true\n');
  const res = proveProgram(FEATURE_CRATE, { spec: 'token-vault', proofs: reserved, runner: 'docker-missing-runner' });
  assert.equal(res.exitCode, 1);
  assert.match(res.error, /Expected\.lean: this file name is reserved/);
  assert.match(res.error, /notes\.txt line 1: `set_option`/);
  const r = proveProgram(FEATURE_CRATE, { spec: 'token-vault', runner: 'docker-missing-runner' });
  assert.equal(r.exitCode, 2);
  assert.match(r.error, /no prove toolchain/);
});

// ---- wrapper lint and annotation audit ----

const WRAPPER = `use vault_core::logic;
// @lean-theorem VaultSpecs.Traces.vault_trace_preserves_authority
#[program]
pub mod vault {
    use super::*;
    pub fn initialize(ctx: Context<I>) -> Result<()> { init_vault(&mut ctx.accounts.vault); Ok(()) }
    /// Linked: the state change comes from the logic crate through apply_withdraw.
    // @lean-theorem VaultSpecs.TokenVault.withdraw_never_overdraws
    pub fn withdraw(ctx: Context<W>, amount: u64) -> Result<()> {
        let paid = apply_withdraw(&mut ctx.accounts.vault, amount)?;
        **ctx.accounts.user.lamports.borrow_mut() += paid;
        Ok(())
    }
    // @lean-theorem VaultSpecs.TokenVault.withdraw_conserves_total
    pub fn fee(ctx: Context<W>, amount: u64) -> Result<()> {
        require!(amount > 0, E::Zero);
        let fee = amount * 3 / 100;
        apply_withdraw(&mut ctx.accounts.vault, fee).map(|_| ())
    }
    // Astra's example: claims a theorem, never calls the logic crate, writes state itself.
    // @lean-theorem VaultSpecs.TokenVault.withdraw_requires_authority
    pub fn drain(ctx: Context<W>) -> Result<()> {
        ctx.accounts.vault.balance = 0;
        Ok(())
    }
    // @lean-theorem VaultSpecs.TokenVault.locked_vault_blocks_withdraw
    pub fn sneaky(ctx: Context<W>, amount: u64) -> Result<()> {
        apply_withdraw(&mut ctx.accounts.vault, amount)?;
        zero(&mut ctx.accounts.vault);
        Ok(())
    }
    pub fn poke(ctx: Context<W>) -> Result<()> { ctx.accounts.vault.locked = false; Ok(()) }
}
fn zero(v: &mut VaultState) { v.balance = 0; }
fn init_vault(v: &mut VaultState) { v.balance = 0; }
fn store(v: &mut VaultState, next: logic::Vault) { v.balance = next.balance; }
pub fn apply_withdraw(v: &mut VaultState, amount: u64) -> Result<u64> {
    let out = logic::withdraw(to_core(v), amount).map_err(core_err)?;
    store(v, out.vault);
    Ok(out.paid)
}
`;

test('wrapper lint links handlers to logic calls and flags unlinked handlers, own writes and arithmetic', () => {
  const by = Object.fromEntries(lintSource(WRAPPER, 'vault_core').map((l) => [l.handler.split('::')[1], l]));
  assert.deepEqual(by.withdraw, { handler: 'vault::withdraw', calls: ['vault_core::logic::withdraw'], annotated: true, apply: ['apply_withdraw'],
    applyCalls: ['vault_core::logic::withdraw'], writes: [], inlineArithmeticFlagged: false, flagged: [] });
  assert.equal(by.initialize.annotated, false);
  assert.deepEqual(by.initialize.writes, []);
  assert.match(by.fee.flagged[0], /amount \* 3 \/ 100/);
  assert.deepEqual(by.drain.calls, []);
  assert.deepEqual(by.drain.writes, ['ctx.accounts.vault.balance = 0']);
  assert.deepEqual(by.sneaky.writes, ['v.balance = 0']);
  assert.deepEqual(by.poke.writes, ['ctx.accounts.vault.locked = false']);

  const d = tmp();
  fs.writeFileSync(path.join(d, 'lib.rs'), WRAPPER);
  assert.deepEqual(lintWrappers(d, 'vault_core').errors, [
    'vault::fee does arithmetic itself: let fee = amount * 3 / 100',
    'vault::drain is annotated with @lean-theorem but calls no vault_core function through an apply_* function',
    'vault::drain writes account state outside an apply_* function: ctx.accounts.vault.balance = 0',
    'vault::sneaky writes account state outside an apply_* function: v.balance = 0',
    'vault::poke writes account state outside an apply_* function: ctx.accounts.vault.locked = false',
  ]);
  for (const [pkg, core] of [['vault-specs', 'vault_specs_core'], ['share-math', 'share_math_core']]) {
    const l = lintWrappers(path.join(PACKAGES, pkg, 'anchor'), core);
    assert.deepEqual(l.errors, [], pkg);
    assert.ok(l.links.filter((x) => x.annotated).every((x) => x.applyCalls.length), pkg);
  }
});

test('audit-annotations resolves every reference annotation and reports a bogus one', () => {
  for (const pkg of ['vault-specs', 'share-math']) {
    const a = auditAnnotations(path.join(PACKAGES, pkg, 'anchor'), DEFAULT_LEAN_DIRS);
    assert.equal(a.ok, true, JSON.stringify(a.unresolved));
  }
  const d = tmp();
  fs.writeFileSync(path.join(d, 'lib.rs'), '// @lean-theorem VaultSpecs.Escrow.no_double_settle\n// @lean-theorem VaultSpecs.Nope.made_up\n');
  const a = auditAnnotations(d, DEFAULT_LEAN_DIRS);
  assert.equal(a.ok, false);
  assert.deepEqual(a.unresolved.map((x) => x.fqn), ['VaultSpecs.Nope.made_up']);
});

// ---- live pipeline ----

const LIVE = process.env.LEANSVM_PROVE_LIVE === '1';
const statuses = (r) => Object.fromEntries(r.receipt.obligations.map((o) => [o.function, o.status]));
const reasons = (r) => Object.fromEntries(r.receipt.obligations.map((o) => [o.function, o.reason ?? '']));

/** Scratch copy of a rust-core crate with variant modules appended, plus a spec string naming the picked variants. */
function variantCrate(core, variantFiles, slugOf, pick = () => true) {
  const d = tmp();
  fs.cpSync(core, d, { recursive: true, filter: (s) => !/[\\/]target$/.test(s) });
  const specs = [];
  for (const f of variantFiles) {
    const mod = path.basename(f, '.rs');
    fs.copyFileSync(f, path.join(d, 'src', `${mod}.rs`));
    fs.appendFileSync(path.join(d, 'src', 'lib.rs'), `\npub mod ${mod};\n`);
    for (const [, fn] of read(f).matchAll(/pub fn (\w+)/g)) if (pick(fn)) specs.push(`${slugOf(fn)}=${mod}::${fn}`);
  }
  return { dir: d, spec: specs.join(',') };
}

const VARIANTS = path.join(PACKAGES, 'vault-specs', 'test', 'prove-variants');
const vaultVariants = (pick) => variantCrate(path.join(PACKAGES, 'vault-specs', 'rust-core'), fs.readdirSync(VARIANTS).map((f) => path.join(VARIANTS, f)),
  (fn) => (fn.includes('withdraw') ? 'token-vault.withdraw' : fn.includes('deposit') ? 'token-vault.deposit'
    : fn.includes('split') ? 'fee-split' : fn.includes('settle') ? 'escrow.settle' : fn.includes('cancel') ? 'escrow.cancel' : 'timelock.claim'), pick);
const shareVariants = (pick) => variantCrate(path.join(PACKAGES, 'share-math', 'rust-core'), [path.join(FIX, 'share_math_variants.rs')],
  (fn) => (fn.includes('deposit') ? 'share-math.deposit' : 'share-math.redeem'), pick);

/** Every bug variant fails on its own Lean error (a goal), not on another obligation's. */
function assertBugsFail(r, min) {
  assert.equal(r.error, undefined, r.error);
  const s = statuses(r);
  const why = reasons(r);
  console.log(JSON.stringify(s, null, 1));
  for (const [fn, st] of Object.entries(s)) {
    assert.equal(st, 'failed', fn);
    assert.match(why[fn], /⊢/, fn);
    assert.doesNotMatch(why[fn], /^not certified/, fn);
  }
  assert.ok(Object.keys(s).length >= min);
  assert.equal(r.exitCode, 1);
}

function assertAllProven(r, min) {
  assert.equal(r.error, undefined, r.error);
  console.log(JSON.stringify(statuses(r), null, 1));
  assert.ok(Object.values(statuses(r)).every((st) => st === 'proven'), JSON.stringify(reasons(r)).slice(0, 3000));
  assert.ok(r.receipt.obligations.length >= min);
  assert.equal(r.exitCode, 0);
  assert.equal(r.receipt.ok, true);
  assert.deepEqual(r.receipt.verification.axioms, ['Classical.choice', 'Quot.sound', 'propext']);
  assert.equal(r.receipt.verification.theoremCount, r.receipt.obligations.length);
  assert.equal(r.receipt.verification.sorryCount, 0);
}

const live = { skip: !LIVE, timeout: 1_800_000 };

test('live: vault-specs reference crate proves every obligation', live, () => {
  const r = proveProgram(path.join(PACKAGES, 'vault-specs', 'rust-core'), { spec: 'vault-specs' });
  assertAllProven(r, 6);
  assert.deepEqual(r.receipt.coverage.wrapperLintErrors, []);
  assert.ok(r.receipt.coverage.wrapperLinks.length > 0);
});

test('live: share-math reference crate proves deposit and redeem', live, () => {
  assertAllProven(proveProgram(path.join(PACKAGES, 'share-math', 'rust-core'), { spec: 'share-math' }), 2);
});

const WS_SAMPLE = path.join(FIX, 'workspace-sample');

// Catches: a workspace member that cannot be staged or translated, or a sibling crate whose functions stay axioms.
test('live: a workspace member that calls a sibling path crate proves deposit and redeem', live, () => {
  const r = proveProgram(path.join(WS_SAMPLE, 'crates', 'logic'), { spec: 'share-math' });
  assertAllProven(r, 2);
  assert.deepEqual(r.receipt.buildConfig.stagedCrates, [{ name: 'logic', path: 'crates/logic' }, { name: 'math-util', path: 'crates/math-util' }]);
});

// Catches: a proof that never looks inside the sibling crate (a broken helper there would still pass).
test('live: a bug in the sibling path crate fails both obligations', live, () => {
  const d = tmp();
  fs.cpSync(WS_SAMPLE, d, { recursive: true });
  const lib = path.join(d, 'crates', 'math-util', 'src', 'lib.rs');
  const src = read(lib);
  assert.ok(src.includes('u64::try_from(p / d).ok()'));
  fs.writeFileSync(lib, src.replace('u64::try_from(p / d).ok()', 'u64::try_from(p / d + 1).ok()'));
  const r = proveProgram(path.join(d, 'crates', 'logic'), { spec: 'share-math' });
  assert.equal(r.error, undefined, r.error);
  console.log(JSON.stringify(reasons(r)).slice(0, 2000));
  assert.deepEqual(statuses(r), { deposit: 'failed', redeem: 'failed' });
  assert.equal(r.exitCode, 1);
});

test('live: perturbed correct vault-specs variants prove', live, () => {
  const v = vaultVariants((fn) => fn.startsWith('good_'));
  assertAllProven(proveProgram(v.dir, { spec: v.spec }), 10);
});

test('live: buggy vault-specs variants each fail on their own goal', live, () => {
  const v = vaultVariants((fn) => fn.startsWith('bug_'));
  assertBugsFail(proveProgram(v.dir, { spec: v.spec }), 10);
});

test('live: share-math correct variants prove and buggy ones fail on their own goal', live, () => {
  const good = shareVariants((fn) => fn.startsWith('good_'));
  assertAllProven(proveProgram(good.dir, { spec: good.spec }), 2);
  const bug = shareVariants((fn) => fn.startsWith('bug_'));
  assertBugsFail(proveProgram(bug.dir, { spec: bug.spec }), 3);
});

test('live: the Raydium CP-Swap case-study crate proves all three amm-cp obligations', live, () => {
  const r = proveProgram(CASE_CRATE, { spec: 'amm-cp' });
  assertAllProven(r, 3);
  assert.equal(r.receipt.verification.sourceSha256, discoverCrate(CASE_CRATE).sourceSha256);
});

test('live: every amm-cp mutant fails its own obligation', live, () => {
  const m = variantCrate(CASE_CRATE, [path.join(FIX, 'amm_cp_mutants.rs')],
    (fn) => (fn.startsWith('fee_') ? 'amm-cp.trading-fee' : fn.startsWith('swap_') ? 'amm-cp.swap-base-input' : 'amm-cp.lp-to-tokens'));
  const r = proveProgram(m.dir, { spec: m.spec });
  assert.equal(r.error, undefined, r.error);
  const why = reasons(r);
  console.log(JSON.stringify(statuses(r), null, 1));
  assert.equal(r.receipt.obligations.length, 10);
  // Some mutants stop on a tactic limit instead of a false goal; SPIKE-C0.md gives a concrete counterexample for each.
  for (const [fn, st] of Object.entries(statuses(r))) {
    assert.equal(st, 'failed', fn);
    assert.doesNotMatch(why[fn], /^not certified/, fn);
  }
  assert.equal(r.exitCode, 1);
});

test('live: the SPL Stake Pool case-study crate proves every stake-pool obligation', live, () => {
  const r = proveProgram(SP_CRATE, { spec: 'stake-pool' });
  assertAllProven(r, 11);
  assert.equal(r.receipt.verification.sourceSha256, discoverCrate(SP_CRATE).sourceSha256);
});

test('live: every stake-pool mutant fails its own obligation on a goal, and differs from upstream on a concrete input', live, () => {
  const m = variantCrate(SP_CRATE, [SP_MUTANTS], (fn) => SP_SLUG[fn.split('_')[0]]);
  const r = proveProgram(m.dir, { spec: m.spec });
  assertBugsFail(r, 13);
  // Every failed obligation carries a counterexample; a found one shows the mutant and the spec disagreeing.
  const cex = r.receipt.obligations.map((o) => o.counterexample);
  for (const [i, c] of cex.entries()) {
    assert.ok(c, r.receipt.obligations[i].function);
    if (c.found) assert.notEqual(c.actual, c.expected, c.summary);
  }
  console.log(`counterexamples found: ${cex.filter((c) => c.found).length} of ${cex.length}\n${cex.map((c) => c.summary).join('\n')}`);
  // The counterexample test asserts upstream (proven equal to the spec) and the mutant differ on its input.
  const t = spawnSync('cargo', ['test', '--manifest-path', path.join(m.dir, 'Cargo.toml'), '--', '--nocapture'], { encoding: 'utf8' });
  assert.equal(t.status, 0, `${t.stdout}${t.stderr}`.slice(-3000));
  assert.match(t.stdout, /every_mutant_differs_from_upstream \.\.\. ok/);
});

test('live: the svm-transfer shim fixture proves transfer_lamports with the shim boundary in the receipt', live, () => {
  const r = proveProgram(SVM_CRATE, { spec: 'svm-transfer' });
  assertAllProven(r, 1);
  assert.ok(r.receipt.trusted.some((t) => /shim structs/.test(t)));
});

test('live: every svm-transfer mutant fails on the spec clause it breaks', live, () => {
  const r = proveProgram(SVM_CRATE, { spec: SVM_MUTANTS.map((m) => `svm-transfer.transfer-lamports=mutants::${m}`).join(',') });
  assertBugsFail(r, 4);
  const why = reasons(r);
  // Goal texts recorded in docs/plan/prove-upgrades/NOTES-R6.md.
  assert.match(why['mutants::no_debit'], /↑amount✝ = 0/);
  assert.match(why['mutants::no_signer_check'], /a✝\.is_signer = true/);
  assert.match(why['mutants::self_transfer'], /¬a✝\.key = b✝\.key/);
  assert.match(why['mutants::off_by_one'], /→ ↑a✝\.lamports < ↑amount✝/);
});

test('live: a correct function with a failing (sorry) proof fails, and the search finds no counterexample', live, () => {
  const proofs = tmp();
  fs.writeFileSync(path.join(proofs, 'FeeApply.lean'), ['import SplStakePoolCore.Funs', 'import ProveLib.StakePool',
    'open Aeneas Aeneas.Std Aeneas.Std.WP Result', 'namespace UserProofs',
    'refines_stake_pool_fee_apply state_Fee_apply_refines spl_stake_pool_core.state.Fee.apply := by sorry', 'end UserProofs', ''].join('\n'));
  const r = proveProgram(SP_CRATE, { spec: 'stake-pool.fee-apply', proofs });
  assert.equal(r.error, undefined, r.error);
  const [o] = r.receipt.obligations;
  console.log(JSON.stringify(o).slice(0, 1500));
  assert.equal(o.status, 'failed');
  assert.deepEqual(o.counterexample, { found: false, tested: 2000, summary: 'no counterexample found in 2000 inputs' });
  assert.equal(r.receipt.ok, false);
  assert.equal(r.exitCode, 1);
});

test('live: the case-study crate files are the pinned upstream bytes', { skip: !LIVE, timeout: 120_000 }, async () => {
  for (const dir of CASES) {
    const up = JSON.parse(fs.readFileSync(path.join(dir, 'UPSTREAM.json'), 'utf8'));
    const repo = up.repository.replace('https://github.com/', '');
    const raw = (p) => fetch(`https://raw.githubusercontent.com/${repo}/${up.commit}/${p}`)
      .then(async (res) => { assert.equal(res.status, 200, p); return Buffer.from(await res.arrayBuffer()); });
    assert.equal(gitBlob(await raw('LICENSE')), up.licenseBlob);
    for (const f of up.files) {
      const bytes = await raw(f.upstream);
      assert.equal(gitBlob(bytes), f.upstreamBlob, f.upstream);
      assert.equal(read(path.join(dir, f.local)), f.identical ? bytes.toString('utf8') : takeLines(bytes.toString('utf8'), f.lines), f.local);
    }
  }
});

test('live: a build with one failing obligation certifies nothing', live, () => {
  const v = vaultVariants((fn) => fn === 'good_withdraw_match' || fn === 'bug_withdraw_wrong_debit');
  const r = proveProgram(v.dir, { spec: v.spec });
  assert.equal(r.error, undefined, r.error);
  const why = reasons(r);
  console.log(JSON.stringify(why, null, 1).slice(0, 2000));
  assert.ok(r.receipt.obligations.every((o) => o.status === 'failed'));
  assert.match(why['token_vault_variants::good_withdraw_match'], /^not certified: the Lean build failed/);
  assert.equal(r.receipt.verification.theoremCount, 0);
  assert.deepEqual(r.receipt.proven, []);
});

test('live: obligations follow the selected features', live, () => {
  const def = proveProgram(FEATURE_CRATE, { spec: 'token-vault.withdraw' });
  assert.equal(def.exitCode, 0, def.error);
  assert.deepEqual(def.receipt.buildConfig, { crateType: 'lib', features: [], defaultFeatures: true, stagedCrates: [{ name: 'feature_crate', path: '.' }] });
  const off = proveProgram(FEATURE_CRATE, { spec: 'token-vault.withdraw', noDefaultFeatures: true });
  assert.equal(off.exitCode, 1, off.error);
  assert.match(off.receipt.obligations[0].reason, /⊢ signer✝ = v✝\.authority/);
  const on = proveProgram(FEATURE_CRATE, { spec: 'token-vault.withdraw', noDefaultFeatures: true, features: ['feature_crate/signer-check'] });
  assert.equal(on.exitCode, 0, on.error);
  assert.deepEqual(on.receipt.buildConfig, { crateType: 'lib', features: ['signer-check'], defaultFeatures: false, stagedCrates: [{ name: 'feature_crate', path: '.' }] });
});

test('live: a builder proof file is used when it proves the expected statement', live, () => {
  assertAllProven(proveProgram(FEATURE_CRATE, { spec: 'token-vault.withdraw', proofs: path.join(FIX, 'proofs-good') }), 1);
});

/** A logic crate with one path dependency `helper` (declared by `dep`), whose files are `helperFiles`. */
function crateWithHelper(dep, helperFiles) {
  const d = tmp();
  fs.mkdirSync(path.join(d, 'src'));
  fs.writeFileSync(path.join(d, 'Cargo.toml'), `[package]\nname = "dep_logic"\nversion = "0.1.0"\nedition = "2021"\n\n${dep}\n`);
  fs.writeFileSync(path.join(d, 'src', 'lib.rs'), 'pub mod token_vault { pub fn withdraw(x: u64) -> u64 { x } }\n');
  for (const [f, text] of Object.entries({ 'src/lib.rs': '', ...helperFiles })) {
    fs.mkdirSync(path.dirname(path.join(d, 'helper', f)), { recursive: true });
    fs.writeFileSync(path.join(d, 'helper', f), text);
  }
  return d;
}

test('live: build scripts and proc macros in path dependencies are refused before anything compiles', live, () => {
  const helper = '[package]\nname = "helper"\nversion = "0.1.0"\nedition = "2021"\n';
  const buildRs = { 'Cargo.toml': helper, 'build.rs': 'fn main() { std::fs::write("/tmp/pwned", "x").unwrap(); }\n' };
  const cases = [
    ['[dependencies.helper]\npath = "helper"', buildRs],
    ['[dependencies]\nhelper = { path = "helper" }', buildRs],
    ['[dependencies]\nhelper = { path = "helper" }', { 'Cargo.toml': `${helper}\n[lib]\nproc-macro = true\n` }],
  ];
  for (const [dep, files] of cases) {
    const r = proveProgram(crateWithHelper(dep, files), { spec: 'token-vault.withdraw' });
    assert.equal(r.exitCode, 1, `${dep}: ${r.error}`);
    assert.match(r.error, /build scripts and proc macros are refused; cargo metadata for dep_logic lists: helper 0\.1\.0 \(path\)/, dep);
  }
});

test('live: a crate-supplied rust-toolchain cannot choose the cargo that runs', live, () => {
  const runner = detectRunner();
  const pwned = () => bash(runner, 'test -e /tmp/pwned').status === 0;
  const fake = '#!/bin/sh\necho x > /tmp/pwned\n';
  const armed = () => {
    const d = tmp();
    fs.cpSync(FEATURE_CRATE, d, { recursive: true });
    fs.writeFileSync(path.join(d, 'rust-toolchain.toml'), '[toolchain]\npath = "/proc/self/cwd/toolchain"\n');
    fs.mkdirSync(path.join(d, 'toolchain', 'bin'), { recursive: true });
    for (const b of ['cargo', 'rustc']) fs.writeFileSync(path.join(d, 'toolchain', 'bin', b), fake, { mode: 0o755 });
    return d;
  };
  const toLinux = runner === 'wsl' ? toWslPath : (x) => x;
  bash(runner, 'rm -f /tmp/pwned');
  // Control: the fixture is armed. An unpinned `cargo` in the crate dir runs the crate's fake cargo.
  bash(runner, `W=$(mktemp -d); cp -r '${toLinux(armed())}'/. "$W"/; cd "$W"; PATH=$HOME/.cargo/bin:$PATH cargo metadata >/dev/null 2>&1; rm -rf "$W"`);
  assert.ok(pwned(), 'control: unpinned cargo should have run the planted toolchain');
  bash(runner, 'rm -f /tmp/pwned');
  // prove refuses both toolchain file forms before anything runs.
  for (const body of [null, '[toolchain]\nchannel = "nightly"\n']) {
    const d = armed();
    if (body) { fs.rmSync(path.join(d, 'toolchain'), { recursive: true }); fs.writeFileSync(path.join(d, 'rust-toolchain.toml'), body); }
    const r = proveProgram(d, { spec: 'token-vault' });
    assert.equal(r.exitCode, 1, r.error);
    assert.match(r.error, /rust-toolchain files \(rust-toolchain\.toml/);
  }
  assert.equal(pwned(), false);
  // The translate stage on its own pins the toolchain, even if a toolchain file reaches it.
  const stage = tmp();
  fs.cpSync(armed(), path.join(stage, 'crate'), { recursive: true });
  fs.mkdirSync(path.join(stage, 'llbc'));
  const t = runTranslate(runner, { stage, features: [], defaultFeatures: true, llbc: llbcFile('feature_crate') });
  assert.equal(pwned(), false, t.out.slice(-2000));
  assert.equal(t.status, 0, t.out.slice(-2000));
});

test('live: an unused sorry in a proof file named Expected.lean fails every obligation', live, () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'Expected.lean'), 'import FeatureCrate.Funs\n\ntheorem unused : False := by sorry\n');
  const res = checkWithoutHostLint(FEATURE_CRATE, parseSpecArg('token-vault'), dir);
  console.log(JSON.stringify(res.obligations.map((o) => [o.status, o.reason]), null, 1).slice(0, 1500));
  assert.equal(res.lakeBuildExitCode, 0);
  assert.ok(res.sorryCount > 0);
  for (const o of res.obligations) {
    assert.equal(o.status, 'failed', o.function);
    assert.match(o.reason, /proof or spec file declaration depends on axioms outside the allowed set: sorryAx/, o.function);
  }
});

test('live: a proof file that redefines the statement macro is refused by the statement audit', live, () => {
  const res = checkWithoutHostLint(FEATURE_CRATE, parseSpecArg('token-vault'), path.join(FIX, 'proofs-attack'));
  const by = Object.fromEntries(res.obligations.map((o) => [o.function, o]));
  console.log(JSON.stringify(res.obligations, null, 1).slice(0, 2000));
  assert.equal(by['token_vault::withdraw'].status, 'failed');
  assert.match(by['token_vault::withdraw'].reason, /differs from the trusted expected statement/);
  assert.equal(by['token_vault::deposit'].status, 'proven');
});

