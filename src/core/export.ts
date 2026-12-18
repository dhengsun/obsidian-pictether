import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AssetStorage, bufferSource } from './storage';
import { digest } from './images';
import { findVaultMarkdownAssets, vaultMediaEmbedMarkers, type MarkdownAsset } from './markdown';
import { writeZip, type ZipEntry } from './zip';

function validateNoteName(noteName: string): string {
  if (
    !noteName ||
    path.basename(noteName) !== noteName ||
    noteName.includes('\\') ||
    [...noteName].some((character) => character.charCodeAt(0) < 32) ||
    noteName === '.' ||
    noteName === '..'
  )
    throw new Error('Unsafe export note name.');
  return noteName.endsWith('.md') ? noteName : `${noteName}.md`;
}

export interface PreparedExport {
  noteFileName: string;
  baseName: string;
  markdown: string;
  files: { key: string; name: string }[];
}

async function prepareExport(
  markdown: string,
  noteName: string,
  matches: MarkdownAsset[],
  embedMarkers: number[],
  storage: AssetStorage,
  ensureLocal: (key: string) => Promise<unknown>,
): Promise<PreparedExport> {
  const noteFileName = validateNoteName(noteName);
  const files = new Map<string, { name: string }>();
  const names = new Map<string, string>();
  for (const { reference: ref } of matches) {
    if (files.has(ref.key)) continue;
    try {
      await ensureLocal(ref.key);
    } catch {
      throw new Error(`Cannot export missing or unsafe attachment: ${ref.key}`);
    }
    let name = ref.filename;
    if (names.has(name) && names.get(name) !== ref.key) {
      name = `${digest(Buffer.from(ref.key)).slice(0, 16)}-${ref.filename}`;
    }
    if (names.has(name)) throw new Error(`Export filename collision: ${ref.key}`);
    names.set(name, ref.key);
    files.set(ref.key, { name });
  }
  let result = markdown;
  const edits = matches.map((match) => ({
    from: match.from,
    to: match.to,
    text: `assets/${files.get(match.reference.key)!.name}`,
  }));
  for (const from of embedMarkers) edits.push({ from, to: from + 1, text: '' });
  for (const edit of edits.sort((a, b) => b.from - a.from))
    result = result.slice(0, edit.from) + edit.text + result.slice(edit.to);
  return {
    noteFileName,
    baseName: noteFileName.replace(/\.md$/i, ''),
    markdown: result,
    files: [...files.entries()].map(([key, { name }]) => ({ key, name })),
  };
}

async function writeExportDirectory(
  prepared: PreparedExport,
  parent: string,
  storage: AssetStorage,
): Promise<string> {
  if (!path.isAbsolute(parent))
    throw new Error('Export destination must be an absolute directory.');
  await fs.access(parent);
  const output = path.join(parent, `${prepared.baseName}-pictether-${randomUUID()}`);
  await fs.mkdir(output);
  // Marker survives interrupted/failed exports; note.md is published last.
  const marker = path.join(output, 'EXPORT-INCOMPLETE.txt');
  await fs.writeFile(
    marker,
    'Export did not finish. Do not treat this directory as a complete export.\n',
    { flag: 'wx' },
  );
  await fs.mkdir(path.join(output, 'assets'));
  for (const { key, name } of prepared.files)
    await storage.copyTo(key, path.join(output, 'assets', name));
  await fs.writeFile(path.join(output, prepared.noteFileName), prepared.markdown, { flag: 'wx' });
  await fs.unlink(marker);
  return output;
}

export async function exportVaultNoteToDirectory(
  markdown: string,
  noteVaultPath: string,
  noteName: string,
  parent: string,
  assetsDir: string,
  namespace: string,
  storage: AssetStorage,
): Promise<string> {
  if (!path.isAbsolute(parent))
    throw new Error('Export destination must be an absolute directory.');
  const prepared = await prepareExport(
    markdown,
    noteName,
    findVaultMarkdownAssets(markdown, noteVaultPath, assetsDir, namespace),
    vaultMediaEmbedMarkers(markdown, noteVaultPath, assetsDir, namespace),
    storage,
    (key) => storage.describe(key),
  );
  return writeExportDirectory(prepared, parent, storage);
}

export async function exportVaultNoteToZip(
  markdown: string,
  noteVaultPath: string,
  noteName: string,
  assetsDir: string,
  namespace: string,
  storage: AssetStorage,
  write: (chunk: Uint8Array) => Promise<void>,
): Promise<{ files: number }> {
  const prepared = await prepareExport(
    markdown,
    noteName,
    findVaultMarkdownAssets(markdown, noteVaultPath, assetsDir, namespace),
    vaultMediaEmbedMarkers(markdown, noteVaultPath, assetsDir, namespace),
    storage,
    (key) => storage.describe(key),
  );
  const now = new Date();
  const entries: ZipEntry[] = [
    {
      name: `${prepared.baseName}/${prepared.noteFileName}`,
      source: bufferSource(Buffer.from(prepared.markdown, 'utf8')),
      mtime: now,
    },
    ...prepared.files.map(({ key, name }) => ({
      name: `${prepared.baseName}/assets/${name}`,
      source: storage.stream(key),
      mtime: now,
    })),
  ];
  await writeZip(entries, write);
  return { files: prepared.files.length };
}
