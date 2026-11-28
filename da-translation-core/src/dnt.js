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
export const DNT_CLASS = 'dnt-text';
export const ADDED = 'data-dnt-added';
const TOKEN = '\\{\\{[^{}]+\\}\\}';
const TEXT = 3;
const ELEMENT = 1;
const SKIPPED = new Set(['SCRIPT', 'STYLE']);

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function serialize(doc) {
  if (doc.sourceShape?.html === false && !doc.head?.childNodes.length) return doc.body.outerHTML;
  const doctype = doc.sourceShape?.doctype ? '<!DOCTYPE html>\n' : '';
  return `${doctype}${doc.documentElement.outerHTML}`;
}

function textNodes(root, found = []) {
  [...root.childNodes].forEach((node) => {
    if (node.nodeType === TEXT) found.push(node);
    else if (node.nodeType === ELEMENT && node.getAttribute('translate') !== 'no'
      && !SKIPPED.has(node.nodeName)) textNodes(node, found);
  });
  return found;
}

function wrapMatches(doc, pattern) {
  textNodes(doc.body).forEach((node) => {
    const parts = node.nodeValue.split(pattern);
    if (parts.length === 1) return;
    const parent = node.parentNode;
    parts.forEach((part, index) => {
      if (!part) return;
      if (index % 2) {
        const span = doc.createElement('span');
        span.setAttribute('class', DNT_CLASS);
        span.setAttribute('translate', 'no');
        span.textContent = part;
        parent.insertBefore(span, node);
      } else {
        parent.insertBefore(doc.createTextNode(part), node);
      }
    });
    parent.removeChild(node);
  });
}

export function applyDnt({ merge, html, rules = [] }) {
  const doc = merge.parse(html);
  const literals = [...new Set(rules.filter(Boolean))]
    .sort((a, b) => b.length - a.length).map(escape);
  const pattern = new RegExp(`(${[...literals, TOKEN].join('|')})`, 'g');
  doc.querySelectorAll('code, body > .da-metadata').forEach((el) => {
    if (el.getAttribute('translate') === 'no') return;
    el.setAttribute('translate', 'no');
    el.setAttribute(ADDED, '');
  });
  wrapMatches(doc, pattern);
  return serialize(doc);
}

export function restoreDnt({ merge, html }) {
  const doc = merge.parse(html);
  doc.querySelectorAll(`.${DNT_CLASS}`).forEach((span) => {
    span.parentNode.insertBefore(doc.createTextNode(span.textContent), span);
    span.parentNode.removeChild(span);
  });
  doc.querySelectorAll(`[${ADDED}]`).forEach((el) => {
    el.removeAttribute('translate');
    el.removeAttribute(ADDED);
  });
  return serialize(doc);
}

const URL_ATTRS = ['href', 'src', 'srcset', 'poster', 'action', 'formaction', 'xlink:href', 'data'];
const SAFE_SCHEMES = ['http', 'https', 'mailto', 'tel'];
const DROPPED = ['script', 'iframe', 'object', 'embed'];

export function safeUrl(value) {
  const compact = [...String(value)].filter((char) => char.charCodeAt(0) > 32).join('');
  const scheme = compact.match(/^([a-z][a-z0-9+.-]*):/i);
  return !scheme || SAFE_SCHEMES.includes(scheme[1].toLowerCase());
}

function unsafeAttribute(el, name) {
  if (name.toLowerCase().startsWith('on')) return true;
  return URL_ATTRS.includes(name.toLowerCase()) && !safeUrl(el.getAttribute(name));
}

export function sanitizeTranslated({ merge, html, sourceHtml = null }) {
  const doc = merge.parse(html);
  const source = sourceHtml ? merge.parse(sourceHtml) : null;
  doc.querySelectorAll(DROPPED.join(',')).forEach((el) => el.remove());
  doc.querySelectorAll('body > .da-metadata').forEach((el) => el.remove());
  const counters = new Map();
  doc.body.querySelectorAll('*').forEach((el) => {
    const tag = el.nodeName.toLowerCase();
    const index = counters.get(tag) ?? 0;
    counters.set(tag, index + 1);
    [...el.attributes].map((attribute) => attribute.name)
      .filter((name) => unsafeAttribute(el, name))
      .forEach((name) => {
        el.removeAttribute(name);
        const original = source?.body.querySelectorAll(tag)[index]?.getAttribute(name);
        if (original && !name.toLowerCase().startsWith('on') && safeUrl(original)) {
          el.setAttribute(name, original);
        }
      });
  });
  const metadata = source?.querySelector('body > .da-metadata');
  if (metadata) {
    const copy = doc.importNode ? doc.importNode(metadata, true) : metadata.cloneNode(true);
    const footer = doc.querySelector('body > footer');
    if (footer) doc.body.insertBefore(copy, footer);
    else doc.body.append(copy);
  }
  return serialize(doc);
}
