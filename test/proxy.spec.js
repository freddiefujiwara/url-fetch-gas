import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Code from '../src/Code.js';

describe('doPost proxy', () => {
  let store;
  beforeEach(() => {
    store = { TOKEN_PROXY: 'proxy-token', TOKEN_READER: 'reader-token', TOKEN_PORTFOLIO: 'portfolio-token', PROXY_ALLOWED_HOSTS: 'example.com, *.example.org' };
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (name) => store[name] ?? null,
        setProperty: (name, value) => { store[name] = value; },
        getProperties: () => ({ ...store })
      })
    };
    global.Utilities = { formatDate: () => '2026-12-22' };
    global.ContentService = {
      createTextOutput: vi.fn((text) => ({ text, setMimeType: vi.fn().mockReturnThis() })),
      MimeType: { JSON: 'application/json' }
    };
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T05:00:00+09:00'));
    delete global.LockService;
    // Clear any pending counts left by a previous test, then start clean.
    Code.flushUrlFetchCount_();
    store = { TOKEN_PROXY: 'proxy-token', TOKEN_READER: 'reader-token', TOKEN_PORTFOLIO: 'portfolio-token', PROXY_ALLOWED_HOSTS: 'example.com, *.example.org' };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const post = (body) => JSON.parse(Code.doPost({ postData: { contents: JSON.stringify(body) } }).text);

  it('POSTをヘッダー・本文付きで転送し、呼び出し元別に数える', () => {
    global.UrlFetchApp = {
      fetch: vi.fn().mockReturnValue({
        getResponseCode: () => 201,
        getAllHeaders: () => ({ 'Content-Type': 'application/json' }),
        getContentText: () => '{"ok":true}'
      })
    };
    const res = post({
      token: 'proxy-token', caller: 'alarm-gas', url: 'https://example.com/hook',
      method: 'post', headers: { Authorization: 'Bearer x' },
      payload: '{"a":1}', contentType: 'application/json'
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe(201);
    expect(res.content).toBe('{"ok":true}');
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledWith('https://example.com/hook', expect.objectContaining({
      method: 'post', headers: { Authorization: 'Bearer x' }, payload: '{"a":1}'
    }));
    expect(global.UrlFetchApp.fetch.mock.calls[0][1].followRedirects).toBe(false);
    // Exit flush threshold is 1 (always flush): the normal shape
    // of one proxied fetch per request must land in the aggregate,
    // otherwise normal usage would never be counted.
    expect(store['urlfetch_count_alarm-gas_2026-12-22']).toBe('1');
  });

  it('urlfetch_statsで呼び出し元別・日別の件数を返す', () => {
    store['urlfetch_count_alarm-gas_2026-12-22'] = '3';
    store['urlfetch_count_ai-gas_2026-12-22'] = '5';
    const res = post({ token: 'proxy-token', action: 'urlfetch_stats' });
    expect(res.ok).toBe(true);
    expect(res.todayTotal).toBe(8);
    expect(res.dailyLimit).toBe(20000);
    expect(res.counts).toEqual({
      'alarm-gas': { '2026-12-22': 3 },
      'ai-gas': { '2026-12-22': 5 }
    });
  });

  it('トークン不一致は転送しない', () => {
    global.UrlFetchApp = { fetch: vi.fn() };
    const res = post({ token: 'wrong', url: 'https://example.com/' });
    expect(res.ok).toBe(false);
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('読み取り用トークンではPOST転送もstats読み出しもできない', () => {
    global.UrlFetchApp = { fetch: vi.fn() };
    for (const token of ['reader-token', 'portfolio-token']) {
      const fwd = post({ token, caller: 'x', url: 'https://example.com/', method: 'post', payload: '{}' });
      expect(fwd.ok).toBe(false);
      const stats = post({ token, action: 'urlfetch_stats' });
      expect(stats.ok).toBe(false);
      expect(stats.counts).toBeUndefined();
    }
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('TOKEN_PROXY未設定ならPOST転送は無効', () => {
    delete store.TOKEN_PROXY;
    global.UrlFetchApp = { fetch: vi.fn() };
    const res = post({ token: 'reader-token', url: 'https://example.com/', method: 'post', payload: '{}' });
    expect(res.ok).toBe(false);
    const stats = post({ token: 'anything', action: 'urlfetch_stats' });
    expect(stats.ok).toBe(false);
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('転送先はhttpsのみ許可する', () => {
    global.UrlFetchApp = { fetch: vi.fn() };
    const res = post({ token: 'proxy-token', caller: 'x', url: 'http://example.com/hook', method: 'post', payload: '{}' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/https/);
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('PROXY_ALLOWED_HOSTS未設定ならPOST転送は無効（fail closed）', () => {
    delete store.PROXY_ALLOWED_HOSTS;
    global.UrlFetchApp = { fetch: vi.fn() };
    const res = post({ token: 'proxy-token', caller: 'x', url: 'https://example.com/hook', method: 'post', payload: '{}' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/not allowed/);
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    // stats読み出しは許可リストの影響を受けない
    const stats = post({ token: 'proxy-token', action: 'urlfetch_stats' });
    expect(stats.ok).toBe(true);
  });

  it('許可リスト外のホストへは転送しない', () => {
    global.UrlFetchApp = { fetch: vi.fn() };
    for (const url of [
      'https://evil.example/hook',
      'https://sub.example.com/hook', // exact entry does not cover subdomains
      'https://example.org/hook', // *.example.org does not cover the apex
      'https://example.com.evil.example/hook',
      'https://evil-example.com/hook',
      'https://example.com@evil.example/hook', // userinfo trick
      'https://user:pass@example.com/hook', // userinfo refused outright
    ]) {
      const res = post({ token: 'proxy-token', caller: 'x', url, method: 'post', payload: '{}' });
      expect(res.ok, url).toBe(false);
      expect(res.error, url).toMatch(/not allowed/);
    }
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('*.example.orgはサブドメインを許可し、大小文字・末尾ドット・ポートを正規化する', () => {
    global.UrlFetchApp = {
      fetch: vi.fn().mockReturnValue({
        getResponseCode: () => 200,
        getAllHeaders: () => ({}),
        getContentText: () => 'ok'
      })
    };
    for (const url of [
      'https://api.example.org/hook',
      'https://deep.api.example.org/hook',
      'https://EXAMPLE.COM/hook',
      'https://example.com./hook',
      'https://example.com:8443/hook',
    ]) {
      const res = post({ token: 'proxy-token', caller: 'x', url, method: 'post', payload: '{}' });
      expect(res.ok, url).toBe(true);
    }
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(5);
  });

  it('リダイレクトは追わず3xxをそのまま返す', () => {
    global.UrlFetchApp = {
      fetch: vi.fn().mockReturnValue({
        getResponseCode: () => 302,
        getAllHeaders: () => ({ Location: 'https://evil.example/hook' }),
        getContentText: () => ''
      })
    };
    const res = post({
      token: 'proxy-token', caller: 'x', url: 'https://example.com/hook',
      method: 'post', payload: '{}', followRedirects: true
    });
    // Caller asked to follow; the proxy must still not follow, so a
    // redirect cannot escape the allowlist.
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledWith(
      'https://example.com/hook',
      expect.objectContaining({ followRedirects: false })
    );
    expect(res.status).toBe(302);
    expect(res.headers).toEqual({ Location: 'https://evil.example/hook' });
    expect(res.ok).toBe(false); // non-2xx, returned as-is for the caller
  });

  it('専用トークンはGET読み取りには使えない', () => {
    global.UrlFetchApp = { fetch: vi.fn() };
    const res = JSON.parse(Code.doGet({
      parameter: { u: 'https://example.com/', token: 'proxy-token' }
    }).text);
    expect(res.error).toMatch(/Unauthorized/);
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('計測はメモリに貯め、flushでまとめて書く', () => {
    Code.countUrlFetch_('alarm-gas');
    Code.countUrlFetch_('alarm-gas');
    expect(store['urlfetch_count_alarm-gas_2026-12-22']).toBeUndefined();
    Code.flushUrlFetchCount_();
    expect(store['urlfetch_count_alarm-gas_2026-12-22']).toBe('2');
  });

  it('pendingが50件で自動flushする', () => {
    for (let i = 0; i < 49; i++) Code.countUrlFetch_('ai-gas');
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBeUndefined();
    Code.countUrlFetch_('ai-gas');
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBe('50');
  });

  it('10秒経過flushはpending20件以上のときだけ', () => {
    Code.countUrlFetch_('ai-gas');
    vi.setSystemTime(new Date('2026-12-22T05:00:10+09:00'));
    Code.countUrlFetch_('ai-gas');
    // 10秒経過でも2件では書かない
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBeUndefined();
    for (let i = 0; i < 17; i++) Code.countUrlFetch_('ai-gas'); // 19件
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBeUndefined();
    Code.countUrlFetch_('ai-gas'); // 20件かつ10秒以上
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBe('20');
  });

  it('出口flushは閾値1で常時書き、pending無しでは何もしない', () => {
    // pending無しの出口flushはno-op
    Code.flushUrlFetchCountAtExit_();
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBeUndefined();
    // 1件（proxyの通常形）でも捨てずに書く
    Code.countUrlFetch_('ai-gas');
    Code.flushUrlFetchCountAtExit_();
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBe('1');
    for (let i = 0; i < 20; i++) Code.countUrlFetch_('ai-gas');
    Code.flushUrlFetchCountAtExit_();
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBe('21');
  });

  it('flushはスクリプトロックを取り、解放する', () => {
    const tryLock = vi.fn(() => true);
    const releaseLock = vi.fn();
    global.LockService = { getScriptLock: () => ({ tryLock, releaseLock }) };
    Code.countUrlFetch_('ai-gas');
    Code.countUrlFetch_('ai-gas');
    Code.flushUrlFetchCount_();
    expect(tryLock).toHaveBeenCalledWith(1000);
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBe('2');
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it('ロックが取れなければpendingを捨てて書かない', () => {
    global.LockService = {
      getScriptLock: () => ({ tryLock: () => false, releaseLock: vi.fn() })
    };
    Code.countUrlFetch_('ai-gas');
    Code.flushUrlFetchCount_();
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBeUndefined();
    delete global.LockService;
    Code.flushUrlFetchCount_();
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBeUndefined();
  });

  it('LockServiceが無い・例外でもflushは壊れない', () => {
    delete global.LockService;
    Code.countUrlFetch_('ai-gas');
    Code.flushUrlFetchCount_();
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBe('1');
    global.LockService = {
      getScriptLock: () => { throw new Error('no lock service'); }
    };
    Code.countUrlFetch_('ai-gas');
    expect(() => Code.flushUrlFetchCount_()).not.toThrow();
    expect(store['urlfetch_count_ai-gas_2026-12-22']).toBe('2');
  });

  it('urlfetch_stats読み出し前にpendingをflushする', () => {
    Code.countUrlFetch_('alarm-gas');
    const res = post({ token: 'proxy-token', action: 'urlfetch_stats' });
    expect(res.counts).toEqual({ 'alarm-gas': { '2026-12-22': 1 } });
    expect(store['urlfetch_count_alarm-gas_2026-12-22']).toBe('1');
  });
});
