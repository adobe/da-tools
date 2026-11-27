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
const TAG = /^[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?(-([a-z0-9]{5,8}|\d[a-z0-9]{3}))*$/i;

export function parseLanguage(value) {
  const raw = String(value ?? '').trim();
  if (!raw || !TAG.test(raw)) return null;
  const [language, ...rest] = raw.split('-');
  const parts = [language.toLowerCase()];
  rest.forEach((part, index) => {
    if (index === 0 && part.length === 4 && /^[a-z]+$/i.test(part)) {
      parts.push(part[0].toUpperCase() + part.slice(1).toLowerCase());
    } else if (part.length === 2 || /^\d{3}$/.test(part)) {
      parts.push(part.toUpperCase());
    } else {
      parts.push(part.toLowerCase());
    }
  });
  return { tag: parts.join('-'), base: parts[0] };
}

export const baseLanguage = (value) => parseLanguage(value)?.base ?? null;

export const isSameBaseLanguage = (one, other) => {
  const first = baseLanguage(one);
  return Boolean(first) && first === baseLanguage(other);
};

export function languageLabel(tag) {
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(tag);
    if (name && name !== tag) return name;
  } catch {
    return tag;
  }
  return tag;
}
