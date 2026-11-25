/*
 * Cloudflare Worker for OnAir Script Studio image uploads and remote image imports.
 *
 * Worker variables:
 *   GITHUB_OWNER, GITHUB_REPO, GITHUB_BRANCH, IMAGE_FOLDER, APP_ORIGIN,
 *   FIREBASE_API_KEY, ALLOWED_FIREBASE_UID
 * Secret:
 *   GITHUB_TOKEN (fine-grained PAT; Contents: Read and write for this repo only)
 *
 * Existing upload:
 *   POST / with multipart/form-data field "file"
 *   Authorization: Bearer <Firebase ID token>
 *
 * Remote import:
 *   POST /import-url with JSON body { "url": "https://..." }
 *   Authorization: Bearer <Firebase ID token>
 *
 * Both routes return { url, path }.
 */

const MAX_BYTES = 8 * 1024 * 1024;
const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif'
};

function corsHeaders(origin, allowedOrigin) {
  const permitted = allowedOrigin === '*' || origin === allowedOrigin;
  return {
    'Access-Control-Allow-Origin': permitted ? (allowedOrigin === '*' ? '*' : allowedOrigin) : 'null',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Vary': 'Origin'
  };
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors }
  });
}

function safeName(name) {
  return (name || 'image').normalize('NFKD')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70) || 'image';
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function isPublicHttpsUrl(value) {
  let url;
  try { url = new URL(value); } catch (_) { return false; }
  if (url.protocol !== 'https:' || url.username || url.password) return false;

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') ||
      host.endsWith('.test') || host.endsWith('.invalid')) return false;

  // Reject IP-literal destinations. Remote imports are intended for public
  // image-host names, not arbitrary network endpoints.
  if (/^[0-9.]+$/.test(host) || host.includes(':')) return false;

  // Reject common cloud metadata and private service hostnames.
  if (host === 'metadata.google.internal' ||
      host === 'metadata' ||
      host.endsWith('.metadata.google.internal')) return false;

  return true;
}

async function readLimitedBody(response) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_BYTES) throw new Error('Remote image is larger than the 8 MB limit.');

  if (!response.body) throw new Error('The image host returned an empty response.');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BYTES) {
        await reader.cancel();
        throw new Error('Remote image is larger than the 8 MB limit.');
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }

  if (!total) throw new Error('The downloaded image is empty.');
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function detectImageType(bytes) {
  if (bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';

  if (bytes.length >= 6) {
    const sig = String.fromCharCode(...bytes.subarray(0, 6));
    if (sig === 'GIF87a' || sig === 'GIF89a') return 'image/gif';
  }

  if (bytes.length >= 12) {
    const riff = String.fromCharCode(...bytes.subarray(0, 4));
    const webp = String.fromCharCode(...bytes.subarray(8, 12));
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp';
  }

  return null;
}

async function authenticate(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return { error: 'Firebase sign-in required', status: 401 };

  const identityResponse = await fetch(
    'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(env.FIREBASE_API_KEY || ''),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken })
    }
  );

  if (!identityResponse.ok) return { error: 'Firebase token is invalid or expired', status: 401 };
  const identity = await identityResponse.json();
  const uid = identity.users?.[0]?.localId;

  if (!uid || !env.ALLOWED_FIREBASE_UID || uid !== env.ALLOWED_FIREBASE_UID) {
    return { error: 'This account is not authorised to upload images', status: 403 };
  }
  return { uid };
}

async function uploadBytesToGitHub(bytes, contentType, filename, env) {
  if (!ALLOWED_TYPES.has(contentType)) throw new Error('Only JPG, PNG, WEBP and GIF images are accepted.');
  if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('Image must be between 1 byte and 8 MB.');

  const extension = EXTENSIONS[contentType];
  const original = safeName(filename.replace(/\.[^.]+$/, ''));
  const folder = (env.IMAGE_FOLDER || 'onair-images').replace(/^\/+|\/+$/g, '');
  const path = folder + '/' + Date.now() + '-' + crypto.randomUUID() + '-' + original + '.' + extension;
  const content = bytesToBase64(bytes);
  const githubUrl = 'https://api.github.com/repos/' +
    encodeURIComponent(env.GITHUB_OWNER) + '/' +
    encodeURIComponent(env.GITHUB_REPO) + '/contents/' +
    path.split('/').map(encodeURIComponent).join('/');

  const upload = await fetch(githubUrl, {
    method: 'PUT',
    headers: {
      'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'OnAir-Script-Studio'
    },
    body: JSON.stringify({
      message: 'Add show image ' + original,
      content,
      branch: env.GITHUB_BRANCH || 'main'
    })
  });

  const result = await upload.json().catch(() => ({}));
  if (!upload.ok) throw new Error(result.message || 'GitHub upload failed (' + upload.status + ')');

  const branch = env.GITHUB_BRANCH || 'main';
  const url = 'https://raw.githubusercontent.com/' +
    env.GITHUB_OWNER + '/' + env.GITHUB_REPO + '/' + branch + '/' +
    path.split('/').map(encodeURIComponent).join('/');
  return { url, path };
}

async function fetchRemoteImage(startUrl) {
  let currentUrl = startUrl;

  for (let redirects = 0; redirects <= 4; redirects++) {
    if (!isPublicHttpsUrl(currentUrl)) {
      throw new Error('Only public HTTPS image URLs are allowed. Private or local destinations are blocked.');
    }

    const response = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'Accept': 'image/png,image/jpeg,image/webp,image/gif;q=0.9,*/*;q=0.1',
        'User-Agent': 'OnAir-Script-Studio-Image-Importer/1.0'
      },
      signal: AbortSignal.timeout(15000)
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location');
      if (!location || redirects === 4) throw new Error('The image host redirected too many times.');
      const next = new URL(location, currentUrl).href;
      if (!isPublicHttpsUrl(next)) throw new Error('The image host redirected to a non-public or non-HTTPS address.');
      currentUrl = next;
      continue;
    }

    if (!response.ok) throw new Error('The image host returned HTTP ' + response.status + '.');
    const declaredType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_TYPES.has(declaredType)) throw new Error('The address did not return a supported image (JPG, PNG, WEBP or GIF).');

    const bytes = await readLimitedBody(response);
    const detectedType = detectImageType(bytes);
    if (!detectedType || detectedType !== declaredType) {
      throw new Error('The downloaded file does not match its declared image type.');
    }

    const finalUrl = new URL(currentUrl);
    let filename = 'imported-image';
    try {
      const last = decodeURIComponent(finalUrl.pathname.split('/').pop() || '');
      if (last) filename = safeName(last.replace(/\.[^.]+$/, '') || 'imported-image');
    } catch (_) {}
    return { bytes, contentType: detectedType, filename };
  }

  throw new Error('Could not download the remote image.');
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowedOrigin = env.APP_ORIGIN || '';
    const cors = corsHeaders(origin, allowedOrigin);
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, cors);
    if (allowedOrigin && origin !== allowedOrigin) return json({ error: 'Origin not allowed' }, 403, cors);
    if (pathname !== '/' && pathname !== '/import-url') return json({ error: 'Not found' }, 404, cors);

    try {
      const auth = await authenticate(request, env);
      if (auth.error) return json({ error: auth.error }, auth.status, cors);

      if (pathname === '/import-url') {
        const body = await request.json().catch(() => null);
        const sourceUrl = body?.url;
        if (typeof sourceUrl !== 'string' || !isPublicHttpsUrl(sourceUrl)) {
          return json({ error: 'Enter a valid public HTTPS image URL.' }, 400, cors);
        }

        const remote = await fetchRemoteImage(sourceUrl);
        const saved = await uploadBytesToGitHub(remote.bytes, remote.contentType, remote.filename, env);
        return json(saved, 200, cors);
      }

      const form = await request.formData();
      const file = form.get('file');
      if (!(file instanceof File)) return json({ error: 'Missing image file' }, 400, cors);
      if (!ALLOWED_TYPES.has(file.type)) return json({ error: 'Only JPG, PNG, WEBP and GIF images are accepted' }, 415, cors);
      if (file.size < 1 || file.size > MAX_BYTES) return json({ error: 'Image must be between 1 byte and 8 MB' }, 413, cors);

      const bytes = new Uint8Array(await file.arrayBuffer());
      const detected = detectImageType(bytes);
      if (detected !== file.type) return json({ error: 'The uploaded file content does not match its image type.' }, 415, cors);

      const saved = await uploadBytesToGitHub(bytes, file.type, file.name || 'image', env);
      return json(saved, 200, cors);
    } catch (error) {
      return json({ error: error?.message || 'Unexpected upload error' }, 500, cors);
    }
  }
};
