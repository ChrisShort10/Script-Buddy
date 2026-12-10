# Obsolete: DOCX-to-PDF conversion setup

This guide describes the previous CloudConvert-based implementation and is no longer applicable.

OnAir Script Studio now renders DOCX files directly in the browser using `docx-preview`. No CloudConvert API key or conversion service is required.

See [docx-browser-reader-setup.md](docx-browser-reader-setup.md) for the current implementation and deployment instructions. Keep the existing `GITHUB_TOKEN` Worker secret and Firebase authentication; only the CloudConvert dependency has been removed.
