/**
 * Script property names that hold the accepted read-only client
 * tokens for the GET fetch. Each client gets its own token so that
 * one can be rotated or revoked without affecting the other client.
 * The POST proxy (forwarding and the urlfetch_stats readout) is NOT
 * open to these tokens: it requires the dedicated TOKEN_PROXY, so a
 * leaked read token cannot be used to forward arbitrary requests.
 */
const TOKEN_PROPERTY_NAMES = ['TOKEN_PORTFOLIO', 'TOKEN_READER'];
const PROXY_TOKEN_PROPERTY_NAME = 'TOKEN_PROXY';
/**
 * Script property holding the comma-separated hostnames the POST
 * proxy may forward to (exact hostnames, plus '*.example.com' for
 * subdomains of example.com; the apex itself needs its own entry).
 * While it is unset or empty, POST forwarding is disabled entirely
 * (fail closed): a dedicated proxy token alone must not turn this
 * endpoint into an open forwarder to arbitrary HTTPS hosts.
 */
const PROXY_ALLOWED_HOSTS_PROPERTY_NAME = 'PROXY_ALLOWED_HOSTS';

/**
 * Checks whether the given token matches one of the client tokens
 * stored in the script properties.
 * Fails closed: when no token is configured, every request is rejected.
 *
 * @param {string} token The token supplied by the client.
 * @returns {boolean} True when the token is accepted.
 */
function isAuthorized(token) {
  if (!token) {
    return false;
  }
  const properties = PropertiesService.getScriptProperties();
  return TOKEN_PROPERTY_NAMES.some(function (name) {
    const expected = properties.getProperty(name);
    return !!expected && token === expected;
  });
}

/**
 * Checks the dedicated POST-proxy token. Fails closed: while
 * TOKEN_PROXY is unset, POST forwarding (and the stats readout) is
 * disabled entirely.
 */
function isProxyAuthorized(token) {
  if (!token) {
    return false;
  }
  const expected = PropertiesService.getScriptProperties()
    .getProperty(PROXY_TOKEN_PROPERTY_NAME);
  return !!expected && token === expected;
}

/**
 * Handles GET requests to the web app.
 * Fetches the HTML content of a given URL.
 *
 * @param {Object} e The event object from GAS.
 * @param {Object} e.parameter Query parameters.
 * @param {string} e.parameter.u The target URL to fetch.
 * @param {string} e.parameter.token The client token.
 * @returns {GoogleAppsScript.Content.TextOutput} JSON response.
 */
function doGet(e) {
  try {
    return doGet_(e);
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

function doGet_(e) {
  const result = {
    url: null,
    content: null,
    error: null
  };

  try {
    const params = (e && e.parameter) || {};

    // 1. Get URL from query parameter 'u'
    const url = params.u;
    if (!url) {
      throw new Error('Missing required parameter: u');
    }
    result.url = url;

    // 2. Authenticate the client token before fetching anything
    if (!isAuthorized(params.token)) {
      throw new Error('Unauthorized.');
    }

    // 3. Validate URL format (the scheme is case-insensitive)
    if (!/^https?:\/\/.+/i.test(url)) {
      throw new Error('Invalid URL format. Must start with http:// or https://');
    }

    // 4. Fetch data from the provided URL
    countUrlFetch_(params.caller || 'unknown');
    const fetchResponse = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true
    });

    // 5. Check response status
    const responseCode = fetchResponse.getResponseCode();
    if (responseCode !== 200) {
      throw new Error('Target URL returned HTTP ' + responseCode);
    }

    // 6. Set the content
    result.content = fetchResponse.getContentText();
  } catch (error) {
    // 7. Handle errors
    result.error = errorMessage_(error);
  }

  // 8. Return structured JSON response
  return ContentService.createTextOutput(JSON.stringify(result))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Converts a caught value to a display string. Never throws: some
 * thrown values (null, objects without a usable toString) would
 * otherwise make the error handler itself throw and lose the
 * structured JSON response.
 *
 * @param {*} error The caught value.
 * @returns {string} A display string for the error field.
 */
function errorMessage_(error) {
  try {
    return String(error);
  } catch (ignored) {
    return 'Unknown error';
  }
}


/**
 * Pacific-time date key (YYYY-MM-DD) for daily UrlFetch counting.
 * The daily quota resets at midnight Pacific, so counts use that day.
 */
function urlFetchDayKey_(date) {
  return Utilities.formatDate(date || new Date(), 'America/Los_Angeles', 'yyyy-MM-dd');
}

/**
 * Counts are buffered in memory for the life of one execution, per
 * caller and Pacific-time day (key urlfetch_count_<caller>_<day>),
 * and written to script properties only on flush: when 50 are
 * pending, when a fetch happens 10+ seconds after the first pending
 * count AND at least 20 are pending, before urlfetch_stats is read
 * (regardless of the pending count), and always at the exit of
 * doGet / doPost when at least 1 is pending
 * (flushUrlFetchCountAtExit_ in a finally). The exit threshold is
 * 1, not 20: this proxy normally performs exactly one fetch per
 * request, so discarding pending < 20 at exit would drop normal
 * usage from the aggregate entirely and make it impossible to
 * judge proximity to the daily quota. Always flushing at exit
 * costs one extra Properties get+set per request, which is
 * acceptable because normal proxy volume is small and aggregate
 * accuracy is the whole point of this meter. A flush is one
 * getProperty + one setProperty per pending caller/day key, under
 * the script lock so concurrent executions cannot overwrite each
 * other's increment; if the lock cannot be taken quickly the
 * pending counts are discarded instead of blocking.
 * Best-effort undercounting is still accepted by design for lock
 * contention (discarded counts), so the meter reports a lower
 * bound, never an exact total. Metering
 * never throws and never blocks the proxied request; pending
 * counts that could not be flushed for other reasons stay in
 * memory and are retried on a later flush.
 */
var urlFetchPending_ = {};
var urlFetchPendingTotal_ = 0;
var urlFetchPendingSince_ = 0;

function discardUrlFetchPending_() {
  urlFetchPending_ = {};
  urlFetchPendingTotal_ = 0;
  urlFetchPendingSince_ = 0;
}

function flushUrlFetchCount_() {
  var lock = null;
  var locked = false;
  try {
    if (urlFetchPendingTotal_ <= 0) return;
    // Serialize the get+set below across concurrent executions so
    // increments cannot overwrite each other. Short tryLock only:
    // metering must not block the proxied request, so on contention
    // the pending counts are discarded (best-effort undercount).
    // Where LockService is unavailable (unit tests), flush unlocked.
    try {
      if (typeof LockService !== 'undefined' && LockService
          && typeof LockService.getScriptLock === 'function') {
        lock = LockService.getScriptLock();
        if (lock && typeof lock.tryLock === 'function') {
          if (!lock.tryLock(1000)) {
            discardUrlFetchPending_();
            return;
          }
          locked = true;
        }
      }
    } catch (ignored) { lock = null; locked = false; }
    try {
      const props = PropertiesService.getScriptProperties();
      Object.keys(urlFetchPending_).forEach(function (key) {
        const n = urlFetchPending_[key];
        const current = parseInt(props.getProperty(key) || '0', 10) || 0;
        props.setProperty(key, String(current + n));
        delete urlFetchPending_[key];
        urlFetchPendingTotal_ -= n;
      });
      urlFetchPendingSince_ = 0;
    } finally {
      if (locked && lock && typeof lock.releaseLock === 'function') {
        try { lock.releaseLock(); } catch (ignored) { /* ignore */ }
      }
    }
  } catch (ignored) {
    // metering only; keep whatever is still pending and retry on a
    // later flush, but not on every fetch in between
    urlFetchPendingSince_ = Date.now();
  }
}

/**
 * Entry-point exit flush: threshold 1 (always flush). This proxy
 * normally fetches exactly once per request, so any higher exit
 * threshold would discard normal usage and the aggregate could
 * never show proximity to the daily quota. The extra Properties
 * get+set per request is acceptable: normal volume is small and
 * aggregate accuracy is the purpose of the meter. Lock contention
 * still discards pending counts (best-effort undercount, see
 * above); with nothing pending the flush is a no-op.
 */
function flushUrlFetchCountAtExit_() {
  flushUrlFetchCount_();
}

function countUrlFetch_(caller) {
  try {
    const safe = String(caller || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
    const key = 'urlfetch_count_' + safe + '_' + urlFetchDayKey_();
    const now = Date.now();
    if (urlFetchPendingTotal_ <= 0) urlFetchPendingSince_ = now;
    urlFetchPending_[key] = (urlFetchPending_[key] || 0) + 1;
    urlFetchPendingTotal_ += 1;
    if (urlFetchPendingTotal_ >= 50
        || (urlFetchPendingTotal_ >= 20 && now - urlFetchPendingSince_ >= 10000)) {
      flushUrlFetchCount_();
    }
  } catch (ignored) {
    // metering only; ignore
  }
}

/**
 * Returns daily counts per caller for the last 14 Pacific days.
 * Flushes pending counts first; anything that still could not be
 * flushed is merged in from memory so the readout is not short.
 */
function urlFetchStats_() {
  flushUrlFetchCount_();
  const props = PropertiesService.getScriptProperties();
  const all = props.getProperties();
  const counts = {};
  const add = function (key, n) {
    const m = key.match(/^urlfetch_count_(.+)_(\d{4}-\d{2}-\d{2})$/);
    if (!m) return;
    if (!counts[m[1]]) counts[m[1]] = {};
    counts[m[1]][m[2]] = (counts[m[1]][m[2]] || 0) + n;
  };
  Object.keys(all).forEach(function (key) {
    add(key, parseInt(all[key], 10) || 0);
  });
  Object.keys(urlFetchPending_).forEach(function (key) {
    add(key, urlFetchPending_[key]);
  });
  return counts;
}

/**
 * Extracts the lowercase hostname from an https URL, or null when
 * the authority is not a plain hostname[:port]. Userinfo, percent
 * escapes, backslashes, whitespace and non-ASCII hosts are refused
 * (use the punycode form in the allowlist) so the host checked
 * here is the host UrlFetchApp will actually connect to.
 */
function proxyTargetHost_(url) {
  if (typeof url !== 'string' || /[\\\s\u0000-\u001f\u007f]/.test(url)) {
    return null;
  }
  const m = /^https:\/\/([^/?#]+)/i.exec(url);
  if (!m) return null;
  const authority = m[1];
  if (authority.indexOf('@') !== -1 || authority.indexOf('%') !== -1) {
    return null;
  }
  let host = authority;
  if (host.charAt(0) === '[') {
    // IPv6 literal: [::1] or [::1]:443. Only an exact allowlist
    // entry can match it.
    const close = host.indexOf(']');
    if (close === -1) return null;
    const rest = host.slice(close + 1);
    if (rest !== '' && !/^:\d+$/.test(rest)) return null;
    host = host.slice(1, close).toLowerCase();
    return /^[0-9a-f:]+$/.test(host) ? host : null;
  }
  const colon = host.indexOf(':');
  if (colon !== -1) {
    if (!/^\d+$/.test(host.slice(colon + 1))) return null;
    host = host.slice(0, colon);
  }
  host = host.toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)) {
    return null;
  }
  return host;
}

/**
 * Whether `host` (already normalized by proxyTargetHost_) is on
 * the PROXY_ALLOWED_HOSTS allowlist: comma-separated exact
 * hostnames, where an entry '*.example.com' matches subdomains of
 * example.com at any depth but not example.com itself. An unset or
 * empty property allows nothing (fail closed).
 */
function isProxyHostAllowed_(host) {
  let raw = null;
  try {
    raw = PropertiesService.getScriptProperties()
      .getProperty(PROXY_ALLOWED_HOSTS_PROPERTY_NAME);
  } catch (ignored) {
    return false;
  }
  if (!raw) return false;
  return String(raw).split(',').some(function (entry) {
    const pattern = entry.trim().toLowerCase().replace(/\.$/, '');
    if (!pattern) return false;
    if (pattern.indexOf('*.') === 0) {
      const suffix = pattern.slice(1); // '.example.com'
      return host.length > suffix.length
        && host.slice(host.length - suffix.length) === suffix;
    }
    return host === pattern;
  });
}

/**
 * POST proxy: forwards method/headers/payload to the target URL and
 * returns { ok, status, headers, content, error }. This is the entry
 * point other GAS projects use so that (a) consumption is counted per
 * caller here, and (b) when the main account quota is exhausted the
 * caller can fall back to the spare-account proxy with the same shape.
 * Request JSON: { token, caller, url, method, headers, payload,
 * contentType } or { token, action: 'urlfetch_stats' }.
 * Only the dedicated TOKEN_PROXY token is accepted here (never the
 * read-only GET tokens), forwarding targets must be https AND on
 * the PROXY_ALLOWED_HOSTS allowlist, and while TOKEN_PROXY or the
 * allowlist is unset POST forwarding is disabled (fail closed).
 * Redirects are never followed (followRedirects: false, whatever
 * the caller asks): a 3xx response is returned as-is (status,
 * headers including Location, content; ok stays false as for any
 * non-2xx) so a redirect cannot smuggle the request to a host
 * outside the allowlist. The caller decides what to do with a 3xx
 * and must not blindly retry a non-idempotent request.
 * Secret headers pass through this proxy; they are never logged or
 * stored here.
 */
function doPost(e) {
  try {
    return doPost_(e);
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

function doPost_(e) {
  const result = { ok: false, status: null, headers: null, content: null, error: null };
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!isProxyAuthorized(body.token)) {
      throw new Error('Unauthorized.');
    }
    if (body.action === 'urlfetch_stats') {
      // Reading the aggregate only; this API itself uses no UrlFetch,
      // so clients can poll it to decide on fallback by threshold.
      result.ok = true;
      result.counts = urlFetchStats_();
      result.today = urlFetchDayKey_();
      result.todayTotal = Object.keys(result.counts).reduce(function (sum, caller) {
        return sum + (result.counts[caller][result.today] || 0);
      }, 0);
      result.dailyLimit = 20000;
      return jsonOutput_(result);
    }
    const url = body.url;
    if (!url || !/^https:\/\/.+/i.test(url)) {
      throw new Error('Invalid URL format. Must start with https://');
    }
    const targetHost = proxyTargetHost_(url);
    if (!targetHost || !isProxyHostAllowed_(targetHost)) {
      throw new Error('Proxy target host is not allowed.');
    }
    const options = {
      method: String(body.method || 'get').toLowerCase(),
      muteHttpExceptions: true,
      // Never follow redirects: the allowlist check above covers
      // only this first hop, so a followed redirect could reach a
      // host outside PROXY_ALLOWED_HOSTS. 3xx is returned as-is.
      followRedirects: false
    };
    if (body.headers) options.headers = body.headers;
    if (body.payload !== undefined && body.payload !== null) options.payload = body.payload;
    if (body.contentType) options.contentType = body.contentType;
    countUrlFetch_(body.caller || 'unknown');
    const response = UrlFetchApp.fetch(url, options);
    result.status = response.getResponseCode();
    result.headers = response.getAllHeaders ? response.getAllHeaders() : null;
    result.content = response.getContentText();
    result.ok = result.status >= 200 && result.status < 300;
  } catch (error) {
    result.error = errorMessage_(error);
  }
  return jsonOutput_(result);
}

function jsonOutput_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// Export for testing in Node.js environment
if (typeof exports !== 'undefined') {
  exports.doGet = doGet;
  exports.doPost = doPost;
  exports.countUrlFetch_ = countUrlFetch_;
  exports.flushUrlFetchCount_ = flushUrlFetchCount_;
  exports.flushUrlFetchCountAtExit_ = flushUrlFetchCountAtExit_;
  exports.proxyTargetHost_ = proxyTargetHost_;
  exports.isProxyHostAllowed_ = isProxyHostAllowed_;
  exports.urlFetchStats_ = urlFetchStats_;
}
