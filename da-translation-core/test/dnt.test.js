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
import { expect, merge, page } from './helpers.js';
import {
  applyDnt, restoreDnt, sanitizeTranslated, safeUrl,
} from '../src/dnt.js';

describe('do-not-translate', () => {
  it('wraps content rules and placeholder tokens in translate="no" spans', () => {
    const html = applyDnt({ merge, html: page(['Welcome to Acme Cloud', 'Hello {{name}}, buy Acme Cloud']), rules: ['Acme Cloud'] });
    expect(html.match(/<span[^>]*dnt-text[^>]*>Acme Cloud<\/span>/g)).to.have.length(2);
    expect(html).to.match(/<span[^>]*translate="no"[^>]*>\{\{name\}\}<\/span>/);
    expect(html).to.include('Welcome to ');
  });

  it('marks code and the metadata block, and does not re-wrap protected text', () => {
    const source = '<body><header></header><main><div><p>Run <code>Acme</code> now</p><p translate="no">Acme</p></div></main><div class="da-metadata"><div><div>title</div><div>Acme</div></div></div><footer></footer></body>';
    const html = applyDnt({ merge, html: source, rules: ['Acme'] });
    expect(html).to.match(/<code[^>]*translate="no"[^>]*>Acme<\/code>/);
    expect(html).to.match(/<div[^>]*da-metadata[^>]*translate="no"|<div[^>]*translate="no"[^>]*da-metadata/);
    expect(html).to.not.include('dnt-text');
  });

  it('restores from the returned HTML alone', () => {
    const marked = applyDnt({ merge, html: page(['Acme Cloud and {{name}}']), rules: ['Acme Cloud'] });
    const translated = marked.replace('and', 'und');
    const restored = restoreDnt({ merge, html: translated });
    expect(restored).to.include('Acme Cloud und {{name}}');
    expect(restored).to.not.include('translate=');
    expect(restored).to.not.include('dnt-text');
  });

  it('keeps a body-only page body-only', () => {
    const html = applyDnt({ merge, html: page('Plain') });
    expect(html.startsWith('<body>')).to.equal(true);
  });

  it('escapes regular expression characters in rules', () => {
    const html = applyDnt({ merge, html: page('Buy C++ (now)'), rules: ['C++ (now)'] });
    expect(html).to.include('>C++ (now)</span>');
  });

  it('keeps translate="no" the author set, and removes only what it added', () => {
    const source = '<body><main><div><p translate="no">Keep</p><p>Run <code>x</code></p></div></main></body>';
    const restored = restoreDnt({ merge, html: applyDnt({ merge, html: source }) });
    expect(restored).to.match(/<p[^>]*translate="no"[^>]*>Keep<\/p>/);
    expect(restored).to.match(/<code>x<\/code>/);
    expect(restored).to.not.include('data-dnt-added');
  });

  it('accepts only relative, http, https, mailto and tel URLs', () => {
    ['/a', 'a/b', 'https://x.test', 'http://x.test', 'mailto:a@b.c', 'tel:123', '#top'].forEach((url) => {
      expect(safeUrl(url), url).to.equal(true);
    });
    ['javascript:alert(1)', ' JaVa\tScript:alert(1)', 'data:text/html,x', 'vbscript:x'].forEach((url) => {
      expect(safeUrl(url), url).to.equal(false);
    });
  });

  it('sanitizes returned HTML against the source page', () => {
    const source = '<body><main><div><p><a href="/safe">a</a></p></div></main><div class="da-metadata"><div><div>title</div><div>T</div></div></div></body>';
    const returned = '<body><main><div><p><a href="javascript:x" onclick="y()">a</a></p><iframe src="https://x.test"></iframe></div></main><div class="da-metadata"><div><div>acceptedHashes</div><div>z</div></div></div></body>';
    const clean = sanitizeTranslated({ merge, html: returned, sourceHtml: source });
    expect(clean).to.include('href="/safe"');
    expect(clean).to.not.include('javascript:');
    expect(clean).to.not.include('onclick');
    expect(clean).to.not.include('iframe');
    expect(clean).to.not.include('acceptedHashes');
    expect(clean).to.include('<div>T</div>');
    const without = sanitizeTranslated({ merge, html: returned });
    expect(without).to.not.include('da-metadata');
  });
});
