import JSZip from 'jszip';
import { processChapterImages } from '../shared/imageStore';
import {
  checkWritePermission,
  detectChapterSkip,
  downloadChapterToSubfolder,
  extractChapterNumberFromTitle,
  formatChapterFilename,
  getProjectDirHandle,
  sanitizeSubfolder,
  writeChapterToFolder,
} from '../shared/fsStore';
import {
  DEFAULT_PROFILE,
  INITIAL_AUTOMATION_STATE,
  addItem,
  getActiveProjectId,
  getAppSettings,
  getAutomationState,
  getProfiles,
  getProjects,
  matchProfileForUrl,
  matchProjectForUrl,
  saveProject,
  setAutomationState,
  setLastPickedSelector,
} from '../shared/storage';
import type { ExtractResult, RuntimeMessage, SiteProfile } from '../shared/types';

let stopRequested = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureContentScript(tabId: number): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' } satisfies RuntimeMessage);
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
  }
}

async function resolveProfile(profileId: string, url: string): Promise<SiteProfile> {
  if (profileId === 'auto') {
    return matchProfileForUrl(url);
  }
  const profiles = await getProfiles();
  return profiles.find((p) => p.id === profileId) ?? DEFAULT_PROFILE;
}

async function resolveProjectId(projectId: string, url: string): Promise<string> {
  if (projectId === 'auto') {
    const matched = await matchProjectForUrl(url);
    if (matched) return matched.id;
    return getActiveProjectId();
  }
  return projectId;
}

async function scrapeSingleTab(
  tabId: number,
  projectId: string,
  profileId: string,
  includeHtml = false,
): Promise<{
  ok: boolean;
  projectId?: string;
  title?: string;
  error?: string;
  result?: ExtractResult;
}> {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || /^(chrome|edge|opera|brave|about):/i.test(tab.url)) {
    return { ok: false, error: 'No se puede hacer scraping en páginas internas del navegador.' };
  }

  await ensureContentScript(tabId);
  const profile = await resolveProfile(profileId, tab.url);
  const resolvedProjectId = await resolveProjectId(projectId, tab.url);

  const result = (await chrome.tabs.sendMessage(tabId, {
    type: 'EXTRACT_PAGE',
    profile,
    includeHtml,
  } satisfies RuntimeMessage)) as ExtractResult;

  if (!result.ok) {
    return { ok: false, error: result.error ?? 'Error al extraer contenido.' };
  }

  const [settings, projects, handle] = await Promise.all([
    getAppSettings(),
    getProjects(),
    getProjectDirHandle(resolvedProjectId).catch(() => null),
  ]);
  const proj = projects.find((p) => p.id === resolvedProjectId);
  const hasDirectTarget = Boolean(handle || proj?.folderSubpath);

  if (!settings.skipBrowserHistory || !hasDirectTarget) {
    await addItem({
      projectId: resolvedProjectId,
      profileId: profile.id,
      url: result.url,
      title: result.title,
      text: result.text,
      html: result.html,
      images: result.images,
      nextUrl: result.nextUrl,
    });
  }

  return {
    ok: true,
    projectId: resolvedProjectId,
    title: result.title,
    result,
  };
}

function waitForTabComplete(tabId: number, timeoutMs = 20000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('Tiempo de espera agotado al cargar la siguiente página.'));
    }, timeoutMs);

    const listener = (updatedTabId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedTabId === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };

    chrome.tabs.onUpdated.addListener(listener);
  });
}

function contentFingerprint(title: string, text: string): string {
  return `${title}::${text.length}::${text.slice(0, 120)}`;
}

async function extractTabOnly(
  tabId: number,
  profileId: string,
  includeHtml = false,
): Promise<{ ok: boolean; profile: SiteProfile; result?: ExtractResult; error?: string }> {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || /^(chrome|edge|opera|brave|about):/i.test(tab.url)) {
    return {
      ok: false,
      profile: DEFAULT_PROFILE,
      error: 'No se puede hacer scraping en páginas internas del navegador.',
    };
  }

  await ensureContentScript(tabId);
  const profile = await resolveProfile(profileId, tab.url);

  const result = (await chrome.tabs.sendMessage(tabId, {
    type: 'EXTRACT_PAGE',
    profile,
    includeHtml,
  } satisfies RuntimeMessage)) as ExtractResult;

  if (!result.ok) {
    return { ok: false, profile, error: result.error ?? 'Error al extraer contenido.' };
  }

  return { ok: true, profile, result };
}

async function runAutomation(
  tabId: number,
  projectId: string,
  profileId: string,
  maxPages: number,
): Promise<void> {
  stopRequested = false;
  const seenFingerprints = new Set<string>();
  const visitedUrls = new Set<string>();
  let consecutiveSameContent = 0;

  await setAutomationState({
    running: true,
    tabId,
    projectId,
    profileId,
    pagesScraped: 0,
    maxPages,
    lastUrl: '',
    lastTitle: '',
    lastError: null,
    lastWarning: null,
    startedAt: Date.now(),
  });

  let pagesScraped = 0;
  let lastWarning: string | null = null;
  let lastZipTitleNum: number | undefined;
  const zipBatch: Array<{ filename: string; content: string }> = [];
  const zipImages: Array<{ filename: string; bytes: Uint8Array }> = [];
  let zipProjectId: string | null = null;

  try {
    while (!stopRequested && pagesScraped < maxPages) {
      const tab = await chrome.tabs.get(tabId);
      const currentUrl = tab.url ?? '';

      const extracted = await extractTabOnly(tabId, profileId, false);
      if (!extracted.ok || !extracted.result) {
        await setAutomationState({
          running: false,
          tabId,
          projectId,
          profileId,
          pagesScraped,
          maxPages,
          lastUrl: currentUrl,
          lastTitle: tab.title ?? '',
          lastError: extracted.error ?? 'Error desconocido',
          startedAt: Date.now(),
        });
        break;
      }

      const { profile, result } = extracted;
      const fp = contentFingerprint(result.title, result.text);

      if (!seenFingerprints.has(fp)) {
        seenFingerprints.add(fp);
        visitedUrls.add(currentUrl);
        consecutiveSameContent = 0;

        const resolvedProjectId = await resolveProjectId(projectId, currentUrl);
        zipProjectId = resolvedProjectId;

        const [settings, projects, handle] = await Promise.all([
          getAppSettings(),
          getProjects(),
          getProjectDirHandle(resolvedProjectId).catch(() => null),
        ]);
        const proj = projects.find((p) => p.id === resolvedProjectId);
        const canUseHandle = handle
          ? await checkWritePermission(handle, false).catch(() => false)
          : false;
        const hasDirectTarget = Boolean(
          canUseHandle || proj?.folderSubpath || settings.autoZipOnFinish,
        );

        if (!settings.skipBrowserHistory || !hasDirectTarget) {
          await addItem({
            projectId: resolvedProjectId,
            profileId: profile.id,
            url: result.url,
            title: result.title,
            text: result.text,
            html: result.html,
            images: result.images,
            nextUrl: result.nextUrl,
          });
        }

        if (settings.autoZipOnFinish) {
          const baseNum = Math.max(1, proj?.nextChapter ?? 1);
          const effectiveMax = baseNum - 1 + zipBatch.length;
          const titleNum = extractChapterNumberFromTitle(result.title);
          const skipCheck = detectChapterSkip({
            title: result.title,
            numberingMode: proj?.numberingMode,
            maxNumInFolder: effectiveMax,
            lastScrapedTitleNum: lastZipTitleNum ?? proj?.lastScrapedTitleNum,
          });
          if (skipCheck.titleNum !== null) lastZipTitleNum = skipCheck.titleNum;
          if (skipCheck.warning) lastWarning = skipCheck.warning.message;

          const canUseTitle =
            proj?.numberingMode !== 'sequence' &&
            titleNum !== null &&
            (baseNum <= 1 || titleNum >= baseNum - 1);
          const capNum = canUseTitle ? titleNum : baseNum + zipBatch.length;
          const prefix = proj?.chapterPrefix ?? 'capitulo_';
          const chapterFile = formatChapterFilename(capNum, prefix);
          const processed = await processChapterImages({
            projectId: resolvedProjectId,
            chapterBase: `${prefix}${capNum}`,
            folderName: proj?.folderSubpath || proj?.name,
            text: result.text,
            images: result.images,
            saveImages: settings.saveImages,
            skipDuplicates: settings.skipDuplicateImages,
          });
          for (const img of processed.savedImages) {
            zipImages.push({ filename: img.filename, bytes: img.bytes });
          }
          zipBatch.push({
            filename: chapterFile,
            content: `${result.title.trim()}\n\n${processed.text.trim()}\n`,
          });
        } else if (canUseHandle && handle) {
          let wroteDirect = false;
          try {
            const written = await writeChapterToFolder(
              handle,
              result.title,
              result.text,
              undefined,
              proj?.chapterPrefix ?? 'capitulo_',
              proj,
              result.images,
            );
            if (written.skipWarning) lastWarning = written.skipWarning.message;
            wroteDirect = true;
          } catch {
            const msgRes = (await chrome.runtime
              .sendMessage({
                type: 'WRITE_TO_FOLDER',
                projectId: resolvedProjectId,
                title: result.title,
                text: result.text,
                images: result.images,
              } satisfies RuntimeMessage)
              .catch(() => ({ ok: false }))) as { ok?: boolean; skipWarning?: string | null };
            wroteDirect = Boolean(msgRes?.ok);
            if (msgRes?.skipWarning) lastWarning = msgRes.skipWarning;
          }
          if (!wroteDirect && proj?.folderSubpath) {
            const dl = await downloadChapterToSubfolder(proj, result.title, result.text, result.images);
            if (dl.skipWarning) lastWarning = dl.skipWarning.message;
          }
        } else if (proj?.folderSubpath) {
          const dl = await downloadChapterToSubfolder(proj, result.title, result.text, result.images);
          if (dl.skipWarning) lastWarning = dl.skipWarning.message;
        }

        pagesScraped++;
        await setAutomationState({
          running: true,
          tabId,
          projectId,
          profileId,
          pagesScraped,
          maxPages,
          lastUrl: result.url,
          lastTitle: result.title,
          lastError: null,
          lastWarning,
          startedAt: Date.now(),
        });
      } else {
        consecutiveSameContent++;
        if (consecutiveSameContent >= 25) {
          break;
        }
      }

      if (stopRequested || pagesScraped >= maxPages) {
        break;
      }

      if (result.nextUrl && !visitedUrls.has(result.nextUrl)) {
        const loadPromise = waitForTabComplete(tabId);
        await chrome.tabs.update(tabId, { url: result.nextUrl });
        await loadPromise;
      } else if (result.hasNextElement && profile.nextSelector) {
        const loadPromise = waitForTabComplete(tabId, 4000).catch(() => undefined);
        const clickRes = (await chrome.tabs.sendMessage(tabId, {
          type: 'CLICK_NEXT',
          selector: profile.nextSelector,
        } satisfies RuntimeMessage)) as { ok: boolean };
        if (!clickRes.ok) {
          break;
        }
        await loadPromise;
      } else {
        break;
      }

      await sleep(Math.max(400, profile.delayMs || 1500));
    }
  } catch (err) {
    const state = await getAutomationState();
    await setAutomationState({
      ...state,
      running: false,
      lastError: err instanceof Error ? err.message : String(err),
    });
  }

  if (zipBatch.length > 0 && zipProjectId) {
    const projects = await getProjects();
    const proj = projects.find((p) => p.id === zipProjectId);
    const zip = new JSZip();
    for (const entry of zipBatch) {
      zip.file(entry.filename, entry.content);
    }
    for (const img of zipImages) {
      zip.file(`images/${img.filename}`, img.bytes);
    }
    const base64 = await zip.generateAsync({ type: 'base64' });
    const zipName = `${sanitizeSubfolder(proj?.folderSubpath || proj?.name || 'capitulos')}.zip`;
    await chrome.downloads.download({
      url: `data:application/zip;base64,${base64}`,
      filename: zipName,
      saveAs: false,
      conflictAction: 'overwrite',
    });
    if (proj) {
      const startNum = Math.max(1, proj.nextChapter ?? 1);
      await saveProject({
        ...proj,
        nextChapter: startNum + zipBatch.length,
        lastScrapedTitleNum: lastZipTitleNum ?? proj.lastScrapedTitleNum,
        updatedAt: Date.now(),
      });
    }
  }

  const finalState = await getAutomationState();
  await setAutomationState({
    ...finalState,
    running: false,
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const state = await getAutomationState();
  if (state.running) {
    await setAutomationState({ ...INITIAL_AUTOMATION_STATE });
  }
});

chrome.runtime.onMessage.addListener((msg: RuntimeMessage, _sender, sendResponse) => {
  if (msg.type === 'SCRAPE_TAB') {
    scrapeSingleTab(msg.tabId, msg.projectId, msg.profileId, msg.includeHtml)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === 'SCRAPE_SELECTED_TABS') {
    (async () => {
      const results: Array<{
        tabId: number;
        ok: boolean;
        projectId?: string;
        title?: string;
        result?: ExtractResult;
        error?: string;
      }> = [];
      for (const tabId of msg.tabIds) {
        try {
          const res = await scrapeSingleTab(tabId, msg.projectId, msg.profileId, msg.includeHtml);
          results.push({
            tabId,
            ok: res.ok,
            projectId: res.projectId,
            title: res.title,
            result: res.result,
            error: res.error,
          });
        } catch (err) {
          results.push({ tabId, ok: false, error: String(err) });
        }
      }
      sendResponse({ ok: true, results });
    })();
    return true;
  }

  if (msg.type === 'START_PICKER') {
    (async () => {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!active?.id) {
        sendResponse({ ok: false, error: 'No hay pestaña activa.' });
        return;
      }
      await ensureContentScript(active.id);
      await chrome.tabs.sendMessage(active.id, {
        type: 'START_PICKER',
        targetField: msg.targetField,
      } satisfies RuntimeMessage);
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === 'PICKER_RESULT') {
    setLastPickedSelector(msg.info).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'START_AUTOMATION') {
    runAutomation(msg.tabId, msg.projectId, msg.profileId, msg.maxPages);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'STOP_AUTOMATION') {
    stopRequested = true;
    getAutomationState().then((state) =>
      setAutomationState({ ...state, running: false }).then(() => sendResponse({ ok: true })),
    );
    return true;
  }

  if (msg.type === 'GET_AUTOMATION_STATE') {
    getAutomationState().then(sendResponse);
    return true;
  }

  return false;
});
