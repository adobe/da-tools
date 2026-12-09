# Merge Engine

The merge engine for DA copies (loc and MSM). It compares a source page with a target page and returns the page to save. Where an author must decide, the page holds diff markup that the editor shows as a review.

It does not read or write DA. The caller reads the pages, calls the engine, and saves the result.

## Install

```bash
npm install @adobe/da-merge
```

## Create an engine

Pass in a context (the DOM) and an adapter (the parser) once, when you create the engine.

- **context:** `{ DOMParser, Node, document }`, the DOM the engine runs in: the browser's globals, or [linkedom](https://github.com/WebReflection/linkedom) in a worker or Node.js.
- **adapter:** the engine's parser. `{ canonicalize }` is enough to copy pages. Add `{ aem2doc, doc2aem }` to also resolve reviews (see below).
- **canonicalize:** turns page HTML into the form the editor saves. Pages are compared in this form, so an unedited page never shows false local edits. It must return the content in `main > div` sections, as da-parser does. Use [`@adobe/da-parser`](../da-parser), the same version the editors run.

```javascript
import * as Y from 'yjs';
import { aem2doc, doc2aem } from '@adobe/da-parser';
import MergeEngine from '@adobe/da-merge';

const canonicalize = (html) => {
  const ydoc = new Y.Doc();
  aem2doc(html, ydoc);
  return doc2aem(ydoc);
};

// Browser
const merge = new MergeEngine({ DOMParser, Node, document }, { canonicalize });

// Worker or Node.js
import { parseHTML } from 'linkedom';
const dom = parseHTML('<!DOCTYPE html><html><body></body></html>');
const workerMerge = new MergeEngine(
  { DOMParser: dom.DOMParser, Node: dom.Node, document: dom.document },
  { canonicalize },
);
```

The adapter converts between page HTML and a ProseMirror document: `aem2doc(html) → { state, metadata }` and `doc2aem(doc, metadata) → html`. Resolving a review needs them to hash and serialize units the way the editor saves them. `createParserAdapter` builds both, and `canonicalize`, from da-parser. Without `canonicalize`, the engine canonicalizes with `doc2aem(aem2doc(html))`.

```javascript
import * as Y from 'yjs';
import { EditorState } from 'prosemirror-state';
import * as parser from '@adobe/da-parser';
import MergeEngine, { createParserAdapter } from '@adobe/da-merge';

const adapter = createParserAdapter({ parser, Y, EditorState });
const merge = new MergeEngine({ DOMParser, Node, document }, adapter);
```

## Copy a page

```javascript
const { html, baseline, report } = await merge.applyCopy({
  source,         // source page HTML
  target,         // target page HTML, or null when it doesn't exist
  path,           // target path, for example /org/site/page.html
  site, config,
  sourceVersion,  // id of the saved source version, see Base content
});
if (html) await save(path, html);
```

`source` and `path` are required. Everything else is optional:

| Option | Default | Meaning |
|---|---|---|
| `target` | `null` | The target page. `null` when it doesn't exist. |
| `behavior` | `'smart-overwrite'` | `'smart-overwrite'`, `'merge'`, `'overwrite'`, or `'create-only'` |
| `site`, `config` | none | The target site and its translation config. They make links to equivalent hostnames hash the same. |
| `equivalentSites` | `[]` | More site names whose links count as the target site's |
| `recordBaseline` | `false` | The site is opted in: `merge`, `overwrite`, and `create-only` also write the sync state. Without it, they remove it. `smart-overwrite` always writes it. |
| `sourcePath` | none | The source path, to detect a copy from a snapshot |
| `sourceVersion` | `''` | Opaque id of the saved source version. Records written by this copy reference it. See [Base content](#base-content). |
| `loadVersionHtml` | `null` | `async (id) => string \| null`: loads a saved source version, for the base content of new cards. See [Base content](#base-content). |
| `conflictPolicy` | `'keep-local'` | `smart-overwrite`: what to do when the source and the page changed the same unit. `'keep-local'` keeps the page without markers where it can (see [Conflict policy](#conflict-policy)). `'review'` marks a card for every conflict. |
| `keptPolicy` | `'skip'` | `smart-overwrite` with `conflictPolicy: 'review'`: what to do when upstream changes a unit kept against upstream. `'skip'` keeps the page and reports it. `'mark'` marks a card. Ignored with `'keep-local'`. |
| `legacyMetadata` | `false` | Also write the legacy `rolloutbase` row wherever the sync state is written, so apps that only know it can still use the page. See [Dual mode](#dual-mode). |
| `maxUnits` | `MAX_UNITS` (2000) | `smart-overwrite`: above this many units on one side, it falls back to `merge` |
| `labels` | `{}` | `{ local, upstream }`: review tab labels |
| `normalizeImages` | none | Connector hook `(sourceDoc, targetDoc)` |

`html` is the full page to save, or `null` when there is nothing to save.

| Behavior | Result |
|---|---|
| `create-only` | Writes the source when the target is missing. Otherwise `skipped`, even when the target is empty. |
| `overwrite` | Writes the source. Local edits are lost. |
| `merge` | Marks every difference for review (2-way). Decisions stored in the sync state are not offered again. |
| `smart-overwrite` | Merges the source and the target against the sync state (3-way, see [Sync state](#sync-state)). It applies changes made on one side only. Conflicts follow `conflictPolicy`: by default the page wins without markers, and only the conflicts where that may be wrong are marked. Open groups stay, and an upstream change in a group's region refreshes it. In a list with open items, the other items are merged one by one. |

`baseline` is the `syncstate` value the page holds after the copy, or `null`.

`report` holds:

| Field | Meaning |
|---|---|
| `outcome` | `written`, `unchanged`, `skipped`, `needs-review`, or `incomplete` |
| `reason` | The fallback reason, or `null` |
| `counts` | `applied` (upstream units applied), `localUnits` (units only the page has), `skipped` (upstream changes the page kept with `'keep-local'`), `keptLocal`, `needsReview` (open groups), `unmarkable` |
| `keptLocal` | `smart-overwrite` with `'review'`: conflicts kept against upstream and skipped. Each is `{ records, upstream }`: the records of the range and the upstream unit hashes now. Always empty with `'keep-local'`. |
| `unmarkable` | `smart-overwrite`: conflicts the engine can't mark, as `{ records, upstream }` |
| `groups` | The open groups: `{ id, reason, sides, kinds }` |
| `removedUpstream` | Source deletions of units the page edited. With `'keep-local'`, only those kept without markers (counted in `skipped` too). |
| `reordered` | Upstream reordered units the page keeps in the old order. Reported once per reorder. |
| `contentChanged` | `html` changes the page content, not only its metadata |
| `legacyHashes` | Stored hashes remapped to the current ones: hashes recorded before canonicalizing, and before whitespace inside `<pre>` counted |
| `baselineContent` | `n/a`, `embedded`, `missing`, or `failed`: whether new cards got their `<da-diff-base>` |

`outcome` is `incomplete` with `conflictPolicy: 'review'` when `keptLocal` or `unmarkable` has entries and no group is open. The page may have been saved, but upstream changes are still pending on it. Don't treat it as fully rolled out, for example before a publish. With `'keep-local'`, a page with `unmarkable` entries is `needs-review` instead, and skipped changes don't change the outcome: they are done.

`outcome` is `needs-review` whenever the page has open groups after the copy, even when `html` is `null`. Use `html === null` to tell that nothing was written. `counts.needsReview` counts the open groups on the page to save, or on the target when `html` is `null`. `contentChanged` is `true` when `html` changes the page content, not only its metadata.

Before it compares, the engine checks that canonicalizing keeps each page's content. It compares the text, the distinct `da-metadata` values of each key (a repeated key counts every value, so a duplicate the parser drops is a loss), and the number of `img`, `video`, and `a[href]` elements, outside `header` and `footer`. If they differ, `applyCopy` and `markInSync` throw an error with `code` `canonicalize-loss` (`CANONICALIZE_LOSS`), and nothing is written. The error's `side` names the page: `source` or `target`. A version from `loadVersionHtml` that fails this check, or that the parser can't read, never throws: the cards get no base content, and `report.baselineContent` is `failed`. Opening and saving the page in the editor makes it canonical.

Stored `acceptedhashes` and `rejectedhashes` that an earlier editor wrote before whitespace inside `<pre>` counted are remapped to the current hash when exactly one current unit (block, block group, or top-level list item) has that old hash. If the old hash fits current units with different new hashes (for example two `<pre>` blocks that differ only in whitespace), it is left alone, so the unit is offered for review again rather than a wrong block being accepted or dropped. Stored `rolloutbase` hashes are remapped only when they were recorded before canonicalizing: the merge hashes already included `<pre>` text. `syncstate` records are never remapped.

Metadata keys are read without regard to case. When the engine rewrites the `da-metadata` rows, each existing row keeps its key as written (for example `rejectedHashes`). Rows the engine adds use its own spelling (`syncstate`, `rolloutorder`, `diff-label-local`, `diff-label-upstream`). Rows whose keys differ only by case are merged into the first one, with their values joined by commas.

`merge` writes the source into a missing target, and into an empty one without records, as `overwrite` does. `merge` and `smart-overwrite` merge an empty target that has records: the author removed the content on purpose.

`smart-overwrite` falls back to a merge with a reason: `no-baseline` (no sync state yet) or `page-too-large` (more than `maxUnits` units on one side).

## Sync state

The target's `da-metadata` row `syncstate` records, for each unit, what upstream had and what the page had when they last agreed or an author decided. A unit is a top-level child of a `main > div` section, a section break, or a `block-group-start` … `block-group-end` run. A whole list is one unit.

```
syncstate = 1|<path>|<version ids>|<records>|<pending>[|<rolloutbase hash>]
version ids = id0,id1,…                     index 0 is the default; '' is unknown
records     = rec;rec;…                     in page order
rec         = <base>[:<memo>][@<n>] | #<group id>
pending     = <group id>=<span>><proposal hashes>[><before>/<after>][@<n>];…
```

| Part | Meaning |
|---|---|
| `base` | The upstream unit's hash, or `-` for a unit only the page has |
| `memo` | The page's unit hash, or `-` for a decided deletion. Left out when it equals `base`. |
| `@<n>` | The upstream version the record came from, an index into the version table. Left out for index 0. |
| `#<group id>` | An open card's placeholder. Its old records (`span`) and the upstream proposal live in `pending` under the same id. |
| `rolloutbase hash` | Written in [dual mode](#dual-mode) only: the hash of the `rolloutbase` value written with the state. |
| `<before>/<after>` | The context of a pending entry: the hashes of the page's units between its cards and the nearest anchor on each side, as the last rollout that wrote the entry saw them. A rollout keeps the previous context when the units on a side don't match the unmatched records there one to one. Left out when both lists are empty. |

Hashes are 12 hex characters, from canonical units with links normalized for `site` and `config`. A state stored for another path is ignored, as for a copied page. A value the engine can't read counts as no state.

A copy that writes the state with a `sourceVersion` points every record whose base the current upstream still has, in the records and in pending spans, at that version: the current version holds the same unit. A pending entry's proposal moves too when the current upstream has all of it. Records whose base upstream no longer has (a unit kept against upstream that upstream changed again, a decided deletion of a changed unit, a unit an open card changes) keep their version. Only version references move; hashes stay. So the version table usually holds one id. A copy that writes nothing doesn't rewrite the state just to move them, and without a `sourceVersion` the references stay as they are.

### Dual mode

With `legacyMetadata: true`, every write of a `syncstate` (`applyCopy`, `markInSync`) also writes `rolloutbase` as da-nx's smart overwrite before the sync state did, so its smart overwrite and the editors that predate the sync state can keep using the page:

- `rolloutbase` is `<path>|<upstream unit hashes>`: the source's units, in the order da-nx kept as its base (an upstream reorder the page keeps stays in the old order). `rolloutorder` is written and removed as before. `acceptedhashes` is kept. `rejectedhashes` is pruned as usual: a converted hash is a decided deletion whose unit `rolloutbase` holds, so da-nx keeps it deleted.
- The sync state stores the hash of that `rolloutbase` value.

On every read, with or without the option, a sync state that stores a hash counts only while the page's `rolloutbase` has the same value. When an app that knows only `rolloutbase` wrote the page since, the value differs (or the row is gone), and the sync state counts as absent: the page migrates from `rolloutbase` and the review hashes as a page without a sync state (see [Migration](#migration)), and its next write replaces the sync state. A sync state without a hash is read as before. Without the option, a write removes `rolloutbase` as before.

da-nx's smart overwrite and merge keep rows they don't know, so a `syncstate` stays on a page they write next to the new `rolloutbase`. Its overwrite, and its smart overwrite into a missing or emptied page, write the source's rows, so the `syncstate` goes. Its markInSync counts a page with `rolloutbase` as in sync and writes nothing. Either way the hash check covers it.

### Merge model

The base hashes of the records are the common ancestor. The engine diffs base → upstream and base → page, both aligned by order (LCS), and merges the hunks (diff3):

| Hunk | Result | Records |
|---|---|---|
| Upstream only | Applied | (u, u) with the new version |
| Page only | Kept | Unchanged |
| Both, same result | Kept | (u, u) |
| Both, different, `'keep-local'` rows 1–3 (see [Conflict policy](#conflict-policy)) | Page kept, counted `skipped` | Upstream's units now, paired with the page's |
| Both, different, kept against upstream | `'keep-local'`: as rows 1–3. `'review'`: `keptPolicy` | `'review'`: unchanged |
| Both, different, otherwise | A card | Placeholder; the old records go to `pending` |
| Both, can't be marked | Page kept, reported `unmarkable` | Unchanged |

A conflict is **kept against upstream** when every record upstream changed has memo ≠ base (an author decided against an earlier upstream change), and the page still has the memo content for the range. `skip` keeps the page, leaves the records, and lists the range in `report.keptLocal` on every rollout until someone acts. `mark` marks a card with reason `previously-kept-local`.

Upstream units inserted inside a range kept against upstream are applied, whatever `keptPolicy`: each lands between the records around it and records (u, u) with the new version. The decided records and the page's content for them stay as they are. When the same range also has an upstream change to a decided record, that change follows `keptPolicy` (`skip` applies the inserts and reports the range in `report.keptLocal`; `mark` marks one card for the whole range, inserts included). An insert in the same hunk as such a change (`A:L N:-` → `A2 X N` / `L`) can't be told apart from it and is kept and reported with it. Inserts that hold a section break are kept and reported too.

With `'review'`, a rollout never moves the record of a unit the page edited. A local edit stays undecided until an author sees an upstream change to that unit. With `'keep-local'`, a conflict the page wins moves its records, as a decision to keep the page would.

An open card keeps its old records. A later rollout that changes upstream in its region refreshes the card's source side and proposal, and keeps the local side. A card whose source side now equals its local side is cleared, and records (u, u). A card whose region upstream has returned to its old records' base, so that it proposes no change any more, is withdrawn, also when upstream has no other change: its markers go, the local side stays, and its old records come back in place of the placeholder. A resolved card that was never committed has no markers: its old records come back, so the page converges when it equals upstream, and gets a card again otherwise.

### Other behaviors

| Behavior | Sync state |
|---|---|
| `smart-overwrite` | Always written, as above |
| `merge` with `recordBaseline` | Upstream as the sync point: every upstream unit (u, u), offered units as placeholders, decided records that still match kept. A card with only a local side gets an empty placeholder where its units are, so a commit records them as (-, l), or nothing when they were removed. |
| `overwrite`, `create-only` with `recordBaseline` | Every unit (u, u) |
| `merge`, `overwrite`, `create-only` without `recordBaseline` | Removed. Nothing recorded. |
| `markInSync` | Every upstream unit (u, u). Differences stay undecided. |
| Snapshot (`/.snapshots/` in `path` or `sourcePath`) | Kept as it is. Nothing recorded. |

`merge` stays a pure 2-way merge: every difference is a card. A unit is not offered again when a record holds that exact pair: preserved local content (u, l), a rejected upstream unit (u, -), or a kept local unit (-, l).

### Migration

| Page has | Read as |
|---|---|
| `syncstate` | The records. `rolloutbase` and `acceptedhashes` are ignored, unless the state stores a `rolloutbase` hash that no longer matches (see [Dual mode](#dual-mode)). |
| `rolloutbase` for this path | Records (h, h) for every unit: every difference is undecided. No version reference, so its first cards have no base content. |
| Either, and `rejectedhashes` | Also, each rejected upstream unit the base doesn't hold becomes a decided deletion (h, -) in its gap, after as many of the gap's records as upstream has units before it there. A hash that matched exactly one unit is dropped from the row; the others stay. |
| Neither | A first review (`merge` with reason `no-baseline`). `acceptedhashes` and `rejectedhashes` work as before: accepted local units become (-, l), rejected upstream units (u, -). |

- Every write of a `syncstate` removes `rolloutbase` and `acceptedhashes` (in dual mode it rewrites `rolloutbase` and keeps `acceptedhashes`), and prunes `rejectedhashes` of the converted hashes. The row is removed when it is empty. A copy that writes nothing leaves the rows alone.
- `rejectedhashes` is read on every rollout, also with a `syncstate`, so a hash that matched nothing is honored when upstream brings the unit back. A recording `merge` honors it as a merge review does. A `merge` without `recordBaseline` keeps the review rows and reads them, as before.
- When it marks a page, `markInSync` removes all three rows. A page with `rolloutbase` is already `in-sync`.
- Hashes recorded before canonicalizing, or before `<pre>` whitespace counted, are remapped first (`report.legacyHashes`).
- An old editor that resolves a card on a page with a `syncstate` writes review hashes, not records. `acceptedhashes` is ignored, and a rejected upstream unit becomes a decided deletion, so the next rollout offers the region again with the rejection kept. No content is lost.

## Base content

A card shows what each side changed against the base. The base is upstream content, so it comes from saved source versions. The engine has no I/O: the caller saves the versions and loads them.

1. At a copy that writes, get an id for the current source: the newest saved version when its content equals the source, or a new one. Pass it as `sourceVersion`.
2. Pass `loadVersionHtml(id)`. The engine calls it only for new cards, at most once per id, with the versions their records reference. Since every write points the records of unchanged units at the current version (see [Sync state](#sync-state)), that is usually the version of the last copy that wrote.
3. A version that is missing, can't be read, or doesn't hold the unit counts as no base content: `report.baselineContent` is `missing` or `failed`, and the card has no `<da-diff-base>`.

No target version is needed.

## Diff markup

Each conflict group has an id. Every marked unit says which side it is from.

```html
<da-diff-base data-mdast="ignore" data-diff-group="g1"><p>Original</p></da-diff-base>
<da-diff-deleted data-mdast="ignore" data-diff-group="g1" data-diff-side="source"
  data-diff-kind="changed" data-diff-reason="both-changed"><p>Incoming</p></da-diff-deleted>
<p da-diff-added="" data-diff-group="g1" data-diff-side="local" data-diff-kind="changed">Mine</p>
```

| Attribute | Values |
|---|---|
| `data-diff-group` | `g1`, `g2`, … unique in the page |
| `data-diff-side` | `source`, `local` |
| `data-diff-kind` | `changed` (both sides), `added` (one side), `removed` (local side only: the source removed these units) |
| `data-diff-reason` | on the first source unit of a group, or on the first local unit when the group has no source side: `differs`, `both-changed`, `no-baseline`, `page-too-large`, `reviewing-open-markup`, `previously-kept-local` |

`<da-diff-base>` is written only when the version the card's records reference can be loaded (see [Base content](#base-content)). The editors must run a `@adobe/da-parser` that keeps this markup, or their first save drops it.

## Resolve a review

Resolving turns a choice into a ProseMirror transaction. It changes content only. On a page with a `syncstate`, it records nothing: once every card is resolved, **commit** records the final content. On a page without one, it records review hashes, as before. A page with both a `syncstate` and a `rolloutbase` ([dual mode](#dual-mode)) gets both. It needs a da-parser schema with diff markup v2 (`diff_added`, `diff_deleted`, `diff_base` with `diffGroup` attributes). It throws a `TypeError` on a schema without them.

In a live editor, pass the editor's own `state` and dispatch the returned transaction. The adapter is not part of that path. The engine uses it only to hash and serialize units, and for the page-level `resolveHtml` and `resolveAllHtml`.

```javascript
import {
  createResolve, createParserAdapter, CHOICE, groups, findGroup, recordDecision, HASHES_META,
} from '@adobe/da-merge/resolve';
import * as parser from '@adobe/da-parser';

const adapter = createParserAdapter({ parser, Y, EditorState });
const engine = createResolve({ DOMParser, ...adapter });

const metadata = ydoc.getMap('daMetadata');
const tr = engine.resolve({
  state: view.state, groupId: 'g1', choice: CHOICE.mine,
  metadata, transact: (fn) => ydoc.transact(fn, ySyncPluginKey), site, config,
});
if (tr) view.dispatch(tr);

// Once every card is resolved: record the final content.
const { committed, pending } = engine.commitReview({
  state: view.state, metadata, transact: (fn) => ydoc.transact(fn, ySyncPluginKey), site, config,
});
```

`@adobe/da-merge/resolve` holds only the resolve code, the markup constants, and the hash functions. It does not bundle da-parser. A `MergeEngine` created with an adapter that has `aem2doc` and `doc2aem` has the same methods.

| Method | Does |
|---|---|
| `resolve({ state, groupId, choice, metadata, transact, site, config })` | Resolves every marker and base of one group. Returns the transaction, or `null` when the group isn't there. |
| `resolveAll({ state, choice, … })` | Resolves every marker, grouped or not, and every base. |
| `resolveMarkers({ state, positions, choice, … })` | Resolves the markers at `positions`: a legacy single marker or pair. A group's base goes when its last marker goes. |
| `resolveHtml(html, groupId, choice, { site, config })` | `resolve` on a page: returns the page to save, or `null`. Review hashes go in its metadata when it has no `syncstate`. |
| `resolveAllHtml(html, choice, { site, config })` | `resolveAll` on a page. |
| `reviewSummary(doc)` | `diffSummary` of a document |
| `groups(doc)`, `findGroup(doc, id)` | `{ id, markers: [{ node, pos, side }], bases: [{ node, pos }] }` |
| `commitReview({ state \| doc, metadata, transact, site, config })` | Records the final content of every resolved group in the sync state, in one `transact` call. Returns `{ committed, pending }`. |
| `commitReviewHtml(html, { site, config })` | `commitReview` on a page: returns `{ html, committed, pending }`, `html` `null` when nothing was committed. |
| `recordDecision(metadata, { accepted, rejected }, { transact })` | Adds review hashes, unless the page has a `syncstate` and no `rolloutbase`. `resolve` calls it when given `metadata`. |
| `recordHashes(metadata, { accepted, rejected }, { transact })` | Adds hashes to the review keys. |

| `choice` | Source side | Local side |
|---|---|---|
| `source` | kept | dropped |
| `mine` | dropped | kept |
| `both` | kept | kept |
| `neither` | dropped | dropped |

`state` needs only `doc`, `schema`, and `tr`: an `EditorState`, or `{ doc, schema, tr: new Transform(doc) }`.

- **Keep:** the marker is replaced by its content, with `da-diff-added` removed from every node in it, linked images included. An empty marker is deleted.
- **Drop:** the marker is deleted. When it is the only child of a list item, the list item is deleted too, and a list left empty is deleted. A list item with other content stays.
- **Bases:** a group's `da-diff-base` is deleted once the group has no markers left.

### Commit

`commitReview` reads the `syncstate` in `metadata` and the page in `state.doc` (or `doc`). For each pending group with no markers left on the page:

1. It hashes the page's units as the next rollout does (`site` and `config` normalize links), and aligns them with the records' memo side. Units that match their records are anchors. The group's region is the page's units in the gap that holds its placeholder. When the gap also holds records the author edited, or the entry has a context, the gap must start with the context's `before` units and end with its `after` units, in order, one unit per unmatched record on each side of the placeholders. Those units keep their records, and the units between them are the region.
2. It pairs the proposal with the region's units by position: equal units (p, p), different ones (p, l), extra proposal units (p, -), extra local units (-, l). Section breaks pair only with equal breaks.
3. It replaces the placeholder with these records and removes the pending entry.

The choice clicked doesn't matter. Only the final content does:

| Final region | Records |
|---|---|
| Equals the proposal (Accept) | (p, p): inherited |
| Differs (Preserve, Keep Both then edited, or edited after any choice) | (p, l): kept against upstream |
| Empty (Keep Neither) | (p, -): decided deletion |
| Removed card, units deleted | The span is removed |
| Removed card, units kept | (-, l): local only |

`pending` lists the groups left as they are, with a `reason` (`COMMIT_REASON`):

| Reason | Meaning |
|---|---|
| `open` | The group still has markers |
| `open-neighbor` | Resolved, but an open group shares its region |
| `neighbor-changed` | Resolved, but the units beside it don't match the entry's context: the author edited, deleted, or inserted a unit next to the cards' neighbors, or edited one between two groups. The next rollout offers it again. |

All writes run in one `transact(fn)`, so a Yjs undo manager makes the commit one undo step. Add the metadata map to the undo manager's scope. Groups that are never committed keep their pending entries (see [Merge model](#merge-model)).

### Review hashes

On a page without a `syncstate`, or with both a `syncstate` and a `rolloutbase` ([dual mode](#dual-mode)), each kept unit is added to `acceptedHashes`, and each dropped unit to `rejectedHashes`. On a dual page, commit records the final content too. A unit is a block, a list item (for a marker in a list), or a whole block group. The hash is what the next copy reads: the unit as `doc2aem` saves it, with links normalized for `site` and `config` and diff attributes removed (`reviewHash`).

`metadata` is Map-like: `get`, `set`, and `keys` or `forEach`, for example a `Y.Map`. Keys are matched without regard to case, and hashes are added to the existing key without duplicates. `transact(fn)` runs the writes, so a Yjs undo manager can fold them into the same undo step as the transaction. Without `metadata`, the hashes are only on the transaction: `tr.getMeta(HASHES_META)` is `{ accepted, rejected }`, ready for `recordDecision` after the dispatch.

The next `merge`, or first rollout, honors them: a rejected source unit is left out, and an accepted one is not marked. This covers blocks, list items of two lists merged item by item, and whole block groups. Rejected hashes never remove the page's own units. Once the page has a `syncstate`, see [Migration](#migration).

## Other methods

| Method | Does |
|---|---|
| `markInSync({ source, target, path, site, config, equivalentSites, dryRun, sourceVersion, legacyMetadata })` | Records the current source as the sync point of a target. Returns `sync` (`marked`, `in-sync`, `to-mark`, `unresolved`, `missing`, `snapshot`, `sheet`), and `baseline` and `html` when marked. |
| `readSyncState(html, path)` | The page's sync state `{ path, records, pending }`, or `null` |
| `diffSummary(html)` | Groups and counts from a page's markup, without the editor |
| `parse(html)` | Parses a full HTML document or a body-only DA page |

The lower-level functions (`regionalDiff`, `smartMerge`, `smartRollout`, `getBlockHashes`, …), the sync state helpers (`parseSyncState`, `formatSyncState`, `commitRecords`), and helpers such as `removeLocTags` and `LOC_MARKERS` are exported too. They work on parsed documents and do not canonicalize.

## Conflict policy

A conflict is a place where the source and the page both changed since the base. Notation: base → source / page.

`conflictPolicy: 'keep-local'` (the default) keeps the earlier smart-overwrite behavior: the page wins, and only the conflicts where that may be wrong are marked. The rows are those of da-nx's [smart overwrite](https://github.com/adobe/da-nx/blob/main/docs/rollout-smart-overwrite.md) conflict table:

| # | Case (example) | Result | Report |
|---|---|---|---|
| 1 | Both edited the same unit (`A B C` → `A G C` / `A L C`) | `A L C`, records `A G:L C` | `skipped` |
| 2 | The page deleted a unit the source edited (`A B C` → `A B2 C` / `A C`) | `A C`, records `A B2:- C` | `skipped` |
| 3 | The source deleted a unit the page edited (`A B C` → `A C` / `A L C`) | `A L C`, records `A -:L C` | `skipped`, `removedUpstream` |
| 4 | The source moved and edited a unit the page edited (`A X B C` → `A B C X2` / `A Xl B C`) | `Xl` as a local-only group, `X2` applied | `needs-review` |
| 5 | The source removed one of two identical units, and the page edited one (`A B B C` → `A B C` / `A B Bl C`) | `Bl` as a local-only group | `needs-review` |
| 6 | The source's change spans units the page didn't touch (`A B C` → `A2 Y B C` / `L B C`) | One group with both sides | `needs-review` |
| 7–8 | Any other conflict the engine can't mark (see below) | The page's version, no markers | `unmarkable`, `needs-review` |

- Rows 1–3 are the conflicts where every unit the source changed or deleted was also changed or deleted by the page, and the source added nothing there. Like row 3, rows 4 and 5 have a source deletion of a unit the page edited: a deleted unit that repeats in the base is row 5; otherwise, when the source also added a new unit anywhere on the page (a possible move), row 4. Rows 4–6 are cards, as with `'review'`, but don't count in `removedUpstream`.
- Rows 1–3 write no markers. The records of the range become the source's units now, paired with the page's units by position (section breaks only with equal breaks): `(u, l)`, `(u, -)` for a source unit the page doesn't have, `(-, l)` for a page unit the source doesn't have. So the change is not reported again, and a later source change to the same unit is a conflict again.
- A conflict kept against upstream (an earlier card the author preserved, or an earlier skipped change) is kept the same way, whatever `keptPolicy`: the page stays, its records move to the source's units, and it counts in `skipped`. Upstream inserts in its range are applied.
- Rows 7–8 keep their records and are reported on every rollout until an author changes the page.

The values are exported as `CONFLICT_POLICY` (`keepLocal`, `review`). Another value throws a `TypeError`.

`conflictPolicy: 'review'` asks only about content the author hasn't weighed against the change: every conflict is a card, except those kept against upstream (`keptPolicy`) and those it can't mark:

| Case (example) | Result |
|---|---|
| Both edited the same unit (`A B C` → `A G C` / `A L C`) | One group with both sides: `G` as source, `L` as local, kind `changed`. |
| The page deleted a unit the source edited (`A B C` → `A B2 C` / `A C`) | `B2` as a source-only group, kind `added`. When the deletion was decided (B, -), `keptPolicy` applies instead. |
| The source deleted a unit the page edited (`A B C` → `A C` / `A L C`) | `L` as a local-only group, kind `removed`. Counts in `report.removedUpstream`. |
| The source moved and edited a unit the page edited | No move detection: a deletion (as above) plus an insert, which is applied. |
| The source removed one of two identical units, and the page edited one | As a deletion: the page's unit is marked, the twin stays. |
| The source's change spans units the page didn't touch (`A B C` → `A2 Y B C` / `L B C`) | One group with both sides. The source side holds only units new to the page: units from the base that the page deleted stay deleted (`\| H A B` → `\| H A Y B` / `\| H` offers only `Y`, kind `added`). |
| The source added units to a section the page removed | The new units as a source-only group, kind `added`, at the end of the section before it. |
| The source deleted a section the page edited (`\| A \| B C` → `\| A` / `\| A \| Bl C`) | The page's units in that section as a local-only group, kind `removed`. One group per section. |
| The page added a section break between units it edited, and the source edited them too (`A B C` → `A Bs Cs` / `A Bl \| Cl`) | One group per section, each unit with its own source side and base (`Bs` / `Bl`, `Cs` / `Cl`). |
| The same, but the source's units can't be split at the page's section break (`A B C` → `A X` / `A Bl \| Cl`) | The page's version, no markers. Reported in `report.unmarkable`. |
| A conflict where the source's change adds or removes a section break | The page's version, no markers. Reported in `report.unmarkable`. |
| Both inserted at one spot, and one insert holds a section break | The page's version, no markers. Reported in `report.unmarkable`. |
| New source units would land before the page's first section | The page's version, no markers. Reported in `report.unmarkable`. |

- Every group has reason `both-changed`, or `previously-kept-local` with `keptPolicy: 'mark'`.
- With `'keep-local'`, the cases of this table that fit rows 1–3 above are kept without markers instead, for example the page adding a section break between units both sides edited. The others are marked or reported as here.
- Markers stay inside the page's existing `main > div` sections. Section breaks are never marked. A group never spans a section break.
- A conflict that touches an open group refreshes the group, or is reported in `report.unmarkable` when it can't.
- No outcome moves a record past an upstream change that was not applied, decided, or kept. An unmarkable change, and with `'review'` a skipped one, is reported again on every rollout. A change skipped with `'keep-local'` is decided.

## Merge rules

The other rules come from da-nx: [smart overwrite](https://github.com/adobe/da-nx/blob/main/docs/rollout-smart-overwrite.md) and [loc copy](https://github.com/adobe/da-nx/blob/main/docs/loc-copy.md).

## Known limits

- An editor that passes `site` but no `config` hashes units without `source.fragment.hostnames` equivalence. So a unit with an absolute AEM link to an equivalent site can be committed as different, or offered for review again on the next copy. No content is lost.
- Duplicate hashes in the base (for example a pending `A` and an upstream copy of `A`) can anchor the two diffs to different copies.
- A conflict can cover more units than changed, for example a replacement of unequal length. Commit pairs such a region by position.
- Two rollouts into one target can overwrite each other's records.

## Tests

```bash
npm test
```

The same tests run in Chrome and in Node.js with linkedom.

The resolve tests use the real `@adobe/da-parser` from this repository. HTML fixtures are in `test/fixtures`.

## Layout

```
src/
├── index.js           # MergeEngine and the public API
├── resolve-entry.js   # the `@adobe/da-merge/resolve` entry
├── merge/             # regional diff, three-way merge, smart overwrite, apply copy
├── resolve/           # resolve a review choice into a ProseMirror transaction
├── parser/            # createParserAdapter: da-parser to the engine's parser interface
└── utils/             # diff markup, hashes, block hashes, metadata, sync state, LCS
```
