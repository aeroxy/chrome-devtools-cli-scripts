// ==UserAdapter==
// @name         Instagram Reels, photos and comments
// @domain       www.instagram.com
// ==/UserAdapter==

// Post a video as a Reel, an image as a photo or several images as a carousel, and comment on posts as you, through Instagram's own web code in a signed-in tab.
//
//   chrome-devtools --target <name> navigate https://www.instagram.com/
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/instagram.js prepare [-a count=3]
//   chrome-devtools --target <name> fill '#ig-media' clip.mp4
//   chrome-devtools --target <name> fill '#ig-media-2' second.jpg
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/instagram.js post -a caption="..."
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/instagram.js comment -a post=<url from post> -a text="..."
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/instagram.js recent [-a limit=10]
//   chrome-devtools --target <name> adapter <skill-folder>/scripts/instagram.js comments -a post=<url>
//
// recent and comments only read. recent lists your latest posts, newest first, with id, url, date and caption, through the query your profile's grid uses. comments lists the first comments on a post, marking yours with mine.
//
// prepare adds hidden file inputs for fill, one file each: #ig-media, and with count (up to 10) #ig-media-2 and so on.
//
// post uploads those files and publishes them with caption, as a Reel for one video, a feed photo for one image, and a carousel for several images (up to 10, in the inputs' order), returns its id and url, and empties the inputs, so posting again needs new fills. Hashtags and @mentions in caption work as typed. Comments and like counts stay on, Instagram's defaults. Instagram picks a Reel's cover frame itself. A photo must be from 4:5 to 1.91:1 (post refuses any other shape, so crop it first), and Instagram takes JPEG, so a PNG is redrawn as one. Give a carousel's images one shape: the app's composer crops them all to one, and a carousel of mixed shapes hasn't been tried.
//
// comment posts a comment on a post or Reel and returns its id. Pass the post's URL: comment works out the media id from the code in it.
//
// Run them on any signed-in www.instagram.com page.
//
// How it works: Instagram's web app is made of named modules that its global require returns, so this file calls the code the app itself uses. post reads the video's duration and size with Instagram's container parser rather than a video element, which Chrome doesn't load in a tab that has never been shown, uploads it with Instagram's uploader, asking Instagram to take the cover frame (extract_cover_frame, one of the app's own cover modes), and publishes with the composer's configure call, which retries while Instagram processes the video. A photo goes the same way with the app's photo uploader, once the app's image reader has given its size, and the same configure call with a type other than video. A carousel uploads each photo the same way and publishes them with the composer's configureSidecar, in the shape the composer builds for it. The composer's code isn't on a page until the New post dialog opens, so post loads the dialog's resource first, without opening anything. comment runs the app's comment mutation through its Relay environment. That code adds the CSRF and session tokens itself, so this file never touches tokens or cookies. These are Instagram's internal endpoints and page internals, so an Instagram update can break them. The requests follow what the web app sent in November 2026.
//
// post and comment publish immediately as you, publicly unless the account is private, and cannot be undone from here. Agents: confirm the video or image, the caption and the text with the user first.

const INPUT_ID = 'ig-media';
// The most items one carousel holds, as the composer allows.
const MAX_ITEMS = 10;
// The composer's resource, which the New post button loads. Loading it defines the creation modules post uses.
const COMPOSER = 'PolarisCreationModal.next.react';
// Instagram's post codes are the media id written in base 64 with this alphabet.
const CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// One of Instagram's named modules. Its require returns undefined for a module the page hasn't loaded.
function ig(name) {
  if (typeof window.require !== 'function') throw new Error('This needs an Instagram page. Open https://www.instagram.com/ in this tab, signed in, first.');
  let module;
  try {
    module = window.require(name);
  } catch {
    // Newer builds throw for a module the page hasn't loaded, where older ones returned undefined.
  }
  if (!module || !Object.keys(module).length) throw new Error(`Instagram's ${name} module isn't on this page. Reload the tab and retry. If that doesn't help, Instagram has changed its web app and this adapter needs updating.`);
  return module;
}

function within(promise, seconds, what) {
  return Promise.race([promise, new Promise((resolve, reject) => setTimeout(() => reject(new Error(`${what} took longer than ${seconds} seconds. Reload the tab and retry.`)), seconds * 1000))]);
}

async function composer() {
  let loaded;
  try {
    loaded = window.require?.('PolarisCreationAPI');
  } catch {
    // Not loaded yet: newer builds throw here instead of returning undefined.
  }
  if (!loaded || !Object.keys(loaded).length) await within(ig('JSResourceForInteraction')(COMPOSER).load(), 30, "Loading Instagram's composer");
  return { api: ig('PolarisCreationAPI'), parser: ig('PolarisCreationVideoSourceMetadata'), uploader: ig('PolarisAPIRuploadVideo'), helpers: ig('PolarisUploadHelpers') };
}

// A post's media id from its URL (/p/<code>/, /reel/<code>/, /reels/<code>/, /<user>/p/<code>/). Longer codes carry extra data after the first 11 characters, which hold the id.
function mediaId(value) {
  const code = /instagram\.com\/(?:[\w.]+\/)?(?:p|reels?|tv)\/([A-Za-z0-9_-]+)/.exec(String(value ?? ''))?.[1];
  if (!code) throw new Error('post is required: the post URL, e.g. -a post=https://www.instagram.com/reel/<code>/');
  let id = 0n;
  for (const ch of code.slice(0, 11)) id = id * 64n + BigInt(CODE_ALPHABET.indexOf(ch));
  return id.toString();
}

// Adds the hidden file inputs that fill puts the video or images in, one file each: #ig-media, and with count #ig-media-2 and so on. They last until the page reloads.
async function prepare(ctx) {
  ig('PolarisAPIRuploadVideo');
  const count = Math.min(Math.max(Math.trunc(Number(ctx.args.count)) || 1, 1), MAX_ITEMS);
  const selectors = [];
  for (let n = 1; n <= count; n++) {
    const id = n === 1 ? INPUT_ID : `${INPUT_ID}-${n}`;
    if (!document.getElementById(id)) document.body.append(Object.assign(document.createElement('input'), { type: 'file', id, accept: 'video/*,image/*', hidden: true }));
    selectors.push(`#${id}`);
  }
  return { selector: selectors[0], selectors };
}

// The inputs prepare added, in order: #ig-media, then #ig-media-2, #ig-media-3 and so on.
function mediaInputs() {
  const number = (input) => Number(input.id.slice(INPUT_ID.length + 1));
  const more = [...document.querySelectorAll(`input[type="file"][id^="${INPUT_ID}-"]`)].filter((i) => number(i) > 1).sort((a, b) => number(a) - number(b));
  return [document.getElementById(INPUT_ID), ...more].filter(Boolean);
}

// Instagram's photo uploader takes JPEG, so any other image is redrawn as one, on white where it was transparent.
async function asJpeg(file) {
  if (file.type === 'image/jpeg') return file;
  const bitmap = await createImageBitmap(file);
  const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.95));
  if (!blob) throw new Error(`Could not turn ${file.name} into a JPEG`);
  return new File([blob], `${file.name.replace(/\.[^.]*$/, '')}.jpg`, { type: 'image/jpeg' });
}

// Uploads one image with the app's photo uploader, once the app's image reader has given its size, and returns its upload id.
async function uploadPhoto(source, helpers) {
  const file = await asJpeg(source);
  const { width, height } = await ig('polarisReadImageFile').readImageFile(file);
  // The feed takes photos from 4:5 (portrait) to 1.91:1 (landscape).
  if (width / height < 0.8 || width / height > 1.91) throw new Error(`Instagram posts photos from 4:5 to 1.91:1, and ${source.name} is ${width}x${height}. Crop it first.`);
  const uploadId = helpers.createUploadId();
  const uploaded = await ig('PolarisAPIRuploadPhoto').uploadPhoto({ entityName: `fb_uploader_${uploadId}`, file, uploadId, uploadMediaHeight: height, uploadMediaWidth: width });
  if (uploaded?.status !== 'ok') throw new Error(`Instagram did not take ${source.name}: ${JSON.stringify(uploaded).slice(0, 200)}`);
  return uploadId;
}

// Publishes an image as a feed photo with configure, the same call a Reel uses with a type other than video.
async function publishPhoto(source, caption, { api, helpers }) {
  const uploadId = await uploadPhoto(source, helpers);
  const res = await api.configure({ type: 'photo', uploadId, caption, archiveOnly: false, disableComments: false, disableLikeViewCounts: false, disableOaReuse: false, usertags: [], videoSubtitlesEnabled: false });
  if (res?.status !== 'ok' || !res.media?.pk) throw new Error(`Instagram did not publish the photo: ${res?.message || res?.error_title || `status ${res?.status}`}`);
  return res.media;
}

// Publishes images as a carousel: each one uploaded as a photo, then all of them with configureSidecar, in the shape the composer builds for it (its usertagMap has an entry, empty here, for every upload).
async function publishCarousel(files, caption, { api, helpers }) {
  const uploadIds = [];
  for (const file of files) uploadIds.push(await uploadPhoto(file, helpers));
  const res = await api.configureSidecar({
    archiveOnly: false,
    caption,
    clientSidecarId: Date.now().toString(),
    customAccessibilityCaptionMap: null,
    disableComments: false,
    disableLikeViewCounts: false,
    uploadIds,
    usertagMap: new Map(uploadIds.map((id) => [id, []])),
  });
  if (res?.status !== 'ok' || !res.media?.pk) throw new Error(`Instagram did not publish the carousel: ${res?.message || res?.error_title || `status ${res?.status}`}`);
  return res.media;
}

// Publishes a video as a Reel.
async function publishReel(file, caption, { api, parser, uploader, helpers }) {
  const info = await parser.getVideoSourceMetadataFromFile(file, null, false);
  if (!info?.durationSeconds || !info.width || !info.height) throw new Error("Instagram's parser could not read this video's duration and size. Reels take MP4 or MOV files.");
  const uploadId = helpers.createUploadId();
  // The composer's own parameters for a single Reel, in the mode where Instagram takes the cover frame.
  const uploaded = await uploader.ruploadVideo({
    entityName: `fb_uploader_${uploadId}`,
    extractCoverFrame: true,
    file: new File([file], `video_${uploadId}`, { type: file.type }),
    isIgtvVideo: true,
    isLinkedClip: false,
    isSidecar: false,
    isUnifiedVideo: true,
    uploadId,
    uploadMediaDurationMs: Math.floor(info.durationSeconds * 1000),
    uploadMediaHeight: info.height,
    uploadMediaWidth: info.width,
  });
  if (uploaded?.status !== 'ok') throw new Error(`Instagram did not take the video: ${JSON.stringify(uploaded).slice(0, 200)}`);

  const res = await api.configure({ type: 'video', uploadId, caption, archiveOnly: false, disableComments: false, disableLikeViewCounts: false, disableOaReuse: false, usertags: [], videoSubtitlesEnabled: false });
  if (res?.status !== 'ok' || !res.media?.pk) throw new Error(`Instagram did not publish the Reel: ${res?.message || res?.error_title || `status ${res?.status}`}`);
  return res.media;
}

async function post(ctx) {
  const files = mediaInputs().flatMap((input) => [...input.files]);
  const [file] = files;
  if (!file) throw new Error(`No media to post. In this tab, run prepare, then fill '#${INPUT_ID}' <video or image>.`);
  const video = file.type.startsWith('video/');
  if (video && files.length > 1) throw new Error('post publishes one video as a Reel, or images as a photo or a carousel. Put the video alone in the inputs, or only images.');
  const notImage = files.find((f) => !f.type.startsWith('image/'));
  if (!video && notImage) throw new Error(`Instagram takes a video (a Reel) or images (a photo or a carousel); ${notImage.name}'s type is ${notImage.type || 'unknown'}`);
  if (files.length > MAX_ITEMS) throw new Error(`A carousel holds up to ${MAX_ITEMS} items; the inputs hold ${files.length}.`);
  const caption = String(ctx.args.caption ?? '').replace(/\r\n?/g, '\n').trim();
  const tools = await composer();
  const media = video ? await publishReel(file, caption, tools) : files.length > 1 ? await publishCarousel(files, caption, tools) : await publishPhoto(file, caption, tools);
  mediaInputs().forEach((input) => { input.value = ''; });
  return { id: String(media.pk), url: `https://www.instagram.com/${video ? 'reel' : 'p'}/${media.code}/`, items: files.length, caption };
}

// How many items a list function returns: limit, from 1 to 50, 10 unless given.
const limitFrom = (value) => Math.min(Math.max(Math.trunc(Number(value)) || 10, 1), 50);

// Your latest posts, newest first, through the query your profile's grid uses. Relay hides query results behind the grid's fragments, so this asks the page's Relay network for the response itself, with the variables Relay itself provides.
async function recent(ctx) {
  const limit = limitFrom(ctx.args.limit);
  const query = ig('PolarisProfilePostsQuery.graphql');
  const username = ig('PolarisConfig').getViewerData_DO_NOT_USE?.()?.username;
  if (!username) throw new Error('Could not find the signed-in account in this page. Reload it, signed in, and retry.');
  const provided = Object.fromEntries(Object.entries(query.params.providedVariables ?? {}).map(([name, provider]) => [name, provider.get()]));
  const variables = { data: { count: limit, include_relationship_info: true, latest_besties_reel_media: true, latest_reel_media: true }, username, first: limit, after: null, before: null, last: null, ...provided };
  const responses = await within(
    new Promise((resolve, reject) => {
      const out = [];
      ig('CometRelayEnvironmentFactory').defaultEnvironment.getNetwork().execute(query.params, variables, { force: true }).subscribe({ next: (r) => out.push(r), error: reject, complete: () => resolve(out) });
    }),
    60,
    'Listing your posts'
  );
  const connection = responses.flat(2).map((r) => r?.data?.xdt_api__v1__feed__user_timeline_graphql_connection).find(Boolean);
  if (!connection) throw new Error('Instagram did not list your posts. Reload the tab and retry.');
  return connection.edges
    .map((e) => e.node)
    .sort((a, b) => b.taken_at - a.taken_at)
    .map((m) => ({ id: String(m.pk), url: `https://www.instagram.com/${m.product_type === 'clips' ? 'reel' : 'p'}/${m.code}/`, date: new Date(m.taken_at * 1000).toISOString(), text: m.caption?.text ?? '' }));
}

// The first comments on a post, marking yours, as the post page loads them.
async function comments(ctx) {
  const id = mediaId(ctx.args.post);
  const viewer = String(ig('PolarisConfig').getViewerId());
  let res;
  try {
    res = await ig('PolarisInstapi').apiGet('/api/v1/media/{media_id}/comments/', { path: { media_id: id }, query: { can_support_threading: true, permalink_enabled: false } });
  } catch (error) {
    throw new Error(`Instagram did not list the comments: ${error?.message || `HTTP ${error?.statusCode ?? 'error'}`}`);
  }
  return { post: id, comments: (res.data?.comments ?? []).map((c) => ({ id: String(c.pk), author: c.user?.username, mine: String(c.user_id ?? c.user?.pk ?? c.user?.id) === viewer, text: c.text })) };
}

// Comment as you on a post. Same mutation the post page sends.
async function comment(ctx) {
  const id = mediaId(ctx.args.post);
  const text = String(ctx.args.text ?? '').trim();
  if (!text) throw new Error('text is required');
  const relay = ig('CometRelay');
  const mutation = ig('usePolarisCommentCreateMutation.graphql');
  const environment = ig('CometRelayEnvironmentFactory').defaultEnvironment;
  const res = await within(
    new Promise((resolve, reject) => {
      relay.commitMutation(environment, {
        mutation,
        variables: { data: { comment_text: text, media_id: id }, root_connections: [] },
        onCompleted: (response, errors) => (errors?.length ? reject(new Error(`Instagram refused the comment: ${errors.map((e) => e.message).join('; ')}`)) : resolve(response)),
        onError: (error) => reject(new Error(`Instagram refused the comment: ${error?.message ?? error}`)),
      });
    }),
    60,
    'Posting the comment'
  );
  const created = res?.xig_comment_create;
  if (!created?.comment?.pk) throw new Error(`Instagram did not post the comment: ${JSON.stringify(created ?? res).slice(0, 200)}`);
  return { post: id, comment: String(created.comment.pk), text: created.comment.text };
}
