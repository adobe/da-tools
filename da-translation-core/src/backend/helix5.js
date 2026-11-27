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
  DA_ADMIN, HLX_ADMIN, encodePath, parseActions, quotedMd5, readBody, writeHeaders, toAemPath,
  normalizeStatus,
} from './http.js';

const CONTINUATION = 'da-continuation-token';

const strong = (etag) => (etag && !etag.startsWith('W/') ? etag : null);

const dateOf = (response) => {
  const value = response.headers.get('date');
  return value ? Date.parse(value) : null;
};

const lastModifiedOf = (response) => {
  const value = response.headers.get('last-modified');
  return value ? Date.parse(value) : null;
};

export default function createHelix5({
  org, fetch, daAdmin = DA_ADMIN, hlxAdmin = HLX_ADMIN,
}) {
  const sourceUrl = (site, path) => `${daAdmin}/source/${org}/${site}${encodePath(path)}`;
  const aemUrl = (route, site, path) => `${hlxAdmin}/${route}/${org}/${site}/main${encodePath(toAemPath(path))}`;

  const meta = (response) => ({
    ok: response.ok,
    status: response.status,
    exists: response.ok,
    etag: strong(response.headers.get('etag')),
    lastModified: lastModifiedOf(response),
    date: dateOf(response),
    actions: parseActions(response.headers.get('x-da-actions')),
  });

  async function get({ site, path }) {
    const response = await fetch(sourceUrl(site, path), { cache: 'no-store' });
    if (!response.ok) return { ...meta(response), text: null };
    const { buffer, text } = await readBody(response);
    const result = meta(response);
    return { ...result, etag: result.etag ?? quotedMd5(buffer), text };
  }

  async function stat({ site, path }) {
    const response = await fetch(sourceUrl(site, path), { method: 'HEAD', cache: 'no-store' });
    const result = meta(response);
    if (!response.ok || result.etag) return result;
    const full = await get({ site, path });
    return { ...result, etag: full.etag, lastModified: result.lastModified ?? full.lastModified };
  }

  async function put({
    site, path, body, contentType, ifMatch, ifNoneMatch,
  }) {
    const response = await fetch(sourceUrl(site, path), {
      method: 'PUT',
      headers: writeHeaders({ contentType, ifMatch, ifNoneMatch }),
      body,
    });
    return { ok: response.ok, status: response.status, etag: strong(response.headers.get('etag')), date: dateOf(response),
    };
  }

  async function remove({ site, path }) {
    const response = await fetch(sourceUrl(site, path), { method: 'DELETE' });
    return { ok: response.ok, status: response.status };
  }

  async function list({ site, path }) {
    const prefix = `/${org}/${site}`;
    const base = `${daAdmin}/list/${org}/${site}${encodePath(path === '/' ? '' : path)}`;
    const items = [];
    let token = null;
    do {
      const response = await fetch(base, {
        cache: 'no-store', headers: token ? { [CONTINUATION]: token } : {},
      });
      if (!response.ok) return { ok: false, status: response.status, items: [] };
      const page = await response.json();
      page.forEach((item) => {
        if (!item?.name) return;
        items.push({
          path: item.path.slice(prefix.length),
          name: item.ext ? `${item.name}.${item.ext}` : item.name,
          isFolder: !item.ext,
          lastModified: item.lastModified ?? null,
        });
      });
      token = response.headers.get(CONTINUATION);
    } while (token);
    return { ok: true, status: 200, items };
  }

  async function permissions({ site, path }) {
    const folder = !/\.[A-Za-z0-9]+$/.test(path);
    const response = folder
      ? await fetch(`${daAdmin}/list/${org}/${site}${encodePath(path === '/' ? '' : path)}`, { cache: 'no-store' })
      : await fetch(sourceUrl(site, path), { method: 'HEAD', cache: 'no-store' });
    const actions = parseActions(response.headers.get('x-da-actions'));
    if (response.status === 403) return { known: true, read: false, write: false };
    return actions ? { known: true, ...actions } : { known: false };
  }

  const aem = {
    async status({ site, path }) {
      const response = await fetch(aemUrl('status', site, path), { cache: 'no-store' });
      if (!response.ok) return { ok: false, status: response.status };
      return normalizeStatus(await response.json(), response.status);
    },
    async preview({ site, path }) {
      const response = await fetch(aemUrl('preview', site, path), { method: 'POST' });
      return { ok: response.ok, status: response.status };
    },
    async publish({ site, path }) {
      const response = await fetch(aemUrl('live', site, path), { method: 'POST' });
      return { ok: response.ok, status: response.status };
    },
  };

  return {
    kind: 'helix5',
    source: {
      get, stat, put, delete: remove, list,
    },
    permissions,
    aem,
  };
}
