import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app/createApp.jsx';
import { MemoryKVAdapter } from '../src/adapters/kv/memoryKv.js';
import { fetchSubscriptionRaw, fetchSubscriptionWithFormat } from '../src/parsers/subscription/httpSubscriptionFetcher.js';
import { decodeBase64 } from '../src/utils.js';

const PROXY_A = 'ss://YWVzLTEyOC1nY206cGFzcw@a.example.com:443#Node-A';
const PROXY_B = 'ss://YWVzLTEyOC1nY206cGFzcw@b.example.com:443#Node-B';

function createTestApp() {
    return createApp({
        kv: new MemoryKVAdapter(),
        assetFetcher: null,
        logger: console,
        config: {
            configTtlSeconds: 60,
            shortLinkTtlSeconds: null
        }
    });
}

function makeMockResponse(body, { status = 200, headers = {} } = {}) {
    const normalized = new Headers(headers);
    return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => body,
        headers: normalized
    };
}

describe('Upstream subscription caching (caches.default)', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('reuses cached upstream 200 responses across repeated conversions and normalizes URLs', async () => {
        const fetchMock = vi.fn(async () => makeMockResponse(PROXY_A, {
            headers: {
                'subscription-userinfo': 'upload=1; download=2; total=10; expire=1900000000',
                'Set-Cookie': 'session=secret-cookie',
                'Vary': '*',
                'Cache-Control': 'private, no-store'
            }
        }));
        vi.stubGlobal('fetch', fetchMock);

        const app = createTestApp();
        const url1 = 'https://Sub.Example.com:443/feed?token=alpha#frag1';
        const url2 = 'https://sub.example.com/feed?token=alpha#frag2';

        const first = await app.request(`https://sub.qunq.de/singbox?config=${encodeURIComponent(url1)}`);
        expect(first.status).toBe(200);
        expect(first.headers.get('subscription-userinfo')).toBe('upload=1; download=2; total=10; expire=1900000000');
        expect(first.headers.get('set-cookie')).toBeNull();

        const second = await app.request(`https://sub.qunq.de/clash?config=${encodeURIComponent(url2)}`);
        expect(second.status).toBe(200);
        expect(second.headers.get('subscription-userinfo')).toBe('upload=1; download=2; total=10; expire=1900000000');
        expect(await second.text()).toContain('Node-A');

        const third = await app.request(`https://sub.qunq.de/xray?config=${encodeURIComponent(url2)}`);
        expect(third.status).toBe(200);
        expect(third.headers.get('subscription-userinfo')).toBe('upload=1; download=2; total=10; expire=1900000000');
        expect(decodeBase64(await third.text())).toBe(PROXY_A);

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('isolates cached entries across different upstream URLs and different User-Agents', async () => {
        const fetchMock = vi.fn(async (url, init) => {
            const ua = init?.headers?.get?.('User-Agent') || '';
            if (url.includes('token=one')) {
                return makeMockResponse(ua.includes('Clash') ? PROXY_A : PROXY_B, {
                    headers: { 'subscription-userinfo': `upload=100; ua=${ua}` }
                });
            }
            return makeMockResponse(PROXY_B, {
                headers: { 'subscription-userinfo': 'upload=200' }
            });
        });
        vi.stubGlobal('fetch', fetchMock);

        const app = createTestApp();
        const urlOne = 'https://airport.example.com/sub?token=one';
        const urlTwo = 'https://airport.example.com/sub?token=two';

        const res1 = await app.request(`https://sub.qunq.de/xray?config=${encodeURIComponent(urlOne)}`, {
            headers: { 'User-Agent': 'ClashMeta/1.0' }
        });
        const res2 = await app.request(`https://sub.qunq.de/xray?config=${encodeURIComponent(urlOne)}`, {
            headers: { 'User-Agent': 'sing-box/1.12' }
        });
        const res3 = await app.request(`https://sub.qunq.de/xray?config=${encodeURIComponent(urlTwo)}`, {
            headers: { 'User-Agent': 'ClashMeta/1.0' }
        });

        expect(decodeBase64(await res1.text())).toBe(PROXY_A);
        expect(res1.headers.get('subscription-userinfo')).toBe('upload=100; ua=ClashMeta/1.0');

        expect(decodeBase64(await res2.text())).toBe(PROXY_B);
        expect(res2.headers.get('subscription-userinfo')).toBe('upload=100; ua=sing-box/1.12');

        expect(decodeBase64(await res3.text())).toBe(PROXY_B);
        expect(res3.headers.get('subscription-userinfo')).toBe('upload=200');

        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('does not cache non-200 responses', async () => {
        let attempt = 0;
        const fetchMock = vi.fn(async () => {
            attempt += 1;
            if (attempt === 1) {
                return makeMockResponse('server error', { status: 500 });
            }
            if (attempt === 2) {
                return makeMockResponse(PROXY_A, { status: 206 });
            }
            return makeMockResponse(PROXY_B, { status: 200 });
        });
        vi.stubGlobal('fetch', fetchMock);

        const url = 'https://flaky.example.com/sub';
        expect(await fetchSubscriptionWithFormat(url, 'ua-test')).toBeNull();

        const partial = await fetchSubscriptionRaw(url, 'ua-test');
        expect(partial.text).toBe(PROXY_A);
        expect(partial.fromCache).toBe(false);

        const fresh200 = await fetchSubscriptionRaw(url, 'ua-test');
        expect(fresh200.text).toBe(PROXY_B);
        expect(fresh200.fromCache).toBe(false);

        const cached200 = await fetchSubscriptionRaw(url, 'ua-test');
        expect(cached200.text).toBe(PROXY_B);
        expect(cached200.fromCache).toBe(true);

        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('respects explicit cache-busting query params and request headers', async () => {
        let count = 0;
        const fetchMock = vi.fn(async () => {
            count += 1;
            return makeMockResponse(count === 1 ? PROXY_A : PROXY_B);
        });
        vi.stubGlobal('fetch', fetchMock);

        const app = createTestApp();
        const url = 'https://fresh.example.com/sub';

        const r1 = await app.request(`https://sub.qunq.de/xray?config=${encodeURIComponent(url)}`);
        expect(decodeBase64(await r1.text())).toBe(PROXY_A);

        // Query nocache=1 bypasses cache and refreshes it with PROXY_B
        const r2 = await app.request(`https://sub.qunq.de/xray?config=${encodeURIComponent(url)}&nocache=1`);
        expect(decodeBase64(await r2.text())).toBe(PROXY_B);

        // Subsequent normal request hits the refreshed cache (no extra fetch)
        const r3 = await app.request(`https://sub.qunq.de/xray?config=${encodeURIComponent(url)}`);
        expect(decodeBase64(await r3.text())).toBe(PROXY_B);

        // Cache-Control: no-cache bypasses cache
        const r4 = await app.request(`https://sub.qunq.de/xray?config=${encodeURIComponent(url)}`, {
            headers: { 'Cache-Control': 'no-cache' }
        });
        expect(decodeBase64(await r4.text())).toBe(PROXY_B);

        // Pragma: no-cache bypasses cache
        const r5 = await app.request(`https://sub.qunq.de/xray?config=${encodeURIComponent(url)}`, {
            headers: { 'Pragma': 'no-cache' }
        });
        expect(decodeBase64(await r5.text())).toBe(PROXY_B);

        expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('respects Cache-Control: no-store by neither reading nor writing cache', async () => {
        const fetchMock = vi.fn(async () => makeMockResponse(PROXY_A));
        vi.stubGlobal('fetch', fetchMock);

        const app = createTestApp();
        const url = 'https://nostore.example.com/sub';

        await app.request(`https://sub.qunq.de/xray?config=${encodeURIComponent(url)}`, {
            headers: { 'Cache-Control': 'no-store' }
        });
        await app.request(`https://sub.qunq.de/xray?config=${encodeURIComponent(url)}`);

        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('falls back cleanly when caches API is unavailable (Node/Vercel runtimes)', async () => {
        vi.stubGlobal('caches', undefined);
        const fetchMock = vi.fn(async () => makeMockResponse(PROXY_A));
        vi.stubGlobal('fetch', fetchMock);

        const res1 = await fetchSubscriptionRaw('https://node-fallback.example.com/sub', 'node-ua');
        const res2 = await fetchSubscriptionRaw('https://node-fallback.example.com/sub', 'node-ua');

        expect(res1.text).toBe(PROXY_A);
        expect(res1.fromCache).toBe(false);
        expect(res2.fromCache).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
});
