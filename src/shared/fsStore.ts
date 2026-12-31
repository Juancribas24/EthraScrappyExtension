import { bytesToDataUrl, processChapterImages } from './imageStore';
import { getAppSettings, saveProject } from './storage';
import type { ChapterPrefix, ExtractedImage, NumberingMode, ScrapeProject } from './types';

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

const LAST_DIR_KEY = '__last_picked_dir__';

export async function saveLastDirHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  await saveProjectDirHandle(LAST_DIR_KEY, handle);
}

export async function getLastDirHandle(): Promise<FileSystemDirectoryHandle | null> {
  return getProjectDirHandle(LAST_DIR_KEY);
}

type PermissionHandle = FileSystemDirectoryHandle & {
  queryPermission?: (opts: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (opts: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
};

export async function getWritePermissionState(
  handle: FileSystemDirectoryHandle,
): Promise<PermissionState> {
  const h = handle as PermissionHandle;
  if (!h.queryPermission) return 'granted';
  try {
    return await h.queryPermission({ mode: 'readwrite' });
  } catch {
    return 'prompt';
  }
}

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

export function parseChapterFilename(
  filename: string,
): { num: number; prefix: ChapterPrefix } | null {
  const capMatch = /^capitulo_(\d+)\.md$/i.exec(filename);
  if (capMatch) {
    const num = Number(capMatch[1]);
    return Number.isFinite(num) ? { num, prefix: 'capitulo_' } : null;
  }
  const plainMatch = /^(\d+)\.md$/i.exec(filename);
  if (plainMatch) {
    const num = Number(plainMatch[1]);
    return Number.isFinite(num) ? { num, prefix: '' } : null;
  }
  return null;
}

export function extractChapterNumberFromTitle(title: string): number | null {
  const clean = title.trim();
  if (!clean) return null;

  // 1. Korean episode markers: 478화, 제478화, 478 회, 478장
  const krMatch = /제?\s*(\d{1,5})\s*(?:화|회|장)/.exec(clean);
  if (krMatch) {
    const n = Number(krMatch[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }

  // 2. Explicit English/Spanish markers: Episode 478, Chapter 478, Cap 478, Capítulo 478
  // Checked before trailing (N) so "Chapter 335: Title (2)" extracts 335, not part 2.
  const wordMatch = /(?:chapter|episode|cap(?:ítulo|itulo)?|ep\.?)\s*#?\s*(\d{1,5})\b/i.exec(clean);
  if (wordMatch) {
    const n = Number(wordMatch[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }

  // 3. Trailing parenthesized number: Title (478)
  const parenMatch = /\((\d{1,5})\)\s*$/.exec(clean);
  if (parenMatch) {
    const n = Number(parenMatch[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }

  // 4. Leading number: "478" or "478. Title" or "478 - Title"
  const leadMatch = /^\s*(\d{1,5})\s*(?:[.\-:]|$)/.exec(clean);
  if (leadMatch) {
    const n = Number(leadMatch[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }

  return null;
}

export function formatChapterFilename(num: number, prefix: ChapterPrefix = 'capitulo_'): string {
  return `${prefix}${num}.md`;
}

export function detectFolderChapters(
  filenames: string[],
  defaultPrefix: ChapterPrefix = 'capitulo_',
): {
  maxNum: number;
  nextNum: number;
  prefix: ChapterPrefix;
} {
  let maxNum = 0;
  let capCount = 0;
  let plainCount = 0;

  for (const name of filenames) {
    const parsed = parseChapterFilename(name);
    if (!parsed) continue;
    if (parsed.prefix === 'capitulo_') capCount++;
    else plainCount++;
    if (parsed.num > maxNum) maxNum = parsed.num;
  }

  let prefix: ChapterPrefix = defaultPrefix;
  if (plainCount > capCount) prefix = '';
  else if (capCount > plainCount) prefix = 'capitulo_';

  return { maxNum, nextNum: maxNum + 1, prefix };
}

export async function getNextChapterInfo(
  handle: FileSystemDirectoryHandle,
  defaultPrefix: ChapterPrefix = 'capitulo_',
): Promise<{ maxNum: number; nextNum: number; prefix: ChapterPrefix }> {
  const names: string[] = [];
  const entries = handle as unknown as AsyncIterable<[string, FileSystemHandle]>;
  for await (const [name, entry] of entries) {
    if (entry.kind === 'file') names.push(name);
  }
  return detectFolderChapters(names, defaultPrefix);
}

export async function getNextChapterNumber(handle: FileSystemDirectoryHandle): Promise<number> {
  const { nextNum } = await getNextChapterInfo(handle);
  return nextNum;
}

export function makeChapterFingerprint(title: string, text: string): string {
  return `${title.trim()}::${text.trim().length}::${text.trim().slice(0, 120)}`;
}

export function resolveChapterNumber(params: {
  title: string;
  text: string;
  nextNumInFolder: number;
  maxNumInFolder: number;
  numberingMode?: NumberingMode;
  lastFingerprint?: string;
  lastWrittenNum?: number;
  forcedNumber?: number;
}): { num: number; fingerprint: string } {
  const fp = makeChapterFingerprint(params.title, params.text);
  if (params.forcedNumber) {
    return { num: params.forcedNumber, fingerprint: fp };
  }
  if (params.lastFingerprint && params.lastFingerprint === fp && params.lastWrittenNum) {
    return { num: params.lastWrittenNum, fingerprint: fp };
  }
  if (params.numberingMode !== 'sequence') {
    const titleNum = extractChapterNumberFromTitle(params.title);
    if (titleNum !== null && (params.maxNumInFolder === 0 || titleNum >= params.maxNumInFolder)) {
      return { num: titleNum, fingerprint: fp };
    }
  }
  return { num: params.nextNumInFolder, fingerprint: fp };
}

export interface ChapterSkipWarning {
  expected: number;
  actual: number;
  missingFrom: number;
  missingTo: number;
  message: string;
}

export function detectChapterSkip(params: {
  title: string;
  numberingMode?: NumberingMode;
  maxNumInFolder: number;
  lastScrapedTitleNum?: number;
  isDuplicateFingerprint?: boolean;
}): { titleNum: number | null; warning: ChapterSkipWarning | null } {
  const titleNum = extractChapterNumberFromTitle(params.title);
  if (params.isDuplicateFingerprint || titleNum === null) {
    return { titleNum, warning: null };
  }

  let referenceNum: number | null = null;
  if (params.numberingMode === 'sequence') {
    if (params.lastScrapedTitleNum && params.lastScrapedTitleNum > 0) {
      referenceNum = params.lastScrapedTitleNum;
    }
  } else {
    if (params.maxNumInFolder > 0) {
      referenceNum = params.maxNumInFolder;
    } else if (params.lastScrapedTitleNum && params.lastScrapedTitleNum > 0) {
      referenceNum = params.lastScrapedTitleNum;
    }
  }

  if (referenceNum === null || titleNum <= referenceNum + 1) {
    return { titleNum, warning: null };
  }

  const missingFrom = referenceNum + 1;
  const missingTo = titleNum - 1;
  const rangeText =
    missingFrom === missingTo ? `cap ${missingFrom}` : `caps ${missingFrom}–${missingTo}`;
  const message = `⚠ Posible salto: falta ${rangeText} (anterior: ${referenceNum}, actual: ${titleNum})`;

  return {
    titleNum,
    warning: {
      expected: missingFrom,
      actual: titleNum,
      missingFrom,
      missingTo,
      message,
    },
  };
}

export async function writeChapterToFolder(
  handle: FileSystemDirectoryHandle,
  title: string,
  text: string,
  forcedNumber?: number,
  fallbackPrefix: ChapterPrefix = 'capitulo_',
  project?: ScrapeProject,
  images?: ExtractedImage[],
): Promise<{
  filename: string;
  number: number;
  fingerprint: string;
  prefix: ChapterPrefix;
  imagesSaved: number;
  skipWarning: ChapterSkipWarning | null;
}> {
  const [info, settings] = await Promise.all([
    getNextChapterInfo(handle, fallbackPrefix),
    getAppSettings(),
  ]);
  const { num, fingerprint } = resolveChapterNumber({
    title,
    text,
    nextNumInFolder: info.nextNum,
    maxNumInFolder: info.maxNum,
    numberingMode: project?.numberingMode,
    lastFingerprint: project?.lastFingerprint,
    lastWrittenNum: project?.lastWrittenNum,
    forcedNumber,
  });
  const isDuplicateFingerprint = Boolean(
    project?.lastFingerprint && project.lastFingerprint === fingerprint,
  );
  const { titleNum, warning: skipWarning } = detectChapterSkip({
    title,
    numberingMode: project?.numberingMode,
    maxNumInFolder: info.maxNum,
    lastScrapedTitleNum: project?.lastScrapedTitleNum,
    isDuplicateFingerprint,
  });
  const prefix = info.maxNum > 0 ? info.prefix : fallbackPrefix;
  const filename = formatChapterFilename(num, prefix);
  const chapterBase = `${prefix}${num}`;

  const processed = await processChapterImages({
    projectId: project?.id,
    chapterBase,
    folderName: handle.name || project?.folderSubpath || project?.name,
    text,
    images,
    saveImages: settings.saveImages,
    skipDuplicates: settings.skipDuplicateImages,
  });

  if (processed.savedImages.length > 0) {
    const imagesDir = await handle.getDirectoryHandle('images', { create: true });
    for (const img of processed.savedImages) {
      const imgHandle = await imagesDir.getFileHandle(img.filename, { create: true });
      const imgWritable = await imgHandle.createWritable();
      const copy = new Uint8Array(img.bytes.byteLength);
      copy.set(img.bytes);
      await imgWritable.write(copy.buffer);
      await imgWritable.close();
    }
  }

  const fileHandle = await handle.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(`${title.trim()}\n\n${processed.text.trim()}\n`);
  await writable.close();
  if (project) {
    await saveProject({
      ...project,
      nextChapter: Math.max(info.nextNum, num + 1),
      chapterPrefix: prefix,
      lastFingerprint: fingerprint,
      lastWrittenNum: num,
      lastScrapedTitleNum: titleNum ?? project.lastScrapedTitleNum,
      updatedAt: Date.now(),
    });
  }
  return {
    filename,
    number: num,
    fingerprint,
    prefix,
    imagesSaved: processed.savedImages.length,
    skipWarning,
  };
}

export function sanitizeSubfolder(name: string): string {
  return (
    name
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .trim()
      .slice(0, 80) || 'novela'
  );
}

export async function downloadChapterToSubfolder(
  project: ScrapeProject,
  title: string,
  text: string,
  images?: ExtractedImage[],
): Promise<{
  filename: string;
  number: number;
  imagesSaved: number;
  skipWarning: ChapterSkipWarning | null;
}> {
  const settings = await getAppSettings();
  const baseNext = Math.max(1, project.nextChapter ?? 1);
  const { num, fingerprint } = resolveChapterNumber({
    title,
    text,
    nextNumInFolder: baseNext,
    maxNumInFolder: baseNext - 1,
    numberingMode: project.numberingMode,
    lastFingerprint: project.lastFingerprint,
    lastWrittenNum: project.lastWrittenNum,
  });
  const isDuplicateFingerprint = Boolean(
    project.lastFingerprint && project.lastFingerprint === fingerprint,
  );
  const { titleNum, warning: skipWarning } = detectChapterSkip({
    title,
    numberingMode: project.numberingMode,
    maxNumInFolder: Math.max(0, baseNext - 1),
    lastScrapedTitleNum: project.lastScrapedTitleNum,
    isDuplicateFingerprint,
  });
  const prefix: ChapterPrefix = project.chapterPrefix ?? 'capitulo_';
  const sub = sanitizeSubfolder(project.folderSubpath || project.name || 'novela');
  const chapterFile = formatChapterFilename(num, prefix);
  const chapterBase = `${prefix}${num}`;

  const processed = await processChapterImages({
    projectId: project.id,
    chapterBase,
    folderName: sub,
    text,
    images,
    saveImages: settings.saveImages,
    skipDuplicates: settings.skipDuplicateImages,
  });

  for (const img of processed.savedImages) {
    const imgFilename = settings.flatDownloadName
      ? `images/${img.filename}`
      : `EthraScrappy/${sub}/images/${img.filename}`;
    await chrome.downloads.download({
      url: bytesToDataUrl(img.bytes, img.mimeType),
      filename: imgFilename,
      saveAs: false,
      conflictAction: 'overwrite',
    });
  }

  const filename = settings.flatDownloadName ? chapterFile : `EthraScrappy/${sub}/${chapterFile}`;
  const content = `${title.trim()}\n\n${processed.text.trim()}\n`;
  const dataUrl = `data:text/markdown;charset=utf-8,${encodeURIComponent(content)}`;

  await chrome.downloads.download({
    url: dataUrl,
    filename,
    saveAs: false,
    conflictAction: 'overwrite',
  });

  await saveProject({
    ...project,
    nextChapter: Math.max(baseNext, num + 1),
    lastFingerprint: fingerprint,
    lastWrittenNum: num,
    lastScrapedTitleNum: titleNum ?? project.lastScrapedTitleNum,
    updatedAt: Date.now(),
  });

  return { filename: chapterFile, number: num, imagesSaved: processed.savedImages.length, skipWarning };
}
