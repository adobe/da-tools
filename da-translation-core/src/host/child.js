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
export const BOOTSTRAP = `
const { src } = document.querySelector('script[integrity]');
const connector = await import(src).then((module) => module.default, () => null);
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
      if (typeof method !== 'function') throw new Error('unknown method ' + data.method);
      port.postMessage({ type: 'result', id: data.id, result: await method(data.input, host) });
    } catch (error) {
      port.postMessage({ type: 'error', id: data.id, message: String(error?.message ?? error) });
    }
  };
};
window.addEventListener('message', ({ data, ports }) => {
  if (data?.type === 'init' && ports[0]) wire(ports[0]);
});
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

export function buildCsp({ folder, bootHash }) {
  return `default-src 'none'; script-src 'sha256-${bootHash}' ${folder}`;
}

export function buildSrcdoc({
  url, integrity, csp,
}) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"></head><body><script type="module" src="${url}" integrity="${integrity}" crossorigin="anonymous"></script><script type="module">${BOOTSTRAP}</script></body></html>`;
}
