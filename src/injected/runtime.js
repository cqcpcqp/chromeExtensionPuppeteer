/**
 * Page-side runtime for chrome-pw.
 *
 * IMPORTANT: `pageEntry` is serialized by chrome.scripting.executeScript and
 * re-created inside the page's MAIN world. It must therefore be completely
 * self-contained: no imports, no references to module-scope variables, and no
 * expected closure. Everything it needs is defined inside the function body or
 * read from the page's own globals.
 *
 * State lives on `globalThis[Symbol.for('chrome-pw.state')]`, so it survives
 * across injections within the same document and vanishes on navigation.
 *
 * Ops (dispatched by `op`):
 *   ping          -> { ok: true }
 *   probe         -> element lookup + actionability data
 *   act           -> perform an interaction on a resolved element
 *   read          -> read a property from a resolved element
 *   snapshot      -> accessibility-style tree + refs
 *   installMonitor-> patch console + error listeners (idempotent)
 *   flushEvents   -> drain buffered console/pageerror events
 *   history       -> back / forward
 *   pageInfo      -> url / title / html
 *
 * Selectors: CSS, `text=...`, `role=button[name="..."]`, `ref=eN`, plus
 * `:has-text("...")` and `:visible` suffixes on CSS selectors.
 */

export async function pageEntry(op, payload = {}) {
  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const STATE_KEY = Symbol.for('chrome-pw.state');
  let state = globalThis[STATE_KEY];
  // State belongs to one document: a new realm (navigation, or a recycled
  // global in tests) must start fresh, otherwise stale refs and monitor flags
  // leak across documents.
  if (!state || state.document !== document) {
    state = {
      document,
      refs: new Map(), // ref -> Element (from the latest snapshot)
      elements: new Map(), // probe ref -> Element (from query/act)
      refCounter: 0,
      elementCounter: 0,
      events: [],
      monitorInstalled: false,
    };
    globalThis[STATE_KEY] = state;
  }

  // ---------------------------------------------------------------------------
  // Small helpers (all inside this function: they get serialized with it)
  // ---------------------------------------------------------------------------
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden) return false;
    if (el.closest && el.closest('[hidden]')) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (parseFloat(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isEnabled(el) {
    if (!el) return false;
    if (el.disabled === true) return false;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
    if (el.closest && el.closest('fieldset[disabled]')) return false;
    return true;
  }

  function isChecked(el) {
    if (!el) return false;
    if (typeof el.checked === 'boolean') return el.checked;
    const v = el.getAttribute && el.getAttribute('aria-checked');
    return v === 'true' || v === 'mixed';
  }

  function textOf(el) {
    if (!el) return '';
    return (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim();
  }

  function describe(el) {
    return {
      tag: el.tagName ? el.tagName.toLowerCase() : '',
      type: el.getAttribute ? el.getAttribute('type') || '' : '',
      id: el.id || '',
      name: el.getAttribute ? el.getAttribute('name') || '' : '',
      role: el.getAttribute ? el.getAttribute('role') || '' : '',
      text: textOf(el).slice(0, 200),
    };
  }

  function elementRef(el) {
    // Element handles are intentionally short-lived proxies: every probe
    // allocates a fresh id, and callers should not keep them long.
    for (const [key, value] of state.elements) {
      if (value === el) return key;
    }
    const id = `h${++state.elementCounter}`;
    state.elements.set(id, el);
    if (state.elements.size > 500) {
      const first = state.elements.keys().next().value;
      state.elements.delete(first);
    }
    return id;
  }

  function byRef(ref) {
    if (state.refs.has(ref)) return state.refs.get(ref);
    if (state.elements.has(ref)) return state.elements.get(ref);
    return null;
  }

  function parseRoleSelector(selector) {
    // role=button[name="Submit"]  or  role=textbox
    const m = /^role=([a-zA-Z-]+)(?:\[name=(?:"([^"]*)"|'([^']*)'|([^\]]*))\])?$/.exec(selector);
    if (!m) return null;
    return { role: m[1].toLowerCase(), name: m[2] ?? m[3] ?? m[4] ?? null };
  }

  function implicitRole(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'area' && el.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return 'button';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (type === 'file') return 'button';
      if (type === 'hidden') return '';
      return 'textbox';
    }
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'img') return el.getAttribute('alt') === '' ? 'presentation' : 'img';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'aside') return 'complementary';
    if (tag === 'article') return 'article';
    if (tag === 'section') return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : '';
    if (tag === 'header') return el.closest('article,aside,main,nav,section') ? '' : 'banner';
    if (tag === 'footer') return el.closest('article,aside,main,nav,section') ? '' : 'contentinfo';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'li') return 'listitem';
    if (tag === 'dl') return 'list';
    if (tag === 'dt') return 'term';
    if (tag === 'dd') return 'definition';
    if (tag === 'table') return 'table';
    if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') return 'rowgroup';
    if (tag === 'tr') return 'row';
    if (tag === 'th') return 'columnheader';
    if (tag === 'td') return 'cell';
    if (tag === 'summary') return 'button';
    if (tag === 'details') return 'group';
    if (tag === 'dialog') return 'dialog';
    if (tag === 'fieldset') return 'group';
    if (tag === 'legend') return '';
    if (tag === 'figure') return 'figure';
    if (tag === 'progress') return 'progressbar';
    if (tag === 'meter') return 'meter';
    if (tag === 'output') return 'status';
    if (tag === 'iframe') return 'iframe';
    if (tag === 'video') return el.hasAttribute('controls') ? 'video' : '';
    if (tag === 'audio') return el.hasAttribute('controls') ? 'audio' : '';
    return '';
  }

  function roleOf(el) {
    return (el.getAttribute('role') || implicitRole(el) || '').toLowerCase();
  }

  function cssEscape(value) {
    // Browsers ship CSS.escape; jsdom and some embeddings do not.
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
  }

  function accessibleName(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria.trim();
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const parts = labelledby.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean);
      if (parts.length) return parts.map((p) => textOf(p)).join(' ').trim();
    }
    if (el.id) {
      const label = document.querySelector(`label[for="${cssEscape(el.id)}"]`);
      if (label) return textOf(label);
    }
    const wrapping = el.closest('label');
    if (wrapping) {
      const t = textOf(wrapping);
      if (t) return t;
    }
    const alt = el.getAttribute('alt');
    if (alt) return alt.trim();
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) return placeholder.trim();
    const title = el.getAttribute('title');
    if (title) return title.trim();

    // Text content is a reasonable accessible-name fallback for widget roles
    // (button, link, heading, ...), but not for form fields: for those, an
    // unlabeled control should report an empty name rather than its options
    // or surrounding text.
    // <input type=submit|button|reset> uses its value attribute as the name.
    if (el.tagName === 'INPUT') {
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (['submit', 'button', 'reset'].includes(type)) {
        const value = el.getAttribute('value');
        if (value) return value.trim().slice(0, 120);
      }
    }
    // <details> is named by its <summary>, not by its entire content.
    if (el.tagName === 'DETAILS') {
      const summary = el.querySelector('summary');
      if (summary) return textOf(summary).slice(0, 120);
      return '';
    }
    // <img> nested inside a control contributes its alt text.
    if (el.tagName !== 'IMG') {
      const img = el.querySelector?.('img[alt]');
      if (img && img.getAttribute('alt')) {
        const t = img.getAttribute('alt').trim();
        if (t) return t.slice(0, 120);
      }
    }

    const role = roleOf(el);
    const nameFromContent = role === 'button' || role === 'link' || role === 'heading'
      || role === 'listitem' || role === 'option' || role === 'tab' || role === 'menuitem'
      || role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'treeitem'
      || role === 'cell' || role === 'columnheader' || role === 'rowheader' || role === 'tooltip'
      || role === 'status' || role === 'alert' || role === 'term' || role === 'definition'
      || role === 'figure' || role === 'dialog' || role === 'region'
      || role === 'article' || role === 'presentation' || role === '';
    return nameFromContent ? textOf(el).slice(0, 120) : '';
  }

  function resolveAll(selector, root = document) {
    if (typeof selector !== 'string') return [];
    let sel = selector.trim();

    // ref=e5
    if (sel.startsWith('ref=')) {
      const el = byRef(sel.slice(4));
      return el && root.contains(el) ? [el] : el && root === document ? [el] : [];
    }

    // role=...
    const roleSel = parseRoleSelector(sel);
    if (roleSel) {
      const candidates = [...root.querySelectorAll('*')];
      return candidates.filter((el) => {
        if (roleOf(el) !== roleSel.role) return false;
        if (roleSel.name !== null && accessibleName(el) !== roleSel.name) return false;
        return true;
      });
    }

    // text=...
    if (sel.startsWith('text=')) {
      const needle = sel.slice(5).trim().toLowerCase();
      if (!needle) return [];
      const all = [...root.querySelectorAll('*')];
      const matched = all.filter((el) => {
        if (!isVisible(el)) return false;
        const t = textOf(el).toLowerCase();
        return t.includes(needle);
      });
      // keep the innermost matches (drop elements that contain another match)
      return matched.filter((el) => !matched.some((other) => other !== el && el.contains(other)));
    }

    // CSS with optional :has-text("...") / :visible suffixes
    let hasText = null;
    let needVisible = false;
    const textMatch = /:has-text\((?:"([^"]*)"|'([^']*)')\)/.exec(sel);
    if (textMatch) {
      hasText = (textMatch[1] ?? textMatch[2] ?? '').toLowerCase();
      sel = sel.replace(textMatch[0], '');
    }
    if (sel.includes(':visible')) {
      needVisible = true;
      sel = sel.replace(/:visible/g, '');
    }
    let nodes;
    try {
      nodes = [...root.querySelectorAll(sel)];
    } catch {
      return [];
    }
    if (hasText !== null) nodes = nodes.filter((el) => textOf(el).toLowerCase().includes(hasText));
    if (needVisible) nodes = nodes.filter(isVisible);
    return nodes;
  }

  function resolveOne(selector, index = 0, required = false) {
    const all = resolveAll(selector);
    const resolvedIndex = index < 0 ? all.length + index : index;
    const el = all[resolvedIndex] ?? null;
    if (required && !el) {
      throw Object.assign(new Error(`No element matches selector ${JSON.stringify(selector)} at index ${index}`), {
        name: 'ElementNotFoundError',
      });
    }
    return el;
  }

  function boxOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }

  function mouseEvent(type, extra = {}) {
    return new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: 0,
      buttons: type === 'mousedown' || type === 'pointerdown' ? 1 : 0,
      clientX: extra.clientX ?? 0,
      clientY: extra.clientY ?? 0,
      ...extra,
    });
  }

  function pointerEvent(type, extra = {}) {
    if (typeof PointerEvent !== 'function') return mouseEvent(type.replace('pointer', 'mouse'), extra);
    return new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons: type === 'pointerdown' ? 1 : 0,
      ...extra,
    });
  }

  function dispatchSyntheticClick(el) {
    const rect = el.getBoundingClientRect();
    const init = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    el.dispatchEvent(pointerEvent('pointerdown', init));
    el.dispatchEvent(mouseEvent('mousedown', init));
    el.dispatchEvent(pointerEvent('pointerup', init));
    el.dispatchEvent(mouseEvent('mouseup', init));
    // Native .click() dispatches a click event and runs activation behaviour
    // (checkbox toggle, link navigation, form submit). It is still untrusted.
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(mouseEvent('click', init));
  }

  function nativeValueSetter(el) {
    if (el instanceof HTMLTextAreaElement) {
      const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      return desc && desc.set ? desc.set : null;
    }
    if (el instanceof HTMLInputElement) {
      const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      return desc && desc.set ? desc.set : null;
    }
    return null;
  }

  function setNativeValue(el, value) {
    const setter = nativeValueSetter(el);
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  function fireInput(el, value, inputType = 'insertText') {
    let event;
    try {
      event = new InputEvent('input', { bubbles: true, cancelable: false, composed: true, inputType, data: value });
    } catch {
      event = new Event('input', { bubbles: true, composed: true });
    }
    el.dispatchEvent(event);
  }

  function fireChange(el) {
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  function targetValue(el) {
    if ('value' in el && el.value !== undefined) return el.value;
    return textOf(el);
  }

  function keyInit(key, extra = {}) {
    return { key, code: extra.code ?? key, bubbles: true, cancelable: true, composed: true, ...extra };
  }

  // ---------------------------------------------------------------------------
  // Ops
  // ---------------------------------------------------------------------------
  async function opProbe(p) {
    const all = resolveAll(p.selector, p.root === 'document' ? document : document);
    const idx = (p.index ?? 0) < 0 ? all.length + (p.index ?? 0) : (p.index ?? 0);
    const el = all[idx] ?? null;
    if (!el) return { found: false, count: all.length };
    return {
      found: true,
      count: all.length,
      visible: isVisible(el),
      enabled: isEnabled(el),
      checked: isChecked(el),
      box: boxOf(el),
      tag: el.tagName.toLowerCase(),
      ref: elementRef(el),
      info: describe(el),
    };
  }

  async function opAct(p) {
    const el = resolveOne(p.selector, p.index ?? 0);
    if (!el) return { ok: false, reason: 'not-found' };
    const action = p.action;

    if (action === 'focus') {
      el.focus();
      return { ok: true };
    }
    if (action === 'scrollIntoViewIfNeeded') {
      el.scrollIntoView({ block: 'center', inline: 'center' });
      return { ok: true };
    }
    if (action === 'hover') {
      if (!isVisible(el)) return { ok: false, reason: 'not-visible' };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      const init = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
      el.dispatchEvent(pointerEvent('pointerover', init));
      el.dispatchEvent(pointerEvent('pointermove', init));
      el.dispatchEvent(mouseEvent('mouseover', init));
      el.dispatchEvent(mouseEvent('mousemove', init));
      return { ok: true };
    }

    // Actionability checks for interactions
    if (!isVisible(el)) return { ok: false, reason: 'not-visible' };
    if (action !== 'fill' && action !== 'type' && action !== 'press' && action !== 'selectOption') {
      if (!isEnabled(el)) return { ok: false, reason: 'disabled' };
    }
    el.scrollIntoView({ block: 'center', inline: 'center' });

    switch (action) {
      case 'click': {
        el.focus?.();
        dispatchSyntheticClick(el);
        return { ok: true, trusted: false };
      }
      case 'dblclick': {
        el.focus?.();
        dispatchSyntheticClick(el);
        dispatchSyntheticClick(el);
        el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, composed: true }));
        return { ok: true, trusted: false };
      }
      case 'fill': {
        el.focus?.();
        if (el.isContentEditable) {
          el.textContent = p.value ?? '';
          fireInput(el, p.value ?? '');
          fireChange(el);
          return { ok: true, trusted: false };
        }
        setNativeValue(el, p.value ?? '');
        fireInput(el, p.value ?? '');
        fireChange(el);
        return { ok: true, trusted: false };
      }
      case 'type':
      case 'pressSequentially': {
        const text = String(p.text ?? '');
        el.focus?.();
        const current = targetValue(el);
        let value = p.replace === true ? '' : current;
        if (p.replace === true) setNativeValue(el, '');
        for (const ch of text) {
          el.dispatchEvent(new KeyboardEvent('keydown', keyInit(ch, { keyCode: ch.charCodeAt(0) })));
          el.dispatchEvent(new KeyboardEvent('keypress', keyInit(ch, { charCode: ch.charCodeAt(0), keyCode: ch.charCodeAt(0) })));
          value += ch;
          setNativeValue(el, value);
          fireInput(el, value, 'insertText');
          el.dispatchEvent(new KeyboardEvent('keyup', keyInit(ch, { keyCode: ch.charCodeAt(0) })));
        }
        fireChange(el);
        return { ok: true, trusted: false };
      }
      case 'press': {
        el.focus?.();
        const key = p.key;
        const init = keyInit(key, { keyCode: p.keyCode ?? 0, ...(p.modifiers ? p.modifiers : {}) });
        el.dispatchEvent(new KeyboardEvent('keydown', init));
        el.dispatchEvent(new KeyboardEvent('keypress', { ...init, keyCode: p.keyCode ?? key.charCodeAt(0) }));
        el.dispatchEvent(new KeyboardEvent('keyup', init));
        return { ok: true, trusted: false };
      }
      case 'check':
      case 'uncheck': {
        const want = action === 'check';
        if (isChecked(el) === want) return { ok: true, trusted: false, changed: false };
        if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
          el.click();
        } else {
          el.setAttribute('aria-checked', String(want));
          fireChange(el);
        }
        return { ok: true, trusted: false, changed: true };
      }
      case 'selectOption': {
        if (!(el instanceof HTMLSelectElement)) return { ok: false, reason: 'not-select' };
        const wanted = Array.isArray(p.values) ? p.values.map(String) : [String(p.value)];
        for (const opt of el.options) {
          opt.selected = wanted.includes(opt.value) || wanted.includes(opt.text.trim());
        }
        fireInput(el, targetValue(el), 'insertText');
        fireChange(el);
        return { ok: true, trusted: false };
      }
      default:
        return { ok: false, reason: `unknown-action:${action}` };
    }
  }

  async function opRead(p) {
    const el = resolveOne(p.selector, p.index ?? 0);
    if (!el) return { ok: false, reason: 'not-found' };
    switch (p.prop) {
      case 'textContent':
        return { ok: true, value: el.textContent };
      case 'innerText':
        return { ok: true, value: el.innerText ?? el.textContent };
      case 'innerHTML':
        return { ok: true, value: el.innerHTML };
      case 'value':
        return { ok: true, value: targetValue(el) };
      case 'count': {
        return { ok: true, value: resolveAll(p.selector).length };
      }
      case 'visible':
        return { ok: true, value: isVisible(el) };
      case 'enabled':
        return { ok: true, value: isEnabled(el) };
      case 'checked':
        return { ok: true, value: isChecked(el) };
      case 'box':
        return { ok: true, value: boxOf(el) };
      case 'attr':
        return { ok: true, value: el.getAttribute(p.name) };
      default:
        return { ok: false, reason: `unknown-prop:${p.prop}` };
    }
  }

  async function opScrollInfo() {
    const scrollingElement = document.scrollingElement || document.documentElement;
    return {
      ok: true,
      scrollHeight: Math.max(scrollingElement.scrollHeight, document.body?.scrollHeight ?? 0),
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
      originalX: window.scrollX,
      originalY: window.scrollY,
    };
  }

  async function opScrollTo(p) {
    window.scrollTo(p.x ?? 0, p.y ?? 0);
    return { ok: true };
  }

  async function opHistory(p) {
    if (p.direction === 'back') window.history.back();
    else if (p.direction === 'forward') window.history.forward();
    return { ok: true };
  }

  async function opPageInfo() {
    return {
      url: location.href,
      title: document.title,
      html: document.documentElement ? document.documentElement.outerHTML : '',
      readyState: document.readyState,
    };
  }

  async function opSnapshot(p) {
    state.refs.clear();
    state.refCounter = 0;

    const roleSummary = new Map();
    const lines = [];
    const seen = new Set();

    const SELECTOR = [
      'a[href]', 'area[href]', 'button', 'input', 'select', 'textarea', 'summary', '[role]',
      '[contenteditable="true"]', '[tabindex]', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'img[alt]', '[aria-label]', '[aria-labelledby]', 'label', 'details', 'dialog',
      'progress', 'meter', 'output', 'iframe', 'video[controls]', 'audio[controls]',
      'nav', 'main', 'aside', 'article', 'section[aria-label]', 'section[aria-labelledby]',
      'header', 'footer', 'table', 'tr', 'th', 'td', 'fieldset', 'legend', 'dl', 'dt', 'dd',
      'figure', 'figcaption',
    ].join(',');

    const candidates = [...document.querySelectorAll(SELECTOR)];
    let count = 0;
    for (const el of candidates) {
      if (count >= (p.maxElements ?? 300)) break;
      if (seen.has(el)) continue;
      seen.add(el);
      if (!isVisible(el)) continue;
      // Elements hidden from assistive tech are not actionable.
      if (el.closest('[aria-hidden="true"]')) continue;
      const role = roleOf(el) || 'generic';
      // <label> is not an interactive element; its text is already used as the
      // accessible name of the labelled control.
      if (el.tagName === 'LABEL') continue;
      const name = accessibleName(el);
      if (!role && !name) continue;
      const ref = `e${++state.refCounter}`;
      state.refs.set(ref, el);
      const flags = [];
      if (role === 'heading') {
        const m = /^h([1-6])$/.exec(el.tagName.toLowerCase());
        if (m) flags.push(`level=${m[1]}`);
      }
      if (el.disabled) flags.push('disabled');
      if (el.getAttribute('aria-disabled') === 'true') flags.push('disabled');
      if (role === 'checkbox' || role === 'radio' || role === 'switch') flags.push(`checked=${isChecked(el) ? 'true' : 'false'}`);
      if (el.getAttribute('aria-checked') !== null && role !== 'checkbox' && role !== 'radio' && role !== 'switch') {
        flags.push(`checked=${el.getAttribute('aria-checked')}`);
      }
      if (el.getAttribute('aria-expanded') !== null) flags.push(`expanded=${el.getAttribute('aria-expanded')}`);
      if (el.getAttribute('aria-pressed') !== null) flags.push(`pressed=${el.getAttribute('aria-pressed')}`);
      if (el.getAttribute('aria-selected') !== null) flags.push(`selected=${el.getAttribute('aria-selected')}`);
      if (el.getAttribute('aria-current') !== null) flags.push(`current=${el.getAttribute('aria-current')}`);
      if (el.required || el.getAttribute('aria-required') === 'true') flags.push('required');
      if (el.readOnly || el.getAttribute('aria-readonly') === 'true') flags.push('readonly');
      if (el.getAttribute('aria-invalid') === 'true') flags.push('invalid');
      if (el.getAttribute('aria-busy') === 'true') flags.push('busy');
      if (el.getAttribute('aria-hidden') === 'true') flags.push('aria-hidden');
      if (el.multiple) flags.push('multiple');
      if (role === 'heading' && el.getAttribute('aria-level')) flags.push(`level=${el.getAttribute('aria-level')}`);
      if ((role === 'progressbar' || role === 'meter' || role === 'slider' || role === 'spinbutton') && el.getAttribute('aria-valuenow') !== null) {
        flags.push(`valuenow=${el.getAttribute('aria-valuenow')}`);
      }
      if (role === 'progressbar' || role === 'meter') {
        if (el.hasAttribute('value')) flags.push(`valuenow=${el.getAttribute('value')}`);
        if (el.hasAttribute('max')) flags.push(`valuemax=${el.getAttribute('max')}`);
      }
      if (el.value !== undefined && el.value !== '' && (role === 'textbox' || role === 'combobox' || role === 'slider' || role === 'searchbox')) {
        flags.push(`value=${JSON.stringify(String(el.value).slice(0, 60))}`);
      }
      if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio') && el.checked) {
        // checked flag already covers this
      }
      const label = name ? ` ${JSON.stringify(name)}` : '';
      const flagText = flags.length ? ` [${flags.join(', ')}]` : '';
      lines.push(`- ${role}${label} [ref=${ref}]${flagText}`);
      roleSummary.set(role, (roleSummary.get(role) ?? 0) + 1);
      count++;
    }

    // Text nodes: short visible text from blocks that are not already
    // represented as interactive elements. Agents need page text to reason
    // about state, but the tree must stay compact.
    const textNodes = [];
    // 4 === NodeFilter.SHOW_TEXT; avoids relying on a NodeFilter global.
    const walker = document.createTreeWalker(document.body || document.documentElement, 4);
    let node;
    while ((node = walker.nextNode())) {
      const raw = node.nodeValue || '';
      const text = raw.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const parent = node.parentElement;
      if (!parent) continue;
      if (parent.closest('script,style,noscript,select,option')) continue;
      if (!isVisible(parent)) continue;
      // Skip text already represented inside an interactive control's name.
      if (parent.closest('button,a[href],[role=button],[role=link],[role=tab],[role=option]')) continue;
      if (text.length > 200) continue;
      if (textNodes.some((t) => t.text.includes(text) || text.includes(t.text))) continue;
      textNodes.push({ text, parent });
      if (textNodes.length >= 120) break;
    }
    for (const { text } of textNodes) {
      if (lines.some((line) => line.endsWith(` ${JSON.stringify(text)}`) || line.includes(` ${JSON.stringify(text)} [`))) continue;
      lines.push(`- text: ${text}`);
    }

    const header = `url: ${location.href}`;
    const tree = `${header}\ntitle: ${document.title}\n${lines.join('\n')}`;
    return {
      url: location.href,
      title: document.title,
      tree,
      refs: count,
      roles: Object.fromEntries(roleSummary),
    };
  }

  function opInstallMonitor() {
    if (state.monitorInstalled) return { ok: true, already: true };
    state.monitorInstalled = true;

    const push = (type, text, extra = {}) => {
      state.events.push({ type, text: String(text).slice(0, 2000), ts: Date.now(), ...extra });
      if (state.events.length > 500) state.events.splice(0, state.events.length - 500);
    };

    // Patch console methods so page logs can be polled by the extension.
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const original = console[level];
      if (typeof original !== 'function') continue;
      console[level] = (...args) => {
        try {
          const text = args
            .map((a) => {
              if (typeof a === 'string') return a;
              if (a instanceof Error) return a.stack || a.message;
              try {
                return JSON.stringify(a);
              } catch {
                return String(a);
              }
            })
            .join(' ');
          push(level === 'log' ? 'console' : `console.${level}`, text);
        } catch {
          /* never break page logging */
        }
        return original.apply(console, args);
      };
    }

    window.addEventListener(
      'error',
      (event) => {
        const err = event.error;
        push('pageerror', err && err.message ? err.message : event.message || 'Script error', {
          stack: err && err.stack ? String(err.stack).slice(0, 4000) : undefined,
        });
      },
      true,
    );

    window.addEventListener('unhandledrejection', (event) => {
      const reason = event.reason;
      push('pageerror', reason && reason.message ? reason.message : String(reason), {
        stack: reason && reason.stack ? String(reason.stack).slice(0, 4000) : undefined,
        kind: 'unhandledrejection',
      });
    });

    return { ok: true, already: false };
  }

  function opFlushEvents() {
    const events = state.events;
    state.events = [];
    return { events };
  }

  // ---------------------------------------------------------------------------
  // Dispatch
  // ---------------------------------------------------------------------------
  try {
    switch (op) {
      case 'ping':
        return { ok: true };
      case 'probe':
        return await opProbe(payload);
      case 'act':
        return await opAct(payload);
      case 'read':
        return await opRead(payload);
      case 'snapshot':
        return await opSnapshot(payload);
      case 'pageInfo':
        return await opPageInfo();
      case 'history':
        return await opHistory(payload);
      case 'scrollInfo':
        return await opScrollInfo();
      case 'scrollTo':
        return await opScrollTo(payload);
      case 'installMonitor':
        return opInstallMonitor();
      case 'flushEvents':
        return opFlushEvents();
      default:
        return { ok: false, reason: `unknown-op:${op}` };
    }
  } catch (error) {
    return {
      ok: false,
      reason: 'exception',
      error: {
        name: error && error.name,
        message: error && error.message ? error.message : String(error),
        stack: error && error.stack ? String(error.stack) : undefined,
      },
    };
  }
}
