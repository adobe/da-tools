# DA Translation Core

The core library for DA localization (MSM and translation). It reads and validates relationship config, resolves the tree, computes page status, and hosts translation connectors in a sandboxed iframe.

It has config, tree, status, the backend layer, the browser connector host, and the plan, execute, and job engine for translate. Copy, suspend, resume, and publish actions are not built yet: `plan` returns `not-implemented` for them.

It runs in the browser. Everything that does I/O is injected, so it also runs in Node and tests.

## Install

```bash
npm install @adobe/da-translation-core
```

## Create the core

```javascript
import * as Y from 'yjs';
import { aem2doc, doc2aem } from '@adobe/da-parser';
import DaMerge from '@adobe/da-merge';
import { createCore, fetchFromToken } from '@adobe/da-translation-core';

const canonicalize = (html) => {
  const ydoc = new Y.Doc();
  aem2doc(html, ydoc);
  return doc2aem(ydoc);
};

const merge = new DaMerge({
  DOMParser, Node, document, canonicalize,
});

const core = createCore({
  org: 'my-org',
  fetch: fetchFromToken(token, { gateway: 'https://gateway.example.com' }),
  merge,
  canonicalize,
  connectors,
  gateway: 'https://gateway.example.com',
});
```

| Option | Required | Meaning |
|---|---|---|
| `org` | yes | The org. |
| `fetch` | yes | An authenticated `fetch` for the current user. Core never sees the token. |
| `merge` | yes | A `DaMerge` instance. Core uses its `parse` and `getBlockHashes`. |
| `canonicalize` | yes | `html => html`: the editor's canonical form. Can also be `parser.canonicalize`. Hashes are taken over canonical HTML. |
| `parser` | no | `{ parse, serialize, canonicalize }`. Kept for the job engine. |
| `connectors` | no | A connector host (below). Needed for `translation.testConnection`, and to check `secret-missing`. |
| `gateway` | no | Gateway base URL, for `translation.credentialHealth`. |
| `api` | no | Replaces the backend layer: `{ backend(site), listSites() }`. |
| `origins` | no | `{ daAdmin, hlxAdmin, aemApi }` overrides. |
| `hlx6` | no | `async site => boolean`, replaces the Helix 5/6 ping. |
| `jobs` | no | `{ find({ site, path }) }`: the in-flight job for a page. Until the job engine exists, this is how a page shows `translating`. |
| `allowlist` | yes | An array of org names, or `'*'`. Without it, `createCore` throws. `plan`, `execute`, and `jobs.advance` refuse other orgs with `org-not-allowed`. |
| `user` | no | A user id or name. Stored as `createdBy` and in leases. Without it, every advancing client counts as the creator. |
| `sleep` | no | `ms => Promise`. Used for the 3x backoff on backend and connector errors. |
| `clock`, `log` | no | For tests and observability. |

`fetchFromToken(token, { gateway, origins })` adds the IMS token to DA admin, AEM admin (Helix 5 and 6), and the gateway origin. Pass `gateway` so core and the connector host can call the gateway. It sends the token nowhere else. `fetchFromSdk(actions)` wraps `actions.daFetch`.

## API

Every method is async and returns `{ ok: true, ... }` or `{ ok: false, error: { code, message, details? } }`. None throws for expected failures. Codes are in `CODES`.

| Method | Returns |
|---|---|
| `config.read(site)` | `{ rows, locations, issues, etag, meta, exists }` |
| `config.validate(site, rows)` | `{ locations, issues }`, no write |
| `config.write(site, rows, { etag })` | `{ etag, issues }`. `If-Match` with the ETag as read; `config-conflict` if it changed; `config-invalid` on any error issue; `no-config-write` without write access |
| `translation.read(site)` | The effective translation config: `{ scope, configSite, tables, etags, issues }` |
| `translation.write({ site }, tables, { etag })` | `{ etag }`. `tables` is `{ use: 'site' }` or the tables |
| `translation.credentialHealth({ site })` | `{ health }` from the gateway |
| `translation.testConnection(site, connector)` | `{ languages }`, calling `languages()` through the host |
| `tree(site?)` | `{ locations, relationships, issues, partial }` |
| `location(site, path)` | `{ location }` or `{ location: null }` |
| `targets(site, path)` | `{ targets }`: the target locations of the location containing the path |
| `status(site, path)` | `{ ok: true, ...PageStatus }` |
| `statusMany(locationId, { paths?, folder?, refresh })` | `{ items, stale, done }`. Cache first. `refresh` is `'none'`, `'stale'` (default), or `'all'`. `done` resolves when the background refresh ends |
| `onStatus(cb)` | Subscribes to background refresh results `{ locationId, items }`. Returns an unsubscribe function |
| `diffSummary(site, path)` | `{ summary }` from da-merge |
| `clearCache()` | Drops the session caches |

Not built yet (return `not-implemented`): `config.migrate`.

### Plans and jobs

| Method | Returns |
|---|---|
| `config.detectLegacy(site)` | `{ legacy, sources, activeProjects, blockers, migrated }`. Detects `/.da/translate.json` (`loc-site`), active old projects, the migration marker, and write access. Org-level old config and old MSM sites are not detected. |
| `plan(intent)` | `{ ok: true, plan }`. The intent is `{ action: 'translate', pages: [{ site, path }] \| { site, folder, recursive: true }, targets?, cascade?, conflictBehavior?, submitOptions?: { [connector]: {} }, title? }`. `plan` holds `{ id, createdAt, createdBy, intent, fingerprint, items, snapshot, summary, confirm }`. It fails with `org-not-allowed`, `legacy-config-not-migrated` (details: `{ site }`, for a site with the old loc config and no migration marker), or `not-implemented`. |
| `execute(plan, { confirm?, onProgress?, budgetMs? })` | `{ ok: true, groupId, jobs: Job[], notStarted: [site] }`. `jobs` are the full job records (data model §7) as they stand after the first run. A ref is `{ site: job.site, jobId: job.jobId }`. It fails with `stale-plan` (the plan was edited, or a config changed since planning) and `needs-confirmation` (the plan has destructive items and `confirm` is not true). |
| `jobs.get(ref)` | `{ ok: true, job, etag }` |
| `jobs.list(site, { active?, archived? })` | `{ ok: true, jobs: JobSummary[] }`. A summary is `{ ref, site, jobId, groupId, parent, title, action, state, createdAt, createdBy, archivedAt, counts }`, where `counts` is the item count per state. `archived` defaults to false: archived jobs are listed only when true. |
| `jobs.advance(ref, { budgetMs?, confirmDestructive?: [{ key, targetEtag }] })` | `{ ok: true, job, etag, leased? }`. `leased: true` means another client holds a live lease: `job` is read-only state. A finished job is returned as it is. Fails with `no-loc-write` without write access to `.da/loc/`. |
| `jobs.retry(ref, { items? })`, `jobs.cancel(ref)`, `jobs.archive(ref, flag)`, `jobs.resolveSubmission(ref, index, 'resubmit' \| 'abandon')` | `{ ok: true, job, etag }` |
| `needsAction({ site?, location? })` | `{ ok: true, asOf, groups: [{ id, count, byLocation }] }`. Group ids: `needsUpdate`, `needsReview`, `notCopied`, `waitingOnVendor`, `failedOrBlocked`, `notPublished`, `config`. |

The flow: `plan`, show it, `execute(plan)`, then `jobs.advance(ref)` on each job until `job.state` is `done`, `done-with-issues`, or `cancelled`. `running`, `paused`, and `waiting` are active. Nothing advances by itself.

Choices to know:
- A translate job needs two kinds of advance. The first call submits to the vendor. Later calls poll the vendor, fetch finished languages, and apply them.
- The page writes are conditional (`If-Match` or `If-None-Match: *`). A `412` re-plans the item once, then it is `stale-plan`.
- A destructive item (an `overwrite` over local edits) runs only if it was confirmed for the live target ETag. `execute(plan, { confirm: true })` stores `{ key, targetEtag }` for each destructive item in the job record (`job.confirmed`). That confirmation holds at apply time while the live target ETag still matches. Otherwise the item waits with `needs-confirmation`, and `jobs.advance` accepts `confirmDestructive`. `execute` derives the need to confirm from the items, not from `plan.confirm`.
- Every apply re-checks the item against the live page: a suspended target is skipped, and a target that got worse than planned (for example a `create` item whose page now exists) is `stale-plan`.
- A rate-limited, unauthenticated, or unavailable connector holds the items back (`retryAt` on the item) and stops further submits in that advance. A vendor error, 5xx, or timeout on submit is ambiguous: the entry stays `pending` and is reconciled, never resubmitted blindly. Transient reconcile errors leave it `pending`; it becomes `uncertain` only when the connector has no `reconcile`. A permanent reconcile error also leaves the entry `pending`, and puts the reason on its items (`failed` or `blocked`). Copy and translate never carry the source page's `msm-suspended` row into a target. `jobs.retry` also accepts items blocked with `connector-disabled`, `connector-not-allowed`, `secret-invalid`, `scope-invalid`, `translation-config-unreadable`, or `translation-config-invalid`. `jobs.retry` never resubmits a `pending` or `uncertain` entry: a `pending` one is reconciled first. Each advance first resumes items left `running` by a client that died. A target that changed since planning and already records the source revision is marked `done` or `needs-review` without a second write. An `overwrite` of a target with local edits is destructive at write time, even when the page is current with its source: without a confirmation for the live ETag, the item waits with `needs-confirmation`. An item gets at most 3 submit attempts, then fails with `vendor-error`. A vendor `retryAfter` is capped at 1 hour. Pages are submitted together only when they need the same target languages.
- `vendor-sign-in-required`, `secret-missing`, `secret-key-retired`, and `job-in-flight` block items but keep the job active (`waiting`). Each advance re-checks them, and `jobs.retry` accepts them.
- Extensions to the data-model records: `item.retryAt`, `item.submitAttempts`, `item.vendorFailed`, `job.confirmed`, `connectorJobs[].ids`, and `followUps[].reasons`.
- Cascaded children of a translate item are planned as `copy` or `translate` items by their own relationship. Cascades into another site become follow-up jobs, created by whoever advances the parent job.
- The lease lasts 2 minutes. Before every connector call, the client renews it when less than the call timeout plus 30 s is left.
- Do-not-translate: `dnt-content-rules`, placeholder tokens (`{{key}}`), `code`, and the metadata block are marked `translate="no"` before submit and restored from the returned HTML. `dnt-sheet-rules`, `custom-doc-rules`, icons, alt text, and link rewriting are not applied yet.
- `html` items only. Asset and external items, and context files, are not sent.

### Status and the index

`status` reads the target page and its source page, hashes canonical HTML with da-merge, and compares with the baseline (`rolloutbase` for copy, `translatesource` for translate). It then writes the page's entry to the location's index (`/.da/loc/index{path}/index.json`) with `If-Match`, merging with other writers. A user without write there still gets status; the write is skipped. `statusMany` shows cached entries first, and re-checks only pages whose `last-modified` changed.

If the user cannot read the source, source-side facts are redacted: `sync: 'unknown'`, `source: null`, reason `source-not-readable`.

## Backends

`createApi({ org, fetch })` picks a backend per site with `admin.hlx.page/ping/{org}/{site}` (the `x-api-upgrade-available` header means Helix 6). Helix 5 uses `admin.da.live` and `admin.hlx.page`. Helix 6 uses `api.aem.live/{org}/sites/{site}/...`. Both return the same shapes. On Helix 5 the ETag is the quoted MD5 of the body when the server sends none.

## Connector host

The host runs each connector in a sandboxed iframe: `sandbox="allow-scripts"`, an opaque origin, `srcdoc`, and a CSP of `default-src 'none'; script-src 'sha256-<bootstrap>' <connector folder>`. The entry loads with `<script type="module" integrity>` set to the pinned hash. The iframe talks to the host over a `MessageChannel`. Its only way out is `host.message`: `egress` (forwarded to the gateway's `POST /egress`), `upload`, and `log`. Anything else gets `unsupported-message`.

```javascript
import { createConnectorHost, createBrowserRuntime } from '@adobe/da-translation-core';

const connectors = createConnectorHost({
  org: 'my-org',
  gateway: 'https://gateway.example.com',
  fetch: fetchFromToken(token, { gateway: 'https://gateway.example.com' }),
  runtime: createBrowserRuntime({ document }),
});

const answer = await connectors.call({
  connector: 'sample',
  method: 'languages',
  input: { options: { project: 'demo' } },
  scope: { site: 'my-site', locations: ['/de'] },
});
```

`call` returns `{ ok: true, result, warnings, gatewayErrors }` or `{ ok: false, error, warnings, gatewayErrors }`. `gatewayErrors` lists every gateway refusal during the call as `{ code, status, message, retryAfter?, outcome }`, where `outcome` is `outcomeFor(code)` (`{ state, reason }`), whatever the connector returned. The scope is set by the caller, never by the connector. Manifests come from `GET {gateway}/connectors`. Each connector runs with the version and integrity from its manifest.

| Option | Default | Meaning |
|---|---|---|
| `org`, `gateway`, `fetch`, `runtime` | required | |
| `devBaseUrl` | none | Dev only. Loads entries from `{base}/{id}/{version}/{entry}` instead of jsDelivr, and the CSP allows `{base}/{id}/{version}/`. The integrity check is unchanged. A base with `{id}`, `{version}`, `{entry}` is used as a template. For the dev gateway, use `{gateway}/dev/connectors`. Never set it in production. |
| `timeoutMs` | 30000 | Per-call timeout. A timeout kills the iframe; the next call builds a new one. Each egress carries the time left as `deadlineMs`. |
| `manifestTtlMs` | 60000 | How long manifests are cached. |
| `vendorSessions` | none | `id => token`, for `user-session` connectors. A call can also pass `vendorSession`. |
| `rawFetch` | `globalThis.fetch` | Unauthenticated fetch for `upload` to `signedUrlHosts`. |
| `clock`, `log` | | |

`connectors.manifests(force?)` returns `{ connectors }`. `connectors.dispose()` removes every iframe. `outcomeFor(code)` maps gateway error codes to job item states.

The runtime-specific code is in `src/host/browser-runtime.js`. A worker host passes its own `runtime` with `createSandbox({ manifest, url, folder, integrity })` returning `{ call({ method, input, onMessage }), kill() }`.

Sandbox limits: tested in Chromium only. See the spec for the remaining paths CSP does not cover.

## Bundle

```bash
npm run build -w @adobe/da-translation-core
```

Writes one self-contained ESM file, `da-translation-core/dist/da-translation-core.js`, with da-merge included. It does not include da-parser, yjs, or prosemirror: the caller wires those into `merge` and `canonicalize`.

## Tests

```bash
npm test
```

Runs the unit tests in Node (mocha) and in Chromium (web-test-runner). The iframe host tests in `test/browser` run only in the browser, against the sample connector bundle in `test/fixtures/sample`.
