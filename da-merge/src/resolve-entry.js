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
export {
  default as createResolve, CHOICE, HASHES_META, groups, findGroup, recordHashes, recordDecision,
  getSyncState,
} from './resolve/resolve.js';
export {
  SYNC_STATE_KEY, COMMIT_REASON, parseSyncState, formatSyncState, commitRecords,
} from './utils/sync-state.js';
export { default as createParserAdapter } from './parser/parser-adapter.js';
export {
  ADDED_TAG, DELETED_TAG, BASE_TAG, LOC_MARKERS, SIDE, KIND, REASON, diffSummary,
} from './utils/markup.js';
export {
  HASH_LENGTH, ACCEPTED_KEY, REJECTED_KEY, ROLLOUT_BASE_KEY, ROLLOUT_ORDER_KEY, hashContent,
  getDiffHash,
} from './utils/hashes.js';
export { reviewHash, hashBlock, shortHash, normalizeLinks } from './utils/block-hash.js';
export { default as getElementMetadata } from './utils/metadata.js';
