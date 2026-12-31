import test from 'node:test';
import assert from 'node:assert/strict';

import { pageEntry } from '../src/injected/runtime.js';
import { setupDom } from './helpers/dom.js';

function snapshotOf(t, html) {
  const { window, cleanup } = setupDom(html);
  t.after(cleanup);
  return { window };
}

test('implicit roles cover common HTML elements', async (t) => {
  snapshotOf(t, `<!doctype html><html><body>
    <nav>Menu</nav>
    <main><article><h2>Title</h2></article></main>
    <aside>Side</aside>
    <progress value="40" max="100"></progress>
    <input type="number" value="3" aria-label="Qty" />
    <input type="search" aria-label="Find" />
    <select multiple aria-label="Multi"><option>a</option></select>
    <details><summary>More</summary><p>content</p></details>
    <dialog open>Hi</dialog>
    <table><tr><th>Head</th><td>Cell</td></tr></table>
  </body></html>`);
  const snap = await pageEntry('snapshot');
  assert.match(snap.tree, /- navigation/);
  assert.match(snap.tree, /- main/);
  assert.match(snap.tree, /- article/);
  assert.match(snap.tree, /- complementary/);
  assert.match(snap.tree, /- progressbar \[ref=e\d+\] \[valuenow=40, valuemax=100\]/);
  assert.match(snap.tree, /- spinbutton "Qty" \[ref=e\d+\]/);
  assert.match(snap.tree, /- searchbox "Find" \[ref=e\d+\]/);
  assert.match(snap.tree, /- listbox "Multi" \[ref=e\d+\] \[multiple\]/);
  assert.match(snap.tree, /- group/);
  assert.match(snap.tree, /- button "More"/);
  assert.match(snap.tree, /- dialog "Hi"/);
  assert.match(snap.tree, /- table/);
  assert.match(snap.tree, /- columnheader "Head"/);
  assert.match(snap.tree, /- cell "Cell"/);
});

test('section only gets the region role when it has an accessible name', async (t) => {
  snapshotOf(t, `<!doctype html><html><body>
    <section id="nameless"><p>plain</p></section>
    <section aria-label="Named section"><p>named</p></section>
  </body></html>`);
  const snap = await pageEntry('snapshot');
  assert.match(snap.tree, /- region "Named section"/);
  assert.equal((snap.tree.match(/- region /g) ?? []).length, 1, 'only the named section should be a region');
});

test('labels, aria-label, aria-labelledby and placeholder name controls', async (t) => {
  snapshotOf(t, `<!doctype html><html><body>
    <label for="a">First</label><input id="a" />
    <label>Second <input /></label>
    <div id="lbl">Third</div><input aria-labelledby="lbl" />
    <input aria-label="Fourth" />
    <input placeholder="Fifth" />
    <input type="submit" value="Send it" />
  </body></html>`);
  const snap = await pageEntry('snapshot');
  assert.match(snap.tree, /- textbox "First"/);
  assert.match(snap.tree, /- textbox "Second"/);
  assert.match(snap.tree, /- textbox "Third"/);
  assert.match(snap.tree, /- textbox "Fourth"/);
  assert.match(snap.tree, /- textbox "Fifth"/);
  assert.match(snap.tree, /- button "Send it"/);
  assert.ok(!/^\s*- label/m.test(snap.tree), 'labels must not clutter the tree');
});

test('state flags: checked, disabled, expanded, pressed, selected, required, readonly, invalid', async (t) => {
  snapshotOf(t, `<!doctype html><html><body>
    <input type="checkbox" checked aria-label="Agree" />
    <button disabled>Disabled</button>
    <button aria-expanded="true">Toggle</button>
    <button aria-pressed="false">Pin</button>
    <div role="tab" aria-selected="true">Tab</div>
    <input required readonly aria-invalid="true" aria-label="Req" />
    <div role="progressbar" aria-valuenow="7" aria-label="Load"></div>
  </body></html>`);
  const snap = await pageEntry('snapshot');
  assert.match(snap.tree, /checkbox "Agree" \[ref=e\d+\] \[checked=true\]/);
  assert.match(snap.tree, /button "Disabled" \[ref=e\d+\] \[disabled\]/);
  assert.match(snap.tree, /button "Toggle" \[ref=e\d+\] \[expanded=true\]/);
  assert.match(snap.tree, /button "Pin" \[ref=e\d+\] \[pressed=false\]/);
  assert.match(snap.tree, /tab "Tab" \[ref=e\d+\] \[selected=true\]/);
  assert.match(snap.tree, /textbox "Req" \[ref=e\d+\] \[required, readonly, invalid\]/);
  assert.match(snap.tree, /progressbar "Load" \[ref=e\d+\] \[valuenow=7\]/);
});

test('button name prefers nested img alt; images become img with alt name', async (t) => {
  snapshotOf(t, `<!doctype html><html><body>
    <button><img alt="Close dialog" /></button>
    <img src="x.png" alt="Logo" />
    <img src="y.png" alt="" />
  </body></html>`);
  const snap = await pageEntry('snapshot');
  assert.match(snap.tree, /- button "Close dialog"/);
  assert.match(snap.tree, /- img "Logo"/);
  assert.ok(!/images\/presentation|img ""/.test(snap.tree));
});

test('hidden and aria-hidden elements stay out of the snapshot', async (t) => {
  snapshotOf(t, `<!doctype html><html><body>
    <button>Visible</button>
    <button style="display:none">Gone</button>
    <button aria-hidden="true">AriaGone</button>
    <div hidden><button>HiddenAttr</button></div>
  </body></html>`);
  const snap = await pageEntry('snapshot');
  assert.match(snap.tree, /button "Visible"/);
  assert.ok(!snap.tree.includes('Gone'));
  assert.ok(!snap.tree.includes('AriaGone'));
  assert.ok(!snap.tree.includes('HiddenAttr'));
});

test('refs round-trip: role= selector can target an element by its snapshot name', async (t) => {
  snapshotOf(t, `<!doctype html><html><body>
    <label for="q">Query</label><input id="q" />
    <button>Search</button>
  </body></html>`);
  const snap = await pageEntry('snapshot');
  const nameMatch = /button "Search" \[ref=(e\d+)\]/.exec(snap.tree);
  assert.ok(nameMatch);
  const byRole = await pageEntry('probe', { selector: 'role=button[name="Search"]' });
  assert.equal(byRole.found, true);
  const byRef = await pageEntry('probe', { selector: `ref=${nameMatch[1]}` });
  assert.equal(byRef.found, true);
  assert.equal(byRef.tag, 'button');
});

test('text nodes are included but not duplicated from headings or buttons', async (t) => {
  snapshotOf(t, `<!doctype html><html><body>
    <h1>Heading</h1>
    <button>Click me</button>
    <p>Body paragraph text</p>
  </body></html>`);
  const snap = await pageEntry('snapshot');
  assert.match(snap.tree, /- text: Body paragraph text/);
  const paragraphOccurrences = (snap.tree.match(/Body paragraph text/g) ?? []).length;
  assert.equal(paragraphOccurrences, 1);
});
