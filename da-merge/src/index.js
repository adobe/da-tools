/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
import createRegionalDiff from './merge/regional-diff.js';
import createSmartOverwrite from './merge/smart-overwrite.js';
import createApplyCopy from './merge/apply-copy.js';
import createResolve from './resolve/resolve.js';
import { diffSummary } from './utils/markup.js';

export {
  LOC_MARKERS, isSnapshotPath, removeLocTags,
} from './merge/regional-diff.js';
export {
  DA_METADATA_SELECTOR, REVIEW_KEYS, readMetadata, getRolloutBase, formatRolloutBase,
  formatRolloutOrder, readRolloutOrder, isEmptyMain, withMetadataRow, withSyncStateRow,
  countLocalBlocks, MAX_UNITS,
} from './merge/smart-overwrite.js';
export {
  SYNC_STATE_KEY, COMMIT_REASON, parseSyncState, formatSyncState, commitRecords, readSyncState,
} from './utils/sync-state.js';
export {
  BEHAVIORS, OUTCOME, CANONICALIZE_LOSS, toPageHtml,
} from './merge/apply-copy.js';
export { REASON } from './utils/markup.js';
export {
  CHOICE, HASHES_META, groups, findGroup, recordHashes, recordDecision,
} from './resolve/resolve.js';
export { default as createParserAdapter } from './parser/parser-adapter.js';
export { reviewHash } from './utils/block-hash.js';
export {
  HASH_LENGTH, ACCEPTED_KEY, REJECTED_KEY, ROLLOUT_BASE_KEY, ROLLOUT_ORDER_KEY, hashContent,
  getDiffHash,
} from './utils/hashes.js';
export { default as threeWayMerge, CONFLICT_POLICY } from './merge/smart-merge.js';
export { default as getElementMetadata } from './utils/metadata.js';

export default class MergeEngine {
  constructor({ DOMParser, Node, document } = {}, {
    canonicalize, aem2doc, doc2aem,
  } = {}) {
    const parsing = typeof aem2doc === 'function' && typeof doc2aem === 'function';
    const toCanonical = canonicalize ?? (parsing && ((html) => {
      const { state, metadata } = aem2doc(html);
      return doc2aem(state.doc, metadata);
    }));
    if (!DOMParser || !Node || !document || typeof toCanonical !== 'function') {
      throw new TypeError('MergeEngine requires a context with DOMParser, Node, and document, and an adapter with canonicalize (or aem2doc and doc2aem)');
    }
    this.parser = new DOMParser();
    const regional = createRegionalDiff({ document });
    const smart = createSmartOverwrite({ Node, regional });
    const parse = (html) => this.parse(html);
    Object.assign(this, regional, smart, createApplyCopy({
      parse, canonicalize: toCanonical, regional, smart,
    }));
    if (parsing) Object.assign(this, createResolve({ DOMParser, aem2doc, doc2aem }));
  }

  parse(html) {
    const [, head, body] = (!/<(html|head)[\s>]/i.test(html)
      && html.match(/^([\s\S]*?)(<body[\s>][\s\S]*)$/i)) || [];
    const inner = head?.trim() ? `<head>${head}</head>${body}` : html;
    const text = /<html[\s>]/i.test(html) ? html : `<html>${inner}</html>`;
    const doc = this.parser.parseFromString(text, 'text/html');
    const doctype = /^\s*<!doctype/i.test(html);
    doc.sourceShape = { html: doctype || /<(html|head)[\s>]/i.test(html), doctype };
    return doc;
  }

  diffSummary(html) {
    return diffSummary(this.parse(html));
  }
}
