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
import { issue } from './codes.js';
import { MAX_DEPTH, parseLocations, ownErrorIds } from './config.js';
import { parseLanguage, isSameBaseLanguage } from './language.js';
import {
  siteOf, isHidden, contains, relativePath, joinPath,
} from './paths.js';

const ancestorsOf = (locations, location) => {
  const result = [];
  const seen = new Set([location.id]);
  let current = location.source ? locations.get(location.source) : null;
  while (current && !seen.has(current.id)) {
    result.push(current);
    seen.add(current.id);
    current = current.source ? locations.get(current.source) : null;
  }
  return result;
};

function findCycles(locations) {
  const inCycle = new Set();
  const done = new Set();
  locations.forEach((start) => {
    const stack = [];
    let current = start;
    while (current && !done.has(current.id)) {
      const at = stack.indexOf(current.id);
      if (at !== -1) {
        stack.slice(at).forEach((id) => inCycle.add(id));
        break;
      }
      stack.push(current.id);
      current = current.source ? locations.get(current.source) : null;
    }
    stack.forEach((id) => done.add(id));
  });
  return inCycle;
}

function checkTree(locations, loadedSites, report) {
  const unresolved = new Set();
  locations.forEach((location) => {
    const { id, source } = location;
    if (!source || locations.has(source)) return;
    const sourceSite = siteOf(source);
    if (loadedSites.has(sourceSite)) {
      report(issue('error', 'unknown-source', {
        site: location.site, locationId: id, field: 'source', message: `Source ${source} is not a configured location.`,
      }));
    } else {
      unresolved.add(id);
      report(issue('warning', 'source-unresolved', {
        site: location.site, locationId: id, field: 'source', message: `Source ${source} was not found: the config of site ${sourceSite} can't be read.`,
      }));
    }
  });

  const inCycle = findCycles(locations);
  inCycle.forEach((id) => report(issue('error', 'cycle', {
    site: siteOf(id), locationId: id, field: 'source', message: `Location ${id} is part of a source cycle.`,
  })));

  locations.forEach((location) => {
    if (inCycle.has(location.id)) return;
    const depth = ancestorsOf(locations, location).length + 1;
    if (depth === MAX_DEPTH + 1) {
      report(issue('error', 'max-depth', {
        site: location.site, locationId: location.id, field: 'source', message: `Location ${location.id} is ${depth} levels deep; the maximum is ${MAX_DEPTH}.`,
      }));
    }
  });

  locations.forEach((location) => {
    const source = location.source && locations.get(location.source);
    if (!source || !parseLanguage(source.language) || !parseLanguage(location.language)) return;
    const base = { site: location.site, locationId: location.id, field: 'modes' };
    const same = isSameBaseLanguage(source.language, location.language);
    if (location.modes.includes('translate') && same) {
      report(issue('error', 'translate-same-language', {
        ...base, message: `Cannot translate ${source.language} to ${location.language}.`,
      }));
    }
    if (!location.modes.includes('translate') && !same) {
      report(issue('warning', 'cross-language-without-translate', {
        ...base, message: `Copy from ${source.language} to ${location.language} crosses languages without translate.`,
      }));
    }
  });
  return { unresolved, inCycle };
}

function propagate(locations, { issues, unresolved, inCycle }, report) {
  const own = ownErrorIds(issues);
  locations.forEach((location) => {
    const ancestors = ancestorsOf(locations, location);
    const base = { site: location.site, locationId: location.id, field: 'source' };
    if (!inCycle.has(location.id)) {
      const bad = ancestors.find((ancestor) => own.has(ancestor.id));
      if (bad) {
        report(issue('error', 'invalid-ancestor', {
          ...base, related: bad.id, message: `The source chain includes the invalid location ${bad.id}.`,
        }));
      }
    }
    if (unresolved.has(location.id)) {
      location.resolved = false;
      return;
    }
    const open = ancestors.find((ancestor) => unresolved.has(ancestor.id));
    if (open) {
      location.resolved = false;
      report(issue('warning', 'ancestor-unresolved', {
        ...base, related: open.id, message: `The source chain is incomplete above ${open.id}.`,
      }));
    }
  });
}

export function buildModel({ sites }) {
  const issues = [];
  const report = (entry) => issues.push(entry);
  const locations = new Map();
  const loadedSites = new Set();
  Object.entries(sites).forEach(([site, rows]) => {
    if (!rows) return;
    loadedSites.add(site);
    const parsed = parseLocations(rows, { site });
    parsed.issues.forEach(report);
    parsed.locations.forEach((location, id) => {
      if (!locations.has(id)) locations.set(id, location);
    });
  });
  const state = checkTree(locations, loadedSites, report);
  propagate(locations, { issues, ...state }, report);
  ownErrorIds(issues).forEach((id) => {
    const location = locations.get(id);
    if (location) location.valid = false;
  });
  return { locations, issues, loadedSites };
}

export function findLocation(model, site, path) {
  if (!path?.startsWith('/') || isHidden(path)) return null;
  let found = null;
  model.locations.forEach((location) => {
    if (location.site !== site || !contains(location.path, path)) return;
    if (!found || location.path.length > found.path.length) found = location;
  });
  return found;
}

function mapInto(model, from, path, to) {
  const mapped = joinPath(to.path, relativePath(from.path, path));
  const owner = findLocation(model, to.site, mapped);
  if (owner?.id !== to.id) return null;
  return { site: to.site, path: mapped, location: to };
}

export function sourcePage(model, site, path) {
  const location = findLocation(model, site, path);
  const source = location?.source && model.locations.get(location.source);
  return source ? mapInto(model, location, path, source) : null;
}

export function sourceChain(model, site, path) {
  const location = findLocation(model, site, path);
  if (!location) return [];
  const chain = [{ site, path, location }];
  const seen = new Set([location.id]);
  let next = sourcePage(model, site, path);
  while (next && !seen.has(next.location.id)) {
    chain.push(next);
    seen.add(next.location.id);
    next = sourcePage(model, next.site, next.path);
  }
  return chain;
}

export const targetLocations = (model, id) => [...model.locations.values()]
  .filter((location) => location.source === id && location.id !== id);

export function targetPages(model, site, path) {
  const location = findLocation(model, site, path);
  if (!location) return [];
  return targetLocations(model, location.id)
    .map((target) => mapInto(model, location, path, target))
    .filter(Boolean);
}

export function targetPath(model, location, sourcePath) {
  const source = model.locations.get(location.source);
  if (!source) return null;
  const mapped = joinPath(location.path, relativePath(source.path, sourcePath));
  return findLocation(model, location.site, mapped)?.id === location.id ? mapped : null;
}
