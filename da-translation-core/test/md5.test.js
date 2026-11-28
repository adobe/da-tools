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
import { md5 } from '../src/backend/md5.js';

describe('md5', () => {
  it('matches the reference vectors', () => {
    expect(md5('')).to.equal('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5('abc')).to.equal('900150983cd24fb0d6963f7d28e17f72');
    expect(md5('The quick brown fox jumps over the lazy dog')).to.equal('9e107d9d372bb6826bd81d3542a419d6');
    expect(md5('12345678901234567890123456789012345678901234567890123456789012345678901234567890')).to.equal('57edf4a22be3c955ac49da2e2107b67a');
  });

  it('hashes bytes and strings alike, across block boundaries', () => {
    const text = 'x'.repeat(200);
    expect(md5(new TextEncoder().encode(text))).to.equal(md5(text));
    expect(md5('x'.repeat(55))).to.have.length(32);
    expect(md5('x'.repeat(56))).to.not.equal(md5('x'.repeat(55)));
  });

  it('hashes non-ASCII text as UTF-8', () => {
    expect(md5('é')).to.equal('66ddcd97cfdeabb2f6fb8a999b4bc76f');
  });
});
