# OnAir Script Studio — DOCX-to-PDF conversion setup

The test branch now includes automatic DOCX-to-PDF reading copies.

## What happens

- Temporary DOCX files remain in this browser's IndexedDB.
- Opening a temporary DOCX asks the Cloudflare Worker to convert it. The PDF reading copy is cached locally.
- Making a DOCX permanent stores both the original DOCX and a generated PDF reading copy in `onair-documents/` on GitHub.
- The Files Manager presents the pair as one document.
- Opening a permanent DOCX uses its PDF reading copy.
- Deleting a DOCX removes both the original and its generated PDF.
- Original PDF documents are stored and opened directly.

## 1. Create a CloudConvert API key

Create an API key in your CloudConvert account with these scopes:

- `task.write`
- `task.read`

The Worker uses the CloudConvert API's `import/upload`, `convert`, and `export/url` tasks. It uses the upload task so documents larger than 10 MB do not need to be embedded as base64 in the job request.

Documentation:
- [CloudConvert API quickstart](https://cloudconvert.com/docs/getting-started/quickstart-guide)
- [CloudConvert import/upload](https://cloudconvert.com/docs/import-export/import-files)
- [CloudConvert jobs API](https://cloudconvert.com/docs/api-reference/jobs)

## 2. Add the Cloudflare secret

In Cloudflare:

1. Open **Workers & Pages**.
2. Select the existing `onair-image-upload` Worker.
3. Open **Settings → Variables and Secrets**.
4. Add a secret named exactly `CLOUDCONVERT_API_KEY`.
5. Paste the API key as its value.
6. Save.

Do not add the key to the HTML app or GitHub repository.

## 3. Deploy the Worker code

Use the complete Worker source in `cloudflare-worker.js` on the `onair-production-suite-v1` branch.

Replace the existing Worker source with that complete file and deploy it. Existing image routes and their authentication are retained.

Existing Worker variables and the `GITHUB_TOKEN` secret remain unchanged. The only new setting is the `CLOUDCONVERT_API_KEY` secret.

## 4. Test

Test with a small DOCX first:

1. Add the DOCX to the Files Manager as a temporary document.
2. Open it. The Worker should convert it and the app should display the PDF reading copy.
3. Close and reopen it. The locally cached PDF should open without another conversion.
4. Choose **Make permanent**.
5. Check that GitHub contains both the original `.docx` and its paired `.preview.pdf` file in `onair-documents/`.
6. Refresh the Files Manager. The pair should appear as one document.
7. Open the permanent DOCX and confirm it displays the PDF copy.
8. Delete the document only after checking that no rundown blocks reference it. Both GitHub files should be deleted together.

## Notes and limits

- DOCX conversion requires a working CloudConvert account and available conversion credits.
- The Worker accepts DOCX/PDF uploads up to 25 MB. Converted PDFs are limited to 20 MB.
- The Worker waits for CloudConvert to finish the conversion; unusually slow jobs may time out and need to be retried.
- The generated PDF is a reading copy. The original DOCX is retained unchanged.
- Conversion can alter layout slightly depending on fonts, embedded objects, and Word-specific features.
- The test app changes are on `onair-production-suite-v1`; the production `main` branch has not been modified.
- Code syntax was checked, but end-to-end conversion has not yet been tested with a real DOCX or deployed Worker.
