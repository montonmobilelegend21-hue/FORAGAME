import { createRequire } from "node:module";

const maxSitemapBytes = 5 * 1024 * 1024;
const require = createRequire(import.meta.url);
const xml2js = require("xml2js") as {
  parseStringPromise(xml: string, options: Record<string, unknown>): Promise<unknown>;
};

type XmlNode = Record<string, unknown>;

export interface SitemapArticle {
  title: string;
  url: string;
  publishedAt: Date | null;
}

export type SitemapDocument =
  | { kind: "news"; articles: SitemapArticle[]; invalidArticles: number }
  | { kind: "index"; newsSitemapUrls: string[] }
  | { kind: "unsupported" };

function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function asNode(value: unknown): XmlNode | null {
  return value !== null && typeof value === "object" ? value as XmlNode : null;
}

function readText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  const node = asNode(value);
  if (node && typeof node._ === "string") return node._.trim() || null;
  return null;
}

function validHttpUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

export async function parseSitemapDocument(xml: string): Promise<SitemapDocument> {
  if (Buffer.byteLength(xml, "utf8") > maxSitemapBytes) {
    throw new Error("Sitemap exceeds the 5 MiB processing limit.");
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new Error("Sitemaps containing DTD or entity declarations are not accepted.");
  }

  const parsed = asNode(await xml2js.parseStringPromise(xml, {
    explicitArray: false,
    trim: true,
    normalize: false,
    explicitRoot: true,
  }));
  if (!parsed) return { kind: "unsupported" };

  const urlset = asNode(parsed.urlset);
  if (urlset) {
    const articles: SitemapArticle[] = [];
    const entries = asArray(urlset.url);
    for (const rawEntry of entries) {
      const entry = asNode(rawEntry);
      const news = asNode(entry?.["news:news"]);
      if (!entry || !news) continue;

      const title = readText(news["news:title"]);
      const url = validHttpUrl(readText(entry.loc));
      const dateText = readText(news["news:publication_date"]) ?? readText(entry.lastmod);
      const date = dateText ? new Date(dateText) : null;
      const publishedAt = date && !Number.isNaN(date.getTime()) ? date : null;
      if (title && url) articles.push({ title, url, publishedAt });
    }

    return { kind: "news", articles, invalidArticles: entries.length - articles.length };
  }

  const sitemapIndex = asNode(parsed.sitemapindex);
  if (sitemapIndex) {
    const newsSitemapUrls = asArray(sitemapIndex.sitemap)
      .map((rawEntry) => readText(asNode(rawEntry)?.loc))
      .map(validHttpUrl)
      .filter((url): url is string => Boolean(url))
      .filter((url) => /\/mobile[-_]legends?\/sitemap_news\.xml(?:$|\?)/i.test(new URL(url).pathname));
    return { kind: "index", newsSitemapUrls };
  }

  return { kind: "unsupported" };
}
