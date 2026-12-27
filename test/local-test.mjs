/**
 * Local test harness — no network, no Cloudflare account required.
 *
 *   node test/local-test.mjs
 *
 * Mocks D1, the Cache API, HTMLRewriter and global fetch, then drives the
 * worker's fetch()/scheduled() handlers end to end. The worker source is
 * loaded with the help-page HTML inlined, because Node cannot import
 * .html (Wrangler's Text rule handles that in production).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const workerSource = fs
  .readFileSync(path.join(SRC_DIR, 'index.js'), 'utf8')
  .replace(
    'import helpHtmlTemplate from "./index.html";',
    `const helpHtmlTemplate = ${JSON.stringify(fs.readFileSync(path.join(SRC_DIR, 'index.html'), 'utf8'))};`,
  );
const { default: worker } = await import(
  `data:text/javascript;base64,${Buffer.from(workerSource).toString('base64')}`
);

/* ---------------------------------------------------------------- */
/* mock HTMLRewriter (just enough for the worker's selectors)        */
/* ---------------------------------------------------------------- */
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function parseAttrs(s) {
  const attrs = {};
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(s))) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return attrs;
}

function parseHtml(html) {
  const root = { tagName: '#root', attrs: {}, children: [], parent: null };
  const stack = [root];
  for (const token of html.match(/<[^>]*>|[^<]+/g) || []) {
    const parent = stack[stack.length - 1];
    if (!token.startsWith('<')) {
      parent.children.push({ isText: true, text: token, parent });
    } else if (token.startsWith('<!')) {
      // doctype / comment
    } else if (token.startsWith('</')) {
      const name = token.slice(2, -1).trim().toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName.toLowerCase() === name) { stack.length = i; break; }
      }
    } else {
      const m = /^<([a-zA-Z][\w-]*)([^>]*?)(\/?)>$/.exec(token);
      if (!m) continue;
      const node = { tagName: m[1].toUpperCase(), attrs: parseAttrs(m[2]), children: [], parent };
      parent.children.push(node);
      if (m[3] !== '/' && !VOID_TAGS.has(m[1].toLowerCase())) stack.push(node);
    }
  }
  return root;
}

function matchesCompound(node, part) {
  if (!node || node.isText || node.tagName === '#root') return false;
  let rest = part;
  const tagMatch = /^(\*|[a-zA-Z][\w-]*)/.exec(rest);
  if (tagMatch) {
    const tag = tagMatch[1].toLowerCase();
    if (tag !== '*' && node.tagName.toLowerCase() !== tag) return false;
    rest = rest.slice(tagMatch[1].length);
  }
  while (rest) {
    if (rest.startsWith('.')) {
      const m = /^\.([\w-]+)/.exec(rest);
      if (!m || !(node.attrs.class || '').split(/\s+/).includes(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith('[')) {
      const end = rest.indexOf(']');
      if (end < 0) return false;
      const inner = rest.slice(1, end);
      const eq = inner.indexOf('=');
      const name = (eq < 0 ? inner : inner.slice(0, eq)).trim().toLowerCase();
      if (!(name in node.attrs)) return false;
      if (eq >= 0 && node.attrs[name] !== inner.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '')) return false;
      rest = rest.slice(end + 1);
    } else if (rest.startsWith(':not(')) {
      const end = rest.indexOf(')');
      if (end < 0 || matchesCompound(node, rest.slice(5, end).trim())) return false;
      rest = rest.slice(end + 1);
    } else {
      return false;
    }
  }
  return true;
}

function matchesSelector(node, selector) {
  return selector.split(',').some((group) => {
    const chain = group.trim().split(/\s+/).filter(Boolean);
    if (!chain.length || !matchesCompound(node, chain[chain.length - 1])) return false;
    let idx = chain.length - 2;
    for (let anc = node.parent; idx >= 0 && anc; anc = anc.parent) {
      if (matchesCompound(anc, chain[idx])) idx--;
    }
    return idx < 0;
  });
}

function walkHtml(node, handlers) {
  const endCallbacks = [];
  for (const h of handlers.filter((h) => matchesSelector(node, h.selector))) {
    h.handler.element?.({
      tagName: node.tagName,
      getAttribute: (name) => node.attrs[String(name).toLowerCase()] ?? null,
      onEndTag: (cb) => endCallbacks.push(cb),
    });
  }
  for (const child of node.children) {
    if (!child.isText) {
      walkHtml(child, handlers);
    } else {
      for (const h of handlers) {
        if (!h.handler.text) continue;
        for (let anc = child.parent; anc && anc.tagName !== '#root'; anc = anc.parent) {
          if (matchesSelector(anc, h.selector)) { h.handler.text({ text: child.text }); break; }
        }
      }
    }
  }
  for (let i = endCallbacks.length - 1; i >= 0; i--) endCallbacks[i]();
}

class MockHTMLRewriter {
  constructor() { this.handlers = []; }
  on(selector, handler) { this.handlers.push({ selector, handler }); return this; }
  transform(res) {
    const handlers = this.handlers;
    return {
      async text() {
        const html = await res.text();
        for (const child of parseHtml(html).children) {
          if (!child.isText) walkHtml(child, handlers);
        }
        return html;
      },
    };
  }
}
globalThis.HTMLRewriter = MockHTMLRewriter;

/* ---------------------------------------------------------------- */
/* mock D1                                                           */
/* ---------------------------------------------------------------- */
class MockD1Statement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql.replace(/\s+/g, ' ').trim();
    this.params = [];
  }
  bind(...params) { this.params = params; return this; }
  async first() { return this.db.query(this.sql, this.params)[0] ?? null; }
  async all() { return { results: this.db.query(this.sql, this.params) }; }
  async run() { this.db.mutate(this.sql, this.params); return { success: true }; }
}

class MockD1 {
  constructor() {
    this.channels = new Map(); // key -> row
    this.posts = new Map();    // `${chan}:${id}` -> row
    this.tokenSeq = 0;
  }
  prepare(sql) { return new MockD1Statement(this, sql); }
  async batch(stmts) { for (const s of stmts) await s.run(); return []; }

  query(sql, p) {
    if (sql.startsWith('SELECT key, username FROM channels WHERE feed_token')) {
      const row = [...this.channels.values()].find((c) => c.feed_token === p[0]);
      return row ? [{ key: row.key, username: row.username }] : [];
    }
    if (sql.startsWith('SELECT feed_token FROM channels')) {
      const row = this.channels.get(p[0]);
      return row ? [{ feed_token: row.feed_token }] : [];
    }
    if (sql.startsWith('SELECT * FROM channels')) {
      const row = this.channels.get(p[0]);
      return row ? [{ ...row }] : [];
    }
    if (sql.startsWith('SELECT key, title, username, link, feed_token, updated_at FROM channels')) {
      return [...this.channels.values()]
        .filter((c) => c.username !== '')
        .sort((a, b) => b.updated_at - a.updated_at)
        .map((c) => ({ ...c }));
    }
    if (sql.startsWith('SELECT * FROM posts')) {
      const [chan, cutoff, limit] = p;
      return [...this.posts.values()]
        .filter((r) => r.chan === chan && Date.parse(r.date) >= Date.parse(cutoff))
        .sort((a, b) => b.id - a.id)
        .slice(0, Number(limit))
        .map((r) => ({ ...r }));
    }
    throw new Error(`MockD1: unsupported query: ${sql}`);
  }

  mutate(sql, p) {
    if (sql.startsWith('INSERT INTO channels')) {
      const [key, chat_id, username, title, description, photo, link, fetched_at, updated_at] = p;
      const row = this.channels.get(key);
      if (!row) {
        this.channels.set(key, {
          key, chat_id: chat_id || '', username: username || '', title: title || '',
          description: description || '', photo: photo ?? null, link: link || '',
          fetched_at: fetched_at ?? null, webhook_at: null, updated_at,
          feed_token: `feedtoken${++this.tokenSeq}`,
        });
      } else {
        if (chat_id) row.chat_id = chat_id;
        if (username) row.username = username;
        if (title) row.title = title;
        if (description) row.description = description;
        if (photo != null) row.photo = photo;
        if (link) row.link = link;
        if (fetched_at != null) row.fetched_at = fetched_at;
        row.updated_at = updated_at;
      }
      return;
    }
    if (sql.startsWith('INSERT INTO posts')) {
      const [chan, id, chat_id, date, link, text, html, author, image, file_id, source] = p;
      const k = `${chan}:${id}`;
      const row = this.posts.get(k);
      if (!row) {
        this.posts.set(k, { chan, id, chat_id: chat_id || '', date, link, text, html, author, image, file_id, source });
      } else {
        Object.assign(row, { date, link, text, html, author, source });
        if (image != null) row.image = image;
      }
      return;
    }
    if (sql.startsWith('DELETE FROM posts WHERE date <')) {
      for (const [k, r] of this.posts) if (Date.parse(r.date) < Date.parse(p[0])) this.posts.delete(k);
      return;
    }
    if (sql.startsWith('DELETE FROM posts WHERE (chan, id) IN')) {
      const byChan = new Map();
      for (const r of this.posts.values()) byChan.set(r.chan, [...(byChan.get(r.chan) || []), r].sort((a, b) => b.id - a.id));
      for (const rows of byChan.values()) {
        for (const r of rows.slice(Number(p[0]))) this.posts.delete(`${r.chan}:${r.id}`);
      }
      return;
    }
    throw new Error(`MockD1: unsupported mutation: ${sql}`);
  }
}

/* ---------------------------------------------------------------- */
/* mock cache                                                        */
/* ---------------------------------------------------------------- */
class MockCache {
  constructor() { this.map = new Map(); }
  key(req) { return typeof req === 'string' ? req : req.url; }
  async match(req) {
    const hit = this.map.get(this.key(req));
    return hit ? hit.clone() : undefined;
  }
  async put(req, res) { this.map.set(this.key(req), res.clone()); }
  async delete(req) { this.map.delete(this.key(req)); }
}
globalThis.caches = { default: new MockCache() };
const resetCache = () => { globalThis.caches.default = new MockCache(); };

/* ---------------------------------------------------------------- */
/* mock telegram preview pages                                       */
/* ---------------------------------------------------------------- */
const PREVIEW_HTML = `<!DOCTYPE html><html><head><title>My Channel</title></head><body>
<div class="tgme_page_photo_image"><img src="https://cdn.example/logo.jpg" alt=""></div>
<div class="tgme_channel_info_header_title"><span dir="auto">My Channel</span></div>
<div class="tgme_channel_info_description">Latest news &amp; updates</div>
<div class="tgme_widget_message" data-post="mychannel/102">
  <a class="tgme_widget_message_date" href="https://t.me/mychannel/102"><time datetime="${new Date(Date.now() - 7200_000).toISOString()}">2h</time></a>
  <div class="tgme_widget_message_text">Hello <b>world</b> &amp; friends <a href="https://example.com/path?a=1&amp;b=2">site</a></div>
  <div class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn.example/photo1.jpg')"></div>
</div>
<div class="tgme_widget_message" data-post="mychannel/101">
  <a class="tgme_widget_message_date" href="https://t.me/mychannel/101"><time datetime="${new Date(Date.now() - 86400_000).toISOString()}">1d</time></a>
  <div class="tgme_widget_message_text">Second <a href="/mychannel/101">post</a></div>
</div>
</body></html>`;

const OLD_CHANNEL_HTML = `<!DOCTYPE html><html><body>
<div class="tgme_channel_info_header_title"><span dir="auto">Old Channel</span></div>
<div class="tgme_widget_message" data-post="oldchannel/11">
  <a class="tgme_widget_message_date" href="https://t.me/oldchannel/11"><time datetime="${new Date(Date.now() - 3600_000).toISOString()}">now</time></a>
  <div class="tgme_widget_message_text">Recent post</div>
</div>
<div class="tgme_widget_message" data-post="oldchannel/10">
  <a class="tgme_widget_message_date" href="https://t.me/oldchannel/10"><time datetime="2020-01-01T00:00:00+00:00">then</time></a>
  <div class="tgme_widget_message_text">Ancient post</div>
</div>
</body></html>`;

const previewFetches = [];
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input.url ?? String(input);
  if (!url.startsWith('https://t.me/s/')) throw new Error(`unexpected fetch (no network in tests): ${url}`);
  previewFetches.push(url);
  const name = url.split('/s/')[1].split('?')[0].toLowerCase();
  const html = name === 'mychannel' ? PREVIEW_HTML : name === 'oldchannel' ? OLD_CHANNEL_HTML : null;
  return html
    ? new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
    : new Response('not found', { status: 404 });
};

/* ---------------------------------------------------------------- */
/* test runner                                                       */
/* ---------------------------------------------------------------- */
let passed = 0;
let failed = 0;
const check = (name, condition, detail = '') => {
  if (condition) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const count = (body, needle) => (body.match(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;

const db = new MockD1();
const env = {
  DB: db,
  API_KEY: 's3cret-key',
  FEED_DAYS: '180',
  MAX_POSTS: '300000',
  CACHE_TTL: '300',
};

let pending = [];
const ctx = {
  waitUntil(promise) {
    pending.push(Promise.resolve(promise).catch((err) => console.error('  [waitUntil error]', err)));
  },
};
const flush = async () => {
  while (pending.length) {
    const ps = pending;
    pending = [];
    await Promise.allSettled(ps);
  }
};

const ORIGIN = 'https://rss.example.workers.dev';
async function call(path, init = {}) {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, init), env, ctx);
  await flush();
  return res;
}

console.log('\n1. Public routes + authentication');
{
  const root = await call('/');
  const rootBody = await root.text();
  check('/ is public help page', root.status === 200 && rootBody.includes('id="feed-form"'), `got ${root.status}`);
  check('help placeholders substituted', !rootBody.includes('__MAX_POSTS_PER_FEED__') && rootBody.includes('5000'));

  const health = await call('/health');
  const h = await health.json();
  check('/health is public', health.status === 200 && h.ok === true && typeof h.ts === 'number');

  check('no key → 401', (await call('/rss/mychannel')).status === 401);
  check('wrong key → 401', (await call('/rss/mychannel?key=nope')).status === 401);
  check('/feeds without key → 401', (await call('/feeds')).status === 401);
  check('X-API-Key header is not accepted → 401',
    (await call('/rss/mychannel', { headers: { 'X-API-Key': 's3cret-key' } })).status === 401);

  check('query key → 200', (await call('/rss/mychannel?key=s3cret-key')).status === 200);
  check('Bearer token → 200', (await call('/rss/mychannel', {
    headers: { Authorization: 'Bearer s3cret-key' },
  })).status === 200);
}

console.log('\n2. RSS rendering (public preview scrape → D1)');
{
  const res = await call('/rss/mychannel?key=s3cret-key');
  const xml = await res.text();
  check('content-type is rss+xml', (res.headers.get('content-type') || '').includes('application/rss+xml'));
  check('is valid XML header', xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  check('has <rss version="2.0">', xml.includes('<rss version="2.0"'));
  check('channel title from preview', xml.includes('<title>My Channel</title>'));
  check('description decoded', xml.includes('Latest news &amp; updates'));
  check('channel image from preview', xml.includes('<url>https://cdn.example/logo.jpg</url>'));
  check('contains 2 items', count(xml, '<item>') === 2, `got ${count(xml, '<item>')}`);
  check('post links', xml.includes('https://t.me/mychannel/102') && xml.includes('https://t.me/mychannel/101'));
  check('allowed tag kept', xml.includes('<b>world</b>'));
  check('https href kept (escaped)', xml.includes('href="https://example.com/path?a=1&amp;b=2"'));
  check('internal href dropped, text kept', !xml.includes('href="/mychannel/101"') && xml.includes('Second post'));
  check('ampersand escaped in description', xml.includes('Hello world &amp; friends site'));
  check('pubDate present', /<pubDate>[^<]+<\/pubDate>/.test(xml));
  check('image media tag', xml.includes('<media:content url="https://cdn.example/photo1.jpg"'));
  check('self link', xml.includes('rel="self"'));
  check('creator falls back to channel title', xml.includes('<dc:creator>My Channel</dc:creator>'));

  const channel = db.channels.get('mychannel');
  check('channel persisted in D1', channel?.title === 'My Channel' && channel?.username === 'mychannel');
  check('feed token generated', typeof channel?.feed_token === 'string' && channel.feed_token.length > 0);
  check('posts persisted in D1', db.posts.has('mychannel:102') && db.posts.has('mychannel:101'));
  check('post text stripped of tags', db.posts.get('mychannel:102')?.text === 'Hello world & friends site',
    JSON.stringify(db.posts.get('mychannel:102')?.text));
}

console.log('\n3. Atom rendering');
{
  const res = await call('/atom/mychannel?key=s3cret-key');
  const atom = await res.text();
  check('content-type is atom+xml', (res.headers.get('content-type') || '').includes('application/atom+xml'));
  check('has feed root', atom.includes('<feed xmlns="http://www.w3.org/2005/Atom">'));
  check('has entries', count(atom, '<entry>') === 2);
  check('entry id = permalink', atom.includes('<id>https://t.me/mychannel/102</id>'));
  check('entry content html', atom.includes('<content type="html">') && atom.includes('<b>world</b>'));
}

console.log('\n4. Channel ref forms + invalid refs');
{
  check('@username accepted', (await call('/rss/@mychannel?key=s3cret-key')).status === 200);
  check('percent-encoded @ accepted', (await call('/rss/%40mychannel?key=s3cret-key')).status === 200);
  check('t.me URL accepted', (await call(`/rss/${encodeURIComponent('https://t.me/mychannel')}?key=s3cret-key`)).status === 200);
  check('t.me/s URL accepted', (await call(`/rss/${encodeURIComponent('https://t.me/s/mychannel')}?key=s3cret-key`)).status === 200);
  check('numeric ref rejected → 400', (await call('/rss/123456789?key=s3cret-key')).status === 400);
  check('c/<id> ref rejected → 400', (await call('/rss/c/123456789?key=s3cret-key')).status === 400);
}

console.log('\n5. Feed options (limit/days/pages/refresh)');
{
  const limited = await (await call('/rss/mychannel?key=s3cret-key&limit=1')).text();
  check('?limit=1 → newest only', count(limited, '<item>') === 1 && limited.includes('mychannel/102') && !limited.includes('Second post'));

  const narrow = await (await call('/rss/mychannel?key=s3cret-key&days=1')).text();
  check('?days=1 → recent only', count(narrow, '<item>') === 1 && narrow.includes('Hello world'));

  const capped = await (await call('/rss/mychannel?key=s3cret-key&limit=999999')).text();
  check('?limit capped at stored posts', count(capped, '<item>') === 2);

  let before = previewFetches.length;
  const refreshed = await call('/rss/mychannel?key=s3cret-key&refresh=1&pages=2');
  check('?refresh=1&pages=2 rescrapes 2 pages', previewFetches.length - before === 2,
    `fetches ${previewFetches.length - before}`);
  check('refresh → 200 with 2 items', refreshed.status === 200 && count(await refreshed.clone().text(), '<item>') === 2);

  resetCache();
  before = previewFetches.length;
  await call('/rss/mychannel?key=s3cret-key');
  await call('/rss/mychannel?key=s3cret-key');
  check('fresh channel + cached default feed → no rescrape', previewFetches.length === before,
    `fetches ${previewFetches.length - before}`);
}

console.log('\n6. /feeds + per-channel token feeds');
{
  const list = await call('/feeds?key=s3cret-key');
  const data = await list.json();
  check('/feeds → 200', list.status === 200);
  check('lists 1 channel so far', data.count === 1 && data.channels.length === 1, JSON.stringify(data.count));

  const ch = data.channels[0];
  check('channel fields', ch.username === 'mychannel' && ch.title === 'My Channel' && ch.key === 'mychannel');
  check('token matches D1 row', ch.token === db.channels.get('mychannel')?.feed_token);
  check('rss by_token URL', ch.rss.by_token === `${ORIGIN}/rss/:${ch.token}`, ch.rss.by_token);
  check('atom by_token URL', ch.atom.by_token === `${ORIGIN}/atom/:${ch.token}`, ch.atom.by_token);
  check('rss by_name URL', ch.rss.by_name === `${ORIGIN}/rss/mychannel?key=YOUR_KEY`, ch.rss.by_name);

  const tokenRss = await (await call(`/rss/:${ch.token}`)).text();
  check('token RSS without API key → 200, 2 items', count(tokenRss, '<item>') === 2);
  const tokenAtom = await call(`/atom/:${ch.token}`);
  check('token Atom without API key → 200', tokenAtom.status === 200);
  check('wrong token → 401', (await call('/rss/:deadbeefdeadbeef')).status === 401);

  const tokenLimited = await (await call(`/rss/:${ch.token}?limit=1`)).text();
  check('token URL honours ?limit=', count(tokenLimited, '<item>') === 1);
  const tokenNarrow = await (await call(`/rss/:${ch.token}?days=1`)).text();
  check('token URL honours ?days=', count(tokenNarrow, '<item>') === 1 && tokenNarrow.includes('Hello world'));

  const before = previewFetches.length;
  const tokenRefreshed = await call(`/rss/:${ch.token}?refresh=1&pages=1`);
  check('token URL honours ?refresh=1&pages=1', tokenRefreshed.status === 200 && previewFetches.length - before === 1,
    `fetches ${previewFetches.length - before}`);
}

console.log('\n7. Methods, unknown routes, removed routes');
{
  check('POST /rss/<channel> → 405', (await call('/rss/mychannel?key=s3cret-key', { method: 'POST' })).status === 405);
  check('POST /feeds → 405', (await call('/feeds?key=s3cret-key', { method: 'POST' })).status === 405);
  check('unknown route with key → 404', (await call('/nothing?key=s3cret-key')).status === 404);
  check('unknown route without key → 401', (await call('/nothing')).status === 401);
  check('unknown channel → 404', (await call('/rss/unknownchannel?key=s3cret-key')).status === 404);
  check('removed /hook route → 404 with key',
    (await call('/hook/some-secret?key=s3cret-key', { method: 'POST', body: '{}' })).status === 404);
  check('removed /admin/backfill route → 404 with key',
    (await call('/admin/backfill?key=s3cret-key', { method: 'POST', body: '{}' })).status === 404);
}

console.log('\n8. Retention window (FEED_DAYS=180)');
{
  const res = await call('/rss/oldchannel?key=s3cret-key');
  const body = await res.text();
  check('feed includes recent post', body.includes('Recent post'));
  check('feed excludes ancient post', !body.includes('Ancient post'));
  check('feed has exactly 1 item', count(body, '<item>') === 1, `got ${count(body, '<item>')}`);
  check('ancient post not stored in D1', !db.posts.has('oldchannel:10'));
  check('recent post stored in D1', db.posts.has('oldchannel:11'));

  const narrow = await (await call('/rss/oldchannel?key=s3cret-key&days=1')).text();
  check('?days=1 still serves a 1-hour-old post', narrow.includes('Recent post'));

  const wide = await (await call('/rss/oldchannel?key=s3cret-key&days=3650')).text();
  check('?days=3650 cannot resurrect unstored posts', !wide.includes('Ancient post'));

  const data = await (await call('/feeds?key=s3cret-key')).json();
  const names = data.channels.map((c) => c.username).sort();
  check('/feeds now lists both channels', JSON.stringify(names) === '["mychannel","oldchannel"]', JSON.stringify(names));
  const old = data.channels.find((c) => c.username === 'oldchannel');
  const oldToken = await (await call(`/rss/:${old.token}`)).text();
  check('oldchannel token feed → recent only', count(oldToken, '<item>') === 1 && oldToken.includes('Recent post'));
}

console.log('\n9. Scheduled cleanup (cron)');
{
  const tokensBefore = new Map([...db.channels].map(([k, c]) => [k, c.feed_token]));
  db.posts.set('mychannel:999', {
    chan: 'mychannel', id: 999, chat_id: '', date: '2020-01-01T00:00:00.000Z',
    link: 'https://t.me/mychannel/999', text: 'Ancient', html: '', author: '', image: null, file_id: null, source: 'preview',
  });

  await worker.scheduled({}, { ...env, MAX_POSTS: '1' }, ctx);
  await flush();

  check('cleanup removes posts older than FEED_DAYS', !db.posts.has('mychannel:999'));
  check('cleanup caps posts per channel (newest kept)',
    db.posts.has('mychannel:102') && !db.posts.has('mychannel:101') && db.posts.has('oldchannel:11'));
  check('cleanup keeps channel rows / tokens stable',
    [...db.channels].every(([k, c]) => c.feed_token === tokensBefore.get(k)));

  resetCache();
  const body = await (await call('/rss/mychannel?key=s3cret-key')).text();
  check('feed after cleanup serves newest post only', count(body, '<item>') === 1 && body.includes('mychannel/102'));
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
