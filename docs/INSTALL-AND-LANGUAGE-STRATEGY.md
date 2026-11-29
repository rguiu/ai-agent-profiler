# Install strategy (issue #41)

> Status: 2026-11-29. Decision: **publish npm first; no Go migration now.**
> Related: [#41](https://github.com/rguiu/ai-agent-profiler/issues/41).

## 1. Root cause

`npm install -g ai-agent-profiler` returns 404 because the package was never
published. `npm view ai-agent-profiler` still returns 404. The reporter is on Linux +
Node 26.8.2; `better-sqlite3@12.11.1` declares Node 20–26 support, so publish is the
likely complete fix, but Node 26 must be tested.

## 2. Release status

Done locally:

- `typecheck`, `lint`, `test` (544 tests / 47 files), `build` — green.
- `npm publish --dry-run` — green: **184 kB, 180 files, 679 kB unpacked**.
- Packed tarball installed in a clean prefix; `aap --version`, `help`, `install`,
  `doctor` all work.
- `aap install` creates `~/.aap/data` as `700` and `config.toml` as `600`.

Blocking: **no npm auth** (`npm whoami` → `ENEEDAUTH`). Run:

```bash
npm login
npm publish --access public
```

Then verify and close #41:

```bash
npm view ai-agent-profiler version
npx ai-agent-profiler@0.1.0 --version
```

Flip the README install section to npm-first after publish.

## 3. Publish checklist

Pre-flight:

- [ ] `npm whoami` works; `npm view ai-agent-profiler` still 404.
- [ ] `package.json`: name/version/bin/repository/homepage/bugs/publishConfig.
- [ ] `dist/cli/aap.js` has shebang + executable bit.
- [ ] Tarball contains `dist/`, `web/`, `config.example.toml`; no tests/maps.
- [ ] `aap --version` works without a config.
- [ ] `aap doctor` works without loading the native SQLite module.

Publish:

```bash
npm run build
npm pack --dry-run
npm publish --access public
```

Clean-install matrix (required before closing #41):

| OS          | Node               | Check                                                       |
| ----------- | ------------------ | ----------------------------------------------------------- |
| Linux       | 20, 22, 24, **26** | `npm i -g ai-agent-profiler && aap --version && aap doctor` |
| macOS       | 22, 24, 26         | same                                                        |
| Windows WSL | 22, 24             | same                                                        |

Node 26 was not tested locally (Docker daemon unavailable).

## 4. Remove the native-install cliff

`src/store/store.ts` imports `better-sqlite3` at module load. If it fails, even
`aap --version`/`doctor` can fail before diagnosis.

1. Lazy-load storage only for commands that need it; keep `--version`, `help`,
   `doctor` independent.
2. `aap doctor` reports SQLite backend/load error/Node ABI/fix.
3. Pick a backend:
   - keep `better-sqlite3`, pin/test prebuilds for Node 20–26 (smallest change);
   - add `node:sqlite` on Node 22+ behind `AAP_SQLITE=node`, automatic fallback;
   - or drop Node 20 and require Node 22+.
4. No `postinstall` compilation.

Tarball smoke test:

```bash
npm pack
docker run --rm -v "$PWD/ai-agent-profiler-*.tgz:/tmp/aap.tgz" node:26 \
  sh -lc 'npm i -g /tmp/aap.tgz && aap --version && aap doctor'
```

## 5. Release automation and alternatives

- CI: Node 20/22/24/26 on Linux/macOS, tarball install, publish on tag with
  `--provenance` and OIDC/trusted publishing.
- Tag release, GitHub Release, changelog; rollback via `npm deprecate`.
- Later channels, only after npm works: standalone binary, Homebrew tap, Docker,
  GitHub Action.
- Windows: WSL-only until there is demand.

## 6. “Alternative as a Go library?”

A Go embedding package (`profiler.New`, `Handler`, `Store`, `ParseTrace`, MCP) does
**not** solve #41: it helps Go developers, not npm users. No demonstrated demand.
Do not build it now.

A Go **rewrite** would solve install (single binary), but it is a 23k-line rewrite.

## 7. Go vs Node/Rust

**If rewrite effort were zero, Go would be the better default** for this app. The
reason is distribution/operations, not speed.

What improves:

| Area                 | Expected gain                                                     |
| -------------------- | ----------------------------------------------------------------- |
| Install              | **Large:** one static binary, no Node/npm/native ABI, no node-gyp |
| Cross-platform       | **Large:** `GOOS/GOARCH`, Windows no longer special               |
| Ops reliability      | **Moderate:** one process, context cancellation, simpler shutdown |
| Startup/memory       | **Small–moderate:** lower baseline RSS/startup                    |
| Supply chain         | **Moderate:** fewer runtime deps, no install scripts              |
| Raw proxy throughput | **Small:** I/O-bound; single-user traffic doesn't stress Node     |

What does **not** improve:

- SQLite: `better-sqlite3` is C and fast; pure-Go `modernc` can be slower.
- Parsing: JSON/SSE/zstd is comparable.
- Analysis quality: unchanged.
- Dev velocity: TypeScript is faster to iterate.
- Reach: `npx` is the easiest trial path for the target user.

**Go or Rust?** Go fits this program better (HTTP proxy, CLI, simple concurrency,
pure-Go SQLite, easy cross-compile). Rust only if extreme throughput/safety becomes the
constraint. Not justified here.

**Verdict:** do not migrate while npm publish is a one-day fix. Revisit only if clean
installs keep failing, a stand-alone binary is required, or a concrete Go consumer
appears. If a rewrite happens, build the app (Go core + embedded static UI), not a
library.

## 8. Next steps

1. `npm login && npm publish --access public`.
2. Verify on Linux/Node 26; update #41.
3. Lazy-load SQLite; make `doctor` diagnose native failures.
4. Add `node:sqlite` fallback or pin/test `better-sqlite3` for Node 20–26.
5. CI matrix + tarball smoke + provenance publish.
6. Add `aap demo` and exit receipt.
7. Standalone binary/Homebrew only after npm works.
8. Revisit Go/Rust at the decision gate; default remains “not yet”.

## 9. Reply to #41 (draft)

> The 404 is expected: `ai-agent-profiler` has not been published to npm yet — the
> README was ahead of the release.
>
> Until it is published, install from source:
>
> ```bash
> git clone https://github.com/rguiu/ai-agent-profiler.git
> cd ai-agent-profiler
> npm install && npm run build && npm link
> aap install
> aap --version
> ```
>
> I’ll update this issue when `npm install -g ai-agent-profiler` works.
