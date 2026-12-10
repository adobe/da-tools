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
import '../src/utils/object_hash.js';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const COMMENT_NODE = 8;
const HASH_LENGTH = 12;
const HLX_AEM_URL_REGEX = /\.hlx\.page\/|\.hlx\.live\/|\.aem\.page\//g;

const hashContent = (content) => globalThis.objectHash(content);

const sectionBlock = {
  isSection: true,
  outerHTML: 'spoofedSectionHtml',
};

const findConfigValue = (json, key) => {
  const foundRow = json?.config?.data.find((row) => row.key === key);
  return foundRow?.value;
};

function trimTextNodes(node) {
  if (node.nodeType === TEXT_NODE) {
    node.textContent = node.textContent.trim();
  } else if (node.nodeType === ELEMENT_NODE) {
    node.childNodes.forEach(trimTextNodes);
  }
}

function getOuterHTMLWithSortedAttributes(element) {
  function escapeHTML(str) {
    return str.replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  const tagName = element.tagName.toLowerCase();
  const attrs = Array.from(element.attributes)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((attr) => `${attr.name}="${escapeHTML(attr.value)}"`)
    .join(' ');
  const voidElements = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr',
  ]);
  if (voidElements.has(tagName)) {
    return `<${tagName}${attrs ? ` ${attrs}` : ''}>`;
  }
  const inner = [...element.childNodes].map((child) => {
    if (child.nodeType === ELEMENT_NODE) return getOuterHTMLWithSortedAttributes(child);
    if (child.nodeType === TEXT_NODE) return escapeHTML(child.textContent);
    if (child.nodeType === COMMENT_NODE) return `<!--${child.textContent.replace(/-->/g, '--&gt;')}-->`;
    return '';
  }).join('');
  return `<${tagName}${attrs ? ` ${attrs}` : ''}>${inner}</${tagName}>`;
}

function normalizeHTMLFromElement(element) {
  if (element.outerHTML === 'spoofedSectionHtml') {
    return element.outerHTML;
  }
  const clone = element.cloneNode(true);
  trimTextNodes(clone);
  let html = getOuterHTMLWithSortedAttributes(clone).replace(/>\s+</g, '><');
  html = html.replace(/[\n\r\t]/g, '');
  html = html.replace(/\s{2,}/g, ' ');
  return html.trim();
}

function normalizeLinks(doc, site, equivalentSites) {
  const links = doc.querySelectorAll('a[href*=".hlx.page/"], a[href*=".hlx.live/"], a[href*=".aem.page/"], a[href*=".aem.live/"], source[srcset*=".hlx.page/"], source[srcset*=".hlx.live/"], source[srcset*=".aem.page/"], source[srcset*=".aem.live/"], img[src*=".hlx.page/"], img[src*=".hlx.live/"], img[src*=".aem.page/"], img[src*=".aem.live/"]');
  const tagToAttr = { A: 'href', IMG: 'src', SOURCE: 'srcset' };
  links.forEach((el) => {
    const urlAttr = tagToAttr[el.tagName];
    if (!urlAttr) return;
    let url = el[urlAttr];
    url = url.replace(HLX_AEM_URL_REGEX, '.aem.live/');
    const linkSite = url.split('--')[1];
    if (equivalentSites.has(linkSite)) {
      url = url.replace(`--${linkSite}--`, `--${site}--`);
    }
    el[urlAttr] = url;
  });
  return doc;
}

function groupBlocks(blocks) {
  const { groupedBlocks, currentGroup } = blocks.reduce((acc, block) => {
    if (block.className?.toLowerCase().startsWith('block-group-start')) {
      acc.isGrouping = true;
      acc.currentGroup.push(block);
    } else if (block.className?.toLowerCase().startsWith('block-group-end')) {
      acc.currentGroup.push(block);
      acc.groupedBlocks.push(acc.currentGroup);
      acc.currentGroup = [];
      acc.isGrouping = false;
    } else if (acc.isGrouping) {
      acc.currentGroup.push(block);
    } else {
      acc.groupedBlocks.push(block);
    }
    return acc;
  }, { groupedBlocks: [], currentGroup: [], isGrouping: false });
  if (currentGroup.length > 0) groupedBlocks.push(currentGroup);
  return groupedBlocks;
}

const preText = (el) => (el.matches?.('pre') ? [el] : [...(el.querySelectorAll?.('pre') || [])])
  .map((pre) => pre.textContent).join('\u0000');

function getSmartBlocks(dom) {
  const sections = [...dom.querySelectorAll('main > div')];
  const blocks = sections.reduce((acc, section) => {
    const marker = { ...sectionBlock, openTag: section.cloneNode(false).outerHTML.replace(/<\/div>$/, '') };
    return [...acc, marker, ...section.children];
  }, []);
  return groupBlocks(blocks);
}

function hashSmartBlock(block) {
  const toHashString = (el) => {
    const normalized = normalizeHTMLFromElement(el);
    if (el.isSection) return `${normalized}${el.openTag}`;
    const pre = preText(el);
    return pre ? `${normalized}${pre}` : normalized;
  };
  const stringToHash = Array.isArray(block)
    ? block.map(toHashString).join('')
    : toHashString(block);
  return hashContent(stringToHash);
}

const getEquivalentSites = (config) => {
  const hostnames = findConfigValue(config, 'source.fragment.hostnames')?.split?.(',') || [];
  return new Set(hostnames.map((hostname) => hostname.split('--')[1]));
};

export function mainHashedBlocks({ doc, site, config }) {
  const normalized = normalizeLinks(doc.cloneNode(true), site, getEquivalentSites(config));
  const hashes = getSmartBlocks(normalized)
    .map((block) => hashSmartBlock(block).substring(0, HASH_LENGTH));
  return getSmartBlocks(doc).map((block, idx) => ({ block, hash: hashes[idx] }));
}

export const mainBlockHashes = (options) => mainHashedBlocks(options).map(({ hash }) => hash);

export const mainRolloutBase = (path, hashes) => `${path.toLowerCase()}|${hashes.join(',')}`;
