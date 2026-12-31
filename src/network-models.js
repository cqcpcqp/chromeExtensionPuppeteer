/**
 * HTTPRequest / HTTPResponse wrappers over chrome.webRequest details.
 *
 * MV3 webRequest is observe-only and never exposes response bodies, so these
 * objects intentionally mirror Playwright's metadata API but omit body methods.
 * Calling `.text()`/`.json()` throws UnsupportedError instead of hanging.
 */

import { UnsupportedError } from './errors.js';

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

function headersToObject(rawHeaders = []) {
  const headers = {};
  for (const { name, value } of rawHeaders) {
    if (!name || !HEADER_NAME.test(name)) continue;
    const key = name.toLowerCase();
    headers[key] = headers[key] === undefined ? value ?? '' : `${headers[key]}, ${value ?? ''}`;
  }
  return headers;
}

export class HTTPRequest {
  /**
   * @param {object} details chrome.webRequest details
   * @param {{ response?: HTTPResponse, resourceType?: string }} [extra]
   */
  constructor(details, extra = {}) {
    this._details = details;
    this._response = extra.response ?? null;
    this._resourceType = extra.resourceType ?? details.type ?? '';
    this._postData = details.requestBody ?? null;
  }

  url() {
    return this._details.url;
  }

  method() {
    return (this._details.method ?? 'GET').toUpperCase();
  }

  /** Lower-cased header object, like Playwright's request.headers(). */
  headers() {
    return headersToObject(this._details.requestHeaders);
  }

  /** Playwright's allHeaders() returns an array of name/value pairs. */
  allHeaders() {
    return Object.entries(this.headers()).map(([name, value]) => ({ name, value }));
  }

  resourceType() {
    return this._resourceType;
  }

  isNavigationRequest() {
    return this._details.type === 'main_frame';
  }

  frameId() {
    return this._details.frameId ?? 0;
  }

  response() {
    return this._response;
  }

  /** Request body is only available when Chrome recorded it, and may error. */
  postData() {
    if (!this._postData) return undefined;
    if (this._postData.error) return undefined;
    if (typeof this._postData.raw === 'string') return this._postData.raw;
    return undefined;
  }

  postDataJSON() {
    const raw = this.postData();
    if (raw === undefined) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async abort() {
    throw new UnsupportedError('request.abort', 'MV3 removed webRequestBlocking; use declarativeNetRequest rules');
  }

  async continue() {
    throw new UnsupportedError('request.continue', 'MV3 removed webRequestBlocking; requests cannot be paused');
  }

  async respond() {
    throw new UnsupportedError('request.respond', 'MV3 webRequest cannot forge responses');
  }

  async failure() {
    return this._failure ?? null;
  }

  /** Internal: remember the failure reason when onErrorOccurred fires. */
  _setFailure(error) {
    this._failure = error;
  }
}

export class HTTPResponse {
  /**
   * @param {object} details chrome.webRequest details (onResponseStarted / onCompleted)
   * @param {HTTPRequest} request
   */
  constructor(details, request) {
    this._details = details;
    this._request = request;
  }

  request() {
    return this._request;
  }

  url() {
    return this._details.url;
  }

  status() {
    return this._details.statusCode ?? 0;
  }

  statusText() {
    return this._details.statusLine ?? '';
  }

  ok() {
    const code = this.status();
    return code >= 200 && code <= 299;
  }

  headers() {
    return headersToObject(this._details.responseHeaders);
  }

  /** Alias for statusText header line info; Playwright doesn't have this but it's handy. */
  fromServiceWorker() {
    return false;
  }

  async body() {
    throw new UnsupportedError('response.body', 'chrome.webRequest does not expose response bodies');
  }

  async text() {
    throw new UnsupportedError('response.text', 'chrome.webRequest does not expose response bodies');
  }

  async json() {
    throw new UnsupportedError('response.json', 'chrome.webRequest does not expose response bodies');
  }

  async finish() {
    return this;
  }
}
