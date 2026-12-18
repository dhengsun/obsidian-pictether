import { setLanguageProvider, t } from './core/i18n';
import {
  FileSystemAdapter,
  getLanguage,
  MarkdownView,
  Modal,
  Notice,
  Plugin,
  requireApiVersion,
  Setting,
  TFile,
} from 'obsidian';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { AssetStorage, blobSource, type CheckedAsset } from './core/storage';
import {
  defaultNamespace,
  parseKey,
  relativeAttachmentMarkdown,
  validateAssetsDir,
  vaultAssetPath,
  type AssetReference,
} from './core/references';
import { DEFAULT_SETTINGS, settingsState, Settings, StateStore, isRecord } from './core/state';
import { SqliteJobStore } from './core/job-store';
import { BackupQueue, AssetRecovery } from './core/backup';
import {
  CloudConfigurationError,
  R2Backup,
  cloudFailureMessage,
  validateR2SecretReferences,
} from './core/r2';
import { findReferencedVaultKeys } from './core/markdown';
import { exportVaultNoteToDirectory, exportVaultNoteToZip } from './core/export';
import { scanUnusedAttachments, type UnusedAttachment } from './core/cleanup';
import { ImportAnchors, Insertion, selectImages, supportedFile } from './obsidian/importing';
import { PictetherSettings } from './obsidian/settings';
import { CredentialsManager } from './obsidian/credentials';
import {
  clearStateBackups,
  clearLocalAttachments,
  scanLocalReset,
  LocalResetError,
  type LocalResetPlan,
} from './core/reset';

interface SaveFilePickerHandle {
  createWritable(): Promise<{
    write(data: Uint8Array): Promise<void>;
    close(): Promise<void>;
    abort(): Promise<void>;
  }>;
}
type SaveFilePicker = (options: {
  suggestedName?: string;
  types?: { description?: string; accept: Record<string, string[]> }[];
}) => Promise<SaveFilePickerHandle>;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const VAULT_BINARY_LIMIT = 32 * 1024 * 1024;

export default class PictetherPlugin extends Plugin {
  private state!: StateStore;
  private jobs?: SqliteJobStore;
  private config!: Settings;
  private storage!: AssetStorage;
  private queue?: BackupQueue;
  private recovery?: AssetRecovery;
  private anchors!: ImportAnchors;
  private disposed = false;
  private cloud?: R2Backup;
  private importTasks = new Set<Promise<void>>();
  private credentials!: CredentialsManager;
  private changing = false;
  private mutationTail: Promise<unknown> = Promise.resolve();
  private autoTask?: Promise<void>;
  private autoDiscovered = false;
  private cloudTasks = new Set<Promise<void>>();
  private pluginDirectory = '';
  private vaultDirectory = '';
  private folderObservers: MutationObserver[] = [];
  private folderSyncScheduled = false;

  private activeAssetsDir(settings: Settings = this.config): string {
    try {
      return validateAssetsDir(settings.assetsDir);
    } catch {
      return DEFAULT_SETTINGS.assetsDir;
    }
  }
  private activeStorageRoot(settings: Settings = this.config): string {
    return path.join(this.vaultDirectory, this.activeAssetsDir(settings));
  }
  private resetProtectedPaths(): string[] {
    const protectedPaths = [this.pluginDirectory];
    if (this.app.vault.configDir)
      protectedPaths.push(path.join(this.vaultDirectory, this.app.vault.configDir));
    return protectedPaths;
  }
  private scheduleFolderVisibility(): void {
    if (this.disposed || this.folderSyncScheduled) return;
    this.folderSyncScheduled = true;
    queueMicrotask(() => {
      this.folderSyncScheduled = false;
      if (!this.disposed) this.applyFolderVisibility();
    });
  }
  private disconnectFolderObservers(): void {
    for (const observer of this.folderObservers.splice(0)) observer.disconnect();
  }
  private applyFolderVisibility(): void {
    if (typeof document === 'undefined' || !document.body) return;
    const hide = Boolean(this.config?.hideAssetsDir);
    const target = hide ? this.activeAssetsDir() : '';
    for (const node of document.body.querySelectorAll<HTMLElement>('.pictether-hidden-folder')) {
      const title = node.querySelector<HTMLElement>(':scope > .nav-folder-title');
      if (!hide || title?.dataset.path !== target) node.removeClass('pictether-hidden-folder');
    }
    if (!hide) return;
    for (const title of document.body.querySelectorAll<HTMLElement>(
      '.nav-folder-title[data-path]',
    )) {
      if (title.dataset.path === target)
        title.closest('.nav-folder')?.addClass('pictether-hidden-folder');
    }
  }
  private syncFolderVisibility(): void {
    if (typeof document === 'undefined' || !document.body) return;
    this.disconnectFolderObservers();
    this.applyFolderVisibility();
    if (!this.config?.hideAssetsDir || typeof MutationObserver !== 'function') return;
    for (const explorer of document.body.querySelectorAll<HTMLElement>(
      '.workspace-leaf-content[data-type="file-explorer"]',
    )) {
      const observer = new MutationObserver(() => this.scheduleFolderVisibility());
      observer.observe(explorer, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-path'],
      });
      this.folderObservers.push(observer);
    }
  }
  private async ensureVaultFolder(folderPath: string): Promise<void> {
    const segments = folderPath.split('/').filter(Boolean);
    let current = '';
    for (const segment of segments) {
      current = current ? `${current}/${segment}` : segment;
      if (this.app.vault.getAbstractFileByPath(current)) continue;
      try {
        await this.app.vault.createFolder(current);
      } catch (error) {
        if (!/already exists/i.test(error instanceof Error ? error.message : String(error)))
          throw error;
      }
    }
  }
  private async publishToVault(
    assetsDir: string,
    ref: AssetReference,
    staged: CheckedAsset,
  ): Promise<boolean> {
    if (
      staged.size > VAULT_BINARY_LIMIT ||
      typeof this.app.vault.createBinary !== 'function' ||
      typeof this.app.vault.createFolder !== 'function' ||
      typeof this.app.vault.getAbstractFileByPath !== 'function'
    )
      return false;
    const vaultPath = vaultAssetPath(assetsDir, ref.key);
    await this.ensureVaultFolder(path.posix.dirname(vaultPath));
    const bytes = await fs.readFile(staged.path);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    try {
      await this.app.vault.createBinary(vaultPath, copy.buffer);
      return true;
    } catch (error) {
      if (/already exists/i.test(error instanceof Error ? error.message : String(error))) {
        throw Object.assign(new Error('File already exists.'), { code: 'EEXIST' });
      }
      throw error;
    }
  }
  private async waitForVaultFile(vaultPath: string, timeoutMs = 1500): Promise<void> {
    if (
      typeof this.app.vault.getAbstractFileByPath !== 'function' ||
      typeof this.app.vault.on !== 'function' ||
      this.app.vault.getAbstractFileByPath(vaultPath)
    )
      return;
    await new Promise<void>((resolve) => {
      const done = () => {
        window.clearTimeout(timer);
        this.app.vault.offref(ref);
        resolve();
      };
      const timer = window.setTimeout(done, timeoutMs);
      const ref = this.app.vault.on('create', (file) => {
        if (file.path === vaultPath) done();
      });
      if (this.app.vault.getAbstractFileByPath(vaultPath)) done();
    });
  }

  async onload(): Promise<void> {
    setLanguageProvider(getLanguage);
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter))
      throw new Error(t('Pictether requires a desktop filesystem vault.'));
    this.vaultDirectory = adapter.getBasePath();
    const raw: unknown = await this.loadData();
    const sourceVersion =
      isRecord(raw) && typeof raw.version === 'number' ? raw.version : undefined;
    const settings = settingsState(raw);
    const directory = path.resolve(
      adapter.getBasePath(),
      this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`,
    );
    this.pluginDirectory = directory;
    try {
      this.jobs = await SqliteJobStore.open(
        path.join(directory, 'pictether.sqlite'),
        path.join(directory, 'data.json'),
        sourceVersion,
      );
    } catch (error) {
      const detail =
        error instanceof Error && /^SQLite/.test(error.message)
          ? error.message
          : 'SQLite startup failed.';
      new Notice(
        t(
          'Pictether: {0} Node {1}; Electron {2}. Local attachments and original records are preserved.',
          detail,
          process.versions.node,
          process.versions.electron ?? 'none',
        ),
        20000,
      );
    }
    this.state = new StateStore(settings, (state) => {
      if (!this.jobs)
        return Promise.reject(
          new Error(
            'SQLite unavailable. Original settings/records are preserved; fix database support before saving settings.',
          ),
        );
      return this.saveData(state);
    });
    if (this.jobs) {
      try {
        if (!settings.settings.namespace)
          await this.state.update((state) => {
            state.settings.namespace = defaultNamespace(this.app.vault.getName());
          });
        else if (
          sourceVersion !== 2 ||
          !isRecord(raw) ||
          !isRecord(raw.settings) ||
          !Array.isArray(raw.settings.credentials) ||
          typeof raw.settings.assetsDir !== 'string'
        )
          await this.state.update(() => {});
      } catch {
        new Notice(
          t(
            'Pictether: SQLite records are safe, but settings could not be saved. Original JSON was preserved; retry after fixing disk permissions.',
          ),
          15000,
        );
      }
    }
    this.config = { ...DEFAULT_SETTINGS, ...this.state.snapshot().settings };
    if (!this.config.namespace) this.config.namespace = defaultNamespace(this.app.vault.getName());
    this.storage = new AssetStorage(this.activeStorageRoot(), undefined, 'flat');
    this.syncFolderVisibility();
    this.credentials = new CredentialsManager(this.state, this.app.secretStorage);
    if (this.state.snapshot().settings.retiredSecrets.length)
      this.background(() => this.credentials.cleanupRetired());
    const settingsTab = new PictetherSettings(this.app, this, this.state, this.jobs, {
      credentials: this.credentials,
      apply: () => this.applySettings(),
      removeCredential: (id) => this.mutateConnection(() => this.credentials.remove(id)),
      update: (change) => this.updateSettings(change),
      restore: () => this.restoreMissing(),
      cleanup: () => this.cleanUnusedAttachments(),
      storageRoot: () => this.activeStorageRoot(this.state.snapshot().settings),
      reviewReset: () => this.reviewReset(),
      reset: (review) => this.resetPlugin(review),
    });
    this.addSettingTab(settingsTab);
    this.register(() => settingsTab.hide());
    this.configureCloud();
    this.anchors = new ImportAnchors(this);
    this.registerEvent(
      this.app.workspace.on('editor-paste', (event, editor) => {
        if (event.defaultPrevented || !event.clipboardData) return;
        const files = Array.from(event.clipboardData.files);
        // Mixed/text clipboard data stays with the native text handler.
        if (
          !files.length ||
          !files.every(supportedFile) ||
          event.clipboardData.getData('text/plain')
        )
          return;
        let insertion: Insertion;
        try {
          insertion = this.anchors.capture(editor);
        } catch {
          return;
        }
        event.preventDefault();
        this.startImport(files, insertion);
      }),
    );
    this.registerEvent(
      this.app.workspace.on('editor-drop', (event, editor) => {
        if (event.defaultPrevented || !event.dataTransfer) return;
        const files = Array.from(event.dataTransfer.files);
        if (!files.length || !files.every(supportedFile)) return;
        let insertion: Insertion;
        try {
          insertion = this.anchors.capture(editor, { x: event.clientX, y: event.clientY });
        } catch {
          return;
        }
        event.preventDefault();
        this.startImport(files, insertion);
      }),
    );
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof TFile) || file.extension !== 'md') return;
        menu.addItem((item) =>
          item
            .setTitle(t('Export Note with Attachments'))
            .setIcon('archive')
            .onClick(() => {
              void this.app.vault.read(file).then((markdown) => {
                this.askExportNote(markdown, file.path, file.name);
              });
            }),
        );
      }),
    );
    this.addCommand({
      id: 'insert-attachment',
      name: t('Insert Attachment'),
      editorCallback: (editor, view) => {
        try {
          const insertion = this.anchors.capture(editor);
          selectImages(
            view instanceof MarkdownView ? view.containerEl.ownerDocument : document,
            (files) => this.startImport(files, insertion),
            () => insertion.cancel(),
          );
        } catch {
          new Notice(t('Pictether: Open a Markdown editor to insert attachments.'));
        }
      },
    });
    this.addCommand({
      id: 'restore-missing-attachments',
      name: t('Restore Missing Attachments'),
      callback: () => this.background(() => this.restoreMissing()),
    });
    this.addCommand({
      id: 'clean-unused-attachments',
      name: t('Clean Unused Attachments'),
      callback: () => this.background(() => this.cleanUnusedAttachments()),
    });
    this.addCommand({
      id: 'export-note-with-attachments',
      name: t('Export Note with Attachments'),
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view?.file) return false;
        if (!checking) {
          const markdown = view.getViewData(),
            filePath = view.file.path,
            name = view.file.name;
          this.askExportNote(markdown, filePath, name);
        }
        return true;
      },
    });
    this.registerEvent(
      this.app.workspace.on('layout-change', () => {
        if (!this.disposed) this.syncFolderVisibility();
      }),
    );
    this.registerInterval(window.setInterval(() => this.background(() => this.autoSync()), 30_000));
    this.app.workspace.onLayoutReady(() => {
      if (!this.disposed) {
        this.syncFolderVisibility();
        this.background(() => this.autoSync());
      }
    });
  }

  private configureCloud(): void {
    const s = this.config;
    if (
      s.resetPending ||
      !s.activeCredential ||
      !this.jobs ||
      !s.endpoint ||
      !s.bucket ||
      !s.accessKeySecret ||
      !s.secretKeySecret
    )
      return;
    try {
      validateR2SecretReferences(s.accessKeySecret, s.secretKeySecret);
      const access = this.app.secretStorage?.getSecret(s.accessKeySecret),
        secret = this.app.secretStorage?.getSecret(s.secretKeySecret);
      if (!access || !secret) {
        new Notice(t('Pictether: OSS 凭据不可用，请编辑 RK 重新填写。'));
        return;
      }
      this.cloud = new R2Backup(s.endpoint, s.bucket, access, secret, s.region);
      this.queue = new BackupQueue(
        this.jobs,
        this.cloud,
        undefined,
        this.storage.root,
        this.storage,
      );
      this.recovery = new AssetRecovery(
        this.storage,
        this.cloud,
        async (key) => (await this.jobs!.get(this.storage.root, key))?.sha256,
      );
    } catch (error) {
      new Notice(t('Pictether: OSS 初始化失败：{0}', cloudFailureMessage(error)), 15000);
    }
  }
  private async quiesce(): Promise<void> {
    const results = await Promise.allSettled([
      this.queue?.stop(),
      this.recovery?.stop(),
      this.autoTask,
      this.credentials.idle(),
      ...this.importTasks,
      ...this.cloudTasks,
    ]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
  private installSettings(): void {
    this.cloud?.destroy();
    this.cloud = undefined;
    this.queue = undefined;
    this.recovery = undefined;
    this.config = this.state.snapshot().settings;
    if (!this.config.namespace) this.config.namespace = defaultNamespace(this.app.vault.getName());
    this.storage = new AssetStorage(this.activeStorageRoot(), undefined, 'flat');
    this.syncFolderVisibility();
    this.autoDiscovered = false;
    this.configureCloud();
  }
  private mutateConnection(work: () => Promise<void>): Promise<void> {
    const task = this.mutationTail.then(async () => {
      if (this.disposed) throw new CloudConfigurationError(t('插件已停用。'));
      this.changing = true;
      this.credentials.pause();
      try {
        await this.quiesce();
        await work();
      } finally {
        this.installSettings();
        this.changing = false;
        if (!this.config.resetPending) this.credentials.resume();
      }
    });
    this.mutationTail = task.catch(() => {});
    return task.then(() => {
      this.background(() => this.autoSync());
    });
  }
  private applySettings(): Promise<void> {
    return this.mutateConnection(async () => {
      if (this.state.snapshot().settings.resetPending)
        throw new CloudConfigurationError(t('请先完成重置。'));
    });
  }
  private updateSettings(change: (settings: Settings) => void): Promise<void> {
    if (this.changing || this.state.snapshot().settings.resetPending)
      return Promise.reject(new CloudConfigurationError(t('配置正在切换或重置，请稍后重试。')));
    return this.mutateConnection(async () => {
      const proposed = this.state.snapshot().settings;
      change(proposed);
      await this.state.update((next) => {
        next.settings = proposed;
      });
    });
  }
  private async reviewReset(): Promise<LocalResetPlan> {
    try {
      const current = this.state.snapshot().settings;
      return await scanLocalReset(this.activeStorageRoot(current), this.resetProtectedPaths(), {
        vaultDirectory: this.vaultDirectory,
        layout: 'flat',
      });
    } catch (error) {
      if (error instanceof LocalResetError) throw error;
      throw new LocalResetError(t('无法读取本地附件清理范围，请检查目录权限后重试。'));
    }
  }
  private resetPlugin(review: LocalResetPlan): Promise<void> {
    return this.mutateConnection(async () => {
      if (!this.jobs) throw new CloudConfigurationError(t('数据库不可用，重置未开始。'));
      const current = await this.reviewReset();
      if (current.fingerprint !== review?.fingerprint)
        throw new LocalResetError(t('本地附件范围已变化，请重新打开重置确认框。'));
      try {
        await this.state.update((next) => {
          next.settings.resetPending = true;
          next.settings.autoBackup = false;
        });
        const remaining = await clearLocalAttachments(current, this.resetProtectedPaths(), {
          vaultDirectory: this.vaultDirectory,
          layout: 'flat',
        });
        current.unknown = remaining.unknown;
        await this.jobs.reset();
        await this.credentials.eraseManaged();
        await clearStateBackups(this.pluginDirectory);
        await this.state.update((next) => {
          next.settings = structuredClone(DEFAULT_SETTINGS);
          next.settings.namespace = defaultNamespace(this.app.vault.getName());
        });
      } catch (error) {
        if (error instanceof LocalResetError) throw error;
        throw new CloudConfigurationError(
          t(
            '重置未完成，部分本地附件可能已删除。笔记和云端已保留，请检查本地权限与 SecretStorage 后点击“继续重置”。',
          ),
        );
      }
      new Notice(
        t(
          'Pictether 已重置，本地受管理附件已删除，笔记和云端已保留。{0}',
          current.unknown ? t('目录中另有未识别项目，已保留，请人工检查。') : '',
        ),
      );
    });
  }
  private autoSync(): Promise<void> {
    if (this.autoTask) return this.autoTask;
    if (
      this.disposed ||
      this.changing ||
      this.state.snapshot().settings.resetPending ||
      !this.config.autoBackup ||
      !this.queue ||
      JSON.stringify(this.config) !== JSON.stringify(this.state.snapshot().settings)
    )
      return Promise.resolve();
    const queue = this.queue,
      storage = this.storage;
    this.autoTask = (async () => {
      if (!this.autoDiscovered) {
        for await (const key of storage.keys(this.config.namespace)) {
          if (this.disposed || this.changing) return;
          await BackupQueue.enqueueHash(
            this.requireRecords(),
            storage.root,
            key,
            (await storage.inspect(key)).sha256,
          );
        }
        this.autoDiscovered = true;
      }
      if (!this.disposed && !this.changing) await queue.sync();
    })().finally(() => {
      this.autoTask = undefined;
    });
    return this.autoTask;
  }
  private startImport(files: File[], insertion: Insertion): void {
    if (this.disposed || this.changing || this.state.snapshot().settings.resetPending) {
      insertion.cancel();
      new Notice(t('Pictether: 配置正在切换或重置，请稍后导入。'));
      return;
    }
    const task = this.importAttachments(files, insertion);
    this.importTasks.add(task);
    void task.then(
      () => this.importTasks.delete(task),
      () => this.importTasks.delete(task),
    );
  }
  private async importAttachments(files: File[], insertion: Insertion): Promise<void> {
    const references: string[] = [];
    const assetsDir = this.activeAssetsDir();
    const storage = this.storage;
    try {
      for (const file of files) {
        if (this.disposed) break;
        try {
          const ref = await storage.importSource(
            this.config.namespace,
            blobSource(file),
            file.name,
            async (candidate, asset) => {
              try {
                return await BackupQueue.enqueueHash(
                  this.requireRecords(),
                  storage.root,
                  candidate.key,
                  asset.sha256,
                  true,
                );
              } catch {
                new Notice(
                  t(
                    'Pictether: 附件已保留在本地，但备份记录无法保存。修复存储后自动备份会重新发现。',
                  ),
                );
              }
            },
            (candidate, asset) => this.publishToVault(assetsDir, candidate, asset),
          );
          await this.waitForVaultFile(vaultAssetPath(assetsDir, ref.key));
          references.push(
            relativeAttachmentMarkdown(insertion.filePath, assetsDir, ref.key, t('Attachment')),
          );
        } catch (error) {
          new Notice(
            t(
              'Pictether: Attachment import failed. {0}',
              error instanceof Error
                ? error.message
                : t('Check attachment content and directory permissions.'),
            ),
            10_000,
          );
        }
      }
      if (references.length && !this.disposed) {
        try {
          insertion.insert(references.join('\n') + '\n');
        } catch {
          new Notice(
            t(
              'Pictether: Attachments saved, but the target editor changed. References:\n{0}',
              references.join('\n'),
            ),
            0,
          );
        }
      }
    } catch (error) {
      new Notice(
        `Pictether: ${error instanceof Error ? error.message : t('Import failed.')}`,
        10_000,
      );
    } finally {
      insertion.cancel();
    }
    if (!this.disposed && references.length) this.background(() => this.autoSync());
  }
  private requireCloud(): void {
    if (this.disposed) throw new CloudConfigurationError(t('插件已停用，请重新加载后操作。'));
    if (this.changing || this.state.snapshot().settings.resetPending)
      throw new CloudConfigurationError(t('配置正在切换或重置，请稍后重试。'));
    const saved = this.state.snapshot().settings;
    if (JSON.stringify(this.config) !== JSON.stringify(saved))
      throw new CloudConfigurationError(t('设置已修改，请重新加载 Pictether 后再执行云端操作。'));
    validateR2SecretReferences(saved.accessKeySecret, saved.secretKeySecret);
    if (!this.jobs)
      throw new CloudConfigurationError(
        t('SQLite 备份记录不可用，请先修复数据库问题；本地附件仍可使用。'),
      );
    if (!this.cloud || !this.queue)
      throw new CloudConfigurationError(t('请配置 OSS 地址、存储桶并启用一组 RK。'));
  }
  private requireRecords(): SqliteJobStore {
    if (!this.jobs) throw new Error(t('SQLite backup records unavailable.'));
    return this.jobs;
  }
  private restoreMissing(): Promise<void> {
    const task = this.doRestoreMissing();
    this.cloudTasks.add(task);
    void task.then(
      () => this.cloudTasks.delete(task),
      () => this.cloudTasks.delete(task),
    );
    return task;
  }
  private async doRestoreMissing(): Promise<void> {
    this.requireCloud();
    const keys = new Set<string>();
    const root = this.storage.root;
    const assetsDir = this.activeAssetsDir();
    const namespace = this.config.namespace;
    const cutoff = await this.jobs!.maximum(root);
    let after = 0;
    for (;;) {
      const page = await this.jobs!.page(after, cutoff, 128, root);
      if (!page.length) break;
      for (const job of page) {
        try {
          parseKey(job.key);
          keys.add(job.key);
        } catch {
          /* Archived unsupported metadata is not restored. */
        }
      }
      after = page[page.length - 1]!.seq;
    }
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (this.disposed || this.changing) return;
      for (const key of findReferencedVaultKeys(
        await this.app.vault.cachedRead(file),
        file.path,
        assetsDir,
        namespace,
      ))
        keys.add(key);
    }
    let restored = 0,
      failed = 0;
    for (const key of keys) {
      if (this.disposed || this.changing) return;
      try {
        await this.recovery!.ensureLocal(key, true);
        restored++;
      } catch {
        failed++;
      }
    }
    new Notice(
      t('Pictether: {0} 个附件可用，{1} 个恢复失败。重新打开笔记可刷新预览。', restored, failed),
      10_000,
    );
  }
  private async cleanUnusedAttachments(): Promise<void> {
    if (this.disposed || this.changing || this.state.snapshot().settings.resetPending)
      throw new CloudConfigurationError(t('配置正在切换或重置，请稍后重试。'));
    const assetsDir = this.activeAssetsDir();
    const namespace = this.config.namespace;
    const storage = this.storage;
    new Notice(t('Pictether: Scanning notes…'));
    const referenced = new Set<string>();
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (this.disposed || this.changing) return;
      for (const key of findReferencedVaultKeys(
        await this.app.vault.cachedRead(file),
        file.path,
        assetsDir,
        namespace,
      ))
        referenced.add(key);
    }
    const unused: UnusedAttachment[] = await scanUnusedAttachments(
      storage,
      assetsDir,
      namespace,
      referenced,
    );
    if (!unused.length) {
      new Notice(t('Pictether: No unused local attachments found.'));
      return;
    }
    const totalBytes = unused.reduce((sum, item) => sum + item.size, 0);
    const app = this.app;
    const isCancelled = () => this.disposed || this.changing || this.storage.root !== storage.root;
    new (class extends Modal {
      onOpen(): void {
        new Setting(this.contentEl).setName(t('Clean Unused Attachments')).setHeading();
        this.contentEl.createEl('p', {
          text: t(
            'Found {0} unused local attachments ({1}). Confirm to move them to system trash.',
            unused.length,
            formatBytes(totalBytes),
          ),
        });
        this.contentEl.createEl('p', {
          text: t(
            'Only local unreferenced files are moved to trash. Notes and cloud objects are not modified.',
          ),
        });
        const list = this.contentEl.createEl('ul');
        for (const item of unused.slice(0, 20))
          list.createEl('li', { text: `${item.vaultPath} (${formatBytes(item.size)})` });
        let working = false;
        new Setting(this.contentEl)
          .addButton((button) =>
            button.setButtonText(t('Cancel')).onClick(() => {
              if (!working) this.close();
            }),
          )
          .addButton((button) => {
            if (requireApiVersion('1.13.0')) button.setDestructive();
            else button.setClass('mod-warning');
            button.setButtonText(t('Move to trash')).onClick(() => {
              if (working) return;
              working = true;
              button.setDisabled(true);
              void (async () => {
                let trashed = 0,
                  failed = 0;
                for (const item of unused) {
                  if (isCancelled()) break;
                  try {
                    const abstract = app.vault.getAbstractFileByPath(item.vaultPath);
                    if (abstract) await app.fileManager.trashFile(abstract);
                    else await app.vault.adapter.trashSystem(item.vaultPath);
                    trashed++;
                  } catch {
                    failed++;
                  }
                }
                new Notice(
                  t(
                    'Pictether: Moved {0} unused attachments to trash ({1} failed).',
                    trashed,
                    failed,
                  ),
                  15_000,
                );
                this.close();
              })();
            });
          });
      }
      onClose(): void {
        this.contentEl.empty();
      }
    })(this.app).open();
  }
  private askExportNote(markdown: string, noteVaultPath: string, name: string): void {
    const storage = this.storage;
    const assetsDir = this.activeAssetsDir();
    const namespace = this.config.namespace;
    const baseName = name.replace(/\.md$/i, '');
    new (class extends Modal {
      onOpen(): void {
        new Setting(this.contentEl).setName(t('Export Note with Attachments')).setHeading();
        new Setting(this.contentEl)
          .setName(t('Export as ZIP archive'))
          .setDesc(
            t(
              'Recommended: choose save location via system dialog, bundling the note and assets/ folder.',
            ),
          )
          .addButton((button) =>
            button
              .setButtonText(t('Choose ZIP location…'))
              .setCta()
              .onClick(() => {
                const picker = (window as unknown as { showSaveFilePicker?: SaveFilePicker })
                  .showSaveFilePicker;
                if (!picker) {
                  new Notice(
                    t('System save picker is unavailable. Use Export to folder below.'),
                    10_000,
                  );
                  return;
                }
                button.setDisabled(true);
                void (async () => {
                  let handle: SaveFilePickerHandle;
                  try {
                    handle = await picker({
                      suggestedName: `${baseName}.zip`,
                      types: [
                        { description: 'ZIP Archive', accept: { 'application/zip': ['.zip'] } },
                      ],
                    });
                  } catch (error) {
                    button.setDisabled(false);
                    if ((error as { name?: string })?.name !== 'AbortError')
                      new Notice(
                        `Pictether: ${error instanceof Error ? error.message : t('Export failed.')}`,
                        10_000,
                      );
                    return;
                  }
                  const writable = await handle.createWritable();
                  try {
                    const result = await exportVaultNoteToZip(
                      markdown,
                      noteVaultPath,
                      name,
                      assetsDir,
                      namespace,
                      storage,
                      (chunk) => writable.write(chunk),
                    );
                    await writable.close();
                    new Notice(
                      t('Pictether: Exported ZIP ({0} attachments).', result.files),
                      15_000,
                    );
                    this.close();
                  } catch (error) {
                    await writable.abort().catch(() => {});
                    button.setDisabled(false);
                    const message =
                      error instanceof Error && /missing/i.test(error.message)
                        ? t(
                            'Some referenced attachments are missing locally. Run Restore Missing Attachments first.',
                          )
                        : error instanceof Error
                          ? error.message
                          : t('Export failed.');
                    new Notice(`Pictether: ${message}`, 10_000);
                  }
                })();
              }),
          );
        let directory = '';
        new Setting(this.contentEl)
          .setName(t('Export to folder'))
          .setDesc(t('Existing absolute directory. A new unique subdirectory will be created.'))
          .addText((text) =>
            text.onChange((value) => {
              directory = value;
            }),
          )
          .addButton((button) =>
            button.setButtonText(t('Export')).onClick(() => {
              button.setDisabled(true);
              void exportVaultNoteToDirectory(
                markdown,
                noteVaultPath,
                name,
                directory,
                assetsDir,
                namespace,
                storage,
              ).then(
                (output) => {
                  new Notice(t('Pictether: Exported to {0}', output), 15_000);
                  this.close();
                },
                (error) => {
                  button.setDisabled(false);
                  const message =
                    error instanceof Error && /missing/i.test(error.message)
                      ? t(
                          'Some referenced attachments are missing locally. Run Restore Missing Attachments first.',
                        )
                      : error instanceof Error
                        ? error.message
                        : t('Export failed.');
                  new Notice(`Pictether: ${message}`, 10_000);
                },
              );
            }),
          );
      }
      onClose(): void {
        this.contentEl.empty();
      }
    })(this.app).open();
  }
  private background(task: () => Promise<void>): void {
    if (!this.disposed) void task().catch((error) => this.reportFailure(error));
  }
  private reportFailure(error: unknown): void {
    if (this.disposed) return;
    new Notice(`Pictether: ${cloudFailureMessage(error)}`, 10_000);
  }
  onunload(): void {
    this.disposed = true;
    this.disconnectFolderObservers();
    if (typeof document !== 'undefined' && document.body) {
      for (const node of document.body.querySelectorAll<HTMLElement>('.pictether-hidden-folder'))
        node.removeClass('pictether-hidden-folder');
    }
    this.credentials?.pause();
    void Promise.allSettled([
      this.mutationTail,
      this.queue?.stop(),
      this.recovery?.stop(),
      this.autoTask,
      this.credentials?.idle(),
      ...this.cloudTasks,
      ...this.importTasks,
    ])
      .then(async () => {
        this.cloud?.destroy();
        await this.state?.idle();
        await this.jobs?.close();
      })
      .catch(() => {});
  }
}
