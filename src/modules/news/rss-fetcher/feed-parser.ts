import Parser from "rss-parser";

export interface ParsedArticle {
  title: string;
  url: string;
  guid: string | null;
  summary: string | null;
  publishedAt: Date | null;
  feedOrder: number;
}

interface RssItem {
  title?: string;
  link?: string;
  guid?: string;
  summary?: string;
  content?: string;
  contentSnippet?: string;
  pubDate?: string;
  isoDate?: string;
  "a10:link"?: AtomLink | AtomLink[];
}

interface AtomLink {
  $?: {
    href?: string;
    rel?: string;
  };
}

const parser = new Parser<Record<string, unknown>, RssItem>({
  customFields: { item: ["a10:link"] },
});

function charsetFromContentType(contentType: string | null): string | null {
  const match = contentType?.match(/(?:^|;)\s*charset\s*=\s*["']?([^;"'\s]+)/i);
  return match?.[1]?.trim().toLowerCase() ?? null;
}

function hasPrefix(bytes: Uint8Array, prefix: number[]): boolean {
  return prefix.every((value, index) => bytes[index] === value);
}

function detectXmlEncoding(bytes: Uint8Array, contentType: string | null): string {
  if (hasPrefix(bytes, [0xef, 0xbb, 0xbf])) return "utf-8";
  if (hasPrefix(bytes, [0xff, 0xfe])) return "utf-16le";
  if (hasPrefix(bytes, [0xfe, 0xff])) return "utf-16be";

  const charset = charsetFromContentType(contentType);
  if (charset === "utf-16" || charset === "utf16") {
    if (bytes[0] === 0 && bytes[1] === 0x3c) return "utf-16be";
    if (bytes[0] === 0x3c && bytes[1] === 0) return "utf-16le";
    // UTF-16 without a BOM is invalid per the XML encoding rules. LE is the
    // common web-feed representation; TextDecoder will still reject odd bytes.
    return "utf-16le";
  }
  if (charset === "utf-16le" || charset === "utf16le") return "utf-16le";
  if (charset === "utf-16be" || charset === "utf16be") return "utf-16be";
  return charset ?? "utf-8";
}

export function decodeFeedBytes(bytes: Uint8Array, contentType: string | null): string {
  const encoding = detectXmlEncoding(bytes, contentType);
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new Error(`Unsupported feed charset: ${encoding}.`);
    }
    throw new Error(`Feed body is not valid ${encoding} text.`);
  }
}

function atomHref(value: AtomLink | AtomLink[] | undefined): string | null {
  const links = value ? (Array.isArray(value) ? value : [value]) : [];
  const usableLinks = links.filter((link) => {
    const rel = link.$?.rel?.trim().toLowerCase();
    return !rel || rel === "alternate";
  });
  return usableLinks.find((link) => link.$?.href?.trim())?.$?.href?.trim() ?? null;
}

function parseArticle(item: RssItem, feedOrder: number): ParsedArticle | null {
  const title = item.title?.trim();
  if (!title) return null;

  const atomLink = atomHref(item["a10:link"]);
  const linkValue = item.link?.trim() || atomLink || item.guid?.trim() || "";
  let url: URL;
  try {
    url = new URL(linkValue);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // Fragments are client-side navigation state and do not identify a distinct
  // article resource. Apply this only to the Atom href path to preserve the
  // existing URL behavior of other RSS sources.
  if (atomLink) url.hash = "";

  const dateValue = item.isoDate ?? item.pubDate;
  const parsedDate = dateValue ? new Date(dateValue) : null;
  const publishedAt = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : null;
  const summary = item.contentSnippet?.trim() || item.summary?.trim() || item.content?.trim() || null;
  const guid = item.guid?.trim() || null;

  return { title, url: url.toString(), guid, summary, publishedAt, feedOrder };
}

export async function parseRssFeed(xml: string): Promise<{ articles: ParsedArticle[]; invalidArticles: number }> {
  const feed = await parser.parseString(xml);
  const articles: ParsedArticle[] = [];
  feed.items.forEach((item, index) => {
    const article = parseArticle(item, index);
    if (article) articles.push(article);
  });
  return { articles, invalidArticles: feed.items.length - articles.length };
}
