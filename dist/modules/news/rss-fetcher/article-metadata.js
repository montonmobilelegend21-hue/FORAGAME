const requestTimeoutMs = 10_000;
const maxHtmlBytes = 1024 * 1024;
const userAgent = "FORAGAME-NewsFetcher/1.0 (+https://www.esports.id/)";
function decodeHtml(value) {
    return value
        .replace(/&nbsp;|&#160;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&#(\d+);/g, (_match, decimal) => String.fromCodePoint(Number(decimal)))
        .replace(/&#x([\da-f]+);/gi, (_match, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
        .trim();
}
function parseAttributes(tag) {
    const attributes = new Map();
    const tagNameEnd = tag.search(/\s/);
    const attributeText = tagNameEnd < 0 ? "" : tag.slice(tagNameEnd);
    const attributePattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    for (const match of attributeText.matchAll(attributePattern)) {
        const name = match[1]?.toLowerCase();
        const value = match[2] ?? match[3] ?? match[4] ?? "";
        if (name)
            attributes.set(name, decodeHtml(value));
    }
    return attributes;
}
function safeUrl(value, baseUrl, allowedHostname, allowCdn = false) {
    if (!value)
        return null;
    try {
        const url = new URL(value, baseUrl);
        if (url.protocol !== "http:" && url.protocol !== "https:")
            return null;
        if (!allowCdn && url.hostname.toLowerCase() !== allowedHostname.toLowerCase())
            return null;
        return url.toString();
    }
    catch {
        return null;
    }
}
export function extractArticleMetadata(html, articleUrl, allowedHostname) {
    const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
    const getMeta = (...keys) => {
        for (const tag of metaTags) {
            const attributes = parseAttributes(tag);
            const key = attributes.get("property") ?? attributes.get("name") ?? attributes.get("itemprop");
            const content = attributes.get("content");
            if (key && content && keys.some((candidate) => key.toLowerCase() === candidate.toLowerCase())) {
                return content;
            }
        }
        return null;
    };
    const canonicalTag = (html.match(/<link\b[^>]*>/gi) ?? []).find((tag) => {
        const attributes = parseAttributes(tag);
        return attributes.get("rel")?.toLowerCase().split(/\s+/).includes("canonical");
    });
    const canonicalAttributes = canonicalTag ? parseAttributes(canonicalTag) : null;
    const canonicalUrl = safeUrl(canonicalAttributes?.get("href") ?? null, articleUrl, allowedHostname);
    const imageUrl = safeUrl(getMeta("og:image", "og:image:url", "twitter:image"), articleUrl, allowedHostname, true);
    return {
        ogTitle: getMeta("og:title") ?? null,
        ogDescription: getMeta("og:description", "description") ?? null,
        ogImage: imageUrl,
        siteName: getMeta("og:site_name") ?? null,
        canonicalUrl,
        authorName: getMeta("author", "article:author", "og:article:author") ?? null,
    };
}
async function readHtmlLimited(response) {
    if (!response.body)
        return "";
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let byteLength = 0;
    let result = "";
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            byteLength += value.byteLength;
            if (byteLength > maxHtmlBytes) {
                await reader.cancel();
                break;
            }
            result += decoder.decode(value, { stream: true });
        }
        result += decoder.decode();
    }
    finally {
        reader.releaseLock();
    }
    return result;
}
export async function fetchArticleMetadata(articleUrl, allowedHostname, request = fetch) {
    let currentUrl;
    try {
        currentUrl = new URL(articleUrl);
    }
    catch {
        return null;
    }
    if ((currentUrl.protocol !== "http:" && currentUrl.protocol !== "https:")
        || currentUrl.hostname.toLowerCase() !== allowedHostname.toLowerCase())
        return null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
        for (let redirectCount = 0; redirectCount <= 2; redirectCount += 1) {
            const response = await request(currentUrl, {
                redirect: "manual",
                signal: controller.signal,
                headers: { "User-Agent": userAgent, Accept: "text/html,application/xhtml+xml" },
            });
            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get("location");
                if (!location || redirectCount === 2)
                    return null;
                const nextUrl = new URL(location, currentUrl);
                if ((nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:")
                    || nextUrl.hostname.toLowerCase() !== allowedHostname.toLowerCase())
                    return null;
                currentUrl = nextUrl;
                continue;
            }
            if (!response.ok || !response.headers.get("content-type")?.toLowerCase().includes("text/html"))
                return null;
            const html = await readHtmlLimited(response);
            return extractArticleMetadata(html, currentUrl.toString(), allowedHostname);
        }
        return null;
    }
    finally {
        clearTimeout(timeout);
    }
}
