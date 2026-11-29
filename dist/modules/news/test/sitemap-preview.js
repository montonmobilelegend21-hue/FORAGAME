import { parseSitemapDocument } from "../rss-fetcher/sitemap.js";
const requestTimeoutMs = 15_000;
const maxSitemapBytes = 5 * 1024 * 1024;
const esportsOrigin = "https://www.esports.id";
const newsSitemapPath = "/sitemap/mobile-legends/sitemap_news.xml";
export function isSupportedEsportsIdSitemap(value) {
    try {
        const url = new URL(value);
        return url.origin === esportsOrigin
            && !url.username
            && !url.password
            && !url.search
            && !url.hash
            && (url.pathname === "/sitemap.xml" || url.pathname === newsSitemapPath);
    }
    catch {
        return false;
    }
}
async function fetchSitemapXml(url, request) {
    let currentUrl = url;
    for (let redirect = 0; redirect <= 2; redirect += 1) {
        const response = await request(currentUrl, {
            redirect: "manual",
            signal: AbortSignal.timeout(requestTimeoutMs),
            headers: {
                "User-Agent": "FORAGAME-NewsFetcher/1.0 (+https://www.esports.id/)",
                Accept: "application/xml,text/xml,application/rss+xml;q=0.9,*/*;q=0.5",
            },
        });
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");
            if (!location || redirect === 2)
                throw new Error("Sitemap redirect could not be followed safely.");
            const nextUrl = new URL(location, currentUrl);
            if (nextUrl.origin !== esportsOrigin)
                throw new Error("Sitemap redirected outside Esports ID.");
            currentUrl = nextUrl;
            continue;
        }
        if (!response.ok)
            throw new Error(`Sitemap request returned HTTP ${response.status}.`);
        const declaredLength = Number(response.headers.get("content-length"));
        if (Number.isFinite(declaredLength) && declaredLength > maxSitemapBytes) {
            throw new Error("Sitemap exceeds the processing limit.");
        }
        const xml = await response.text();
        if (Buffer.byteLength(xml, "utf8") > maxSitemapBytes)
            throw new Error("Sitemap exceeds the processing limit.");
        return xml;
    }
    throw new Error("Sitemap redirect limit exceeded.");
}
function newestArticle(articles) {
    return articles
        .filter((article) => {
        try {
            const url = new URL(article.url);
            return url.origin === esportsOrigin && url.protocol === "https:";
        }
        catch {
            return false;
        }
    })
        .sort((left, right) => {
        if (left.publishedAt && right.publishedAt)
            return right.publishedAt.getTime() - left.publishedAt.getTime();
        if (left.publishedAt)
            return -1;
        if (right.publishedAt)
            return 1;
        return 0;
    })[0] ?? null;
}
export async function fetchLatestEsportsIdArticle(sitemapUrl, request = fetch) {
    if (!isSupportedEsportsIdSitemap(sitemapUrl))
        throw new Error("Source is not a supported Esports ID sitemap.");
    const root = new URL(sitemapUrl);
    const rootDocument = await parseSitemapDocument(await fetchSitemapXml(root, request));
    if (rootDocument.kind === "news")
        return newestArticle(rootDocument.articles);
    if (rootDocument.kind !== "index")
        throw new Error("Esports ID sitemap format is not supported.");
    const childUrl = rootDocument.newsSitemapUrls.find((candidate) => {
        try {
            const url = new URL(candidate);
            return url.origin === esportsOrigin && url.pathname === newsSitemapPath;
        }
        catch {
            return false;
        }
    });
    if (!childUrl)
        throw new Error("Esports ID sitemap index has no supported Mobile Legends news sitemap.");
    const childDocument = await parseSitemapDocument(await fetchSitemapXml(new URL(childUrl), request));
    if (childDocument.kind !== "news")
        throw new Error("Mobile Legends sitemap does not contain a news urlset.");
    return newestArticle(childDocument.articles);
}
