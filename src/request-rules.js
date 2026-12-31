/**
 * Rule-based request interception via chrome.declarativeNetRequest.
 *
 * IMPORTANT SEMANTIC DIFFERENCE from Playwright's page.route():
 *   - DNR rules are declarative and evaluated by the browser. There is no JS
 *     callback that inspects a request and decides per-request in real time.
 *   - Rules CAN block, redirect, and modify request/response headers.
 *   - Rules CANNOT read bodies, pause requests, or fulfil with custom content.
 *
 * Rules added through a Page are session rules scoped to that page's tab
 * (condition.tabIds), and are removed by clear() or when the browser's session
 * ends. Session rules do not survive a browser restart.
 */

import { ChromePwError, UnsupportedError } from './errors.js';

const DEFAULT_RESOURCE_TYPES = [
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport',
  'webbundle', 'other',
];

const VALID_HEADER_OPS = new Set(['set', 'append', 'remove']);

export class RequestRules {
  /**
   * @param {{ chrome?: any, tabId?: number }} options
   */
  constructor(options = {}) {
    this.chrome = options.chrome ?? globalThis.chrome;
    this.tabId = options.tabId;
    this._dnr = this.chrome?.declarativeNetRequest;
  }

  _assertAvailable() {
    if (!this._dnr) {
      throw new ChromePwError(
        'chrome.declarativeNetRequest is unavailable; add the "declarativeNetRequest" permission to the manifest',
      );
    }
  }

  async _existingRules() {
    this._assertAvailable();
    return (await this._dnr.getSessionRules?.()) ?? [];
  }

  async list() {
    return this._existingRules();
  }

  /**
   * Add a rule and return it with its assigned id.
   * @param {object} rule
   * @param {'block'|'redirect'|'modifyHeaders'} rule.action
   * @param {string} [rule.urlFilter] DNR urlFilter syntax, e.g. "||example.com^" or "*/ads/*"
   * @param {string} [rule.regexFilter] regex alternative to urlFilter
   * @param {string} [rule.redirectUrl] target when action === 'redirect'
   * @param {Array<{header: string, operation: 'set'|'append'|'remove', value?: string}>} [rule.requestHeaders]
   * @param {Array<{header: string, operation: 'set'|'append'|'remove', value?: string}>} [rule.responseHeaders]
   * @param {string[]} [rule.resourceTypes]
   * @param {string[]} [rule.requestMethods]
   * @param {string[]} [rule.excludedRequestDomains]
   * @param {boolean} [rule.tabScoped] default true: only the page's tab
   * @param {number} [rule.priority]
   */
  async add(rule) {
    this._assertAvailable();
    if (!rule || typeof rule !== 'object') throw new TypeError('rule must be an object');
    if (!rule.urlFilter && !rule.regexFilter) {
      throw new ChromePwError('A DNR rule needs urlFilter or regexFilter');
    }

    let action;
    if (rule.action === 'block') {
      action = { type: 'block' };
    } else if (rule.action === 'redirect') {
      if (!rule.redirectUrl || typeof rule.redirectUrl !== 'string') {
        throw new ChromePwError('redirect rules need redirectUrl');
      }
      action = { type: 'redirect', redirect: { url: rule.redirectUrl } };
    } else if (rule.action === 'modifyHeaders') {
      action = {
        type: 'modifyHeaders',
        requestHeaders: normalizeHeaders(rule.requestHeaders, 'requestHeaders'),
        responseHeaders: normalizeHeaders(rule.responseHeaders, 'responseHeaders'),
      };
      if (!action.requestHeaders.length && !action.responseHeaders.length) {
        throw new ChromePwError('modifyHeaders rules need requestHeaders or responseHeaders');
      }
    } else {
      throw new ChromePwError(`Unsupported DNR action: ${rule.action} (use block, redirect or modifyHeaders)`);
    }

    const existing = await this._existingRules();
    const nextId = (existing.reduce((max, r) => Math.max(max, r.id ?? 0), 0) || 0) + 1;

    const condition = {
      resourceTypes: rule.resourceTypes?.length ? rule.resourceTypes : DEFAULT_RESOURCE_TYPES,
    };
    if (rule.urlFilter) condition.urlFilter = rule.urlFilter;
    if (rule.regexFilter) condition.regexFilter = rule.regexFilter;
    if (rule.requestMethods?.length) condition.requestMethods = rule.requestMethods.map((m) => m.toLowerCase());
    if (rule.excludedRequestDomains?.length) condition.excludedRequestDomains = rule.excludedRequestDomains;
    if (rule.tabScoped !== false && this.tabId !== undefined) condition.tabIds = [this.tabId];

    const newRule = {
      id: nextId,
      priority: rule.priority ?? 1,
      action,
      condition,
    };

    await this._dnr.updateSessionRules({ removeRuleIds: [], addRules: [newRule] });
    return newRule;
  }

  /**
   * Convenience: block requests matching the filter.
   * @param {string} urlFilter
   * @param {object} [options]
   */
  async block(urlFilter, options = {}) {
    return this.add({ ...options, action: 'block', urlFilter });
  }

  /**
   * Convenience: redirect requests matching the filter to `to`.
   */
  async redirect(urlFilter, to, options = {}) {
    return this.add({ ...options, action: 'redirect', urlFilter, redirectUrl: to });
  }

  /**
   * Convenience: modify request/response headers.
   * @param {string} urlFilter
   * @param {{ requestHeaders?: object|Array, responseHeaders?: object|Array }} headers
   * @param {object} [options]
   */
  async modifyHeaders(urlFilter, headers = {}, options = {}) {
    return this.add({
      ...options,
      action: 'modifyHeaders',
      urlFilter,
      requestHeaders: headers.requestHeaders,
      responseHeaders: headers.responseHeaders,
    });
  }

  /** Remove one rule by id. */
  async remove(id) {
    this._assertAvailable();
    await this._dnr.updateSessionRules({ removeRuleIds: [id], addRules: [] });
  }

  /** Remove every rule added by this extension (session rules). */
  async clear() {
    this._assertAvailable();
    const existing = await this._existingRules();
    const ids = existing.map((r) => r.id);
    if (ids.length) await this._dnr.updateSessionRules({ removeRuleIds: ids, addRules: [] });
  }

  /** Explicitly rejected: dynamic per-request interception needs CDP Fetch. */
  async route() {
    throw new UnsupportedError('page.route', 'DNR rules are declarative; use requestRules().block/redirect/modifyHeaders');
  }
}

/** Normalise header specs (object map or array) to DNR header rule format. */
function normalizeHeaders(spec, label) {
  if (!spec) return [];
  const list = Array.isArray(spec) ? spec : Object.entries(spec).map(([header, value]) => ({ header, value }));
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const header = entry.header ?? entry.name;
    if (!header) throw new ChromePwError(`${label}: each entry needs a header name`);
    const operation = entry.operation ?? (entry.value === undefined || entry.value === null ? 'remove' : 'set');
    if (!VALID_HEADER_OPS.has(operation)) {
      throw new ChromePwError(`${label}: invalid operation ${operation} for ${header}`);
    }
    if (operation === 'remove') out.push({ header, operation });
    else out.push({ header, operation, value: String(entry.value ?? '') });
  }
  return out;
}

export default RequestRules;
