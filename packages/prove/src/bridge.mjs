// Pure text generation for the Lean side: external-function models, the bridge file, the lakefile,
// and parsing of `lake build` output. No I/O here so every piece is unit-tested.
import { authorSpecDef, NO_PANIC, SPECS } from './specs.mjs';

export const ALLOWED_AXIOMS = ['propext', 'Classical.choice', 'Quot.sound'];

/** Crate module name from Aeneas split output (`public import VaultSpecsCore.Types` in Funs.lean). */
export function crateModule(funsText) {
  const m = funsText.match(/^public import (\w+)\.Types$/m);
  if (!m) throw new Error('not an Aeneas -split-files Funs.lean (no "public import <Crate>.Types")');
  return m[1];
}

/** Lean namespace of the crate (`namespace vault_specs_core`). */
export function crateNamespace(funsText) {
  const m = funsText.match(/^namespace (\w+)$/m);
  if (!m) throw new Error('Funs.lean has no crate namespace');
  return m[1];
}

/** Map of relative def name -> body text for every `def` in Funs.lean. */
export function parseFuns(funsText) {
  const defs = new Map();
  let name = null;
  let body = [];
  const flush = () => { if (name) defs.set(name, body.join('\n')); };
  for (const line of funsText.split('\n')) {
    const m = line.match(/^def (\S+)/);
    if (m) { flush(); name = m[1]; body = [line]; continue; }
    if (/^(\/--|@\[|end |theorem |namespace )/.test(line)) { flush(); name = null; body = []; continue; }
    if (name) body.push(line);
  }
  flush();
  return defs;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The function and every crate def it reaches, so the proof script can unfold all of them. */
export function reachableDefs(defs, start) {
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) {
    const body = defs.get(queue.shift()) ?? '';
    for (const other of defs.keys()) {
      if (seen.has(other)) continue;
      if (new RegExp(`(?<![\\w.])${esc(other)}(?![\\w.])`).test(body)) { seen.add(other); queue.push(other); }
    }
  }
  return [...seen];
}

/** Crate defs `start` reaches (itself excluded), each listed after every def it calls; a call cycle is cut. */
export function calleesBottomUp(defs, start) {
  const reach = new Set(reachableDefs(defs, start));
  const out = [];
  const state = new Map();
  const visit = (d) => {
    if (state.has(d)) return;
    state.set(d, 'open');
    const body = defs.get(d) ?? '';
    for (const other of reach) if (other !== d && new RegExp(`(?<![\\w.])${esc(other)}(?![\\w.])`).test(body)) visit(other);
    state.set(d, 'done');
    if (d !== start) out.push(d);
  };
  visit(start);
  return out;
}

/**
 * Name of the `prove_helper` lemma for a crate def: `_` doubled, `.` as `_d`, anything else as `_u<hex>`, so two
 * defs never share a name and none is the bare `helper` the bridge passes for "no lemma" (REVIEW-053 N1).
 */
export const helperName = (rel) => `helper_${rel.replace(/_/g, '__').replace(/\./g, '_d').replace(/[^\w]/gu, (c) => `_u${c.codePointAt(0).toString(16)}_`)}`;
const NO_HELPER = 'helper';

// Loop defs take their iterator as an argument, so a lemma over every iterator would not hold; callers unroll them.
const LOOP_DEF = /_loop\d*(\.body)?$/;

/** The helper lemma's statement for a callee, or null when it gets none (a constant, a loop, a generic function). */
function helperStatement(ns, rel, defText) {
  if (LOOP_DEF.test(rel)) return null;
  const header = defText.split(/\n\s*:=|\s:=\s/)[0];
  if (!/\bResult\b/.test(header)) return null;
  try { return noPanicStatement(`${ns}.${rel}`, defText); } catch { return null; }
}

/** Rust path `token_vault::withdraw` -> Lean relative name `token_vault.withdraw`. */
export const leanName = (rustPath) => rustPath.split('::').join('.');
/** Theorem short name for an obligation. */
export const theoremShort = (rustPath) => `${rustPath.split('::').join('_')}_refines`;

/**
 * Explicit binder names of a translated def, from its header (`def f\n  (a : T) (b c : U) :\n  Result R\n  := do`).
 * Throws for implicit or instance binders (generic functions), which a no-panic statement cannot quantify.
 */
export function binderNames(defText) {
  const header = defText.replace(/^def \S+/, '').split(/\n\s*:=|\s:=\s/)[0];
  const names = [];
  let i = 0;
  for (;;) {
    while (/\s/.test(header[i] ?? '')) i++;
    const open = header[i];
    if (open !== '(' && open !== '{' && open !== '[' && open !== '⦃') break;
    if (open !== '(') throw new Error('generic functions (implicit or instance arguments) are not supported by no-panic');
    let depth = 0;
    let j = i;
    for (; j < header.length; j++) {
      if (header[j] === '(') depth++;
      else if (header[j] === ')' && --depth === 0) break;
    }
    if (j >= header.length) throw new Error('could not read the function header');
    const group = header.slice(i + 1, j);
    const colon = group.indexOf(' : ');
    if (colon < 0) throw new Error('could not read the function header');
    names.push(...group.slice(0, colon).trim().split(/\s+/));
    i = j + 1;
  }
  if (!/^\s*:/.test(header.slice(i))) throw new Error('could not read the function header');
  if (names.some((n) => !/^[A-Za-z_][A-Za-z0-9_']*$/.test(n))) throw new Error('could not read the argument names');
  return names;
}

/**
 * `∀ x0 x1, _root_.ns.f x0 x1 ⦃ _ => _root_.True ⦄`: the function returns (no panic, overflow or divergence) on
 * every input. Only the arity comes from the crate: its own argument names could shadow the function path.
 */
export function noPanicStatement(fq, defText) {
  const xs = binderNames(defText).map((_, i) => `x${i}`);
  const call = [`_root_.${fq}`, ...xs].join(' ');
  return `${xs.length ? `∀ ${xs.join(' ')}, ` : ''}${call} ⦃ _ => _root_.True ⦄`;
}

// Lean models for std functions Aeneas leaves as `axiom`. Each is the plain meaning of the Rust function;
// they are listed under `trusted` in every receipt.
const EXTERNAL_MODELS = [
  [/^U(\d+)\.Insts\.CoreConvertTryFromU\d+TryFromIntError\.try_from$/, (m) => `core.num.tryFromUScalar .U${m[1]}`],
  [/^core\.option\.Option\.Insts\.CoreOpsTry_traitTry\.branch$/,
    () => 'fun o => match o with | none => Aeneas.Std.Result.ok (.Break none) | some x => Aeneas.Std.Result.ok (.Continue x)'],
  // `T` is a binder before the colon, so the body takes only the residual.
  [/^core\.option\.Option\.Insts\.CoreOpsTry_traitFromResidualOptionNever\.from_residual$/, () => 'fun _ => Aeneas.Std.Result.ok none'],
  [/^core\.result\.Result\.ok$/,
    () => 'fun r => match r with | .Ok x => Aeneas.Std.Result.ok (some x) | .Err _ => Aeneas.Std.Result.ok none'],
  // `derive(Debug)` output: Aeneas's own model for its sibling helpers (`debug_struct_field1_finish`, ...) is
  // "succeeds, formatter unchanged". Its `Formatter` is opaque, so no output is observable. `Result::unwrap`
  // takes the error's Debug impl and ignores it, which without these left every `unwrap` caller on an axiom.
  [/^core\.fmt\.Formatter\.debug_c_like_enum_write_str$/, () => 'fun f _ _ => Aeneas.Std.Result.ok (.Ok (), f)'],
  [/^core\.[\w.]+\.Insts\.CoreFmtDebug\.fmt$/, () => 'fun _ f => Aeneas.Std.Result.ok (.Ok (), f)'],
];

/**
 * Turn Aeneas's FunsExternal_Template.lean into FunsExternal.lean: replace each `axiom` we have a model
 * for with a `def`. Unknown externals stay axioms, so `#print axioms` reports them if a proof uses them.
 */
export function fillExternals(templateText, { contracts = [], typesText = '' } = {}) {
  const lines = templateText.split('\n');
  const out = [];
  const modeled = [];
  const sealed = [];
  const stated = [];
  const crate = /^-- \[(\w+)\]: external functions/m.exec(templateText)?.[1];
  const wanted = new Map(contracts.map((c) => [c.split('::').join('.'), c]));
  let rust = null;
  let instancesAt = -1;
  let docAt = -1;
  for (let i = 0; i < lines.length; i++) {
    // The doc comment names the Rust item: `/-- [crate::path]:` (the path can itself hold brackets).
    const doc = /^\/-- \[(.*)\]:\s*$/.exec(lines[i]);
    if (doc) { rust = doc[1]; docAt = out.length; }
    if (!/^axiom\b/.test(lines[i])) { out.push(lines[i]); continue; }
    // An axiom block runs until the next blank line. Its name is the first token after `axiom`.
    let j = i;
    while (j + 1 < lines.length && lines[j + 1].trim() !== '') j++;
    const block = lines.slice(i, j + 1);
    const flat = block.join(' ').replace(/^axiom\s+/, '');
    const name = flat.split(/\s/)[0];
    const local = crate && rust?.startsWith(`${crate}::`);
    if (local) sealed.push(rust);
    const hit = !local && EXTERNAL_MODELS.map(([re, body]) => [name.match(re), body]).find(([m]) => m);
    if (wanted.has(name)) {
      if (!local) throw new Error(`--assume-returns ${wanted.get(name)}: only a sealed function of the crate can carry a contract`);
      if (instancesAt < 0) instancesAt = rust ? docAt : out.length;
      // An attribute line before the axiom (`@[rust_fun ...]`) belongs on the def, not on `F.ret`.
      const attrs = [];
      while (/^@\[/.test(out.at(-1) ?? '')) attrs.unshift(out.pop());
      out.push(contractDefs(name, flat.slice(name.length)).replace(/^def /m, `${attrs.map((a) => `${a}\n`).join('')}def `));
      stated.push({ function: wanted.get(name), lean: name, rust });
      wanted.delete(name);
    } else if (hit) {
      modeled.push(name);
      block[0] = block[0].replace(/^axiom/, 'def');
      block[block.length - 1] += ` :=\n  ${hit[1](hit[0])}`;
      out.push(...block);
    } else out.push(...block);
    rust = null;
    i = j;
  }
  if (wanted.size) throw new Error(`--assume-returns ${[...wanted.values()].join(', ')}: no sealed function by that name (seal it with --seal)`);
  if (instancesAt >= 0) out.splice(instancesAt, 0, ...inhabitedInstances(stated.map((c) => out.find((l) => l.startsWith(`opaque ${c.lean}.ret`))), typesText));
  return { text: out.join('\n').replace(/^-- This is a template file.*\n/m, ''), modeled, sealed, contracts: stated };
}

/** `s` split at top-level `sep` (outside (), {} and []), trimmed. */
function splitTop(s, sep) {
  const parts = [];
  let start = 0;
  for (let i = 0, d = 0; i < s.length; i++) {
    if ('({['.includes(s[i])) d++;
    else if (')}]'.includes(s[i])) d--;
    else if (!d && s.startsWith(sep, i)) { parts.push(s.slice(start, i)); start = i + sep.length; i = start - 1; }
  }
  return [...parts, s.slice(start)].map((p) => p.trim());
}

/** Leading binder groups of `s` (`(N : Usize) {T : Type}`) and what follows them. */
function leadingBinders(s) {
  const binders = [];
  s = s.trim();
  while (/^[({[]/.test(s)) {
    let d = 0;
    let k = 0;
    for (; k < s.length; k++) { if ('({['.includes(s[k])) d++; else if (')}]'.includes(s[k]) && --d === 0) break; }
    binders.push(s.slice(0, k + 1));
    s = s.slice(k + 1).trim();
  }
  const names = binders.flatMap((b) => {
    const m = /^[({[]\s*([^:]+?)\s*:/.exec(b);
    if (!m) throw new Error(`cannot state a contract over the unnamed binder ${b}`);
    return m[1].split(/\s+/);
  });
  return { binders, names, rest: s };
}

/**
 * A stated contract for a sealed function: it returns on every input, value unknown. `F.ret` is an `opaque`
 * constant, which Lean admits only once its type is shown inhabited, so no axiom is added and an empty return
 * type fails the build instead of making the contract vacuous.
 */
function contractDefs(name, header) {
  const { binders, names, rest } = leadingBinders(header);
  if (!rest.startsWith(':')) throw new Error(`could not read the type of ${name}`);
  const type = rest.slice(1).trim();
  const args = splitTop(type, '→');
  const ret = /^Result\s+([^]+)$/.exec(args.pop())?.[1];
  if (!ret) throw new Error(`${name} does not return a Result; cannot state that it returns`);
  const xs = args.map((_, i) => `x${i}`);
  if (xs.some((x) => names.includes(x))) throw new Error(`${name} has a binder named like an argument`);
  const bs = binders.length ? ` ${binders.join(' ')}` : '';
  return [`opaque ${name}.ret${bs} : ${[...args, ret].join(' → ')}`, '',
    `def ${name}${bs} : ${type} :=`, `  ${xs.length ? `fun ${xs.join(' ')} => ` : ''}ok (@${name}.ret ${[...names, ...xs].join(' ')})`].join('\n');
}

/**
 * `Inhabited` instances for the crate types the contracts return, in Types.lean order: derived for a structure
 * or inductive, inherited from the right-hand side for a `def` alias. A type with no value fails to derive.
 */
function inhabitedInstances(opaques, typesText) {
  const decls = [];
  const lines = typesText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^(structure|inductive|def)\s+(\S+)/.exec(lines[i]);
    if (!m) continue;
    let j = i;
    while (j + 1 < lines.length && lines[j + 1].trim() !== '') j++;
    decls.push({ kind: m[1], name: m[2], text: lines.slice(i, j + 1).join(' ') });
    i = j;
  }
  const tokens = (s) => new Set(s.split(/[^\w.']+/));
  const need = new Set();
  const visit = (text) => {
    const ts = tokens(text);
    for (const d of decls) if (ts.has(d.name) && !need.has(d.name)) { need.add(d.name); visit(d.text.slice(d.text.indexOf(d.name) + d.name.length)); }
  };
  for (const o of opaques) visit(o.slice(o.indexOf(':')));
  return decls.filter((d) => need.has(d.name)).map((d) => {
    if (d.kind !== 'def') return `deriving instance Inhabited for ${d.name}`;
    const { binders, names, rest } = leadingBinders(d.text.slice(d.text.indexOf(d.name) + d.name.length));
    const body = /^(?::[^=]*)?:=\s*([^]+)$/.exec(rest)?.[1];
    if (!body) throw new Error(`could not read the type alias ${d.name}`);
    const applied = names.length ? `(${d.name} ${names.join(' ')})` : d.name;
    return `instance${binders.length ? ` ${binders.join(' ')}` : ''} : Inhabited ${applied} := inferInstanceAs (Inhabited (${body.trim()}))`;
  }).concat('');
}

/**
 * Bridge.lean: one statement per obligation, proved by the family script (or a builder proof).
 * Expected.lean: the same statements elaborated with no user imports. lean/Audit.lean compares every
 * bridge theorem's type with it, since a user import can redefine a statement macro.
 * In an author run (`customSpec`, every obligation `author.<op>`) both files import the author's `CustomSpec`
 * module and state `_root_.CustomSpec.<op>_spec`, so a same-named definition under ProveBridge or Expected
 * can never be the statement. The proof is the builder's `UserProofs.<short>` when there is one, else prove_refines.
 * A no-panic obligation states `noPanicStatement` (generated here, never read from a file), proved the same way.
 * @param {{ module: string, ns: string, defs: Map<string,string>, obligations: {slug,function}[], userProofs?: {modules: string[], theorems: Set<string>}, customSpec?: boolean }} o
 */
// alloc.* functions that never allocate; every other alloc.* function counts (fail closed).
const NON_ALLOCATING = /\.(len|is_empty|new|index|index_mut|deref|deref_mut|get|get_mut|as_slice|as_mut_slice|iter|capacity|clear|pop|truncate)$/;
// Std trait instances outside alloc.* that build a Vec or Box (REVIEW-052 F1).
const ALLOC_INSTANCES = /(?<![\w.])core\.(clone\.CloneallocvecVec|clone\.CloneallocboxedBox|iter\.traits\.collect\.FromIteratorVec|convert\.From(?:VecArray|BoxSliceVec|Vec\w*|Box\w*))\b/g;

/**
 * Names of the allocating calls in translated defs. When a def mentions a heap type (alloc.*) but no call is named,
 * one placeholder entry is returned, so a proven line is never left without the allocation assumption.
 */
export function allocatingCalls(texts) {
  const names = new Set();
  let heapType = false;
  for (const t of texts) {
    for (const n of t.match(/(?<![\w.])alloc\.[\w.]+/g) ?? []) {
      if (!/\.[a-z_]\w*$/.test(n)) heapType = true; // a type or instance name such as alloc.vec.Vec
      else if (!NON_ALLOCATING.test(n)) names.add(n);
    }
    for (const n of t.match(ALLOC_INSTANCES) ?? []) names.add(n);
  }
  if (!names.size && heapType && texts.some((t) => /(?<![\w.])core\.[\w.]*(?:Vec|Box)\b/.test(t))) names.add('a Vec or Box built through a Std trait');
  return [...names].sort();
}

export function bridgeLean({ module, ns, defs, obligations, userProofs, modeled = [], customSpec = false }) {
  if (obligations.some((o) => (authorSpecDef(o.slug) !== null) !== customSpec)) throw new Error('author.* specs need --spec-file, and an author run holds only author.* specs');
  // Author and no-panic theorems use prove_refines directly, so they need ProveLib.Common (the family libs import it).
  const libs = customSpec ? ['CustomSpec', 'ProveLib.Common']
    : [...new Set(obligations.map((o) => (o.slug === NO_PANIC ? 'ProveLib.Common' : SPECS[o.slug].lib)))];
  const head = [`import ${module}.Funs`, ...libs.map((l) => `import ${l}`), ...(userProofs?.modules ?? []).map((m) => `import ${m}`),
    'open Aeneas Aeneas.Std Aeneas.Std.WP Result',
    '-- u128 fee and share arithmetic needs more than the default 200000 heartbeats.',
    'set_option maxHeartbeats 2000000', '', 'namespace ProveBridge'];
  const lines = [...head];
  const ranges = [];
  const planned = [];
  const helpersDone = new Set();
  for (const o of obligations) {
    const spec = SPECS[o.slug];
    const rel = leanName(o.function);
    const short = theoremShort(o.function);
    if (!defs.has(rel)) { planned.push({ ...o, theorem: `ProveBridge.${short}`, status: 'not-attempted', reason: `no translated function ${rel}` }); continue; }
    const fq = `${ns}.${rel}`;
    const unfold = [...reachableDefs(defs, rel).map((d) => `${ns}.${d}`), ...modeled.map((m) => `_root_.${m}`)];
    // Aeneas models allocation (Vec::with_capacity, vec![x; n], push) as succeeding where Rust panics or Solana aborts,
    // so a no-panic result names every allocating call it assumes succeeds.
    let allocates = [];
    if (customSpec || o.slug === NO_PANIC) {
      let statement;
      if (customSpec) statement = `_root_.${authorSpecDef(o.slug)}`;
      else {
        allocates = allocatingCalls(reachableDefs(defs, rel).map((d) => defs.get(d) ?? ''));
        try { statement = noPanicStatement(fq, defs.get(rel)); } catch (e) {
          planned.push({ ...o, theorem: `ProveBridge.${short}`, status: 'failed', reason: `no-panic: ${e.message}` });
          continue;
        }
      }
      // The builder's proof when there is one; otherwise the shared script, with the author definition unfolded first.
      // A no-panic proof first tries a lemma per callee (callees first) and reuses those that prove.
      const helpersOf = (d) => [...reachableDefs(defs, d).map((x) => (x === d ? NO_HELPER : helperName(x))), ...modeled.map(() => NO_HELPER)];
      if (!customSpec && !userProofs?.theorems.has(short)) {
        for (const d of calleesBottomUp(defs, rel)) {
          if (helpersDone.has(d)) continue;
          helpersDone.add(d);
          const st = helperStatement(ns, d, defs.get(d));
          if (!st) continue;
          const u = [...reachableDefs(defs, d).map((x) => `${ns}.${x}`), ...modeled.map((m) => `_root_.${m}`)];
          lines.push(`prove_helper ${helperName(d)} : ${st} :=`, `  by prove_refines_np [${u.join(', ')}] [${helpersOf(d).join(', ')}]`, '');
        }
      }
      const proof = userProofs?.theorems.has(short) ? [`  UserProofs.${short}`]
        : customSpec ? ['  by', `  unfold ${statement}`, `  prove_refines [${unfold.join(', ')}] [${statement}]`]
          : [`  by prove_refines_np [${unfold.join(', ')}] [${helpersOf(rel).join(', ')}]`];
      const start = lines.length + 1;
      lines.push(`-- ${o.slug}: ${o.function}`, `theorem ${short} : ${statement} :=`, ...proof, '');
      ranges.push({ theorem: `ProveBridge.${short}`, start, end: lines.length });
      planned.push({ ...o, theorem: `ProveBridge.${short}`, status: 'pending', statement, ...(allocates.length ? { allocates } : {}) });
      continue;
    }
    const usesEnc = spec.enc !== false;
    const specs = [spec.spec, ...(spec.unfold ?? []), ...(usesEnc ? ['henc'] : [])];
    const proof = userProofs?.theorems.has(short)
      ? `UserProofs.${short}${usesEnc ? ' enc henc' : ''}`
      : `by ${spec.tactic ?? 'prove_refines'} [${unfold.join(', ')}] [${specs.join(', ')}]`;
    const start = lines.length + 1;
    lines.push(`-- ${o.slug}: ${o.function}`, `${spec.macro} ${short} ${fq} :=`, `  ${proof}`, '');
    ranges.push({ theorem: `ProveBridge.${short}`, start, end: lines.length });
    planned.push({ ...o, theorem: `ProveBridge.${short}`, status: 'pending' });
  }
  lines.push('end ProveBridge', '');
  const userImports = new Set((userProofs?.modules ?? []).map((m) => `import ${m}`));
  const expected = [...head.filter((l) => !userImports.has(l)).slice(0, -1), 'namespace Expected',
    ...planned.filter((p) => p.status === 'pending')
      .map((p) => (p.statement ? `theorem ${theoremShort(p.function)} : ${p.statement} := by sorry`
        : `${SPECS[p.slug].macro} ${theoremShort(p.function)} ${ns}.${leanName(p.function)} := by sorry`)),
    'end Expected', ''];
  // `statement` only feeds Expected.lean; the check stage reports obligations without it.
  return { text: lines.join('\n') + '\n', expected: expected.join('\n'), ranges, planned: planned.map(({ statement, ...p }) => p) };
}

/** lakefile.toml for the warm workspace. Aeneas (and Mathlib through it) come from the pinned install. */
export function lakefile(module, hasUserProofs, hasCustomSpec = false) {
  const lib = (name, srcDir, extra = '') => `[[lean_lib]]\nname = "${name}"\nsrcDir = "${srcDir}"\n${extra}`;
  return [
    'name = "leansvm_prove"', '',
    '[[require]]', 'name = "aeneas"', 'path = "../aeneas-lean"', '',
    lib('VaultSpecs', 'specs'), lib('ShareMath', 'specs'), lib('AmmMath', 'specs'), lib('SvmModel', 'specs'), lib('ProveLib', 'lib'),
    lib(module, 'gen', `globs = ["${module}.+"]\n`),
    hasUserProofs ? lib('UserProofs', 'user', 'globs = ["UserProofs.+"]\n') : '',
    hasCustomSpec ? lib('CustomSpec', 'custom') : '',
    lib('Bridge', 'gen'), lib('Expected', 'gen'),
  ].join('\n');
}

/**
 * Parse `lake build` output: errors per Bridge.lean theorem line range (others under `*`), and sorry
 * warnings outside Expected.lean.
 */
const EXPECTED_FILE = 'gen/Expected';

export function parseLakeOutput(output, ranges) {
  const msgs = [];
  let cur = null;
  for (const line of output.split('\n')) {
    const m = line.match(/^(error|warning|info): (?:\S*?)(Bridge|[\w/]+)\.lean:(\d+):(\d+): ?(.*)$/);
    if (m) {
      cur = { level: m[1], file: m[2], line: Number(m[3]), text: m[5] };
      msgs.push(cur);
    } else if (/^(error|warning|info|✖|⚠|✔|Build|Some required)/.test(line) || /^\s*\[\d+\/\d+\]/.test(line)) {
      cur = null;
    } else if (cur) {
      cur.text += `\n${line}`;
    }
  }
  const failures = new Map();
  for (const m of msgs.filter((x) => x.level === 'error')) {
    const r = m.file.endsWith('Bridge') ? ranges.find((x) => m.line >= x.start && m.line <= x.end) : null;
    const key = r ? r.theorem : '*';
    failures.set(key, [...(failures.get(key) ?? []), m.text.trim()]);
  }
  // The generated gen/Expected.lean holds `sorry` by design: its statements are only compared, never used
  // as proofs. Only that exact path is exempt.
  const sorryWarnings = msgs.filter((x) => x.level === 'warning' && x.file !== EXPECTED_FILE && /declaration uses ['`]sorry['`]/.test(x.text)).length; // Lean 4.36 quotes it with backticks (REVIEW-053 F1)
  return { failures, sorryWarnings };
}

/**
 * Parse lean/Audit.lean output: `@@AUDIT@@ <short> <same> <axiom,axiom>` per obligation, and one
 * `@@AUDIT_USER@@ <axiom,axiom>` line for every declaration in the builder proof modules together.
 * `user` is null when that line is missing. `refs` maps each short name to every `@@AUDIT_REF@@ <short>
 * true|false` result (author specs: does the statement mention the function), so a duplicate stays visible.
 */
export function parseAudit(output) {
  const out = new Map();
  for (const m of output.matchAll(/^@@AUDIT@@ (\S+) (true|false) ?(\S*)$/gm)) {
    out.set(m[1], { same: m[2] === 'true', axioms: m[3] ? m[3].split(',') : [] });
  }
  const u = /^@@AUDIT_USER@@ ?(\S*)$/m.exec(output);
  out.user = u ? (u[1] ? u[1].split(',') : []) : null;
  out.refs = new Map();
  for (const m of output.matchAll(/^@@AUDIT_REF@@ (\S+) (true|false)$/gm)) out.refs.set(m[1], [...(out.refs.get(m[1]) ?? []), m[2] === 'true']);
  return out;
}

// Module names the tool generates; a builder file with one of these names is refused.
export const RESERVED_PROOF_FILES = ['Expected.lean', 'Audit.lean', 'Bridge.lean'];

// Builder proof files may only state and prove theorems. Defence in depth: Audit.lean's statement check
// is the real guard. Anything that can change syntax, run code at build time, add axioms or weaken the
// kernel check is refused. The scan is over raw text on purpose: stripping comments and strings first
// would hide code inside `s!"{...}"` interpolation or behind a char literal `'"'`. The cost is that the
// word `import` anywhere but the start of a line is refused, even inside a comment.
const BANNED = [
  /\bmeta\b/,
  /^\s*module\b/,
  /\bimport\s+all\b/,
  /\b(macro|macro_rules|syntax|notation|notation3|binder_predicate|infix|infixl|infixr|prefix|postfix|elab|elab_rules|axiom|set_option|implemented_by|extern|opaque|partial|initialize|builtin_initialize|run_cmd|run_elab|run_meta|run_tac|attribute|instance|declare_syntax_cat|register_simp_attr|simproc|dsimproc|simproc_decl|dsimproc_decl|builtin_simproc|builtin_dsimproc|builtin_simproc_decl)\b/,
  // Every `#` command (`#guard`, `#eval`, `#check`, ...): several evaluate a term while the module elaborates.
  // Aeneas scalar literals (`32#usize`, `5#u64`) pass; any other `#word` after a digit is refused, because Lean
  // lexes `#eval` as its own token, so `2#eval ...` ends the term and runs as a command.
  /(?<!\d)#[A-Za-z_]\w*|\d#(?![ui](?:8|16|32|64|128|size)\b)[A-Za-z_]\w*/,
  // Compiled evaluation (`decide +native`, `native_decide`, `Lean.ofReduceBool`) and anything IO or unsafe:
  // `(act : IO Unit).run ()` runs an IO action from a term that #guard or native evaluation computes.
  /\bnative\w*|[rR]educe(Bool|Nat)\b|\b(IO|EIO|BaseIO)\b|unsafe/,
  /\bopen\b[^\n]*\bin\b/,
  /\bLean\.(Elab|Meta|Parser|Compiler|Environment|Kernel)\b/,
  // `\b` treats `_` as a word character, so `by_elab` (runs IO while elaborating) slipped past the list above.
  /elab|simproc/i,
  /\bbuiltin_\w+/,
];
// Declaration attributes are an allowlist: `@[init]`, `@[command_elab]` and the like run code at import or
// elaboration time. Only the attributes the shipped proof library uses (packages/prove/lean/ProveLib) pass.
// `simp` only adds the lemma to the simp set; it runs no code.
const ALLOWED_ATTRIBUTES = /^(?:(?:local|scoped)\s+)?(step|scalar_tac|simp)(\s|$)/;

/** Problems with `@[...]` attributes in a whole file (they may span lines). */
function lintAttributes(text) {
  const problems = [];
  const lineOf = (i) => text.slice(0, i).split('\n').length;
  const read = new Set();
  for (const m of text.matchAll(/@\[([^[\]]*)\]/g)) {
    read.add(m.index);
    for (const a of m[1].split(',').map((s) => s.trim())) {
      if (!ALLOWED_ATTRIBUTES.test(a)) problems.push(`line ${lineOf(m.index)}: attribute \`@[${a}]\` is not allowed in proof files (allowed: step, scalar_tac, simp)`);
    }
  }
  // Anything else starting `@[`: unterminated, or with nested brackets the scan above cannot read.
  for (const m of text.matchAll(/@\[/g)) if (!read.has(m.index)) problems.push(`line ${lineOf(m.index)}: an attribute prove cannot read is not allowed in proof files`);
  return problems;
}

const ALLOWED_IMPORT =/^(Aeneas|Mathlib(\.\w+)*|ProveLib(\.\w+)*|VaultSpecs(\.\w+)*|ShareMath(\.\w+)*|AmmMath(\.\w+)*|SvmModel(\.\w+)*|UserProofs(\.\w+)*|[A-Z]\w*\.(Funs|Types|FunsExternal))$/;

/**
 * Problems in one builder proof file; empty when it passes. `customSpec`: an author run, where a proof file
 * may also import the author's `CustomSpec` module (it is never allowed otherwise).
 */
export function lintUserProof(text, { customSpec = false } = {}) {
  const problems = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const imp = line.match(/^\s*import\s+(.*)$/);
    if (imp && !/\bimport\s+all\b/.test(line)) {
      for (const m of imp[1].trim().split(/\s+/)) {
        if (!ALLOWED_IMPORT.test(m) && !(customSpec && m === 'CustomSpec')) problems.push(`line ${i + 1}: import ${m} is not allowed`);
      }
      continue;
    }
    // `public import`, `meta import`, `/- -/ import` and the like: an import must start its line.
    if (/\bimport\b/.test(line) && !imp) problems.push(`line ${i + 1}: \`import\` is only allowed at the start of a line (this includes comments)`);
    for (const re of BANNED) {
      const hit = line.match(re);
      if (hit) problems.push(`line ${i + 1}: \`${hit[0]}\` is not allowed in proof files`);
    }
  }
  // `open <names> in` split over lines, with comments (nested block comments included) between the two.
  // A linear scan, not a regex: a regex with comment alternatives backtracks exponentially on `/- -/` runs.
  for (const m of text.matchAll(/\bopen\b/g)) {
    let j = m.index + 4;
    for (;;) {
      if (text.startsWith('--', j)) { const e = text.indexOf('\n', j); j = e < 0 ? text.length : e; continue; }
      if (text.startsWith('/-', j)) {
        let depth = 0;
        do { if (text.startsWith('/-', j)) { depth++; j += 2; } else if (text.startsWith('-/', j)) { depth--; j += 2; } else j++; } while (depth && j < text.length);
        if (depth) { j = -1; break; } // unterminated comment: refuse
        continue;
      }
      if (j - m.index > 4000) { j = -1; break; } // only names and comments for this long: refuse rather than rescan
      const w = /^(?:[\w.'«»→!]+|[\s()])/.exec(text.slice(j, j + 200));
      if (!w || (w[0] === 'in' && j > m.index + 4)) break;
      j += w[0].length;
    }
    const hit = j < 0 || /^in\b/.test(text.slice(j));
    if (hit && (j < 0 || text.slice(m.index, j).includes('\n'))) problems.push(`line ${text.slice(0, m.index).split('\n').length}: \`open ... in\` is not allowed in proof files`);
  }
  problems.push(...lintAttributes(text));
  // `«...»` quoted identifiers can spell any banned name (`Lean.«Elab»`), so the character is refused outright.
  for (const [i, line] of text.split(/\r?\n/).entries()) if (line.includes('«')) problems.push(`line ${i + 1}: quoted identifiers (\`«\`) are not allowed in proof files`);
  return problems;
}

// Same cap as registry/program-ci.mjs LIMITS.maxFileBytes.
export const MAX_SPEC_BYTES = 64 * 1024;

/**
 * Problems in an author spec file (`--spec-file`); empty when it passes. The proof-file rules, plus: no
 * `sorry` or `admit` (a spec states, it does not prove), no import of builder proofs or generated modules,
 * and at most 64 KiB. Audit.lean still audits every CustomSpec declaration's axioms on the Lean side.
 */
export function lintCustomSpec(text) {
  const problems = Buffer.byteLength(text) > MAX_SPEC_BYTES ? [`the spec file is larger than ${MAX_SPEC_BYTES} bytes`] : [];
  problems.push(...lintUserProof(text).map((p) => p.replace('in proof files', 'in spec files')));
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const imp = line.match(/^\s*import\s+(.*)$/);
    if (imp) for (const m of imp[1].trim().split(/\s+/)) if (/^UserProofs(\.|$)/.test(m)) problems.push(`line ${i + 1}: a spec file cannot import ${m}`);
    const hit = line.match(/\b(sorry\w*|admit)\b/);
    if (hit) problems.push(`line ${i + 1}: \`${hit[0]}\` is not allowed in spec files`);
  }
  return problems;
}
