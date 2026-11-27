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
import {
  entryLocation, hostMatches, outcomeFor, gatewayError, byteLength, MESSAGE_TYPES, METHODS,
} from '../src/host/protocol.js';
import {
  buildCsp, buildSrcdoc, isSafeUrl, isIntegrity, BOOTSTRAP,
} from '../src/host/child.js';

const manifest = {
  id: 'sample', version: '1.0.0', entry: 'connector.js', integrity: 'sha384-abc+/=',
};

describe('host protocol', () => {
  it('has a closed set of message types and the contract methods', () => {
    expect(MESSAGE_TYPES).to.deep.equal(['egress', 'upload', 'log']);
    expect(METHODS).to.have.members(['languages', 'submit', 'reconcile', 'status', 'fetch', 'cancel']);
  });

  it('points at the exact package version on jsDelivr, scoped to that package path', () => {
    const location = entryLocation(manifest);
    expect(location.url).to.equal('https://cdn.jsdelivr.net/npm/@adobe/aem-translation-connector-sample@1.0.0/dist/connector.js');
    expect(location.folder).to.equal('https://cdn.jsdelivr.net/npm/@adobe/aem-translation-connector-sample@1.0.0/');
  });

  it('uses the dev base URL, as a plain base or a template, and scopes the CSP to its folder', () => {
    expect(entryLocation(manifest, { devBaseUrl: 'https://gw.example.com/dev-connectors/' })).to.deep.equal({
      url: 'https://gw.example.com/dev-connectors/sample/1.0.0/connector.js',
      folder: 'https://gw.example.com/dev-connectors/sample/1.0.0/',
    });
    expect(entryLocation(manifest, { devBaseUrl: 'http://localhost:8000/x/{id}@{version}/dist/{entry}' })).to.deep.equal({
      url: 'http://localhost:8000/x/sample@1.0.0/dist/connector.js',
      folder: 'http://localhost:8000/x/sample@1.0.0/dist/',
    });
  });

  it('rejects manifest fields that could break out of the URL or the markup', () => {
    ['a"b', 'a b', '../x', '', 'A', 'a;b'].forEach((id) => {
      expect(entryLocation({ ...manifest, id }), id).to.equal(null);
    });
    expect(entryLocation({ ...manifest, entry: '../x.js' })).to.equal(null);
    expect(entryLocation({ ...manifest, version: '1 2' })).to.equal(null);
  });

  it('accepts only https URLs, and http only for localhost', () => {
    expect(isSafeUrl('https://cdn.jsdelivr.net/npm/x/')).to.equal(true);
    expect(isSafeUrl('http://localhost:8000/x.js')).to.equal(true);
    expect(isSafeUrl('http://example.com/x.js')).to.equal(false);
    expect(isSafeUrl('https://a.com/x"y')).to.equal(false);
    expect(isSafeUrl('https://a.com/x y')).to.equal(false);
    expect(isSafeUrl('javascript:alert(1)')).to.equal(false);
    expect(isSafeUrl(undefined)).to.equal(false);
  });

  it('validates integrity values', () => {
    expect(isIntegrity('sha384-YkSnem/1c66adKoI2Wmbsa/JIslfmt9PvWc3+HfeG+fZU1dRPKmRnHTJUa0arNHx')).to.equal(true);
    expect(isIntegrity('md5-abc')).to.equal(false);
    expect(isIntegrity('sha384-a"b')).to.equal(false);
    expect(isIntegrity(null)).to.equal(false);
  });

  it('builds the CSP: nothing allowed except the bootstrap hash and the connector folder', () => {
    const csp = buildCsp({ folder: 'https://cdn.jsdelivr.net/npm/p@1/', hashes: ['A=', 'B='] });
    expect(csp).to.equal("default-src 'none'; script-src 'sha256-A=' 'sha256-B=' https://cdn.jsdelivr.net/npm/p@1/");
    expect(csp).to.not.include('unsafe');
    expect(csp).to.not.include('connect-src');
  });

  it('builds the srcdoc with the integrity attribute, the CSP and the bootstrap', () => {
    const doc = buildSrcdoc({ url: 'https://x.example/a.js', integrity: 'sha384-abc', csp: "default-src 'none'" });
    expect(doc).to.include('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">');
    expect(doc).to.include('<script type="module" src="https://x.example/a.js" integrity="sha384-abc" crossorigin="anonymous"></script>');
    expect(doc).to.include(`<script type="module">${BOOTSTRAP}</script>`);
    expect(doc).to.include('<script type="importmap">{"integrity":{"https://x.example/a.js":"sha384-abc"}}</script>');
    expect(doc.indexOf('importmap')).to.be.lessThan(doc.indexOf('type="module"'));
  });

  it('matches signed URL hosts with one wildcard level', () => {
    expect(hostMatches('a.blob.core.windows.net', ['*.blob.core.windows.net'])).to.equal(true);
    expect(hostMatches('blob.core.windows.net', ['*.blob.core.windows.net'])).to.equal(false);
    expect(hostMatches('x.example.com', ['x.example.com'])).to.equal(true);
    expect(hostMatches('evil.com', ['x.example.com'])).to.equal(false);
    expect(hostMatches('x.com', undefined)).to.equal(false);
  });

  it('maps gateway errors to item outcomes', () => {
    expect(outcomeFor('forbidden-target')).to.deep.equal({ state: 'forbidden', reason: 'forbidden-target' });
    expect(outcomeFor('connector-not-allowed')).to.deep.equal({ state: 'blocked', reason: 'connector-not-allowed' });
    expect(outcomeFor('egress-denied')).to.deep.equal({ state: 'failed', reason: 'egress-denied' });
    expect(outcomeFor('secret-missing').state).to.equal('blocked');
    expect(outcomeFor('unauthenticated').state).to.equal(null);
    expect(outcomeFor('rate-limited').state).to.equal(null);
    expect(outcomeFor('vendor-timeout')).to.deep.equal({ state: 'failed', reason: 'vendor-error' });
    expect(outcomeFor('scope-invalid').state).to.equal('blocked');
    expect(outcomeFor('invalid-request').state).to.equal('failed');
    expect(outcomeFor('backend-error').state).to.equal(null);
    expect(outcomeFor('nonsense')).to.equal(null);
  });

  it('parses gateway error bodies of several shapes', async () => {
    const make = (status, body, headers = {}) => new Response(body === undefined ? '' : JSON.stringify(body), { status, headers });
    expect(await gatewayError(make(403, { error: { code: 'egress-denied', message: 'no' } }))).to.deep.equal({ code: 'egress-denied', message: 'no', status: 403 });
    expect(await gatewayError(make(403, { code: 'forbidden-target', message: 'x' }))).to.include({ code: 'forbidden-target' });
    expect(await gatewayError(make(409, { error: 'secret-missing' }))).to.include({ code: 'secret-missing' });
    expect(await gatewayError(make(429, undefined, { 'retry-after': '12' }))).to.include({ code: 'rate-limited', retryAfter: 12 });
    expect(await gatewayError(make(401))).to.include({ code: 'unauthenticated' });
    expect(await gatewayError(make(502))).to.include({ code: 'vendor-unreachable' });
    expect(await gatewayError(make(500))).to.include({ code: 'vendor-error' });
  });

  it('measures serialized size', () => {
    expect(byteLength({ a: 'é' })).to.equal(JSON.stringify({ a: 'é' }).length + 1);
  });
});
