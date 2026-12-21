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
    flushUrlFetchCount_();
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
 * count, before urlfetch_stats is read, and at the exit of doGet /
 * doPost (flushUrlFetchCount_ in a finally). A flush is one
 * getProperty + one setProperty per pending caller/day key.
 * Metering never throws and never blocks the proxied request;
 * pending counts that could not be flushed stay in memory and are
 * retried on a later flush.
 */
var urlFetchPending_ = {};
var urlFetchPendingTotal_ = 0;
var urlFetchPendingSince_ = 0;

function flushUrlFetchCount_() {
  try {
    if (urlFetchPendingTotal_ <= 0) return;
    const props = PropertiesService.getScriptProperties();
    Object.keys(urlFetchPending_).forEach(function (key) {
      const n = urlFetchPending_[key];
      const current = parseInt(props.getProperty(key) || '0', 10) || 0;
      props.setProperty(key, String(current + n));
      delete urlFetchPending_[key];
      urlFetchPendingTotal_ -= n;
    });
    urlFetchPendingSince_ = 0;
  } catch (ignored) {
    // metering only; keep whatever is still pending and retry on a
    // later flush, but not on every fetch in between
    urlFetchPendingSince_ = Date.now();
  }
}

function countUrlFetch_(caller) {
  try {
    const safe = String(caller || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
    const key = 'urlfetch_count_' + safe + '_' + urlFetchDayKey_();
    const now = Date.now();
    if (urlFetchPendingTotal_ <= 0) urlFetchPendingSince_ = now;
    urlFetchPending_[key] = (urlFetchPending_[key] || 0) + 1;
    urlFetchPendingTotal_ += 1;
    if (urlFetchPendingTotal_ >= 50 || now - urlFetchPendingSince_ >= 10000) {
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
 * POST proxy: forwards method/headers/payload to the target URL and
 * returns { ok, status, headers, content, error }. This is the entry
 * point other GAS projects use so that (a) consumption is counted per
 * caller here, and (b) when the main account quota is exhausted the
 * caller can fall back to the spare-account proxy with the same shape.
 * Request JSON: { token, caller, url, method, headers, payload,
 * contentType } or { token, action: 'urlfetch_stats' }.
 * Only the dedicated TOKEN_PROXY token is accepted here (never the
 * read-only GET tokens), forwarding targets must be https, and
 * while TOKEN_PROXY is unset POST forwarding is disabled.
 * Secret headers pass through this proxy; they are never logged or
 * stored here.
 */
function doPost(e) {
  try {
    return doPost_(e);
  } finally {
    flushUrlFetchCount_();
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
    const options = {
      method: String(body.method || 'get').toLowerCase(),
      muteHttpExceptions: true,
      followRedirects: body.followRedirects !== false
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
  exports.urlFetchStats_ = urlFetchStats_;
}
