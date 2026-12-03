# OnAir document API — Cloudflare Worker patch

This extends the existing image Worker without changing its image upload or remote-image-import behaviour. It uses the existing Firebase authentication and GitHub token. Do not put the GitHub token in the app.

## 1. Add a document size/type configuration near the existing image constants

```js
const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
const DOCUMENT_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
]);
const DOCUMENT_FOLDER = 'onair-documents';

function detectDocumentType(bytes) {
  if (bytes.length >= 5 &&
      String.fromCharCode(...bytes.subarray(0, 5)) === '%PDF-') {
    return 'application/pdf';
  }
  // DOCX is an Open Packaging Convention ZIP container.
  if (bytes.length >= 4 &&
      bytes[0] === 0x50 && bytes[1] === 0x4b &&
      bytes[2] === 0x03 && bytes[3] === 0x04) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  return null;
}

function documentExtension(type) {
  return type === 'application/pdf' ? 'pdf' : 'docx';
}

function documentRawUrl(path, env) {
  return 'https://raw.githubusercontent.com/' +
    env.GITHUB_OWNER + '/' + env.GITHUB_REPO + '/' +
    (env.GITHUB_BRANCH || 'main') + '/' +
    path.split('/').map(encodeURIComponent).join('/');
}
```

## 2. Add these document API helpers

```js
async function uploadDocumentToGitHub(file, env) {
  if (!DOCUMENT_TYPES.has(file.type)) {
    throw new Error('Only PDF and DOCX documents are accepted.');
  }
  if (!file.size || file.size > MAX_DOCUMENT_BYTES) {
    throw new Error('Documents must be between 1 byte and 25 MB.');
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const detected = detectDocumentType(bytes);
  if (detected !== file.type) {
    throw new Error('The document content does not match its declared file type.');
  }

  const original = safeName(file.name.replace(/\.[^.]+$/, '')) || 'document';
  const folder = DOCUMENT_FOLDER;
  const path = folder + '/' + Date.now() + '-' + crypto.randomUUID() +
    '-' + original + '.' + documentExtension(detected);
  const apiUrl = 'https://api.github.com/repos/' +
    encodeURIComponent(env.GITHUB_OWNER) + '/' +
    encodeURIComponent(env.GITHUB_REPO) + '/contents/' +
    path.split('/').map(encodeURIComponent).join('/');

  const response = await fetch(apiUrl, {
    method: 'PUT',
    headers: {
      'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'OnAir-Script-Studio'
    },
    body: JSON.stringify({
      message: 'Add permanent show document ' + original,
      content: bytesToBase64(bytes),
      branch: env.GITHUB_BRANCH || 'main'
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message || 'GitHub document upload failed (' + response.status + ').');

  return {
    id: path,
    path,
    name: path.split('/').pop(),
    type: detected,
    size: bytes.length,
    addedAt: Date.now(),
    url: documentRawUrl(path, env)
  };
}

async function listDocumentsFromGitHub(env) {
  const folder = DOCUMENT_FOLDER;
  const apiUrl = 'https://api.github.com/repos/' +
    encodeURIComponent(env.GITHUB_OWNER) + '/' +
    encodeURIComponent(env.GITHUB_REPO) + '/contents/' +
    folder.split('/').map(encodeURIComponent).join('/') +
    '?ref=' + encodeURIComponent(env.GITHUB_BRANCH || 'main');

  const response = await fetch(apiUrl, {
    headers: {
      'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'OnAir-Script-Studio'
    }
  });
  if (response.status === 404) return [];
  const result = await response.json().catch(() => []);
  if (!response.ok) throw new Error(result.message || 'Could not list permanent documents.');

  return (Array.isArray(result) ? result : [])
    .filter(item => item.type === 'file' && /\.(pdf|docx)$/i.test(item.name))
    .map(item => ({
      id: item.path,
      path: item.path,
      name: item.name,
      type: /\.pdf$/i.test(item.name)
        ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: item.size,
      addedAt: Number((item.name.match(/^(\d{10,})-/) || [])[1]) || null,
      url: documentRawUrl(item.path, env)
    }));
}

async function deleteDocumentFromGitHub(pathValue, env) {
  const folder = DOCUMENT_FOLDER + '/';
  if (typeof pathValue !== 'string' ||
      !pathValue.startsWith(folder) ||
      pathValue.includes('..') ||
      pathValue.includes('\\')) {
    throw new Error('Invalid document path.');
  }

  const apiUrl = 'https://api.github.com/repos/' +
    encodeURIComponent(env.GITHUB_OWNER) + '/' +
    encodeURIComponent(env.GITHUB_REPO) + '/contents/' +
    pathValue.split('/').map(encodeURIComponent).join('/') +
    '?ref=' + encodeURIComponent(env.GITHUB_BRANCH || 'main');

  const headers = {
    'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'OnAir-Script-Studio'
  };
  const lookup = await fetch(apiUrl, { headers });
  const file = await lookup.json().catch(() => ({}));
  if (!lookup.ok) throw new Error(file.message || 'Document not found in GitHub.');
  if (file.type !== 'file' || !/\.(pdf|docx)$/i.test(file.name || '')) {
    throw new Error('Only PDF and DOCX files in the document folder can be deleted.');
  }

  const deleted = await fetch(apiUrl.split('?')[0], {
    method: 'DELETE',
    headers,
    body: JSON.stringify({
      message: 'Delete permanent show document ' + file.name,
      sha: file.sha,
      branch: env.GITHUB_BRANCH || 'main'
    })
  });
  const result = await deleted.json().catch(() => ({}));
  if (!deleted.ok) throw new Error(result.message || 'GitHub document deletion failed.');
  return { deleted: true, path: pathValue };
}
```

## 3. Update CORS

In `corsHeaders`, change:

```js
'Access-Control-Allow-Methods': 'POST, OPTIONS',
```

to:

```js
'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
```

Keep the existing `Authorization, Content-Type` allowed headers.

## 4. Update the request method guard and route handling

In `fetch(request, env)`, replace the early method guard:

```js
if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, cors);
```

with:

```js
if (!['GET', 'POST', 'DELETE'].includes(request.method)) {
  return json({ error: 'Method not allowed' }, 405, cors);
}
```

Replace the route whitelist:

```js
if (pathname !== '/' && pathname !== '/import-url') return json({ error: 'Not found' }, 404, cors);
```

with:

```js
if (pathname !== '/' && pathname !== '/import-url' && pathname !== '/documents') {
  return json({ error: 'Not found' }, 404, cors);
}
```

Keep the existing `authenticate(request, env)` call before document actions. Immediately after:

```js
if (auth.error) return json({ error: auth.error }, auth.status, cors);
```

insert:

```js
if (pathname === '/documents' && request.method === 'GET') {
  const documents = await listDocumentsFromGitHub(env);
  return json({ documents }, 200, cors);
}

if (pathname === '/documents' && request.method === 'DELETE') {
  const path = new URL(request.url).searchParams.get('path') || '';
  const result = await deleteDocumentFromGitHub(path, env);
  return json(result, 200, cors);
}

if (pathname === '/documents' && request.method === 'POST') {
  const form = await request.formData();
  const file = form.get('file');
  if (!(file instanceof File)) {
    return json({ error: 'Missing PDF or DOCX file.' }, 400, cors);
  }
  const saved = await uploadDocumentToGitHub(file, env);
  return json(saved, 200, cors);
}
```

Leave the existing `/import-url` and `/` image upload handling below this new block unchanged.

## Notes

- The app's document API expects `GET /documents` to return `{ documents: [...] }`, `POST /documents` with multipart field `file` to return `{ id, path, name, type, size, addedAt, url }`, and `DELETE /documents?path=...`.
- The permanent folder is deliberately fixed to `onair-documents`; the delete route cannot delete images or arbitrary repository files.
- Existing Firebase UID verification is reused for all three document methods.
- Temporary documents use IndexedDB in the browser and are not sent to GitHub until the user chooses **Make permanent**.
- The Worker must be deployed after applying these changes. The app cannot deploy Cloudflare Worker code itself.
