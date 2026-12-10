/*
 * Cloudflare Worker for OnAir Script Studio.
 *
 * IMAGE:
 *   POST /                 Upload image (multipart field "file")
 *   POST /import-url       Import image from public HTTPS URL
 *
 * DOCUMENTS:
 *   GET /documents         List permanent documents
 *   POST /documents        Store PDF or DOCX + PDF reading copy
 *   POST /documents/preview Convert temporary DOCX to PDF (not stored)
 *   DELETE /documents      Delete document and its paired reading copy
 *
 * Worker variables:
 *   GITHUB_OWNER, GITHUB_REPO, GITHUB_BRANCH, IMAGE_FOLDER,
 *   APP_ORIGIN, FIREBASE_API_KEY, ALLOWED_FIREBASE_UID
 *
 * Worker secrets:
 *   GITHUB_TOKEN
 *   CLOUDCONVERT_API_KEY
 */

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
const MAX_CONVERTED_PDF_BYTES = 20 * 1024 * 1024;
const DOCUMENT_FOLDER = 'onair-documents';

const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif'
};
const DOCUMENT_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
]);
const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function corsHeaders(origin, allowedOrigin) {
  const permitted = allowedOrigin === '*' || origin === allowedOrigin;
  return {
    'Access-Control-Allow-Origin': permitted ? (allowedOrigin === '*' ? '*' : allowedOrigin) : 'null',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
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
  return (name || 'file').normalize('NFKD')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70) || 'file';
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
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
    return { error: 'This account is not authorised to use this service', status: 403 };
  }
  return { uid };
}


/* IMAGE SIGNATURES AND UPLOAD */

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

async function uploadBytesToGitHub(bytes, contentType, filename, env) {
  if (!ALLOWED_TYPES.has(contentType)) throw new Error('Only JPG, PNG, WEBP and GIF images are accepted.');
  if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('Image must be between 1 byte and 8 MB.');

  const extension = EXTENSIONS[contentType];
  const original = safeName(filename.replace(/\.[^.]+$/, ''));
  const folder = (env.IMAGE_FOLDER || 'onair-images').replace(/^\/+|\/+$/g, '');
  const path = folder + '/' + Date.now() + '-' + crypto.randomUUID() + '-' + original + '.' + extension;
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
      content: bytesToBase64(bytes),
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


/* REMOTE IMAGE IMPORT */

function isPublicHttpsUrl(value) {
  let url;
  try { url = new URL(value); } catch (_) { return false; }
  if (url.protocol !== 'https:' || url.username || url.password) return false;

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') ||
      host.endsWith('.test') || host.endsWith('.invalid')) return false;
  if (/^[0-9.]+$/.test(host) || host.includes(':')) return false;
  if (host === 'metadata.google.internal' || host === 'metadata' ||
      host.endsWith('.metadata.google.internal')) return false;
  return true;
}

async function readLimitedBody(response, limit, description) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > limit) throw new Error(description + ' is larger than the allowed size limit.');
  if (!response.body) throw new Error('The remote host returned an empty response.');

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error(description + ' is larger than the allowed size limit.');
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }

  if (!total) throw new Error('The downloaded file is empty.');
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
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

    const bytes = await readLimitedBody(response, MAX_BYTES, 'Remote image');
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


/* DOCUMENT SIGNATURES AND GITHUB STORAGE */

function detectDocumentType(bytes) {
  if (bytes.length >= 5 &&
      String.fromCharCode(...bytes.subarray(0, 5)) === '%PDF-') return 'application/pdf';
  if (bytes.length >= 4 &&
      bytes[0] === 0x50 && bytes[1] === 0x4b &&
      bytes[2] === 0x03 && bytes[3] === 0x04) return DOCX_TYPE;
  return null;
}

function documentRawUrl(path, env) {
  return 'https://raw.githubusercontent.com/' +
    env.GITHUB_OWNER + '/' + env.GITHUB_REPO + '/' +
    (env.GITHUB_BRANCH || 'main') + '/' +
    path.split('/').map(encodeURIComponent).join('/');
}

function githubContentUrl(path, env) {
  return 'https://api.github.com/repos/' +
    encodeURIComponent(env.GITHUB_OWNER) + '/' +
    encodeURIComponent(env.GITHUB_REPO) + '/contents/' +
    path.split('/').map(encodeURIComponent).join('/');
}

function githubHeaders(env) {
  return {
    'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'OnAir-Script-Studio'
  };
}

async function uploadDocumentBytesToGitHub(bytes, path, message, env) {
  const response = await fetch(githubContentUrl(path, env), {
    method: 'PUT',
    headers: githubHeaders(env),
    body: JSON.stringify({
      message,
      content: bytesToBase64(bytes),
      branch: env.GITHUB_BRANCH || 'main'
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message || 'GitHub document upload failed (' + response.status + ').');
  return result;
}

async function deleteGitHubDocumentPath(path, env) {
  const url = githubContentUrl(path, env) +
    '?ref=' + encodeURIComponent(env.GITHUB_BRANCH || 'main');
  const lookup = await fetch(url, { headers: githubHeaders(env) });
  if (lookup.status === 404) return false;
  const file = await lookup.json().catch(() => ({}));
  if (!lookup.ok) throw new Error(file.message || 'Could not locate document in GitHub.');

  const deleted = await fetch(githubContentUrl(path, env), {
    method: 'DELETE',
    headers: githubHeaders(env),
    body: JSON.stringify({
      message: 'Delete permanent show document ' + file.name,
      sha: file.sha,
      branch: env.GITHUB_BRANCH || 'main'
    })
  });
  const result = await deleted.json().catch(() => ({}));
  if (!deleted.ok) throw new Error(result.message || 'GitHub document deletion failed.');
  return true;
}


/* CLOUDCONVERT DOCX-TO-PDF CONVERSION
 *
 * Uses CloudConvert's import/upload task, not base64 import, so DOCX
 * files larger than 10 MB are supported. The API key exists only in
 * the Worker secret CLOUDCONVERT_API_KEY.
 */

async function convertDocxToPdf(file, env) {
  if (!env.CLOUDCONVERT_API_KEY) {
    throw new Error('DOCX conversion is not configured. Add the CLOUDCONVERT_API_KEY Worker secret.');
  }

  const createResponse = await fetch('https://api.cloudconvert.com/v2/jobs', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + env.CLOUDCONVERT_API_KEY,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify({
      tasks: {
        'upload-docx': { operation: 'import/upload' },
        'convert-docx': {
          operation: 'convert',
          input: 'upload-docx',
          input_format: 'docx',
          output_format: 'pdf'
        },
        'export-pdf': {
          operation: 'export/url',
          input: 'convert-docx'
        }
      }
    }),
    signal: AbortSignal.timeout(20000)
  });

  const created = await createResponse.json().catch(() => ({}));
  if (!createResponse.ok || !created.data?.id) {
    throw new Error(created.message || created.data?.message || 'CloudConvert could not start the conversion job.');
  }

  const jobId = created.data.id;
  const uploadTask = (created.data.tasks || []).find(task =>
    task.name === 'upload-docx' || task.operation === 'import/upload'
  );
  const uploadFormInfo = uploadTask?.result?.form;

  if (!uploadFormInfo?.url || !uploadFormInfo?.parameters) {
    throw new Error('CloudConvert did not return an upload form for the DOCX file.');
  }

  const uploadForm = new FormData();
  for (const [key, value] of Object.entries(uploadFormInfo.parameters)) {
    uploadForm.append(key, String(value));
  }
  uploadForm.append('file', file, file.name || 'document.docx');

  const uploaded = await fetch(uploadFormInfo.url, {
    method: 'POST',
    body: uploadForm,
    signal: AbortSignal.timeout(60000)
  });
  if (!uploaded.ok) {
    throw new Error('CloudConvert rejected the DOCX upload (HTTP ' + uploaded.status + ').');
  }

  let completedJob = null;
  for (let attempt = 0; attempt < 55; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 1000));

    const statusResponse = await fetch(
      'https://api.cloudconvert.com/v2/jobs/' + encodeURIComponent(jobId),
      {
        headers: {
          'Authorization': 'Bearer ' + env.CLOUDCONVERT_API_KEY,
          'Accept': 'application/json'
        },
        signal: AbortSignal.timeout(15000)
      }
    );
    const statusData = await statusResponse.json().catch(() => ({}));

    if (!statusResponse.ok) {
      throw new Error(statusData.message || 'Could not check CloudConvert conversion status.');
    }

    const job = statusData.data;
    if (job?.status === 'error') {
      const failed = (job.tasks || []).find(task => task.status === 'error');
      throw new Error(failed?.message || 'CloudConvert could not convert this DOCX file.');
    }
    if (job?.status === 'finished') {
      completedJob = job;
      break;
    }
  }

  if (!completedJob) {
    throw new Error('DOCX conversion is taking too long. Please try again in a moment.');
  }

  const exportTask = (completedJob.tasks || []).find(task =>
    task.name === 'export-pdf' || task.operation === 'export/url'
  );
  const exportUrl = exportTask?.result?.files?.[0]?.url;
  if (!exportUrl) {
    throw new Error('CloudConvert finished, but did not provide a PDF download URL.');
  }

  const pdfResponse = await fetch(exportUrl, {
    signal: AbortSignal.timeout(30000)
  });
  if (!pdfResponse.ok) {
    throw new Error('Could not download the converted PDF from CloudConvert.');
  }

  const pdfBytes = await readLimitedBody(
    pdfResponse,
    MAX_CONVERTED_PDF_BYTES,
    'Converted PDF'
  );
  if (String.fromCharCode(...pdfBytes.subarray(0, 5)) !== '%PDF-') {
    throw new Error('CloudConvert returned a file that is not a valid PDF.');
  }

  return pdfBytes;
}


/* DOCUMENT API */

async function uploadPermanentDocument(file, env) {
  if (!DOCUMENT_TYPES.has(file.type)) {
    throw new Error('Only PDF and DOCX documents are accepted.');
  }
  if (!file.size || file.size > MAX_DOCUMENT_BYTES) {
    throw new Error('Documents must be between 1 byte and 25 MB.');
  }

  const originalBytes = new Uint8Array(await file.arrayBuffer());
  const detected = detectDocumentType(originalBytes);
  if (detected !== file.type) {
    throw new Error('The document content does not match its declared file type.');
  }

  const baseName = safeName(file.name.replace(/\.[^.]+$/, '') || 'document');
  const extension = detected === 'application/pdf' ? 'pdf' : 'docx';
  const stem = DOCUMENT_FOLDER + '/' + Date.now() + '-' +
    crypto.randomUUID() + '-' + baseName;
  const originalPath = stem + '.' + extension;
  const originalUpload = await uploadDocumentBytesToGitHub(
    originalBytes,
    originalPath,
    'Add permanent show document ' + baseName,
    env
  );

  let previewPath = originalPath;
  let previewUrl = documentRawUrl(originalPath, env);

  if (detected === DOCX_TYPE) {
    try {
      const pdfBytes = await convertDocxToPdf(file, env);
      previewPath = stem + '.preview.pdf';
      await uploadDocumentBytesToGitHub(
        pdfBytes,
        previewPath,
        'Add PDF reading copy for ' + baseName,
        env
      );
      previewUrl = documentRawUrl(previewPath, env);
    } catch (error) {
      // Avoid leaving an orphaned DOCX if conversion fails.
      try { await deleteGitHubDocumentPath(originalPath, env); } catch (_) {}
      throw error;
    }
  }

  return {
    id: originalPath,
    path: originalPath,
    name: originalPath.split('/').pop(),
    type: detected,
    size: originalBytes.length,
    addedAt: Date.now(),
    url: documentRawUrl(originalPath, env),
    previewPath,
    previewUrl
  };
}

async function listDocumentsFromGitHub(env) {
  const apiUrl = githubContentUrl(DOCUMENT_FOLDER, env) +
    '?ref=' + encodeURIComponent(env.GITHUB_BRANCH || 'main');

  const response = await fetch(apiUrl, { headers: githubHeaders(env) });
  if (response.status === 404) return [];

  const result = await response.json().catch(() => []);
  if (!response.ok) throw new Error(result.message || 'Could not list permanent documents.');
  if (!Array.isArray(result)) return [];

  const files = result.filter(item => item.type === 'file');
  const byName = new Map(files.map(item => [item.name, item]));

  return files
    .filter(item =>
      /\.(pdf|docx)$/i.test(item.name) &&
      !/\.preview\.pdf$/i.test(item.name)
    )
    .map(item => {
      const isDocx = /\.docx$/i.test(item.name);
      const previewName = isDocx
        ? item.name.replace(/\.docx$/i, '.preview.pdf')
        : item.name;
      const preview = byName.get(previewName);
      const previewPath = isDocx
        ? (preview?.path || null)
        : item.path;

      return {
        id: item.path,
        path: item.path,
        name: item.name,
        type: isDocx
          ? DOCX_TYPE
          : 'application/pdf',
        size: item.size,
        addedAt: Number((item.name.match(/^(\d{10,})-/) || [])[1]) || null,
        url: documentRawUrl(item.path, env),
        previewPath,
        previewUrl: previewPath ? documentRawUrl(previewPath, env) : null
      };
    });
}

async function deletePermanentDocument(pathValue, env) {
  const folder = DOCUMENT_FOLDER + '/';
  if (
    typeof pathValue !== 'string' ||
    !pathValue.startsWith(folder) ||
    pathValue.includes('..') ||
    pathValue.includes('\\') ||
    !/\.(pdf|docx)$/i.test(pathValue) ||
    /\.preview\.pdf$/i.test(pathValue)
  ) {
    throw new Error('Invalid document path.');
  }

  // Delete the original, then its generated PDF reading copy if it is DOCX.
  await deleteGitHubDocumentPath(pathValue, env);
  if (/\.docx$/i.test(pathValue)) {
    const previewPath = pathValue.replace(/\.docx$/i, '.preview.pdf');
    await deleteGitHubDocumentPath(previewPath, env);
  }
  return { deleted: true, path: pathValue };
}

async function getDocumentFile(form) {
  const file = form.get('file');
  if (!(file instanceof File)) {
    throw new Error('Missing PDF or DOCX file.');
  }
  if (!DOCUMENT_TYPES.has(file.type)) {
    throw new Error('Only PDF and DOCX documents are accepted.');
  }
  if (file.size < 1 || file.size > MAX_DOCUMENT_BYTES) {
    throw new Error('Documents must be between 1 byte and 25 MB.');
  }
  const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (detectDocumentType(bytes) !== file.type) {
    throw new Error('The document content does not match its declared file type.');
  }
  return file;
}


/* MAIN REQUEST HANDLER */

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowedOrigin = env.APP_ORIGIN || '';
    const cors = corsHeaders(origin, allowedOrigin);
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (!['GET', 'POST', 'DELETE'].includes(request.method)) {
      return json({ error: 'Method not allowed' }, 405, cors);
    }

    if (allowedOrigin && origin !== allowedOrigin) {
      return json({ error: 'Origin not allowed' }, 403, cors);
    }

    if (
      pathname !== '/' &&
      pathname !== '/import-url' &&
      pathname !== '/documents' &&
      pathname !== '/documents/preview'
    ) {
      return json({ error: 'Not found' }, 404, cors);
    }

    try {
      const auth = await authenticate(request, env);
      if (auth.error) return json({ error: auth.error }, auth.status, cors);

      if (pathname === '/documents' && request.method === 'GET') {
        const documents = await listDocumentsFromGitHub(env);
        return json({ documents }, 200, cors);
      }

      if (pathname === '/documents' && request.method === 'DELETE') {
        const path = new URL(request.url).searchParams.get('path') || '';
        const result = await deletePermanentDocument(path, env);
        return json(result, 200, cors);
      }

      if (pathname === '/documents/preview' && request.method === 'POST') {
        const form = await request.formData();
        const file = await getDocumentFile(form);
        if (file.type !== DOCX_TYPE) {
          throw new Error('Only DOCX files need conversion. PDFs can be opened directly.');
        }
        const pdfBytes = await convertDocxToPdf(file, env);
        return new Response(pdfBytes, {
          status: 200,
          headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': 'inline; filename="document-reading-copy.pdf"',
            'Cache-Control': 'no-store',
            ...cors
          }
        });
      }

      if (pathname === '/documents' && request.method === 'POST') {
        const form = await request.formData();
        const file = await getDocumentFile(form);
        const saved = await uploadPermanentDocument(file, env);
        return json(saved, 200, cors);
      }

      if (pathname === '/import-url') {
        if (request.method !== 'POST') {
          return json({ error: 'Method not allowed' }, 405, cors);
        }
        const body = await request.json().catch(() => null);
        const sourceUrl = body?.url;
        if (typeof sourceUrl !== 'string' || !isPublicHttpsUrl(sourceUrl)) {
          return json({ error: 'Enter a valid public HTTPS image URL.' }, 400, cors);
        }
        const remote = await fetchRemoteImage(sourceUrl);
        const saved = await uploadBytesToGitHub(
          remote.bytes, remote.contentType, remote.filename, env
        );
        return json(saved, 200, cors);
      }

      if (pathname === '/') {
        if (request.method !== 'POST') {
          return json({ error: 'Method not allowed' }, 405, cors);
        }
        const form = await request.formData();
        const file = form.get('file');
        if (!(file instanceof File)) {
          return json({ error: 'Missing image file' }, 400, cors);
        }
        if (!ALLOWED_TYPES.has(file.type)) {
          return json({ error: 'Only JPG, PNG, WEBP and GIF images are accepted' }, 415, cors);
        }
        if (file.size < 1 || file.size > MAX_BYTES) {
          return json({ error: 'Image must be between 1 byte and 8 MB' }, 413, cors);
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        const detected = detectImageType(bytes);
        if (detected !== file.type) {
          return json({ error: 'The uploaded file content does not match its image type.' }, 415, cors);
        }
        const saved = await uploadBytesToGitHub(
          bytes, file.type, file.name || 'image', env
        );
        return json(saved, 200, cors);
      }

      return json({ error: 'Not found' }, 404, cors);
    } catch (error) {
      const message = error?.message || 'Unexpected upload error';
      const status = /only pdf and docx|missing pdf|maximum|between 1 byte|content does not match|only docx/i.test(message)
        ? 400
        : 500;
      return json({ error: message }, status, cors);
    }
  }
};
