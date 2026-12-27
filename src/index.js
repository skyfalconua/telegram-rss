/**
 * Telegram Channel -> RSS / Atom · Cloudflare Worker (D1 + HTMLRewriter)
 * ----------------------------------------------------------------
 * Ingestion: public preview t.me/s/<name> -> D1
 *
 * Auth: env.API_KEY, sent as ?key=<key> or "Authorization: Bearer <key>", unlocks
 *       everything. A feed can instead be opened with its random channel token
 *       (/rss/:<token>, stored in channels.feed_token): it reaches only that channel's
 *       default feed, so readers never see API_KEY. /feeds lists the tokens.
 *
 * Routes
 *   GET  /                          help page + interactive controls
 *   GET  /health                    liveness probe
 *   GET  /rss/:channel              RSS 2.0                        (?key=)
 *   GET  /atom/:channel             Atom 1.0                       (?key=)
 *   GET  /rss/:<token>              RSS 2.0, one channel           (token)
 *   GET  /atom/:<token>             Atom 1.0, one channel          (token)
 *   GET  /feeds                     known channels + tokens (JSON) (?key=)
 *
 * Feed params: ?limit= ?days= ?pages= ?refresh=1
 *   (?refresh=1&pages=N doubles as a backfill)
 *
 * Env bindings: DB (D1) · API_KEY · FEED_DAYS? (180) · MAX_POSTS? (300000) · CACHE_TTL? (300 s)
 */

import helpHtmlTemplate from "./index.html";

const MS_PER_DAY = 86_400_000;
const DEFAULT_FEED_WINDOW_DAYS = 180; // feed window and post retention (FEED_DAYS)
const DEFAULT_MAX_STORED_POSTS = 300_000; // per-channel cap, enforced by cron (MAX_POSTS)
const DEFAULT_CACHE_TTL_SECONDS = 300; // seconds: preview rescrape interval + feed cache (CACHE_TTL)
const DEFAULT_PREVIEW_PAGES = 3; // preview pages per scrape
const MAX_PREVIEW_PAGES = 10; // cap for ?pages=
const MAX_POSTS_PER_FEED = 5000; // cap for ?limit=, also its default
const textEncoder = new TextEncoder();

/* ------------------------------------------------------------------ */
/* small helpers                                                        */
/* ------------------------------------------------------------------ */

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
      ...extraHeaders,
    },
  });
}

const methodNotAllowed = () =>
  json({ ok: false, error: "method not allowed" }, 405);

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const escapeXml = (value) => escapeHtml(value).replace(/'/g, "&apos;");

function cdata(value) {
  return `<![CDATA[${String(value ?? "").replace(/\]\]>/g, "]]]]><![CDATA[>")}]]>`;
}

function stripTags(html) {
  return String(html ?? "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const NAMED_ENTITIES = {
  nbsp: " ",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
};

/** Single-pass decode: '&amp;lt;' stays '&lt;' -- nothing is decoded twice. */
export function decodeEntities(text) {
  return String(text ?? "").replace(
    /&#(\d+);|&#x([0-9a-f]+);|&(\w+);/gi,
    (m, dec, hex, name) => {
      if (dec) return String.fromCodePoint(Number(dec));
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      return NAMED_ENTITIES[name.toLowerCase()] ?? m;
    },
  );
}

/** positive finite number, or the fallback */
function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const inWindow = (post, cutoff) => {
  const ts = Date.parse(post.date);
  return !Number.isFinite(ts) || ts >= cutoff;
};

/** compares SHA-256 digests with a constant-time loop (portable, no length leak) */
async function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const [da, db] = await Promise.all(
    [a, b].map((value) =>
      crypto.subtle.digest("SHA-256", textEncoder.encode(value)),
    ),
  );
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = x.length ^ y.length; // digests are always 32 bytes; kept for safety
  for (let i = 0; i < x.length && i < y.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/* ------------------------------------------------------------------ */
/* authorization                                                        */
/* ------------------------------------------------------------------ */

/** accepts the key as "Authorization: Bearer <key>" or as ?key=<key> */
async function isAuthorized(request, url, env) {
  const expected = String(env.API_KEY || "").trim();
  if (!expected) return false;

  const bearer = /^bearer\s+(.+)$/i
    .exec(request.headers.get("authorization") || "")?.[1]
    ?.trim();

  for (const candidate of [bearer, url.searchParams.get("key")]) {
    if (await safeEq(candidate, expected)) return true;
  }
  return false;
}

function unauthorized() {
  return json(
    {
      ok: false,
      error: "unauthorized",
      hint: "Provide the key via ?key=... or Authorization: Bearer <key>.",
    },
    401,
    { "www-authenticate": 'Bearer realm="telegram-rss"' },
  );
}

/* ------------------------------------------------------------------ */
/* per-channel feed tokens                                              */
/* ------------------------------------------------------------------ */

/*
 * A feed token is a random 128-bit value stored in channels.feed_token. D1 generates it
 * when the channel row is created (see upsertChannelStmt). It opens only that channel's
 * default feed and does not depend on API_KEY. In a URL it is written with a leading colon:
 * /rss/:<token>.
 */

/** the channel row (key, username) that owns this token, or null; indexed lookup */
function findChannelByToken(env, token) {
  return env.DB.prepare(
    "SELECT key, username FROM channels WHERE feed_token = ?1",
  )
    .bind(token)
    .first();
}

/** the channel's token, or "" while its row does not exist */
async function getFeedToken(env, channelKey) {
  const row = await env.DB.prepare(
    "SELECT feed_token FROM channels WHERE key = ?1",
  )
    .bind(channelKey)
    .first();
  return row?.feed_token || "";
}

/* ------------------------------------------------------------------ */
/* channel references                                                   */
/* ------------------------------------------------------------------ */

/** Accepts: @name, name, t.me/name, t.me/s/name */
export function normalizeChannelRef(raw) {
  const s = String(raw ?? "")
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\//i, "")
    .replace(/^\/+/, "")
    .replace(/^s\//i, "")
    .replace(/^@/, "");

  if (/^c\//i.test(s)) {
    return { value: "", username: "", link: "", previewUrl: "" };
  }

  const head = s.split(/[/?#]/)[0];
  if (!head || /^-?\d+$/.test(head)) {
    return { value: "", username: "", link: "", previewUrl: "" };
  }

  const username = head.toLowerCase();
  return {
    value: username,
    username,
    link: `https://t.me/${username}`,
    previewUrl: `https://t.me/s/${username}`,
  };
}

/** canonical storage key: lowercase public username */
function channelKey(username) {
  return String(username || "")
    .trim()
    .toLowerCase();
}

/* ------------------------------------------------------------------ */
/* D1 layer                                                             */
/* ------------------------------------------------------------------ */

function upsertChannelStmt(env, ch, { fetchedAt = null } = {}) {
  return env.DB.prepare(
    // feed_token is set only on insert (random, by D1) and never touched on conflict
    `INSERT INTO channels (
      key, chat_id, username, title, description, photo, link,
      fetched_at, updated_at, feed_token
    )
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, lower(hex(randomblob(16))))
     ON CONFLICT(key) DO UPDATE SET
       chat_id     = COALESCE(NULLIF(excluded.chat_id, ''),     channels.chat_id),
       username    = COALESCE(NULLIF(excluded.username, ''),    channels.username),
       title       = COALESCE(NULLIF(excluded.title, ''),       channels.title),
       description = COALESCE(NULLIF(excluded.description, ''), channels.description),
       photo       = COALESCE(excluded.photo,                   channels.photo),
       link        = COALESCE(NULLIF(excluded.link, ''),        channels.link),
       fetched_at  = COALESCE(excluded.fetched_at,              channels.fetched_at),
       updated_at  = excluded.updated_at`,
  ).bind(
    ch.key,
    ch.chat_id || "",
    ch.username || "",
    ch.title || "",
    ch.description || "",
    ch.photo || null,
    ch.link || "",
    fetchedAt,
    Date.now(),
  );
}

function upsertPostStmt(env, chan, p) {
  return env.DB.prepare(
    `INSERT INTO posts (chan, id, chat_id, date, link, text, html, author, image, file_id, source)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
     ON CONFLICT(chan, id) DO UPDATE SET
       date    = excluded.date,
       link    = excluded.link,
       text    = excluded.text,
       html    = excluded.html,
       author  = excluded.author,
       image   = COALESCE(excluded.image, posts.image),
       source  = excluded.source`,
  ).bind(
    chan,
    p.id,
    p.chat_id || "",
    p.date,
    p.link || "",
    p.text || "",
    p.html || "",
    p.author || "",
    p.image || null,
    null,
    p.source,
  );
}

async function findChannel(env, ref) {
  return env.DB.prepare("SELECT * FROM channels WHERE key = ?1")
    .bind(ref.username)
    .first();
}

async function getPosts(env, chan, cutoff, limit) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM posts WHERE chan = ?1 AND date >= ?2 ORDER BY id DESC LIMIT ?3",
  )
    .bind(chan, new Date(cutoff).toISOString(), limit)
    .all();
  return results || [];
}

async function persistPreview(env, channel, posts) {
  const stmts = [
    upsertChannelStmt(env, channel, { fetchedAt: Date.now() }),
    ...posts.map((p) => upsertPostStmt(env, channel.key, p)),
  ];
  // chunked to stay within D1's batch limits
  for (let i = 0; i < stmts.length; i += 100)
    await env.DB.batch(stmts.slice(i, i + 100));
}

/**
 * cron: drop posts outside the retention window and above the per-channel cap.
 * Channels are kept on purpose, so a channel's feed token never changes under its readers;
 * the README explains how to find outdated channels and remove them by hand.
 */
async function cleanup(env) {
  const days = positiveNumber(env.FEED_DAYS, DEFAULT_FEED_WINDOW_DAYS);
  const cutoffIso = new Date(Date.now() - days * MS_PER_DAY).toISOString();
  const max = positiveNumber(env.MAX_POSTS, DEFAULT_MAX_STORED_POSTS);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM posts WHERE date < ?1").bind(cutoffIso),
    env.DB.prepare(
      `DELETE FROM posts WHERE (chan, id) IN (
         SELECT chan, id FROM (
           SELECT chan, id, ROW_NUMBER() OVER (PARTITION BY chan ORDER BY id DESC) AS rn FROM posts
         ) WHERE rn > ?1)`,
    ).bind(max),
  ]);
}

/* ------------------------------------------------------------------ */
/* preview scraping (t.me/s/<channel>) via HTMLRewriter                 */
/* ------------------------------------------------------------------ */

const ALLOWED_TAGS = new Set([
  "a",
  "b",
  "strong",
  "i",
  "em",
  "u",
  "s",
  "del",
  "ins",
  "code",
  "pre",
  "br",
  "span",
  "blockquote",
  "tg-emoji",
  "tg-spoiler",
]);

const TEXT_ROOT = ".tgme_widget_message_text:not(.js-message_reply_text)";
const TEXT_STATE = { BEFORE: 0, INSIDE: 1, AFTER: 2 };
const bgImage = (style) =>
  /url\(['"]?([^'")]+)['"]?\)/i.exec(style || "")?.[1] || null;

/**
 * Streams the page once. Message body HTML is rebuilt from scratch:
 * whitelisted tags only, no attributes except a validated https? href on <a>.
 */
async function parsePreview(res, ref) {
  const posts = [];
  const header = { title: "", description: "", username: "", photo: null };
  let cur = null; // post being built; null outside a message

  await new HTMLRewriter()
    // one element per message: opens the current post
    .on(".tgme_widget_message[data-post]", {
      element(el) {
        const parts = (el.getAttribute("data-post") || "").split("/");
        const id = Number(parts[parts.length - 1]);
        if (!id || parts[0] === "c") {
          cur = null;
          return;
        }
        cur = {
          id,
          chat_id: "",
          username: parts.length === 2 ? parts[0] : "",
          date: "",
          link: "",
          html: "",
          image: null,
          textState: TEXT_STATE.BEFORE,
        };
        posts.push(cur);
      },
    })
    // permalink + timestamp
    .on("a.tgme_widget_message_date", {
      element(el) {
        if (cur) cur.link = el.getAttribute("href") || "";
      },
    })
    .on(".tgme_widget_message_date time", {
      element(el) {
        if (cur) cur.date = el.getAttribute("datetime") || "";
      },
    })
    // first image / video thumbnail
    .on(
      ".tgme_widget_message_photo_wrap, .tgme_widget_message_video_thumb, .tgme_widget_message_roundvideo_thumb",
      {
        element(el) {
          if (cur && !cur.image) cur.image = bgImage(el.getAttribute("style"));
        },
      },
    )
    // message text root: opens/closes capture; text chunks include nested text
    .on(TEXT_ROOT, {
      element(el) {
        const post = cur;
        if (!post || post.textState !== TEXT_STATE.BEFORE) return;
        post.textState = TEXT_STATE.INSIDE;
        el.onEndTag(() => {
          post.textState = TEXT_STATE.AFTER;
        });
      },
      text(t) {
        if (cur?.textState === TEXT_STATE.INSIDE) cur.html += t.text;
      },
    })
    // descendants of the text root: re-emit whitelisted tags, no attributes
    .on(`${TEXT_ROOT} *`, {
      element(el) {
        const post = cur;
        if (!post || post.textState !== TEXT_STATE.INSIDE) return;
        const name = el.tagName.toLowerCase();
        if (!ALLOWED_TAGS.has(name)) return;

        let open = `<${name}`;
        if (name === "a") {
          const href = (el.getAttribute("href") || "").trim();
          if (!/^https?:\/\//i.test(href)) return; // drop internal links, keep their text
          open += ` href="${escapeHtml(decodeEntities(href))}"`;
        }
        post.html += `${open}>`;
        if (name === "br") return; // void element
        el.onEndTag(() => {
          if (post.textState === TEXT_STATE.INSIDE) post.html += `</${name}>`;
        });
      },
    })
    // channel header
    .on(".tgme_channel_info_header_title", {
      text(t) {
        header.title += t.text;
      },
    })
    .on(".tgme_channel_info_description", {
      text(t) {
        header.description += t.text;
      },
    })
    .on(".tgme_channel_info_header_username a", {
      text(t) {
        header.username += t.text;
      },
    })
    .on(".tgme_page_photo_image img", {
      element(el) {
        if (!header.photo) header.photo = el.getAttribute("src");
      },
    })
    .transform(res)
    .text(); // consume the stream

  let previewUsername = "";
  const out = posts.map((p) => {
    if (p.username && !previewUsername) previewUsername = p.username;
    const fallback = p.username
      ? `https://t.me/${p.username}/${p.id}`
      : `${ref.link}/${p.id}`;
    const ts = Date.parse(p.date);
    return {
      id: p.id,
      chat_id: p.chat_id,
      date: new Date(Number.isFinite(ts) ? ts : Date.now()).toISOString(),
      link: /^https?:\/\/t\.me\/.+\/\d+$/.test(p.link) ? p.link : fallback,
      text: decodeEntities(stripTags(p.html)),
      html: p.html,
      author: "",
      image: p.image,
      file_id: null,
      source: "preview",
    };
  });

  return {
    posts: out,
    meta: {
      title: decodeEntities(stripTags(header.title)),
      description: decodeEntities(stripTags(header.description)),
      photo: header.photo,
      username:
        previewUsername ||
        decodeEntities(stripTags(header.username))
          .replace(/^@/, "")
          .toLowerCase(),
    },
  };
}

async function fetchPreview(ref, pages, cutoff) {
  const byId = new Map();
  let meta = { title: "", description: "", photo: null, username: "" };
  let url = ref.previewUrl;

  for (let page = 0; page < pages; page++) {
    let res;
    try {
      res = await fetch(url, {
        headers: {
          "user-agent":
            "Mozilla/5.0 (compatible; TelegramRssWorker/2.0; +https://workers.dev)",
          accept: "text/html,application/xhtml+xml",
        },
      });
    } catch {
      break;
    }
    if (!res.ok) break;

    const parsed = await parsePreview(res, ref);
    if (!parsed.posts.length) break;
    if (page === 0) meta = parsed.meta;
    for (const p of parsed.posts) byId.set(p.id, p);

    // Telegram lists oldest -> newest on a page: continue from the *smallest* id
    const oldest = parsed.posts.reduce((a, b) => (b.id < a.id ? b : a));
    if (Date.parse(oldest.date) < cutoff) break;
    url = `${ref.previewUrl}?before=${oldest.id}`;
  }

  return { posts: [...byId.values()].filter((p) => inWindow(p, cutoff)), meta };
}

function buildChannel(preview, stored, ref) {
  const username = preview.meta.username || stored?.username || ref.username;
  return {
    key: stored?.key || channelKey(username),
    chat_id: stored?.chat_id || "",
    username,
    title: preview.meta.title || stored?.title || `@${ref.username}`,
    description: preview.meta.description || stored?.description || "",
    photo: preview.meta.photo || stored?.photo || null,
    link: stored?.link || ref.link,
  };
}

/* ------------------------------------------------------------------ */
/* feed rendering                                                       */
/* ------------------------------------------------------------------ */

export function itemTitle(post) {
  const text = (post.text || "").trim();
  if (!text) return `Post #${post.id}`;
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function itemBody(post) {
  const image = post.image
    ? `<p><img src="${escapeHtml(post.image)}" alt=""></p>`
    : "";
  const content = post.html || escapeHtml(post.text || "");
  return image + content;
}

function getFeedInfo(channel, posts) {
  return {
    title: channel.title || "Telegram channel",
    link: channel.link || "https://t.me",
    updated: posts.length ? new Date(posts[0].date) : new Date(),
  };
}

export function renderRss(channel, posts, selfUrl) {
  const { title, link, updated } = getFeedInfo(channel, posts);
  const description = channel.description || `Telegram channel feed — ${title}`;

  const parts = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:media="http://search.yahoo.com/mrss/">',
    "<channel>",
    `<title>${escapeXml(title)}</title>`,
    `<link>${escapeXml(link)}</link>`,
    `<description>${escapeXml(description)}</description>`,
    `<lastBuildDate>${updated.toUTCString()}</lastBuildDate>`,
    "<generator>telegram-rss-worker</generator>",
    `<atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml"/>`,
    `<atom:link href="${escapeXml(link)}" rel="alternate" type="text/html"/>`,
  ];
  if (channel.photo) {
    parts.push(
      `<image><url>${escapeXml(channel.photo)}</url><title>${escapeXml(title)}</title><link>${escapeXml(link)}</link></image>`,
    );
  }

  for (const post of posts) {
    parts.push(
      "<item>",
      `<title>${escapeXml(itemTitle(post))}</title>`,
      `<link>${escapeXml(post.link)}</link>`,
      `<guid isPermaLink="true">${escapeXml(post.link)}</guid>`,
      `<pubDate>${new Date(post.date).toUTCString()}</pubDate>`,
      `<description>${cdata(escapeHtml(post.text || ""))}</description>`,
      `<content:encoded>${cdata(itemBody(post))}</content:encoded>`,
      `<dc:creator>${escapeXml(post.author || title)}</dc:creator>`,
    );
    if (post.image)
      parts.push(
        `<media:content url="${escapeXml(post.image)}" medium="image"/>`,
      );
    parts.push("</item>");
  }

  parts.push("</channel>", "</rss>");
  return parts.join("\n");
}

export function renderAtom(channel, posts, selfUrl) {
  const { title, link, updated } = getFeedInfo(channel, posts);
  const description = channel.description || "";

  const parts = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `<id>${escapeXml(link)}</id>`,
    `<title>${escapeXml(title)}</title>`,
    `<subtitle>${escapeXml(description)}</subtitle>`,
    `<link href="${escapeXml(selfUrl)}" rel="self"/>`,
    `<link href="${escapeXml(link)}" rel="alternate"/>`,
    `<updated>${updated.toISOString()}</updated>`,
    "<generator>telegram-rss-worker</generator>",
  ];

  for (const post of posts) {
    const iso = new Date(post.date).toISOString();
    parts.push(
      "<entry>",
      `<title>${escapeXml(itemTitle(post))}</title>`,
      `<link href="${escapeXml(post.link)}"/>`,
      `<id>${escapeXml(post.link)}</id>`,
      `<updated>${iso}</updated>`,
      `<published>${iso}</published>`,
      `<author><name>${escapeXml(post.author || title)}</name></author>`,
      `<content type="html">${cdata(itemBody(post))}</content>`,
      `<summary>${cdata(post.text || "")}</summary>`,
      "</entry>",
    );
  }

  parts.push("</feed>");
  return parts.join("\n");
}

/** one entry per supported URL format: /rss/:channel and /atom/:channel */
const FEED_FORMATS = {
  rss: { render: renderRss, contentType: "application/rss+xml; charset=utf-8" },
  atom: {
    render: renderAtom,
    contentType: "application/atom+xml; charset=utf-8",
  },
};

/* ------------------------------------------------------------------ */
/* feed handler                                                         */
/* ------------------------------------------------------------------ */

/** "/rss/<channel>" or "/atom/<channel>" -> { format, channel }, otherwise null */
export function parseFeedRoute(path) {
  const match = /^\/(rss|atom)\/(.+)$/.exec(path);
  return match ? { format: match[1], channel: safeDecode(match[2]) } : null;
}

const cacheRequest = (origin, format, value) =>
  new Request(`${origin}/__cache/${format}/${encodeURIComponent(value)}`);

/** query options are honoured for API_KEY requests and per-channel token URLs */
function getFeedOptions(request, url, env, allowOptions) {
  const param = (name) => (allowOptions ? url.searchParams.get(name) : null);
  const defaultDays = positiveNumber(env.FEED_DAYS, DEFAULT_FEED_WINDOW_DAYS);
  const days = positiveNumber(param("days"), defaultDays);
  const limit = Math.min(
    positiveNumber(param("limit"), MAX_POSTS_PER_FEED),
    MAX_POSTS_PER_FEED,
  );
  const pages = Math.min(
    positiveNumber(param("pages"), DEFAULT_PREVIEW_PAGES),
    MAX_PREVIEW_PAGES,
  );
  const forceRefresh = param("refresh") === "1";

  return {
    limit,
    pages,
    forceRefresh,
    cutoff: Date.now() - days * MS_PER_DAY,
    ttlMs: positiveNumber(env.CACHE_TTL, DEFAULT_CACHE_TTL_SECONDS) * 1000,
    // only the default GET feed is cached; HEAD and customised requests bypass it
    cacheable:
      request.method === "GET" &&
      !forceRefresh &&
      days === defaultDays &&
      limit === MAX_POSTS_PER_FEED &&
      pages === DEFAULT_PREVIEW_PAGES,
  };
}

function shouldFetchPreview({ forceRefresh, posts, channel, now, ttlMs }) {
  const previewIsStale =
    channel?.fetched_at == null || now - channel.fetched_at > ttlMs;

  return forceRefresh || !posts.length || previewIsStale;
}

/** reads channel + posts from D1, topping up from the public preview when stale */
async function loadFeed(env, ref, options) {
  const { cutoff, limit, pages, forceRefresh, ttlMs } = options;
  let channel = await findChannel(env, ref);
  let posts = channel ? await getPosts(env, channel.key, cutoff, limit) : [];

  if (
    shouldFetchPreview({
      forceRefresh,
      posts,
      channel,
      now: Date.now(),
      ttlMs,
    })
  ) {
    const preview = await fetchPreview(ref, pages, cutoff);
    if (preview.posts.length || preview.meta.title) {
      channel = buildChannel(preview, channel, ref);
      await persistPreview(env, channel, preview.posts);
      posts = await getPosts(env, channel.key, cutoff, limit);
    }
  }

  return { channel, posts };
}

/** drop cached feeds for a channel so a new post shows up immediately */
async function purgeChannelCache(origin, { username = "", token = "" }) {
  const values = [
    String(username || "").toLowerCase(),
    token && `token:${token}`,
  ].filter(Boolean);
  await Promise.all(
    values.flatMap((value) =>
      Object.keys(FEED_FORMATS).map((format) =>
        caches.default.delete(cacheRequest(origin, format, value)),
      ),
    ),
  );
}

/**
 * Serves /rss|atom/<segment>. "/rss/:<token>" opens one channel's default feed without a
 * key; "/rss/<channel>" needs API_KEY. The colon is what tells them apart: it cannot occur
 * in a channel name, so a name is never mistaken for a token or the other way round.
 */
async function handleFeed(
  request,
  env,
  ctx,
  { format, channel: segment },
  isAdmin,
) {
  const url = new URL(request.url);
  const isToken = segment.startsWith(":");
  if (!isToken && !isAdmin) return unauthorized();

  const options = getFeedOptions(request, url, env, isAdmin || isToken);

  const token = isToken ? segment.slice(1) : "";
  let ref = isToken ? null : normalizeChannelRef(segment);
  if (ref && !ref.value)
    return json(
      { ok: false, error: "invalid channel (only public usernames are supported)" },
      400,
    );

  // Token feeds are cached under the token, so a hit needs no database read. Such entries
  // exist only for tokens that were valid when stored.
  const cacheKey = cacheRequest(
    url.origin,
    format,
    isToken ? `token:${token}` : ref.value,
  );
  if (options.cacheable) {
    const hit = await caches.default.match(cacheKey);
    if (hit) return hit;
  }

  if (isToken) {
    const owner = await findChannelByToken(env, token);
    if (!owner?.username) return unauthorized();
    ref = normalizeChannelRef(owner.username);
  }

  const { channel, posts } = await loadFeed(env, ref, options);
  if (!channel) {
    return json(
      {
        ok: false,
        error: "channel not found",
        hint: "Only public channels with a t.me/s preview are supported.",
      },
      404,
    );
  }

  // a forced refresh also drops the cached default variants (by name and by token)
  if (options.forceRefresh) {
    ctx.waitUntil(
      purgeChannelCache(url.origin, {
        username: channel.username,
        token: await getFeedToken(env, channel.key),
      }),
    );
  }

  const { render, contentType } = FEED_FORMATS[format];
  const selfUrl = url.origin + url.pathname;
  const body = render(channel, posts, selfUrl);
  const response = new Response(body, {
    headers: {
      "content-type": contentType,
      "cache-control": `public, max-age=${Math.floor(options.ttlMs / 1000)}`,
      "x-robots-tag": "noindex, nofollow",
    },
  });
  if (options.cacheable)
    ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

/* ------------------------------------------------------------------ */
/* other routes                                                         */
/* ------------------------------------------------------------------ */

/** every known channel, newest first, with its token and both URL forms (token / name + key) */
async function handleFeeds(env, origin) {
  const { results } = await env.DB.prepare(
    "SELECT key, title, username, link, feed_token, updated_at FROM channels WHERE username <> '' ORDER BY updated_at DESC",
  ).all();

  const channels = results.map((channel) => {
    const token = channel.feed_token;
    const name = encodeURIComponent(channel.username);
    const urls = (format) => ({
      by_token: `${origin}/${format}/:${token}`,
      by_name: `${origin}/${format}/${name}?key=YOUR_KEY`,
    });
    return {
      key: channel.key,
      title: channel.title,
      username: channel.username,
      link: channel.link,
      updated_at: channel.updated_at,
      token,
      rss: urls("rss"),
      atom: urls("atom"),
    };
  });
  return json({ ok: true, count: channels.length, channels });
}

const HELP_HTML = helpHtmlTemplate
  .replaceAll("__MAX_POSTS_PER_FEED__", String(MAX_POSTS_PER_FEED))
  .replaceAll("__DEFAULT_FEED_WINDOW_DAYS__", String(DEFAULT_FEED_WINDOW_DAYS))
  .replaceAll("__DEFAULT_PREVIEW_PAGES__", String(DEFAULT_PREVIEW_PAGES))
  .replaceAll("__MAX_PREVIEW_PAGES__", String(MAX_PREVIEW_PAGES));

/* ------------------------------------------------------------------ */
/* entrypoint                                                           */
/* ------------------------------------------------------------------ */

/** public routes first, then everything behind the API key */
async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const { method } = request;

  // public routes
  if (path === "/health") return json({ ok: true, ts: Date.now() });

  if (path === "/") {
    return new Response(HELP_HTML, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=3600",
      },
    });
  }

  const isAdmin = await isAuthorized(request, url, env);
  const isRead = method === "GET" || method === "HEAD";

  // feeds take an API key or a channel token (handleFeed decides which)
  const feed = parseFeedRoute(path);
  if (feed) {
    if (!isRead) return methodNotAllowed();
    return handleFeed(request, env, ctx, feed, isAdmin);
  }

  // everything below needs API_KEY
  if (!isAdmin) return unauthorized();

  if (path === "/feeds") {
    if (!isRead) return methodNotAllowed();
    return handleFeeds(env, url.origin);
  }

  return json({ ok: false, error: "not found" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    try {
      // `await` is required: a bare `return route(...)` would let a rejected
      // handler promise skip this catch and surface as an unhandled Worker error
      return await route(request, env, ctx);
    } catch (err) {
      return json({ ok: false, error: String(err?.stack || err) }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(cleanup(env));
  },
};
