import { expect, merge, page } from './helpers.js';
import { applyDnt, restoreDnt } from '../src/dnt.js';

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
});
