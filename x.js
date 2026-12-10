// ==UserAdapter==
// @name         X posts and replies
// @domain       x.com
// ==/UserAdapter==

// Post and reply on X as you, through the code X's own web app uses, in a signed-in tab.
//
//   chrome-devtools --target <name> navigate https://x.com/home
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/x.js prepare [-a count=4]
//   chrome-devtools --target <name> fill '#x-media' clip.mp4
//   chrome-devtools --target <name> fill '#x-media-2' second.png
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/x.js post -a text="..."
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/x.js reply -a to=<url from post> -a text="..."
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/x.js recent [-a limit=10]
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/x.js replies -a post=<url>
//
// recent and replies only read. recent lists your latest posts, newest first, as your profile's Posts tab does (it can show a reply of yours under your own post; reposts left out), with id, url, date, replyTo (the post it replies to, or null) and text, links expanded from t.co. replies lists the replies X shows under a post, marking yours with mine.
//
// prepare adds hidden file inputs for fill, one file each: #x-media, and with count (up to 4) #x-media-2 and so on. A text-only post needs neither prepare nor fill.
//
// post publishes text with the media in those inputs attached, in their order: up to 4 images, or one GIF or video, as X allows. It returns the post's id and url and empties the inputs, so posting again needs new fills. Hashtags, @mentions and links in text work as typed: X links them itself.
//
// reply posts a reply to a post and returns its id and url, with the media in the inputs attached the same way, and empties them. It needs text, media or both. Pass the post's URL: the CLI turns a bare 19-digit id into a rounded number. Replying to your own latest post, one after another, makes a thread.
//
// recent and replies run on any signed-in x.com page. post and reply need a page where X has loaded its composer, such as https://x.com/home or a post's page.
//
// How it works: X's web app is a React app whose router hands every page a context holding the Relay environment X runs its GraphQL through and the signed-in account. This file finds the router in React's tree and sends CreateTweet, UserOriginalsTimeline and TweetDetail through that environment's network layer, so X's own code adds the bearer token, the CSRF token, the transaction id and any other header X requires; this file never touches tokens or cookies. An operation's query id comes from X's code in the page, where the Relay compiler writes it beside the operation's name, so it follows X's current build; when the code for a page isn't loaded yet, the router loads it. Media goes up through X's own uploader, imported from the module X's composer uses, which processes and uploads the file as the composer does. These are X's internal endpoints and page internals, so an X update can break them. The requests follow what the web app sent in December 2026.
//
// post and reply publish immediately as you, publicly unless the account is protected, and cannot be undone from here. Agents: confirm the text and any media with the user first.

const INPUT_ID = 'x-media';
// The most images one post carries, as X allows. A GIF or a video goes alone.
const MAX_IMAGES = 4;
// X's uploader module holds this URL; nothing else in X's code does.
const UPLOAD_URL = 'upload.x.com/i/media/upload.json';

let found;
let loaded;

// X's router: its options.context holds relayEnvironment, viewerId and viewerScreenName. It sits on React's tree, which X renders into the document.
function app() {
  if (found) return found;
  const key = Object.keys(document).find((k) => k.startsWith('__reactContainer$'));
  const fibers = key ? [document[key]] : [];
  while (fibers.length && !found) {
    const fiber = fibers.pop();
    if (fiber.memoizedProps?.router?.options?.context?.relayEnvironment) found = fiber.memoizedProps.router;
    if (fiber.sibling) fibers.push(fiber.sibling);
    if (fiber.child) fibers.push(fiber.child);
  }
  if (!found) throw new Error("Could not find X's web app in this page. Open https://x.com/home in this tab, signed in, and retry. If that doesn't help, X has changed its web app and this adapter needs updating.");
  return found;
}

// The signed-in account's user id and handle.
function me() {
  const { viewerId, viewerScreenName } = app().options.context;
  if (!viewerId) throw new Error('This tab is not signed in to X. Sign in, open https://x.com/home, and retry.');
  return { id: viewerId, handle: viewerScreenName };
}

// The code X's page has loaded, as [url, source] pairs: its module scripts and the modules preloaded for them, which is where Vite lists every chunk it loads. Read again after the router loads more.
async function loadedCode() {
  const urls = [...new Set([...document.querySelectorAll('script[type="module"][src], link[rel="modulepreload"][href]')].map((e) => e.src || e.href))];
  loaded ??= new Map();
  await Promise.all(urls.filter((u) => !loaded.has(u)).map(async (u) => loaded.set(u, await fetch(u).then((r) => r.text(), () => ''))));
  return [...loaded];
}

// A GraphQL operation's request parameters, from X's code in the page. The Relay compiler writes each as params:{id:`…`,metadata:{},name:`CreateTweet`,operationKind:`mutation`,text:null,providedVariables:{…}}. When the operation isn't loaded and path is given, the router loads the code of the page at path first.
async function operation(name, path) {
  const pattern = new RegExp(`params:\\{id:(["'\`])([\\w-]+)\\1,metadata:\\{[^}]*\\},name:\\1${name}\\1,operationKind:\\1(\\w+)\\1,text:null(?:,providedVariables:\\{([^}]*)\\})?`);
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const [, source] of await loadedCode()) {
      const match = pattern.exec(source);
      if (match) {
        const provided = (match[4] ?? '').split(',').map((p) => p.split(':')[0]).filter(Boolean);
        return { params: { id: match[2], metadata: {}, name, operationKind: match[3], text: null }, provided };
      }
    }
    if (!path || attempt) break;
    const router = app();
    await Promise.all(router.matchRoutes(path, {}).map((m) => router.loadRouteChunk(router.routesById[m.routeId])));
  }
  if (name === 'CreateTweet') throw new Error("X's composer isn't loaded in this page. Open https://x.com/home in this tab and retry.");
  throw new Error(`Could not find X's ${name} operation in this page. Reload the tab and retry. If that doesn't help, X has changed its web app and this adapter needs updating.`);
}

// Runs a GraphQL operation through the network layer of X's Relay environment. Relay adds provided variables, which switch optional fields of a post on or off; this file asks for them off, except the one that says the viewer is signed in. X reports refusals (duplicate post, too long, spam checks) as errors, beside the data or, with none, as the error X's network layer throws.
async function graphql(name, variables, path) {
  const { params, provided } = await operation(name, path);
  for (const key of provided) variables[key] ??= key.includes('isloggedin');
  const refused = (errors) => new Error(`X refused ${name}: ${errors.map((e) => `${e.message}${e.code ? ` (code ${e.code})` : ''}`).join('; ')}`);
  let res;
  try {
    res = await new Promise((resolve, reject) => app().options.context.relayEnvironment.getNetwork().execute(params, variables, {}).subscribe({ next: resolve, error: reject, complete: resolve }));
  } catch (error) {
    throw error?.errors?.length ? refused(error.errors) : new Error(`${name} failed: ${error?.message ?? error}`);
  }
  if (res?.errors?.length) throw refused(res.errors);
  return res?.data;
}

// X's own upload function, from the module its composer uses: the export that refuses an `Unsupported media file`. It takes a File and uploadOptions() and resolves to { mediaId, mediaKey } once X has processed the file.
async function uploader() {
  const url = (await loadedCode()).find(([, source]) => source.includes(UPLOAD_URL))?.[0];
  if (!url) throw new Error("X's media uploader isn't loaded in this page. Open https://x.com/home in this tab and retry.");
  const exports = Object.values(await import(url)).filter((v) => typeof v === 'function');
  // The module's initializer, which sets the upload URL; X's composer has usually run it already, and it no longer names the URL once it has.
  exports.find((f) => f.length === 0 && String(f).includes(UPLOAD_URL))?.();
  const upload = exports.find((f) => String(f).includes('Unsupported media file'));
  if (!upload) throw new Error("Could not find X's media uploader in this page. X has changed its web app and this adapter needs updating.");
  return upload;
}

// The options X's composer gives its uploader: the video limits from X's feature switches, longer when the account's subscription allows long videos, which then go to X's long-video endpoint.
function uploadOptions() {
  const { featureSwitches: switches, viewerClaims: claims } = app().options.context;
  const long = (claims.isTrue('subscriptions_long_video_upload') && switches.isTrue('subscriptions_long_video_upload')) || switches.isTrue('blue_longer_video_enabled');
  const limit = (name, fallback) => switches.getNumberValue(`media_async_upload_${long ? 'longer_video_' : ''}max_video_${name}`, fallback);
  return { videoLimits: { maxDurationSeconds: limit('duration', long ? 600 : 140), maxFileSizeBytes: limit('size', long ? 1024 : 512) * 1048576 }, withLongVideoEndpoint: long };
}

// What X calls each kind of file it posts.
function mediaKind(file) {
  if (file.type === 'image/gif') return 'gif';
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('video/')) return 'video';
  throw new Error(`X takes an image, a GIF or a video; this file's type is ${file.type || 'unknown'}`);
}

// Publishes with CreateTweet and the variables X's composer sends: the text, then media and reply only when there are any.
async function createTweet(text, { mediaIds = [], replyTo } = {}) {
  const data = await graphql('CreateTweet', {
    tweet_text: text,
    ...(mediaIds.length ? { media: { media_entities: mediaIds.map((id) => ({ media_id: id })), possibly_sensitive: false } } : {}),
    ...(replyTo ? { reply: { in_reply_to_tweet_id: replyTo, exclude_reply_user_ids: [] } } : {}),
  });
  const id = data?.create_tweet?.tweet_results?.rest_id;
  if (!id) throw new Error(`X did not return the new post: ${JSON.stringify(data).slice(0, 200)}`);
  return { id, url: `https://x.com/${me().handle}/status/${id}` };
}

// A post's id from its URL, passed as the arg called name. A bare id passed with -a arrives as a number the CLI has already rounded, so it is refused rather than used.
function postId(value, name = 'to') {
  if (typeof value === 'number') throw new Error('Pass the post URL (https://x.com/<handle>/status/<id>), not the bare id: the CLI turns a 19-digit number into a rounded one.');
  const id = /\/status(?:es)?\/(\d+)/.exec(String(value ?? ''))?.[1];
  if (!id) throw new Error(`${name} is required: the post URL, e.g. -a ${name}=https://x.com/<handle>/status/<id>`);
  return id;
}

// How many items a list function returns: limit, from 1 to 50, 10 unless given.
const limitFrom = (value) => Math.min(Math.max(Math.trunc(Number(value)) || 10, 1), 50);

// Every post in an X API response, in the order X lists them, each once. X wraps some posts in a visibility envelope.
function postsIn(data) {
  const posts = new Map();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    const post = node.__typename === 'TweetWithVisibilityResults' ? node.tweet : node.__typename === 'Tweet' ? node : null;
    if (post?.rest_id && post.details && !posts.has(post.rest_id)) posts.set(post.rest_id, post);
    Object.values(node).forEach(walk);
  };
  walk(data);
  return [...posts.values()];
}

const authorOf = (post) => post.core?.user_results?.result;

// A post's text as written: X's long-post text when there is one, links expanded from t.co, and the t.co link X adds at the end for attached media left out.
function textOf(post) {
  const note = post.note_tweet?.note_tweet_results?.result;
  let text = note?.text ?? post.details.full_text ?? '';
  for (const u of [...(note?.entity_set?.urls ?? []), ...(post.url_entities ?? [])]) if (u.url && u.expanded_url) text = text.split(u.url).join(u.expanded_url);
  if (post.media_entities2?.length) text = text.replace(/\s*https:\/\/t\.co\/\w+$/, '');
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
}

const postText = (value) => String(value ?? '').replace(/\r\n?/g, '\n').trim();

// The inputs prepare added, in order: #x-media, then #x-media-2, #x-media-3 and so on.
function mediaInputs() {
  const number = (input) => Number(input.id.slice(INPUT_ID.length + 1));
  const more = [...document.querySelectorAll(`input[type="file"][id^="${INPUT_ID}-"]`)].filter((i) => number(i) > 1).sort((a, b) => number(a) - number(b));
  return [document.getElementById(INPUT_ID), ...more].filter(Boolean);
}

// The files in those inputs, checked against what one post can carry: up to 4 images, or one GIF or video.
function mediaFiles() {
  const files = mediaInputs().flatMap((input) => [...input.files]);
  files.forEach(mediaKind);
  if (files.length > 1 && files.some((f) => mediaKind(f) !== 'image')) throw new Error('X posts a GIF or a video on its own. Put one GIF or video, or up to 4 images, in the inputs.');
  if (files.length > MAX_IMAGES) throw new Error(`X posts up to ${MAX_IMAGES} images at a time; the inputs hold ${files.length}.`);
  return files;
}

const clearMedia = () => mediaInputs().forEach((input) => { input.value = ''; });

// Adds the hidden file inputs that fill puts the media in, one file each: #x-media, and with count #x-media-2 and so on. They last until the page reloads.
async function prepare(ctx) {
  app();
  const count = Math.min(Math.max(Math.trunc(Number(ctx.args.count)) || 1, 1), MAX_IMAGES);
  const selectors = [];
  for (let n = 1; n <= count; n++) {
    const id = n === 1 ? INPUT_ID : `${INPUT_ID}-${n}`;
    if (!document.getElementById(id)) document.body.append(Object.assign(document.createElement('input'), { type: 'file', id, accept: 'image/*,video/*', hidden: true }));
    selectors.push(`#${id}`);
  }
  return { selector: selectors[0], selectors };
}

// Uploads the files one after another, keeping their order, and returns their media ids.
async function uploadAll(files) {
  if (!files.length) return [];
  const upload = await uploader();
  const options = uploadOptions();
  const ids = [];
  for (const file of files) ids.push((await upload(file, options)).mediaId);
  return ids;
}

async function post(ctx) {
  const text = postText(ctx.args.text);
  const files = mediaFiles();
  if (!text && !files.length) throw new Error(`Pass text, or put media in #${INPUT_ID} with prepare and fill, or both`);
  await operation('CreateTweet');
  const posted = await createTweet(text, { mediaIds: await uploadAll(files) });
  clearMedia();
  return { ...posted, text, media: files.map((f) => f.name) };
}

// Your latest posts, newest first, as your profile's Posts tab lists them, without reposts.
async function recent(ctx) {
  const { id: userId, handle } = me();
  const limit = limitFrom(ctx.args.limit);
  const data = await graphql('UserOriginalsTimeline', { screenName: handle, count: limit + 5, cursor: null, sortByMostLiked: false }, `/${handle}`);
  return postsIn(data)
    .filter((p) => authorOf(p)?.rest_id === userId && !p.retweeted_status_results)
    .sort((a, b) => (BigInt(b.rest_id) > BigInt(a.rest_id) ? 1 : -1))
    .slice(0, limit)
    .map((p) => ({ id: p.rest_id, url: `https://x.com/${handle}/status/${p.rest_id}`, date: new Date(p.details.created_at_ms).toISOString(), replyTo: p.reply_to_results?.rest_id ?? null, text: textOf(p) }));
}

// The replies X shows under a post on its page, marking yours. Your own replies come first, as X lists a thread.
async function replies(ctx) {
  const id = postId(ctx.args.post, 'post');
  const { id: userId, handle } = me();
  const data = await graphql('TweetDetail', { focalTweetId: id, cursor: null, rankingMode: null, referrer: null, withFocalTweet: true }, `/${handle}/status/${id}`);
  const posts = postsIn(data);
  const conversation = posts.find((p) => p.rest_id === id)?.legacy?.conversation_id_str;
  return {
    post: id,
    // X's post ids grow with time, so a larger id in the same conversation is a reply after the post.
    replies: posts
      .filter((p) => p.legacy?.conversation_id_str === conversation && BigInt(p.rest_id) > BigInt(id))
      .map((p) => ({ id: p.rest_id, author: authorOf(p)?.core?.screen_name, mine: authorOf(p)?.rest_id === userId, replyTo: p.reply_to_results?.rest_id ?? null, text: textOf(p) })),
  };
}

async function reply(ctx) {
  const replyTo = postId(ctx.args.to);
  const text = postText(ctx.args.text);
  const files = mediaFiles();
  if (!text && !files.length) throw new Error(`Pass text, or put media in #${INPUT_ID} with prepare and fill, or both`);
  await operation('CreateTweet');
  const posted = await createTweet(text, { replyTo, mediaIds: await uploadAll(files) });
  clearMedia();
  return { ...posted, to: replyTo, text, media: files.map((f) => f.name) };
}
