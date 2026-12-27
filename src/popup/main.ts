import {
  type ChapterSkipWarning,
  checkWritePermission,
  downloadChapterToSubfolder,
  formatChapterFilename,
  getNextChapterInfo,
  getProjectDirHandle,
  getWritePermissionState,
  writeChapterToFolder,
} from '../shared/fsStore';
import {
  getActiveProjectId,
  getAppSettings,
  getAutomationState,
  getLastPickedSelector,
  getProfiles,
  getProjects,
  matchProjectForUrl,
  saveAppSettings,
  saveProject,
  setActiveProjectId,
  setLastPickedSelector,
  suggestUrlMatch,
  uid,
} from '../shared/storage';
import type {
  AutomationState,
  ExtractedImage,
  ExtractResult,
  RuntimeMessage,
  ScrapeProject,
} from '../shared/types';

const projectSelect = document.getElementById('project-select') as HTMLSelectElement;
const profileSelect = document.getElementById('profile-select') as HTMLSelectElement;
const tabsList = document.getElementById('tabs-list') as HTMLDivElement;
const tabsCount = document.getElementById('tabs-count') as HTMLSpanElement;
const scrapeCurrentBtn = document.getElementById('scrape-current') as HTMLButtonElement;
const scrapeSelectedBtn = document.getElementById('scrape-selected') as HTMLButtonElement;
const startPickerBtn = document.getElementById('start-picker') as HTMLButtonElement;
const openDashboardBtn = document.getElementById('open-dashboard') as HTMLButtonElement;
const pickedBox = document.getElementById('picked-box') as HTMLDivElement;
const pickedSelector = document.getElementById('picked-selector') as HTMLElement;
const copyPickedBtn = document.getElementById('copy-picked') as HTMLButtonElement;
const clearPickedBtn = document.getElementById('clear-picked') as HTMLButtonElement;
const maxPagesInput = document.getElementById('max-pages') as HTMLInputElement;
const popupAutoZip = document.getElementById('popup-auto-zip') as HTMLInputElement;
const startAutoBtn = document.getElementById('start-auto') as HTMLButtonElement;
const stopAutoBtn = document.getElementById('stop-auto') as HTMLButtonElement;
const autoStatus = document.getElementById('auto-status') as HTMLParagraphElement;
const toastEl = document.getElementById('toast') as HTMLElement;
const newPageBox = document.getElementById('new-page-box') as HTMLDivElement;
const newPageMatchEl = document.getElementById('new-page-match') as HTMLElement;
const newPageNameInput = document.getElementById('new-page-name') as HTMLInputElement;
const createLinkBtn = document.getElementById('create-link-project') as HTMLButtonElement;
const createAndOpenBtn = document.getElementById('create-and-open-panel') as HTMLButtonElement;
const folderStatusBar = document.getElementById('folder-status-bar') as HTMLDivElement;
const folderStatusText = document.getElementById('folder-status-text') as HTMLSpanElement;
const folderChapterMeta = document.getElementById('folder-chapter-meta') as HTMLSpanElement;
const folderActionBtn = document.getElementById('folder-action-btn') as HTMLButtonElement;
const skipWarningBox = document.getElementById('skip-warning-box') as HTMLDivElement;
const skipWarningText = document.getElementById('skip-warning-text') as HTMLSpanElement;
const skipWarningClose = document.getElementById('skip-warning-close') as HTMLButtonElement;

const selectedTabIds = new Set<number>();
let currentSuggestedMatch = '';
let currentFolderNeedsPerm = false;
let isUnlinkedNewPage = false;

function showSkipWarning(message: string | null | undefined): void {
  if (!message) {
    skipWarningBox.classList.add('hidden');
    skipWarningText.textContent = '';
    return;
  }
  skipWarningText.textContent = message;
  skipWarningBox.classList.remove('hidden');
}

skipWarningClose.addEventListener('click', () => {
  showSkipWarning(null);
});

function showToast(message: string, isError = false): void {
  toastEl.textContent = message;
  toastEl.classList.toggle('error', isError);
  toastEl.classList.remove('hidden');
  setTimeout(() => toastEl.classList.add('hidden'), 3200);
}

function updateSelectedButton(): void {
  const count = selectedTabIds.size;
  scrapeSelectedBtn.textContent = `Scrapear (${count})`;
  scrapeSelectedBtn.disabled = count === 0;
}

async function loadSelectors(): Promise<void> {
  const [projects, activeId, profiles] = await Promise.all([
    getProjects(),
    getActiveProjectId(),
    getProfiles(),
  ]);

  projectSelect.innerHTML = '';
  const autoProjOpt = document.createElement('option');
  autoProjOpt.value = 'auto';
  autoProjOpt.textContent = 'Auto-carpeta por URL';
  projectSelect.appendChild(autoProjOpt);

  for (const p of projects) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    if (p.id === activeId) opt.selected = true;
    projectSelect.appendChild(opt);
  }

  profileSelect.innerHTML = '';
  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  autoOpt.textContent = 'Auto-detectar por URL';
  profileSelect.appendChild(autoOpt);

  for (const prof of profiles) {
    const opt = document.createElement('option');
    opt.value = prof.id;
    opt.textContent = prof.name;
    profileSelect.appendChild(opt);
  }
}

async function loadOpenTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({});
  const validTabs = tabs.filter((t) => t.id && t.url && /^https?:/i.test(t.url));
  tabsCount.textContent = String(validTabs.length);
  tabsList.innerHTML = '';

  if (validTabs.length === 0) {
    tabsList.innerHTML = '<div class="status-text">No hay pestañas web abiertas.</div>';
    return;
  }

  for (const tab of validTabs) {
    const id = tab.id!;
    const row = document.createElement('label');
    row.className = 'tab-item';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selectedTabIds.has(id);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedTabIds.add(id);
      else selectedTabIds.delete(id);
      updateSelectedButton();
    });

    const meta = document.createElement('div');
    meta.className = 'tab-meta';

    const title = document.createElement('div');
    title.className = 'tab-title';
    title.textContent = (tab.active ? '● ' : '') + (tab.title || 'Sin título');

    const url = document.createElement('div');
    url.className = 'tab-url';
    try {
      url.textContent = new URL(tab.url!).hostname;
    } catch {
      url.textContent = tab.url!;
    }

    meta.appendChild(title);
    meta.appendChild(url);
    row.appendChild(checkbox);
    row.appendChild(meta);
    tabsList.appendChild(row);
  }
}

async function refreshPicked(): Promise<void> {
  const picked = await getLastPickedSelector();
  if (picked) {
    pickedSelector.textContent = picked.selector;
    pickedBox.classList.remove('hidden');
  }
}

function renderAutomation(state: AutomationState): void {
  if (state.running) {
    startAutoBtn.classList.add('hidden');
    stopAutoBtn.classList.remove('hidden');
    autoStatus.textContent = `Ejecutando: ${state.pagesScraped}/${state.maxPages} páginas (${state.lastTitle || '...'})`;
    if (state.lastWarning) {
      showSkipWarning(state.lastWarning);
    }
  } else {
    startAutoBtn.classList.remove('hidden');
    stopAutoBtn.classList.add('hidden');
    if (state.lastError) {
      autoStatus.textContent = `Error: ${state.lastError}`;
    } else if (state.pagesScraped > 0) {
      autoStatus.textContent = `Completado: ${state.pagesScraped} páginas guardadas.`;
    } else {
      autoStatus.textContent = 'Listo para automatizar la pestaña activa.';
    }
    if (state.lastWarning) {
      showSkipWarning(state.lastWarning);
    }
  }
}

function setFolderMeta(text: string, permTag?: string): void {
  folderChapterMeta.innerHTML = '';
  if (!text && !permTag) {
    folderChapterMeta.classList.add('hidden');
    return;
  }
  folderChapterMeta.classList.remove('hidden');
  if (text) {
    folderChapterMeta.appendChild(document.createTextNode(text));
  }
  if (permTag) {
    const tag = document.createElement('span');
    tag.className = 'perm-tag';
    tag.textContent = text ? ` · ${permTag}` : permTag;
    folderChapterMeta.appendChild(tag);
  }
}

async function refreshFolderStatus(): Promise<void> {
  currentFolderNeedsPerm = false;
  if (isUnlinkedNewPage) {
    folderStatusBar.classList.add('hidden');
    return;
  }
  folderStatusBar.classList.remove('hidden');

  const projId = projectSelect.value;
  if (!projId || projId === 'auto') {
    folderStatusText.textContent = 'Modo Auto: usará la carpeta asignada de cada URL';
    folderStatusText.removeAttribute('title');
    setFolderMeta('');
    folderActionBtn.textContent = 'Panel ↗';
    folderActionBtn.removeAttribute('title');
    return;
  }

  const [handle, projects] = await Promise.all([
    getProjectDirHandle(projId),
    getProjects(),
  ]);
  const proj = projects.find((p) => p.id === projId);

  if (!handle) {
    if (proj?.folderSubpath) {
      const nextNum = proj.nextChapter ?? 1;
      const lastNum = Math.max(0, nextNum - 1);
      const nextFile = formatChapterFilename(nextNum, proj.chapterPrefix ?? 'capitulo_');
      folderStatusText.textContent = `⬇ ${proj.folderSubpath}`;
      folderStatusText.title = proj.folderSubpath;
      setFolderMeta(`Último: ${lastNum} · Próx: ${nextFile}`);
      folderActionBtn.textContent = 'Asignar PC';
    } else {
      folderStatusText.textContent = 'Sin carpeta PC asignada';
      folderStatusText.removeAttribute('title');
      setFolderMeta('');
      folderActionBtn.textContent = 'Asignar en Panel';
    }
    folderActionBtn.removeAttribute('title');
    return;
  }

  const permState = await getWritePermissionState(handle);
  if (permState !== 'granted') {
    currentFolderNeedsPerm = true;
    const savedNext = Math.max(1, proj?.nextChapter ?? 1);
    const savedLast = Math.max(0, savedNext - 1);
    const savedPrefix = proj?.chapterPrefix ?? 'capitulo_';
    folderStatusText.textContent = `📁 ${handle.name}`;
    folderStatusText.title = handle.name;
    setFolderMeta(
      savedLast > 0
        ? `Último: ${savedLast} · Próx: ${formatChapterFilename(savedNext, savedPrefix)}`
        : '',
      permState === 'denied' ? 'Permiso denegado' : 'Requiere permiso',
    );
    folderActionBtn.textContent = 'Dar permiso';
    folderActionBtn.title =
      'El navegador suele pedir reconfirmar el acceso al abrir el popup (también se pide al scrapear).';
    return;
  }

  const info = await getNextChapterInfo(handle, proj?.chapterPrefix ?? 'capitulo_');
  if (
    proj &&
    (proj.nextChapter !== info.nextNum || (info.maxNum > 0 && proj.chapterPrefix !== info.prefix))
  ) {
    await saveProject({
      ...proj,
      nextChapter: info.nextNum,
      chapterPrefix: info.maxNum > 0 ? info.prefix : proj.chapterPrefix,
    });
  }
  folderStatusText.textContent = `📁 ${handle.name}`;
  folderStatusText.title = handle.name;
  setFolderMeta(`Último: ${info.maxNum} · Próx: ${formatChapterFilename(info.nextNum, info.prefix)}`);
  folderActionBtn.textContent = 'Cambiar';
  folderActionBtn.removeAttribute('title');
}

async function tryWriteToAssignedFolder(
  projectId: string,
  title: string,
  text: string,
  images?: ExtractedImage[],
): Promise<{ summary: string; skipWarning: ChapterSkipWarning | null } | null> {
  const [handle, projects] = await Promise.all([
    getProjectDirHandle(projectId),
    getProjects(),
  ]);
  const proj = projects.find((p) => p.id === projectId);

  if (handle) {
    const granted = await checkWritePermission(handle, true);
    if (granted) {
      const written = await writeChapterToFolder(
        handle,
        title,
        text,
        undefined,
        proj?.chapterPrefix ?? 'capitulo_',
        proj,
        images,
      );
      return {
        summary:
          written.imagesSaved > 0
            ? `${written.filename} + ${written.imagesSaved} img (${handle.name})`
            : `${written.filename} (${handle.name})`,
        skipWarning: written.skipWarning,
      };
    }
  }

  if (proj?.folderSubpath) {
    const dl = await downloadChapterToSubfolder(proj, title, text, images);
    return {
      summary: dl.imagesSaved > 0 ? `${dl.filename} + ${dl.imagesSaved} img` : dl.filename,
      skipWarning: dl.skipWarning,
    };
  }
  return null;
}

async function openDashboardTab(params?: URLSearchParams): Promise<void> {
  const base = chrome.runtime.getURL('dashboard.html');
  const targetUrl = params && Array.from(params.keys()).length > 0 ? `${base}?${params.toString()}` : base;
  const existing = await chrome.tabs.query({ url: `${base}*` });
  if (existing.length > 0 && existing[0].id) {
    await chrome.tabs.update(existing[0].id, { url: targetUrl, active: true });
    if (existing[0].windowId) {
      await chrome.windows.update(existing[0].windowId, { focused: true }).catch(() => undefined);
    }
    return;
  }
  await chrome.tabs.create({ url: targetUrl });
}

folderActionBtn.addEventListener('click', async () => {
  const projId = projectSelect.value;
  if (currentFolderNeedsPerm && projId && projId !== 'auto') {
    const handle = await getProjectDirHandle(projId);
    if (handle) {
      const granted = await checkWritePermission(handle, true);
      await refreshFolderStatus();
      showToast(
        granted ? `Permiso confirmado en "${handle.name}".` : 'No se otorgó permiso de escritura.',
        !granted,
      );
      return;
    }
  }
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  const params = new URLSearchParams();
  if (projId && projId !== 'auto') params.set('pickProject', projId);
  if (active?.id) params.set('returnTabId', String(active.id));
  await openDashboardTab(params);
});

projectSelect.addEventListener('change', async () => {
  isUnlinkedNewPage = false;
  if (projectSelect.value !== 'auto') {
    await setActiveProjectId(projectSelect.value);
  }
  await refreshFolderStatus();
});

openDashboardBtn.addEventListener('click', () => {
  openDashboardTab();
});

scrapeCurrentBtn.addEventListener('click', async () => {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!active?.id) {
    showToast('No hay pestaña activa.', true);
    return;
  }
  scrapeCurrentBtn.disabled = true;
  try {
    const res = (await chrome.runtime.sendMessage({
      type: 'SCRAPE_TAB',
      tabId: active.id,
      projectId: projectSelect.value,
      profileId: profileSelect.value,
    } satisfies RuntimeMessage)) as {
      ok: boolean;
      projectId?: string;
      title?: string;
      savedLocally?: string;
      result?: ExtractResult;
      error?: string;
    };

    if (res.ok && res.result) {
      const saved = res.projectId
        ? await tryWriteToAssignedFolder(
            res.projectId,
            res.result.title,
            res.result.text,
            res.result.images,
          )
        : null;
      await refreshFolderStatus();
      showSkipWarning(saved?.skipWarning?.message ?? null);
      showToast(saved ? `Guardado: ${saved.summary}` : `Guardado: ${res.title}`);
    } else {
      showToast(res.error ?? 'Error al scrapear', true);
    }
  } finally {
    scrapeCurrentBtn.disabled = false;
  }
});

scrapeSelectedBtn.addEventListener('click', async () => {
  if (selectedTabIds.size === 0) return;
  scrapeSelectedBtn.disabled = true;
  try {
    const res = (await chrome.runtime.sendMessage({
      type: 'SCRAPE_SELECTED_TABS',
      tabIds: Array.from(selectedTabIds),
      projectId: projectSelect.value,
      profileId: profileSelect.value,
    } satisfies RuntimeMessage)) as {
      ok: boolean;
      results: Array<{ ok: boolean; projectId?: string; result?: ExtractResult }>;
    };
    let okCount = 0;
    let fileCount = 0;
    let lastSkipMessage: string | null = null;
    for (const r of res.results) {
      if (r.ok && r.result) {
        okCount++;
        if (r.projectId) {
          const saved = await tryWriteToAssignedFolder(
            r.projectId,
            r.result.title,
            r.result.text,
            r.result.images,
          );
          if (saved) {
            fileCount++;
            if (saved.skipWarning) lastSkipMessage = saved.skipWarning.message;
          }
        }
      }
    }
    await refreshFolderStatus();
    showSkipWarning(lastSkipMessage);
    showToast(
      fileCount > 0
        ? `Scrapeadas ${okCount}/${res.results.length} · ${fileCount} archivos guardados en carpeta.`
        : `Scrapeadas ${okCount}/${res.results.length} pestañas.`,
    );
  } finally {
    updateSelectedButton();
  }
});

startPickerBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'START_PICKER' } satisfies RuntimeMessage);
  window.close();
});

copyPickedBtn.addEventListener('click', async () => {
  if (!pickedSelector.textContent) return;
  await navigator.clipboard.writeText(pickedSelector.textContent);
  showToast('Selector copiado al portapapeles.');
});

clearPickedBtn.addEventListener('click', async () => {
  await setLastPickedSelector(null);
  pickedBox.classList.add('hidden');
});

startAutoBtn.addEventListener('click', async () => {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!active?.id) {
    showToast('No hay pestaña activa.', true);
    return;
  }
  if (projectSelect.value && projectSelect.value !== 'auto') {
    const handle = await getProjectDirHandle(projectSelect.value);
    if (handle) {
      await checkWritePermission(handle, true);
    }
  }
  const maxPages = Math.max(1, Number(maxPagesInput.value) || 10);
  await chrome.runtime.sendMessage({
    type: 'START_AUTOMATION',
    tabId: active.id,
    projectId: projectSelect.value,
    profileId: profileSelect.value,
    maxPages,
  } satisfies RuntimeMessage);
  renderAutomation(await getAutomationState());
});

stopAutoBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'STOP_AUTOMATION' } satisfies RuntimeMessage);
  renderAutomation(await getAutomationState());
});

async function detectActiveTabProject(): Promise<void> {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!active?.url || !/^https?:/i.test(active.url)) {
    isUnlinkedNewPage = false;
    newPageBox.classList.add('hidden');
    return;
  }

  const matched = await matchProjectForUrl(active.url);
  if (matched) {
    isUnlinkedNewPage = false;
    projectSelect.value = matched.id;
    await setActiveProjectId(matched.id);
    newPageBox.classList.add('hidden');
    return;
  }

  currentSuggestedMatch = suggestUrlMatch(active.url);
  if (currentSuggestedMatch) {
    isUnlinkedNewPage = true;
    projectSelect.value = 'auto';
    newPageMatchEl.textContent = currentSuggestedMatch;
    const cleanTitle = (active.title || currentSuggestedMatch)
      .replace(/\s*[-|]\s*웹소설.*$/i, '')
      .trim()
      .slice(0, 48);
    newPageNameInput.value = cleanTitle || currentSuggestedMatch;
    newPageBox.classList.remove('hidden');
  }
}

async function createLinkedProject(): Promise<ScrapeProject | null> {
  const name = newPageNameInput.value.trim();
  if (!name || !currentSuggestedMatch) return null;
  const created: ScrapeProject = {
    id: uid('proj'),
    name,
    profileId: profileSelect.value,
    urlMatch: currentSuggestedMatch,
    folderSubpath: name,
    nextChapter: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await saveProject(created);
  await setActiveProjectId(created.id);
  await loadSelectors();
  projectSelect.value = created.id;
  isUnlinkedNewPage = false;
  newPageBox.classList.add('hidden');
  await refreshFolderStatus();
  return created;
}

createLinkBtn.addEventListener('click', async () => {
  const created = await createLinkedProject();
  if (created) {
    showToast(`Carpeta "${created.name}" creada (empieza en capitulo_1.md).`);
  }
});

createAndOpenBtn.addEventListener('click', async () => {
  if (!currentSuggestedMatch) return;
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  const params = new URLSearchParams({
    linkUrl: currentSuggestedMatch,
    suggestedName: newPageNameInput.value.trim() || currentSuggestedMatch,
  });
  if (active?.id) params.set('returnTabId', String(active.id));
  await openDashboardTab(params);
});

popupAutoZip.addEventListener('change', async () => {
  const settings = await getAppSettings();
  await saveAppSettings({ ...settings, autoZipOnFinish: popupAutoZip.checked });
});

const braveFlagBox = document.getElementById('brave-flag-box') as HTMLDivElement;
const copyBraveFlagBtn = document.getElementById('copy-brave-flag') as HTMLButtonElement;

copyBraveFlagBtn.addEventListener('click', async () => {
  await navigator.clipboard.writeText('brave://flags/#file-system-access-api');
  showToast('Enlace copiado. Pégalo en la barra de Brave.');
});

async function init(): Promise<void> {
  if (!('showDirectoryPicker' in window)) {
    braveFlagBox.classList.remove('hidden');
  }
  const [, , , settings] = await Promise.all([
    loadSelectors(),
    loadOpenTabs(),
    refreshPicked(),
    getAppSettings(),
  ]);
  popupAutoZip.checked = settings.autoZipOnFinish;
  await detectActiveTabProject();
  await refreshFolderStatus();
  renderAutomation(await getAutomationState());
  setInterval(async () => {
    renderAutomation(await getAutomationState());
  }, 1000);
}

init();
