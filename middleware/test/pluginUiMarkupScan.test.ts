import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { scanPluginUiMarkup } from '../src/plugins/pluginUiMarkupScan.js';

/** ADR 0366: plugin UIs style through the vocabulary and leave the title to the host. */
describe('plugin UI markup scan (ADR 0366)', () => {
  const html = (content: string) => [{ path: 'ui/index.html', content }];

  it('passes a document that only uses classes', () => {
    assert.deepEqual(
      scanPluginUiMarkup(html('<body class="harness-admin">\n<p class="harness-subtitle">x</p>\n</body>')),
      [],
    );
  });

  it('reports a style attribute with file and line', () => {
    const [hit] = scanPluginUiMarkup(html('<body>\n<form id="f" style="display: flex">\n</body>'));
    assert.equal(hit?.kind, 'inline-style');
    assert.equal(hit?.file, 'ui/index.html');
    assert.equal(hit?.line, 2);
  });

  it('reports a style element and a page title', () => {
    const kinds = scanPluginUiMarkup(html('<style>p{}</style>\n<h1 id="title">X</h1>')).map((o) => o.kind);
    assert.deepEqual(kinds, ['style-element', 'page-title']);
  });

  it('ignores what a comment says', () => {
    assert.deepEqual(scanPluginUiMarkup(html('<!-- no <style>, no style="x", no <h1> -->\n<p>x</p>')), []);
  });

  it('does not take data-style or h2 for a rule', () => {
    assert.deepEqual(scanPluginUiMarkup(html('<p data-style="x">y</p><h2>z</h2>')), []);
  });

  it('reports setAttribute("style") in a script, not the CSSOM', () => {
    const hits = scanPluginUiMarkup([
      { path: 'ui/app.js', content: "el.setAttribute('style', 'color: red');\nel.style.color = 'red';" },
    ]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.line, 1);
  });
});
