# DA Translation Core

The core library for DA localization (MSM and translation). It reads and validates relationship config, resolves the tree, computes page status, and hosts translation connectors in a sandboxed iframe.

This release (C1) has config, tree, status, the backend layer, and the browser connector host. Plan, execute, and jobs are not built yet: those methods exist and return `{ ok: false, error: { code: 'not-implemented' } }`.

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

Not built yet (return `not-implemented`): `plan`, `execute`, `needsAction`, `jobs.*`, `config.detectLegacy`, `config.migrate`.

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
