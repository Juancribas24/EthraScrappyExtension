import {
  getActiveProjectId,
  getAutomationState,
  getLastPickedSelector,
  getProfiles,
  getProjects,
  setActiveProjectId,
} from '../shared/storage';
import type { AutomationState, RuntimeMessage } from '../shared/types';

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
const maxPagesInput = document.getElementById('max-pages') as HTMLInputElement;
const startAutoBtn = document.getElementById('start-auto') as HTMLButtonElement;
const stopAutoBtn = document.getElementById('stop-auto') as HTMLButtonElement;
const autoStatus = document.getElementById('auto-status') as HTMLParagraphElement;
const toastEl = document.getElementById('toast') as HTMLElement;

const selectedTabIds = new Set<number>();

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
  }
}

projectSelect.addEventListener('change', async () => {
  await setActiveProjectId(projectSelect.value);
});

openDashboardBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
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
    } satisfies RuntimeMessage)) as { ok: boolean; title?: string; error?: string };

    if (res.ok) {
      showToast(`Guardado: ${res.title}`);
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
      results: Array<{ ok: boolean }>;
    };
    const okCount = res.results.filter((r) => r.ok).length;
    showToast(`Scrapeadas ${okCount}/${res.results.length} pestañas.`);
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

startAutoBtn.addEventListener('click', async () => {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!active?.id) {
    showToast('No hay pestaña activa.', true);
    return;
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

async function init(): Promise<void> {
  await Promise.all([loadSelectors(), loadOpenTabs(), refreshPicked()]);
  renderAutomation(await getAutomationState());
  setInterval(async () => {
    renderAutomation(await getAutomationState());
  }, 1000);
}

init();
