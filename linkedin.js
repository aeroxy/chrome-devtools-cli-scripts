// ==UserAdapter==
// @name         LinkedIn posts and comments
// @domain       www.linkedin.com
// ==/UserAdapter==

// Post and comment on LinkedIn as you, by driving LinkedIn's own composer and comment box in a signed-in tab.
//
//   chrome-devtools --target <name> navigate https://www.linkedin.com/feed/
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/linkedin.js prepare
//   chrome-devtools --target <name> fill '#li-media' clip.mp4
//   chrome-devtools --target <name> select-page
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/linkedin.js post -a text="..."
//   chrome-devtools --target <name> navigate <url from post>
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/linkedin.js comment -a post=<url from post> -a text="..."
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/linkedin.js prepare
//   chrome-devtools --target <name> fill '#li-media' picture.png
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/linkedin.js comment -a post=<url from post> [-a text="..."]
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/linkedin.js comments -a post=<url>
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/linkedin.js recent [-a limit=10]
//
// recent and comments only read, through LinkedIn's own API, from any LinkedIn page. recent lists your latest posts, newest first, with id, url, date and text, leaving out reposts of other people's posts. comments lists a post's comments with id, url, author, date and text, marking yours with mine.
//
// prepare adds a hidden file input for fill to put one image or video in, on any LinkedIn page. A text-only post or comment needs no prepare, fill or select-page.
//
// post runs on the feed. It opens the Start a post composer, attaches the file in #li-media if there is one, puts text in, presses Post, and returns the post's id and url once LinkedIn has added the post to your feed, which for a video is after LinkedIn has uploaded and processed it. It empties the input, so posting again needs a new fill. It leaves the composer's audience and comment settings as LinkedIn shows them (Anyone for both, in testing). Each line of text is a line of the post, blank lines included: post builds the lines in LinkedIn's editor, which keeps the blank lines that pasting into the composer drops. LinkedIn links hashtags and web addresses itself. An @name at the start of a line or after a space becomes a tag, as picking it from LinkedIn's suggestions does: post types it into the editor a letter at a time and takes the suggestion whose name, in letters and digits, is the handle (@subquadratic is the company Subquadratic), and returns them as tags. If LinkedIn suggests no such name, post discards the composer and stops before posting, naming what LinkedIn suggested; write the name without @ to keep it plain. An @ after anything else, as in (@name or a@b.com, stays plain, as LinkedIn suggests nothing there. LinkedIn's media editor loads a file only while its tab is showing, so post refuses to attach one in a background tab: run select-page first.
//
// comment runs on the post's own page and returns the comment's id and url. It keeps line breaks in text, blank lines included. With an image in #li-media it attaches that image to the comment (LinkedIn takes one per comment) and empties the input; the text is then optional. Pass the post's URL as post: comment checks it against the page so it can't comment on the wrong post. LinkedIn moved its post page to its newer web app in December 2026; comment and comments handle that page, and the older one too in case LinkedIn still serves it.
//
// How recent and comments work: they ask LinkedIn's API (/voyager/api/) what LinkedIn's own pages ask it, with GET requests only. Like LinkedIn's web app, they send the JSESSIONID cookie's value as the csrf-token header; they never return or store it.
//
// How post and comment work: both functions put the text in through LinkedIn's own editors (TipTap in the composer and in the newer post page's comment box, Quill in the older one's) and press LinkedIn's own buttons, so LinkedIn's code sends every request and adds its tokens; this file never reads tokens or cookies. To attach a file, post hands it to the file input LinkedIn's media editor clicks open, and comment to the one its Share photo button clicks open, instead of letting the file chooser open. To learn the new post's id, post watches the requests the page sends after Post and reads only the id from the one that adds the post to your feed. These are LinkedIn's page internals, so a LinkedIn update can break them. They follow LinkedIn's web app as of November 2026.
//
// post and comment publish immediately as you, publicly, and cannot be undone from here. Agents: confirm the text, any image or video, and the post to comment on with the user first.

const INPUT_ID = 'li-media';
// The screen that holds the Start a post composer.
const COMPOSER = 'com.linkedin.sdui.flagshipnav.sharing.ShareCompose';
// How long post waits for LinkedIn to finish a post, which for a long video includes uploading and processing it.
const PUBLISH_MINUTES = 10;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Checks four times a second until check returns something, or fails with message after the given seconds.
async function until(check, seconds, message) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(message);
    await sleep(250);
  }
}

const label = (el) => (el.getAttribute('aria-label') || el.innerText || '').trim();
const button = (root, name) => root && [...root.querySelectorAll('button')].find((b) => label(b) === name);
const enabled = (b) => (b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' ? b : null);
const composer = () => document.querySelector(`[data-sdui-screen="${COMPOSER}"]`)?.closest('dialog[open]');
// The media editor opens over the composer and leaves with Next.
const mediaEditor = () => [...document.querySelectorAll('dialog[open]')].find((d) => button(d, 'Next'));
const plain = (value) => String(value ?? '').replace(/\r\n?/g, '\n').trim();

// An @name in text, to become a tag: @ at the start of a line or after a space, then letters, digits, dots, dashes and underscores, not ending in a dot or dash. LinkedIn suggests names only there (its allowedPrefixes), so an @ after anything else, as in (@name or a@b.com, stays plain text.
const MENTION = /(^|[  \n])@([\p{L}\p{N}](?:[\p{L}\p{N}_.-]*[\p{L}\p{N}_])?)/gu;
// Stands in for each tag while the lines go in, so that each tag can then be made in its place. An invisible separator, which no post text has.
const MARK = '⁣';
// Letters and digits only, lowercased, to match a handle to the name LinkedIn suggests: @subquadratic is Subquadratic, @googledeepmind is Google DeepMind.
const squash = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function startButton() {
  const start = document.querySelector('[aria-label="Start a post"]')?.closest('[role="button"]');
  if (!start) throw new Error('This runs on the LinkedIn feed. Open https://www.linkedin.com/feed/ in this tab, signed in, first.');
  return start;
}

// LinkedIn asks for a file by clicking a file input of its own. While trigger is pressed, a click on a file input gets the file instead of the file chooser.
async function handOver(trigger, file, message) {
  const click = HTMLInputElement.prototype.click;
  let handed = false;
  HTMLInputElement.prototype.click = function () {
    if (this.type !== 'file') return click.apply(this, arguments);
    if (handed) return;
    handed = true;
    const files = new DataTransfer();
    files.items.add(file);
    this.files = files.files;
    this.dispatchEvent(new Event('change', { bubbles: true }));
  };
  try {
    trigger.click();
    await until(() => handed, 20, message);
  } finally {
    HTMLInputElement.prototype.click = click;
  }
}

async function attach(file) {
  const media = button(composer(), 'Media');
  if (!media) throw new Error("LinkedIn's composer has no Media button. Discard the post in LinkedIn and retry.");
  await handOver(media, file, "LinkedIn's media editor didn't ask for a file. Discard the post in LinkedIn and retry.");
  const next = await until(() => enabled(button(mediaEditor(), 'Next')), 120, `LinkedIn's media editor didn't finish loading ${file.name}. LinkedIn takes JPEG, PNG, GIF, WebP, AVIF and BMP images and common video formats.`);
  next.click();
  await until(() => !mediaEditor() && composer(), 30, "LinkedIn's media editor didn't close. Check the tab.");
}

// Puts text in LinkedIn's editor, one paragraph per line as pressing Enter makes (the composer sends paragraphs joined by a newline), with each @name made a tag in its place. Returns the tags.
async function compose(editor, text) {
  const handles = [];
  const marked = text.replace(MENTION, (_, before, handle) => {
    handles.push(handle);
    return `${before}${MARK}${handles.length}${MARK}`;
  });
  editor
    .chain()
    .clearContent(true)
    .insertContent(marked.split('\n').map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })))
    .run();
  if (handles.length) await sleep(800);
  const tags = [];
  for (const [i, handle] of handles.entries()) tags.push({ handle, name: await tag(editor, `${MARK}${i + 1}${MARK}`, handle) });
  return tags;
}

// Closes the composer and discards what's in it, so a post that stopped leaves no draft behind.
async function discard() {
  button(composer(), 'Dismiss')?.click();
  const prompt = await until(() => [...document.querySelectorAll('dialog[open]')].find((d) => /Save this post as a draft/.test(d.innerText)) || (!composer() && 'closed'), 10, '').catch(() => null);
  if (prompt && prompt !== 'closed') [...prompt.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Discard')?.click();
  await until(() => !composer(), 10, "LinkedIn's composer didn't close. Discard the post in the tab.").catch(() => {});
}

// Makes the tag for handle where the mark for it stands, as picking from LinkedIn's suggestions does: types @ and the handle into the editor a letter at a time, moves to the suggestion whose name matches the handle with ArrowDown, and takes it with Enter. LinkedIn searches as the query changes, not on text put in at once, and its list needs a moment after the @ to open: typed straight on, no list came. A click on a suggestion closes the composer instead. Returns the name LinkedIn tagged.
async function tag(editor, mark, handle) {
  let from = -1;
  editor.state.doc.descendants((node, pos) => {
    if (from < 0 && node.isText && node.text.includes(mark)) from = pos + node.text.indexOf(mark);
  });
  if (from < 0) throw new Error(`Lost the place for @${handle} in LinkedIn's editor. Discard the post in LinkedIn and retry.`);
  editor.chain().focus().setTextSelection({ from, to: from + mark.length }).deleteSelection().run();
  await sleep(500);
  editor.chain().focus().insertContent('@').run();
  await sleep(700);
  for (const c of handle) {
    editor.chain().focus().insertContent(c).run();
    await sleep(200);
  }
  const options = () => [...(composer()?.querySelectorAll('[role="listbox"] [role="option"]') ?? [])];
  const name = (o) => o.innerText.split('\n')[0].trim();
  const want = squash(handle);
  let seen = [];
  const match = await until(() => {
    seen = options().map(name);
    return options().find((o) => squash(name(o)) === want);
  }, 10, '').catch(() => null);
  if (!match) throw new Error(`LinkedIn suggests no one named @${handle}${seen.length ? `: it suggests ${seen.join(', ')}` : ''}. Nothing was posted. Use the handle that matches the name on LinkedIn, or write the name without @ to keep it plain text.`);
  const key = (k) => editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: k, bubbles: true, cancelable: true }));
  // LinkedIn can redraw the list as later search results arrive, leaving the option found above detached, so let it settle and look the option up afresh before each key.
  const live = () => options().find((o) => squash(name(o)) === want);
  await sleep(1500);
  for (let i = 0; i <= options().length && live()?.getAttribute('aria-selected') !== 'true'; i++) {
    key('ArrowDown');
    await sleep(150);
  }
  const current = live();
  // Read before Enter: the list then closes, and a detached option's text runs its lines together.
  const tagged = name(current ?? match);
  if (current?.getAttribute('aria-selected') !== 'true') throw new Error(`Couldn't move to ${tagged} in LinkedIn's suggestions. Nothing was posted.`);
  const before = mentions(editor);
  key('Enter');
  await until(() => mentions(editor) > before, 5, `LinkedIn didn't tag ${tagged}. Nothing was posted.`);
  return tagged;
}

const mentions = (editor) => {
  let n = 0;
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'mention') n++;
  });
  return n;
};

// Resolves with the activity id of the next post the page adds to the top of the feed, read from the request it sends for that.
function watchFeed() {
  const original = window.fetch;
  let found;
  const added = new Promise((resolve) => {
    found = resolve;
  });
  const watcher = function (resource, init) {
    if (String(resource?.url ?? resource).includes('addUpdateToFeedListRequest') && typeof init?.body === 'string') {
      const id = /"activityId":"(\d+)"/.exec(init.body)?.[1];
      if (id) found(id);
    }
    return original.apply(this, arguments);
  };
  window.fetch = watcher;
  return {
    added,
    stop: () => {
      if (window.fetch === watcher) window.fetch = original;
    },
  };
}

// Adds the hidden file input that fill puts the image or video in. It lasts until the page reloads.
async function prepare() {
  if (location.hostname !== 'www.linkedin.com') throw new Error('This runs on LinkedIn. Open the feed or the post in this tab, signed in, first.');
  if (!document.getElementById(INPUT_ID)) {
    document.body.append(Object.assign(document.createElement('input'), { type: 'file', id: INPUT_ID, accept: 'image/*,video/*', hidden: true }));
  }
  return { selector: `#${INPUT_ID}` };
}

async function post(ctx) {
  const text = plain(ctx.args.text);
  const input = document.getElementById(INPUT_ID);
  const file = input?.files?.[0];
  if (!text && !file) throw new Error(`Pass text, or put an image or video in #${INPUT_ID} with prepare and fill, or both`);
  if (file && !/^(image|video)\//.test(file.type)) throw new Error(`LinkedIn posts take an image or a video; this file's type is ${file.type || 'unknown'}`);
  if (file && document.visibilityState !== 'visible') throw new Error("LinkedIn's media editor loads a file only while its tab is showing. Run select-page for this target, with Chrome not hidden behind other windows, then post again.");
  const start = startButton();
  if (composer()) throw new Error("LinkedIn's composer is already open in this tab. Post or discard what's in it first.");

  start.click();
  const editor = await until(() => composer()?.querySelector('.tiptap.ProseMirror[role="textbox"]')?.editor, 20, "LinkedIn's composer didn't open. Reload the feed and retry.");
  if (!editor.isEmpty) throw new Error('LinkedIn opened the composer with a saved draft in it. Post or discard the draft in LinkedIn first.');
  if (file) await attach(file);
  let tags;
  try {
    tags = await compose(editor, text);
  } catch (e) {
    await discard();
    throw e;
  }
  const send = await until(() => enabled(button(composer(), 'Post')), 20, 'LinkedIn kept Post disabled. Check the composer in the tab: the text may be over its length limit.');

  const feed = watchFeed();
  try {
    send.click();
    await until(() => !composer(), 60, "LinkedIn didn't take the post: its composer is still open. Check the tab.");
    const id = await Promise.race([
      feed.added,
      sleep(PUBLISH_MINUTES * 60 * 1000).then(() => {
        throw new Error(`LinkedIn hadn't finished the post after ${PUBLISH_MINUTES} minutes. Look for it on your profile before posting again.`);
      }),
    ]);
    if (input) input.value = '';
    return { id: `urn:li:activity:${id}`, url: `https://www.linkedin.com/feed/update/urn:li:activity:${id}/`, text, media: file ? file.name : null, tags };
  } finally {
    feed.stop();
  }
}

// A post's id from its URL: /feed/update/urn:li:activity:<id>/ (or ugcPost or share), or /posts/<name>_<words>-activity-<id>-<code>/.
function postId(value) {
  if (typeof value === 'number') throw new Error('Pass the post URL: the CLI turns a bare 19-digit id into a rounded number.');
  const id = /(?:activity|ugcPost|share)[:-](\d+)/.exec(String(value ?? ''))?.[1];
  if (!id) throw new Error('post is required: the post URL, e.g. -a post=https://www.linkedin.com/feed/update/urn:li:activity:<id>/');
  return id;
}

// A comment's link as LinkedIn's Copy link to comment writes it: the post's thread, then the comment in two forms, parentheses encoded. A link with only commentUrn didn't show the comment.
function commentUrl(urn) {
  const [, thread, commentId] = /^urn:li:comment:\((\w+:\d+),(\d+)\)$/.exec(urn) ?? [];
  if (!thread) return null;
  const encode = (value) => encodeURIComponent(value).replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `https://www.linkedin.com/feed/update/urn:li:${thread}?commentUrn=${encode(urn)}&dashCommentUrn=${encode(`urn:li:fsd_comment:(${commentId},urn:li:${thread})`)}`;
}

// The newer post page's comment box: its TipTap editor, and the part of the page that holds the box's buttons. Found afresh each time, because the page re-renders the box as it changes.
function commentBox() {
  const box = document.querySelector('[aria-label="Text editor for creating comment"]');
  let area = box;
  while (area && !button(area, 'Share photo')) area = area.parentElement;
  return box?.editor && area ? { box, area } : null;
}

// A GET from LinkedIn's API, as its web app makes it: the csrf-token header is the JSESSIONID cookie's value, which LinkedIn keeps readable to scripts for this. Returns the normalized JSON, whose entities are in included.
async function voyager(path) {
  if (location.hostname !== 'www.linkedin.com') throw new Error('This runs on LinkedIn. Open any www.linkedin.com page in this tab, signed in, first.');
  const token = /(?:^|;\s*)JSESSIONID="?([^";]+)"?/.exec(document.cookie)?.[1];
  if (!token) throw new Error("This tab isn't signed in to LinkedIn (no JSESSIONID cookie). Sign in and retry.");
  const res = await fetch(`/voyager/api/${path}`, {
    credentials: 'include',
    headers: { 'csrf-token': token, accept: 'application/vnd.linkedin.normalized+json+2.1', 'x-restli-protocol-version': '2.0.0' },
  });
  if (!res.ok) throw new Error(`LinkedIn's API answered ${res.status} to ${path.split('?')[0]}. LinkedIn may have changed it, and this adapter needs updating.`);
  return res.json();
}

// The entities of one type in an API answer, by the end of their $type (".UpdateV2", ".Comment").
const included = (doc, type) => (doc.included ?? []).filter((x) => x.$type?.endsWith(type));

// The newer post page's comments, each a block whose componentkey carries the comment's urn.
const COMMENT_KEY = 'replaceableComment_';
const newComments = () => [...document.querySelectorAll(`[componentkey^="${COMMENT_KEY}urn:li:comment:"]`)];
const urnOf = (el) => el.getAttribute('componentkey').slice(COMMENT_KEY.length);

// The post page's comment box and the post it belongs to, checked against the post named in value so nothing runs on the wrong post. On the newer page that's { id }; on the older one, its comment form and thread.
async function postPage(value) {
  const id = postId(value);
  const found = await until(() => document.querySelector('form.comments-comment-box__form') ?? commentBox(), 15, `This runs on the post's page. Open ${value} in this tab first.`);
  if (!(found instanceof HTMLFormElement)) {
    if (!location.href.includes(id)) throw new Error(`This tab shows ${location.href}, not post ${id}. Open that post's page first.`);
    return { id };
  }
  const form = found;
  const thread = form.closest('[data-urn]');
  if (!thread) throw new Error("This page's comment box isn't the one this adapter knows. LinkedIn has changed its post page and this adapter needs updating.");
  if (!location.href.includes(id) && !thread.dataset.urn.includes(id)) throw new Error(`This tab shows ${thread.dataset.urn}, not post ${id}. Open that post's page first.`);
  return { form, thread };
}

const commentsIn = (thread) => [...thread.querySelectorAll('[data-id^="urn:li:comment:"]')];

// How many items a list function returns: limit, from 1 to 50, 10 unless given.
const limitFrom = (value) => Math.min(Math.max(Math.trunc(Number(value)) || 10, 1), 50);

// Your latest posts, newest first, from LinkedIn's API: the share feed your profile's Activity shows, which also holds reposts. A repost of someone else's post has them as its actor, so your own posts are the ones whose actor is you. The API doesn't list them strictly by date, so they are sorted by id: LinkedIn's post ids start with their creation time in milliseconds, shifted 22 bits.
async function recent(ctx) {
  const limit = limitFrom(ctx.args.limit);
  const me = await voyager('me');
  const actor = `urn:li:member:${me.data.plainId}`;
  const profile = included(me, '.MiniProfile')[0]?.dashEntityUrn;
  if (!profile) throw new Error("LinkedIn's API didn't say who you are. LinkedIn may have changed it, and this adapter needs updating.");
  const posts = new Map();
  // Pages of 50 until there are enough of your own posts, the feed runs out, or four pages have gone by.
  for (let start = 0; start < 200 && posts.size < limit; start += 50) {
    const feed = await voyager(`identity/profileUpdatesV2?q=memberShareFeed&profileUrn=${encodeURIComponent(profile)}&count=50&start=${start}`);
    for (const update of included(feed, '.UpdateV2')) {
      const id = /urn:li:activity:(\d+)/.exec(update.updateMetadata?.urn ?? '')?.[1];
      if (id && update.actor?.urn === actor && !posts.has(id)) posts.set(id, update.commentary?.text?.text ?? '');
    }
    if ((feed.data?.['*elements'] ?? []).length < 50) break;
  }
  return [...posts]
    .sort(([a], [b]) => (BigInt(b) > BigInt(a) ? 1 : -1))
    .slice(0, limit)
    .map(([id, text]) => ({ id: `urn:li:activity:${id}`, url: `https://www.linkedin.com/feed/update/urn:li:activity:${id}/`, date: new Date(Number(BigInt(id) >> 22n)).toISOString(), text }));
}

// A post's comments, from LinkedIn's API, in the order LinkedIn ranks them. mine marks yours (LinkedIn's own SELF), author is the commenter's name, and url opens the comment. The post can be named by any of its links: an activity, ugcPost or share URL.
async function comments(ctx) {
  postId(ctx.args.post); // the same checks and messages as comment
  const [, kind, id] = /(activity|ugcPost|share)[:-](\d+)/.exec(String(ctx.args.post));
  const thread = `urn:li:${kind}:${id}`;
  const found = [];
  const names = new Map();
  for (let start = 0; start < 1000; start += 100) {
    const doc = await voyager(`feed/comments?q=comments&updateId=${encodeURIComponent(thread)}&count=100&start=${start}`);
    for (const p of included(doc, '.MiniProfile')) names.set(p.entityUrn, [p.firstName, p.lastName].filter(Boolean).join(' '));
    for (const c of included(doc, '.MiniCompany')) names.set(c.entityUrn, c.name);
    const page = included(doc, '.Comment');
    found.push(...page);
    if (page.length < 100 || found.length >= (doc.data?.paging?.total ?? 0)) break;
  }
  return {
    post: thread,
    comments: found.map((c) => ({
      id: c.urn,
      url: commentUrl(c.urn),
      author: names.get(c.commenter?.['*miniProfile'] ?? c.commenter?.['*miniCompany']) ?? null,
      mine: c.commenter?.distance?.value === 'SELF',
      date: c.createdTime ? new Date(c.createdTime).toISOString() : null,
      text: c.commentV2?.text ?? '',
    })),
  };
}

// Comments on the newer post page: the image first, through the box's Share photo button, then the text, then Comment. The new comment is the one that wasn't on the page before.
async function commentNew(id, text, input) {
  const file = input?.files?.[0];
  if (!text && !file) throw new Error(`Pass text, or put an image in #${INPUT_ID} with prepare and fill, or both`);
  if (file && !file.type.startsWith('image/')) throw new Error(`A LinkedIn comment takes an image; this file's type is ${file.type || 'unknown'}`);
  const before = new Set(newComments().map(urnOf));
  if (file) {
    const share = button(commentBox().area, 'Share photo');
    await handOver(share, file, "LinkedIn's comment box didn't ask for a photo. Reload the post's page and retry.");
    // The photo shows in the box with a button to remove it.
    await until(() => commentBox()?.area.querySelector('img[src^="blob:"], img[src^="data:"]') || enabled(button(commentBox()?.area, 'Comment')), 30, `LinkedIn's comment box didn't take ${file.name}. Check the box in the tab.`);
  }
  if (text) {
    commentBox()
      .box.editor.chain()
      .focus()
      .clearContent(true)
      .insertContent(text.split('\n').map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })))
      .run();
  }
  // As in the older box, give the box a moment to pass its content on before pressing Comment.
  await sleep(1000);
  const send = await until(() => enabled(button(commentBox()?.area, 'Comment')), 30, "LinkedIn didn't offer its Comment button. Check the comment box in the tab.");
  send.click();
  const created = await until(() => newComments().find((c) => !before.has(urnOf(c))), 60, "LinkedIn didn't show the new comment within a minute. Reload the post's page to check before commenting again.");
  if (input) input.value = '';
  const urn = urnOf(created);
  return { post: `urn:li:activity:${id}`, comment: urn, url: commentUrl(urn), text, media: file ? file.name : null };
}

async function comment(ctx) {
  const text = plain(ctx.args.text);
  const page = await postPage(ctx.args.post);
  if (!page.thread) return commentNew(page.id, text, document.getElementById(INPUT_ID));
  if (!text) throw new Error('text is required');
  const { form, thread } = page;
  const quill = form.querySelector('.ql-container')?.__quill;
  if (!quill) throw new Error("This page's comment box isn't the one comment knows. LinkedIn has changed its post page and this adapter needs updating.");

  const comments = () => commentsIn(thread);
  const before = new Set(comments().map((c) => c.dataset.id));
  quill.setText(text, 'user');
  // The comment box passes its text on to the Comment button's code 300 ms after the last change. Pressing sooner could send an empty comment.
  await sleep(1000);
  // The Comment button appears once the box has text. It has no type attribute, so it submits the form by default.
  const send = await until(() => enabled([...form.querySelectorAll('button')].find((b) => b.type === 'submit')), 20, "LinkedIn didn't offer its Comment button for this text. Check the comment box in the tab.");
  send.click();
  const created = await until(() => comments().find((c) => !before.has(c.dataset.id)), 60, "LinkedIn didn't show the new comment within a minute. Reload the post's page to check before commenting again.");
  return { post: thread.dataset.urn, comment: created.dataset.id, url: commentUrl(created.dataset.id), text };
}
