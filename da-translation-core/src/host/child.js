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
export const GATE = `
window.entryLoaded = new Promise((resolve, reject) => {
  const settle = (event, done) => {
    if (event.target.tagName === 'SCRIPT' && event.target.integrity) done();
  };
  document.addEventListener('load', (event) => settle(event, resolve), true);
  document.addEventListener('error', (event) => settle(event, reject), true);
});
`;

export const BOOTSTRAP = `
const { src } = document.querySelector('script[integrity]');
const connector = await window.entryLoaded
  .then(() => import(src))
  .then((module) => module.default, () => null);
const wire = (port) => {
  const waiting = new Map();
  let counter = 0;
  port.onmessage = async ({ data }) => {
    if (data.type === 'reply') {
      waiting.get(data.rid)?.(data.result);
      waiting.delete(data.rid);
      return;
    }
    if (data.type !== 'call') return;
    const host = {
      message: (message) => new Promise((resolve) => {
        counter += 1;
        waiting.set(counter, resolve);
        port.postMessage({ type: 'message', cid: data.id, rid: counter, message });
      }),
    };
    try {
      const method = connector[data.method];
      if (typeof method !== 'function') {
        port.postMessage({ type: 'error', id: data.id, unsupported: true, message: 'unknown method ' + data.method });
        return;
      }
      port.postMessage({ type: 'result', id: data.id, result: await method(data.input, host) });
    } catch (error) {
      port.postMessage({ type: 'error', id: data.id, message: String(error?.message ?? error) });
    }
  };
};
const accept = ({ data, ports, source }) => {
  if (source !== parent || data?.type !== 'init' || !ports[0]) return;
  window.removeEventListener('message', accept);
  wire(ports[0]);
};
window.addEventListener('message', accept);
parent.postMessage({ type: connector ? 'ready' : 'load-error' }, '*');
`;

const SAFE_URL = /^[^\s"'<>;,]+$/;
const INTEGRITY = /^sha(256|384|512)-[A-Za-z0-9+/]+={0,2}$/;

export const isSafeUrl = (value) => {
  if (typeof value !== 'string' || !SAFE_URL.test(value)) return false;
  try {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return url.protocol === 'https:' || (url.protocol === 'http:' && local);
  } catch {
    return false;
  }
};

export const isIntegrity = (value) => typeof value === 'string' && INTEGRITY.test(value);

export const importMapText = ({ url, integrity }) => JSON.stringify({
  integrity: { [url]: integrity },
});

export const inlineScripts = (entry) => [GATE, importMapText(entry), BOOTSTRAP];

export function buildCsp({ folder, hashes }) {
  const sources = hashes.map((hash) => `'sha256-${hash}'`).join(' ');
  return `default-src 'none'; script-src ${sources} ${folder}`;
}

export function buildSrcdoc({
  url, integrity, csp,
}) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><script>${GATE}</script><script type="importmap">${importMapText({ url, integrity })}</script></head><body><script type="module" src="${url}" integrity="${integrity}" crossorigin="anonymous"></script><script type="module">${BOOTSTRAP}</script></body></html>`;
}
