import { saveProject } from './storage';
import type { ScrapeProject } from './types';

const DB_NAME = 'ethra_scrappy_fs';
const STORE_NAME = 'dir_handles';
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveProjectDirHandle(
  projectId: string,
  handle: FileSystemDirectoryHandle,
): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(handle, projectId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getProjectDirHandle(
  projectId: string,
): Promise<FileSystemDirectoryHandle | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(projectId);
    req.onsuccess = () => resolve((req.result as FileSystemDirectoryHandle | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function removeProjectDirHandle(projectId: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(projectId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

type PermissionHandle = FileSystemDirectoryHandle & {
  queryPermission?: (opts: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (opts: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
};

export async function checkWritePermission(
  handle: FileSystemDirectoryHandle,
  requestIfNeeded = false,
): Promise<boolean> {
  const h = handle as PermissionHandle;
  if (!h.queryPermission) return true;
  const current = await h.queryPermission({ mode: 'readwrite' });
  if (current === 'granted') return true;
  if (requestIfNeeded && h.requestPermission) {
    const next = await h.requestPermission({ mode: 'readwrite' });
    return next === 'granted';
  }
  return false;
}

export async function getNextChapterNumber(handle: FileSystemDirectoryHandle): Promise<number> {
  let maxNum = 0;
  const entries = (handle as unknown as AsyncIterable<[string, FileSystemHandle]>);
  for await (const [name, entry] of entries) {
    if (entry.kind !== 'file') continue;
    const match = /^capitulo_(\d+)\.md$/i.exec(name);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > maxNum) {
        maxNum = n;
      }
    }
  }
  return maxNum + 1;
}

export async function writeChapterToFolder(
  handle: FileSystemDirectoryHandle,
  title: string,
  text: string,
  forcedNumber?: number,
): Promise<{ filename: string; number: number }> {
  const num = forcedNumber ?? (await getNextChapterNumber(handle));
  const filename = `capitulo_${num}.md`;
  const fileHandle = await handle.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(`${title.trim()}\n\n${text.trim()}\n`);
  await writable.close();
  return { filename, number: num };
}

export function sanitizeSubfolder(name: string): string {
  return name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
}

export async function downloadChapterToSubfolder(
  project: ScrapeProject,
  title: string,
  text: string,
): Promise<{ filename: string; number: number }> {
  const num = Math.max(1, project.nextChapter ?? 1);
  const sub = sanitizeSubfolder(project.folderSubpath || project.name || 'novela');
  const filename = `EthraScrappy/${sub}/capitulo_${num}.md`;
  const content = `${title.trim()}\n\n${text.trim()}\n`;
  const dataUrl = `data:text/markdown;charset=utf-8,${encodeURIComponent(content)}`;

  await chrome.downloads.download({
    url: dataUrl,
    filename,
    saveAs: false,
    conflictAction: 'overwrite',
  });

  await saveProject({
    ...project,
    nextChapter: num + 1,
    updatedAt: Date.now(),
  });

  return { filename, number: num };
}
