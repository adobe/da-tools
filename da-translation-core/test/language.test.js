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
  parseLanguage, baseLanguage, isSameBaseLanguage, languageLabel,
} from '../src/language.js';

describe('language', () => {
  it('canonicalizes tags', () => {
    expect(parseLanguage('en-us').tag).to.equal('en-US');
    expect(parseLanguage(' zh-hant-tw ').tag).to.equal('zh-Hant-TW');
    expect(parseLanguage('es-419').tag).to.equal('es-419');
    expect(parseLanguage('DE').tag).to.equal('de');
  });

  it('rejects invalid tags', () => {
    ['', 'x', 'english', 'en_US', 'en-', '123'].forEach((value) => {
      expect(parseLanguage(value), value).to.equal(null);
    });
  });

  it('compares base languages', () => {
    expect(baseLanguage('en-GB')).to.equal('en');
    expect(isSameBaseLanguage('en-GB', 'en-US')).to.equal(true);
    expect(isSameBaseLanguage('en', 'de')).to.equal(false);
    expect(isSameBaseLanguage('en', 'nope!')).to.equal(false);
  });

  it('labels a tag', () => {
    expect(languageLabel('de')).to.be.a('string').and.not.equal('');
  });
});
