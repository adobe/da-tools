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
import { expect } from './helpers.js';
import createConnectorHost from '../src/host/host.js';

const manifest = (extra = {}) => ({
  id: 'sample',
  version: '1.0.0',
  entry: 'connector.js',
  integrity: 'sha384-YkSnem/1c66adKoI2Wmbsa/JIslfmt9PvWc3+HfeG+fZU1dRPKmRnHTJUa0arNHx',
  auth: { profile: 'api-key-header' },
  ...extra,
});

function setup({
  connector = {}, manifests = { sample: manifest() }, gateway = {}, host = {}, now = { t: 1000 },
} = {}) {
  const requests = [];
  const sandboxes = [];
  const fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, method: init.method ?? 'GET', body });
    if (url.endsWith('/connectors')) {
      return gateway.connectors ? gateway.connectors() : new Response(JSON.stringify({ connectors: manifests }));
    }
    if (url.endsWith('/egress')) {
      return gateway.egress ? gateway.egress(body) : new Response(JSON.stringify({ status: 200, headers: { 'x-a': 'b' }, body: 'ok' }));
    }
    return new Response('', { status: 404 });
  };
  const runtime = {
    createSandbox: async (options) => {
      const sandbox = {
        options,
        killed: false,
        async call({ method, input, onMessage }) {
          const fn = connector[method];
          if (!fn) return { type: 'error', unsupported: true, message: `unknown method ${method}` };
          try {
            return { type: 'result', result: await fn(input, { message: onMessage }) };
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
  const logs = [];
  const created = createConnectorHost({
    org: 'org',
    gateway: 'https://gw.example.com/',
    fetch,
    runtime,
    clock: () => now.t,
    log: (name, data) => logs.push([name, data]),
    ...host,
  });
  return {
    host: created, requests, sandboxes, logs, now,
  };
}

const scope = { site: 'site', locations: ['/de'] };

describe('connector host manifests', () => {
  it('reads the installed manifests from the gateway and caches them briefly', async () => {
    const { host, requests, now } = setup();
    const first = await host.manifests();
    expect(first.ok).to.equal(true);
    expect(first.connectors.sample.version).to.equal('1.0.0');
    await host.manifests();
    expect(requests.filter((entry) => entry.url.endsWith('/connectors'))).to.have.length(1);
    expect(requests[0].url).to.equal('https://gw.example.com/connectors');
    now.t += 61000;
    await host.manifests();
    expect(requests.filter((entry) => entry.url.endsWith('/connectors'))).to.have.length(2);
    await host.manifests(true);
    expect(requests.filter((entry) => entry.url.endsWith('/connectors'))).to.have.length(3);
  });

  it('drops manifests without a valid integrity or entry', async () => {
    const { host } = setup({ manifests: { good: manifest({ id: 'good' }), bad: manifest({ id: 'bad', integrity: 'nope' }), worse: { id: 'worse' } } });
    expect(Object.keys((await host.manifests()).connectors)).to.deep.equal(['good']);
  });

  it('reports connector-unavailable when the gateway fails or cannot be reached', async () => {
    const failing = setup({ gateway: { connectors: () => new Response('', { status: 500 }) } });
    expect((await failing.host.manifests()).error.code).to.equal('connector-unavailable');
    const offline = setup({ gateway: { connectors: () => { throw new Error('offline'); } } });
    expect((await offline.host.manifests()).error.code).to.equal('connector-unavailable');
  });
});

describe('connector host calls', () => {
  it('runs a method and returns the result', async () => {
    const { host, sandboxes } = setup({ connector: { languages: async ({ options }) => ({ pairs: 'any', options }) } });
    const result = await host.call({
      connector: 'sample', method: 'languages', input: { options: { project: 'demo' } }, scope,
    });
    expect(result).to.deep.equal({ ok: true, result: { pairs: 'any', options: { project: 'demo' } }, warnings: [], gatewayErrors: [] });
    expect(sandboxes[0].options.url).to.equal('https://cdn.jsdelivr.net/npm/@adobe/aem-translation-connector-sample@1.0.0/dist/connector.js');
    expect(sandboxes[0].options.integrity).to.equal(manifest().integrity);
  });

  it('refuses unknown methods, unknown connectors and empty scopes', async () => {
    const { host } = setup();
    expect((await host.call({ connector: 'sample', method: 'eval', scope })).error.code).to.equal('unsupported-message');
    expect((await host.call({ connector: 'nope', method: 'languages', scope })).error.code).to.equal('connector-unavailable');
    expect((await host.call({ connector: 'sample', method: 'languages', scope: { site: 's', locations: [] } })).error.code).to.equal('scope-required');
    expect((await host.call({ connector: 'sample', method: 'languages' })).error.code).to.equal('scope-required');
  });

  it('reports a method the connector does not implement as not-implemented', async () => {
    const { host } = setup({ connector: {} });
    expect((await host.call({ connector: 'sample', method: 'reconcile', scope })).error.code).to.equal('not-implemented');
  });

  it('reuses one sandbox per connector version and replaces it on a new version', async () => {
    const live = { sample: manifest() };
    const { host, sandboxes } = setup({ connector: { languages: async () => ({ pairs: 'any' }) }, manifests: live, host: { manifestTtlMs: 0 } });
    await host.call({ connector: 'sample', method: 'languages', scope });
    await host.call({ connector: 'sample', method: 'languages', scope });
    expect(sandboxes).to.have.length(1);
    live.sample = manifest({ version: '1.0.1' });
    await host.call({ connector: 'sample', method: 'languages', scope });
    expect(sandboxes).to.have.length(2);
    expect(sandboxes[0].killed).to.equal(true);
  });

  it('refuses a manifest with an unsafe entry', async () => {
    const { host, sandboxes } = setup({ manifests: { sample: manifest({ entry: '../evil.js' }) } });
    const result = await host.call({ connector: 'sample', method: 'languages', scope });
    expect(result.error.code).to.equal('connector-unavailable');
    expect(sandboxes).to.have.length(0);
  });

  it('passes the dev base URL to the runtime in place of jsDelivr', async () => {
    const { host, sandboxes } = setup({
      connector: { languages: async () => ({ pairs: 'any' }) },
      host: { devBaseUrl: 'https://gw.example.com/dev-connectors' },
    });
    await host.call({ connector: 'sample', method: 'languages', scope });
    expect(sandboxes[0].options).to.include({
      url: 'https://gw.example.com/dev-connectors/sample/1.0.0/connector.js',
      folder: 'https://gw.example.com/dev-connectors/sample/1.0.0/',
      integrity: manifest().integrity,
    });
  });

  it('returns a connector error as is', async () => {
    const { host } = setup({ connector: { status: async () => ({ error: { code: 'not-found', message: 'gone' } }) } });
    const result = await host.call({ connector: 'sample', method: 'status', scope });
    expect(result).to.deep.include({ ok: false });
    expect(result.error).to.deep.equal({ code: 'not-found', message: 'gone' });
  });

  it('turns a thrown connector error into vendor-error', async () => {
    const { host } = setup({ connector: { status: async () => { throw new Error('boom'); } } });
    const result = await host.call({ connector: 'sample', method: 'status', scope });
    expect(result.error).to.deep.equal({ code: 'vendor-error', message: 'boom' });
  });

  it('rejects state over 64 KB', async () => {
    const { host } = setup({ connector: { submit: async () => ({ state: { big: 'x'.repeat(70000) }, jobs: [] }) } });
    expect((await host.call({ connector: 'sample', method: 'submit', scope })).error.code).to.equal('payload-too-large');
  });

  it('kills the sandbox after a timeout and creates a new one for the next call', async () => {
    const { host, sandboxes } = setup({
      connector: { status: async () => new Promise(() => {}), languages: async () => ({ pairs: 'any' }) },
      host: { timeoutMs: 20 },
    });
    const result = await host.call({ connector: 'sample', method: 'status', scope });
    expect(result.error.code).to.equal('timeout');
    expect(sandboxes[0].killed).to.equal(true);
    const next = await host.call({ connector: 'sample', method: 'languages', scope });
    expect(next.ok).to.equal(true);
    expect(sandboxes).to.have.length(2);
  });

  it('kills every sandbox on dispose', async () => {
    const { host, sandboxes } = setup({ connector: { languages: async () => ({ pairs: 'any' }) } });
    await host.call({ connector: 'sample', method: 'languages', scope });
    host.dispose();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(sandboxes[0].killed).to.equal(true);
  });
});

describe('connector host egress', () => {
  const egressCall = (extra = {}) => async (input, host) => host.message({
    type: 'egress', url: 'https://api.sample.example.com/v1/x', method: 'POST', headers: { a: 'b' }, body: '{}', ...extra,
  });

  it('forwards to POST /egress with the connector, the scope, and the deadline', async () => {
    const { host, requests } = setup({ connector: { status: egressCall() } });
    const result = await host.call({ connector: 'sample', method: 'status', scope, timeoutMs: 5000 });
    expect(result.result).to.deep.equal({ status: 200, headers: { 'x-a': 'b' }, body: 'ok' });
    const sent = requests.find((entry) => entry.url.endsWith('/egress'));
    expect(sent.method).to.equal('POST');
    expect(sent.body).to.deep.equal({
      connector: { id: 'sample', version: '1.0.0' },
      scope: { org: 'org', site: 'site', locations: ['/de'] },
      request: {
        url: 'https://api.sample.example.com/v1/x', method: 'POST', headers: { a: 'b' }, body: '{}',
      },
      deadlineMs: 5000,
    });
  });

  it('passes the time left in the call as deadlineMs', async () => {
    const now = { t: 1000 };
    const { host, requests } = setup({
      now,
      connector: {
        status: async (input, h) => {
          now.t += 1500;
          return h.message({ type: 'egress', url: 'https://api.sample.example.com/x', method: 'GET' });
        },
      },
    });
    await host.call({ connector: 'sample', method: 'status', scope, timeoutMs: 5000 });
    expect(requests.find((entry) => entry.url.endsWith('/egress')).body.deadlineMs).to.equal(3500);
  });

  it('keeps the base64 marker and returns it from the response', async () => {
    const { host, requests } = setup({
      connector: { status: egressCall({ body: 'AAEC', bodyEncoding: 'base64' }) },
      gateway: { egress: () => new Response(JSON.stringify({ status: 200, headers: {}, body: 'BQ==', bodyEncoding: 'base64' })) },
    });
    const result = await host.call({ connector: 'sample', method: 'status', scope });
    expect(result.result.bodyEncoding).to.equal('base64');
    expect(requests.find((entry) => entry.url.endsWith('/egress')).body.request.bodyEncoding).to.equal('base64');
  });

  it('never lets the connector set the scope or the connector id', async () => {
    const { host, requests } = setup({
      connector: { status: egressCall({ scope: { site: 'evil', locations: ['/x'] }, connector: { id: 'other' }, vendorSession: 'steal' }) },
    });
    await host.call({ connector: 'sample', method: 'status', scope });
    const sent = requests.find((entry) => entry.url.endsWith('/egress')).body;
    expect(sent.scope).to.deep.equal({ org: 'org', site: 'site', locations: ['/de'] });
    expect(sent.connector.id).to.equal('sample');
    expect(sent.vendorSession).to.equal(undefined);
  });

  it('collects warnings from the gateway', async () => {
    const { host } = setup({
      connector: { status: egressCall() },
      gateway: { egress: () => new Response(JSON.stringify({ status: 200, headers: {}, body: '', warnings: ['secret-key-deprecated'] })) },
    });
    const result = await host.call({ connector: 'sample', method: 'status', scope });
    expect(result.warnings).to.deep.equal(['secret-key-deprecated']);
  });

  it('hands gateway refusals to the connector as errors', async () => {
    const cases = [
      [403, { error: { code: 'forbidden-target', message: 'no' } }, 'forbidden-target'],
      [403, { error: { code: 'connector-not-allowed', message: 'no' } }, 'connector-not-allowed'],
      [409, { error: { code: 'secret-missing', message: 'no' } }, 'secret-missing'],
      [413, null, 'payload-too-large'],
      [401, null, 'unauthenticated'],
      [502, null, 'vendor-unreachable'],
    ];
    await Promise.all(cases.map(async ([status, body, code]) => {
      const { host } = setup({
        connector: { status: async (input, h) => h.message({ type: 'egress', url: 'https://api.sample.example.com/x' }) },
        gateway: { egress: () => new Response(body ? JSON.stringify(body) : '', { status }) },
      });
      const result = await host.call({ connector: 'sample', method: 'status', scope });
      expect(result.error.code, code).to.equal(code);
    }));
  });

  it('records gateway refusals on the call result even when the connector hides them', async () => {
    const { host } = setup({
      connector: {
        status: async (input, h) => {
          await h.message({ type: 'egress', url: 'https://api.sample.example.com/x' });
          return { state: {}, items: [] };
        },
      },
      gateway: { egress: () => new Response(JSON.stringify({ error: 'secret-missing', message: 'no' }), { status: 409 }) },
    });
    const result = await host.call({ connector: 'sample', method: 'status', scope });
    expect(result.ok).to.equal(true);
    expect(result.gatewayErrors).to.deep.equal([{
      code: 'secret-missing', status: 409, message: 'no', outcome: { state: 'blocked', reason: 'secret-missing' },
    }]);
  });

  it('records gateway refusals on a failed call too', async () => {
    const { host } = setup({
      connector: { status: async (input, h) => h.message({ type: 'egress', url: 'https://api.sample.example.com/x' }) },
      gateway: { egress: () => new Response('', { status: 429, headers: { 'retry-after': '3' } }) },
    });
    const result = await host.call({ connector: 'sample', method: 'status', scope });
    expect(result.ok).to.equal(false);
    expect(result.gatewayErrors[0]).to.deep.include({ code: 'rate-limited', status: 429, retryAfter: 3 });
    expect(result.gatewayErrors[0].outcome).to.deep.equal({ state: null, reason: 'rate-limited' });
  });

  it('keeps Retry-After on a rate limit', async () => {
    const { host } = setup({
      connector: { status: egressCall() },
      gateway: { egress: () => new Response('', { status: 429, headers: { 'retry-after': '30' } }) },
    });
    const result = await host.call({ connector: 'sample', method: 'status', scope });
    expect(result.error).to.include({ code: 'rate-limited', retryAfter: 30 });
  });

  it('reports a network failure to the gateway as vendor-error', async () => {
    const { host } = setup({
      connector: { status: egressCall() },
      gateway: { egress: () => { throw new Error('offline'); } },
    });
    const result = await host.call({ connector: 'sample', method: 'status', scope });
    expect(result.error.code).to.equal('vendor-error');
  });

  it('rejects malformed egress messages and over-large bodies', async () => {
    const { host, requests } = setup({
      connector: {
        status: async (input, h) => ({
          bad: await h.message({ type: 'egress', url: 5 }),
          encoding: await h.message({ type: 'egress', url: 'https://a.example.com/x', bodyEncoding: 'hex' }),
          big: await h.message({ type: 'egress', url: 'https://a.example.com/x', body: 'x'.repeat(10 * 1024 * 1024 + 1) }),
        }),
      },
    });
    const { result } = await host.call({ connector: 'sample', method: 'status', scope });
    expect(result.bad.error.code).to.equal('unsupported-message');
    expect(result.encoding.error.code).to.equal('unsupported-message');
    expect(result.big.error.code).to.equal('payload-too-large');
    expect(requests.filter((entry) => entry.url.endsWith('/egress'))).to.have.length(0);
  });

  it('rejects message types outside the closed set', async () => {
    const { host } = setup({
      connector: {
        status: async (input, h) => ({
          a: await h.message({ type: 'fetch', url: 'https://a.example.com' }),
          b: await h.message('egress'),
          c: await h.message({}),
        }),
      },
    });
    const { result } = await host.call({ connector: 'sample', method: 'status', scope });
    ['a', 'b', 'c'].forEach((key) => expect(result[key].error.code).to.equal('unsupported-message'));
  });

  it('adds the vendor session for user-session connectors only, and asks for sign-in without one', async () => {
    const live = { sample: manifest({ auth: { profile: 'user-session' } }) };
    const { host, requests } = setup({ connector: { status: egressCall() }, manifests: live });
    const missing = await host.call({ connector: 'sample', method: 'status', scope });
    expect(missing.error.code).to.equal('vendor-sign-in-required');
    const signedIn = await host.call({ connector: 'sample', method: 'status', scope, vendorSession: 'tok' });
    expect(signedIn.ok).to.equal(true);
    expect(requests.find((entry) => entry.url.endsWith('/egress')).body.vendorSession).to.equal('tok');
  });

  it('reads vendor sessions from the injected store', async () => {
    const live = { sample: manifest({ auth: { profile: 'user-session' } }) };
    const { host, requests } = setup({
      connector: { status: egressCall() }, manifests: live, host: { vendorSessions: (id) => (id === 'sample' ? 'stored' : null) },
    });
    await host.call({ connector: 'sample', method: 'status', scope });
    expect(requests.find((entry) => entry.url.endsWith('/egress')).body.vendorSession).to.equal('stored');
  });
});

describe('connector host upload and log', () => {
  const upload = (url) => async (input, h) => h.message({
    type: 'upload', itemId: 'a1', url, method: 'PUT', headers: { 'x-ms-blob-type': 'BlockBlob' },
  });

  it('sends asset bytes to a signedUrlHosts host without credentials and without the gateway', async () => {
    const sent = [];
    const rawFetch = async (url, init) => {
      sent.push({ url, init });
      return new Response('', { status: 201, headers: { etag: 'x' } });
    };
    const { host, requests } = setup({
      connector: { submit: upload('https://acct.blob.core.windows.net/c/a1?sig=1') },
      manifests: { sample: manifest({ signedUrlHosts: ['*.blob.core.windows.net'] }) },
      host: { rawFetch },
    });
    const bytes = new Uint8Array([1, 2, 3]);
    const result = await host.call({
      connector: 'sample', method: 'submit', scope, assets: { read: async (id) => (id === 'a1' ? { bytes, contentType: 'image/png' } : null) },
    });
    expect(result.result.status).to.equal(201);
    expect(result.result.headers.etag).to.equal('x');
    expect(sent[0].init).to.include({ method: 'PUT', credentials: 'omit', body: bytes });
    expect(sent[0].init.headers['content-type']).to.equal('image/png');
    expect(requests.filter((entry) => entry.url.endsWith('/egress'))).to.have.length(0);
  });

  it('refuses hosts outside signedUrlHosts, non-https URLs, and missing bytes', async () => {
    const rawFetch = async () => { throw new Error('must not be called'); };
    const live = { sample: manifest({ signedUrlHosts: ['*.blob.core.windows.net'] }) };
    const denied = setup({ connector: { submit: upload('https://evil.example.com/x') }, manifests: live, host: { rawFetch } });
    const assets = { read: async () => ({ bytes: new Uint8Array(1) }) };
    expect((await denied.host.call({ connector: 'sample', method: 'submit', scope, assets })).error.code).to.equal('egress-denied');
    const plain = setup({ connector: { submit: upload('http://a.blob.core.windows.net/x') }, manifests: live, host: { rawFetch } });
    expect((await plain.host.call({ connector: 'sample', method: 'submit', scope, assets })).error.code).to.equal('egress-denied');
    const none = setup({ connector: { submit: upload('https://a.blob.core.windows.net/x') }, manifests: live, host: { rawFetch } });
    expect((await none.host.call({ connector: 'sample', method: 'submit', scope })).error.code).to.equal('not-found');
    const bad = setup({ connector: { submit: upload('not a url') }, manifests: live, host: { rawFetch } });
    expect((await bad.host.call({ connector: 'sample', method: 'submit', scope, assets })).error.code).to.equal('unsupported-message');
  });

  it('logs without content, and drops oversized data', async () => {
    const { host, logs } = setup({
      connector: {
        status: async (input, h) => {
          await h.message({ type: 'log', level: 'info', message: 'hi', data: { n: 1 } });
          await h.message({ type: 'log', level: 'warn', message: 'big', data: { text: 'x'.repeat(5000) } });
          return { state: {}, items: [] };
        },
      },
    });
    await host.call({ connector: 'sample', method: 'status', scope });
    const entries = logs.filter(([name]) => name === 'connector-log').map(([, data]) => data);
    expect(entries[0]).to.deep.include({ connector: 'sample', level: 'info', message: 'hi', data: { n: 1 } });
    expect(entries[1].data).to.equal(undefined);
  });
});
