import { AssetStorage } from './storage';
import { vaultAssetPath } from './references';

export interface UnusedAttachment {
  key: string;
  vaultPath: string;
  size: number;
}

/** List managed local attachments under `{assetsDir}` that have zero references across the vault. */
export async function scanUnusedAttachments(
  storage: AssetStorage,
  assetsDir: string,
  namespace: string,
  referencedKeys: ReadonlySet<string>,
): Promise<UnusedAttachment[]> {
  const unused: UnusedAttachment[] = [];
  for await (const key of storage.keys(namespace)) {
    if (referencedKeys.has(key)) continue;
    try {
      const metadata = await storage.describe(key);
      unused.push({
        key,
        vaultPath: vaultAssetPath(assetsDir, key),
        size: metadata.size,
      });
    } catch {
      /* Ignore unreadable/non-regular entries during unused-file scan. */
    }
  }
  unused.sort((a, b) => a.vaultPath.localeCompare(b.vaultPath));
  return unused;
}
