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
import {
  LOC_MARKERS, DA_METADATA_SELECTOR, ROLLOUT_BASE_KEY, getElementMetadata, getRolloutBase,
  removeLocTags,
} from '@adobe/da-merge';

export const HASH_VERSION = 1;
export const SUSPENDED_KEY = 'msm-suspended';
export const TRANSLATE_SOURCE_KEY = 'translatesource';

const toHex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

export async function sha256(text) {
  return toHex(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

export const fingerprint = (hashes) => sha256(hashes.join(','));

const metadataText = (metadata, key) => metadata[key]?.content.textContent.trim() || null;

export function createPageAnalyzer({ merge, canonicalize }) {
  const canonical = (html) => {
    try {
      return { html: canonicalize ? canonicalize(html) : html, lossless: true };
    } catch {
      return { html, lossless: false };
    }
  };

  return async function analyze(html, { site, fullPath, equivalentSites = [] }) {
    const hashing = { site, config: { equivalentSites } };
    const raw = merge.parse(html);
    const markers = Boolean(raw.querySelector(LOC_MARKERS));
    const normal = merge.parse(canonical(html).html);
    const metadataEl = normal.querySelector(DA_METADATA_SELECTOR);
    const metadata = getElementMetadata(metadataEl);
    const unmarked = normal.cloneNode(true);
    removeLocTags(unmarked);
    const rawUnmarked = raw.cloneNode(true);
    removeLocTags(rawUnmarked);
    const hashes = await merge.getBlockHashes({ doc: unmarked, ...hashing });
    const rawHashes = await merge.getBlockHashes({ doc: rawUnmarked, ...hashing });
    return {
      hashes,
      rawHashes,
      fingerprint: await fingerprint(hashes),
      markers,
      meta: {
        suspended: metadataText(metadata, SUSPENDED_KEY),
        translatesource: metadataText(metadata, TRANSLATE_SOURCE_KEY),
        hasBase: Boolean(metadata[ROLLOUT_BASE_KEY]),
        base: getRolloutBase(metadataEl, fullPath),
      },
    };
  };
}

export function remapBase(base, analyses) {
  const known = new Set(analyses.flatMap((one) => one.hashes));
  const legacy = new Map();
  analyses.forEach((one) => {
    if (one.rawHashes.length !== one.hashes.length) return;
    one.rawHashes.forEach((hash, index) => {
      const canonical = one.hashes[index];
      if (hash && canonical && hash !== canonical) legacy.set(hash, canonical);
    });
  });
  return base.map((hash) => (known.has(hash) ? hash : (legacy.get(hash) ?? hash)));
}
