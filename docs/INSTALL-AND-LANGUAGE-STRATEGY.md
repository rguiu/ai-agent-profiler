# Install strategy and Go/Rust evaluation

> Scope: issue [#41](https://github.com/rguiu/ai-agent-profiler/issues/41) —
> `npm install -g ai-agent-profiler` returns 404 — plus the question: would a Go
> library, or a Go/Rust rewrite, make more sense?
>
> Status: plan, 2026-11-29.

---

## 1. Why #41 happens

The package was never published. `npm view ai-agent-profiler` returns 404 because
there is no package by that name on the registry, not because the user's Node/npm is
broken. The README previously advertised the npm command before the first release.

Two independent problems need solving:

1. **Distribution:** publish the package and verify a clean install.
2. **Install robustness:** a native dependency (`better-sqlite3`) and a Node version
   matrix can still turn a successful publish into a failed install.

The issue reporter is on **Linux + Node v26.8.2**. `better-sqlite3@12.11.1` declares
support for Node 20–26, so this is likely publish-only, but it must be tested on a
clean Node 26 container before closing the issue.

---

## 2. What “install” should mean

Support these paths, in order:

| Path              | Command                                                   | Who it is for                     |
| ----------------- | --------------------------------------------------------- | --------------------------------- |
| npm global        | `npm install -g ai-agent-profiler`                        | default user                      |
| npx               | `npx ai-agent-profiler --version` / `... demo`            | try before install                |
| source            | `git clone … && npm install && npm run build && npm link` | contributors / current workaround |
| standalone binary | `curl -fsSL …/install.sh \| sh`                           | users without Node, later         |
| Homebrew          | `brew install rguiu/tap/aap`                              | macOS users, after binaries       |
| Docker            | `docker run ghcr.io/rguiu/aap`                            | CI and remote benchmarks          |
| GitHub Action     | `aap check --baseline --current`                          | teams                             |

The immediate goal is the first two. Everything below that is follow-up distribution.

---

## 3. P0 — publish and verify (1–2 days)

### 3.1 Pre-flight

```bash
npm whoami
npm view ai-agent-profiler          # 404 = name still available; publish soon
npm run build
npm pack --dry-run                  # inspect contents and size
node dist/cli/aap.js --version
node dist/cli/aap.js help
```

Checklist:

- [ ] `package.json`: `name`, `version`, `bin.aap`, `repository`, `homepage`, `bugs`,
      `publishConfig.access = "public"`, `prepublishOnly = "npm run build"`.
- [ ] `dist/cli/aap.js` is executable and has the shebang.
- [ ] `config.example.toml`, `web/`, and `dist/` are in the tarball.
- [ ] No tests, source maps, or local configs in the tarball. Current tarball is
      ~180 files / ~679 KB; consider excluding `dist/**/*.d.ts` to get under ~100 files.
- [ ] `README` install section matches reality (source first until publish).
- [ ] `aap --version` works without a config file.
- [ ] `aap --version` works without `better-sqlite3` loaded (see §4).

### 3.2 Publish

For the first publish, from a logged-in shell with 2FA:

```bash
npm publish --access public
```

Then verify:

```bash
npm view ai-agent-profiler version
npm view ai-agent-profiler dist.tarball
npx ai-agent-profiler@0.1.0 --version
```

Prefer `npm publish --provenance` from GitHub Actions after the first manual publish;
provenance ties the tarball to a public repo/commit. Do not add `postinstall`
compilation.

### 3.3 Clean-install matrix (required before closing #41)

Use disposable containers/CI:

| OS          | Node           | Command                                                     |
| ----------- | -------------- | ----------------------------------------------------------- |
| Ubuntu      | 20, 22, 24, 26 | `npm i -g ai-agent-profiler && aap --version && aap doctor` |
| macOS       | 22, 24, 26     | same                                                        |
| Windows WSL | 22, 24         | same                                                        |

Also test the issue’s exact case: **Linux + Node 26.8.2**.

If `better-sqlite3` has no prebuild for a Node ABI, npm falls back to `node-gyp`
(Python + compiler). That must not be the first-run experience.

---

## 4. P1 — remove the native-install cliff

`src/store/store.ts` imports `better-sqlite3` at module load. That means a failed
native module can break `aap --version`, `aap help`, and `aap doctor` before the user
can diagnose anything.

### 4.1 Make the store lazy, and make doctor useful

- Load the SQLite backend only in commands that need storage (`serve`, `parse`,
  `sessions`, `health`, `advise`, `usage`, `pricing check`, MCP).
- `aap --version`, `aap help`, and `aap doctor` must work with a broken/missing
  native module.
- `aap doctor` reports: SQLite backend, load error, Node ABI, data-dir permissions,
  and the exact fix.

### 4.2 Choose a SQLite backend strategy

Options, best first:

1. **Keep `better-sqlite3`, but pin a version with Node 20–26 prebuilds and test it
   in CI.** Smallest change; no schema rewrite.
2. **Add a `node:sqlite` backend on Node 22+** behind `AAP_SQLITE=node`, and use it as
   an automatic fallback if `better-sqlite3` fails to load. `node:sqlite` is built into
   current Node, so install needs no compiler and no native package. The store API is
   small enough to adapt (`DatabaseSync`).
3. **Drop Node 20 and require Node 22+.** Node 20 is out of maintenance in 2026; this
   also gives zstd and `node:sqlite`. Decide explicitly, then update `engines`.

Do not add a `postinstall` build step. It is the fastest way to fail on a clean machine.

### 4.3 Tarball runtime check

Add a publish smoke job that installs from the packed tarball, not the workspace:

```bash
npm pack
docker run --rm -v "$PWD/ai-agent-profiler-*.tgz:/tmp/aap.tgz" node:26 \
  sh -lc 'npm i -g /tmp/aap.tgz && aap --version && aap doctor'
```

---

## 5. P1 — release engineering

- GitHub Actions: test on Node 20/22/24/26 (Linux/macOS), `npm pack --dry-run`,
  install from tarball, then publish on tag with `--provenance` and OIDC.
- Use npm trusted publishing (no long-lived token in the repo).
- Add a release checklist: version bump, changelog, tag, publish, smoke test,
  GitHub Release, update README/issue.
- Keep MIT and the current package name.
- Rollback: `npm deprecate ai-agent-profiler@0.1.0 "…"`; npm does not allow reusing a
  version, so publish a patch.

---

## 6. P2 — alternative install channels

| Channel             | Why                              | Dependency                                                                                                   |
| ------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Standalone binaries | no Node, single file, easy trust | SQLite must be embedded; `better-sqlite3` complicates Node SEA/Bun; `node:sqlite` or a Go/Rust rewrite helps |
| Homebrew tap        | macOS default                    | binaries first                                                                                               |
| Docker image        | CI, remote benchmarks            | no local proxy convenience                                                                                   |
| GitHub Action       | team/CI wedge                    | `aap check` already exists                                                                                   |
| WSL-only Windows    | avoid native Windows packaging   | document explicitly                                                                                          |

A Go or Rust rewrite is the cleanest route to a single static binary, but it is a
much larger decision than fixing the npm publish.

---

## 7. “Alternative as a Go library?” — clarify the ask

There are two different ideas:

### 7.1 A Go library for embedding the profiler

A Go package such as:

```go
p, _ := profiler.New(profiler.Config{DataDir: "~/.aap/data"})
http.ListenAndServe(":8080", p.Handler())
```

It would expose:

- `Handler` / `ReverseProxy` for capture;
- `Store` (SQLite) and `ParseTrace`;
- `SessionHealth`, `Advice`, `Compare` (pure analysis);
- an MCP server;
- a static dashboard.

**Does this solve #41?** No. It helps Go developers who want to embed profiling in
their own agent/runtime. It does not help a user who only has npm. It is a second
surface to maintain and has no demonstrated demand.

**Verdict:** do not build it now. If a Go agent/runtime wants the data, they can read
the raw NDJSON/SQLite format or use the MCP server. Revisit only with a concrete
consumer.

### 7.2 A Go rewrite (single binary)

This _does_ solve install: `aap` becomes one static binary with no Node, no npm, and
no native module. But it is a rewrite, not a library.

---

## 8. Go vs Rust — decision analysis

Current codebase: TypeScript/Node, ~23k lines, 47 test files, proxy + SQLite + static
UI + MCP + analysis + benchmarks.

| Axis                  | Stay TypeScript                                                       | Go rewrite                            | Rust rewrite                    |
| --------------------- | --------------------------------------------------------------------- | ------------------------------------- | ------------------------------- |
| Install               | npm + native module risk; fixed by publish + `node:sqlite`/lazy store | one static binary; easiest install    | one static binary; easy install |
| HTTP/SSE proxy        | good                                                                  | excellent (`net/http`, `httputil`)    | excellent (hyper/axum)          |
| SQLite                | `better-sqlite3` native or `node:sqlite`                              | `modernc.org/sqlite` (pure Go) or cgo | `rusqlite` (bundled SQLite)     |
| zstd/gzip/SSE parsing | good (Node zlib)                                                      | good (klauspost/compress)             | good                            |
| MCP server            | official TS SDK                                                       | official Go SDK                       | Rust SDK exists, less mature    |
| Dashboard             | static JS, unchanged                                                  | static JS, unchanged                  | static JS, unchanged            |
| Dev velocity          | fastest for this codebase                                             | medium                                | slowest                         |
| Runtime footprint     | Node + native module                                                  | small single binary                   | small single binary             |
| Concurrency           | fine                                                                  | strong, simple                        | strong, more complex async      |
| Safety                | good                                                                  | memory-safe                           | memory-safe + stricter          |
| Rewrite risk          | none                                                                  | 2–4 months part-time; fidelity/tests  | 3–6 months; higher              |
| Maintenance           | one codebase                                                          | one codebase                          | one codebase                    |

### Recommendation

**Do not migrate now.**

1. Publish the npm package. That closes #41 and is a one-day fix.
2. Remove the native-install cliff: lazy store, `node:sqlite` fallback or a tested
   `better-sqlite3` pin, and a real `aap doctor`.
3. Ship a standalone binary later (Node SEA/Bun, or Go if the rewrite is justified).
4. Revisit Go/Rust only if one of these is true:
   - clean installs still fail at a meaningful rate after the fixes;
   - a single binary is required by users who do not have Node;
   - the proxy/analysis needs throughput or concurrency that Node cannot meet;
   - a team wants to maintain a Go/Rust codebase.

If a rewrite is chosen, **Go is the better fit**: HTTP proxy/CLI/ops tooling, simple
concurrency, static binary, pure-Go SQLite, and a good MCP SDK. Rust is technically
stronger on safety/performance but slower to build and not justified by a local
profiler’s workload.

Do not split the runtime (Go proxy + TS analysis) unless there is a hard requirement;
two runtimes defeat the single-binary benefit.

---

## 9. Decision gates

| Gate              | Pass condition                                                               | Action                             |
| ----------------- | ---------------------------------------------------------------------------- | ---------------------------------- |
| Publish           | `npx ai-agent-profiler --version` works on clean Node 26                     | close #41; watch install failures  |
| Native cliff      | `aap doctor` works without SQLite; Node 26 install succeeds without compiler | no rewrite                         |
| Standalone demand | users without Node / Homebrew requests                                       | Node SEA/Bun binary first          |
| Rewrite demand    | repeated install/runtime failures or a concrete Go embedder                  | evaluate a Go rewrite with a spike |

---

## 10. Reply to #41 (draft)

> Thanks for the report. The 404 is expected: `ai-agent-profiler` has not been
> published to npm yet — the README was ahead of the first release.
>
> Until the package is published, install from source:
>
> ```bash
> git clone https://github.com/rguiu/ai-agent-profiler.git
> cd ai-agent-profiler
> npm install
> npm run build
> npm link
> aap install
> aap --version
> ```
>
> I’m tracking the publish + clean Node 26 install verification here. I’ll update this
> issue when `npm install -g ai-agent-profiler` works.

Replace “tracking here” with the publish PR/issue number when it exists.

---

## 11. One-page execution order

1. `npm publish --access public` (after pre-flight).
2. Verify on Linux/Node 26 and macOS; update #41.
3. Lazy-load SQLite; make `aap doctor` explain native-module failures.
4. Add `node:sqlite` fallback or pin/test `better-sqlite3` for Node 20–26.
5. CI: matrix + tarball smoke + provenance publish.
6. Add `aap demo` and the exit receipt (first-run adoption).
7. Standalone binary/Homebrew only after npm works.
8. Revisit Go/Rust at the decision gate; default answer remains “not yet”.

---

## 12. Appendix — if rewrite effort were zero, Go or Node?

**Yes: if the rewrite cost were truly zero, Go would be the better default for this
app.** The decisive factor is not runtime speed; it is distribution and operations.

Why Go wins when effort is free:

- **Install:** one static binary. No Node version matrix, no npm, no native
  `better-sqlite3` ABI/prebuild problem. `brew`, `curl | sh`, or `go install`.
- **Operations:** one process, fast startup, low memory, trivial cross-compilation,
  easy daemon/CLI behavior, simpler `aap doctor` surface.
- **Shape of the program:** a local HTTP/SSE proxy + CLI is Go’s home turf
  (`net/http`, `httputil`, `context`, goroutines).
- **Dashboard:** embed the existing static JS/CSS with `embed.FS`; no Node at runtime.
- **Storage:** `modernc.org/sqlite` (pure Go, no cgo) or `mattn/go-sqlite3` (cgo,
  optional). Pure Go removes the native-install cliff entirely.
- **MCP:** an official Go SDK exists; the server is simple stdio JSON-RPC.
- **Portability:** Windows native/WSL stops being a special case.
- **Maintenance:** fewer runtime/install failure modes, one toolchain, one binary.

What Node/TypeScript still wins on, even with a free rewrite:

- **npm/npx reach:** the target user already has Node; `npx ai-agent-profiler` is the
  lowest-friction trial path. A Go binary needs Homebrew/curl/`go install`.
- **Existing code and velocity:** 23k lines, 47 test files, and the current analysis
  rules already work. Rewriting is only “free” in the hypothetical.
- **MCP/TS ecosystem:** the TypeScript MCP SDK and JSON tooling are more mature.
- **Shared types:** the UI is vanilla JS today, but a TS/React dashboard would share
  types more naturally.

Those are mostly transition costs. If effort is zero, they do not outweigh the install
and ops benefits.

**Runtime performance is not the reason to switch.** A local profiler is I/O-bound
(streaming bytes, SQLite writes); Node and Go are both fine. Choose Go for distribution,
not for benchmarks.

**Go or Rust?** If a rewrite happens, Go fits this program better: HTTP proxy, CLI,
concurrency, simple deployment, pure-Go SQLite, fast iteration. Rust is the stronger
answer only if extreme throughput/safety becomes the constraint, which is unlikely for a
local profiler.

**Caveat:** “zero effort” usually means zero implementation effort, not zero maintenance.
The real question is whether the install/ops savings exceed the cost of losing the
current TS code and npm reach. They probably do _eventually_, but not while publishing
an npm package is a one-day fix.

So: **if effort were free, build the core in Go with the dashboard embedded as static
assets, ship one binary, and keep the data formats/MCP contract stable. Do not build a
Go library instead; build the app.**

---

## 13. What exactly would be better: speed or reliability?

**Reliability and distribution, not raw speed.** The local profiler is I/O-bound
(streaming bytes, SQLite writes, JSON/SSE parsing); both Node and Go are fast enough.
Go would win on the failure modes around installing and running the tool.

### Expected wins

| Area                    | Expected improvement | Why                                                                                                                                              |
| ----------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Install                 | **Large**            | One static binary. No Node version matrix, no npm 404, no `better-sqlite3` ABI/prebuild/node-gyp, no postinstall scripts.                        |
| Cross-platform          | **Large**            | `GOOS/GOARCH` cross-compiles; no per-OS native module builds. Windows stops being a special case.                                                |
| Operational reliability | **Moderate**         | One process, one toolchain, explicit `context` cancellation/timeouts, no event-loop/native-module interactions, easier signal/shutdown handling. |
| Startup                 | **Small–moderate**   | Go binary starts in tens of ms; Node pays runtime startup. Nice for a CLI, not the main reason.                                                  |
| Memory                  | **Moderate**         | Lower baseline RSS; matters when the proxy runs all day.                                                                                         |
| Proxy concurrency       | **Moderate**         | Goroutines make many concurrent streams/backpressure simpler. Your single-user workload rarely stresses this.                                    |
| Supply chain            | **Moderate**         | Fewer runtime dependencies and no npm lifecycle scripts. Still has Go modules, so not zero.                                                      |
| Debuggability           | **Mixed**            | `pprof`, race detector, single binary; but a smaller ecosystem for some JSON/SSE edge cases and less familiar to JS contributors.                |

### Where Go is not automatically better

- **SQLite speed:** `better-sqlite3` is C and very fast. Pure-Go `modernc.org/sqlite`
  is convenient (no cgo) but can be slower. A Go rewrite could be _slower_ on heavy
  parsing/indexing unless it uses cgo SQLite.
- **Parsing speed:** JSON/SSE/zstd parsing is comparable; this is not a CPU-bound app.
- **Dev velocity:** TypeScript is faster for iterating on the analysis rules and the
  static dashboard. Go is stricter and more verbose.
- **npm/npx reach:** `npx ai-agent-profiler` is the lowest-friction trial path for the
  target user. A Go binary needs Homebrew/curl/`go install`.
- **Native failures:** Node’s problem here is packaging/`better-sqlite3`, not Node
  itself. A `node:sqlite` fallback + lazy store removes most of that advantage.

### The real ranking

1. **Install/release reliability** — biggest Go win.
2. **Cross-platform operations** — second.
3. **Startup/memory** — real but secondary.
4. **Raw throughput** — not a reason; the workload is I/O-bound.
5. **Algorithmic correctness / analysis quality** — unchanged by language.

So the honest answer: **Go would make the tool easier and more predictable to ship and
run. It would not make the AI profiling materially smarter or the model calls faster.**
If the npm install can be fixed with a lazy store and `node:sqlite`, that captures most
of the reliability win for a fraction of the cost.

---

## 14. Decision and release status (2026-11-29)

**Decision: publish on npm first; no Go migration now.**

Preflight completed locally:

- `npm view ai-agent-profiler` → 404, so the name is still available.
- `npm run typecheck`, `npm run lint`, `npm test` (544 tests / 47 files), `npm run build` — green.
- `npm publish --dry-run` — green; tarball is **184 kB / 180 files / 679 kB unpacked**.
- Installed the packed tarball into a clean temp prefix:
  - `aap --version` → `0.1.0`
  - `aap help` works
  - `aap install` creates `~/.aap/config.toml` and `~/.aap/data/`
  - `aap doctor` reports the index and permissions correctly
- `aap doctor` now shows the new data dir as mode `700`; config is `600`.

Still blocking the actual publish:

- **No npm authentication on this machine** (`npm whoami` → `ENEEDAUTH`).

Exact publish command:

```bash
cd /path/to/ai-agent-profiler
npm login
npm publish --access public
```

Verify immediately:

```bash
npm view ai-agent-profiler version
npx ai-agent-profiler@0.1.0 --version
```

Then update #41 and flip the README install section to npm-first. Node 26 was not
tested locally (Docker daemon unavailable); `better-sqlite3@12.11.1` declares support
for Node 20–26, so verify it in a clean Node 26 environment before closing #41.
