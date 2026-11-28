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
import { expect } from '../helpers.js';
import createConnectorHost from '../../src/host/host.js';
import createBrowserRuntime from '../../src/host/browser-runtime.js';

const { origin } = window.location;
const base = `${origin}/test/fixtures`;

const sri = async (text) => {
  const digest = await crypto.subtle.digest('SHA-384', new TextEncoder().encode(text));
  return `sha384-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
};

const readText = async (path) => (await fetch(`${base}/${path}`)).text();

const scope = { site: 'site', locations: ['/de'] };

async function setup({ manifests, egress, hostOptions = {} }) {
  const requests = [];
  const fetchStub = async (url, init = {}) => {
    if (url.endsWith('/connectors')) return new Response(JSON.stringify({ connectors: manifests }));
    const body = JSON.parse(init.body);
    requests.push(body);
    return egress(body);
  };
  const host = createConnectorHost({
    org: 'org',
    gateway: 'https://gw.example.com',
    fetch: fetchStub,
    runtime: createBrowserRuntime({ document }),
    devBaseUrl: base,
    ...hostOptions,
  });
  return { host, requests };
}

const frames = () => document.querySelectorAll('iframe').length;

describe('browser connector host', () => {
  let host;
  afterEach(() => host?.dispose());

  it('has a sample fixture whose pinned hash matches its bytes', async () => {
    const manifest = JSON.parse(await readText('sample/1.0.0/connector.json'));
    expect(await sri(await readText('sample/1.0.0/connector.js'))).to.equal(manifest.integrity);
  });

  it('runs the sample connector in a sandboxed iframe and forwards its egress to the gateway', async () => {
    const manifest = JSON.parse(await readText('sample/1.0.0/connector.json'));
    const setupResult = await setup({
      manifests: { sample: manifest },
      egress: () => new Response(JSON.stringify({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pairs: [{ from: 'en', to: ['de', 'fr'] }] }),
      })),
    });
    ({ host } = setupResult);
    const result = await host.call({
      connector: 'sample', method: 'languages', input: { options: { project: 'demo' } }, scope,
    });
    expect(result.ok, JSON.stringify(result)).to.equal(true);
    expect(result.result).to.deep.equal({ pairs: [{ source: 'en', targets: ['de', 'fr'] }] });
    expect(setupResult.requests).to.have.length(1);
    expect(setupResult.requests[0]).to.deep.include({
      connector: { id: 'sample', version: '1.0.0' },
      scope: { org: 'org', site: 'site', locations: ['/de'] },
    });
    expect(setupResult.requests[0].request).to.deep.include({
      url: 'https://api.sample.example.com/v1/projects/demo/languages', method: 'GET',
    });
    expect(setupResult.requests[0].deadlineMs).to.be.within(1, 30000);
    const iframe = document.querySelector('iframe');
    expect(iframe.getAttribute('sandbox')).to.equal('allow-scripts');
    expect(iframe.getAttribute('srcdoc')).to.include(`integrity="${manifest.integrity}"`);
    expect(iframe.getAttribute('srcdoc')).to.include("default-src 'none'");
    expect(iframe.getAttribute('srcdoc')).to.include('script-src \'sha256-');
  });

  it('reuses the iframe across calls', async () => {
    const manifest = JSON.parse(await readText('sample/1.0.0/connector.json'));
    ({ host } = await setup({
      manifests: { sample: manifest },
      egress: () => new Response(JSON.stringify({ status: 200, headers: {}, body: JSON.stringify({ pairs: [] }) })),
    }));
    const call = () => host.call({
      connector: 'sample', method: 'languages', input: { options: { project: 'demo' } }, scope,
    });
    expect((await call()).ok).to.equal(true);
    expect((await call()).ok).to.equal(true);
    expect(frames()).to.equal(1);
  });

  it('refuses to run a bundle whose bytes do not match the pinned hash', async () => {
    const manifest = JSON.parse(await readText('sample/1.0.0/connector.json'));
    ({ host } = await setup({
      manifests: { sample: { ...manifest, integrity: `sha384-${'A'.repeat(64)}` } },
      egress: () => new Response('{}'),
    }));
    const result = await host.call({ connector: 'sample', method: 'languages', input: { options: { project: 'demo' } }, scope });
    expect(result.ok).to.equal(false);
    expect(result.error.code).to.equal('connector-unavailable');
    expect(frames()).to.equal(0);
  });

  it('never runs a bundle that fails its integrity check, even when the server sends no-store', async () => {
    const noStore = 'http://localhost:8003';
    const served = await fetch(`${noStore}/nostore/1.0.0/connector.js`);
    expect(served.headers.get('cache-control')).to.equal('no-store');
    const ran = [];
    const listen = (event) => {
      if (event.data?.type === 'nostore-ran') ran.push(event.data);
    };
    window.addEventListener('message', listen);
    ({ host } = await setup({
      manifests: { nostore: { id: 'nostore', version: '1.0.0', entry: 'connector.js', integrity: `sha384-${'A'.repeat(64)}` } },
      egress: () => new Response('{}'),
      hostOptions: { devBaseUrl: noStore },
    }));
    const result = await host.call({ connector: 'nostore', method: 'languages', input: {}, scope });
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    window.removeEventListener('message', listen);
    expect(result.error.code).to.equal('connector-unavailable');
    expect(ran).to.deep.equal([]);
  });

  it('isolates the connector: no network, storage, cookies, parent access, or other scripts', async () => {
    const text = await readText('probe/1.0.0/connector.js');
    const manifest = {
      id: 'probe', version: '1.0.0', entry: 'connector.js', integrity: await sri(text),
    };
    const requests = [];
    ({ host } = await setup({
      manifests: { probe: manifest },
      egress: (body) => { requests.push(body); return new Response('{}'); },
    }));
    const result = await host.call({
      connector: 'probe', method: 'status', input: { sibling: `${base}/sample/1.0.0/connector.js` }, scope,
    });
    expect(result.ok, JSON.stringify(result)).to.equal(true);
    const probe = result.result.state;
    expect(probe.fetch).to.match(/^blocked/);
    expect(probe.storage).to.match(/^blocked/);
    expect(probe.parent).to.match(/^blocked/);
    expect(probe.cookie).to.match(/^blocked/);
    expect(probe.origin).to.equal('null');
    expect(probe.sibling).to.match(/^blocked/);
    expect(probe.unsupported.error.code).to.equal('unsupported-message');
    expect(requests).to.have.length(0);
  });

  it('kills the iframe on a timeout and builds a new one for the next call', async () => {
    const text = await readText('probe/1.0.0/connector.js');
    const manifest = {
      id: 'probe', version: '1.0.0', entry: 'connector.js', integrity: await sri(text),
    };
    ({ host } = await setup({
      manifests: { probe: manifest },
      egress: () => new Response('{}'),
      hostOptions: { timeoutMs: 300 },
    }));
    const slow = await host.call({ connector: 'probe', method: 'submit', input: {}, scope });
    expect(slow.error.code).to.equal('timeout');
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(frames()).to.equal(0);
    const next = await host.call({ connector: 'probe', method: 'languages', input: {}, scope });
    expect(next.ok).to.equal(true);
    expect(frames()).to.equal(1);
    const missing = await host.call({ connector: 'probe', method: 'reconcile', input: {}, scope });
    expect(missing.error.code).to.equal('not-implemented');
  });

  it('accepts exactly one init message', async () => {
    const text = await readText('probe/1.0.0/connector.js');
    ({ host } = await setup({
      manifests: { probe: { id: 'probe', version: '1.0.0', entry: 'connector.js', integrity: await sri(text) } },
      egress: () => new Response('{}'),
    }));
    await host.call({ connector: 'probe', method: 'languages', input: {}, scope });
    const channel = new MessageChannel();
    const replies = [];
    channel.port1.onmessage = ({ data }) => replies.push(data);
    document.querySelector('iframe').contentWindow.postMessage({ type: 'init' }, '*', [channel.port2]);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    channel.port1.postMessage({ type: 'call', id: 1, method: 'languages', input: {} });
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    expect(replies).to.deep.equal([]);
  });

  it('removes its iframes on dispose', async () => {
    const text = await readText('probe/1.0.0/connector.js');
    ({ host } = await setup({
      manifests: { probe: { id: 'probe', version: '1.0.0', entry: 'connector.js', integrity: await sri(text) } },
      egress: () => new Response('{}'),
    }));
    await host.call({ connector: 'probe', method: 'languages', input: {}, scope });
    expect(frames()).to.equal(1);
    host.dispose();
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(frames()).to.equal(0);
  });
});
