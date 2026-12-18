# Pictether

![Language support](https://img.shields.io/badge/Language-English%20%7C%20Chinese-blue)

**English** · [简体中文](README.zh-CN.md)

**Keep your vault clean. Keep your attachments organized.**

Pictether is a simple, local-first attachment manager for Obsidian Desktop. Paste, drag, and organize images, videos, and PDFs cleanly by date inside a vault folder using standard Markdown relative links, with optional private S3-compatible backup.

## Why Pictether?

- **Native everywhere.** Notes use standard Markdown relative paths (`_assets/YYYY-MM-DD/HHmmss-xxxxxx.ext`). Obsidian renders them natively without DOM hacks, and Typora, VS Code, or GitHub open them directly.
- **Clean sidebar.** Hide the attachment folder in Obsidian's file explorer with one toggle, while keeping native indexing and automatic link updates when moving notes.
- **Organized by time.** Immutable `YYYY-MM-DD/HHmmss-xxxxxx.ext` paths never break when you rename or move notes.
- **Private cloud backup & explicit recovery.** Optionally back up to a private S3-compatible bucket (never public URLs) and run **Restore Missing Attachments** whenever you need to backfill local files.
- **Clean up & share easily.** Scan and trash zero-reference local attachments, or export any note with its attachments as a `.zip` archive.

*Your notes stay in Obsidian. Your attachments stay organized.*

## Usage

1. **Choose an attachment folder.** Set the vault-relative attachment folder in settings (default `_assets`). Toggle **Hide attachment folder in file explorer** to keep the sidebar clean.
2. **Insert attachments.** Paste or drag images, videos, and PDFs into a note, or run **Insert Attachment**. Obsidian renders them natively.
3. **Connect private object storage (optional).** Enter your S3 endpoint and bucket, add credentials under **Access credentials**, test the connection, and save. For Cloudflare R2, use `auto` as the signing region. Cloud keys stay `{namespace}/YYYY-MM-DD/filename`.
4. **Enable automatic backup.** Existing and new local attachments are backed up asynchronously to your private bucket.
5. **Restore missing attachments.** Run **Restore Missing Attachments** (command or settings button) to explicitly download and verify missing local files from object storage.
6. **Clean unused attachments.** Run **Clean Unused Attachments** to scan for local attachments with no note references and move confirmed files to trash.
7. **Export a note.** Run **Export Note with Attachments** (command or file right-click menu) to save a `.zip` archive (or folder) containing the note and its `assets/` directory.

## Compatibility

Pictether currently supports **Obsidian Desktop only**.

The interface follows Obsidian's language setting: Chinese locales use Simplified Chinese; English and other locales use English. No separate plugin language setting is needed. After changing Obsidian's language, follow its reload prompt.

**Supported formats:**
- **Images:** PNG, JPEG, WebP, GIF, BMP, AVIF, and SVG.
- **Videos:** MKV, MOV, MP4, OGV, and WebM. Playback depends on the codec.
- **Documents:** PDF.

New JSON and Markdown imports remain with Obsidian. Audio, HEIC, and TIFF are not supported.

## Important Notes

Attachments live inside your vault under the configured attachment folder (add `_assets/` to `.gitignore` if you want Git to track notes only). Cloud storage stays strictly private and is only read when you explicitly run **Restore Missing Attachments**.

Cloud storage is optional for local use. A successful connection test does not verify upload permissions.

### Reset Warning

**Reset deletes all managed local attachments in the current attachment folder. Unbacked files cannot be recovered.**

Review the directory and file counts before confirming. Notes and cloud attachments are preserved. Reconfigure object storage afterward to restore backed-up attachments.

---

Author: [dhengsun](https://github.com/dhengsun) · [MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)