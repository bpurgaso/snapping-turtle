# Supply-chain checks

Dependencies are attack surface (CLAUDE.md conventions; PLAN.md §12
"Operational"). Three checks run in CI on every push and pull request; none
of them can be skipped by a code path, only by a reviewed exception recorded
in the repo.

## 1. `pnpm audit --audit-level=high`

Fails the `checks` job on any HIGH or CRITICAL advisory in the lockfile,
development dependencies included (they run on developer machines and in the
image build). Two ways to clear a finding, in order of preference:

1. **Fix the graph.** Bump the dependency, or for a transitive one add a
   `pnpm.overrides` entry in the root `package.json`. Removing an optional
   subtree that we never exercise is also a fix — `"canvas": "-"` drops
   jsdom's optional `canvas` binding (and with it `node-pre-gyp` → an old
   `tar`), which nothing in this repo uses. Since 2026-12-21 `"jsdom": "-"`
   drops the whole of Fabric's other optional dependency the same way: jsdom
   20 exists only for Fabric's Node entry point, which nothing here imports
   (the editor is a browser bundle), and it carried `parse5` 7 and `ws`.
   The same day's `cheerio>parse5*` overrides move the HTML parser under
   `addons-linter` (web-ext's release lint, over our own built files) to the
   patched 8.x line for CVE-2026-133245 — cheerio 1.2.0 still ranges `^7`;
   drop the three lines when a cheerio release ranges `^8.1.1` itself.
2. **Ignore with a reason.** `pnpm.auditConfig.ignoreCves` in the root
   `package.json`, and a row in the table below. Only when the vulnerable
   code path is provably unreachable here.

| CVE                                   | Package        | Why it is ignored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Revisit                                                                                                                                                  |
| ------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CVE-2026-27013 (GHSA-hfvx-25r5-qc3w)  | fabric 6.9.1   | Stored XSS through `loadFromJSON()` → `toSVG()`. The editor never deserialises Fabric JSON (documents are our own validated schema, PLAN §9) and never calls `toSVG()`; rule 5 forbids `innerHTML` in `web/`, and CSP has no `unsafe-inline`.                                                                                                                                                                                                                                                                                                                                                                            | Fabric 7 upgrade — a major with renderer-parity implications (PLAN §10), scheduled deliberately, not by Dependabot (`.github/dependabot.yml` ignores it) |
| CVE-2026-44311 (GHSA-w22m-hvvm-xmwx)  | fabric 6.9.1   | Same export path, `Gradient` colour stops; the editor uses no gradients.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Same as above                                                                                                                                            |
| CVE-2026-145165 (GHSA-42h4-gpjh-8xhf) | domutils 3.2.2 | CPU exhaustion in `removeSubsets()` on deeply nested or wide documents. Denial of service only, and the only documents that reach it are our own: domutils is under `web-ext` → `addons-linter` → `cheerio`, which `build:release` runs over `extension/dist/firefox` — two template-built HTML files of a few hundred bytes. Nothing in `server/`, `web/` or the shipped extension carries it. The fix exists only on the 4.x line, and overriding to it is not a fix: with `domutils` 4.1.2 forced under cheerio 1.2.0 the release lint crashes (`adapter.isTag is not a function` in css-select 5; tried 2027-01-01). | A cheerio release that ranges `domutils` ≥ 4.1.0, or an addons-linter/web-ext release that carries one — then remove both lines                          |
| CVE-2026-145164 (GHSA-67qx-9g9r-35qr) | domutils 3.2.2 | Memory/CPU amplification in `getFeed()` on nested feed items. Same path and same inputs as above, and feed parsing is not reached at all: only htmlparser2's `parseFeed()` calls it, and neither cheerio nor addons-linter calls that.                                                                                                                                                                                                                                                                                                                                                                                   | Same as above                                                                                                                                            |

Cleared exceptions are removed from the table, not kept: CVE-2026-85393 (node-forge, recorded 2026-10-03) left it on 2026-10-29 when the lockfile moved node-forge to 1.4.2 inside adbkit's existing `^1.3.1` range — upstream fixed it in 1.4.1 (2026-10-27), with no web-ext change needed. The same kind of lift cleared the six HIGH node-forge advisories of late December 2026 (fixed in 1.4.6 and 1.5.0) on 2027-01-01: the lockfile moved node-forge 1.4.5 → 1.7.0, still inside adbkit's range, and no exception was ever recorded.

Below-threshold advisories are reported but do not fail the build; at the
time of writing the only one is esbuild 0.18 inside `drizzle-kit`'s bundled
loader (development-server CORS, never run here).

## 2. Trivy image scans

The `docker` job builds the app, backup and Caddy images and scans each with
Trivy (`--severity HIGH,CRITICAL --ignore-unfixed --exit-code 1`, OS packages
and application dependencies). Findings without an upstream fix are
reported, not fatal — there is nothing to do about them but watch. Findings
_with_ a fix fail the build, because the fix is almost always mechanical:

- the Dockerfiles run `apt-get upgrade` / `apk upgrade` at build time, so a
  rebuild picks up base-OS fixes without waiting for a new base tag. That
  only holds if the layer actually runs: every image's final stage is named
  `runtime` and `ci.yml` lists it in `no-cache-filters`, so the GitHub
  Actions build cache never serves the upgrade layer (a cached layer froze
  curl and util-linux at their pre-fix versions and kept main red from
  2026-09-06 until the filter was added). Locally, `docker compose build
--no-cache` is the equivalent;
- the app runtime image drops npm/corepack/yarn (never used at runtime), the
  backup image drops `gosu` — both were pure CVE surface;
- Go-binary findings (Caddy) mean bumping the Caddy tag and digest (both `FROM` lines) in
  `deploy/Dockerfile.caddy` to the next patch release. When no Caddy release
  carries the fixed module yet, the xcaddy `--replace` lines in that
  Dockerfile pin the one module forward (x/net, and klauspost/compress
  since 2026-12-21 on Caddy 2.11.9, which retired the go-jose/v4 line), each
  with the CVE and the drop condition in its comment; a Caddy bump that
  carries the fix removes the line.

Exceptions go in `deploy/.trivyignore`, one CVE per line with a dated reason
and a revisit condition. It is empty at the time of writing.

Run the same scan locally (no install needed):

```sh
docker compose -f deploy/docker-compose.yml build
for i in app backup caddy; do
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
    aquasec/trivy:0.66.0 image --scanners vuln --severity HIGH,CRITICAL \
    --ignore-unfixed --ignorefile /dev/null "snapping-turtle/$i:local"
done
```

## 3. Dependabot

`.github/dependabot.yml`: weekly grouped PRs for npm (dev-tooling
minor/patch in one group, runtime minor/patch in another; majors arrive on
their own), GitHub Actions, the Dockerfiles' base images, the compose
images, and the Linux client's Cargo crates (minor/patch grouped). Every PR
runs the full CI contract. Major upgrades of Fabric.js,
sharp, argon2 and Fastify are excluded from automation — each is a deliberate
change with its own verification (renderer parity, native binaries, the HTTP
surface).

## Pins

- Caddy is built from an exact patch release with the rate-limit plugin
  pinned to a commit and the DNS-01 provider (`caddy-dns/cloudflare`)
  pinned to a tag (`deploy/Dockerfile.caddy`): the TLS terminator holds the
  zone API token and is the most exposed piece; neither module may float.
  The scanned image is that xcaddy build.
- Every action in `ci.yml` is pinned to a tag; Dependabot proposes bumps.
- k6 and Trivy run as containers at exact versions; neither is an npm
  dependency.
