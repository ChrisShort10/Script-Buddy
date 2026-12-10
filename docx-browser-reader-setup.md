# OnAir Script Studio — Browser-based DOCX reader

The test branch now renders DOCX files directly in the browser using `docx-preview`. The original DOCX is retained; no PDF reading copy is generated.

## What happens

- PDF documents continue to open in the existing PDF iframe reader.
- DOCX documents are rendered in the document reader using the browser-side `docx-preview` library.
- The renderer is loaded on demand from jsDelivr when the first DOCX is opened.
- Temporary documents remain in this browser's IndexedDB.
- Permanent documents are stored as their original DOCX or PDF in GitHub under `onair-documents/`.
- The Files Manager continues to show one entry per document.
- Existing legacy `.preview.pdf` files are hidden from the list and are removed when their paired DOCX is deleted.

## API keys and authentication

- **No CloudConvert account, API key, conversion credits, or DOCX conversion endpoint is required.**
- Keep the existing `GITHUB_TOKEN` Worker secret. It is still required for permanent GitHub uploads and deletes.
- Firebase authentication remains in place to protect the Worker and the document library.
- The browser downloads the DOCX renderer library from jsDelivr. This is a static JavaScript library, not a conversion API.

## Deploy

1. Open the existing `onair-image-upload` Worker in Cloudflare.
2. Replace its source with the complete `cloudflare-worker.js` from this branch.
3. Deploy the Worker.
4. Do not add a `CLOUDCONVERT_API_KEY` secret. If one was added solely for the previous DOCX conversion implementation, it is no longer used and can be removed.
5. Keep the existing Worker variables and `GITHUB_TOKEN` secret unchanged.

The app changes are in `index.html` on `onair-production-suite-v1`. The test branch is not automatically the live GitHub Pages site unless Pages is configured to deploy that branch.

## Test

1. Open the test version of OnAir Script Studio.
2. Open Files Manager and add a small DOCX as a temporary document.
3. Open it. The reader should load the renderer and display the original Word document.
4. Close and reopen it to confirm it renders again.
5. Make it permanent. The Worker should upload only the original DOCX to GitHub.
6. Refresh Files Manager and open the permanent DOCX.
7. Upload and open a PDF to confirm the existing PDF reader still works.
8. If you have old permanent DOCX entries with generated `.preview.pdf` companions, confirm they still appear as a single document.

## Limitations

- `docx-preview` is a browser renderer, not Microsoft Word. Complex layouts, fonts, tracked changes, embedded objects, and some advanced Word features may look different.
- The renderer needs an internet connection the first time it is loaded from the CDN.
- DOCX rendering is client-side; permanent storage still uses the existing authenticated Worker and GitHub integration.
- The source changes have been committed to the test branch. A live browser test with representative DOCX files and deployment of the Worker have not yet been performed.
