import { Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "../../../database/client.js";
import { fetchArticleMetadata } from "./article-metadata.js";
import { decodeFeedBytes, parseRssFeed, type ParsedArticle } from "./feed-parser.js";
import { parseSitemapDocument, type SitemapArticle } from "./sitemap.js";

const requestTimeoutMs = 15_000;
const maxFeedBytes = 5 * 1024 * 1024;
const maxArticlesPerSource = 20;
const metadataRetryCooldownMs = 6 * 60 * 60 * 1000;

interface SourceResult {
  newArticles: number;
  linkedExistingArticles: number;
  duplicateArticles: number;
  invalidArticles: number;
}

export interface RssFetcherDependencies {
  request?: typeof fetch;
  metadataFetcher?: (url: string, allowedHostname: string, request: typeof fetch) => Promise<{
    ogTitle: string | null;
    ogDescription: string | null;
    ogImage: string | null;
    siteName: string | null;
    canonicalUrl: string | null;
    authorName: string | null;
  } | null>;
}

type SaveArticleResult = "created" | "linked" | "duplicate";

interface FeedValidators {
  etag?: string;
  lastModified?: string;
}

interface FetchedDocument {
  body: string | null;
  finalUrl: string;
}

const feedUserAgent = "FORAGAME/1.0";
const validatorsByUrl = new Map<string, FeedValidators>();
const metadataAttemptsByUrl = new Map<string, number>();
const inFlightSources = new Set<number>();

function mapSitemapArticle(article: SitemapArticle, feedOrder: number): ParsedArticle {
  return {
    title: article.title,
    url: article.url,
    guid: article.url,
    summary: null,
    publishedAt: article.publishedAt,
    feedOrder,
  };
}

function newestFirst(left: ParsedArticle, right: ParsedArticle): number {
  if (left.publishedAt && right.publishedAt) {
    return right.publishedAt.getTime() - left.publishedAt.getTime() || left.feedOrder - right.feedOrder;
  }
  if (left.publishedAt) return -1;
  if (right.publishedAt) return 1;
  return left.feedOrder - right.feedOrder;
}

async function readBodyLimited(response: Response): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxFeedBytes) {
    throw new Error("Feed response exceeds the 5 MiB processing limit.");
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  let byteLength = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > maxFeedBytes) {
        await reader.cancel();
        throw new Error("Feed response exceeds the 5 MiB processing limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decodeFeedBytes(bytes, response.headers.get("content-type"));
}

async function fetchDocument(
  url: string,
  request: typeof fetch,
  allowConditionalRequests = true,
): Promise<FetchedDocument> {
  const headers = new Headers({
    "User-Agent": feedUserAgent,
    Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.5",
  });
  const validators = allowConditionalRequests ? validatorsByUrl.get(url) : undefined;
  if (validators?.etag) headers.set("If-None-Match", validators.etag);
  if (validators?.lastModified) headers.set("If-Modified-Since", validators.lastModified);

  const response = await request(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(requestTimeoutMs),
    headers,
  });
  if (response.status === 304) return { body: null, finalUrl: response.url || url };
  if (!response.ok) throw new Error(`Feed request returned HTTP ${response.status}.`);

  const nextValidators: FeedValidators = {};
  const etag = response.headers.get("etag");
  const lastModified = response.headers.get("last-modified");
  if (etag) nextValidators.etag = etag;
  if (lastModified) nextValidators.lastModified = lastModified;
  if (etag || lastModified) validatorsByUrl.set(url, nextValidators);

  return { body: await readBodyLimited(response), finalUrl: response.url || url };
}

function isSitemapXml(xml: string): boolean {
  return /<(?:[\w.-]+:)?(?:urlset|sitemapindex)\b/i.test(xml.slice(0, 4096));
}

function allowedArticleHostname(feedUrl: string): string {
  return new URL(feedUrl).hostname;
}

function articlesFromSitemap(articles: SitemapArticle[], hostname: string): ParsedArticle[] {
  return articles
    .filter((article) => {
      try {
        return new URL(article.url).hostname.toLowerCase() === hostname.toLowerCase();
      } catch {
        return false;
      }
    })
    .map(mapSitemapArticle);
}

async function fetchSitemapArticles(
  xml: string,
  feedUrl: string,
  request: typeof fetch,
  allowConditionalRequests: boolean,
): Promise<{ articles: ParsedArticle[]; invalidArticles: number } | null> {
  const hostname = allowedArticleHostname(feedUrl);
  const document = await parseSitemapDocument(xml);
  if (document.kind === "news") {
    const articles = articlesFromSitemap(document.articles, hostname);
    return { articles, invalidArticles: document.invalidArticles + document.articles.length - articles.length };
  }
  if (document.kind !== "index") throw new Error("XML document is not a supported news sitemap.");

  const matchingSitemapUrl = document.newsSitemapUrls.find((url) => {
    try {
      return new URL(url).hostname.toLowerCase() === hostname.toLowerCase();
    } catch {
      return false;
    }
  });
  if (!matchingSitemapUrl) throw new Error("Sitemap index does not contain a same-host Mobile Legends news sitemap.");

  const fetched = await fetchDocument(matchingSitemapUrl, request, allowConditionalRequests);
  if (!fetched.body) return null;
  const childDocument = await parseSitemapDocument(fetched.body);
  if (childDocument.kind !== "news") throw new Error("Selected Mobile Legends sitemap is not a news urlset.");
  const articles = articlesFromSitemap(childDocument.articles, hostname);
  return { articles, invalidArticles: childDocument.invalidArticles + childDocument.articles.length - articles.length };
}

async function parseFeedDocument(
  source: { feedUrl: string; isInitialSync: boolean },
  request: typeof fetch,
): Promise<{ articles: ParsedArticle[]; sitemap: boolean; invalidArticles: number } | null> {
  const fetched = await fetchDocument(source.feedUrl, request, !source.isInitialSync);
  if (!fetched.body) return null;

  if (isSitemapXml(fetched.body)) {
    const sitemap = await fetchSitemapArticles(fetched.body, source.feedUrl, request, !source.isInitialSync);
    if (!sitemap) return null;
    const orderedArticles = sitemap.articles.sort(newestFirst);
    return {
      articles: source.isInitialSync ? orderedArticles : orderedArticles.slice(0, maxArticlesPerSource),
      sitemap: true,
      invalidArticles: sitemap.invalidArticles,
    };
  }

  const feed = await parseRssFeed(fetched.body);
  const orderedArticles = feed.articles.sort(newestFirst);
  return {
    articles: source.isInitialSync ? orderedArticles : orderedArticles.slice(0, maxArticlesPerSource),
    sitemap: false,
    invalidArticles: feed.invalidArticles,
  };
}

async function getArticleMetadata(
  articleUrl: string,
  allowedHostname: string,
  dependencies: RssFetcherDependencies,
) {
  const lastAttempt = metadataAttemptsByUrl.get(articleUrl);
  if (lastAttempt && Date.now() - lastAttempt < metadataRetryCooldownMs) return null;
  metadataAttemptsByUrl.set(articleUrl, Date.now());

  try {
    const metadataFetcher = dependencies.metadataFetcher ?? fetchArticleMetadata;
    return await metadataFetcher(articleUrl, allowedHostname, dependencies.request ?? fetch);
  } catch (error) {
    const label = error instanceof Error ? error.name : "UnknownError";
    console.warn(`[RSS] Article metadata unavailable (${label}); retaining sitemap article.`);
    return null;
  }
}

async function updateMissingMetadata(
  article: {
    id: number;
    title: string;
    summary: string | null;
    publisherUrl: string | null;
    publisherName: string | null;
    imageUrl: string | null;
    authorName: string | null;
  },
  articleUrl: string,
  allowedHostname: string,
  dependencies: RssFetcherDependencies,
  preferMetadataTitle: boolean,
): Promise<void> {
  const metadata = await getArticleMetadata(articleUrl, allowedHostname, dependencies);
  if (!metadata) return;

  const data: Prisma.ArticleUpdateInput = {};
  if (preferMetadataTitle && metadata.ogTitle?.trim()) {
    let title = metadata.ogTitle.trim();
    const separator = title.lastIndexOf("|");
    if (separator >= 0 && metadata.siteName
      && title.slice(separator + 1).trim().toLowerCase() === metadata.siteName.trim().toLowerCase()) {
      title = title.slice(0, separator).trim();
    }
    if (title) data.title = title;
  }
  if (!article.summary && metadata.ogDescription) data.summary = metadata.ogDescription;
  if (!article.publisherUrl || article.publisherUrl === articleUrl) {
    data.publisherUrl = metadata.canonicalUrl ?? articleUrl;
  }
  if (!article.publisherName && metadata.siteName) data.publisherName = metadata.siteName;
  if (!article.imageUrl && metadata.ogImage) data.imageUrl = metadata.ogImage;
  if (!article.authorName && metadata.authorName) data.authorName = metadata.authorName;
  if (Object.keys(data).length > 0) await prisma.article.update({ where: { id: article.id }, data });
}

async function linkExistingArticle(
  articleId: number,
  sourceId: number,
  guid: string | null,
  createdAt: Date,
): Promise<SaveArticleResult> {
  try {
    await prisma.articleSource.create({ data: { articleId, sourceId, guid, createdAt } });
    return "linked";
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return "duplicate";
    }
    throw error;
  }
}

async function saveArticleForSource(
  sourceId: number,
  article: ParsedArticle,
  metadataHostname: string | null,
  dependencies: RssFetcherDependencies,
  sourceObservedAt: Date,
): Promise<SaveArticleResult> {
  const existingByUrl = await prisma.article.findUnique({
    where: { url: article.url },
    select: {
      id: true,
      title: true,
      summary: true,
      publisherUrl: true,
      publisherName: true,
      imageUrl: true,
      authorName: true,
    },
  });
  if (existingByUrl) {
    if (metadataHostname && (!existingByUrl.publisherName || !existingByUrl.imageUrl || !existingByUrl.summary)) {
      await updateMissingMetadata(existingByUrl, article.url, metadataHostname, dependencies, false);
    }
    return linkExistingArticle(existingByUrl.id, sourceId, article.guid, sourceObservedAt);
  }

  try {
    const created = await prisma.article.create({
      data: {
        sourceId,
        title: article.title,
        url: article.url,
        guid: article.guid,
        summary: article.summary,
        publishedAt: article.publishedAt,
        publisherUrl: metadataHostname ? article.url : null,
        articleSources: { create: { sourceId, guid: article.guid, createdAt: sourceObservedAt } },
      },
      select: { id: true },
    });

    if (metadataHostname) {
      await updateMissingMetadata({
        id: created.id,
        title: article.title,
        summary: article.summary,
        publisherUrl: article.url,
        publisherName: null,
        imageUrl: null,
        authorName: null,
      }, article.url, metadataHostname, dependencies, true);
    }
    return "created";
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
      throw error;
    }

    const racedArticle = await prisma.article.findUnique({
      where: { url: article.url },
      select: {
        id: true,
        title: true,
        summary: true,
        publisherUrl: true,
        publisherName: true,
        imageUrl: true,
        authorName: true,
      },
    });
    if (!racedArticle) return "duplicate";
    if (metadataHostname && (!racedArticle.publisherName || !racedArticle.imageUrl || !racedArticle.summary)) {
      await updateMissingMetadata(racedArticle, article.url, metadataHostname, dependencies, false);
    }
    return linkExistingArticle(racedArticle.id, sourceId, article.guid, sourceObservedAt);
  }
}

async function fetchSource(
  source: { id: number; name: string; feedUrl: string },
  dependencies: RssFetcherDependencies,
): Promise<SourceResult> {
  // Treat every item in this fetch as observed when the request began. If the
  // source is rerouted while the request is in flight, these links stay before
  // the new channel baseline and cannot leak into the newly configured channel.
  const sourceState = await prisma.newsSource.findUnique({
    where: { id: source.id },
    select: { channelActivatedAt: true, initialSyncCompletedAt: true },
  });
  if (!sourceState) return { newArticles: 0, linkedExistingArticles: 0, duplicateArticles: 0, invalidArticles: 0 };
  const now = new Date();
  const sourceObservedAt = new Date(Math.max(
    now.getTime(),
    sourceState.channelActivatedAt?.getTime() ?? 0,
    sourceState.initialSyncCompletedAt?.getTime() ?? 0,
  ));
  const isInitialSync = sourceState.initialSyncCompletedAt === null;
  const document = await parseFeedDocument({ ...source, isInitialSync }, dependencies.request ?? fetch);
  if (!document) return { newArticles: 0, linkedExistingArticles: 0, duplicateArticles: 0, invalidArticles: 0 };

  const selectedArticles = document.articles;
  let newArticles = 0;
  let linkedExistingArticles = 0;
  let duplicateArticles = 0;
  const metadataHostname = document.sitemap ? allowedArticleHostname(source.feedUrl) : null;

  for (const article of selectedArticles) {
    const result = await saveArticleForSource(source.id, article, metadataHostname, dependencies, sourceObservedAt);
    if (result === "created") newArticles += 1;
    else if (result === "linked") linkedExistingArticles += 1;
    else duplicateArticles += 1;
  }

  if (isInitialSync) {
    if (document.invalidArticles === 0) {
      const initialSyncCompletedAt = new Date(Math.max(Date.now() + 1, sourceObservedAt.getTime() + 1));
      await prisma.newsSource.updateMany({
        where: { id: source.id, initialSyncCompletedAt: null },
        data: { initialSyncCompletedAt },
      });
    } else {
      console.warn(`[RSS] Initial sync remains incomplete for ${source.name}; ${document.invalidArticles} invalid item(s) will be retried.`);
    }
  }

  return { newArticles, linkedExistingArticles, duplicateArticles, invalidArticles: document.invalidArticles };
}

function redactErrorMessage(message: string): string {
  return message
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(token|secret|password|api[-_]?key)(\s*[:=]\s*)\S+/gi, "$1$2[REDACTED]")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, "$1?[REDACTED]");
}

function describeError(error: unknown): string {
  const describe = (value: unknown): string => {
    const name = value instanceof Error ? value.name : "UnknownError";
    const message = value instanceof Error ? value.message : String(value);
    return `${name}: ${redactErrorMessage(message)}`;
  };
  const details = describe(error);
  if (error instanceof Error && error.cause instanceof Error) {
    return `${details}; cause ${describe(error.cause)}`;
  }
  return details;
}

export async function fetchEnabledNewsSources(dependencies: RssFetcherDependencies = {}): Promise<void> {
  console.log("[RSS] Starting fetch cycle...");

  let sources: Array<{ id: number; name: string; feedUrl: string }>;
  try {
    sources = await prisma.newsSource.findMany({
      where: { enabled: true },
      select: { id: true, name: true, feedUrl: true },
      orderBy: { id: "asc" },
    });
  } catch (error) {
    console.error(`[RSS] Could not load enabled sources (${describeError(error)}).`);
    console.log("[RSS] Fetch cycle completed. New articles: 0");
    return;
  }

  let totalNewArticles = 0;
  for (const source of sources) {
    console.log(`[RSS] Source: ${source.name}`);
    if (inFlightSources.has(source.id)) {
      console.warn(`[RSS] Source fetch already in progress: ${source.name}; skipping duplicate fetch.`);
      continue;
    }
    inFlightSources.add(source.id);
    try {
      const result = await fetchSource(source, dependencies);
      totalNewArticles += result.newArticles;
      console.log(`[RSS] New articles: ${result.newArticles}`);
      console.log(`[RSS] Linked existing articles: ${result.linkedExistingArticles}`);
      console.log(`[RSS] Duplicate articles: ${result.duplicateArticles}`);
      console.log(`[RSS] Invalid articles: ${result.invalidArticles}`);
    } catch (error) {
      console.error(`[RSS] Source failed: ${source.name} (${describeError(error)}).`);
    } finally {
      inFlightSources.delete(source.id);
    }
  }

  console.log(`[RSS] Fetch cycle completed. New articles: ${totalNewArticles}`);
}
