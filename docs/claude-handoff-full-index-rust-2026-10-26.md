# Claude handoff: full-index search and Rust import analysis

Date: 2026-10-26. Workspace: `/Users/huangyuming/Desktop/createProjects/harmonyPlugins`.

## User intent and stop condition

Keep `harmony.analysisEngine` defaulting to `typescript`. Optimize full-index file discovery, identify a real-project CPU hotspot, implement a bounded Rust slice, and expand its integration only after measured end-to-end benefit and compatibility checks. The user explicitly asked to hand development to Claude when account quota reaches 90% remaining. Quota was 92% when handoff preparation began and 91% at the last check during final validation, in the visible seven-day window. Do not treat this as authorization to spend beyond that boundary.

This is a development checkpoint, not a completed production migration. No commit, push, PR or release was performed. **Superseded by the Claude round below:** the manual advisor now uses the native session only in trusted workspaces with explicit `harmony.analysisEngine: "auto"`; the default TypeScript path still constructs the original `AnalysisSession`.

## Protect the inherited workspace

Repository: `corn12138/harmony-dev-tools`; branch `main`; HEAD `5ebee6df18ac8702dbc85c86445c6a8b4899c5a7`; package version `0.8.3`.

There were 102 modified/untracked files before this round. They include previous Harmony API, device/debug, manual upgrade-advisor, Cangjie test and Rust work. Do not reset, stash, switch the branch, or broadly stage these files. Limit any future commit to explicitly reviewed paths.

The complete before snapshot is:

`/var/folders/kp/tc1nvl1n5w98dhhsytld3ckc0000gn/T/harmony-search-before-utzomu5u`

- `manifest.json`: SHA-256 of all 102 inherited changed files.
- `tracked.patch`: inherited tracked changes.
- `tree/`: HEAD plus inherited files and the before Rust binary; its `node_modules` symlink points at this workspace.

`src/resource/resourceIndexer.ts` has been restored byte-for-byte to this snapshot. This preserves the previous round's incremental cache, duplicate precedence, forced full rebuild, failure retry and initialization/generation fixes. It must not be replaced with the clean Git HEAD version.

## Implemented in this round

### Project search

`src/project/fileTracker.ts` now issues one brace-union `workspace.findFiles` request using the exact former nine alternatives and the same exclusion pattern. Watchers, root boundaries, classification, deduplication, locale sorting, event invalidation and committed-revision waiting remain unchanged.

Resource searches remain the original three sequential queries. A standalone host experiment found unstable URI order within resource categories, including between repeated legacy queries. Avoid introducing another ordering change because duplicate resource keys use last-wins precedence. The concurrent-resource numbers in the evidence are exploratory and are **not the delivered implementation**.

Changed tests: `test/concurrentRebuilds.test.ts`, `test/indexingEvents.test.ts`; new `test/indexDiscovery.test.ts` checks the union scope, failed-search recovery and resource precedence.

### Rust candidate: static router-import evidence

Actual source profiling found that `src/upgrade/analyzer.ts` builds a complete TypeScript AST solely to find static `@ohos.router` imports. The original parser is retained unchanged as the fallback authority.

New Rust module: `native/harmony-core/src/router_imports.rs`.

- Optional protocol-v1 capability/method `analyzeRouterImports`.
- Input `{documents:[{id,content}]}`; output `{documents:[{id,occurrences:[{line,offset}],fallback?:true}]}`.
- Supports a strict prefix of ordinary static imports with complete comments, unescaped ASCII bindings and unescaped module literals.
- Ambiguous, escaped, non-ASCII binding, attribute, dynamic, import-equals, incomplete or late-import syntax falls back for the whole document with no partial occurrences.
- Remaining body containing raw `import` or any backslash also falls back. This is deliberately conservative, not a general ArkTS parser.
- UTF-16 offsets and TypeScript line counting, including CRLF/CR/LF/U+2028/U+2029; 5,000 documents, 50,000 occurrences and existing 8 MiB frames.

`src/analysis/nativeClient.ts` validates document correlation, optional capability support, occurrence ordering, exact source literals, line numbers and offsets. Older protocol-v1 cores keep serving existing methods; the new operation falls back. Existing resource/classification interfaces remain unchanged.

New adapter: `src/upgrade/nativeAnalysisSession.ts`. A manual scan owns a separate native process, lazily creates the original TS worker for unsupported files, retires a failed native process for that scan, honors native-access revocation, and releases both processes on cancellation. It has no UI entrypoint yet. Its `canUseNative` callback must eventually require both workspace trust and explicit `analysisEngine === 'auto'`.

New tests: `test/nativeUpgradeSession.test.ts`, `test/nativeImportsParity.test.ts`, `native/harmony-core/tests/router_imports.rs`. `scripts/test-native.cjs` includes the new real-binary tests. No new dependency was added.

## Evidence and acceptance boundary

Permanent evidence directory: `docs/performance/full-search-rust-2026-10-26/`.

### Real VS Code search

`vscode-search.json`: actual VS Code **1.143.1**, despite the executable directory being named `vscode-darwin-arm64-1.136.1`. The isolated no-op extension host ran 24 alternating pairs after three warmups, exited successfully and removed its temporary profile. Original project path, metadata and source/resource fingerprints were unchanged.

| Checkout | Nine-request P50 | Union P50 |
| --- | ---: | ---: |
| StarMotionIsland | 363.449 ms | 45.614 ms |
| VPN createProjects | 481.656 ms | 43.991 ms |
| VPN xingqu | 372.405 ms | 41.984 ms |

All normalized project-file sets matched. Temporary boundary fixtures cover root-only patterns, nested modules, hidden/Unicode paths, excluded directories and category precedence. These are awaited search-request timings, **not full production indexing or UI latency**. Total production discovery calls are now 4 rather than 12, but one API request does not prove one physical disk traversal.

New tools: `scripts/benchmark-search-host.cjs`, `test/e2e/searchBenchmark.ts`. The resource-concurrency comparison remains in this standalone research harness and is explicitly labelled as exploration.

### Rust correctness and timing

`router-parity.json`: release binary compared with the original TS AST over 3,978 generated syntax samples and 234 actual files (4,212 total), with zero accepted-result differences. Unsupported results contain no partial occurrences. Real coverage: 162/163 StarMotionIsland, 21/22 VPN small, 46/49 VPN larger; match counts 0/1/1. The five unsupported real files use TS fallback. The companion `router-parity.cjs` preserves the additional experiment; the smaller grammar matrix is checked into the normal native-integration test suite.

`upgrade-round-1.json`: production `scanFiles`, real filesystem reads and real TS-worker versus Rust-session calls, including fallback. No VS Code discovery or webview rendering is included. Per-file output is checked against the original AST; both sides normalize the two location fields before comparing, without reordering occurrences.

Round-one warm P50 TS/Rust: 218.582/102.306 ms, 30.113/16.117 ms and 100.956/60.708 ms for the three projects above. Cold P50 including fresh process startup: 1614.773/932.661 ms, 758.105/747.269 ms and 748.809/579.154 ms. Cold/tail variation is substantial; a second round reverses project order. Warm reuses one manual-scan session and must not be presented as the cost of clicking the panel again, which currently creates a fresh session.

The benchmark field `fallbackDocuments` counts all TS-path documents, including the primary TS mode; it is not a fallback rate in that mode. Source integrity in this benchmark uses UTF-8 decoded text hashes; the separate host-search report also checks raw source/resource content and metadata. Two VPN checkouts are variants of one application: these are two independent apps, not three.

### Verification completed before handoff preparation

- The earlier search-focused suite passed 65/65; the final serial-resource state is covered by the complete 1,112-test run below.
- Native client/session focused tests: 41/41.
- Rust tests: original 15 plus 7 new tests, 22 total, passed.
- Real bundled binary integration: 9/9 passed, including the original seven resource/classification checks and two import/worker checks.
- TS type check passed before final benchmark-harness edits.
- Final complete unit suite: 72 files passed, 1,112 tests passed; the nine native cases are intentionally skipped here and passed in the separate real-binary suite. Final TS type check, E2E TypeScript compilation, production build, Rust format check and git diff whitespace check passed.
- Final package listing contains the extension, worker and 524,656-byte macOS arm64 native binary, and excludes native source/cache, benchmarks, docs and host tests. Shared test fixtures are unchanged.
- Full functional host regression has NOT been rerun on this final build. Previous-round 86/86 per engine applies only to the previous build. The new real-host test is a search-only benchmark, not the full functional suite.

## Next actions for Claude

1. Read the final checkpoint section below, inspect `git status`, and preserve all inherited changes. Verify resourceIndexer still matches the round-start snapshot.
2. Complete any pending validation first. Run the full unit suite, TS/E2E type checks, Rust format/tests and a production build. Do not loosen assertions or timeouts.
3. Run the production-index benchmark before/after using `scripts/benchmark-project.cjs` and the saved baseline. Keep resource searches serial and phase observers off in scored runs. Validate result hashes and untouched original projects. Existing host search evidence proves the query optimization, not whole-index latency.
4. Assess both cold and warm import results from both rounds. If benefit is sufficient, integrate only this narrow adapter into the **manual** advisor scan for trusted workspaces with explicit `auto`; preserve the exact original `AnalysisSession` path under default TypeScript. Keep unsaved-buffer support, 1 MiB limits, progress, cancellation, stale-result invalidation, ignored rules and failures unchanged. Do not add automatic scans, popups, edits, diagnostics or focus changes.
5. Add panel-level tests proving default/off/untrusted modes never create native work, auto uses native only after explicit scan, and cancellation/configuration changes preserve the existing behavior. Update the setting description only after integration.
6. Rebuild and run both complete functional host modes sequentially using the cached executable below. Record the **runtime version**, activation evidence, Cangjie stress timing and fixture/profile cleanup. Do not run CPU-heavy benchmarks alongside these tests.
7. Update performance documentation and this handoff with evidence-bounded conclusions. Keep TypeScript default. Do not expand into ArkTS diagnostics, AST/LSP, device/debug or other modules without a separately measured hotspot and parity evidence.

Commands from the workspace:

```sh
pnpm exec vitest run --maxWorkers=1
pnpm exec tsc --noEmit
pnpm exec tsc -p tsconfig.e2e.json
pnpm build
pnpm test:native:integration
CARGO_TARGET_DIR=native/target cargo test --manifest-path native/harmony-core/Cargo.toml --offline --locked
cargo fmt --manifest-path native/harmony-core/Cargo.toml --check
```

Host executable:

`/Users/huangyuming/Desktop/createProjects/harmonyPlugins/.vscode-test/vscode-darwin-arm64-1.136.1/Visual Studio Code.app/Contents/MacOS/Code`

Run `node dist/test/e2e/runHostTest.js` with `HARMONY_TEST_VSCODE_EXECUTABLE` set to that path and `HARMONY_TEST_ANALYSIS_ENGINE=auto` or `typescript`. These full tests use isolated fixtures/profiles; original real projects are for read-only benchmarks only.

Real project paths:

- `/Users/huangyuming/Desktop/鸿蒙激励项目/StarMotionIsland`
- `/Users/huangyuming/Desktop/createProjects/HarmonyOS/vpn_demo/client`
- `/Users/huangyuming/Desktop/xingqu--/vpn_demo/client`

Benchmarks: `pnpm benchmark:upgrade --project <path> --iterations 12 --output /tmp/report.json`; `pnpm benchmark:search:host --baseline-root <snapshot>/tree --project <path> --iterations 24 --output /tmp/search.json`; repeated `--project` is supported. Production index comparison additionally accepts `--source-root` and `--extension-root` pointing at the before snapshot or final checkout.

Only macOS arm64 native execution is covered. Windows/Linux binaries, SDK/device/debug acceptance and a release/VSIX remain unverified and out of this checkpoint's completion claim.


## Final checkpoint

Development is frozen for handoff. No new advisor integration was added; TypeScript remains the default. All benchmark, build and test sessions started for this checkpoint have finished. There is no outstanding background process from these runs.

The second import benchmark finished successfully and is archived as `upgrade-round-2.json`; project order was reversed, source fingerprints stayed unchanged and per-file outputs still matched the TS oracle.

| Checkout | Round-two cold P50 TS / Rust | Round-two warm P50 TS / Rust |
| --- | ---: | ---: |
| StarMotionIsland | 2677.039 / 861.883 ms | 517.366 / 415.801 ms |
| VPN createProjects | 1121.861 / 652.979 ms | 301.437 / 229.275 ms |
| VPN xingqu | 1356.913 / 1103.891 ms | 277.729 / 147.595 ms |

The medians improve, but the second round has large system-load variation and some worse Rust tails: VPN-small warm P95 is 1724.040 ms versus TS 1290.219 ms; VPN-larger cold P95 is 2728.499 ms versus TS 2395.445 ms. This is promising evidence for the narrow candidate, not a stable universal speedup. Before enabling it from the panel, verify cold-scan and tail behavior under a controlled load and complete the panel/host compatibility checks.

Still pending, in priority order: full production-index before/after measurement on final serial-resource code; controlled import latency/tail confirmation; manual-only optional advisor integration and panel tests if its gate passes; both complete functional host regression modes; multi-platform native packaging/acceptance if requested. Do not silently promote any pending item to passed.

Final logs (temporary, not required for source reconstruction): `/tmp/harmony-search-final-unit.log`, `/tmp/harmony-search-final-types.log`, `/tmp/harmony-search-final-e2e-types.log`, `/tmp/harmony-search-final-build.log`, `/tmp/harmony-search-native-integration.log`, `/tmp/harmony-search-host-final-1.log`. Permanent numerical evidence and `checkpoint-manifest.json` are beside this report under `docs/performance/full-search-rust-2026-10-26/`. The manifest identifies this round's changed inherited files, new files and final hashes. The original round-start snapshot remains untouched.


## Claude round (2026-10-26, continued)

Still no commit, push, PR or release. HEAD unchanged (`5ebee6d`). No reset/stash/branch switch. `src/resource/resourceIndexer.ts` still matches the round-start snapshot byte-for-byte; every file in `checkpoint-manifest.json` still matches except `scripts/benchmark-upgrade.ts` (edited below). The working-tree status differs from the round start only by the new files listed here (inside already-untracked `scripts/`, `src/upgrade/`, `docs/performance/` plus two new `test/e2e` files).

### Changes

- `src/upgrade/panel.ts`: a manual scan constructs `NativeUpgradeAnalysisSession` only when `vscode.workspace.isTrusted && harmony.analysisEngine === 'auto'` at the moment the user clicks scan; otherwise the original `AnalysisSession` exactly as before. The same predicate is passed as `canUseNative`, so it is re-checked per document (switching back to `typescript` mid-scan retires the native process and finishes on the TS worker). Unsaved buffers, the 1 MiB limits, progress, cancellation, stale-result invalidation, ignore rules and failure messages are untouched. No new scans, popups, edits, diagnostics or focus changes. Diagnostics/LSP/device modules not touched.
- `package.json`: `harmony.analysisEngine` description now mentions the advisor's router-import scan (default still `typescript`); new script `benchmark:index:host`.
- `test/upgradePanel.test.ts`: +6 tests (default never constructs native; untrusted+auto stays TS; trusted+auto constructs native only after explicit scan; opt-in re-evaluated per document; cancel disposes native and drops the late result; edit invalidates a native result without rescanning). The 4 native-path tests fail against the original panel (mutation-checked); the 2 default/untrusted tests pass on both by design.
- `test/e2e/suite/upgradeAdvisorEngine.e2e.test.ts` (new host test): real packaged worker + bundled binary inside the extension host; per-document parity with the TS worker including escaped/late/incomplete imports and an unsaved untitled buffer; asserts Rust is used for supported documents only under auto and never under typescript; cancellation of a pending analysis.
- `scripts/benchmark-index-host.cjs` + `test/e2e/indexBenchmark.ts` (new): production `HarmonyProjectFileTracker` + `ResourceIndexer` bundled separately from the before snapshot and the final checkout, both engines, run in an isolated VS Code host with real `findFiles`/`fs` against the read-only real project. Cold = fresh engine/indexers (fresh native process), warm = second forced rebuild. Four configurations rotated per iteration; original project fingerprint (paths, metadata, content) checked before/after.
- `scripts/benchmark-upgrade.ts`: `--cold-iterations` (cold P95 was previously the max of 5), `firstResultMs` (startup + first read/IPC), load average in the report.

### Measured results (quiet machine, load ≈ 7–14 on 16 cores, VS Code 1.143.1, macOS arm64)

Full production index, cold P50 / P95 ms (`index-host-quiet-*.json`, 20 iterations):

| App | before TS | after TS | after Rust | after tracker phase |
| --- | ---: | ---: | ---: | ---: |
| StarMotionIsland | 214.3 / 274.7 | 82.5 / 119.1 | 79.3 / 102.0 | 31.3 (was 214.3) |
| VPN createProjects | 198.4 / 266.9 | 73.3 / 148.8 | 75.8 / 194.4 | 24.8 (was 198.4) |

The search union cuts whole-index latency ~2.6–2.7× at P50. The tracker is no longer the critical path; resource indexing (~75–80 ms, three serial searches) now is. The Rust indexing engine adds no meaningful gain on top (and a worse VPN P95), so nothing new is claimed for it.

Manual import scan, P50 / P95 ms (`upgrade-round-4-quiet.json`, 20 cold + 20 warm, real reads, TS fallback included, per-file results equal to the TS AST oracle, one result hash per project):

| App | cold TS | cold Rust | warm TS | warm Rust | time to first result cold TS / Rust |
| --- | ---: | ---: | ---: | ---: | ---: |
| StarMotionIsland (163 files, 1 fallback) | 593.3 / 649.8 | 423.8 / 476.5 | 115.4 / 135.6 | 61.0 / 68.7 | 345.5 / 7.9 |
| VPN createProjects (22 files, 1 fallback) | 413.0 / 419.2 | 365.3 / 369.0 | 20.8 / 26.3 | 10.7 / 13.3 | 341.1 / 8.0 |

Cold is the panel's real path (each click creates a fresh session). Rust is better at P50 and P95 in every cell. Most of Rust's remaining cold time is the lazily started TS worker (~340 ms) needed for the single fallback file in each app.

Earlier runs under heavy external load (load 80–420, swap ~90%, from unrelated vite builds) are archived as `*-loaded*.json`: same direction for full index (StarMotionIsland 2856→791 and 888→307 ms) and cold import P50/P95, but warm import was mixed (dominated by read time, identical code in both modes). Treat those only as stress observations.

### Verification on the final code

- Unit: 72 files passed / 2 skipped; 1,118 passed / 9 skipped (the 9 native cases pass in `test:native:integration`, 9/9).
- `tsc --noEmit`, `tsc -p tsconfig.e2e.json`, `pnpm build`, `cargo fmt --check`, Rust tests 22/22 (15 + 7), `git diff --check`: pass. Bundled binary hash unchanged (`5ee1197f…`).
- Full functional host regression on the final build, quiet machine, cached executable (runtime VS Code 1.143.1): `HARMONY_TEST_ANALYSIS_ENGINE=typescript` 88/88, then `auto` 88/88 (86 previous + 2 new advisor-engine tests), no timeout or assertion changed. Cangjie extreme stress: concurrent edits 2797/2594 ms, snippet bombardment 620/447 ms (TS/auto). Rapid edit, cancellation, unsaved-text and stale-cache tests pass in both. `test/fixtures` clean afterwards.
- A first host attempt under the heavy load failed (TS run SIGKILLed during extension-host exit; auto run 85/88 with three timeouts in rapid-edit/extreme-stress/checkEnvironment). The same build passed fully once the load cleared; these are recorded as environment failures, not fixed by relaxing anything.

### Findings and risks

- **Pre-existing nondeterminism (not introduced here):** when several resource files declare the same key (e.g. `entry/src/main` vs `entry/src/ohosTest`: VPN `app.color.start_window_background`, `app.media.icon`; StarMotionIsland `app.media.background|foreground|layered_image`), last-wins precedence follows VS Code `findFiles` URI order, which varies between runs. Both the before snapshot and the final code flip winners. The host index benchmark reports these keys per variant and requires all other entries to match exactly. Fixing it (deterministic ordering or main-over-test precedence) changes observable behaviour and needs a product decision; `ResourceIndexer` was deliberately left unchanged.
- The third checkout `~/Desktop/xingqu--/vpn_demo/client` disappeared during this round (not by these scripts, which write only to temp directories; the run that needed it failed at its first `access`). Quiet results therefore cover the two independent apps only.
- Only macOS arm64 native execution is verified; Windows/Linux binaries, VSIX packaging and SDK/device acceptance remain unverified.
- Possible next step: reducing resource indexing's three serial searches (requires preserving precedence/order semantics first). The ~340 ms TS-worker start for fallback documents was addressed in the follow-up below.

### Follow-up: body-escape fallback narrowed (same round)

Both remaining real-project fallbacks (`StarMotionIsland/entry/src/main/ets/hybrid/HybridSecurityPolicy.ets`, `vpn_demo/client/vpncore/src/main/ets/VpnInputValidator.ets`) were caused only by an ordinary backslash in the unparsed body (`split('\\')`, `/^\d+$/`), which forced a ~340 ms TS-worker start on every cold auto scan.

- `native/harmony-core/src/router_imports.rs`: the unparsed body now falls back on a raw `import` substring or a `\u` sequence, instead of any backslash. Rationale: identifiers/keywords can only contain Unicode escapes, and TypeScript does parse `import …` / `\u{69}mport …` as `ImportDeclaration` (verified), so those still fall back; other escapes (`\n`, `\\`, `\d`, `\x69`, `\"`, line continuation) cannot form or split a keyword token. Escapes inside the import prefix are still rejected by the strict grammar.
- Tests: Rust `uncertain_syntax_falls_back_without_partial_occurrences` gains `import`, `\u{69}mport` and `'中'` late-body cases; `'\n'` moved to the new `ordinary_body_escapes_do_not_force_fallback`, which asserts exact occurrences for `\n`, `\\`, `\d`, `\"`, `\x41` bodies. `test/nativeImportsParity.test.ts` grammar gains four escape bodies (exact TS equality for every accepted result). Rust 23/23 (15 + 8), real-binary integration 9/9.
- Extended parity harness `router-parity-escape.cjs` / `router-parity-escape.json`: 7,223 documents (generated grammar with 10 extra escape tails + both remaining apps), 0 accepted-result mismatches, no partial fallbacks; real files now 163/163 and 22/22 native (previously 162 and 21).
- Release binary rebuilt with `pnpm build:native`: `dist/native/darwin-arm64/harmony-core` SHA-256 `e651686c06478604a7ec44622c57a222031c44e5d359a8b897df6353be1b9010` (supersedes `5ee1197f…` in `checkpoint-manifest.json`; same size 524,656 bytes).

Import scan with the new binary, P50 / P95 ms (`upgrade-round-6-escape-binary.json`, load ≈ 18–30; round 5 at load ≈ 35–50 shows the same pattern):

| App | cold TS | cold Rust | warm TS | warm Rust |
| --- | ---: | ---: | ---: | ---: |
| StarMotionIsland | 700.5 / 762.7 | 127.2 / 155.7 | 191.6 / 698.4 | 106.3 / 213.7 |
| VPN createProjects | 584.0 / 704.0 | 79.8 / 160.8 | 88.2 / 180.9 | 59.0 / 133.3 |

Cold auto scans no longer construct the TS worker for these apps (0 fallback documents); per-file results still equal the TS oracle with one result hash per project.

Re-verified after the binary change: unit 1,118 passed / 9 skipped; `tsc --noEmit`, E2E compile, build, `cargo fmt --check`; full host regression on the cached executable, `typescript` 88/88 then `auto` 88/88 (load ≈ 60–120 at the time, no timeouts changed; Cangjie concurrent edits 4564/4003 ms, bombardment 863/849 ms); `test/fixtures` clean.

Remaining risk specific to this change: the body is still not tokenized, so correctness rests on the "no raw `import`, no `\u`" invariant; any future ArkTS syntax that can introduce a top-level import without the literal keyword text would need a new fallback trigger. The parity grammar should be extended alongside any further relaxation.
