// ==UserAdapter==
// @name         V2EX topics
// @domain       www.v2ex.com
// ==/UserAdapter==

// Post a topic to a V2EX node as you, and read your topics and the replies to a topic, in a signed-in tab.
//
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/v2ex.js post -a node=<node> -a title="..." [-a text="..."] [-a syntax=default|markdown]
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/v2ex.js recent [-a limit=10]
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/v2ex.js replies -a topic=<url or id> [-a limit=10]
//
// recent and replies only read, on any www.v2ex.com page. recent lists your latest topics, newest first, with id, url, date, node, title, replies (how many) and text; it reads the first page of your topics, so it never goes past about 20 whatever limit is. replies lists the newest replies to a topic, oldest of them first, with id, author, date and text, and mine marking yours.
//
// post publishes a topic to the node named by node, the last part of its address (create for https://www.v2ex.com/go/create), and returns its id and url, with the node and title V2EX stored. title is required, up to 120 characters. text is the body, optional, up to 20000 characters. syntax is how V2EX reads the text: markdown (the default, and the write page's own), or default, which keeps every line break as typed and turns bare URLs into links, so a list of links stays one per line. In both, a YouTube link alone on its line becomes an embedded player.
//
// post works on any www.v2ex.com page, not only the write page. How it works: it asks /poll_once for the one-time code V2EX's own write page asks for, then sends the form that page sends (title, syntax, content, node_name, once) to /write; the code is never returned or logged. V2EX answers a published topic with a redirect to /t/<id>. It answers a refusal (no title, an expired code, a node you can't post in) with the write page again and the reasons in its problem box, which post passes on. recent reads your topics page, and it, replies and the node check use V2EX's public API (/api/...), which needs no token. These are V2EX's page internals, so an update can break them. The requests follow what the site sent in November 2026.
//
// post publishes immediately as you and cannot be undone from here. Agents: confirm the node, the title and the text with the user first.

const SYNTAXES = ['default', 'markdown'];

// How many items a list function returns: limit, from 1 to 50, 10 unless given.
const limitFrom = (value) => Math.min(Math.max(Math.trunc(Number(value)) || 10, 1), 50);

const iso = (seconds) => new Date(seconds * 1000).toISOString();

// The signed-in member's username, from the link to their profile in the top bar of every page.
function me() {
  const href = document.querySelector('.tools a[href^="/member/"]')?.getAttribute('href');
  if (!href) throw new Error('This tab is not signed in to V2EX.');
  return decodeURIComponent(href.slice('/member/'.length));
}

// A topic's number from its address (/t/<id>) or from the number itself.
function topicId(value) {
  const s = String(value ?? '');
  const id = /\/t\/(\d+)/.exec(s)?.[1] ?? /^\s*(\d+)\s*$/.exec(s)?.[1];
  if (!id) throw new Error('topic is required: the topic URL, e.g. -a topic=https://www.v2ex.com/t/<id>');
  return id;
}

// A GET to V2EX's public JSON API. Reads need no token.
async function getJson(path) {
  const res = await fetch(path, { credentials: 'include', headers: { Accept: 'application/json' } });
  const json = await res.json().catch(() => null);
  if (!res.ok || json === null) throw new Error(`V2EX answered ${path.split('?')[0]} with HTTP ${res.status}`);
  return json;
}

async function post(ctx) {
  me();
  const node = String(ctx.args.node ?? '').trim().toLowerCase();
  if (!/^[a-z0-9_-]+$/.test(node)) throw new Error('node is required: the last part of its address, such as create for https://www.v2ex.com/go/create');
  const title = String(ctx.args.title ?? '').trim();
  if (!title) throw new Error('title is required');
  if (title.length > 120) throw new Error(`title is ${title.length} characters; V2EX takes at most 120`);
  const text = String(ctx.args.text ?? '').replace(/\r\n?/g, '\n').trim();
  if (text.length > 20000) throw new Error(`text is ${text.length} characters; V2EX takes at most 20000`);
  const syntax = String(ctx.args.syntax ?? 'markdown').trim().toLowerCase();
  if (!SYNTAXES.includes(syntax)) throw new Error('syntax is default or markdown');
  const found = await getJson(`/api/nodes/show.json?name=${encodeURIComponent(node)}`).catch(() => null);
  if (found?.name !== node) throw new Error(`V2EX has no node named ${node}. Use the last part of the node's address, such as create for https://www.v2ex.com/go/create.`);

  // The code the write page fetches just before it submits. It is good for one form.
  const fresh = await fetch('/poll_once', { cache: 'no-store', credentials: 'include' });
  const once = (await fresh.text()).trim();
  if (!fresh.ok || !/^\d+$/.test(once)) throw new Error('V2EX gave no one-time code for the post. Reload the page, signed in, and retry.');
  const res = await fetch('/write', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title, syntax, content: text, node_name: node, once }),
  });
  const id = res.redirected ? /\/t\/(\d+)/.exec(res.url)?.[1] : null;
  if (!res.ok || !id) {
    const page = new DOMParser().parseFromString(await res.text(), 'text/html');
    const items = [...page.querySelectorAll('.problem li')].map((li) => li.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const box = page.querySelector('.problem')?.textContent.replace(/\s+/g, ' ').trim();
    throw new Error(`V2EX did not publish the topic: ${items.join('; ') || box || `HTTP ${res.status}`}`);
  }
  // A failed lookup leaves the request's own node and title: the topic is already up, so post must not fail.
  const [topic] = await getJson(`/api/topics/show.json?id=${id}`).catch(() => []);
  return { id: Number(id), url: `https://www.v2ex.com/t/${id}`, node: topic?.node?.name ?? node, title: topic?.title ?? title, syntax };
}

async function recent(ctx) {
  // The ids come from your topics page, which shows a topic the moment it is up. The API's list of a member's topics is cached: it still lacked a topic that had been up for a few minutes, so a check for what is already posted can't rest on it.
  const res = await fetch(`/member/${encodeURIComponent(me())}/topics`, { credentials: 'include' });
  if (!res.ok) throw new Error(`V2EX answered your topics page with HTTP ${res.status}`);
  const page = new DOMParser().parseFromString(await res.text(), 'text/html');
  const ids = [...page.querySelectorAll('#Main .cell.item a.topic-link')]
    .map((a) => /\/t\/(\d+)/.exec(a.getAttribute('href'))?.[1])
    .filter(Boolean)
    .slice(0, limitFrom(ctx.args.limit));
  const topics = await Promise.all(ids.map((id) => getJson(`/api/topics/show.json?id=${id}`).then(([topic]) => topic)));
  return topics
    .filter(Boolean)
    .map((t) => ({ id: t.id, url: `https://www.v2ex.com/t/${t.id}`, date: iso(t.created), node: t.node?.name, title: t.title, replies: t.replies, text: t.content }));
}

async function replies(ctx) {
  const id = topicId(ctx.args.topic);
  const name = me();
  const list = await getJson(`/api/replies/show.json?topic_id=${id}`);
  return {
    topic: Number(id),
    replies: list
      .slice(-limitFrom(ctx.args.limit))
      .map((r) => ({ id: r.id, author: r.member?.username, mine: r.member?.username === name, date: iso(r.created), text: r.content })),
  };
}
