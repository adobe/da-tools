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
import * as Y from 'yjs';
import { prosemirrorToYXmlFragment } from 'y-prosemirror';
import { DOMSerializer } from 'prosemirror-model';
import { expect } from './test-utils.js';
import { doc2aem } from '../src/doc/parser.js';
import { getSchema } from '../src/doc/schema.js';

const collapseTagWhitespace = (str) => str.replace(/>\s+</g, '><');
const collapseWhitespace = (str) => collapseTagWhitespace(str.replace(/\s+/g, ' ')).trim();

describe('YDoc to HTML conversion', () => {
  it('block table with bolded and italic class name text produces correct class in doc2aem', async () => {
    const schema = getSchema();

    // Build the ProseMirror doc entirely from scratch — no aem2doc involved.
    // This mirrors a ydoc that arrives from a collaborative editing session where
    // the block name cell already has a bold mark applied.
    const nameCell = schema.nodes.table_cell.create(null, [
      schema.nodes.paragraph.create(null, [
        schema.text('hello', [schema.marks.strong.create(), schema.marks.em.create()]),
      ]),
    ]);
    const dataCell = schema.nodes.table_cell.create(null, [
      schema.nodes.paragraph.create(null, [schema.text('Row 1 - Column 1')]),
    ]);
    const pmDoc = schema.nodes.doc.create(null, [
      schema.nodes.table.create(null, [
        schema.nodes.table_row.create(null, [nameCell]),
        schema.nodes.table_row.create(null, [dataCell]),
      ]),
    ]);

    const yDoc = new Y.Doc();
    prosemirrorToYXmlFragment(pmDoc, yDoc.getXmlFragment('prosemirror'));

    // doc2aem calls tableToBlock -> getText, which must traverse through the strong
    // wrapper to reach the text node and return "hello".
    const result = doc2aem(yDoc);
    const collapsed = collapseWhitespace(result);

    expect(collapsed, 'block class name should be "hello" even when text is bolded and italic').to.include('class="hello"');
  });

  it('image node toDOM includes data-edit-as when editAs is set', () => {
    const schema = getSchema();
    const imageNode = schema.nodes.image.create({
      src: 'https://example.com/foo.jpg',
      alt: 'Alt Text',
      editAs: 'image',
    });

    const [tag, attrs] = schema.nodes.image.spec.toDOM(imageNode);
    expect(tag).to.equal('img');
    expect(attrs['data-edit-as']).to.equal('image');
  });

  it('image node toDOM emits data-asset-src', () => {
    const schema = getSchema();
    const imageNode = schema.nodes.image.create({
      src: 'https://example.com/foo.jpg',
      dataAssetSrc: 'urn:aaid:aem:1',
    });

    const [tag, attrs] = schema.nodes.image.spec.toDOM(imageNode);
    expect(tag).to.equal('img');
    expect(attrs['data-asset-src']).to.equal('urn:aaid:aem:1');
    if (typeof document !== 'undefined') {
      const dom = DOMSerializer.fromSchema(schema).serializeNode(imageNode);
      expect(dom.getAttribute('data-asset-src')).to.equal('urn:aaid:aem:1');
    }
  });

  it('image node toDOM omits null data-asset-src', () => {
    const schema = getSchema();
    const imageNode = schema.nodes.image.create({
      src: 'https://example.com/foo.jpg',
      dataAssetSrc: null,
    });

    const [, attrs] = schema.nodes.image.spec.toDOM(imageNode);
    expect(attrs).to.not.have.property('data-asset-src');
  });

  it('image node toDOM omits data-edit-as for normal images', () => {
    const schema = getSchema();
    const imageNode = schema.nodes.image.create({
      src: 'https://example.com/foo.jpg',
      alt: 'Alt Text',
    });

    const [, attrs] = schema.nodes.image.spec.toDOM(imageNode);
    expect(attrs).to.not.have.property('data-edit-as');
  });

  it('link-img image node serializes to a plain <a> with title alt, no <picture>', async () => {
    const schema = getSchema();

    const imageNode = schema.nodes.image.create({
      src: 'https://example.com/foo.jpg',
      alt: 'Alt Text',
      editAs: 'image',
    });
    const pmDoc = schema.nodes.doc.create(null, [
      schema.nodes.paragraph.create(null, [imageNode]),
    ]);

    const yDoc = new Y.Doc();
    prosemirrorToYXmlFragment(pmDoc, yDoc.getXmlFragment('prosemirror'));

    const result = doc2aem(yDoc);
    const collapsed = collapseWhitespace(result);

    expect(collapsed).to.include('<p><a href="https://example.com/foo.jpg" title="Alt Text" data-edit-as="image">https://example.com/foo.jpg</a></p>');
    expect(collapsed).to.not.include('<picture>');
  });

  it('editable image link keeps data-asset-src through Yjs serialization', () => {
    const schema = getSchema();
    const imageNode = schema.nodes.image.create({
      src: 'https://example.com/foo.jpg',
      alt: 'Alt Text',
      dataAssetSrc: 'urn:aaid:aem:1',
      editAs: 'image',
    });
    const pmDoc = schema.nodes.doc.create(null, [
      schema.nodes.paragraph.create(null, [imageNode]),
    ]);

    const yDoc = new Y.Doc();
    prosemirrorToYXmlFragment(pmDoc, yDoc.getXmlFragment('prosemirror'));

    const result = collapseWhitespace(doc2aem(yDoc));
    expect(result).to.include('data-edit-as="image"');
    expect(result).to.include('data-asset-src="urn:aaid:aem:1"');
  });

  it('link mark keeps data-asset-src through Yjs serialization', () => {
    const schema = getSchema();
    const link = schema.marks.link.create({
      href: '/media_report.pdf',
      dataAssetSrc: 'urn:dach:aem:1',
    });
    const pmDoc = schema.nodes.doc.create(null, [
      schema.nodes.paragraph.create(null, [
        schema.text('report.pdf', [link]),
      ]),
    ]);

    const yDoc = new Y.Doc();
    prosemirrorToYXmlFragment(pmDoc, yDoc.getXmlFragment('prosemirror'));

    const result = collapseWhitespace(doc2aem(yDoc));
    expect(result).to.include('<a href="/media_report.pdf" data-asset-src="urn:dach:aem:1">report.pdf</a>');
  });
});
