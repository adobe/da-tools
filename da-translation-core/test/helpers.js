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
import * as Y from 'yjs';
import { aem2doc, doc2aem } from '@adobe/da-parser';
import DaMerge from '@adobe/da-merge';
import { md5 } from '../src/backend/md5.js';

export const isNode = typeof window === 'undefined';

const chai = isNode ? await import('chai') : await import('@esm-bundle/chai');
export const { expect } = chai;

const getDom = async () => {
  if (!isNode) return { DOMParser: window.DOMParser, Node: window.Node, document: window.document };
  const { parseHTML } = await import('linkedom');
  const { DOMParser, Node, document } = parseHTML('<!DOCTYPE html><html><head></head><body></body></html>');
  return { DOMParser, Node, document };
};

export const dom = await getDom();

export const canonicalize = (html) => {
  const ydoc = new Y.Doc();
  aem2doc(html, ydoc);
  return doc2aem(ydoc);
};

export const merge = new DaMerge({ ...dom, canonicalize });

const metaRows = (metadata) => Object.entries(metadata)
  .map(([key, value]) => `<div><div>${key}</div><div>${value}</div></div>`).join('');

export const page = (paragraphs, metadata = {}) => {
  const body = [].concat(paragraphs).map((text) => `<div><p>${text}</p></div>`).join('');
  const rows = metaRows(metadata);
  return `<body><header></header><main>${body}</main>${rows ? `<div class="da-metadata">${rows}</div>` : ''}<footer></footer></body>`;
};

export const addMeta = (html, metadata) => {
  const rows = metaRows(metadata);
  if (html.includes('class="da-metadata">')) return html.replace('class="da-metadata">', `class="da-metadata">${rows}`);
  return html.replace('<footer>', `<div class="da-metadata">${rows}</div><footer>`);
};

export async function copyOf(source, {
  path, target = null, behavior = 'overwrite', site = 'org',
}) {
  const result = await merge.applyCopy({
    source, target, behavior, path, site, config: {}, recordBaseline: true, equivalentSites: [],
  });
  return result.html;
}

const T0 = 1700000000537;

export function createFakeDa({ org = 'org', sites = {}, pageSize = 0 } = {}) {
  const store = new Map();
  const requests = [];
  const denied = [];
  const state = {
    sites, clock: 0, etagOnGet: false, fail: null,
  };

  const tick = () => {
    state.clock += 1000;
    return T0 + state.clock;
  };

  const key = (site, path) => `${site}${path}`;
  const etagOf = (body) => `"${md5(body)}"`;

  const seed = (site, path, body) => {
    store.set(key(site, path), { body, etag: etagOf(body), lm: tick() });
  };

  const hasPage = (site, aemPath) => store.has(key(site, aemPath.endsWith('/') ? `${aemPath}index.html` : `${aemPath}.html`));

  const published = (site, aemPath, side) => {
    const at = state.published?.[`${site}${aemPath}`]?.[side];
    if (at) return { status: 200, lastModified: new Date(at).toISOString() };
    return { status: side === 'preview' && hasPage(site, aemPath) ? 200 : 404 };
  };

  const allowed = (site, path, action) => !denied.some((rule) => rule.site === site
    && (path === rule.prefix || path.startsWith(rule.prefix))
    && rule[action] === false);

  const respond = (status, body, headers = {}) => new Response(
    status === 204 || status === 304 ? null : body,
    { status, headers: { date: new Date(state.serverNow ? state.serverNow() : Date.now()).toUTCString(), ...headers } },
  );

  function listing(site, folder) {
    const prefix = `${key(site, folder === '/' ? '' : folder)}/`;
    const names = new Map();
    [...store.entries()].forEach(([name, value]) => {
      if (!name.startsWith(prefix)) return;
      const rest = name.slice(prefix.length);
      const [first, ...more] = rest.split('/');
      if (more.length) names.set(first, { folder: true });
      else names.set(first, { lm: value.lm, size: value.body.length });
    });
    return [...names.entries()].sort(([one], [other]) => one.localeCompare(other));
  }

  function helix5(url, init, parts) {
    const [route, , site, ...rest] = parts;
    const path = `/${rest.join('/')}`;
    const method = init.method ?? 'GET';
    const actionsHeader = (ok) => ({ 'x-da-actions': `/${org}/${site}${path}=${ok ? 'read,write' : 'read'}` });
    if (route === 'list') {
      const folder = path === '/' ? '/' : path.replace(/\/$/, '');
      if (!allowed(site, folder, 'read')) return respond(403, '');
      const all = listing(site, folder);
      const token = init.headers?.['da-continuation-token'];
      const start = token ? Number(token) : 0;
      const slice = pageSize ? all.slice(start, start + pageSize) : all;
      const items = slice.map(([name, info]) => {
        const base = `/${org}/${site}${folder === '/' ? '' : folder}/${name}`;
        if (info.folder) return { path: base, name };
        const dot = name.lastIndexOf('.');
        return {
          path: base, name: name.slice(0, dot), ext: name.slice(dot + 1), lastModified: info.lm,
        };
      });
      const next = pageSize && start + pageSize < all.length ? String(start + pageSize) : null;
      return respond(200, JSON.stringify(items), {
        ...(next ? { 'da-continuation-token': next } : {}),
        ...actionsHeader(allowed(site, folder, 'write')),
      });
    }
    const entry = store.get(key(site, path));
    if (method === 'GET' || method === 'HEAD') {
      if (!allowed(site, path, 'read')) return respond(403, '', actionsHeader(false));
      if (!entry) return respond(404, '', actionsHeader(allowed(site, path, 'write')));
      const headers = {
        ...actionsHeader(allowed(site, path, 'write')),
        'last-modified': new Date(entry.lm).toUTCString(),
        ...(state.etagOnGet ? { etag: state.weakEtag ? `W/${entry.etag}` : entry.etag } : {}),
      };
      return respond(200, method === 'HEAD' ? '' : entry.body, headers);
    }
    if (method === 'PUT') {
      if (!allowed(site, path, 'write')) return respond(403, '');
      return write(site, path, init, entry);
    }
    if (method === 'DELETE') {
      store.delete(key(site, path));
      return respond(204, '');
    }
    return respond(405, '');
  }

  function write(site, path, init, entry) {
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
    if (headers['if-match'] && (!entry || entry.etag !== headers['if-match'])) return respond(412, '');
    if (headers['if-none-match'] === '*' && entry) return respond(412, '');
    seed(site, path, String(init.body));
    return respond(entry ? 200 : 201, '', { etag: store.get(key(site, path)).etag });
  }

  function helix6(url, init, parts) {
    const [, site, route, ...rest] = parts;
    const method = init.method ?? 'GET';
    const folderRequest = url.pathname.endsWith('/');
    const path = `/${rest.join('/')}`;
    if (route === 'source' && folderRequest) {
      const folder = path === '/' ? '/' : path.replace(/\/$/, '');
      const all = listing(site, folder);
      if (!all.length && folder !== '/') return respond(404, '');
      if (!allowed(site, folder, 'read')) return respond(403, '');
      return respond(200, JSON.stringify(all.map(([name, info]) => (info.folder
        ? { name: `${name}/`, 'content-type': 'application/folder' }
        : {
          name, size: info.size, 'content-type': 'text/html', 'last-modified': new Date(info.lm).toISOString(),
        }))));
    }
    if (route === 'status') {
      const aemPath = decodeURIComponent(url.pathname.slice(url.pathname.indexOf('/status') + '/status'.length)) || '/';
      const writable = allowed(site, path, 'write');
      return respond(200, JSON.stringify({
        preview: { ...published(site, aemPath, 'preview'), permissions: writable ? ['read', 'write'] : ['read'] },
        live: published(site, aemPath, 'live'),
      }));
    }
    const entry = store.get(key(site, path));
    if (method === 'GET' || method === 'HEAD') {
      if (!allowed(site, path, 'read')) return respond(403, '');
      if (!entry) return respond(404, '');
      return respond(200, method === 'HEAD' ? '' : entry.body, {
        etag: entry.etag, 'last-modified': new Date(entry.lm).toUTCString(),
      });
    }
    if (method === 'PUT' || method === 'POST') {
      if (!allowed(site, path, 'write')) return respond(403, '');
      return write(site, path, init, entry);
    }
    return respond(405, '');
  }

  async function fetch(input, init = {}) {
    const url = new URL(typeof input === 'string' ? input : input.url);
    requests.push({ url: url.href, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
    if (state.fail) {
      const outcome = state.fail(url, init);
      if (outcome) return outcome;
    }
    const parts = url.pathname.split('/').filter((part, index) => part || index === 0).slice(1)
      .map(decodeURIComponent);
    if (url.origin === 'https://admin.hlx.page') {
      if (parts[0] === 'ping') {
        const hlx6 = Boolean(state.sites[parts[2]]?.hlx6);
        return respond(200, '', hlx6 ? { 'x-api-upgrade-available': 'true' } : {});
      }
      const [route, , site] = parts;
      if (route === 'status') {
        const aemPath = decodeURIComponent(url.pathname.slice(url.pathname.indexOf('/main') + '/main'.length)) || '/';
        return respond(200, JSON.stringify({
          preview: published(site, aemPath, 'preview'), live: published(site, aemPath, 'live'),
        }));
      }
      return respond(200, '');
    }
    if (url.origin === 'https://admin.da.live') {
      if (parts[0] === 'list' && parts.length === 2) {
        const names = Object.keys(state.sites).filter((name) => !state.sites[name].hlx6);
        return respond(200, JSON.stringify(names.map((name) => ({ path: `/${org}/${name}`, name }))));
      }
      return helix5(url, init, parts);
    }
    if (url.origin === 'https://api.aem.live') {
      if (parts[1] === 'source' && parts.length === 2) {
        const names = Object.keys(state.sites).filter((name) => state.sites[name].hlx6);
        return respond(200, JSON.stringify(names.map((name) => ({ name: `${name}/`, 'content-type': 'application/folder' }))));
      }
      return helix6(url, init, parts.slice(1));
    }
    return respond(404, '');
  }

  return {
    fetch, requests, store, state, seed, denied, key,
    read: (site, path) => store.get(key(site, path))?.body ?? null,
    deny: (site, prefix, rule) => denied.push({ site, prefix, ...rule }),
  };
}

export const sheet = (tabs) => JSON.stringify({
  ':names': Object.keys(tabs),
  ':version': 3,
  ':type': 'multi-sheet',
  ...Object.fromEntries(Object.entries(tabs).map(([name, data]) => [name, {
    total: data.length, limit: data.length, offset: 0, data,
  }])),
});

export async function makeCore(da, options = {}) {
  const { default: createCore } = await import('../src/core.js');
  return createCore({
    org: 'org', fetch: da.fetch, merge, canonicalize, allowlist: '*', ...options,
  });
}

export const LOC = '/.da/loc/config/locations.json';
export const TRANS = '/.da/loc/config/translation.json';

const upper = (html) => {
  const stack = [];
  return html.split(/(<[^>]+>)/).map((part) => {
    if (part.startsWith('</')) {
      stack.pop();
      return part;
    }
    if (part.startsWith('<')) {
      if (!part.endsWith('/>') && !/^<(br|img|hr|meta|link|input)\b/i.test(part)) {
        stack.push(part.includes('translate="no"') || stack.at(-1) === true);
      }
      return part;
    }
    return stack.at(-1) ? part : part.toUpperCase();
  }).join('');
};

export function createStubVendor() {
  const jobs = new Map();
  const state = { calls: [], statusCalls: 0, readyAfter: 2 };
  const handle = ({ method, url, body }) => {
    const forced = state.override?.({ method, url, body });
    if (forced) return forced;
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/v1/projects/demo', '');
    state.calls.push(`${method} ${path}`);
    const json = (status, value) => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
    if (method === 'GET' && path === '/languages') return json(200, { pairs: [{ from: 'en', to: ['de', 'fr'] }] });
    if (method === 'POST' && path === '/jobs') {
      const payload = JSON.parse(body);
      const id = `job-${jobs.size + 1}`;
      jobs.set(id, { ...payload, polls: 0 });
      return json(201, { id });
    }
    if (method === 'GET' && path === '/jobs') {
      const found = [...jobs.entries()].filter(([, job]) => job.name === searchParams.get('name'));
      return json(200, { jobs: found.map(([id]) => ({ id })) });
    }
    const match = path.match(/^\/jobs\/([^/]+)(?:\/translations\/([^?]+))?/);
    const job = match && jobs.get(match[1]);
    if (!job) return json(404, {});
    if (method === 'GET' && !match[2]) {
      job.polls += 1;
      state.statusCalls += 1;
      const done = job.polls >= state.readyAfter;
      return json(200, {
        progress: done ? 100 : 40,
        documents: job.documents.flatMap((doc) => job.targets.map((lang) => ({ id: doc.id, lang, state: done ? 'done' : 'translating' }))),
      });
    }
    if (method === 'GET') {
      const ids = (searchParams.get('ids') ?? '').split(',').map(decodeURIComponent);
      return json(200, { documents: job.documents.filter((doc) => ids.includes(doc.id)).map((doc) => ({ id: doc.id, html: upper(doc.html) })) });
    }
    if (method === 'POST') {
      job.cancelled = true;
      return { status: 204, headers: {}, body: '' };
    }
    return json(400, {});
  };
  return { handle, jobs, state };
}

export async function createFakeGateway({ da, vendor, manifest, connector }) {
  const sandboxes = [];
  const runtime = {
    createSandbox: async () => {
      const sandbox = {
        killed: false,
        async call({ method, input, onMessage }) {
          if (typeof connector[method] !== 'function') {
            return { type: 'error', unsupported: true, message: `unknown method ${method}` };
          }
          try {
            return { type: 'result', result: await connector[method](input, { message: onMessage }) };
          } catch (error) {
            return { type: 'error', message: error.message };
          }
        },
        kill() { sandbox.killed = true; },
      };
      sandboxes.push(sandbox);
      return sandbox;
    },
  };
  const egress = [];
  const state = { refuse: null };
  const refuse = (status, error) => new Response(JSON.stringify({ error, message: error }), { status });
  const enforce = (body) => {
    const { scope, connector: who, request } = body;
    if (scope?.org !== 'org' || !scope.site || !da.state.sites[scope.site]) return refuse(403, 'scope-invalid');
    if (!Array.isArray(scope.locations) || !scope.locations.length) return refuse(403, 'scope-required');
    if (scope.locations.some((path) => typeof path !== 'string' || !path.startsWith('/') || path.includes('..'))) {
      return refuse(403, 'scope-invalid');
    }
    if (who?.id !== manifest.id || who?.version !== manifest.version) return refuse(403, 'connector-not-allowed');
    if (!manifest.egressHosts.includes(new URL(request.url).hostname)) return refuse(403, 'egress-denied');
    return null;
  };
  const fetch = async (url, init = {}) => {
    if (url === 'https://gw.test/connectors') return new Response(JSON.stringify({ connectors: { sample: manifest } }));
    if (url === 'https://gw.test/egress') {
      const body = JSON.parse(init.body);
      egress.push(body);
      const refusal = enforce(body);
      if (refusal) return refusal;
      if (state.refuse) {
        return new Response(JSON.stringify({ error: state.refuse.error, message: state.refuse.error }), { status: state.refuse.status });
      }
      const answer = vendor.handle(body.request);
      return new Response(JSON.stringify(answer));
    }
    return da.fetch(url, init);
  };
  return {
    fetch, runtime, egress, sandboxes, state,
  };
}

export async function readFixture(path) {
  const url = new URL(path, import.meta.url);
  if (isNode) return (await import('node:fs/promises')).readFile(url, 'utf-8');
  return (await fetch(url)).text();
}
