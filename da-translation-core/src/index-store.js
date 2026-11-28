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
import { HASH_VERSION } from './hashing.js';
import { indexPath } from './paths.js';

export const INDEX_VERSION = 1;
const ATTEMPTS = 3;

export const configKeyOf = (location) => `${location.source ?? ''}|${location.language}|${location.modes.join(',')}`;

export const emptyIndex = (location) => ({
  version: INDEX_VERSION,
  hashVersion: HASH_VERSION,
  configKey: configKeyOf(location),
  pending: {},
  jobs: [],
  status: {},
});

const usable = (index, location) => index
  && index.version === INDEX_VERSION
  && index.hashVersion === HASH_VERSION
  && index.configKey === configKeyOf(location);

function parse(text, location) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { index: emptyIndex(location), stale: true };
  }
  if (usable(json, location)) {
    return {
      index: { ...emptyIndex(location), ...json, status: json.status ?? {}, jobs: json.jobs ?? [] },
      stale: false,
    };
  }
  const keep = json?.version === INDEX_VERSION
    ? { pending: json.pending ?? {}, jobs: json.jobs ?? [] } : {};
  return { index: { ...emptyIndex(location), ...keep }, stale: true };
}

export default function createIndexStore({ api }) {
  async function read(site, location) {
    const backend = await api.backend(site);
    const result = await backend.source.get({ site, path: indexPath(location.path) });
    const fresh = { index: emptyIndex(location), etag: null, stale: true };
    if (result.status === 404) return { ok: true, ...fresh };
    if (!result.ok) return { ok: false, status: result.status, ...fresh };
    return { ok: true, ...parse(result.text, location), etag: result.etag };
  }

  async function update(site, location, mutate) {
    const backend = await api.backend(site);
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const current = await read(site, location);
      if (!current.ok) return { ok: false, status: current.status };
      const index = mutate(structuredClone(current.index));
      const result = await backend.source.put({
        site,
        path: indexPath(location.path),
        body: JSON.stringify(index),
        contentType: 'application/json',
        ...(current.etag ? { ifMatch: current.etag } : { ifNoneMatch: '*' }),
      });
      if (result.ok) return { ok: true, index, etag: result.etag };
      if (result.status !== 412) return { ok: false, status: result.status };
    }
    return { ok: false, status: 412 };
  }

  return { read, update };
}

export function entryFromStatus(status, {
  source, target, publishCheckedAt = null,
}) {
  return {
    relationState: status.relationState,
    sync: status.sync,
    publish: status.publish,
    publishCheckedAt,
    srcFingerprint: source?.analysis?.fingerprint ?? null,
    tgtFingerprint: target?.analysis?.fingerprint ?? null,
    customized: status.customized,
    srcLM: source?.lastModified ?? null,
    tgtLM: target?.lastModified ?? null,
    srcETag: source?.etag ?? null,
    tgtETag: target?.etag ?? null,
    checkedAt: status.checkedAt,
    lastCopy: status.lastCopy,
  };
}
