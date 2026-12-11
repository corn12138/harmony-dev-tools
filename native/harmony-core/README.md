# Harmony analysis core

This process performs bounded, pure computation for the TypeScript extension. It does not read workspace files, traverse directories, invoke tools, or access the network. VS Code filesystem access, URI ownership, watchers, cancellation, publication of results, and fallback behavior remain in the extension.

## Build and test

From the repository root:

```sh
CARGO_TARGET_DIR=native/target cargo test --manifest-path native/harmony-core/Cargo.toml --offline --locked
cargo fmt --manifest-path native/harmony-core/Cargo.toml --check
```

`Cargo.lock` fixes dependency versions. The extension's native build script packages a release binary for the extension host platform under `dist/native/<platform>-<arch>/harmony-core` (`harmony-core.exe` on Windows).

For diagnostic stage timings, build the separate profiling executable:

```sh
CARGO_TARGET_DIR=native/target cargo build --manifest-path native/harmony-core/Cargo.toml --example profile --release --offline --locked
native/target/release/examples/profile 40 < /tmp/harmony-requests.jsonl
```

Input contains bounded `classifyFiles` or `parseResources` protocol requests, one per line. The optional argument sets measured iterations (1–1000, default 30), after five warmups. Output reports outer request decoding, request handling, response encoding and byte counts without source contents. These in-process measurements exclude startup, pipes, Node validation and filesystem access; use the extension benchmarks for complete calls. The profiler is not packaged with the extension and does not change the production protocol.

## Protocol version 1

Input and output are UTF-8 JSON lines, terminated with a newline. Standard output contains responses only. A client verifies `hello` before sending computational requests.

```json
{"protocol":1,"id":1,"method":"hello","params":{}}
{"protocol":1,"id":1,"result":{"name":"harmony-core","version":"0.1.0","capabilities":["classifyFiles","parseResources","analyzeRouterImports"],"maxRequestBytes":8388608}}
```

Request IDs must be nonnegative JavaScript safe integers. All methods require object parameters. Successful responses contain `result`; failures contain `error: {code,message}`. Invalid JSON, an uncorrelatable envelope, an oversized frame, or a partial final frame terminates the stream with a nonzero exit status. Messages on standard error never include source contents.

### classifyFiles

Parameters: `{rootPath:string, paths:string[]}`.

Result: `{files:Array<{path:string, kind:string, module?:string}>}`.

Paths use the existing TypeScript classifier's slash normalization, case sensitivity, relative-root boundary and generated-directory exclusions. The result retains input order and duplicates. The extension applies its existing Map last-write policy, locale-dependent sorting, and count/module summary.

### parseResources

Parameters: `{documents:Array<{id:string, type:string, content:string}>}`.

Result: `{documents:Array<{id:string, entries:Array<{key:string, type:string, name:string, value?:unknown}>, fallback?:true}>}`.

Document order and IDs, including duplicates, are preserved. Resource keys are `app.<type>.<name>`. A missing or null resource array produces no entries. A missing entry value remains absent. Repeated resource names are returned in source order for the extension to resolve.

The parser preserves object member insertion order and uses round-trip floating-point parsing. Inputs outside the supported equivalence boundary return `fallback:true` and an empty entry list for that document. These include non-object roots, malformed or unusually deep JSON, lone surrogates, non-array resource collections, non-object entries, non-string names and numbers outside the JavaScript safe integer magnitude. The TypeScript implementation then determines the original behavior, including partial indexing before an irregular later entry throws. Fallback does not assert that the input is invalid.

### analyzeRouterImports (optional capability)

Parameters: `{documents:Array<{id:string, content:string}>}`.

Result: `{documents:Array<{id:string, occurrences:Array<{line:number, offset:number}>, fallback?:true}>}`.

This operation recognizes static `@ohos.router` imports in a strict file-prefix grammar. It preserves document order, duplicate IDs and import occurrence order. Offsets count UTF-16 code units and point to the module literal's opening quote; lines are one-based, treating CRLF as one line break and also recognizing CR, LF, U+2028 and U+2029.

The supported prefix contains whitespace, complete comments, and ordinary static imports with unescaped ASCII binding names and unescaped quoted module specifiers. Once the prefix ends, any raw `import` substring or backslash in the remaining body requires whole-document fallback. Escaped literals, non-ASCII bindings, import attributes, dynamic imports, import-equals declarations and uncertain or incomplete syntax also return `fallback:true` with an empty occurrence list. The original TypeScript AST analyzer remains the authority for these documents; this operation is not a general ArkTS parser.

The client checks the optional capability before sending this method, so an older protocol-v1 binary can still serve resource and file operations. Import documents are limited to 5,000 and occurrences to 50,000 in total; errors never truncate successful results. The adapter preserves the original TypeScript worker for unsupported documents and retires a failed native process for the rest of that scan.

## Limits and lifecycle

- Each request and response, including its newline, is at most 8 MiB.
- A classification request contains at most 50,000 paths.
- A resource request contains at most 5,000 documents and 50,000 entries in total; a single document cannot exceed the entry limit.
- Limit violations return `limit_exceeded`; an expanded response exceeding the frame size returns `response_too_large`. Results are never silently truncated.
- `invalid_params`, `protocol_mismatch`, and `method_not_found` are correlated errors; a subsequent valid request can still be served.
- Requests execute sequentially. The TypeScript client enforces timeouts, retires a failed process, rejects pending work, and decides whether to fall back. A stale index generation must never publish a late response.

The core does not implement ArkTS type checking, syntax analysis, or diagnostic rules. Those capabilities remain with the existing TypeScript implementation.
