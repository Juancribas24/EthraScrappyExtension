import JSZip from 'jszip';
import {
  createImageDedupeSession,
  processChapterImages,
  renderImagePlaceholdersWithUrls,
} from '../shared/imageStore';
import { getR2Config, isR2Configured, saveR2Config } from '../shared/r2Client';
import {
  checkWritePermission,
  detectFolderChapters,
  formatChapterFilename,
  getLastDirHandle,
  getNextChapterInfo,
  getProjectDirHandle,
  removeProjectDirHandle,
  saveLastDirHandle,
  saveProjectDirHandle,
  writeChapterToFolder,
} from '../shared/fsStore';
import {
  clearAllItems,
  clearProjectItems,
  deleteItem,
  deleteProfile,
  deleteProject,
  getActiveProjectId,
  getAppSettings,
  getAutomationState,
  getItems,
  getLastPickedSelector,
  getProfiles,
  getProjects,
  saveAppSettings,
  saveProfile,
  saveProject,
  setActiveProjectId,
  uid,
} from '../shared/storage';
import type {
  ChapterPrefix,
  NumberingMode,
  RuntimeMessage,
  ScrapeProject,
  ScrapedItem,
  SiteProfile,
} from '../shared/types';

let currentProjectId = '';
let currentItemId = '';
let currentProfileId = '';
let allProjects: ScrapeProject[] = [];
let allProfiles: SiteProfile[] = [];
let projectItems: ScrapedItem[] = [];
const selectedTabIds = new Set<number>();
let pendingLinkUrl = '';
let pendingPickProjectId = '';
let returnTabId: number | null = null;

const toastEl = document.getElementById('dash-toast') as HTMLDivElement;

function toast(msg: string, isError = false): void {
  toastEl.textContent = msg;
  toastEl.classList.toggle('error', isError);
  toastEl.classList.remove('hidden');
  setTimeout(() => toastEl.classList.add('hidden'), 3200);
}

function sanitizeFilename(name: string): string {
  return (
    name
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'item'
  );
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Navigation
document.querySelectorAll<HTMLButtonElement>('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab!;
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${tab}`)?.classList.add('active');
    if (tab === 'tabs') loadDashboardTabs();
    if (tab === 'profiles') loadPickedBanner();
  });
});

// Projects & Items
async function loadProjectsView(): Promise<void> {
  allProjects = await getProjects();
  if (!currentProjectId || !allProjects.some((p) => p.id === currentProjectId)) {
    currentProjectId = await getActiveProjectId();
  }

  const listEl = document.getElementById('projects-list')!;
  listEl.innerHTML = '';

  for (const proj of allProjects) {
    const row = document.createElement('div');
    row.className = 'row-gap';

    const btn = document.createElement('button');
    btn.className = `list-card-btn ${proj.id === currentProjectId ? 'active' : ''}`;
    btn.innerHTML = `<span>${escapeHtml(proj.name)}</span>${
      proj.urlMatch ? `<span class="muted small">${escapeHtml(proj.urlMatch)}</span>` : ''
    }`;
    btn.addEventListener('click', async () => {
      currentProjectId = proj.id;
      currentItemId = '';
      await setActiveProjectId(proj.id);
      await loadProjectsView();
    });

    row.appendChild(btn);

    if (allProjects.length > 1) {
      const del = document.createElement('button');
      del.className = 'btn-danger btn-sm';
      del.textContent = '×';
      del.title = 'Eliminar proyecto';
      del.addEventListener('click', async () => {
        await deleteProject(proj.id);
        toast('Proyecto eliminado.');
        await loadProjectsView();
        await loadTabSelects();
      });
      row.appendChild(del);
    }

    listEl.appendChild(row);
  }

  const activeProj = allProjects.find((p) => p.id === currentProjectId);
  document.getElementById('current-project-title')!.textContent = activeProj?.name ?? 'Proyecto';
  (document.getElementById('project-url-match') as HTMLInputElement).value =
    activeProj?.urlMatch ?? '';
  (document.getElementById('project-subfolder') as HTMLInputElement).value =
    activeProj?.folderSubpath ?? '';
  (document.getElementById('project-next-chapter') as HTMLInputElement).value = String(
    activeProj?.nextChapter ?? 1,
  );
  (document.getElementById('project-chapter-prefix') as HTMLSelectElement).value =
    activeProj?.chapterPrefix ?? 'capitulo_';
  (document.getElementById('project-numbering-mode') as HTMLSelectElement).value =
    activeProj?.numberingMode ?? 'auto';

  await refreshDashFolderStatus();
  projectItems = await getItems(currentProjectId);
  renderItemsList();
}

async function refreshDashFolderStatus(): Promise<void> {
  const statusEl = document.getElementById('dash-folder-status')!;
  const unassignBtn = document.getElementById('unassign-folder')!;
  const handle = await getProjectDirHandle(currentProjectId);
  if (!handle) {
    const activeProj = allProjects.find((p) => p.id === currentProjectId);
    if (activeProj?.folderSubpath) {
      const nextFile = formatChapterFilename(
        activeProj.nextChapter ?? 1,
        activeProj.chapterPrefix ?? 'capitulo_',
      );
      statusEl.textContent = `⬇ Descargas/EthraScrappy/${activeProj.folderSubpath}/${nextFile}`;
    } else {
      statusEl.textContent = 'Sin carpeta asignada';
    }
    unassignBtn.classList.add('hidden');
    return;
  }
  unassignBtn.classList.remove('hidden');
  const granted = await checkWritePermission(handle, false);
  if (!granted) {
    statusEl.textContent = `📁 ${handle.name} (clic en Asignar para dar permiso)`;
    return;
  }
  const activeProj = allProjects.find((p) => p.id === currentProjectId);
  const info = await getNextChapterInfo(handle, activeProj?.chapterPrefix ?? 'capitulo_');
  statusEl.textContent = `📁 ${handle.name} · Próx: ${formatChapterFilename(info.nextNum, info.prefix)}`;
}

function renderItemsList(): void {
  const query = (document.getElementById('search-items') as HTMLInputElement).value
    .trim()
    .toLowerCase();
  const filtered = query
    ? projectItems.filter(
        (i) => i.title.toLowerCase().includes(query) || i.text.toLowerCase().includes(query),
      )
    : projectItems;

  document.getElementById('items-count')!.textContent = `${filtered.length} elementos`;
  const listEl = document.getElementById('items-list')!;
  listEl.innerHTML = '';

  if (filtered.length === 0) {
    listEl.innerHTML = '<p class="muted small">No hay textos guardados en este proyecto todavía.</p>';
    renderPreview(null);
    return;
  }

  if (!currentItemId || !filtered.some((i) => i.id === currentItemId)) {
    currentItemId = filtered[0].id;
  }

  for (const item of filtered) {
    const div = document.createElement('div');
    div.className = `item-row ${item.id === currentItemId ? 'active' : ''}`;
    div.innerHTML = `
      <div class="item-row-title">${escapeHtml(item.title)}</div>
      <div class="item-row-meta">#${item.order} · ${item.text.length} caracteres</div>
    `;
    div.addEventListener('click', () => {
      currentItemId = item.id;
      renderItemsList();
    });
    listEl.appendChild(div);
  }

  const selected = filtered.find((i) => i.id === currentItemId) ?? null;
  renderPreview(selected);
}

function renderPreview(item: ScrapedItem | null): void {
  const titleEl = document.getElementById('preview-title')!;
  const urlEl = document.getElementById('preview-url') as HTMLAnchorElement;
  const textEl = document.getElementById('preview-text')!;
  const copyBtn = document.getElementById('copy-preview') as HTMLButtonElement;
  const delBtn = document.getElementById('delete-preview') as HTMLButtonElement;

  if (!item) {
    titleEl.textContent = 'Selecciona un elemento';
    urlEl.textContent = '';
    urlEl.removeAttribute('href');
    textEl.textContent = 'Aquí verás el texto extraído...';
    copyBtn.disabled = true;
    delBtn.disabled = true;
    return;
  }

  titleEl.textContent = item.title;
  urlEl.textContent = item.url;
  urlEl.href = item.url;
  textEl.textContent = renderImagePlaceholdersWithUrls(item.text, item.images);
  copyBtn.disabled = false;
  delBtn.disabled = false;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

document.getElementById('save-project-match')!.addEventListener('click', async () => {
  const proj = allProjects.find((p) => p.id === currentProjectId);
  if (!proj) return;
  const raw = (document.getElementById('project-url-match') as HTMLInputElement).value.trim();
  const normalized = raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const sub = (document.getElementById('project-subfolder') as HTMLInputElement).value.trim();
  const nextCap = Math.max(
    1,
    Number((document.getElementById('project-next-chapter') as HTMLInputElement).value) || 1,
  );
  const chapterPrefix = (document.getElementById('project-chapter-prefix') as HTMLSelectElement)
    .value as ChapterPrefix;
  const numberingMode = (document.getElementById('project-numbering-mode') as HTMLSelectElement)
    .value as NumberingMode;
  await saveProject({
    ...proj,
    urlMatch: normalized,
    folderSubpath: sub || undefined,
    nextChapter: nextCap,
    chapterPrefix,
    numberingMode,
    updatedAt: Date.now(),
  });
  toast('Configuración de carpeta guardada.');
  await loadProjectsView();
});

document.getElementById('detect-folder')!.addEventListener('click', () => {
  (document.getElementById('detect-folder-input') as HTMLInputElement).click();
});

async function returnToOriginTab(): Promise<void> {
  if (!returnTabId) return;
  const targetId = returnTabId;
  returnTabId = null;
  await chrome.tabs.update(targetId, { active: true }).catch(() => undefined);
  const current = await chrome.tabs.getCurrent().catch(() => undefined);
  if (current?.id && current.id !== targetId) {
    await chrome.tabs.remove(current.id).catch(() => undefined);
  }
}

async function linkPickedDirectoryHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  const projBefore = pendingPickProjectId
    ? allProjects.find((p) => p.id === pendingPickProjectId)
    : undefined;
  const info = await getNextChapterInfo(handle, projBefore?.chapterPrefix ?? 'capitulo_');

  if (pendingPickProjectId && projBefore) {
    await saveProjectDirHandle(projBefore.id, handle);
    await saveProject({
      ...projBefore,
      name: projBefore.id === 'default-project' ? projBefore.name : handle.name || projBefore.name,
      folderSubpath: handle.name,
      nextChapter: info.nextNum,
      chapterPrefix: info.prefix,
      updatedAt: Date.now(),
    });
    pendingPickProjectId = '';
    document.getElementById('link-url-banner')!.classList.add('hidden');
    await loadProjectsView();
    await loadTabSelects();
    toast(`Carpeta "${handle.name}" asignada. Próximo: ${formatChapterFilename(info.nextNum, info.prefix)}`);
    await returnToOriginTab();
    return;
  }

  const existing = allProjects.find(
    (p) => p.urlMatch === pendingLinkUrl || p.folderSubpath === handle.name,
  );
  const linked: ScrapeProject = existing
    ? {
        ...existing,
        name: existing.id === 'default-project' ? existing.name : handle.name || existing.name,
        urlMatch: pendingLinkUrl,
        folderSubpath: handle.name,
        nextChapter: info.nextNum,
        chapterPrefix: info.prefix,
        updatedAt: Date.now(),
      }
    : {
        id: uid('proj'),
        name: handle.name || pendingLinkUrl,
        profileId: 'auto',
        urlMatch: pendingLinkUrl,
        folderSubpath: handle.name,
        nextChapter: info.nextNum,
        chapterPrefix: info.prefix,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

  await saveProject(linked);
  await saveProjectDirHandle(linked.id, handle);
  currentProjectId = linked.id;
  await setActiveProjectId(linked.id);
  pendingLinkUrl = '';
  document.getElementById('link-url-banner')!.classList.add('hidden');
  await loadProjectsView();
  await loadTabSelects();
  const nextFile = formatChapterFilename(info.nextNum, info.prefix);
  toast(`¡Carpeta "${handle.name}" vinculada! (${info.maxNum} caps) → Próx: ${nextFile}`);
  await returnToOriginTab();
}

type DirPickerFn = (opts?: {
  id?: string;
  mode?: 'read' | 'readwrite';
  startIn?: FileSystemDirectoryHandle | 'documents' | 'downloads';
}) => Promise<FileSystemDirectoryHandle>;

async function openRememberedDirPicker(): Promise<FileSystemDirectoryHandle | null> {
  const picker = (window as unknown as { showDirectoryPicker?: DirPickerFn }).showDirectoryPicker;
  if (!picker) return null;
  const last = await getLastDirHandle().catch(() => null);
  const handle = await picker({
    id: 'ethra-novels',
    mode: 'readwrite',
    startIn: last ?? 'documents',
  });
  await saveLastDirHandle(handle);
  return handle;
}

document.getElementById('link-url-pick-btn')!.addEventListener('click', async () => {
  const hasPicker = 'showDirectoryPicker' in window;
  if (!hasPicker) {
    (document.getElementById('detect-folder-input') as HTMLInputElement).click();
    return;
  }

  try {
    const handle = await openRememberedDirPicker();
    if (handle) await linkPickedDirectoryHandle(handle);
  } catch (err) {
    if ((err as Error)?.name !== 'AbortError') {
      toast('No se pudo abrir la carpeta.', true);
    }
  }
});

document.getElementById('link-url-cancel')!.addEventListener('click', async () => {
  pendingLinkUrl = '';
  pendingPickProjectId = '';
  document.getElementById('link-url-banner')!.classList.add('hidden');
  await returnToOriginTab();
});

document.getElementById('detect-folder-input')!.addEventListener('change', async (e) => {
  const input = e.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (files.length === 0) {
    toast('La carpeta está vacía; escribe su nombre en Subcarpeta y Próx. # = 1.', true);
    return;
  }

  const firstRel = files[0].webkitRelativePath || '';
  const folderName = firstRel.split('/')[0]?.trim() || '';
  const { maxNum, nextNum, prefix } = detectFolderChapters(files.map((f) => f.name));
  const nextFile = formatChapterFilename(nextNum, prefix);

  if (pendingLinkUrl) {
    const existing = allProjects.find(
      (p) => p.urlMatch === pendingLinkUrl || p.folderSubpath === folderName,
    );
    const linked: ScrapeProject = existing
      ? {
          ...existing,
          name: folderName || existing.name,
          urlMatch: pendingLinkUrl,
          folderSubpath: folderName || existing.folderSubpath,
          nextChapter: nextNum,
          chapterPrefix: prefix,
          updatedAt: Date.now(),
        }
      : {
          id: uid('proj'),
          name: folderName || pendingLinkUrl,
          profileId: 'auto',
          urlMatch: pendingLinkUrl,
          folderSubpath: folderName,
          nextChapter: nextNum,
          chapterPrefix: prefix,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };

    await saveProject(linked);
    currentProjectId = linked.id;
    await setActiveProjectId(linked.id);
    pendingLinkUrl = '';
    document.getElementById('link-url-banner')!.classList.add('hidden');
    await loadProjectsView();
    await loadTabSelects();
    toast(`Vinculada "${linked.name}" (${maxNum} caps) → Próx: ${nextFile}`);
    return;
  }

  const subInput = document.getElementById('project-subfolder') as HTMLInputElement;
  const nextInput = document.getElementById('project-next-chapter') as HTMLInputElement;
  const prefixSelect = document.getElementById('project-chapter-prefix') as HTMLSelectElement;
  if (folderName) subInput.value = folderName;
  nextInput.value = String(nextNum);
  prefixSelect.value = prefix;

  const proj = allProjects.find((p) => p.id === currentProjectId);
  if (proj) {
    const rawUrl = (document.getElementById('project-url-match') as HTMLInputElement).value.trim();
    const normalizedUrl = rawUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    await saveProject({
      ...proj,
      name: proj.id === 'default-project' ? proj.name : folderName || proj.name,
      urlMatch: normalizedUrl || proj.urlMatch,
      folderSubpath: folderName || proj.folderSubpath,
      nextChapter: nextNum,
      chapterPrefix: prefix,
      updatedAt: Date.now(),
    });
    await loadProjectsView();
  }
  toast(`Detectado: "${folderName}" · Último cap: ${maxNum} → Próx: ${nextFile}`);
});

document.getElementById('assign-folder')!.addEventListener('click', async () => {
  if (!('showDirectoryPicker' in window)) {
    toast(
      'Tu navegador bloquea Carpeta PC. Si usas Brave, activa brave://flags/#file-system-access-api.',
      true,
    );
    return;
  }
  try {
    const handle = await openRememberedDirPicker();
    if (!handle) return;
    await saveProjectDirHandle(currentProjectId, handle);
    const proj = allProjects.find((p) => p.id === currentProjectId);
    const info = await getNextChapterInfo(handle, proj?.chapterPrefix ?? 'capitulo_');
    if (proj) {
      await saveProject({
        ...proj,
        name: proj.id === 'default-project' ? proj.name : handle.name || proj.name,
        folderSubpath: handle.name,
        nextChapter: info.nextNum,
        chapterPrefix: info.prefix,
        updatedAt: Date.now(),
      });
    }
    await loadProjectsView();
    toast(`Carpeta "${handle.name}" asignada. Próximo: ${formatChapterFilename(info.nextNum, info.prefix)}`);
  } catch (err) {
    if ((err as Error)?.name !== 'AbortError') {
      toast('No se pudo asignar la carpeta.', true);
    }
  }
});

document.getElementById('unassign-folder')!.addEventListener('click', async () => {
  await removeProjectDirHandle(currentProjectId);
  await refreshDashFolderStatus();
  toast('Carpeta desvinculada.');
});

document.getElementById('search-items')!.addEventListener('input', renderItemsList);

document.getElementById('create-project')!.addEventListener('click', async () => {
  const input = document.getElementById('new-project-name') as HTMLInputElement;
  const name = input.value.trim();
  if (!name) return;
  const created: ScrapeProject = {
    id: uid('proj'),
    name,
    profileId: 'auto',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await saveProject(created);
  currentProjectId = created.id;
  await setActiveProjectId(created.id);
  input.value = '';
  toast(`Proyecto "${name}" creado.`);
  await loadProjectsView();
  await loadTabSelects();
});

document.getElementById('copy-preview')!.addEventListener('click', async () => {
  const item = projectItems.find((i) => i.id === currentItemId);
  if (!item) return;
  await navigator.clipboard.writeText(
    `${item.title}\n\n${renderImagePlaceholdersWithUrls(item.text, item.images)}`,
  );
  toast('Texto copiado al portapapeles.');
});

document.getElementById('delete-preview')!.addEventListener('click', async () => {
  if (!currentItemId) return;
  await deleteItem(currentItemId);
  currentItemId = '';
  toast('Elemento eliminado.');
  await loadProjectsView();
});

document.getElementById('clear-items')!.addEventListener('click', async () => {
  if (projectItems.length === 0) return;
  await clearProjectItems(currentProjectId);
  currentItemId = '';
  toast('Proyecto vaciado.');
  await loadProjectsView();
});

document.getElementById('export-txt')!.addEventListener('click', () => {
  if (projectItems.length === 0) return toast('No hay elementos para exportar.', true);
  const content = projectItems.map((i) => `${i.title}\n${'='.repeat(40)}\n\n${i.text}`).join('\n\n\n');
  const proj = allProjects.find((p) => p.id === currentProjectId);
  downloadBlob(
    new Blob([content], { type: 'text/plain;charset=utf-8' }),
    `${sanitizeFilename(proj?.name ?? 'proyecto')}.txt`,
  );
});

document.getElementById('export-md')!.addEventListener('click', () => {
  if (projectItems.length === 0) return toast('No hay elementos para exportar.', true);
  const content = projectItems
    .map((i) => `# ${i.title}\n\n> Fuente: ${i.url}\n\n${i.text}`)
    .join('\n\n---\n\n');
  const proj = allProjects.find((p) => p.id === currentProjectId);
  downloadBlob(
    new Blob([content], { type: 'text/markdown;charset=utf-8' }),
    `${sanitizeFilename(proj?.name ?? 'proyecto')}.md`,
  );
});

document.getElementById('export-json')!.addEventListener('click', () => {
  if (projectItems.length === 0) return toast('No hay elementos para exportar.', true);
  const proj = allProjects.find((p) => p.id === currentProjectId);
  downloadBlob(
    new Blob([JSON.stringify(projectItems, null, 2)], { type: 'application/json;charset=utf-8' }),
    `${sanitizeFilename(proj?.name ?? 'proyecto')}.json`,
  );
});

document.getElementById('export-zip')!.addEventListener('click', async () => {
  if (projectItems.length === 0) return toast('No hay elementos para exportar.', true);
  const settings = await getAppSettings();
  const session = createImageDedupeSession();
  const zip = new JSZip();
  const proj = allProjects.find((p) => p.id === currentProjectId);
  const folderName = proj?.folderSubpath || proj?.name;
  for (let idx = 0; idx < projectItems.length; idx++) {
    const item = projectItems[idx];
    const num = String(idx + 1).padStart(4, '0');
    const filename = `${num} - ${sanitizeFilename(item.title)}.md`;
    const processed = await processChapterImages({
      chapterBase: num,
      folderName,
      text: item.text,
      images: item.images,
      saveImages: settings.saveImages,
      skipDuplicates: settings.skipDuplicateImages,
      session,
      persistSeen: false,
    });
    for (const img of processed.savedImages) {
      zip.file(`images/${img.filename}`, img.bytes);
    }
    zip.file(filename, `${item.title}\n\n${processed.text}\n`);
  }
  const blob = await zip.generateAsync({ type: 'blob' });
  downloadBlob(blob, `${sanitizeFilename(proj?.name ?? 'proyecto')}.zip`);
  toast('ZIP generado con todos los archivos.');
});

document.getElementById('export-folder')!.addEventListener('click', async () => {
  if (projectItems.length === 0) return toast('No hay elementos para exportar.', true);
  const picker = (window as unknown as { showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle> })
    .showDirectoryPicker;
  if (!picker) {
    toast('Tu navegador no soporta guardar directo en carpeta; usa ZIP.', true);
    return;
  }
  try {
    const rootDir = await picker();
    const proj = allProjects.find((p) => p.id === currentProjectId);
    const subDirName = sanitizeFilename(proj?.name ?? 'proyecto');
    const targetDir = await rootDir.getDirectoryHandle(subDirName, { create: true });
    const settings = await getAppSettings();
    const session = createImageDedupeSession();
    let imagesDir: FileSystemDirectoryHandle | null = null;

    for (let idx = 0; idx < projectItems.length; idx++) {
      const item = projectItems[idx];
      const num = String(idx + 1).padStart(4, '0');
      const filename = `${num} - ${sanitizeFilename(item.title)}.md`;
      const processed = await processChapterImages({
        chapterBase: num,
        folderName: subDirName,
        text: item.text,
        images: item.images,
        saveImages: settings.saveImages,
        skipDuplicates: settings.skipDuplicateImages,
        session,
        persistSeen: false,
      });
      if (processed.savedImages.length > 0) {
        if (!imagesDir) {
          imagesDir = await targetDir.getDirectoryHandle('images', { create: true });
        }
        for (const img of processed.savedImages) {
          const imgHandle = await imagesDir.getFileHandle(img.filename, { create: true });
          const imgWritable = await imgHandle.createWritable();
          const copy = new Uint8Array(img.bytes.byteLength);
          copy.set(img.bytes);
          await imgWritable.write(copy.buffer);
          await imgWritable.close();
        }
      }
      const fileHandle = await targetDir.getFileHandle(filename, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(`${item.title}\n\n${processed.text}\n`);
      await writable.close();
    }
    toast(`Guardados ${projectItems.length} archivos en "${subDirName}/".`);
  } catch (err) {
    if ((err as Error)?.name !== 'AbortError') {
      toast('No se pudo guardar en la carpeta.', true);
    }
  }
});

// Profiles
async function loadProfilesView(): Promise<void> {
  allProfiles = await getProfiles();
  if (!currentProfileId || !allProfiles.some((p) => p.id === currentProfileId)) {
    currentProfileId = allProfiles[0].id;
  }

  const listEl = document.getElementById('profiles-list')!;
  listEl.innerHTML = '';

  for (const prof of allProfiles) {
    const btn = document.createElement('button');
    btn.className = `list-card-btn ${prof.id === currentProfileId ? 'active' : ''}`;
    btn.innerHTML = `<span>${escapeHtml(prof.name)}</span><span class="muted small">${escapeHtml(prof.urlPattern)}</span>`;
    btn.addEventListener('click', () => {
      currentProfileId = prof.id;
      loadProfilesView();
    });
    listEl.appendChild(btn);
  }

  const active = allProfiles.find((p) => p.id === currentProfileId)!;
  fillProfileForm(active);
}

function fillProfileForm(prof: SiteProfile): void {
  (document.getElementById('prof-id') as HTMLInputElement).value = prof.id;
  (document.getElementById('prof-name') as HTMLInputElement).value = prof.name;
  (document.getElementById('prof-url') as HTMLInputElement).value = prof.urlPattern;
  (document.getElementById('prof-title') as HTMLInputElement).value = prof.titleSelector;
  (document.getElementById('prof-content') as HTMLInputElement).value = prof.contentSelector;
  (document.getElementById('prof-exclude') as HTMLInputElement).value = prof.excludeSelectors.join(', ');
  (document.getElementById('prof-next') as HTMLInputElement).value = prof.nextSelector;
  (document.getElementById('prof-mode') as HTMLSelectElement).value = prof.extractMode;
  (document.getElementById('prof-delay') as HTMLInputElement).value = String(prof.delayMs);
}

async function loadPickedBanner(): Promise<void> {
  const picked = await getLastPickedSelector();
  const banner = document.getElementById('picked-banner')!;
  if (picked) {
    document.getElementById('dash-picked-selector')!.textContent = picked.selector;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

document.querySelectorAll<HTMLButtonElement>('[data-apply-picked]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const sel = document.getElementById('dash-picked-selector')!.textContent ?? '';
    if (!sel) return;
    const field = btn.dataset.applyPicked;
    if (field === 'title') (document.getElementById('prof-title') as HTMLInputElement).value = sel;
    if (field === 'content') (document.getElementById('prof-content') as HTMLInputElement).value = sel;
    if (field === 'next') (document.getElementById('prof-next') as HTMLInputElement).value = sel;
    toast('Selector aplicado al formulario. Recuerda guardar el perfil.');
  });
});

document.getElementById('new-profile')!.addEventListener('click', () => {
  const blank: SiteProfile = {
    id: uid('prof'),
    name: 'Nuevo Sitio',
    urlPattern: '',
    titleSelector: 'h1',
    contentSelector: '.chapter-content, article',
    excludeSelectors: ['script', 'style', '.ads'],
    nextSelector: 'a[rel="next"]',
    extractMode: 'paragraphs',
    delayMs: 1500,
    createdAt: Date.now(),
  };
  currentProfileId = blank.id;
  fillProfileForm(blank);
});

document.getElementById('profile-form')!.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = (document.getElementById('prof-id') as HTMLInputElement).value || uid('prof');
  const profile: SiteProfile = {
    id,
    name: (document.getElementById('prof-name') as HTMLInputElement).value.trim(),
    urlPattern: (document.getElementById('prof-url') as HTMLInputElement).value.trim() || '*',
    titleSelector: (document.getElementById('prof-title') as HTMLInputElement).value.trim(),
    contentSelector: (document.getElementById('prof-content') as HTMLInputElement).value.trim(),
    excludeSelectors: (document.getElementById('prof-exclude') as HTMLInputElement).value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    nextSelector: (document.getElementById('prof-next') as HTMLInputElement).value.trim(),
    extractMode: (document.getElementById('prof-mode') as HTMLSelectElement).value as SiteProfile['extractMode'],
    delayMs: Math.max(300, Number((document.getElementById('prof-delay') as HTMLInputElement).value) || 1500),
    createdAt: Date.now(),
  };
  await saveProfile(profile);
  currentProfileId = profile.id;
  toast(`Perfil "${profile.name}" guardado.`);
  await loadProfilesView();
  await loadTabSelects();
});

document.getElementById('delete-profile')!.addEventListener('click', async () => {
  if (!currentProfileId) return;
  await deleteProfile(currentProfileId);
  currentProfileId = '';
  toast('Perfil eliminado.');
  await loadProfilesView();
  await loadTabSelects();
});

// Tabs & Automation
async function loadTabSelects(): Promise<void> {
  const [projects, profiles, activeProj] = await Promise.all([
    getProjects(),
    getProfiles(),
    getActiveProjectId(),
  ]);

  const projSel = document.getElementById('dash-project-select') as HTMLSelectElement;
  projSel.innerHTML = '<option value="auto">Auto-carpeta por URL</option>';
  for (const p of projects) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    if (p.id === activeProj) opt.selected = true;
    projSel.appendChild(opt);
  }

  const profSel = document.getElementById('dash-profile-select') as HTMLSelectElement;
  profSel.innerHTML = '<option value="auto">Auto-detectar por URL</option>';
  for (const pr of profiles) {
    const opt = document.createElement('option');
    opt.value = pr.id;
    opt.textContent = pr.name;
    profSel.appendChild(opt);
  }
}

function updateBatchBtn(): void {
  const btn = document.getElementById('dash-scrape-selected') as HTMLButtonElement;
  btn.textContent = `Scrapear Pestañas Seleccionadas (${selectedTabIds.size})`;
  btn.disabled = selectedTabIds.size === 0;
}

async function loadDashboardTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({});
  const valid = tabs.filter((t) => t.id && t.url && /^https?:/i.test(t.url));
  const listEl = document.getElementById('dash-tabs-list')!;
  listEl.innerHTML = '';

  if (valid.length === 0) {
    listEl.innerHTML = '<p class="muted small">No hay pestañas web abiertas.</p>';
    return;
  }

  for (const tab of valid) {
    const id = tab.id!;
    const row = document.createElement('div');
    row.className = 'dash-tab-row';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = selectedTabIds.has(id);
    cb.addEventListener('change', () => {
      if (cb.checked) selectedTabIds.add(id);
      else selectedTabIds.delete(id);
      updateBatchBtn();
    });

    const info = document.createElement('div');
    info.className = 'dash-tab-info';
    info.innerHTML = `
      <div class="dash-tab-title">${escapeHtml(tab.title || 'Sin título')}</div>
      <div class="dash-tab-url">${escapeHtml(tab.url || '')}</div>
    `;

    const scrapeBtn = document.createElement('button');
    scrapeBtn.className = 'btn-secondary btn-sm';
    scrapeBtn.textContent = 'Scrapear';
    scrapeBtn.addEventListener('click', async () => {
      const projectId = (document.getElementById('dash-project-select') as HTMLSelectElement).value;
      const profileId = (document.getElementById('dash-profile-select') as HTMLSelectElement).value;
      const res = (await chrome.runtime.sendMessage({
        type: 'SCRAPE_TAB',
        tabId: id,
        projectId,
        profileId,
      } satisfies RuntimeMessage)) as { ok: boolean; title?: string; error?: string };

      if (res.ok) {
        toast(`Guardado: ${res.title}`);
        await loadProjectsView();
      } else {
        toast(res.error ?? 'Error al scrapear', true);
      }
    });

    const autoBtn = document.createElement('button');
    autoBtn.className = 'btn-accent btn-sm';
    autoBtn.textContent = 'Auto-Paginar';
    autoBtn.addEventListener('click', async () => {
      const projectId = (document.getElementById('dash-project-select') as HTMLSelectElement).value;
      const profileId = (document.getElementById('dash-profile-select') as HTMLSelectElement).value;
      const maxPages = Math.max(
        1,
        Number((document.getElementById('dash-max-pages') as HTMLInputElement).value) || 20,
      );
      await chrome.runtime.sendMessage({
        type: 'START_AUTOMATION',
        tabId: id,
        projectId,
        profileId,
        maxPages,
      } satisfies RuntimeMessage);
      toast('Automatización iniciada.');
    });

    row.appendChild(cb);
    row.appendChild(info);
    row.appendChild(scrapeBtn);
    row.appendChild(autoBtn);
    listEl.appendChild(row);
  }
}

document.getElementById('refresh-tabs')!.addEventListener('click', loadDashboardTabs);

document.getElementById('dash-scrape-selected')!.addEventListener('click', async () => {
  if (selectedTabIds.size === 0) return;
  const projectId = (document.getElementById('dash-project-select') as HTMLSelectElement).value;
  const profileId = (document.getElementById('dash-profile-select') as HTMLSelectElement).value;
  const res = (await chrome.runtime.sendMessage({
    type: 'SCRAPE_SELECTED_TABS',
    tabIds: Array.from(selectedTabIds),
    projectId,
    profileId,
  } satisfies RuntimeMessage)) as { ok: boolean; results: Array<{ ok: boolean }> };

  const okCount = res.results.filter((r) => r.ok).length;
  toast(`Scrapeadas ${okCount}/${res.results.length} pestañas.`);
  await loadProjectsView();
});

document.getElementById('banner-stop')!.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'STOP_AUTOMATION' } satisfies RuntimeMessage);
  toast('Automatización detenida.');
});

async function pollAutomation(): Promise<void> {
  const state = await getAutomationState();
  const banner = document.getElementById('auto-banner')!;
  const text = document.getElementById('auto-banner-text')!;
  if (state.running) {
    banner.classList.remove('hidden');
    text.textContent = state.lastWarning
      ? `${state.pagesScraped}/${state.maxPages} · ${state.lastTitle || '...'} · ${state.lastWarning}`
      : `${state.pagesScraped}/${state.maxPages} · ${state.lastTitle || '...'}`;
  } else {
    banner.classList.add('hidden');
  }
}

async function loadAppSettingsUi(): Promise<void> {
  const s = await getAppSettings();
  const skipEl = document.getElementById('set-skip-history') as HTMLInputElement;
  const flatEl = document.getElementById('set-flat-name') as HTMLInputElement;
  const zipEl = document.getElementById('set-auto-zip') as HTMLInputElement;
  const saveImgEl = document.getElementById('set-save-images') as HTMLInputElement;
  const skipDupImgEl = document.getElementById('set-skip-dup-images') as HTMLInputElement;
  skipEl.checked = s.skipBrowserHistory;
  flatEl.checked = s.flatDownloadName;
  zipEl.checked = s.autoZipOnFinish;
  saveImgEl.checked = s.saveImages;
  skipDupImgEl.checked = s.skipDuplicateImages;

  const persist = async () => {
    await saveAppSettings({
      skipBrowserHistory: skipEl.checked,
      flatDownloadName: flatEl.checked,
      autoZipOnFinish: zipEl.checked,
      saveImages: saveImgEl.checked,
      skipDuplicateImages: skipDupImgEl.checked,
    });
    toast('Preferencias guardadas.');
  };
  skipEl.onchange = persist;
  flatEl.onchange = persist;
  zipEl.onchange = persist;
  saveImgEl.onchange = persist;
  skipDupImgEl.onchange = persist;

  const braveNote = document.getElementById('dash-brave-note')!;
  if (!('showDirectoryPicker' in window)) {
    braveNote.innerHTML =
      '⚠️ <b>Carpeta PC desactivada en este navegador:</b> Si usas Brave, activa <code>brave://flags/#file-system-access-api</code> en <b>Enabled</b> y reinicia Brave para guardar directo en tus carpetas.';
  }
}

document.getElementById('dash-copy-brave-flag')!.addEventListener('click', async () => {
  await navigator.clipboard.writeText('brave://flags/#file-system-access-api');
  toast('Copiado: brave://flags/#file-system-access-api');
});

document.getElementById('clear-all-history')!.addEventListener('click', async () => {
  await clearAllItems();
  currentItemId = '';
  toast('Historial del navegador vaciado.');
  await loadProjectsView();
});

async function init(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const linkUrl = params.get('linkUrl')?.trim() || '';
  const pickProj = params.get('pickProject')?.trim() || '';
  const retTab = Number(params.get('returnTabId') || 0);
  returnTabId = Number.isFinite(retTab) && retTab > 0 ? retTab : null;

  await Promise.all([
    loadAppSettingsUi(),
    loadProjectsView(),
    loadProfilesView(),
    loadTabSelects(),
    loadPickedBanner(),
  ]);

  if (linkUrl) {
    pendingLinkUrl = linkUrl;
    pendingPickProjectId = '';
    document.getElementById('link-url-target')!.textContent = linkUrl;
    document.getElementById('link-url-banner')!.classList.remove('hidden');
  } else if (pickProj) {
    const targetProj = allProjects.find((p) => p.id === pickProj);
    if (targetProj) {
      currentProjectId = targetProj.id;
      await setActiveProjectId(targetProj.id);
      await loadProjectsView();
      pendingPickProjectId = targetProj.id;
      pendingLinkUrl = '';
      document.getElementById('link-url-target')!.textContent = targetProj.name;
      document.getElementById('link-url-banner')!.classList.remove('hidden');
    }
  }

  await pollAutomation();
  setInterval(pollAutomation, 1200);
}

chrome.runtime.onMessage.addListener((msg: RuntimeMessage, _sender, sendResponse) => {
  if (msg.type === 'WRITE_TO_FOLDER') {
    (async () => {
      const handle = await getProjectDirHandle(msg.projectId);
      if (!handle) {
        sendResponse({ ok: false });
        return;
      }
      const ok = await checkWritePermission(handle, false);
      if (!ok) {
        sendResponse({ ok: false });
        return;
      }
      const proj = allProjects.find((p) => p.id === msg.projectId);
      const written = await writeChapterToFolder(
        handle,
        msg.title,
        msg.text,
        undefined,
        proj?.chapterPrefix ?? 'capitulo_',
        proj,
        msg.images,
      );
      await loadProjectsView();
      if (written.skipWarning) {
        toast(written.skipWarning.message, true);
      }
      sendResponse({ ok: true, skipWarning: written.skipWarning?.message ?? null });
    })();
    return true;
  }
  return false;
});

const r2AccountIdEl = document.getElementById('r2-account-id') as HTMLInputElement;
const r2BucketNameEl = document.getElementById('r2-bucket-name') as HTMLInputElement;
const r2PublicUrlEl = document.getElementById('r2-public-url') as HTMLInputElement;
const r2AccessKeyEl = document.getElementById('r2-access-key') as HTMLInputElement;
const r2SecretKeyEl = document.getElementById('r2-secret-key') as HTMLInputElement;
const r2DashWebpEl = document.getElementById('r2-dash-webp') as HTMLInputElement;
const r2DashQualityEl = document.getElementById('r2-dash-quality') as HTMLInputElement;
const r2SaveBtn = document.getElementById('r2-save-btn') as HTMLButtonElement;
const r2DashStatusEl = document.getElementById('r2-dash-status') as HTMLSpanElement;

async function loadR2Settings(): Promise<void> {
  const cfg = await getR2Config();
  r2AccountIdEl.value = cfg.accountId;
  r2BucketNameEl.value = cfg.bucketName;
  r2PublicUrlEl.value = cfg.publicBaseUrl;
  r2AccessKeyEl.value = cfg.accessKeyId;
  r2SecretKeyEl.value = cfg.secretAccessKey;
  r2DashWebpEl.checked = cfg.convertToWebp;
  r2DashQualityEl.value = String(cfg.webpQuality);
  r2DashStatusEl.textContent = isR2Configured(cfg) ? '✓ Configurado' : 'Sin configurar';
  r2DashStatusEl.style.color = isR2Configured(cfg) ? '#6ee7b7' : '#fde68a';
}

r2SaveBtn.addEventListener('click', async () => {
  const qualityNum = Number(r2DashQualityEl.value);
  const next = {
    accountId: r2AccountIdEl.value.trim(),
    bucketName: r2BucketNameEl.value.trim(),
    publicBaseUrl: r2PublicUrlEl.value.trim() || 'https://img.ethranovels.com',
    accessKeyId: r2AccessKeyEl.value.trim(),
    secretAccessKey: r2SecretKeyEl.value.trim(),
    convertToWebp: r2DashWebpEl.checked,
    webpQuality: Number.isFinite(qualityNum) ? Math.min(1, Math.max(0.1, qualityNum)) : 0.9,
  };
  await saveR2Config(next);
  await loadR2Settings();
  toast(isR2Configured(next) ? 'Configuración de Cloudflare R2 guardada.' : 'Guardado (faltan campos para R2).');
});

init();
loadR2Settings();
