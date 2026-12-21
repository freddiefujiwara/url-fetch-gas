import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';

describe('doPost proxy', () => {
  let store;
  beforeEach(() => {
    store = { TOKEN_PROXY: 'proxy-token' };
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
});
