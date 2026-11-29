import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextImmediate } from "node:timers/promises";
import Database from "better-sqlite3";

const projectRoot = process.cwd();
const originalDatabaseUrl = process.env.DATABASE_URL;
const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "foragame-rss-delivery-"));
const testDatabasePath = path.join(testDirectory, "test.db");
process.env.DATABASE_URL = `file:${testDatabasePath}`;

const schemaDb = new Database(testDatabasePath);
try {
  const migrationsPath = path.join(projectRoot, "prisma/migrations");
  const migrationDirectories = fs.readdirSync(migrationsPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const directory of migrationDirectories) {
    const migrationFile = path.join(migrationsPath, directory, "migration.sql");
    schemaDb.exec(fs.readFileSync(migrationFile, "utf8"));
  }
} finally {
  schemaDb.close();
}

const feeds = new Map();
const sitemapFeeds = new Map();
const rawFeeds = new Map();
const articlePages = new Map();
const requestCounts = new Map();
const requestUserAgents = new Map();
const failingFeedPaths = new Set();
const failingArticlePaths = new Set();
const feedServer = createServer((request, response) => {
  const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  requestCounts.set(pathname, (requestCounts.get(pathname) ?? 0) + 1);
  requestUserAgents.set(pathname, request.headers["user-agent"]);
  if (failingFeedPaths.has(pathname)) {
    response.writeHead(503);
    response.end("Temporary feed failure");
    return;
  }
  if (sitemapFeeds.has(pathname)) {
    response.writeHead(200, { "content-type": "application/xml; charset=utf-8" });
    response.end(sitemapFeeds.get(pathname));
    return;
  }
  if (rawFeeds.has(pathname)) {
    const fixture = rawFeeds.get(pathname);
    response.writeHead(200, { "content-type": fixture.contentType });
    response.end(fixture.body);
    return;
  }
  if (failingArticlePaths.has(pathname)) {
    response.writeHead(503, { "content-type": "text/html; charset=utf-8" });
    response.end("Temporary article metadata failure");
    return;
  }
  if (articlePages.has(pathname)) {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(articlePages.get(pathname));
    return;
  }
  response.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
  response.end(renderFeed(feeds.get(pathname) ?? []));
});

function escapeXml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function renderFeed(items) {
  const entries = items.map((item) => `
    <item>
      <title>${escapeXml(item.title)}</title>
      <link>${escapeXml(item.url)}</link>
      <guid>${escapeXml(item.guid ?? item.url)}</guid>
      ${item.summary ? `<description>${escapeXml(item.summary)}</description>` : ""}
      ${item.pubDate ? `<pubDate>${escapeXml(item.pubDate)}</pubDate>` : ""}
    </item>`).join("");
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Test feed</title><link>https://example.test</link>${entries}</channel></rss>`;
}

function encodeUtf16(value, byteOrder = "le", withBom = false) {
  const bytes = Buffer.from(value, "utf16le");
  if (byteOrder === "be") bytes.swap16();
  if (!withBom) return bytes;
  return Buffer.concat([Buffer.from(byteOrder === "le" ? [0xff, 0xfe] : [0xfe, 0xff]), bytes]);
}

function renderMinecraftFeed(items) {
  const entries = items.map((item) => `
    <item><title>${escapeXml(item.title)}</title>
      <description>${escapeXml(item.title)}</description>
      <pubDate>Tue, 17 Nov 2026 15:00:00 Z</pubDate>
      <a10:link rel="alternate" href="${escapeXml(item.href)}" />
    </item>`).join("");
  return `<?xml version="1.0" encoding="utf-16"?><rss version="2.0" xmlns:a10="http://www.w3.org/2005/Atom"><channel><title>Minecraft</title>${entries}</channel></rss>`;
}

function renderNewsSitemap(items) {
  const entries = items.map((item) => `
    <url><loc>${escapeXml(item.url)}</loc><news:news>
      <news:publication><news:name>Esports ID</news:name><news:language>id</news:language></news:publication>
      <news:publication_date>${item.pubDate}</news:publication_date>
      <news:title><![CDATA[${item.title}]]></news:title>
    </news:news></url>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">${entries}</urlset>`;
}

await new Promise((resolve, reject) => {
  feedServer.once("error", reject);
  feedServer.listen(0, "127.0.0.1", resolve);
});

const address = feedServer.address();
assert.ok(address && typeof address === "object");
const baseUrl = `http://127.0.0.1:${address.port}`;

const [{ prisma, databasePath }, { fetchEnabledNewsSources }, { deliverPendingNews }, scheduler] = await Promise.all([
  import("../dist/database/client.js"),
  import("../dist/modules/news/rss-fetcher/service.js"),
  import("../dist/modules/news/discord-delivery/service.js"),
  import("../dist/modules/news/rss-fetcher/scheduler.js"),
]);
const {
  DuplicateNewsSourceNameError,
  InvalidNewsSourceIdError,
  NewsSourceNotFoundError,
  setNewsSourceChannel,
  setNewsSourceEnabled,
  renameNewsSource,
} = await import("../dist/modules/news/source/service.js");
const { newsSourceCommand } = await import("../dist/modules/news/source/command.js");
const { createNewsTestCommand, newsTestCommand } = await import("../dist/modules/news/test/command.js");
const { fetchLatestEsportsIdArticle } = await import("../dist/modules/news/test/sitemap-preview.js");
const { parseSitemapDocument } = await import("../dist/modules/news/rss-fetcher/sitemap.js");
const { decodeFeedBytes, parseRssFeed } = await import("../dist/modules/news/rss-fetcher/feed-parser.js");
const { extractArticleMetadata } = await import("../dist/modules/news/rss-fetcher/article-metadata.js");

assert.equal(path.resolve(databasePath), path.resolve(testDatabasePath), "tests must use the temporary database");

const sentMessages = [];
const sendAttempts = [];
const failingChannelIds = new Set();
const mockChannels = new Map();
function createMockChannel(id) {
  const channel = {
    id,
    name: `test-${id}`,
    type: 0,
    guild: { members: { me: {}, fetchMe: async () => ({}) } },
    permissionsFor: () => ({ has: () => true }),
    send: async (payload) => {
      sendAttempts.push({ channelId: id, embed: payload.embeds[0].toJSON() });
      if (failingChannelIds.has(id)) throw new Error("Mock send failure");
      sentMessages.push({ channelId: id, embed: payload.embeds[0].toJSON() });
      return { id: `test-message-${sentMessages.length}` };
    },
  };
  mockChannels.set(id, channel);
  return channel;
}
const mockChannel = createMockChannel("test-channel");
const mockClient = {
  channels: { fetch: async (channelId) => mockChannels.get(channelId) ?? null },
};

async function createSource(name, feedPath, channelId = mockChannel.id) {
  if (!mockChannels.has(channelId)) createMockChannel(channelId);
  return prisma.newsSource.create({
    data: {
      name,
      feedUrl: `${baseUrl}${feedPath}`,
      discordChannelId: channelId,
      channelActivatedAt: new Date(Date.now() - 1000),
      initialSyncCompletedAt: new Date(Date.now() - 2000),
    },
  });
}

async function createNewSource(name, feedPath, channelId = mockChannel.id) {
  if (!mockChannels.has(channelId)) createMockChannel(channelId);
  return prisma.newsSource.create({
    data: {
      name,
      feedUrl: `${baseUrl}${feedPath}`,
      discordChannelId: channelId,
      channelActivatedAt: new Date(Date.now() - 1000),
    },
  });
}

async function routeSource(sourceId, channelId) {
  if (channelId && !mockChannels.has(channelId)) createMockChannel(channelId);
  return setNewsSourceChannel(sourceId, channelId);
}

async function addArticle(sourceId, article) {
  return prisma.article.create({
    data: {
      sourceId,
      title: article.title,
      url: article.url,
      guid: article.guid ?? null,
      summary: article.summary ?? null,
      publishedAt: article.pubDate ? new Date(article.pubDate) : null,
      articleSources: { create: { sourceId, guid: article.guid ?? null, createdAt: new Date() } },
    },
  });
}

async function markSent(articleId, channelId = mockChannel.id) {
  return prisma.newsDelivery.create({
    data: {
      articleId,
      channelId,
      status: "SENT",
      attemptedAt: new Date(),
      deliveredAt: new Date(),
      discordMessageId: `already-sent-${articleId}`,
    },
  });
}

async function createEsportsTestSource({ enabled = false, channelId = "news-test-channel", feedUrl } = {}) {
  return prisma.newsSource.create({
    data: {
      name: "Esports ID test source",
      feedUrl: feedUrl ?? "https://www.esports.id/sitemap/mobile-legends/sitemap_news.xml",
      discordChannelId: channelId,
      enabled,
      channelActivatedAt: enabled ? new Date(Date.now() - 1000) : null,
      initialSyncCompletedAt: enabled ? new Date(Date.now() - 2000) : null,
    },
  });
}

function createNewsTestChannel({ id = "news-test-channel", guildId = "test-guild", canSend = true, send } = {}) {
  return {
    id,
    guildId,
    type: 0,
    permissionsFor: () => ({ has: () => canSend }),
    send: send ?? (async (payload) => {
      sendAttempts.push({ channelId: id, embed: payload.embeds[0].toJSON() });
      sentMessages.push({ channelId: id, embed: payload.embeds[0].toJSON() });
      return { id: `news-test-message-${sentMessages.length}` };
    }),
  };
}

function createNewsTestInteraction({ sourceId = 1, admin = true, channel = createNewsTestChannel(), guildId = "test-guild" } = {}) {
  const replies = [];
  const interaction = {
    guildId,
    guild: {
      id: guildId,
      channels: { fetch: async () => channel },
      members: { me: {}, fetchMe: async () => ({}) },
    },
    memberPermissions: { has: () => admin },
    options: { getInteger: () => sourceId },
    deferred: false,
    replied: false,
    inGuild: () => true,
    reply: async (payload) => { replies.push(payload); interaction.replied = true; return payload; },
    deferReply: async (payload) => { replies.push(payload); interaction.deferred = true; return payload; },
    editReply: async (payload) => { replies.push(payload); interaction.replied = true; return payload; },
  };
  return { interaction, replies };
}

function waitForDeliveryCycles(target, timeoutMs = 5000) {
  if (deliveryCycles >= target) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for delivery cycle ${target}`)), timeoutMs);
    cycleWaiters.push({ target, resolve: () => { clearTimeout(timeout); resolve(); } });
  });
}

let deliveryCycles = 0;
const cycleWaiters = [];
const originalConsoleLog = console.log;
console.log = (...args) => {
  originalConsoleLog(...args);
  if (typeof args[0] === "string" && args[0].startsWith("[DELIVERY] Delivery cycle completed.")) {
    deliveryCycles += 1;
    for (let index = cycleWaiters.length - 1; index >= 0; index -= 1) {
      if (cycleWaiters[index].target <= deliveryCycles) {
        cycleWaiters.splice(index, 1)[0].resolve();
      }
    }
  }
};

test("RSS and Discord delivery regression scenarios use an isolated database and mocked Discord", async (t) => {
  await t.test("RSS parser handles UTF-8, UTF-16, BOMs, and standard RSS links", async () => {
    const standardXml = renderFeed([{
      title: "UTF-8 article",
      url: "https://example.test/utf8",
      guid: "utf8-guid",
      pubDate: "Tue, 17 Nov 2026 15:00:00 Z",
    }]);
    const utf8 = await parseRssFeed(decodeFeedBytes(Buffer.from(standardXml), "application/rss+xml; charset=utf-8"));
    assert.equal(utf8.articles[0]?.url, "https://example.test/utf8");
    assert.equal(utf8.invalidArticles, 0);

    const utf8Bom = decodeFeedBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(standardXml)]), "application/rss+xml");
    assert.equal((await parseRssFeed(utf8Bom)).articles[0]?.title, "UTF-8 article");

    const minecraftXml = renderMinecraftFeed([{
      title: "Minecraft UTF-16 article",
      href: "https://www.minecraft.net/en-us/article/utf16-article",
    }]);
    const utf16 = decodeFeedBytes(encodeUtf16(minecraftXml), "application/rss+xml; charset=utf-16");
    assert.equal((await parseRssFeed(utf16)).articles[0]?.url, "https://www.minecraft.net/en-us/article/utf16-article");

    const utf16LeBom = decodeFeedBytes(encodeUtf16(minecraftXml, "le", true), "application/rss+xml; charset=utf-16");
    const utf16BeBom = decodeFeedBytes(encodeUtf16(minecraftXml, "be", true), "application/rss+xml; charset=utf-16");
    assert.equal((await parseRssFeed(utf16LeBom)).articles[0]?.title, "Minecraft UTF-16 article");
    assert.equal((await parseRssFeed(utf16BeBom)).articles[0]?.title, "Minecraft UTF-16 article");
  });

  await t.test("Atom a10:link href is the Minecraft article URL and is normalized", async () => {
    const xml = renderMinecraftFeed([
      { title: "Minecraft article", href: "https://www.minecraft.net:443/en-us/article/story#top" },
      { title: "Same article representation", href: "https://www.minecraft.net/en-us/article/story" },
    ]);
    const feed = await parseRssFeed(decodeFeedBytes(encodeUtf16(xml), "application/rss+xml; charset=utf-16"));
    assert.equal(feed.invalidArticles, 0);
    assert.equal(feed.articles[0]?.url, "https://www.minecraft.net/en-us/article/story");
    assert.equal(feed.articles[1]?.url, feed.articles[0]?.url);
  });

  await t.test("articles without a valid RSS, GUID, or Atom URL are rejected", async () => {
    const missingLink = `<?xml version="1.0"?><rss version="2.0"><channel><title>Test</title><item><title>Missing link</title></item></channel></rss>`;
    const invalidLink = `<?xml version="1.0"?><rss version="2.0" xmlns:a10="http://www.w3.org/2005/Atom"><channel><title>Test</title><item><title>Invalid link</title><a10:link href="javascript:alert(1)" /></item></channel></rss>`;
    assert.deepEqual(await parseRssFeed(missingLink), { articles: [], invalidArticles: 1 });
    assert.deepEqual(await parseRssFeed(invalidLink), { articles: [], invalidArticles: 1 });
  });

  await t.test("Minecraft UTF-16 Atom fixture stores one canonical article with transparent User-Agent", async () => {
    const source = await createNewSource("Minecraft RSS fixture", "/minecraft-utf16.xml", "minecraft-fixture-channel");
    const canonicalUrl = "https://www.minecraft.net/en-us/article/fixture-story";
    const xml = renderMinecraftFeed([
      { title: "Minecraft fixture story", href: "https://www.minecraft.net:443/en-us/article/fixture-story#news" },
      { title: "Same Minecraft story", href: canonicalUrl },
    ]);
    rawFeeds.set("/minecraft-utf16.xml", {
      body: encodeUtf16(xml),
      contentType: "application/rss+xml; charset=utf-16",
    });

    await fetchEnabledNewsSources();

    const article = await prisma.article.findUniqueOrThrow({ where: { url: canonicalUrl } });
    assert.equal(article.title, "Minecraft fixture story");
    assert.equal(await prisma.article.count({ where: { url: canonicalUrl } }), 1);
    assert.equal(await prisma.articleSource.count({ where: { articleId: article.id, sourceId: source.id } }), 1);
    assert.equal(requestUserAgents.get("/minecraft-utf16.xml"), "FORAGAME/1.0");
  });

  await t.test("Minecraft request timeout can be retried without completing its baseline", async () => {
    const source = await createNewSource("Minecraft retry fixture", "/minecraft-retry.xml", "minecraft-retry-channel");
    const articleUrl = "https://www.minecraft.net/en-us/article/retried-story";
    rawFeeds.set("/minecraft-retry.xml", {
      body: encodeUtf16(renderMinecraftFeed([{ title: "Retried Minecraft story", href: articleUrl }])),
      contentType: "application/rss+xml; charset=utf-16",
    });
    let attempts = 0;
    const request = async (input, init) => {
      if (String(input) === source.feedUrl && attempts++ === 0) {
        throw new DOMException("Simulated request timeout", "TimeoutError");
      }
      return fetch(input, init);
    };

    await fetchEnabledNewsSources({ request });
    assert.equal((await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).initialSyncCompletedAt, null);
    assert.equal(await prisma.article.count({ where: { url: articleUrl } }), 0);

    await fetchEnabledNewsSources({ request });
    assert.ok((await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).initialSyncCompletedAt);
    assert.equal(await prisma.article.count({ where: { url: articleUrl } }), 1);
    assert.equal(attempts, 2);
  });

  await t.test("standard Roblox and Mobile Legends RSS feeds remain compatible", async () => {
    const cases = [
      { name: "Roblox", path: "/roblox-standard.xml", channel: "roblox-standard-channel", url: "https://example.test/roblox/standard" },
      { name: "Mobile Legend: Bang Bang", path: "/mlbb-standard.xml", channel: "mlbb-standard-channel", url: "https://example.test/mlbb/standard" },
    ];
    for (const item of cases) {
      const source = await createNewSource(item.name, item.path, item.channel);
      feeds.set(item.path, [{ title: `${item.name} standard RSS`, url: item.url, guid: `${item.name}-standard-guid` }]);
      await fetchEnabledNewsSources();
      assert.equal(await prisma.article.count({ where: { url: item.url } }), 1);
      assert.equal(await prisma.articleSource.count({ where: { sourceId: source.id } }), 1);
    }
  });

  await t.test("duplicate URL is not stored again and SENT article is not resent", async () => {
    const item = {
      title: "Previously delivered article",
      url: "https://example.test/news/already-sent",
      guid: "already-sent-guid",
      summary: "Existing record",
      pubDate: "Sun, 23 Nov 2026 00:00:00 GMT",
    };
    const source = await createSource("Duplicate prevention", "/duplicate.xml");
    feeds.set("/duplicate.xml", [item]);
    const article = await addArticle(source.id, item);
    await markSent(article.id);

    await fetchEnabledNewsSources();
    await deliverPendingNews(mockClient);

    assert.equal(await prisma.article.count({ where: { sourceId: source.id } }), 1);
    assert.equal(await prisma.newsDelivery.count({ where: { articleId: article.id, status: "SENT" } }), 1);
      assert.equal(sentMessages.length, 0);
  });

  await t.test("no new articles sends nothing and scheduler runs on its configured interval", async () => {
    const item = {
      title: "No-change article",
      url: "https://example.test/news/no-change",
      guid: "no-change-guid",
      pubDate: "Sun, 23 Nov 2026 00:01:00 GMT",
    };
    const source = await createSource("No new articles", "/no-change.xml");
    feeds.set("/no-change.xml", [item]);
    const article = await addArticle(source.id, item);
    await markSent(article.id);

    let intervalCallback;
    let intervalDelay;
    let intervalCleared = false;
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    globalThis.setInterval = (callback, delay) => {
      intervalCallback = callback;
      intervalDelay = delay;
      return { testInterval: true };
    };
    globalThis.clearInterval = () => { intervalCleared = true; };

    try {
      const firstCycle = deliveryCycles + 1;
      scheduler.startRssFetcherScheduler(mockClient);
      await waitForDeliveryCycles(firstCycle);
      await nextImmediate();

      assert.equal(intervalDelay, 15 * 60 * 1000);
      assert.equal(typeof intervalCallback, "function");
      assert.equal(intervalCleared, false);
      assert.equal(requestCounts.get("/no-change.xml"), 1);
      assert.equal(sentMessages.length, 0);

      const nextCycle = deliveryCycles + 1;
      intervalCallback();
      await waitForDeliveryCycles(nextCycle);

      assert.equal(requestCounts.get("/no-change.xml"), 2);
      assert.equal(await prisma.article.count({ where: { sourceId: source.id } }), 1);
      assert.equal(await prisma.newsDelivery.count({ where: { articleId: article.id, status: "SENT" } }), 1);
    assert.equal(sentMessages.length, 0);
    } finally {
      await scheduler.stopRssFetcherScheduler();
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }

    assert.equal(intervalCleared, true);
  });

  await t.test("new article is stored and delivered once across consecutive cycles", async () => {
    const item = {
      title: "New article for delivery",
      url: "https://example.test/news/new-article",
      guid: "new-article-guid",
      summary: "A short test summary",
      pubDate: "Sun, 23 Nov 2026 00:02:00 GMT",
    };
    const source = await createSource("New article delivery", "/new-article.xml");
    feeds.set("/new-article.xml", [item]);
    const sentBefore = sentMessages.length;

    await fetchEnabledNewsSources();
    assert.equal(await prisma.article.count({ where: { sourceId: source.id } }), 1);
    await deliverPendingNews(mockClient);

    assert.equal(sentMessages.length, sentBefore + 1);
    assert.equal(sentMessages.at(-1).embed.title, item.title);
    assert.equal(sentMessages.at(-1).embed.url, item.url);

    const article = await prisma.article.findUniqueOrThrow({ where: { url: item.url } });
    const delivery = await prisma.newsDelivery.findUniqueOrThrow({
      where: { articleId_channelId: { articleId: article.id, channelId: mockChannel.id } },
    });
    assert.equal(delivery.status, "SENT");
    assert.equal(delivery.discordMessageId, `test-message-${sentBefore + 1}`);

    await fetchEnabledNewsSources();
    await deliverPendingNews(mockClient);
    assert.equal(await prisma.article.count({ where: { sourceId: source.id } }), 1);
    assert.equal(sentMessages.length, sentBefore + 1);
  });

  await t.test("same article found by two sources routes to both distinct channels once", async () => {
    const itemA = {
      title: "Shared article, channel A",
      url: "https://example.test/news/shared-different-channels",
      guid: "source-a-guid",
      summary: "Found in two feeds",
    };
    const itemB = { ...itemA, title: "Shared article, channel B", guid: "source-b-guid" };
    const sourceA = await createSource("Shared source A", "/shared-a.xml", "channel-a");
    const sourceB = await createSource("Shared source B", "/shared-b.xml", "channel-b");
    feeds.set("/shared-a.xml", [itemA]);
    feeds.set("/shared-b.xml", [itemB]);
    const sentBefore = sentMessages.length;

    await fetchEnabledNewsSources();
    const article = await prisma.article.findUniqueOrThrow({ where: { url: itemA.url } });
    assert.equal(await prisma.article.count({ where: { url: itemA.url } }), 1);
    assert.deepEqual(
      (await prisma.articleSource.findMany({ where: { articleId: article.id }, orderBy: { sourceId: "asc" } }))
        .map((link) => link.sourceId),
      [sourceA.id, sourceB.id],
    );

    await deliverPendingNews(mockClient);
    assert.equal(sentMessages.length, sentBefore + 2);
    assert.deepEqual(sentMessages.slice(sentBefore).map((entry) => entry.channelId).sort(), ["channel-a", "channel-b"]);

    await fetchEnabledNewsSources();
    await deliverPendingNews(mockClient);
    assert.equal(await prisma.article.count({ where: { url: itemA.url } }), 1);
    assert.equal(sentMessages.length, sentBefore + 2);
  });

  await t.test("same article and shared channel are attempted only once per cycle, even on failure", async () => {
    const item = {
      title: "Shared article, same channel",
      url: "https://example.test/news/shared-same-channel",
      guid: "same-channel-a-guid",
    };
    const sourceA = await createSource("Same channel A", "/same-channel-a.xml", "shared-channel");
    const sourceB = await createSource("Same channel B", "/same-channel-b.xml", "shared-channel");
    feeds.set("/same-channel-a.xml", [item]);
    feeds.set("/same-channel-b.xml", [{ ...item, guid: "same-channel-b-guid" }]);

    await fetchEnabledNewsSources();
    const article = await prisma.article.findUniqueOrThrow({ where: { url: item.url } });
    assert.equal(await prisma.article.count({ where: { url: item.url } }), 1);
    assert.equal(await prisma.articleSource.count({ where: { articleId: article.id } }), 2);

    const attemptsBeforeFailure = sendAttempts.length;
    failingChannelIds.add("shared-channel");
    try {
      await deliverPendingNews(mockClient);
    } finally {
      failingChannelIds.delete("shared-channel");
    }

    const failedCycleAttempts = sendAttempts.slice(attemptsBeforeFailure)
      .filter((attempt) => attempt.channelId === "shared-channel" && attempt.embed.url === item.url);
    assert.equal(failedCycleAttempts.length, 1);
    const failedDelivery = await prisma.newsDelivery.findUniqueOrThrow({
      where: { articleId_channelId: { articleId: article.id, channelId: "shared-channel" } },
    });
    assert.equal(failedDelivery.status, "FAILED");

    const sendsBeforeRetry = sentMessages.length;
    await deliverPendingNews(mockClient);
    assert.equal(sentMessages.length, sendsBeforeRetry + 1);
    assert.equal(await prisma.newsDelivery.count({
      where: { articleId: article.id, channelId: "shared-channel", status: "SENT" },
    }), 1);
    assert.equal(sourceA.id < sourceB.id, true);
  });

  await t.test("GUID collision within one source does not attach a different URL to the wrong article", async () => {
    const source = await createSource("GUID conflict source", "/guid-conflict.xml");
    const owner = {
      title: "GUID owner article",
      url: "https://example.test/news/guid-owner",
      guid: "guid-owned-by-first-article",
    };
    feeds.set("/guid-conflict.xml", [owner, {
      title: "Different article with conflicting GUID",
      url: "https://example.test/news/wrong-guid-link",
      guid: owner.guid,
    }]);

    await fetchEnabledNewsSources();

    const savedOwner = await prisma.article.findUniqueOrThrow({ where: { url: owner.url } });
    assert.equal(await prisma.article.findUnique({ where: { url: "https://example.test/news/wrong-guid-link" } }), null);
    assert.equal(await prisma.articleSource.count({ where: { articleId: savedOwner.id, sourceId: source.id } }), 1);
    assert.equal(await prisma.article.count({ where: { sourceId: source.id } }), 1);
  });

  await t.test("one failing RSS source does not stop other sources", async () => {
    const failedSource = await createSource("Unavailable source", "/unavailable.xml");
    const healthySource = await createSource("Healthy source", "/healthy-after-error.xml");
    const item = {
      title: "Article from healthy source",
      url: "https://example.test/news/healthy-after-error",
      guid: "healthy-after-error-guid",
    };
    feeds.set("/healthy-after-error.xml", [item]);
    failingFeedPaths.add("/unavailable.xml");

    try {
      await fetchEnabledNewsSources();
    } finally {
      failingFeedPaths.delete("/unavailable.xml");
    }

    assert.equal(await prisma.article.findUnique({ where: { url: item.url } }).then(Boolean), true);
    assert.equal(await prisma.articleSource.count({ where: { sourceId: healthySource.id } }), 1);
    assert.equal(await prisma.article.count({ where: { sourceId: failedSource.id } }), 0);
  });

  await t.test("rename changes only the source display name", async () => {
    const source = await createSource("Google News MLBB", "/rename-source.xml", "rename-channel");
    await prisma.newsSource.update({ where: { id: source.id }, data: { enabled: false } });
    const item = {
      title: "Article remains attached after rename",
      url: "https://example.test/news/rename-preserves-relations",
      guid: "rename-preserves-relations-guid",
    };
    const article = await addArticle(source.id, item);
    await markSent(article.id, "rename-channel");
    const articleBefore = await prisma.article.findUniqueOrThrow({
      where: { id: article.id },
      include: { articleSources: true, deliveries: true },
    });
    const sourceBefore = await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } });

    const renamed = await renameNewsSource(source.id, "  MLBB News  ");

    assert.equal(renamed.name, "MLBB News");
    assert.equal(renamed.feedUrl, sourceBefore.feedUrl);
    assert.equal(renamed.discordChannelId, sourceBefore.discordChannelId);
    assert.equal(renamed.enabled, sourceBefore.enabled);
    assert.equal(renamed.createdAt.getTime(), sourceBefore.createdAt.getTime());
    const articleAfter = await prisma.article.findUniqueOrThrow({
      where: { id: article.id },
      include: { articleSources: true, deliveries: true },
    });
    assert.deepEqual(articleAfter, articleBefore);
  });

  await t.test("rename reports a missing source", async () => {
    await assert.rejects(
      renameNewsSource(2147483647, "Missing source name"),
      NewsSourceNotFoundError,
    );
    await assert.rejects(
      renameNewsSource(0, "Invalid source ID"),
      InvalidNewsSourceIdError,
    );
  });

  await t.test("rename rejects a name already used by another source", async () => {
    const source = await createSource("Source to keep", "/rename-duplicate-target.xml");
    const otherSource = await createSource("Name already used", "/rename-duplicate-existing.xml");

    await assert.rejects(
      renameNewsSource(source.id, otherSource.name),
      DuplicateNewsSourceNameError,
    );
    const unchanged = await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } });
    assert.equal(unchanged.name, "Source to keep");
    assert.equal(unchanged.feedUrl, source.feedUrl);
  });

  await t.test("news-source command declares the required rename options", () => {
    const rename = newsSourceCommand.data.toJSON().options?.find((option) => option.name === "rename");
    assert.ok(rename);
    assert.deepEqual(
      rename.options?.map((option) => ({ name: option.name, required: option.required })),
      [
        { name: "source-id", required: true },
        { name: "new-name", required: true },
      ],
    );
  });

  await t.test("sitemap parser reads category sitemap index and Mobile Legends article entries", async () => {
    const index = await parseSitemapDocument(`<?xml version="1.0"?><sitemapindex>
      <sitemap><loc>https://www.esports.id/sitemap/mobile-legends/sitemap_news.xml</loc></sitemap>
      <sitemap><loc>https://www.esports.id/sitemap/mobile-legends/sitemap_image.xml</loc></sitemap>
    </sitemapindex>`);
    assert.equal(index.kind, "index");
    if (index.kind !== "index") return;
    assert.deepEqual(index.newsSitemapUrls, ["https://www.esports.id/sitemap/mobile-legends/sitemap_news.xml"]);

    const news = await parseSitemapDocument(renderNewsSitemap([{
      title: "M8 Mobile Legends article",
      url: "https://www.esports.id/read/m8-article-1",
      pubDate: "2026-11-21T13:20:16+00:00",
    }]));
    assert.equal(news.kind, "news");
    if (news.kind !== "news") return;
    assert.equal(news.articles.length, 1);
    assert.equal(news.articles[0].title, "M8 Mobile Legends article");
    assert.equal(news.articles[0].url, "https://www.esports.id/read/m8-article-1");
    assert.equal(news.articles[0].publishedAt?.toISOString(), "2026-11-21T13:20:16.000Z");
  });

  await t.test("metadata parser extracts Open Graph, canonical, publisher, and author fields", () => {
    const metadata = extractArticleMetadata(`
      <html><head>
        <meta content="A factual description from the publisher." name="description">
        <meta content="M8 News | Esports ID" property="og:title">
        <meta property="og:description" content="A factual description from the publisher.">
        <meta property="og:site_name" content="Esports ID">
        <meta content="/media/m8.jpg" property="og:image">
        <meta name="author" content="Reporter One">
        <link href="/read/m8-news" rel="canonical">
      </head></html>`,
    "https://www.esports.id/read/m8-news", "www.esports.id");

    assert.equal(metadata.ogTitle, "M8 News | Esports ID");
    assert.equal(metadata.ogDescription, "A factual description from the publisher.");
    assert.equal(metadata.ogImage, "https://www.esports.id/media/m8.jpg");
    assert.equal(metadata.siteName, "Esports ID");
    assert.equal(metadata.canonicalUrl, "https://www.esports.id/read/m8-news");
    assert.equal(metadata.authorName, "Reporter One");
  });

  await t.test("sitemap articles are stored once with publisher metadata and delivered with the real image", async () => {
    const source = await createSource("Esports ID MLBB", "/esports-news-sitemap.xml", "esports-channel");
    const articleUrl = `${baseUrl}/article/esports-m8`;
    const canonicalUrl = `${baseUrl}/article/esports-m8-canonical`;
    sitemapFeeds.set("/esports-news-sitemap.xml", renderNewsSitemap([{
      title: "Sitemap M8 headline",
      url: articleUrl,
      pubDate: "2026-11-21T13:20:16+00:00",
    }]));
    articlePages.set("/article/esports-m8", `<!doctype html><html><head>
      <meta property="og:title" content="M8 Headline | Esports ID">
      <meta property="og:description" content="Publisher-provided M8 description with verified details.">
      <meta property="og:site_name" content="Esports ID">
      <meta property="og:image" content="/media/m8-real-image.jpg">
      <meta name="author" content="Esports Reporter">
      <link rel="canonical" href="${canonicalUrl}">
    </head></html>`);

    await fetchEnabledNewsSources();
    const article = await prisma.article.findUniqueOrThrow({ where: { url: articleUrl } });
    assert.equal(article.title, "M8 Headline");
    assert.equal(article.publisherUrl, canonicalUrl);
    assert.equal(article.publisherName, "Esports ID");
    assert.equal(article.imageUrl, `${baseUrl}/media/m8-real-image.jpg`);
    assert.equal(article.authorName, "Esports Reporter");
    assert.equal(article.summary, "Publisher-provided M8 description with verified details.");
    assert.equal(article.publishedAt?.toISOString(), "2026-11-21T13:20:16.000Z");

    const sentBefore = sentMessages.length;
    await deliverPendingNews(mockClient);
    const sent = sentMessages.slice(sentBefore).find((entry) => entry.channelId === "esports-channel");
    assert.ok(sent);
    assert.equal(sent.embed.url, canonicalUrl);
    assert.equal(sent.embed.author.name, "Esports ID");
    assert.equal(sent.embed.image.url, `${baseUrl}/media/m8-real-image.jpg`);
    assert.equal(sent.embed.description, "Publisher-provided M8 description with verified details.");

    const metadataRequestsBefore = requestCounts.get("/article/esports-m8") ?? 0;
    await fetchEnabledNewsSources();
    assert.equal(await prisma.article.count({ where: { url: articleUrl } }), 1);
    assert.equal(requestCounts.get("/article/esports-m8"), metadataRequestsBefore);
  });

  await t.test("missing or failed metadata and image do not block article storage or delivery", async () => {
    const source = await createSource("Esports ID metadata fallback", "/esports-metadata-fallback.xml", "metadata-fallback-channel");
    const missingUrl = `${baseUrl}/article/no-metadata`;
    const failedUrl = `${baseUrl}/article/metadata-error`;
    sitemapFeeds.set("/esports-metadata-fallback.xml", renderNewsSitemap([
      { title: "Article without metadata", url: missingUrl, pubDate: "2026-11-20T10:00:00Z" },
      { title: "Article with metadata request failure", url: failedUrl, pubDate: "2026-11-20T09:00:00Z" },
    ]));
    articlePages.set("/article/no-metadata", "<!doctype html><html><head><title>No OG metadata</title></head><body></body></html>");
    failingArticlePaths.add("/article/metadata-error");

    try {
      await fetchEnabledNewsSources();
    } finally {
      failingArticlePaths.delete("/article/metadata-error");
    }

    const missing = await prisma.article.findUniqueOrThrow({ where: { url: missingUrl } });
    const failed = await prisma.article.findUniqueOrThrow({ where: { url: failedUrl } });
    assert.equal(missing.imageUrl, null);
    assert.equal(missing.summary, null);
    assert.equal(failed.imageUrl, null);
    assert.equal(failed.summary, null);

    const sentBefore = sentMessages.length;
    await deliverPendingNews(mockClient);
    const fallbackMessages = sentMessages.slice(sentBefore)
      .filter((entry) => entry.channelId === "metadata-fallback-channel");
    assert.equal(fallbackMessages.length, 2);
    assert.ok(fallbackMessages.every((entry) => !entry.embed.image));
    assert.deepEqual(new Set(fallbackMessages.map((entry) => entry.embed.url)), new Set([missingUrl, failedUrl]));
  });

  await t.test("news-test safely previews the latest Esports ID sitemap article without delivery writes", async (t) => {
    const article = {
      title: "M8 Final latest headline",
      url: "https://www.esports.id/read/m8-final-latest",
      publishedAt: new Date("2026-11-22T12:00:00Z"),
    };
    const metadata = {
      ogTitle: "M8 Final latest headline | Esports ID",
      ogDescription: "Publisher-supplied details about the M8 final and its result.",
      ogImage: "https://cdn.esports.id/images/m8-final.jpg",
      siteName: "Esports ID",
      canonicalUrl: "https://www.esports.id/read/m8-final-latest",
      authorName: "Reporter Test",
    };
    const metadataFetcher = async () => metadata;
    const source = await createEsportsTestSource({ enabled: true });
    const persistedArticle = await addArticle(source.id, {
      title: article.title,
      url: article.url,
      guid: "news-test-existing-guid",
    });
    await markSent(persistedArticle.id, source.discordChannelId);
    const articleBefore = await prisma.article.findUniqueOrThrow({ where: { id: persistedArticle.id } });
    const deliveriesBefore = await prisma.newsDelivery.findMany({ where: { articleId: persistedArticle.id } });
    const totalDeliveriesBefore = await prisma.newsDelivery.count();
    const channel = createNewsTestChannel();
    const { interaction, replies } = createNewsTestInteraction({ sourceId: source.id, channel });
    const testCommand = createNewsTestCommand({
      fetchLatestArticle: async () => article,
      fetchMetadata: metadataFetcher,
    });
    const sendsBefore = sendAttempts.length;

    await testCommand.execute(interaction);

    const previewAttempts = sendAttempts.slice(sendsBefore);
    assert.equal(previewAttempts.length, 1, "exactly one preview send is attempted");
    assert.equal(previewAttempts[0].channelId, source.discordChannelId);
    assert.equal(previewAttempts[0].embed.title, article.title);
    assert.equal(previewAttempts[0].embed.url, metadata.canonicalUrl);
    assert.equal(previewAttempts[0].embed.description, metadata.ogDescription);
    assert.equal(previewAttempts[0].embed.author.name, metadata.siteName);
    assert.equal(previewAttempts[0].embed.image.url, metadata.ogImage);
    assert.equal(previewAttempts[0].embed.footer.text, "Penulis: Reporter Test");
    assert.equal(previewAttempts[0].embed.timestamp, article.publishedAt.toISOString());
    assert.match(replies.at(-1).content, /Preview sent/);
    assert.equal(await prisma.newsDelivery.count(), totalDeliveriesBefore);
    assert.deepEqual(await prisma.newsDelivery.findMany({ where: { articleId: persistedArticle.id } }), deliveriesBefore);
    assert.deepEqual(await prisma.article.findUniqueOrThrow({ where: { id: persistedArticle.id } }), articleBefore);

    await t.test("non-administrator is rejected before source lookup or send", async () => {
      const { interaction: denied, replies: deniedReplies } = createNewsTestInteraction({ sourceId: source.id, admin: false, channel });
      const before = sendAttempts.length;
      await testCommand.execute(denied);
      assert.equal(sendAttempts.length, before);
      assert.match(deniedReplies.at(-1).content, /administrators/i);
    });

    await t.test("missing, disabled, and unsupported sources are rejected", async () => {
      const beforeSend = sendAttempts.length;
      const missing = createNewsTestInteraction({ sourceId: 2147483647, channel });
      await testCommand.execute(missing.interaction);
      assert.match(missing.replies.at(-1).content, /No news source/i);

      const disabled = await createEsportsTestSource({ enabled: false, feedUrl: "https://www.esports.id/sitemap/mobile-legends/sitemap_news.xml?disabled=1" });
      const disabledWithoutQuery = await prisma.newsSource.update({
        where: { id: disabled.id },
        data: { feedUrl: "https://www.esports.id/sitemap.xml" },
      });
      const disabledInteraction = createNewsTestInteraction({ sourceId: disabledWithoutQuery.id, channel });
      await testCommand.execute(disabledInteraction.interaction);
      assert.match(disabledInteraction.replies.at(-1).content, /disabled/i);

      const unsupported = await createEsportsTestSource({ enabled: true, feedUrl: "https://example.test/sitemap.xml" });
      const unsupportedInteraction = createNewsTestInteraction({ sourceId: unsupported.id, channel });
      await testCommand.execute(unsupportedInteraction.interaction);
      assert.match(unsupportedInteraction.replies.at(-1).content, /supports only/i);
      assert.equal(sendAttempts.length, beforeSend);
      await prisma.newsSource.update({ where: { id: unsupported.id }, data: { enabled: false } });
    });

    await t.test("empty sitemap and metadata failure still produce safe outcomes", async () => {
      const emptyCommand = createNewsTestCommand({ fetchLatestArticle: async () => null });
      const empty = createNewsTestInteraction({ sourceId: source.id, channel });
      const before = sendAttempts.length;
      await emptyCommand.execute(empty.interaction);
      assert.match(empty.replies.at(-1).content, /no eligible/i);
      assert.equal(sendAttempts.length, before);

      const metadataFailureCommand = createNewsTestCommand({
        fetchLatestArticle: async () => article,
        fetchMetadata: async () => { throw new Error("private metadata failure details"); },
      });
      const metadataFailure = createNewsTestInteraction({ sourceId: source.id, channel });
      await metadataFailureCommand.execute(metadataFailure.interaction);
      const embed = sendAttempts.at(-1).embed;
      assert.equal(embed.title, article.title);
      assert.equal(embed.url, article.url);
      assert.equal(embed.image, undefined);
      assert.equal(embed.description, undefined);
      assert.match(metadataFailure.replies.at(-1).content, /Preview sent/);
      assert.equal(await prisma.newsDelivery.count(), totalDeliveriesBefore);
    });

    await t.test("channel guild and bot permissions are validated", async () => {
      const wrongGuild = createNewsTestInteraction({
        sourceId: source.id,
        channel: createNewsTestChannel({ guildId: "another-guild" }),
      });
      await testCommand.execute(wrongGuild.interaction);
      assert.match(wrongGuild.replies.at(-1).content, /not a text channel/i);

      const noPermissions = createNewsTestInteraction({
        sourceId: source.id,
        channel: createNewsTestChannel({ canSend: false }),
      });
      await testCommand.execute(noPermissions.interaction);
      assert.match(noPermissions.replies.at(-1).content, /permissions/i);
    });

    await t.test("Discord API failure is reported without leaking error details", async () => {
      const failing = createNewsTestInteraction({
        sourceId: source.id,
        channel: createNewsTestChannel({ send: async () => { throw new Error("secret-like internal detail"); } }),
      });
      const beforeDeliveries = await prisma.newsDelivery.findMany({ where: { articleId: persistedArticle.id } });
      await testCommand.execute(failing.interaction);
      assert.match(failing.replies.at(-1).content, /could not send/i);
      assert.doesNotMatch(failing.replies.at(-1).content, /secret-like/);
      assert.deepEqual(await prisma.newsDelivery.findMany({ where: { articleId: persistedArticle.id } }), beforeDeliveries);
    });
    await prisma.newsSource.update({ where: { id: source.id }, data: { enabled: false } });
  });

  await t.test("news-test sitemap reader selects the newest matching article and never fetches image sitemap", async () => {
    const calls = [];
    const deliveriesBefore = await prisma.newsDelivery.count();
    const xmlByUrl = new Map([
      ["https://www.esports.id/sitemap.xml", `<?xml version="1.0"?><sitemapindex>
        <sitemap><loc>https://www.esports.id/sitemap/mobile-legends/sitemap_news.xml</loc></sitemap>
        <sitemap><loc>https://www.esports.id/sitemap/mobile-legends/sitemap_image.xml</loc></sitemap>
      </sitemapindex>`],
      ["https://www.esports.id/sitemap/mobile-legends/sitemap_news.xml", renderNewsSitemap([
        { title: "Older story", url: "https://www.esports.id/read/older", pubDate: "2026-11-20T00:00:00Z" },
        { title: "Newest story", url: "https://www.esports.id/read/newest", pubDate: "2026-11-22T00:00:00Z" },
      ])],
    ]);
    const request = async (url) => {
      const target = String(url);
      calls.push(target);
      const body = xmlByUrl.get(target);
      return new Response(body ?? "not found", {
        status: body ? 200 : 404,
        headers: { "content-type": "application/xml" },
      });
    };

    const selected = await fetchLatestEsportsIdArticle("https://www.esports.id/sitemap.xml", request);
    assert.equal(selected.title, "Newest story");
    assert.deepEqual(calls, [
      "https://www.esports.id/sitemap.xml",
      "https://www.esports.id/sitemap/mobile-legends/sitemap_news.xml",
    ]);
    assert.equal(await prisma.newsDelivery.count(), deliveriesBefore);
  });

  await t.test("news-test command is registered with a required source-id option", async () => {
    assert.equal(newsTestCommand.data.name, "news-test");
    const registered = (await import("../dist/core/commands/registry.js")).commands;
    assert.ok(registered.some((command) => command.data.name === "news-test"));
    const option = newsTestCommand.data.toJSON().options?.[0];
    assert.equal(option.name, "source-id");
    assert.equal(option.required, true);
  });

  await t.test("channel baseline suppresses old backlog, survives restart, and allows later articles", async () => {
    const items = Array.from({ length: 20 }, (_, index) => ({
      title: "Baseline history " + (index + 1),
      url: "https://example.test/channel-baseline/history-" + (index + 1),
      guid: "baseline-history-" + (index + 1),
      pubDate: new Date(Date.now() - (20 - index) * 60_000).toUTCString(),
    }));
    const source = await createSource("Channel baseline 20", "/baseline-twenty.xml", "baseline-old");
    feeds.set("/baseline-twenty.xml", items);
    await fetchEnabledNewsSources();
    await deliverPendingNews(mockClient);
    assert.equal(await prisma.articleSource.count({ where: { sourceId: source.id } }), 20);

    await routeSource(source.id, "baseline-new");
    const activated = await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } });
    const sentBefore = sendAttempts.length;
    await fetchEnabledNewsSources();
    await deliverPendingNews(mockClient);
    assert.equal(sendAttempts.slice(sentBefore).filter((entry) => entry.channelId === "baseline-new").length, 0);

    const unchangedBaseline = (await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).channelActivatedAt;
    await routeSource(source.id, "baseline-new");
    assert.equal((await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).channelActivatedAt.getTime(), unchangedBaseline.getTime());

    await prisma.$disconnect();
    await prisma.$connect();
    assert.equal((await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).channelActivatedAt.getTime(), activated.channelActivatedAt.getTime());

    const fresh = {
      title: "Post activation article",
      url: "https://example.test/channel-baseline/fresh",
      guid: "baseline-fresh",
      pubDate: new Date(Date.now() + 60_000).toUTCString(),
    };
    feeds.set("/baseline-twenty.xml", [fresh, ...items]);
    const afterFreshStart = sendAttempts.length;
    await fetchEnabledNewsSources();
    const freshArticle = await prisma.article.findUniqueOrThrow({ where: { url: fresh.url } });
    const link = await prisma.articleSource.findUniqueOrThrow({
      where: { articleId_sourceId: { articleId: freshArticle.id, sourceId: source.id } },
    });
    assert.ok(link.createdAt >= activated.channelActivatedAt);
    await deliverPendingNews(mockClient);
    assert.deepEqual(
      sendAttempts.slice(afterFreshStart).filter((entry) => entry.channelId === "baseline-new").map((entry) => entry.embed.url),
      [fresh.url],
    );
  });

  await t.test("channel rotations, remove and re-enable each create a fresh baseline", async () => {
    const source = await createSource("Channel rotations", "/channel-rotations.xml", "rotation-a");
    const a = { title: "A", url: "https://example.test/rotation/a", guid: "rot-a", pubDate: new Date().toUTCString() };
    feeds.set("/channel-rotations.xml", [a]);
    await fetchEnabledNewsSources();

    await routeSource(source.id, "rotation-b");
    const b = { title: "B", url: "https://example.test/rotation/b", guid: "rot-b", pubDate: new Date(Date.now() + 60_000).toUTCString() };
    feeds.set("/channel-rotations.xml", [b, a]);
    await fetchEnabledNewsSources();
    let before = sendAttempts.length;
    await deliverPendingNews(mockClient);
    assert.deepEqual(sendAttempts.slice(before).filter((entry) => entry.channelId === "rotation-b").map((entry) => entry.embed.url), [b.url]);

    await routeSource(source.id, "rotation-c");
    const c = { title: "C", url: "https://example.test/rotation/c", guid: "rot-c", pubDate: new Date(Date.now() + 120_000).toUTCString() };
    feeds.set("/channel-rotations.xml", [c, b, a]);
    await fetchEnabledNewsSources();
    before = sendAttempts.length;
    await deliverPendingNews(mockClient);
    assert.deepEqual(sendAttempts.slice(before).filter((entry) => entry.channelId === "rotation-c").map((entry) => entry.embed.url), [c.url]);

    await setNewsSourceChannel(source.id, null);
    const activationBeforeRemove = (await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).channelActivatedAt;
    assert.ok(activationBeforeRemove);
    await routeSource(source.id, "rotation-d");
    const activationAfterRestore = (await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).channelActivatedAt;
    assert.ok(activationAfterRestore > activationBeforeRemove);
    const activationBeforeEnable = (await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).channelActivatedAt;
    await setNewsSourceEnabled(source.id, false);
    await setNewsSourceEnabled(source.id, true);
    const activationAfterEnable = (await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).channelActivatedAt;
    assert.ok(activationAfterEnable > activationBeforeEnable);
    before = sendAttempts.length;
    await deliverPendingNews(mockClient);
    assert.equal(sendAttempts.slice(before).filter((entry) => entry.channelId === "rotation-d").length, 0);

    const d = { title: "D after enable", url: "https://example.test/rotation/d", guid: "rot-d", pubDate: new Date(Date.now() + 180_000).toUTCString() };
    feeds.set("/channel-rotations.xml", [d, c, b, a]);
    await fetchEnabledNewsSources();
    before = sendAttempts.length;
    await deliverPendingNews(mockClient);
    assert.deepEqual(sendAttempts.slice(before).filter((entry) => entry.channelId === "rotation-d").map((entry) => entry.embed.url), [d.url]);
    const sameActivation = activationAfterEnable.getTime();
    await setNewsSourceEnabled(source.id, true);
    assert.equal((await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).channelActivatedAt.getTime(), sameActivation);
  });

  await t.test("baseline filters old FAILED/PENDING records but keeps retrying eligible FAILED/PENDING records", async () => {
    const source = await createSource("Baseline retry", "/baseline-retry.xml", "retry-before");
    const oldFailed = await addArticle(source.id, { title: "Old failed", url: "https://example.test/retry/old-failed", guid: "old-failed" });
    const oldPending = await addArticle(source.id, { title: "Old pending", url: "https://example.test/retry/old-pending", guid: "old-pending" });
    await routeSource(source.id, "retry-after");
    const activation = (await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).channelActivatedAt;
    await prisma.articleSource.updateMany({
      where: { sourceId: source.id, articleId: { in: [oldFailed.id, oldPending.id] } },
      data: { createdAt: new Date(activation.getTime() - 1000) },
    });
    const oldFailedDelivery = await prisma.newsDelivery.create({ data: { articleId: oldFailed.id, channelId: "retry-after", status: "FAILED" } });
    const oldPendingDelivery = await prisma.newsDelivery.create({ data: { articleId: oldPending.id, channelId: "retry-after", status: "PENDING" } });

    const freshItems = [
      { title: "Retry FAILED", url: "https://example.test/retry/new-failed", guid: "new-failed", pubDate: new Date(Date.now() + 120_000).toUTCString() },
      { title: "Retry PENDING", url: "https://example.test/retry/new-pending", guid: "new-pending", pubDate: new Date(Date.now() + 60_000).toUTCString() },
    ];
    feeds.set("/baseline-retry.xml", freshItems);
    await fetchEnabledNewsSources();
    const freshFailed = await prisma.article.findUniqueOrThrow({ where: { url: freshItems[0].url } });
    const freshPending = await prisma.article.findUniqueOrThrow({ where: { url: freshItems[1].url } });
    await prisma.newsDelivery.create({ data: { articleId: freshFailed.id, channelId: "retry-after", status: "FAILED" } });
    await prisma.newsDelivery.create({ data: { articleId: freshPending.id, channelId: "retry-after", status: "PENDING" } });
    const before = sendAttempts.length;
    await deliverPendingNews(mockClient);
    assert.equal(sendAttempts.slice(before).filter((entry) => entry.channelId === "retry-after").length, 2);
    assert.equal((await prisma.newsDelivery.findUniqueOrThrow({ where: { id: oldFailedDelivery.id } })).status, "FAILED");
    assert.equal((await prisma.newsDelivery.findUniqueOrThrow({ where: { id: oldPendingDelivery.id } })).status, "PENDING");
    const failedRetry = await prisma.newsDelivery.findUniqueOrThrow({
      where: { articleId_channelId: { articleId: freshFailed.id, channelId: "retry-after" } },
    });
    const pendingRetry = await prisma.newsDelivery.findUniqueOrThrow({
      where: { articleId_channelId: { articleId: freshPending.id, channelId: "retry-after" } },
    });
    assert.equal(failedRetry.status, "SENT");
    assert.equal(pendingRetry.status, "SENT");
  });

  await t.test("fetch start timestamps and route revalidation close channel-switch races", async () => {
    const source = await createSource("Channel switch race", "/channel-race.xml", "race-old");
    const historical = { title: "In-flight fetch", url: "https://example.test/race/fetch", guid: "race-fetch", pubDate: new Date().toUTCString() };
    let announceRequest;
    const requestStarted = new Promise((resolve) => { announceRequest = resolve; });
    let releaseRequest;
    const blocked = new Promise((resolve) => { releaseRequest = resolve; });
    const fetchCycle = fetchEnabledNewsSources({
      request: async (url, options) => {
        if (String(url) === source.feedUrl) {
          announceRequest();
          await blocked;
          return new Response(renderFeed([historical]), { status: 200, headers: { "content-type": "application/rss+xml" } });
        }
        return fetch(url, options);
      },
    });
    await requestStarted;
    await routeSource(source.id, "race-new");
    releaseRequest();
    await fetchCycle;
    const article = await prisma.article.findUniqueOrThrow({ where: { url: historical.url } });
    const link = await prisma.articleSource.findUniqueOrThrow({ where: { articleId_sourceId: { articleId: article.id, sourceId: source.id } } });
    const activatedAt = (await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).channelActivatedAt;
    assert.ok(link.createdAt < activatedAt);

    const later = { title: "Route changed during delivery setup", url: "https://example.test/race/delivery", guid: "race-delivery", pubDate: new Date(Date.now() + 60_000).toUTCString() };
    feeds.set("/channel-race.xml", [later]);
    await fetchEnabledNewsSources();
    let changed = false;
    const racingClient = { channels: { fetch: async (channelId) => {
      if (channelId === "race-new" && !changed) {
        changed = true;
        await routeSource(source.id, "race-final");
      }
      return mockChannels.get(channelId) ?? null;
    } } };
    const before = sendAttempts.length;
    await deliverPendingNews(racingClient);
    assert.equal(sendAttempts.slice(before).filter((entry) => entry.channelId === "race-new" || entry.channelId === "race-final").length, 0);
    const laterArticle = await prisma.article.findUniqueOrThrow({ where: { url: later.url } });
    assert.equal(await prisma.newsDelivery.count({ where: { articleId: laterArticle.id } }), 0);
  });

  await t.test("new RSS source imports 20 historical articles without sending and sends only later discoveries", async () => {
    const historical = Array.from({ length: 20 }, (_, index) => ({
      title: "RSS initial history " + (index + 1),
      url: "https://example.test/initial-rss/history-" + (index + 1),
      guid: "initial-rss-" + (index + 1),
      pubDate: new Date(Date.now() - (index + 1) * 60_000).toUTCString(),
    }));
    const source = await createNewSource("New RSS initial sync", "/initial-rss.xml", "initial-rss-old-channel");
    await routeSource(source.id, "initial-rss-before-fetch-channel");
    feeds.set("/initial-rss.xml", historical);
    const before = sendAttempts.length;
    await fetchEnabledNewsSources();
    const firstState = await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } });
    assert.ok(firstState.initialSyncCompletedAt);
    assert.equal(await prisma.articleSource.count({ where: { sourceId: source.id } }), 20);
    assert.equal(await prisma.article.count({ where: { articleSources: { some: { sourceId: source.id } } } }), 20);
    await deliverPendingNews(mockClient);
    assert.equal(sendAttempts.slice(before).filter((entry) => entry.channelId === "initial-rss-before-fetch-channel").length, 0);

    await prisma.$disconnect();
    await prisma.$connect();
    assert.equal(
      (await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).initialSyncCompletedAt.getTime(),
      firstState.initialSyncCompletedAt.getTime(),
      "completed initial sync remains persisted across restart",
    );
    await setNewsSourceEnabled(source.id, false);
    await setNewsSourceEnabled(source.id, true);
    const enabledState = await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } });
    assert.equal(enabledState.initialSyncCompletedAt.getTime(), firstState.initialSyncCompletedAt.getTime());
    await routeSource(source.id, "initial-rss-after-enable-channel");
    assert.equal(
      (await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).initialSyncCompletedAt.getTime(),
      firstState.initialSyncCompletedAt.getTime(),
      "channel activation does not reset initial sync",
    );

    const later = {
      title: "RSS article discovered after initial sync",
      url: "https://example.test/initial-rss/new",
      guid: "initial-rss-new",
      pubDate: new Date(Date.now() + 120_000).toUTCString(),
    };
    feeds.set("/initial-rss.xml", [later, ...historical]);
    const after = sendAttempts.length;
    await fetchEnabledNewsSources();
    const laterArticle = await prisma.article.findUniqueOrThrow({ where: { url: later.url } });
    const laterLink = await prisma.articleSource.findUniqueOrThrow({
      where: { articleId_sourceId: { articleId: laterArticle.id, sourceId: source.id } },
    });
    const currentState = await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } });
    assert.ok(laterLink.createdAt >= currentState.channelActivatedAt);
    assert.ok(laterLink.createdAt >= currentState.initialSyncCompletedAt);
    await deliverPendingNews(mockClient);
    assert.deepEqual(
      sendAttempts.slice(after).filter((entry) => entry.channelId === "initial-rss-after-enable-channel").map((entry) => entry.embed.url),
      [later.url],
    );
  });

  await t.test("new sitemap source suppresses historical links and allows a post-sync global Article link", async () => {
    const sourceOwner = await prisma.newsSource.create({
      data: {
        name: "Established global article owner",
        feedUrl: baseUrl + "/global-owner.xml",
        enabled: true,
        initialSyncCompletedAt: new Date(Date.now() - 10_000),
      },
    });
    const globallyKnown = {
      title: "Global article known before new source",
      url: baseUrl + "/global/article-known-before",
      guid: "global-known-guid",
    };
    const globallyKnownLater = {
      title: "Global article linked after initial sync",
      url: baseUrl + "/global/article-known-later",
      guid: "global-later-guid",
    };
    await addArticle(sourceOwner.id, globallyKnown);
    await addArticle(sourceOwner.id, globallyKnownLater);

    const source = await createNewSource("New sitemap source", "/initial-sitemap.xml", "initial-sitemap-channel");
    const history = Array.from({ length: 19 }, (_, index) => ({
      title: "Sitemap history " + (index + 1),
      url: baseUrl + "/sitemap/history-" + (index + 1),
      pubDate: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
    }));
    sitemapFeeds.set("/initial-sitemap.xml", renderNewsSitemap([
      { title: globallyKnown.title, url: globallyKnown.url, pubDate: new Date().toISOString() },
      ...history,
    ]));
    const noExternalMetadata = { request: fetch, metadataFetcher: async () => null };
    const before = sendAttempts.length;
    await fetchEnabledNewsSources(noExternalMetadata);
    assert.ok((await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).initialSyncCompletedAt);
    assert.equal(await prisma.articleSource.count({ where: { sourceId: source.id } }), 20);
    await deliverPendingNews(mockClient);
    assert.equal(sendAttempts.slice(before).filter((entry) => entry.channelId === "initial-sitemap-channel").length, 0);

    sitemapFeeds.set("/initial-sitemap.xml", renderNewsSitemap([
      { title: globallyKnownLater.title, url: globallyKnownLater.url, pubDate: new Date(Date.now() + 60_000).toISOString() },
      { title: globallyKnown.title, url: globallyKnown.url, pubDate: new Date().toISOString() },
      ...history.slice(0, 18),
    ]));
    const after = sendAttempts.length;
    await fetchEnabledNewsSources(noExternalMetadata);
    await deliverPendingNews(mockClient);
    assert.deepEqual(
      sendAttempts.slice(after).filter((entry) => entry.channelId === "initial-sitemap-channel").map((entry) => entry.embed.url),
      [globallyKnownLater.url],
      "a globally existing Article gets a new source link after initial sync and routes",
    );
  });

  await t.test("partial initial sync remains incomplete across restart and suppresses every saved row", async () => {
    const source = await createNewSource("Partial initial sync", "/initial-partial.xml", "initial-partial-channel");
    const items = [1, 2, 3].map((number) => ({
      title: "Partial item " + number,
      url: "https://example.test/initial-partial/" + number,
      guid: "partial-" + number,
      pubDate: new Date(Date.now() + number * 60_000).toUTCString(),
    }));
    feeds.set("/initial-partial.xml", items);

    const rawDb = new Database(testDatabasePath);
    const triggerName = "test_fail_partial_initial_sync";
    try {
      rawDb.exec("CREATE TRIGGER " + triggerName
        + " BEFORE INSERT ON ArticleSource WHEN NEW.sourceId = " + source.id
        + " AND (SELECT COUNT(*) FROM ArticleSource WHERE sourceId = NEW.sourceId) >= 1"
        + " BEGIN SELECT RAISE(ABORT, 'simulated partial initial sync failure'); END");
      await fetchEnabledNewsSources();
      assert.equal((await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).initialSyncCompletedAt, null);
      assert.equal(await prisma.articleSource.count({ where: { sourceId: source.id } }), 1);
      const before = sendAttempts.length;
      await deliverPendingNews(mockClient);
      assert.equal(sendAttempts.slice(before).filter((entry) => entry.channelId === "initial-partial-channel").length, 0);
    } finally {
      rawDb.exec("DROP TRIGGER IF EXISTS " + triggerName);
      rawDb.close();
    }

    await prisma.$disconnect();
    await prisma.$connect();
    assert.equal((await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).initialSyncCompletedAt, null);
    const afterRestart = sendAttempts.length;
    await deliverPendingNews(mockClient);
    assert.equal(sendAttempts.slice(afterRestart).filter((entry) => entry.channelId === "initial-partial-channel").length, 0);

    await fetchEnabledNewsSources();
    const completed = await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } });
    assert.ok(completed.initialSyncCompletedAt);
    assert.equal(await prisma.articleSource.count({ where: { sourceId: source.id } }), 3);
    const beforeRetryDelivery = sendAttempts.length;
    await deliverPendingNews(mockClient);
    assert.equal(sendAttempts.slice(beforeRetryDelivery).filter((entry) => entry.channelId === "initial-partial-channel").length, 0);
    assert.equal(await prisma.newsDelivery.count({
      where: { article: { articleSources: { some: { sourceId: source.id } } } },
    }), 0);
  });

  await t.test("failed first HTTP fetch does not complete initial sync", async () => {
    const source = await createNewSource("Failed first request", "/initial-request-failure.xml", "initial-request-failure-channel");
    failingFeedPaths.add("/initial-request-failure.xml");
    try {
      await fetchEnabledNewsSources();
    } finally {
      failingFeedPaths.delete("/initial-request-failure.xml");
    }
    assert.equal((await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).initialSyncCompletedAt, null);
    assert.equal(await prisma.articleSource.count({ where: { sourceId: source.id } }), 0);
  });

  await t.test("RSS failure log includes error name and message while redacting URL queries", async () => {
    const source = await createNewSource("Diagnostic error logging", "/diagnostic-error.xml", "diagnostic-error-channel");
    const messages = [];
    const originalConsoleError = console.error;
    console.error = (...args) => messages.push(args.join(" "));
    try {
      await fetchEnabledNewsSources({
        request: async (input, init) => {
          if (String(input) === source.feedUrl) {
            throw new TypeError("Simulated HTTP failure at https://example.test/feed?token=fixture-secret");
          }
          return fetch(input, init);
        },
      });
    } finally {
      console.error = originalConsoleError;
    }

    const message = messages.find((entry) => entry.includes("Source failed: Diagnostic error logging"));
    assert.ok(message);
    assert.match(message, /TypeError: Simulated HTTP failure/);
    assert.match(message, /\?\[REDACTED\]/);
    assert.doesNotMatch(message, /fixture-secret/);
  });

  await t.test("Chess initial sync baselines every historical entry beyond the normal 20-item fetch limit", async () => {
    const source = await createNewSource("Chess Information initial baseline", "/chess-initial.xml", "chess-initial-channel");
    const history = Array.from({ length: 25 }, (_, index) => ({
      title: `Chess historical article ${index + 1}`,
      url: `https://example.test/chess/historical-${index + 1}`,
      guid: `chess-historical-${index + 1}`,
      pubDate: new Date(Date.now() - (index + 1) * 60_000).toUTCString(),
    }));
    feeds.set("/chess-initial.xml", history);

    await fetchEnabledNewsSources();
    assert.ok((await prisma.newsSource.findUniqueOrThrow({ where: { id: source.id } })).initialSyncCompletedAt);
    assert.equal(await prisma.articleSource.count({ where: { sourceId: source.id } }), 25);
    const baselineSendStart = sendAttempts.length;
    await deliverPendingNews(mockClient);
    assert.equal(sendAttempts.slice(baselineSendStart).filter((entry) => entry.channelId === "chess-initial-channel").length, 0);

    const newArticle = {
      title: "Chess news published after baseline",
      url: "https://example.test/chess/new-after-baseline",
      guid: "chess-new-after-baseline",
      pubDate: new Date(Date.now() + 60_000).toUTCString(),
    };
    feeds.set("/chess-initial.xml", [newArticle, ...history]);
    const newCycleStart = sendAttempts.length;
    await fetchEnabledNewsSources();
    await deliverPendingNews(mockClient);
    assert.deepEqual(
      sendAttempts.slice(newCycleStart).filter((entry) => entry.channelId === "chess-initial-channel").map((entry) => entry.embed.url),
      [newArticle.url],
    );
  });

  await t.test("baseline migrations preserve legacy rows and mark pre-existing sources as established", () => {
    const migrationDbPath = path.join(testDirectory, "sync-migration-existing.db");
    const legacyDb = new Database(migrationDbPath);
    try {
      const migrationsPath = path.join(projectRoot, "prisma/migrations");
      const directories = fs.readdirSync(migrationsPath, { withFileTypes: true })
        .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
      const channelMigration = "20261123020000_channel_change_baseline";
      const initialSyncMigration = "20261123030000_initial_sync_protection";
      for (const directory of directories.filter((name) => name < channelMigration)) {
        legacyDb.exec(fs.readFileSync(path.join(migrationsPath, directory, "migration.sql"), "utf8"));
      }
      legacyDb.prepare("INSERT INTO NewsSource(id,name,feedUrl,discordChannelId,enabled,createdAt,updatedAt) VALUES(1,'Legacy source','https://legacy.example/feed','legacy-channel',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run();
      legacyDb.prepare("INSERT INTO Article(id,sourceId,title,url,updatedAt) VALUES(1,1,'Legacy article','https://legacy.example/article',CURRENT_TIMESTAMP)").run();
      legacyDb.prepare("INSERT INTO ArticleSource(articleId,sourceId,guid) VALUES(1,1,'legacy-guid')").run();
      legacyDb.exec(fs.readFileSync(path.join(migrationsPath, channelMigration, "migration.sql"), "utf8"));
      legacyDb.exec(fs.readFileSync(path.join(migrationsPath, initialSyncMigration, "migration.sql"), "utf8"));
      assert.equal(legacyDb.prepare("SELECT COUNT(*) AS n FROM NewsSource").get().n, 1);
      assert.equal(legacyDb.prepare("SELECT COUNT(*) AS n FROM Article").get().n, 1);
      assert.equal(legacyDb.prepare("SELECT COUNT(*) AS n FROM ArticleSource").get().n, 1);
      assert.equal(legacyDb.prepare("SELECT createdAt FROM ArticleSource WHERE articleId=1 AND sourceId=1").get().createdAt, "1970-01-01T00:00:00.000Z");
      assert.ok(legacyDb.prepare("SELECT channelActivatedAt FROM NewsSource WHERE id=1").get().channelActivatedAt);
      assert.ok(legacyDb.prepare("SELECT initialSyncCompletedAt FROM NewsSource WHERE id=1").get().initialSyncCompletedAt);
      assert.deepEqual(legacyDb.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      legacyDb.close();
    }
  });
});

after(async () => {
  console.log = originalConsoleLog;
  await prisma.$disconnect();
  await new Promise((resolve, reject) => feedServer.close((error) => error ? reject(error) : resolve()));
  fs.rmSync(testDirectory, { recursive: true, force: true });
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});
