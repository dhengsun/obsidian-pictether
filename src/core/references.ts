import { t } from './i18n';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export interface AssetReference {
  namespace: string;
  date: string;
  filename: string;
  key: string;
}
export const UUID_FILE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpe?g|webp|gif|bmp|avif|svg|mkv|mov|mp4|ogv|webm|pdf|md)$/;
export const SHORT_FILE =
  /^(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]-[0-9a-f]{6}\.(png|jpe?g|webp|gif|bmp|avif|svg|mkv|mov|mp4|ogv|webm|pdf|md)$/;
export function validateNamespace(value: string): string {
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}$/u.test(value) || value !== value.normalize('NFC')) {
    throw new Error(
      'Namespace must contain 1–80 letters, numbers, underscores or hyphens; start with a letter or number.',
    );
  }
  return value;
}
/** Validate a safe, non-dot Vault-relative directory path such as `_assets` or `media/assets`. */
export function validateAssetsDir(value: string): string {
  const normalized = value
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!normalized || path.isAbsolute(value.trim()) || /^[A-Za-z]:/.test(normalized))
    throw new Error('Attachment folder must be a relative path inside the vault.');
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (
      !segment ||
      segment.includes('.') ||
      /[<>:"|?*\r\n]/.test(segment) ||
      [...segment].some((character) => character.charCodeAt(0) < 32)
    ) {
      throw new Error('Attachment folder cannot contain dots or invalid path characters.');
    }
  }
  return segments.join('/');
}
export function defaultNamespace(name: string): string {
  const candidate = name
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 80);
  return validateNamespace(candidate || 'vault');
}
export function localDate(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
function validDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const calendar = new Date(`${date}T12:00:00Z`);
  return Number.isFinite(calendar.getTime()) && calendar.toISOString().slice(0, 10) === date;
}
/** Validate the logical key `namespace/date/filename` shared by disk, cloud and records. */
export function parseKey(key: string): AssetReference {
  const parts = key.split('/');
  if (parts.length !== 3) throw new Error(`Invalid asset key: ${key}`);
  const [namespace, date, filename] = parts as [string, string, string];
  validateNamespace(namespace);
  if (!validDate(date)) throw new Error('Invalid import date.');
  if (!UUID_FILE.test(filename) && !SHORT_FILE.test(filename))
    throw new Error('Invalid attachment filename.');
  return { namespace, date, filename, key };
}
export function newReference(
  namespace: string,
  extension: string,
  now = new Date(),
): AssetReference {
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((value) => String(value).padStart(2, '0'))
    .join('');
  return parseKey(
    `${validateNamespace(namespace)}/${localDate(now)}/${time}-${randomBytes(3).toString('hex')}.${extension}`,
  );
}

function decodedCandidates(source: string): string[] {
  const candidates = [source];
  if (/%[0-9a-f]{2}/i.test(source)) {
    try {
      candidates.push(decodeURIComponent(source));
    } catch {
      /* Not percent-encoded text; keep the literal candidate only. */
    }
  }
  return candidates;
}

/** Vault-relative POSIX path `{assetsDir}/{date}/{filename}`. */
export function vaultAssetPath(assetsDir: string, key: string): string {
  const dir = validateAssetsDir(assetsDir);
  const ref = parseKey(key);
  return `${dir}/${ref.date}/${ref.filename}`;
}
/** Standard Markdown relative link from a note inside the Vault to `{assetsDir}/{date}/{filename}`. */
export function relativeMarkdownAssetPath(
  noteVaultPath: string,
  assetsDir: string,
  key: string,
): string {
  const target = vaultAssetPath(assetsDir, key);
  const noteDir = path.posix.dirname(noteVaultPath.replace(/\\/g, '/').replace(/^\/+/, ''));
  const fromDir = noteDir === '.' ? '' : noteDir;
  const relative = path.posix.relative(fromDir, target);
  if (/[<>\r\n]/.test(relative))
    throw new Error('Attachment path contains characters unsafe in Markdown.');
  return /[\s()]/.test(relative) ? `<${relative}>` : relative;
}
/** Standard Markdown image embed or legacy MD link using a Vault-relative path. */
export function relativeAttachmentMarkdown(
  noteVaultPath: string,
  assetsDir: string,
  key: string,
  label = t('Attachment'),
): string {
  const target = relativeMarkdownAssetPath(noteVaultPath, assetsDir, key);
  const text = label.replace(/[\r\n]/g, ' ').replace(/[\\[\]]/g, '\\$&');
  return `${/\.md$/.test(key) ? '' : '!'}[${text}](${target})`;
}
/** Resolve a Markdown relative URL inside a note to a managed key under `{assetsDir}/{date}/{filename}`. */
export function parseVaultRelativePath(
  source: string,
  noteVaultPath: string,
  assetsDir: string,
  namespace: string,
): AssetReference | undefined {
  if (!source) return undefined;
  let dir: string, ns: string;
  try {
    dir = validateAssetsDir(assetsDir);
    ns = validateNamespace(namespace);
  } catch {
    return undefined;
  }
  const noteDir = path.posix.dirname(noteVaultPath.replace(/\\/g, '/').replace(/^\/+/, ''));
  const fromDir = noteDir === '.' ? '' : noteDir;
  for (const candidate of decodedCandidates(source.trim())) {
    if (
      !candidate ||
      /^[a-z][a-z0-9+.-]*:/i.test(candidate) ||
      candidate.startsWith('//') ||
      candidate.includes('?') ||
      candidate.includes('#')
    )
      continue;
    const slash = candidate.replace(/\\/g, '/');
    const resolved = slash.startsWith('/')
      ? path.posix.normalize(slash.replace(/^\/+/, ''))
      : path.posix.normalize(fromDir ? `${fromDir}/${slash}` : slash);
    if (resolved.startsWith('..') || !resolved.startsWith(`${dir}/`)) continue;
    const rest = resolved.slice(dir.length + 1);
    const parts = rest.split('/');
    if (parts.length !== 2) continue;
    try {
      return parseKey(`${ns}/${parts[0]}/${parts[1]}`);
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Archived backup metadata may outlive format support. Validate its address
 * without advertising that extension as a supported attachment type. */
export function validateRecordKey(key: string): void {
  const parts = key.split('/');
  if (parts.length !== 3) throw new Error('Invalid backup record key.');
  const [namespace, date, filename] = parts;
  const match = /^(.+)\.([a-z0-9]{1,12})$/.exec(filename!);
  if (!match) throw new Error('Invalid backup filename.');
  parseKey(`${namespace}/${date}/${match[1]}.png`);
}
