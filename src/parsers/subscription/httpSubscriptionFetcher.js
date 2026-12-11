import { decodeBase64 } from '../../utils.js';
import { parseSubscriptionContent } from './subscriptionContentParser.js';

const SUBSCRIPTION_URI_PATTERN = /^(ss|vmess|vless|hysteria|hysteria2|hy2|trojan|tuic|anytls|http|https):\/\//i;
const DEFAULT_CACHE_TTL_SECONDS = 180;
const DEFAULT_CACHE_ORIGIN = 'https://sublink-upstream-cache.internal';
const CACHE_PATH_PREFIX = '/__sublink_upstream_cache/v1/';
const MAX_CACHEABLE_TEXT_LENGTH = 2 * 1024 * 1024;
const CACHE_BUST_QUERY_PARAMS = new Set(['nocache', 'no_cache', 'refresh', 'cache_bust', 'bust']);

function normalizeSubscriptionUrl(rawUrl) {
    const parsed = new URL(rawUrl);
    // Fragments are client-side only and never sent to upstream servers.
    parsed.hash = '';
    return parsed.toString();
}

function hasExplicitUrlCacheBust(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        for (const [key, value] of parsed.searchParams.entries()) {
            const lowerKey = key.toLowerCase();
            const lowerVal = value.trim().toLowerCase();
            if (CACHE_BUST_QUERY_PARAMS.has(lowerKey) && lowerVal !== '0' && lowerVal !== 'false') {
                return true;
            }
            if (lowerKey === 'cache' && (lowerVal === '0' || lowerVal === 'false' || lowerVal === 'no')) {
                return true;
            }
        }
    } catch {
        // Invalid URLs will fail in fetch as usual.
    }
    return false;
}

function getDefaultCache() {
    try {
        if (typeof caches !== 'undefined' && caches?.default) {
            return caches.default;
        }
    } catch {
        // Non-Workers runtimes may not expose a usable caches.default.
    }
    return null;
}

async function sha256Hex(input) {
    if (typeof crypto === 'undefined' || !crypto?.subtle) {
        return null;
    }
    const bytes = new TextEncoder().encode(input);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function buildUpstreamCacheKey(normalizedUrl, userAgent, cacheOrigin) {
    // Hash URL + User-Agent so credentials stay out of cache key paths and
    // format variants returned per User-Agent never collide across entries.
    const normalizedUa = typeof userAgent === 'string' ? userAgent.trim() : '';
    const hash = await sha256Hex(`${normalizedUrl}\0${normalizedUa}`);
    if (!hash) {
        return null;
    }

    let origin = DEFAULT_CACHE_ORIGIN;
    if (typeof cacheOrigin === 'string' && /^https?:\/\//i.test(cacheOrigin)) {
        try {
            const parsedOrigin = new URL(cacheOrigin);
            if (
                parsedOrigin.protocol === 'http:' &&
                parsedOrigin.hostname !== 'localhost' &&
                parsedOrigin.hostname !== '127.0.0.1'
            ) {
                parsedOrigin.protocol = 'https:';
            }
            origin = parsedOrigin.origin;
        } catch {
            origin = DEFAULT_CACHE_ORIGIN;
        }
    }

    return new Request(`${origin}${CACHE_PATH_PREFIX}${hash}`, { method: 'GET' });
}

function hasSubscriptionUriLine(content) {
    return content
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .some(line => SUBSCRIPTION_URI_PATTERN.test(line));
}

function isLikelyTomlConfig(content) {
    return /^\s*\[[^\]]+\]\s*$/m.test(content) && /^\s*[A-Za-z0-9_.-]+\s*=/.test(content);
}

function isPlainSubscriptionContent(content) {
    if (!content || typeof content !== 'string') {
        return false;
    }
    return detectFormat(content) !== 'unknown' ||
        hasSubscriptionUriLine(content) ||
        isLikelyTomlConfig(content);
}

function decodeUriComponentIfNeeded(text) {
    const trimmed = text.trim();
    if (!trimmed.includes('%')) {
        return trimmed;
    }

    try {
        return decodeURIComponent(trimmed).trim();
    } catch (urlError) {
        console.warn('Failed to URL decode the text:', urlError);
        return trimmed;
    }
}

function normalizeBase64Candidate(text) {
    const compact = text.replace(/\s+/g, '');
    if (!compact || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(compact)) {
        return null;
    }
    if (/=/.test(compact.replace(/={0,2}$/, ''))) {
        return null;
    }

    const withoutPadding = compact.replace(/=+$/, '');
    if (withoutPadding.length % 4 === 1) {
        return null;
    }

    const normalized = withoutPadding.replace(/-/g, '+').replace(/_/g, '/');
    return normalized + '='.repeat((4 - normalized.length % 4) % 4);
}

/**
 * Decode content only when the payload proves it is an encoded subscription.
 * @param {string} text - Raw text content
 * @returns {string} - Decoded content
 */
function decodeContent(text) {
    const urlDecodedText = decodeUriComponentIfNeeded(text);
    if (isPlainSubscriptionContent(urlDecodedText)) {
        return urlDecodedText;
    }

    const base64Candidate = normalizeBase64Candidate(urlDecodedText);
    if (!base64Candidate) {
        return urlDecodedText;
    }

    try {
        const decodedText = decodeUriComponentIfNeeded(decodeBase64(base64Candidate));
        if (isPlainSubscriptionContent(decodedText)) {
            return decodedText;
        }
    } catch (e) {
        return urlDecodedText;
    }

    return urlDecodedText;
}

/**
 * Detect the format of subscription content
 * @param {string} content - Decoded subscription content
 * @returns {'clash'|'singbox'|'surge'|'unknown'} - Detected format
 */
function detectFormat(content) {
    const trimmed = content.trim();

    // Try JSON (Sing-Box format)
    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed.outbounds || parsed.inbounds || parsed.route) {
                return 'singbox';
            }
        } catch {
            // Not valid JSON
        }
    }

    // Try YAML (Clash format) - check for proxies: key
    if (trimmed.includes('proxies:')) {
        return 'clash';
    }

    if (/\[(General|Proxy|Rule|Proxy Group)\]/i.test(trimmed)) {
        return 'surge';
    }

    return 'unknown';
}

/**
 * Fetch raw upstream subscription text and safe metadata, backed by a short-TTL
 * Cloudflare Cache API (`caches.default`) entry keyed by normalized URL + User-Agent.
 *
 * Only exact HTTP 200 non-empty responses within safe size limits are stored,
 * and cached entries strip upstream headers (Set-Cookie, Vary, Cache-Control, etc.)
 * except `subscription-userinfo` so headers cannot leak across URLs or fail cache.put().
 *
 * @param {string} url - The subscription URL to fetch
 * @param {string} [userAgent] - Optional User-Agent header
 * @param {object} [options] - Optional caching controls
 * @param {string} [options.cacheOrigin] - Origin used to scope the synthetic cache key
 * @param {boolean} [options.bypassCache] - Skip cache lookup and fetch fresh upstream
 * @param {boolean} [options.noStore] - Skip both cache lookup and cache write
 * @param {number} [options.cacheTtlSeconds] - Custom cache TTL in seconds
 * @param {(promise: Promise<unknown>) => void} [options.waitUntil] - Background waitUntil scheduler
 * @returns {Promise<{text: string, subscriptionUserinfo?: string, fromCache: boolean}>}
 */
export async function fetchSubscriptionRaw(url, userAgent, options = {}) {
    const ttlSeconds = Number.isInteger(options.cacheTtlSeconds) && options.cacheTtlSeconds > 0
        ? options.cacheTtlSeconds
        : DEFAULT_CACHE_TTL_SECONDS;
    const noStore = Boolean(options.noStore);
    const bypassCache = noStore || Boolean(options.bypassCache) || hasExplicitUrlCacheBust(url);

    let normalizedUrl = url;
    try {
        normalizedUrl = normalizeSubscriptionUrl(url);
    } catch {
        // Leave malformed URLs untouched so fetch fails with the original error.
    }

    const cache = getDefaultCache();
    const cacheKey = cache
        ? await buildUpstreamCacheKey(normalizedUrl, userAgent, options.cacheOrigin)
        : null;

    if (cache && cacheKey && !bypassCache) {
        try {
            const cachedResponse = await cache.match(cacheKey);
            if (cachedResponse && cachedResponse.status === 200) {
                const text = await cachedResponse.text();
                const subscriptionUserinfo = cachedResponse.headers.get('subscription-userinfo') || undefined;
                return { text, subscriptionUserinfo, fromCache: true };
            }
        } catch (cacheError) {
            console.warn('Cache match failed, falling back to upstream fetch:', cacheError);
        }
    }

    const headers = new Headers();
    if (userAgent) {
        headers.set('User-Agent', userAgent);
    }
    const response = await fetch(url, {
        method: 'GET',
        headers
    });
    if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
    }

    const text = await response.text();
    const subscriptionUserinfo = response.headers?.get?.('subscription-userinfo') || undefined;

    if (
        cache &&
        cacheKey &&
        !noStore &&
        response.status === 200 &&
        text.length > 0 &&
        text.length <= MAX_CACHEABLE_TEXT_LENGTH
    ) {
        try {
            // Rebuild a minimal Response so upstream Set-Cookie, Vary: *, or
            // private Cache-Control never leak across keys or reject cache.put().
            const cacheHeaders = new Headers({
                'Content-Type': 'text/plain; charset=utf-8',
                'Cache-Control': `public, max-age=${ttlSeconds}, s-maxage=${ttlSeconds}`
            });
            if (subscriptionUserinfo) {
                cacheHeaders.set('subscription-userinfo', subscriptionUserinfo);
            }
            const responseToCache = new Response(text, {
                status: 200,
                headers: cacheHeaders
            });
            const putPromise = cache.put(cacheKey, responseToCache).catch((cacheError) => {
                console.warn('Cache put failed:', cacheError);
            });
            if (typeof options.waitUntil === 'function') {
                options.waitUntil(putPromise);
            } else {
                await putPromise;
            }
        } catch (cacheError) {
            console.warn('Failed to prepare cached subscription response:', cacheError);
        }
    }

    return { text, subscriptionUserinfo, fromCache: false };
}

/**
 * Fetch subscription content from a URL and parse it
 * @param {string} url - The subscription URL to fetch
 * @param {string} [userAgent] - Optional User-Agent header
 * @param {object} [options] - Optional caching controls
 * @returns {Promise<object|string[]|null>} - Parsed subscription content
 */
export async function fetchSubscription(url, userAgent, options) {
    try {
        const { text } = await fetchSubscriptionRaw(url, userAgent, options);
        const decodedText = decodeContent(text);

        return parseSubscriptionContent(decodedText);
    } catch (error) {
        console.error('Error fetching or parsing HTTP(S) content:', error);
        return null;
    }
}

/**
 * Fetch subscription content and detect its format without parsing
 * @param {string} url - The subscription URL to fetch
 * @param {string} [userAgent] - Optional User-Agent header
 * @param {object} [options] - Optional caching controls
 * @returns {Promise<{content: string, format: 'clash'|'singbox'|'surge'|'unknown', url: string, subscriptionUserinfo?: string}|null>}
 */
export async function fetchSubscriptionWithFormat(url, userAgent, options) {
    try {
        const { text, subscriptionUserinfo } = await fetchSubscriptionRaw(url, userAgent, options);
        const content = decodeContent(text);
        const format = detectFormat(content);

        return { content, format, url, subscriptionUserinfo };
    } catch (error) {
        console.error('Error fetching subscription:', error);
        return null;
    }
}
