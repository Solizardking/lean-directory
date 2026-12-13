# Extraction record

Source: https://github.com/orca-so/whirlpools at commit `0f478e7a5fdbe136269b0f2c20a6c71db961cc5b` (13 Feb 2025), files under `programs/whirlpool/src/math/`. This is the last commit of the math module under Apache-2.0; later Whirlpools commits are under a different licence and nothing from them is copied. Licence copy in `LICENSE`, attribution in `NOTICE`.

`extract.mjs` builds `crate/` from the upstream files: `node extract.mjs <dir holding programs/whirlpool/src/math/*.rs at the commit above>`. Run `cargo check` in `crate/` to confirm it compiles. The crate has no dependencies.

| File in `crate/` | Upstream file | Upstream lines kept | Upstream git blob id |
|---|---|---|---|
| `src/math/bit_math.rs` | `math/bit_math.rs` | all (1-375), identical | `79ec77dae9abbe21bae19254c8e9e231404b789d` |
| `src/math/token_math.rs` | `math/token_math.rs` | all (1-582), identical | `58e6ceeaaa39afc8995c2c9bababa382f711e366` |
| `src/math/swap_math.rs` | `math/swap_math.rs` | all (1-981), identical | `b8a1c48ef7a8c1f86cb4d38858a5a60ab8f316d3` |
| `src/math/tick_math.rs` | `math/tick_math.rs` | all (1-589), identical | `6b41cbf9fb924c0b7140d9925dc4743d420ce00a` |
| `src/math/liquidity_math.rs` | `math/liquidity_math.rs` | all (1-61), identical | `c522af93f420157cb845334e80ee53e5309da823` |
| `src/math/u256_math.rs` | `math/u256_math.rs` | 6-395, 422-1052 (the `Display` impl and its imports are left out; one import line written in their place) | `efdefa610b6a87cf4d07964eb11bfb530341caa7` |
| `src/math/mod.rs` | none (written for this crate) | | |
| `src/errors.rs` | none (Anchor's `#[error_code]` enum restated as a plain enum with the variants the math uses, plus upstream's `From<TryFromIntError>` impl) | | |
| `src/lib.rs` | none (written for this crate) | | |
| `Cargo.toml` | none (written for this crate) | | |

`bn.rs` (the `uint` crate's `U256`) is used by upstream's tests only and is left out. The `Display` impl on `U256Muldiv` is used by tests only and holds an `unsafe` `from_utf8_unchecked`, which the prover cannot translate.

The Lean model in `lean/` is Aeneas's output for this crate. `Types.lean` and `Funs.lean` are unchanged apart from the module name. `FunsExternal.lean` holds the std functions Aeneas has no model for, each written as a `def` (listed in `lean/README.md`). Two of them are formatting: `Formatter::debug_c_like_enum_write_str` (the derived `Debug` of `ErrorCode`) and `TryFromIntError`'s `Debug::fmt`. They are modelled as "succeeds and writes nothing", as Aeneas models its own `derive(Debug)` helpers, so Debug output is not modelled. The math reaches them only as the ignored `Debug` argument of `Result::unwrap`. Before 12 December 2026 they were `axiom`s, which put a non-standard axiom under every Orca bounty statement.

To check by hand: download each upstream file at the commit, run `git hash-object <file>` and compare with the blob id above, then run `diff -u` against the crate file. Five files match byte for byte. The one difference is below. `.gitattributes` marks `docs/case-studies/**/crate/**` as `-text` so a Windows checkout keeps the bytes.

## diff -u

```diff
--- upstream/programs/whirlpool/src/math/u256_math.rs
+++ crate/src/math/u256_math.rs
@@ -1,8 +1,4 @@
-use std::{
-    cmp::Ordering,
-    fmt::{Display, Formatter, Result as FmtResult},
-    str::from_utf8_unchecked,
-};
+use std::cmp::Ordering;
 
 use crate::errors::ErrorCode;
 
@@ -393,32 +389,6 @@
     }
 }
 
-impl Display for U256Muldiv {
-    fn fmt(&self, f: &mut Formatter) -> FmtResult {
-        let mut buf = [0_u8; NUM_WORDS * 20];
-        let mut i = buf.len() - 1;
-
-        let ten = U256Muldiv::new(0, 10);
-        let mut current = *self;
-
-        loop {
-            let (quotient, remainder) = current.div(ten, true);
-            let digit = remainder.get_word(0) as u8;
-            buf[i] = digit + b'0';
-            current = quotient;
-
-            if current.is_zero() {
-                break;
-            }
-
-            i -= 1;
-        }
-
-        let s = unsafe { from_utf8_unchecked(&buf[i..]) };
-
-        f.write_str(s)
-    }
-}
 
 const U64_MAX: u128 = u64::MAX as u128;
 const U64_RESOLUTION: u32 = 64;
```
