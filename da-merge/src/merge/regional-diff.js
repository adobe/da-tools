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
import { hashContent } from '../utils/hashes.js';
import lcsMatches from '../utils/lcs.js';
import { baseHashes, record, recordContext } from '../utils/sync-state.js';
import threeWayMerge, { CONFLICT_POLICY } from './smart-merge.js';
import {
  ADDED_TAG, BASE_TAG, DELETED_TAG, KIND, LOC_MARKERS, REASON, SIDE, attrString, createGroupIds,
  groupAttrs, markGroups, setGroupAttrs,
} from '../utils/markup.js';
import {
  dropDiffAttrs, getEquivalentSites, groupBlocks, hashBlock, isNotEmptyParagraphEl, normalizeLinks,
  reviewHash, sectionBlock, shortHash,
} from '../utils/block-hash.js';

export { LOC_MARKERS } from '../utils/markup.js';

const MIN_LIST_ITEMS_IN_COMMON = 2;
const ADDED = 'added';
const DELETED = 'deleted';
// Matches what the editor saves, so a preview before the page is opened leaves upstream blocks out.
const DELETED_OPEN = `<${DELETED_TAG} data-mdast="ignore">`;
const SAME = 'same';
const NO_DECISIONS = { accepted: [], rejected: [] };

const isRejectedBlock = (rejected) => (entry) => !!entry.reviewHash
  && rejected.includes(entry.reviewHash);

const isList = (block) => ['OL', 'UL'].includes(block.nodeName);

export const isSnapshotPath = (path) => path.includes('/.snapshots/');

const OPEN_MARKUP = `${LOC_MARKERS}, ${BASE_TAG}`;

// Remove all diff tags - document is updated to only keep local changes, upstream is deleted
export const removeLocTags = (html) => {
  // TODO: Remove da-loc-deleted once we've migrated all regional edits to the new loc tags
  const locElsToRemove = html.querySelectorAll(`${DELETED_TAG}, [loc-temp-dom], da-loc-deleted, ${BASE_TAG}`);
  locElsToRemove.forEach((el) => el.remove());

  // Keep added content: old regional edits (da-loc-added) and list items (<li><da-diff-added>)
  const daLocAddedEls = html.querySelectorAll(`da-loc-added, ${ADDED_TAG}`);
  daLocAddedEls.forEach((el) => {
    const parent = el.parentNode;
    if (!parent) return;
    while (el.firstChild) {
      parent.insertBefore(el.firstChild, el);
    }
    parent.removeChild(el);
  });

  html.querySelectorAll('*').forEach((el) => [...el.attributes]
    .filter(({ name }) => name === ADDED_TAG || name.startsWith('data-diff-'))
    .forEach(({ name }) => el.removeAttribute(name)));
};

export default function createRegionalDiff({ document }) {
  function getLists(result) {
    const addedLists = [];
    const deletedLists = [];
    result.forEach((item) => {
      if (item.type === ADDED && isList(item.block)) {
        addedLists.push(item);
      }
      if (item.type === DELETED && isList(item.block)) {
        deletedLists.push(item);
      }
    });
    return [addedLists, deletedLists];
  }

  function getListHashes(list) {
    return [...list.children].map((child) => {
      child.hash = hashContent(child.outerHTML);
      return child.hash;
    });
  }

  const listElToBlockMap = (listItems) => [...listItems].map((item) => ({
    hash: item.hash,
    block: item.cloneNode(true),
  }));

  function createWrapper(tag) {
    const wrapper = document.createElement(tag);
    if (tag === DELETED_TAG) wrapper.setAttribute('data-mdast', 'ignore');
    return wrapper;
  }

  function wrapContentWithElement(targetElement, wrapperElementTag) {
    const wrapperElement = createWrapper(wrapperElementTag);
    while (targetElement.firstChild) {
      wrapperElement.appendChild(targetElement.firstChild);
    }
    targetElement.appendChild(wrapperElement);
  }

  const decide = ({ accepted, rejected }) => (block) => {
    if (!accepted.length && !rejected.length) return null;
    const hash = reviewHash(block);
    if (accepted.includes(hash)) return 'accepted';
    return rejected.includes(hash) ? 'rejected' : null;
  };

  const convertToHtmlList = (mergedList, decisions) => mergedList
    .map((item) => {
      const decision = item.type === SAME ? null : decide(decisions)(item.block);
      if (item.type === DELETED && decision === 'rejected') return '';
      if (item.type === ADDED && decision !== 'accepted') {
        // LI's have the inner content wrapped, unlike other els that are wrapped outside
        wrapContentWithElement(item.block, ADDED_TAG);
      } else if (item.type === DELETED && decision !== 'accepted') {
        wrapContentWithElement(item.block, DELETED_TAG);
      }
      return item.block.outerHTML;
    }).join('');

  function findListMatch(addedList, deletedLists) {
    const addedItemHashes = getListHashes(addedList.block);
    return deletedLists.reduce((best, deletedList) => {
      if (addedList.block.nodeName !== deletedList.block.nodeName) return best;
      const deletedItemHashes = getListHashes(deletedList.block);
      const common = addedItemHashes.filter((hash) => deletedItemHashes.includes(hash)).length;
      return common >= MIN_LIST_ITEMS_IN_COMMON && (!best || common > best.common)
        ? { deletedList, common }
        : best;
    }, null)?.deletedList;
  }

  function checkLists(res, decisions) {
    let result = res;
    const [addedLists, deletedLists] = getLists(result);
    const available = [...deletedLists];
    addedLists.forEach((addedList) => {
      const deletedList = findListMatch(addedList, available);
      if (!deletedList) return;
      available.splice(available.indexOf(deletedList), 1);
      result = result.filter((item) => item !== deletedList);

      const addedListItems = listElToBlockMap(addedList.block.children);
      const deletedListItems = listElToBlockMap(deletedList.block.children);

      // eslint-disable-next-line no-use-before-define
      const mergedList = blockDiff(deletedListItems, addedListItems, { isListCheck: true });
      addedList.block.innerHTML = convertToHtmlList(mergedList, decisions);
      addedList.type = SAME;
    });
    return result;
  }

  const isDeletedItem = (item) => item.type === DELETED;

  // When two section breaks are matched, keep the deleted blocks in the section they came from
  function pairSectionBreak(result, i, deletedFirst) {
    const before = result.slice(0, i);
    const between = result.slice(i + 1);
    const deleted = between.filter(isDeletedItem);
    const others = between.filter((item) => !isDeletedItem(item));
    const pairedBreak = { ...result[i], type: SAME };
    return deletedFirst
      ? [...before, ...others, pairedBreak, ...deleted]
      : [...before, ...deleted, pairedBreak, ...others];
  }

  function addToResult(result, newItem, type) {
    for (let i = 0; i < result.length; i += 1) {
      const resultItem = result[i];
      if (resultItem.hash !== newItem.hash || resultItem.type === SAME) {
        // eslint-disable-next-line no-continue
        continue;
      }
      if (newItem.sectionNumber && type !== SAME && resultItem.type !== type) {
        return pairSectionBreak(result, i, resultItem.type === DELETED);
      }
      if (resultItem.type === DELETED) {
        if (type === ADDED) {
          // remove the deleted item from the result, since it was moved
          return [...result.slice(0, i), ...result.slice(i + 1), { ...newItem, type: SAME }];
        }
        if (type === DELETED) {
          // item was deleted in both arrays
          return [...result, { ...newItem, type: DELETED }];
        }
      }
      if (resultItem.type === ADDED) {
        if (type === ADDED) {
          // item was added in both arrays
          return [...result, { ...newItem, type: ADDED }];
        }
        if (type === DELETED) {
          resultItem.type = SAME;
          return result;
        }
      }
    }
    result.push({ ...newItem, type });
    return result;
  }

  function blockDiff(A, B, { isListCheck = false, decisions = NO_DECISIONS } = {}) {
    let result = [];
    const length = Math.min(A.length, B.length);
    let i = 0;
    for (i; i < length; i += 1) {
      if (A[i].hash === B[i].hash) {
        result = addToResult(result, A[i], SAME);
      } else {
        result = addToResult(result, A[i], DELETED);
        result = addToResult(result, B[i], ADDED);
      }
    }

    // Add any remaining items
    if (i < A.length) {
      for (; i < A.length; i += 1) {
        result = addToResult(result, A[i], DELETED);
      }
    }
    if (i < B.length) {
      for (; i < B.length; i += 1) {
        result = addToResult(result, B[i], ADDED);
      }
    }

    if (!isListCheck) {
      result = checkLists(result, decisions);
    }

    return result;
  }

  const isOpenMarkup = (block) => {
    const first = Array.isArray(block) ? block[0] : block;
    if (!first || first.isSection) return false;
    if (first.matches?.(OPEN_MARKUP)) return true;
    return ['UL', 'OL'].includes(first.nodeName) && !!first.querySelector(OPEN_MARKUP);
  };

  function fixOpenGroups(blocks) {
    return blocks.reduce((acc, block) => {
      if (!isOpenMarkup(block)) {
        acc.push(block);
        return acc;
      }
      const units = Array.isArray(block) ? block : [block];
      const prev = acc[acc.length - 1];
      if (prev?.fixed) {
        prev.push(...units);
        return acc;
      }
      const fixed = [...units];
      fixed.fixed = true;
      acc.push(fixed);
      return acc;
    }, []);
  }

  // `smart` (smart-overwrite) needs a lossless block list: every section break, every element, and
  // whitespace inside <pre> counted as content.
  // keepAllBreaks: also keep the breaks of empty sections at the top of the page
  function getBlocks(dom, { smart = false, keepAllBreaks = false } = {}) {
    const sections = [...dom.querySelectorAll('main > div')];

    // flatten sections so that they are just dividers between blocks
    const blocks = sections.reduce((acc, section, index) => {
      const sectionBlocks = smart ? [...section.children] : [...section.children]
        .filter(isNotEmptyParagraphEl);
      const marker = smart
        ? { ...sectionBlock, openTag: section.cloneNode(false).outerHTML.replace(/<\/div>$/, '') }
        : sectionBlock;
      const sectionArr = smart || (keepAllBreaks ? index : acc.length) ? [marker] : [];
      return [...acc, ...sectionArr, ...sectionBlocks];
    }, []);
    const grouped = groupBlocks(blocks);
    return smart ? fixOpenGroups(grouped) : grouped;
  }

  const countSectionBreaks = (blocks) => blocks.filter((block) => block.isSection).length;

  // alignSections: both documents have the same number of section breaks, so they line up in order
  function getBlockMap(blocks, alignSections) {
    return blocks.map((block, index) => {
      // Number each section break so the 1st break only matches the 1st break,
      // the 2nd the 2nd, etc.
      if (block.isSection && alignSections) {
        const sectionNumber = countSectionBreaks(blocks.slice(0, index + 1));
        return { block, sectionNumber, hash: hashContent(`${block.outerHTML}-${sectionNumber}`) };
      }
      return { block, hash: hashBlock(block) };
    });
  }

  // Smart hashes never number section breaks, so adding a section doesn't change other baselines.
  function getSmartBlockMap(dom) {
    const options = { smart: true };
    return getBlocks(dom, options).map((block) => ({ block, hash: hashBlock(block, options) }));
  }

  function htmldiff(originalDOM, modifiedDOM, decisions) {
    const originalBlocks = getBlocks(originalDOM, { keepAllBreaks: true });
    const modifiedBlocks = getBlocks(modifiedDOM, { keepAllBreaks: true });
    const alignSections = countSectionBreaks(originalBlocks) === countSectionBreaks(modifiedBlocks);
    const original = alignSections ? originalBlocks : getBlocks(originalDOM);
    const modified = alignSections ? modifiedBlocks : getBlocks(modifiedDOM);
    const diffArr = blockDiff(
      getBlockMap(original, alignSections),
      getBlockMap(modified, alignSections),
      { decisions },
    );
    return diffArr;
  }

  function wrapElement(targetElement, wrapperElementTag) {
    const wrapperElement = createWrapper(wrapperElementTag);
    wrapperElement.appendChild(targetElement);
    return wrapperElement;
  }

  const SECTION_DIV_BREAK = '</div><div>';
  const DIFF_INNER_SECTION_MARK = '<hr />';

  /**
   * @param {Array<Element | typeof sectionBlock>} blockGroup
   * @param {{ sectionSeparator?: string }} [options]
   */
  function getGroupInnerHtml(blockGroup, { sectionSeparator = SECTION_DIV_BREAK } = {}) {
    let htmlText = '';
    blockGroup.forEach((block) => {
      if (block.isSection) {
        htmlText += sectionSeparator;
        return;
      }
      htmlText += block.outerHTML;
    });
    return htmlText;
  }

  function diffEntryNeedsSectionBreakBefore(diff, index) {
    if (index === 0) return false;
    const prev = diff[index - 1];
    // A changed group before this one has already added a break after itself
    const prevIsChangedGroup = Array.isArray(prev?.block) && prev.type !== SAME;
    return Boolean(prev && !prev.block?.isSection && !prevIsChangedGroup);
  }

  function diffEntryNeedsSectionBreakAfter(diff, index, consumedCount) {
    const afterIndex = index + consumedCount;
    if (afterIndex >= diff.length) return false;
    const after = diff[afterIndex];
    return Boolean(after && !after.block?.isSection);
  }

  function appendPairedDiffedBlockGroupsHtml({
    htmlText, deletedGroup, addedGroup,
  }) {
    const diffSep = { sectionSeparator: DIFF_INNER_SECTION_MARK };
    const deletedInner = getGroupInnerHtml(deletedGroup, diffSep);
    addedGroup[0]?.setAttribute(ADDED_TAG, '');
    const addedInner = getGroupInnerHtml(addedGroup, diffSep);
    return `${htmlText}${DELETED_OPEN}${deletedInner}</${DELETED_TAG}>${addedInner}`;
  }

  function appendSingleDiffedBlockGroupHtml({ htmlText, type, blockGroup }) {
    const diffSep = { sectionSeparator: DIFF_INNER_SECTION_MARK };
    if (type === DELETED) {
      const inner = getGroupInnerHtml(blockGroup, diffSep);
      return `${htmlText}${DELETED_OPEN}${inner}</${DELETED_TAG}>`;
    }
    blockGroup[0]?.setAttribute(ADDED_TAG, '');
    const inner = getGroupInnerHtml(blockGroup, diffSep);
    return `${htmlText}${inner}`;
  }

  // A block group the author accepted is kept as it is; one they rejected stays out.
  const withGroupDecisions = (diff, decisions) => diff.flatMap((item) => {
    if (!Array.isArray(item.block) || item.type === SAME) return [item];
    const decision = decide(decisions)(item.block);
    if (decision === 'rejected' && item.type === DELETED) return [];
    return decision === 'accepted' ? [{ ...item, type: SAME }] : [item];
  });

  function buildHtmlFromDiff(blockDiffs, modified, acceptedHashes, rejectedHashes, markup) {
    const decisions = { accepted: acceptedHashes, rejected: rejectedHashes };
    const diff = withGroupDecisions(blockDiffs, decisions);
    let htmlText = '<div>';
    for (let i = 0; i < diff.length; i += 1) {
      const item = diff[i];
      let modifiedBlock = item.block;
      const hash = shortHash(item.hash);

      if (item.block.isSection) {
        htmlText += SECTION_DIV_BREAK;
        // eslint-disable-next-line no-continue
        continue;
      }

      if (Array.isArray(item.block)) {
        if (item.type === SAME) {
          htmlText += getGroupInnerHtml(item.block);
          // eslint-disable-next-line no-continue
          continue;
        }

        const next = diff[i + 1];
        const isPairedDiff = item.type === DELETED
          && next?.type === ADDED
          && Array.isArray(next.block);

        if (isPairedDiff) {
          if (diffEntryNeedsSectionBreakBefore(diff, i)) {
            htmlText += SECTION_DIV_BREAK;
          }
          htmlText = appendPairedDiffedBlockGroupsHtml({
            htmlText,
            deletedGroup: item.block,
            addedGroup: next.block,
          });
          if (diffEntryNeedsSectionBreakAfter(diff, i, 2)) {
            htmlText += SECTION_DIV_BREAK;
          }
          i += 1;
          // eslint-disable-next-line no-continue
          continue;
        }

        if (diffEntryNeedsSectionBreakBefore(diff, i)) {
          htmlText += SECTION_DIV_BREAK;
        }
        htmlText = appendSingleDiffedBlockGroupHtml({
          htmlText,
          type: item.type,
          blockGroup: item.block,
        });
        if (diffEntryNeedsSectionBreakAfter(diff, i, 1)) {
          htmlText += SECTION_DIV_BREAK;
        }
        // eslint-disable-next-line no-continue
        continue;
      }

      // Rejected hashes only skip incoming blocks, never the target's own (ADDED) blocks
      if (item.type === ADDED) {
        if (!acceptedHashes.includes(hash)) {
          modifiedBlock.setAttribute(ADDED_TAG, '');
        }
      } else if (item.type === DELETED) {
        if (rejectedHashes.includes(hash)) {
          // eslint-disable-next-line no-continue
          continue;
        }
        if (!acceptedHashes.includes(hash)) {
          modifiedBlock = wrapElement(item.block, DELETED_TAG);
        }
      }
      htmlText += modifiedBlock.outerHTML;
    }
    htmlText += '</div>';

    const main = modified.documentElement.querySelector('main');
    main.innerHTML = htmlText;
    markGroups(main, markup);
    return modified;
  }

  const itemHash = (item) => shortHash(item.hash);

  // Blocks and block groups; list items are reviewed inside their list.
  const isReviewUnit = (block) => !block.isSection && !block.fixed;

  function localHashes(unit) {
    if (unit.some((el) => el.isSection)) return null;
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `<main><div>${unit.map((el) => el.outerHTML).join('')}</div></main>`;
    removeLocTags(wrapper);
    return getSmartBlockMap(wrapper).filter(({ block }) => !block.isSection).map(itemHash);
  }

  const smartHash = (el) => shortHash(hashBlock(el, { smart: true }));

  const unwrap = (el) => el.replaceWith(...el.childNodes);

  function upstreamSide(unit) {
    if (unit.some((el) => el.isSection)) return null;
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `<main><div>${unit.map((el) => el.outerHTML).join('')}</div></main>`;
    wrapper.querySelectorAll(`[${ADDED_TAG}], ${ADDED_TAG}, ${BASE_TAG}`).forEach((el) => el.remove());
    wrapper.querySelectorAll(DELETED_TAG).forEach(unwrap);
    wrapper.querySelectorAll('li').forEach((li) => {
      if (!li.childNodes.length) li.remove();
    });
    wrapper.querySelectorAll('*').forEach(dropDiffAttrs);
    return getSmartBlockMap(wrapper).filter(({ block }) => !block.isSection).map(itemHash);
  }

  const GROUP_ATTR = 'data-diff-group';

  const groupIds = (unit) => [...new Set(unit
    .flatMap((el) => [el, ...el.querySelectorAll(`[${GROUP_ATTR}]`)])
    .map((el) => el.getAttribute(GROUP_ATTR))
    .filter(Boolean))];

  // An open list item: <li><da-diff-added>, <li da-diff-added>, <li><da-diff-deleted>, or
  // <da-diff-deleted><li>. Returns the item without its markers, and which side it is from.
  function listItem(child) {
    const tag = child.nodeName.toLowerCase();
    const li = tag === DELETED_TAG ? child.firstElementChild : child;
    if (li?.nodeName !== 'LI' || (tag === DELETED_TAG && child.children.length !== 1)) return null;
    const clean = li.cloneNode(true);
    const inner = clean.firstElementChild;
    const wrapped = inner && clean.childElementCount === 1
      && [ADDED_TAG, DELETED_TAG].includes(inner.nodeName.toLowerCase()) ? inner : null;
    if (wrapped) clean.replaceChildren(...wrapped.childNodes);
    dropDiffAttrs(clean);
    let side = SAME;
    if (tag === DELETED_TAG || wrapped?.nodeName.toLowerCase() === DELETED_TAG) side = DELETED;
    else if (wrapped || li.hasAttribute(ADDED_TAG)) side = ADDED;
    return { clean, side };
  }

  // The items of a list as merge units. Open items keep their markup and their own hashes;
  // `base` is the list's hash without the local side, which is what the last copy wrote.
  function listUnits(list, normalized) {
    const children = [...normalized.children];
    const items = children.map(listItem);
    if (items.some((item) => !item)) return null;
    const sourceSide = items.filter(({ side }) => side !== ADDED);
    const base = normalized.cloneNode(false);
    sourceSide.forEach(({ clean }) => base.append(clean.cloneNode(true)));
    return {
      base: smartHash(base),
      baseItems: sourceSide.map(({ clean }) => smartHash(clean)),
      items: items.map(({ clean, side }, idx) => ({
        block: list.children[idx],
        hash: side === SAME ? smartHash(clean) : smartHash(children[idx]),
        open: side !== SAME,
        ...(side === SAME ? { reviewHash: reviewHash(clean) } : {}),
      })),
    };
  }

  function getListUnits(block, normalized) {
    const [list, normalizedList] = block.fixed ? [block[0], normalized[0]] : [block, normalized];
    if ((block.fixed && block.length !== 1) || !list || !isList(list)) return null;
    return listUnits(list, normalizedList);
  }

  // Merges a list item by item when its open review is the only local change to it.
  function mergeList({ dest, source, rejected = [] }) {
    const sameTag = dest.block[0].nodeName === source.block.nodeName;
    if (!sameTag || !source.list || source.list.items.some(({ open }) => open)) return null;
    const inBase = new Set(dest.list.baseItems);
    const result = threeWayMerge({
      base: dest.list.baseItems,
      source: source.list.items
        .filter((item) => !isRejectedBlock(rejected)(item) || inBase.has(item.hash)),
      dest: dest.list.items,
      fixed: new Set(dest.list.items.filter(({ open }) => open).map(({ hash }) => hash)),
      conflictPolicy: CONFLICT_POLICY.review,
    });
    if (result.review || result.blocks.some(({ mark }) => mark)) return null;
    const list = dest.block[0].cloneNode(false);
    result.blocks.forEach(({ block }) => list.append(block.cloneNode(true)));
    const block = [list];
    block.fixed = true;
    return {
      entry: { block, hash: smartHash(list) },
      unmarkable: result.unmarkable.length,
      removedUpstream: result.removedUpstream,
    };
  }

  // Hashes (and merge's reviewHash) come from a link-normalized copy.
  async function getHashedBlocks(doc, {
    site, config, withReviewHash = false, legacyPre = false,
  }) {
    const options = { smart: true };
    const normalized = await normalizeLinks(doc.cloneNode(true), site, getEquivalentSites(config));
    const hashed = getSmartBlockMap(normalized);
    return getBlocks(doc, options).map((block, idx) => ({
      block,
      hash: itemHash(hashed[idx]),
      list: getListUnits(block, hashed[idx].block),
      ...(block.fixed ? {
        local: localHashes(hashed[idx].block),
        upstreamSide: upstreamSide(hashed[idx].block),
        groups: groupIds(block),
      } : {}),
      ...(withReviewHash && isReviewUnit(block)
        ? { reviewHash: reviewHash(hashed[idx].block, { legacyPre }) } : {}),
    }));
  }

  function removeFromSection(el) {
    const section = el.parentElement;
    el.remove();
    const emptied = section && !section.children.length && !section.textContent.trim();
    // The last section stays: a saved empty page still has one.
    if (emptied && section.parentElement.children.length > 1) section.remove();
  }

  async function removeRejectedBlocks({
    doc, rejected = [], site, config,
  }) {
    const copy = doc.cloneNode(true);
    if (!rejected.length) return copy;
    const blocks = await getHashedBlocks(copy, { site, config, withReviewHash: true });
    blocks.forEach((entry) => {
      const { block } = entry;
      if (isRejectedBlock(rejected)(entry)) {
        [block].flat().filter((el) => !el.isSection).forEach(removeFromSection);
        return;
      }
      if (block.isSection || Array.isArray(block) || !isList(block)) return;
      [...block.children].filter((li) => rejected.includes(reviewHash(li, { site, config })))
        .forEach((li) => li.remove());
      if (!block.children.length) removeFromSection(block);
    });
    return copy;
  }

  async function getBlockHashes({ doc, site, config }) {
    const blocks = await getHashedBlocks(doc, { site, config });
    return blocks.map(({ hash }) => hash);
  }

  async function getContentHashes({ doc, site, config }) {
    const blocks = await getHashedBlocks(doc, { site, config });
    return blocks.filter(({ block }) => !block.isSection).map(({ hash }) => hash);
  }

  async function getReviewHashes({ doc, site, config }) {
    const blocks = await getHashedBlocks(doc, { site, config, withReviewHash: true });
    return blocks.map((entry) => entry.reviewHash ?? null);
  }

  const TOP_ITEMS = 'main > div > ul > li, main > div > ol > li';

  async function getLegacyReviewHashes({ doc, site, config }) {
    const pairs = new Map();
    const add = (previous, current) => {
      if (!pairs.has(previous)) pairs.set(previous, new Set());
      pairs.get(previous).add(current);
    };
    const options = { site, config, withReviewHash: true };
    const current = await getHashedBlocks(doc, options);
    const previous = await getHashedBlocks(doc, { ...options, legacyPre: true });
    current.forEach((entry, idx) => {
      if (entry.reviewHash) add(previous[idx].reviewHash, entry.reviewHash);
    });
    const hashing = { site, config };
    [...doc.querySelectorAll(TOP_ITEMS)].forEach((li) => {
      add(reviewHash(li, { ...hashing, legacyPre: true }), reviewHash(li, hashing));
    });
    return pairs;
  }

  const partHtml = (part) => (Array.isArray(part) ? getGroupInnerHtml(part) : part.outerHTML);

  // Like merge, each added block (or block group) carries the attribute on its first element.
  const addedHtml = (part, group) => {
    const [first, ...rest] = Array.isArray(part) ? part : [part];
    const added = first.cloneNode(true);
    added.setAttribute(ADDED_TAG, '');
    setGroupAttrs(added, group);
    return partHtml([added, ...rest]);
  };

  function markedHtml({ parts, mark, group }) {
    if (mark !== 'upstream') {
      return parts.map((part, idx) => addedHtml(part, idx ? { ...group, reason: null } : group)).join('');
    }
    const open = `<${DELETED_TAG} data-mdast="ignore"${attrString(groupAttrs(group))}>`;
    return `${open}${parts.map(partHtml).join('')}</${DELETED_TAG}>`;
  }

  const baseHtml = (id, blocks) => `<${BASE_TAG} data-mdast="ignore" data-diff-group="${id}">${
    blocks.map(partHtml).join('')}</${BASE_TAG}>`;

  // The base content of each new group, from the upstream versions its records reference.
  async function cardBases(cards, { loadVersionDoc, site, config }) {
    const loaded = new Map();
    const blocksOf = (version) => {
      if (!loaded.has(version)) {
        loaded.set(version, (async () => {
          const doc = version && loadVersionDoc ? await loadVersionDoc(version) : null;
          return doc ? getHashedBlocks(doc, { site, config }) : null;
        })());
      }
      return loaded.get(version);
    };
    const bases = new Map();
    await Promise.all([...cards].map(async ([key, { span, refreshed }]) => {
      const wanted = span.filter(({ base }) => base);
      if (refreshed || !wanted.length) return;
      const found = await Promise.all(wanted.map(async ({ base, version }) => {
        const blocks = await blocksOf(version);
        return blocks?.find(({ hash }) => hash === base);
      }));
      const blocks = found.every(Boolean)
        ? found.filter(({ block }) => !block.isSection).map(({ block }) => block) : [];
      if (blocks.length) bases.set(key, blocks);
    }));
    return bases;
  }

  function describeGroups(entries, { nextId, reason, bases }) {
    const groups = new Map();
    entries.filter(({ mark }) => mark).forEach(({
      group, mark, removed, reason: own,
    }) => {
      if (!groups.has(group)) {
        groups.set(group, {
          id: nextId(), marks: new Set(), removed, reason: own ?? reason,
        });
      }
      groups.get(group).marks.add(mark);
    });
    groups.forEach((group, key) => {
      if (group.removed) group.kind = KIND.removed;
      else group.kind = group.marks.size > 1 ? KIND.changed : KIND.added;
      group.reasonMark = group.marks.has('upstream') ? 'upstream' : 'local';
      group.base = bases?.get(key) ?? null;
    });
    return groups;
  }

  function markedEntryHtml(entry, groups) {
    const { mark, parts } = entry;
    const group = groups.get(entry.group);
    const writeReason = mark === group.reasonMark && !group.reasonWritten;
    if (writeReason) group.reasonWritten = true;
    const marked = markedHtml({
      parts,
      mark,
      group: {
        id: group.id,
        side: mark === 'upstream' ? SIDE.source : SIDE.local,
        kind: group.kind,
        reason: writeReason ? group.reason : null,
      },
    });
    if (!group.base || group.baseWritten) return marked;
    group.baseWritten = true;
    return `${baseHtml(group.id, group.base)}${marked}`;
  }

  const groupMarks = (blocks) => blocks.reduce((groups, entry) => {
    const prev = groups.at(-1);
    if (!entry.mark) return [...groups, entry];
    if (prev?.mark !== entry.mark || prev.group !== entry.group) {
      return [...groups, { ...entry, parts: [entry.block] }];
    }
    return [...groups.slice(0, -1), { ...prev, parts: [...prev.parts, entry.block] }];
  }, []);

  function buildHtmlFromBlocks(blocks, markup) {
    const entries = groupMarks(blocks);
    const groups = describeGroups(entries, markup);
    const inner = entries.reduce((html, entry, idx) => {
      const { block, mark } = entry;
      if (block.isSection) return `${html}${idx ? '</div>' : ''}${block.openTag || '<div>'}`;
      if (mark) return `${html}${markedEntryHtml(entry, groups)}`;
      if (Array.isArray(block)) {
        const group = block.map((el) => (el.isSection ? `</div>${el.openTag || '<div>'}` : el.outerHTML));
        return `${html}${group.join('')}`;
      }
      return `${html}${block.outerHTML}`;
    }, '');
    const html = blocks[0]?.block.isSection ? `${inner}</div>` : `<div>${inner}</div>`;
    return { html, groups };
  }

  // Rejected items leave source lists that changed since the baseline, unless the page has them.
  async function withoutRejectedItems({
    source, dest, base, rejected, site, config,
  }) {
    if (!rejected.length) return source;
    const hashing = { site, config };
    const copy = source.cloneNode(true);
    const inBase = new Set(base);
    const pageItems = new Set([...dest.querySelectorAll(TOP_ITEMS)]
      .map((li) => reviewHash(li, hashing)));
    const isRejectedItem = (li) => {
      const hash = reviewHash(li, hashing);
      return rejected.includes(hash) && !pageItems.has(hash);
    };
    const blocks = await getHashedBlocks(copy, hashing);
    const lists = blocks.filter(({ block, hash }) => !block.isSection && !Array.isArray(block)
      && isList(block) && !inBase.has(hash));
    let removed = 0;
    lists.forEach(({ block }) => {
      [...block.children].filter(isRejectedItem).forEach((li) => {
        li.remove();
        removed += 1;
      });
      if (!block.children.length) removeFromSection(block);
    });
    return removed ? copy : source;
  }

  // An open card with the new upstream units as its source side. Its local side and base stay.
  function refreshCard({ entry, upstream, group }) {
    const parts = upstream.flatMap(({ block }) => [block].flat());
    const els = entry.block;
    if (parts.some((el) => el.isSection)) return null;
    if (els.some((el) => el.getAttribute(GROUP_ATTR) !== group)) return null;
    const locals = els.filter((el) => el.hasAttribute(ADDED_TAG));
    const reason = els.map((el) => el.getAttribute('data-diff-reason')).find(Boolean)
      || REASON.bothChanged;
    let kind = KIND.removed;
    if (parts.length) kind = locals.length ? KIND.changed : KIND.added;
    const block = els.filter((el) => el.nodeName === BASE_TAG.toUpperCase())
      .map((el) => el.cloneNode(true));
    if (parts.length) {
      const marker = createWrapper(DELETED_TAG);
      setGroupAttrs(marker, {
        id: group, side: SIDE.source, kind, reason,
      });
      parts.forEach((el) => marker.append(el.cloneNode(true)));
      block.push(marker);
    }
    locals.forEach((el, idx) => {
      const local = el.cloneNode(true);
      local.removeAttribute('data-diff-reason');
      setGroupAttrs(local, {
        id: group, side: SIDE.local, kind, reason: parts.length || idx ? null : reason,
      });
      block.push(local);
    });
    if (!parts.length && !locals.length) return null;
    block.fixed = true;
    return { block, hash: entry.hash, refreshed: true };
  }

  function withdrawCard({ entry, group }) {
    const els = entry.block;
    if (els.some((el) => el.getAttribute(GROUP_ATTR) !== group)) return null;
    return els.filter((el) => el.hasAttribute(ADDED_TAG)).map((el) => {
      const block = el.cloneNode(true);
      dropDiffAttrs(block);
      return { block, hash: smartHash(block) };
    });
  }

  function splitCard({ entry }) {
    const parts = entry.block.reduce((acc, el) => {
      const group = el.getAttribute?.(GROUP_ATTR);
      if (!acc || !group) return null;
      if (acc.at(-1)?.group === group) acc.at(-1).els.push(el);
      else if (acc.some((part) => part.group === group)) return null;
      else acc.push({ group, els: [el] });
      return acc;
    }, []);
    return parts?.map(({ group, els }) => ({ group, entry: { block: els, hash: smartHash(els) } }));
  }

  const bare = ({ base, memo, version }) => record(base, memo, version);

  async function withPageContext(state, html, hashing) {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `<main>${html}</main>`;
    const blocks = await getHashedBlocks(wrapper, hashing);
    return recordContext(state, blocks.map(({ block, hash }) => (block.fixed ? null : hash)));
  }

  // Records in page order: new and refreshed groups get placeholders, open groups keep theirs, and
  // a group that is no longer on the page gets its old records back.
  function finalRecords({ records, cards }, groups, html, pending) {
    const open = new Set([...html.matchAll(/data-diff-group="([^"]+)"/g)].map(([, id]) => id));
    const out = [];
    const next = {};
    const place = (id, entry) => {
      if (next[id]) return;
      out.push({ group: id });
      next[id] = entry;
    };
    records.forEach((entry) => {
      const { span, proposal, version } = cards.get(entry.card ?? entry.group) || {};
      if ('card' in entry) place(groups.get(entry.card).id, { span, proposal, version });
      else if (entry.refreshed) place(entry.group, { span, proposal, version });
      else if (entry.group && open.has(entry.group) && pending[entry.group]) {
        place(entry.group, pending[entry.group]);
      } else if (!entry.marker) out.push(bare(entry));
    });
    return { records: out, pending: next };
  }

  /**
   * Block-level three-way merge. Applies upstream (source) changes made since the base to the
   * destination, keeping destination edits. When both sides changed the same region, the conflict
   * is marked with `da-diff-*` markers in `html`, or kept as the destination has it and reported
   * (see README.md).
   * @param {Object} params
   * @param {Object[]} [params.records] the sync state records, open groups expanded to their span
   * @param {String[]} [params.base] ordered block hashes of the source, without records
   * @param {Document} params.source the current upstream document
   * @param {Document} params.dest the current destination document
   * @param {String[]} [params.rejected] legacy review hashes of rejected list items
   * @param {String} params.site the DA site, used for link normalization
   * @param {Object} params.config the translation config (equivalent fragment hostnames)
   * @param {Function} [params.loadVersionDoc] `async (id) => Document|null`, an upstream version
   * @param {String} [params.conflictPolicy] `keep-local` (default) or `review`
   * @returns {Promise<Object>} `html`, the next `records` and `pending`, `keptLocal`,
   *   `unmarkable`, `skipped`, and the fields of threeWayMerge
   */
  async function smartMerge({
    base = [], records = base.map((hash) => record(hash)), source, dest, rejected = [], site,
    config, loadVersionDoc = null, reason = REASON.bothChanged, nextId = createGroupIds(dest),
    version = '', keptPolicy = 'skip', conflictPolicy = CONFLICT_POLICY.keepLocal, pending = {},
  }) {
    const withReviewHash = rejected.length > 0;
    const kept = await withoutRejectedItems({
      source, dest, base: baseHashes(records), rejected, site, config,
    });
    const sourceBlocks = await getHashedBlocks(kept, { site, config, withReviewHash });
    const destBlocks = await getHashedBlocks(dest, { site, config });
    const result = threeWayMerge({
      records,
      source: sourceBlocks,
      dest: destBlocks,
      fixed: new Set(destBlocks.filter(({ block }) => block.fixed).map(({ hash }) => hash)),
      mergeList: (lists) => mergeList({ ...lists, rejected }),
      keptPolicy,
      conflictPolicy,
      version,
      pending,
      refresh: refreshCard,
      withdraw: withdrawCard,
      splitGroups: splitCard,
    });
    const newCards = new Map([...result.cards]
      .filter(([key]) => !result.records.some((entry) => entry.refreshed && entry.group === key)));
    const bases = await cardBases(newCards, { loadVersionDoc, site, config });
    const { html, groups } = buildHtmlFromBlocks(result.blocks, { nextId, reason, bases });
    const pageChanged = result.blocks.some(({ mark, refreshed }) => mark || refreshed)
      || result.blocks.map(({ hash }) => hash).join() !== destBlocks.map(({ hash }) => hash).join();
    const state = finalRecords(result, groups, html, pending);
    return {
      html,
      ...(await withPageContext(state, html, { site, config })),
      keptLocal: result.keptLocal,
      unmarkable: result.unmarkable,
      skipped: result.skipped,
      review: result.review > 0,
      removedUpstream: result.removedUpstream,
      reordered: result.reordered,
      swaps: result.swaps,
      swapsAsBase: result.swapsAsBase,
      sourceHashes: sourceBlocks.map(({ hash }) => hash),
      baseline: result.baseline,
      newCards: newCards.size,
      embedded: bases.size,
      pageChanged,
    };
  }

  // The decisions of a sync state, applied to the source of a two-way merge: an upstream unit kept
  // against with local content the page has is that content, a decided deletion is left out, and
  // a decided local-only unit the page has is added after the upstream unit it follows.
  async function applyDecisions({
    source, target, records, site, config,
  }) {
    const copy = source.cloneNode(true);
    const pool = records.filter(({ base, memo }) => base && memo !== base);
    const decided = new Map();
    const after = new Map();
    if (!records.some(({ base, memo }) => memo !== base)) return { doc: copy, decided, after };
    const blocks = await getHashedBlocks(copy, { site, config });
    const onTarget = new Map((await getHashedBlocks(target, { site, config }))
      .filter(({ block }) => !block.isSection).reverse().map((entry) => [entry.hash, entry]));
    const clones = (hash) => [onTarget.get(hash).block].flat().map((el) => el.cloneNode(true));
    let anchor = -1;
    records.forEach((rec) => {
      if (rec.base) {
        const found = blocks.findIndex(({ hash }, idx) => idx > anchor && hash === rec.base);
        if (found !== -1) anchor = found;
      } else if (onTarget.has(rec.memo)) {
        const last = anchor === -1 ? null : [blocks[anchor].block].flat().at(-1);
        const parent = last?.isSection ? null : last?.parentNode;
        const section = parent ?? copy.querySelector('main > div');
        const next = parent ? last.nextSibling : section?.firstChild;
        clones(rec.memo).forEach((el) => section?.insertBefore(el, next ?? null));
        after.set(anchor, [...(after.get(anchor) || []), rec]);
      }
    });
    blocks.forEach((entry, idx) => {
      const at = pool.findIndex(({ base, memo }) => base === entry.hash
        && (memo === null || onTarget.has(memo)));
      if (entry.block.isSection || at === -1) return;
      const [rec] = pool.splice(at, 1);
      decided.set(idx, rec);
      const els = [entry.block].flat();
      if (rec.memo) {
        clones(rec.memo).forEach((el) => els[0].parentNode.insertBefore(el, els[0]));
        els.forEach((el) => el.remove());
      } else {
        els.forEach(removeFromSection);
      }
    });
    return { doc: copy, decided, after };
  }

  function unitHashesOf(html, { site, config }) {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `<main><div>${html}</div></main>`;
    normalizeLinks(wrapper, site, getEquivalentSites(config));
    return getSmartBlockMap(wrapper).filter(({ block }) => !block.isSection).map(itemHash);
  }

  // The upstream units each group of a merge review offers: a marker's units, or a list's.
  function offeredUnits(main, hashing) {
    const units = [];
    [...main?.children || []].forEach((section) => [...section.children].forEach((child) => {
      const id = child.getAttribute(GROUP_ATTR);
      if (child.nodeName === DELETED_TAG.toUpperCase() && id) {
        units.push({ hashes: unitHashesOf(child.innerHTML, hashing), groups: [id] });
        return;
      }
      if (!isList(child) || !child.querySelector(`[${GROUP_ATTR}]`)) return;
      const items = [...child.children].map(listItem);
      if (items.some((item) => !item)) return;
      const list = child.cloneNode(false);
      dropDiffAttrs(list);
      items.filter(({ side }) => side !== ADDED).forEach(({ clean }) => list.append(clean));
      units.push({ hashes: unitHashesOf(list.outerHTML, hashing), groups: groupIds([child]) });
    }));
    return units;
  }

  function localOnlyGroups({
    main, offered, targetHashes, upstream, hashing,
  }) {
    const shown = new Set(offered.flatMap(({ groups }) => groups));
    const queues = new Map();
    const groups = [];
    [...main?.children || []].forEach((section) => groupBlocks([...section.children])
      .forEach((unit) => {
        const els = [unit].flat();
        const id = els[0].getAttribute(GROUP_ATTR);
        if (!id || shown.has(id) || !els[0].hasAttribute(ADDED_TAG)) return;
        const html = els.map((el) => {
          const clean = el.cloneNode(true);
          dropDiffAttrs(clean);
          return clean.outerHTML;
        }).join('');
        unitHashesOf(html, hashing)
          .forEach((hash) => queues.set(hash, [...(queues.get(hash) || []), id]));
        groups.push(id);
      }));
    const matches = lcsMatches(targetHashes, upstream);
    const places = new Map();
    let anchor = -1;
    targetHashes.forEach((hash, idx) => {
      if (matches.has(idx)) anchor = matches.get(idx);
      else if (queues.get(hash)?.length) {
        places.set(anchor, [...(places.get(anchor) || []), queues.get(hash).shift()]);
      }
    });
    return { places, groups };
  }

  // Local units a merge review accepted, as local-only records after the upstream unit before.
  async function acceptedRecords({
    target, blocks, accepted, after, hashing,
  }) {
    if (!target || !accepted.length) return after;
    const units = await getHashedBlocks(target, { ...hashing, withReviewHash: true });
    const upstream = new Map(blocks.map(({ hash }, idx) => [hash, idx]).reverse());
    const kept = new Map(after);
    let anchor = -1;
    units.forEach(({ hash, reviewHash: unit }) => {
      if (upstream.has(hash)) anchor = Math.max(anchor, upstream.get(hash));
      else if (accepted.includes(unit)) {
        kept.set(anchor, [...(kept.get(anchor) || []), record(null, hash)]);
      }
    });
    return kept;
  }

  /**
   * The records of a two-way merge, in upstream order: every upstream unit as inherited, except
   * decided records that still apply, and units offered in a group, which get its placeholder.
   * A group with only a local side gets an empty placeholder where its units are. Local units
   * the legacy review accepted are recorded as local-only.
   */
  async function reviewRecords({
    source, main = null, decided = new Map(), after: decidedAfter = new Map(), rejected = [],
    accepted = [], target, version = '', site, config,
  }) {
    const hashing = { site, config };
    const withReviewHash = rejected.length > 0;
    const blocks = await getHashedBlocks(source, { ...hashing, withReviewHash });
    const after = await acceptedRecords({
      target, blocks, accepted, after: decidedAfter, hashing,
    });
    const page = target?.cloneNode(true);
    if (page) removeLocTags(page);
    const targetHashes = page ? await getBlockHashes({ doc: page, ...hashing }) : [];
    const onTarget = new Set(targetHashes);
    const offered = offeredUnits(main, hashing);
    const local = localOnlyGroups({
      main, offered, targetHashes, upstream: blocks.map(({ hash }) => hash), hashing,
    });
    const queues = new Map();
    offered.forEach((unit) => unit.hashes
      .forEach((hash) => queues.set(hash, [...(queues.get(hash) || []), unit])));
    const records = [];
    const pending = {};
    const matched = new Set();
    const open = (id) => {
      if (pending[id]) return;
      records.push({ group: id });
      pending[id] = { span: [], proposal: [], version };
    };
    records.push(...(after.get(-1) || []));
    (local.places.get(-1) || []).forEach(open);
    blocks.forEach((entry, idx) => {
      const { hash } = entry;
      if (decided.has(idx)) {
        records.push(decided.get(idx));
      } else if (rejected.includes(entry.reviewHash) && !onTarget.has(hash)) {
        records.push(record(hash, null, version));
        matched.add(entry.reviewHash);
      } else if (queues.get(hash)?.length) {
        const { groups } = queues.get(hash).shift();
        groups.forEach(open);
        pending[groups[0]].span.push(record(hash, hash, version));
        pending[groups[0]].proposal.push(hash);
      } else {
        records.push(record(hash, hash, version));
      }
      records.push(...(after.get(idx) || []));
      (local.places.get(idx) || []).forEach(open);
    });
    offered.flatMap(({ groups }) => groups).forEach(open);
    local.groups.forEach(open);
    const state = main ? await withPageContext({ records, pending }, main.innerHTML, hashing)
      : { records, pending };
    return { ...state, matched: [...matched] };
  }

  async function regionalDiff(
    original,
    modified,
    acceptedHashes,
    rejectedHashes,
    {
      normalizeImages, site, config, reason = REASON.differs,
    } = {},
  ) {
    const equivalentSites = getEquivalentSites(config);

    const normalizedOriginal = await normalizeLinks(original, site, equivalentSites);
    const normalizedModified = await normalizeLinks(modified, site, equivalentSites);
    // optional connector hook
    if (normalizeImages) normalizeImages(normalizedOriginal, normalizedModified);
    const decisions = { accepted: acceptedHashes || [], rejected: rejectedHashes || [] };
    const diff = htmldiff(normalizedOriginal, normalizedModified, decisions);
    const output = buildHtmlFromDiff(
      diff,
      normalizedModified,
      decisions.accepted,
      decisions.rejected,
      { reason, nextId: createGroupIds(normalizedModified) },
    );
    return output.body.querySelector('main');
  }

  return {
    normalizeLinks: async (...args) => normalizeLinks(...args),
    removeRejectedBlocks,
    applyDecisions,
    reviewRecords,
    getBlockHashes,
    getContentHashes,
    getReviewHashes,
    getLegacyReviewHashes,
    smartMerge,
    regionalDiff,
  };
}
