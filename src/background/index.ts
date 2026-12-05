import JSZip from 'jszip';
import {
  checkWritePermission,
  downloadChapterToSubfolder,
  formatChapterFilename,
  getProjectDirHandle,
  sanitizeSubfolder,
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
import {
  getWriterHealth,
  scanWriterFolder,
  writeChapterViaLocalWriter,
} from '../shared/writerClient';
import type { ExtractResult, RuntimeMessage, ScrapeProject, SiteProfile } from '../shared/types';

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

async function tryWriteWithLocalWriter(
  proj: ScrapeProject | undefined,
  title: string,
  text: string,
): Promise<{ ok: boolean; filePath?: string; filename?: string }> {
  if (!proj) return { ok: false };
  const folder = (proj.folderSubpath || proj.name || '').trim();
  if (!folder) return { ok: false };

  const health = await getWriterHealth();
  if (!health.online) return { ok: false };

  let nextNum = proj.nextChapter;
  let prefix = proj.chapterPrefix;
  if (!nextNum) {
    const scan = await scanWriterFolder(folder);
    if (scan?.ok) {
      nextNum = scan.nextNum;
      prefix = scan.prefix;
    }
  }

  const filename = formatChapterFilename(nextNum ?? 1, prefix ?? 'capitulo_');
  const res = await writeChapterViaLocalWriter(folder, title, text, filename);
  if (!res?.ok) return { ok: false };

  await saveProject({
    ...proj,
    folderSubpath: folder,
    nextChapter: res.nextNum ?? (nextNum ?? 1) + 1,
    chapterPrefix: res.prefix ?? prefix ?? 'capitulo_',
    updatedAt: Date.now(),
  });
  return { ok: true, filePath: res.filePath, filename: res.filename };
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
  savedLocally?: string;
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
  const localRes = await tryWriteWithLocalWriter(proj, result.title, result.text);
  const hasDirectTarget = Boolean(localRes.ok || handle || proj?.folderSubpath);

  if (!settings.skipBrowserHistory || !hasDirectTarget) {
    await addItem({
      projectId: resolvedProjectId,
      profileId: profile.id,
      url: result.url,
      title: result.title,
      text: result.text,
      html: result.html,
      nextUrl: result.nextUrl,
    });
  }

  return {
    ok: true,
    projectId: resolvedProjectId,
    title: result.title,
    savedLocally: localRes.ok ? localRes.filePath || localRes.filename : undefined,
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
    startedAt: Date.now(),
  });

  let pagesScraped = 0;
  const zipBatch: Array<{ filename: string; content: string }> = [];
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
        const localRes = !settings.autoZipOnFinish
          ? await tryWriteWithLocalWriter(proj, result.title, result.text)
          : { ok: false };
        const hasDirectTarget = Boolean(
          localRes.ok || canUseHandle || proj?.folderSubpath || settings.autoZipOnFinish,
        );

        if (!settings.skipBrowserHistory || !hasDirectTarget) {
          await addItem({
            projectId: resolvedProjectId,
            profileId: profile.id,
            url: result.url,
            title: result.title,
            text: result.text,
            html: result.html,
            nextUrl: result.nextUrl,
          });
        }

        if (localRes.ok) {
          // Written silently to local folder via Local Writer
        } else if (settings.autoZipOnFinish) {
          const baseNum = Math.max(1, proj?.nextChapter ?? 1);
          const capNum = baseNum + zipBatch.length;
          const chapterFile = formatChapterFilename(capNum, proj?.chapterPrefix ?? 'capitulo_');
          zipBatch.push({
            filename: chapterFile,
            content: `${result.title.trim()}\n\n${result.text.trim()}\n`,
          });
        } else if (canUseHandle) {
          const written = await chrome.runtime
            .sendMessage({
              type: 'WRITE_TO_FOLDER',
              projectId: resolvedProjectId,
              title: result.title,
              text: result.text,
            } satisfies RuntimeMessage)
            .catch(() => ({ ok: false }));
          if (!written?.ok && proj?.folderSubpath) {
            await downloadChapterToSubfolder(proj, result.title, result.text);
          }
        } else if (proj?.folderSubpath) {
          await downloadChapterToSubfolder(proj, result.title, result.text);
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
        savedLocally?: string;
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
            savedLocally: res.savedLocally,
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
