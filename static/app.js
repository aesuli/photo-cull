'use strict';

/* ── Utilities ──────────────────────────────────────────────── */
function debounce(func, wait) {
  let timeout;
  return function(...args) {
    clearTimeout(timeout);
    timeout = setTimeout(() => func.apply(this, args), wait);
  };
}

/* ── Preferences (stored server-side in the data dir's DB) ───── */
const PREF_KEYS = [
  'showInfoOverlay', 'showRatingsOverlay', 'showExifOverlay', 'showGroupSeparators',
  'dateGroupingInterval', 'nameGroupingPrefixLength', 'includeSubdirectories',
  'fitMode', 'theme', 'keyBindings', 'peopleSort', 'showAverage',
];
/* ── Current profile ────────────────────────────────────────── */
/* The page is bound to one profile from load to unload and names it in every request, so another tab
   can use a different one. Switching profile reloads the page. */
const PROFILE_STORAGE_KEY = 'photoCullProfile';
let profiles = [];           // [{id, name, ratings}]
let currentProfile = null;   // one of `profiles`

async function apiFetch(url, options = {}) {
  const headers = { ...options.headers };
  if (currentProfile) headers['X-Photo-Cull-Profile'] = String(currentProfile.id);
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) window.location.reload();   // the profile was deleted elsewhere: choose again
  return res;
}

let prefs = {};
let pendingPrefs = {};
let prefsFlushTimer = null;

function prefGet(key) {
  return Object.prototype.hasOwnProperty.call(prefs, key) ? prefs[key] : null;
}

function flushPrefs() {
  prefsFlushTimer = null;
  const values = pendingPrefs;
  pendingPrefs = {};
  if (Object.keys(values).length === 0) return;
  apiFetch('/api/settings_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values }),
    keepalive: true,
  }).catch((error) => console.error('Failed to save settings:', error));
}

function prefSet(key, value) {
  prefs[key] = String(value);
  pendingPrefs[key] = String(value);
  if (prefsFlushTimer === null) prefsFlushTimer = window.setTimeout(flushPrefs, 300);
}

async function loadPrefs() {
  try {
    const res = await apiFetch('/api/settings');
    if (res.ok) prefs = await res.json();
  } catch (error) {
    console.error('Failed to load settings:', error);
  }
  // One-time migration of values saved by older versions in this browser (they had no profiles).
  if (profiles.length > 1) return;
  for (const key of PREF_KEYS) {
    if (prefGet(key) !== null) continue;
    const legacy = window.localStorage.getItem(key);
    if (legacy !== null) prefSet(key, legacy);
  }
}

window.addEventListener('pagehide', flushPrefs);

/* ── State ──────────────────────────────────────────────────── */
let allImages  = [];   // everything returned by the server for the current folder
let imageList  = [];   // allImages after the tag filter, sorted: [{name, path, date, time, exif, rating, others, tags}, …]
let tagDefs    = [];   // [{name, color}]
let personFilter = ''; // '' = all, otherwise a person's name (AI edition)
let suggestTag = '';   // tag under review while the grid shows tag suggestions
let searchQuery = '';  // non-empty while the grid shows AI search results (kept in relevance order)
let tagFilter  = '';   // '' = all, '__none__' = untagged, otherwise a tag name
let ratingFilter = ''; // '' = any, 'none', 'eq:N', 'gte:N'
let cols       = 4;
let fitMode    = 'fill';
let infoOverlayVisible = false;
let ratingsOverlayVisible = true;
let averageVisible = false;   // show the average rating of all profiles next to one's own
let exifOverlayVisible = true;
let groupSeparatorsVisible = true;
let dateGroupingInterval = 'day';
let nameGroupingPrefixLength = 1;
let sortMode = 'datetime-asc';
let secondarySortMode = 'name-asc';
let selectedIndexes = new Set();
let activeIndex = -1;
let anchorIndex = -1;
let fullPageIndex = -1;
let fullPageCounterVisible = true;
let keyboardTarget = 'grid';
let imageLoadRequestId = 0;
let imageLoadController = null;
let imageLoadProgressTimer = null;
let photoStatsDirty = true;
let currentDir = '';
let includeSubdirectories = false;
let ratingSelector = null;
let ratingSelectorBackdrop = null;
let ratingSelectorSourceElement = null;

/* ── DOM refs ───────────────────────────────────────────────── */
const grid        = document.getElementById('grid');
const gallery     = document.getElementById('gallery');
const colsInput   = document.getElementById('cols-input');
const fitBtn      = document.getElementById('fit-toggle');
const photoStats  = document.getElementById('photo-stats');
const statsTotal  = document.getElementById('stats-total');
const statsBar    = document.getElementById('stats-bar');
const statsBarWrap = document.getElementById('stats-bar-wrap');
const sortBtn     = document.getElementById('sort-toggle');
const sort2Btn    = document.getElementById('sort2-toggle');
const infoBtn     = document.getElementById('info-toggle');
const ratingBtn   = document.getElementById('rating-toggle');
const averageBtn  = document.getElementById('average-toggle');
const groupBtn    = document.getElementById('group-toggle');
const directoryScopeBtn = document.getElementById('directory-scope-toggle');
const groupDateWrap = document.getElementById('group-date-wrap');
const groupDateIntervalSelect = document.getElementById('group-date-interval');
const groupNameWrap = document.getElementById('group-name-wrap');
const groupNamePrefixInput = document.getElementById('group-name-prefix');
const downloadBtn = document.getElementById('download-btn');
const helpBtn     = document.getElementById('help-toggle');
const sidebarBtn  = document.getElementById('sidebar-toggle');
const themeBtn    = document.getElementById('theme-toggle');
const sidebar     = document.getElementById('sidebar');
const treeRoot    = document.getElementById('tree');
const helpModal   = document.getElementById('help-modal');
const helpCloseBtn = document.getElementById('help-close');
const downloadModal = document.getElementById('download-modal');
const downloadMessage = document.getElementById('download-message');
const downloadKeepWrap = document.getElementById('download-keep-wrap');
const downloadKeepCheckbox = document.getElementById('download-keep-structure');
const downloadCancelBtn = document.getElementById('download-cancel');
const downloadConfirmBtn = document.getElementById('download-confirm');
const fullPageEl      = document.getElementById('fullpage');
const fullPageImg     = document.getElementById('fullpage-img');
const fullPageName    = document.getElementById('fullpage-name');
const fullPageDateTime = document.getElementById('fullpage-datetime');
const fullPageExif    = document.getElementById('fullpage-exif');
const fullPageRating  = document.getElementById('fullpage-rating');
const fullPageAverage = document.getElementById('fullpage-average');
const fullPageCounter = document.getElementById('fullpage-counter');
const fullPageInfo    = document.getElementById('fullpage-info');

const SORT_SEQUENCE = ['name-asc', 'name-desc', 'datetime-asc', 'datetime-desc', 'rating-asc', 'rating-desc'];
const SECONDARY_SORT_SEQUENCE = [...SORT_SEQUENCE];

const debouncedGroupNameRender = debounce(() => {
  renderGrid();
}, 220);

grid.addEventListener('click', (event) => {
  if (handleGridTap(event)) return;
  const ratingChip = event.target.closest('.cell-info-chip.rating');
  if (ratingChip && grid.contains(ratingChip)) {
    event.stopPropagation();
    const ratingCell = ratingChip.closest('.cell');
    const ratingIndex = Number.parseInt(ratingCell?.dataset.index || '', 10);
    if (Number.isInteger(ratingIndex) && ratingIndex >= 0) {
      openRatingSelector(ratingChip, ratingIndex);
    }
    return;
  }

  const cell = event.target.closest('.cell');
  if (!cell || !grid.contains(cell)) return;

  const index = Number.parseInt(cell.dataset.index || '', 10);
  if (!Number.isInteger(index) || index < 0) return;
  handleCellSelection(index, event);
});

statsBar?.addEventListener('click', (event) => {
  const segment = event.target.closest('.stats-segment');
  if (!segment || !statsBar.contains(segment)) return;

  const selectedRating = segment.dataset.rating;
  selectedIndexes = new Set(
    imageList.reduce((indexes, item, index) => {
      const rating = String(item.rating || '').trim();
      if ((selectedRating === 'unrated' && !['1', '2', '3', '4', '5'].includes(rating)) || rating === selectedRating) {
        indexes.push(index);
      }
      return indexes;
    }, [])
  );
  activeIndex = selectedIndexes.size > 0 ? Math.min(...selectedIndexes) : -1;
  anchorIndex = activeIndex;
  setKeyboardTarget('grid');
  updateSelectionStyles();
});

function updateSortButton() {
  const labelByMode = {
    'name-asc': 'Sort: Name ↑',
    'name-desc': 'Sort: Name ↓',
    'datetime-asc': 'Sort: Date ↑',
    'datetime-desc': 'Sort: Date ↓',
    'rating-asc': 'Sort: Rating ↑',
    'rating-desc': 'Sort: Rating ↓',
  };
  sortBtn.textContent = labelByMode[sortMode] || 'Sort: Name ↑';
}

function updateSecondarySortButton() {
  const labelByMode = {
    'name-asc': 'Then: Name ↑',
    'name-desc': 'Then: Name ↓',
    'datetime-asc': 'Then: Date ↑',
    'datetime-desc': 'Then: Date ↓',
    'rating-asc': 'Then: Rating ↑',
    'rating-desc': 'Then: Rating ↓',
  };
  sort2Btn.textContent = labelByMode[secondarySortMode] || 'Then: Name ↑';
}

function getDateTimeValue(item) {
  // Cached on the item: the comparator runs O(n log n) times and Date.parse is slow.
  if (item._ts === undefined) {
    const ts = item.date && item.time ? Date.parse(`${item.date}T${item.time}:00`) : -1;
    item._ts = Number.isNaN(ts) ? -1 : ts;
  }
  return item._ts;
}

function getRatingValue(item) {
  const n = Number(item.rating);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 0;
}

const nameCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

function compareByName(a, b) {
  return nameCollator.compare(a.name, b.name);
}

function compareBySortMode(a, b, mode) {
  if (mode === 'name-desc') {
    return compareByName(b, a);
  }

  if (mode === 'datetime-asc') {
    const delta = getDateTimeValue(a) - getDateTimeValue(b);
    if (delta !== 0) return delta;
    return compareByName(a, b);
  }

  if (mode === 'datetime-desc') {
    const delta = getDateTimeValue(b) - getDateTimeValue(a);
    if (delta !== 0) return delta;
    return compareByName(a, b);
  }

  if (mode === 'rating-asc') {
    const delta = getRatingValue(a) - getRatingValue(b);
    if (delta !== 0) return delta;
    return compareByName(a, b);
  }

  if (mode === 'rating-desc') {
    const delta = getRatingValue(b) - getRatingValue(a);
    if (delta !== 0) return delta;
    return compareByName(a, b);
  }

  return compareByName(a, b);
}

function applyCurrentSort() {
  if (searchQuery) return;   // search results stay in relevance order
  imageList.sort((a, b) => {
    const primary = compareBySortMode(a, b, sortMode);
    if (primary !== 0) return primary;

    const secondary = compareBySortMode(a, b, secondarySortMode);
    if (secondary !== 0) return secondary;

    return compareByName(a, b);
  });
}

function remapSelectionByPaths(selectedPaths, activePath, anchorPath) {
  selectedIndexes.clear();
  imageList.forEach((item, index) => {
    if (selectedPaths.has(item.path)) {
      selectedIndexes.add(index);
    }
  });

  activeIndex = imageList.findIndex((item) => item.path === activePath);
  anchorIndex = imageList.findIndex((item) => item.path === anchorPath);

  if (selectedIndexes.size === 0 && imageList.length > 0 && !isTouchUi()) {
    selectedIndexes.add(0);
    activeIndex = 0;
    anchorIndex = 0;
  }
}

function cycleSortMode() {
  const selectedPaths = new Set(getSelectedPaths());
  const activePath = activeIndex >= 0 && activeIndex < imageList.length ? imageList[activeIndex].path : '';
  const anchorPath = anchorIndex >= 0 && anchorIndex < imageList.length ? imageList[anchorIndex].path : '';

  const idx = SORT_SEQUENCE.indexOf(sortMode);
  sortMode = idx === -1 ? SORT_SEQUENCE[0] : SORT_SEQUENCE[(idx + 1) % SORT_SEQUENCE.length];
  updateSortButton();
  updateGroupingOptionControls();

  applyCurrentSort();
  remapSelectionByPaths(selectedPaths, activePath, anchorPath);
  renderGrid();
  if (activeIndex !== -1) keepCellVisible(activeIndex);
}

function cycleSecondarySortMode() {
  const selectedPaths = new Set(getSelectedPaths());
  const activePath = activeIndex >= 0 && activeIndex < imageList.length ? imageList[activeIndex].path : '';
  const anchorPath = anchorIndex >= 0 && anchorIndex < imageList.length ? imageList[anchorIndex].path : '';

  const idx = SECONDARY_SORT_SEQUENCE.indexOf(secondarySortMode);
  secondarySortMode = idx === -1
    ? SECONDARY_SORT_SEQUENCE[0]
    : SECONDARY_SORT_SEQUENCE[(idx + 1) % SECONDARY_SORT_SEQUENCE.length];
  updateSecondarySortButton();

  applyCurrentSort();
  remapSelectionByPaths(selectedPaths, activePath, anchorPath);
  renderGrid();
  if (activeIndex !== -1) keepCellVisible(activeIndex);
}

function setInfoOverlayVisible(visible) {
  infoOverlayVisible = Boolean(visible);
  grid.dataset.showInfo = infoOverlayVisible ? 'true' : 'false';
  infoBtn.textContent = infoOverlayVisible ? 'Info: On' : 'Info: Off';
  applyFullPageOverlayVisibility();
}

function initInfoOverlay() {
  const saved = prefGet('showInfoOverlay');
  setInfoOverlayVisible(saved === 'true');
}

function setRatingsOverlayVisible(visible) {
  ratingsOverlayVisible = Boolean(visible);
  grid.dataset.showRatings = ratingsOverlayVisible ? 'true' : 'false';
  ratingBtn.textContent = ratingsOverlayVisible ? 'Ratings: On' : 'Ratings: Off';
  applyFullPageOverlayVisibility();
}

function setAverageVisible(visible) {
  averageVisible = Boolean(visible);
  const shown = averageVisible && profiles.length > 1;
  grid.dataset.showAverage = shown ? 'true' : 'false';
  fullPageAverage.style.display = shown ? '' : 'none';
  averageBtn.textContent = averageVisible ? 'Average: On' : 'Average: Off';
}

function toggleAverage() {
  setAverageVisible(!averageVisible);
  prefSet('showAverage', averageVisible ? 'true' : 'false');
  if (averageVisible && !ratingsOverlayVisible) {   // the average is part of the ratings overlay
    setRatingsOverlayVisible(true);
    prefSet('showRatingsOverlay', 'true');
  }
}

function setExifOverlayVisible(visible) {
  exifOverlayVisible = Boolean(visible);
  grid.dataset.showExif = exifOverlayVisible ? 'true' : 'false';
  applyFullPageOverlayVisibility();
}

function setGroupSeparatorsVisible(visible) {
  groupSeparatorsVisible = Boolean(visible);
  if (groupBtn) {
    groupBtn.textContent = groupSeparatorsVisible ? 'Groups: On' : 'Groups: Off';
  }
}

function setIncludeSubdirectories(visible) {
  includeSubdirectories = Boolean(visible);
  directoryScopeBtn.textContent = includeSubdirectories
    ? 'Scope: Subdirectories'
    : 'Scope: Current folder';
  directoryScopeBtn.setAttribute('aria-pressed', String(includeSubdirectories));
}

function toggleDirectoryScope() {
  setIncludeSubdirectories(!includeSubdirectories);
  prefSet('includeSubdirectories', includeSubdirectories ? 'true' : 'false');
  loadImages(currentDir);
}

function initGroupSeparators() {
  const saved = prefGet('showGroupSeparators');
  setGroupSeparatorsVisible(saved !== 'false');
}

function getPrimarySortKind(mode) {
  if (mode.startsWith('name-')) return 'name';
  if (mode.startsWith('datetime-')) return 'datetime';
  if (mode.startsWith('rating-')) return 'rating';
  return 'name';
}

function sortModeUsesRating(mode) {
  return typeof mode === 'string' && mode.startsWith('rating-');
}

function setDateGroupingInterval(interval) {
  const allowed = new Set(['year', 'month', 'day', 'hour']);
  dateGroupingInterval = allowed.has(interval) ? interval : 'day';
  if (groupDateIntervalSelect) {
    groupDateIntervalSelect.value = dateGroupingInterval;
  }
}

function setNameGroupingPrefixLength(length) {
  const n = Number.parseInt(length, 10);
  const safe = Number.isInteger(n) ? Math.max(1, Math.min(20, n)) : 1;
  nameGroupingPrefixLength = safe;
  if (groupNamePrefixInput) {
    groupNamePrefixInput.value = String(nameGroupingPrefixLength);
  }
}

function updateGroupingOptionControls() {
  const primaryKind = getPrimarySortKind(sortMode);
  if (groupDateWrap) {
    groupDateWrap.style.display = primaryKind === 'datetime' ? '' : 'none';
  }
  if (groupNameWrap) {
    groupNameWrap.style.display = primaryKind === 'name' ? '' : 'none';
  }
}

function initGroupingOptions() {
  setDateGroupingInterval(prefGet('dateGroupingInterval') || 'day');
  setNameGroupingPrefixLength(prefGet('nameGroupingPrefixLength') || '1');
  updateGroupingOptionControls();
}

function applyFullPageOverlayVisibility() {
  const top = fullPageInfo?.querySelector('.cell-info-top');
  const bottom = fullPageInfo?.querySelector('.cell-info-bottom');
  if (top) top.style.display = infoOverlayVisible ? '' : 'none';
  if (bottom) bottom.style.display = ratingsOverlayVisible ? '' : 'none';
  if (fullPageExif) fullPageExif.style.display = exifOverlayVisible ? '' : 'none';
  fullPageCounter.classList.toggle('hidden', !fullPageCounterVisible);
}

function initRatingsOverlay() {
  const saved = prefGet('showRatingsOverlay');
  setRatingsOverlayVisible(saved === 'true');
}

function initExifOverlay() {
  const saved = prefGet('showExifOverlay');
  setExifOverlayVisible(saved !== 'false');
}

function setFitMode(mode) {
  fitMode = mode === 'fit' ? 'fit' : 'fill';
  fitBtn.textContent = fitMode === 'fill' ? 'View: Fill' : 'View: Fit';
  grid.dataset.fitMode = fitMode;
}

function initFitMode() {
  const savedMode = prefGet('fitMode');
  setFitMode(savedMode || 'fill');
}

const THEME_CYCLE = ['light', 'dark', 'system'];
const THEME_LABELS = { light: 'Theme: Light', dark: 'Theme: Dark', system: 'Theme: System' };
const systemDarkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
let themeSetting = 'system';

// The theme is kept in this browser, one per profile, so a phone and a computer can differ. The value in
// the profile's settings, written by older versions, is only the starting point on a device without its own.
const themeStorageKey = (profileId) => `photoCullTheme.${profileId}`;

// themeSetting is the user's choice (light/dark/system); body[data-theme] is the resolved light/dark.
function applyTheme(setting) {
  themeSetting = THEME_CYCLE.includes(setting) ? setting : 'system';
  const resolved = themeSetting === 'system'
    ? (systemDarkQuery && systemDarkQuery.matches ? 'dark' : 'light')
    : themeSetting;
  document.body.dataset.theme = resolved;
  themeBtn.textContent = THEME_LABELS[themeSetting];
  // Title bar of the installed app, status bar on phones.
  document.querySelector('meta[name="theme-color"]').content =
    getComputedStyle(document.body).getPropertyValue('--bg-header').trim();
}

function cycleTheme() {
  applyTheme(THEME_CYCLE[(THEME_CYCLE.indexOf(themeSetting) + 1) % THEME_CYCLE.length]);
  if (currentProfile) window.localStorage.setItem(themeStorageKey(currentProfile.id), themeSetting);
}

function initTheme() {
  const saved = currentProfile && window.localStorage.getItem(themeStorageKey(currentProfile.id));
  applyTheme(saved || prefGet('theme') || 'system');
  if (systemDarkQuery) systemDarkQuery.addEventListener('change', () => applyTheme(themeSetting));
}

function setHelpVisible(visible) {
  helpModal.classList.toggle('hidden', !visible);
}

function toggleHelp() {
  setHelpVisible(helpModal.classList.contains('hidden'));
}

/* ── Thumbnail loading ──────────────────────────────────────── */
// Thumbnails are plain <img> loads (browser cache, HTTP revalidation and decoding all come for free).
// Only cells near the viewport load; a load still in flight when its cell scrolls away is cancelled,
// so a fast scroll doesn't queue up hundreds of requests for images nobody sees.
function startThumbLoad(img) {
  const state = img.dataset.state;
  if (state === 'loading' || state === 'done') return;
  img.dataset.state = 'loading';
  img.onload = () => {
    img.dataset.state = 'done';
    img.classList.remove('lazy');
    imgObserver.unobserve(img);
  };
  img.onerror = () => {
    img.dataset.state = 'error';
    img.classList.remove('lazy');
    imgObserver.unobserve(img);
  };
  img.src = img.dataset.src;
}

function cancelThumbLoad(img) {
  if (img.dataset.state !== 'loading') return;
  img.onload = null;
  img.onerror = null;
  img.removeAttribute('src');
  delete img.dataset.state;
}

const imgObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (entry.isIntersecting) startThumbLoad(entry.target);
    else cancelThumbLoad(entry.target);
  }
}, { root: gallery, rootMargin: '400px' });

/* ── Grid ───────────────────────────────────────────────────── */
function setColumns(n) {
  cols = Math.max(1, Math.min(20, n));
  colsInput.value = cols;
  grid.style.setProperty('--cols', cols);
  relayoutGrid();
}

function markPhotoStatsDirty() {
  photoStatsDirty = true;
}

let lastStatsScale = 1;
let statsBarResizeTimer = null;

function fitStatsBarToWidth() {
  if (!statsBar || !statsBarWrap) return;

  // Clear any pending timer and debounce to avoid excessive calculations
  if (statsBarResizeTimer) clearTimeout(statsBarResizeTimer);
  
  statsBarResizeTimer = setTimeout(() => {
    requestAnimationFrame(() => {
      statsBar.style.transform = 'none';
      const available = statsBarWrap.clientWidth;
      const needed = statsBar.offsetWidth;
      if (available <= 0 || needed <= 0) return;

      const scale = Math.min(1, available / needed);
      // Only update if scale has changed significantly (avoid redundant updates)
      if (Math.abs(scale - lastStatsScale) > 0.01) {
        lastStatsScale = scale;
        if (scale < 0.999) {
          statsBar.style.transform = `scaleX(${scale})`;
        } else {
          statsBar.style.transform = 'none';
        }
      }
    });
  }, 50);
}

function updatePhotoStats() {
  if (!photoStats) return;
  if (!photoStatsDirty) return;

  const counts = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0, unrated: 0 };
  for (const item of imageList) {
    const rating = String(item.rating || '').trim();
    if (rating >= '1' && rating <= '5') {
      counts[rating] += 1;
    } else {
      counts.unrated += 1;
    }
  }

  if (statsTotal) statsTotal.textContent = `Total: ${imageList.length}`;

  if (!statsBar) return;
  statsBar.innerHTML = '';

  if (imageList.length === 0) return;

  const segments = [
    { key: 'unrated', label: '∅', className: 'unrated' },
    { key: '1', label: '⭐', className: 'r1' },
    { key: '2', label: '⭐⭐', className: 'r2' },
    { key: '3', label: '⭐⭐⭐', className: 'r3' },
    { key: '4', label: '⭐⭐⭐⭐', className: 'r4' },
    { key: '5', label: '⭐⭐⭐⭐⭐', className: 'r5' },
  ];

  for (const segment of segments) {
    const value = counts[segment.key];
    if (!value) continue;

    const part = document.createElement('span');
    part.className = `stats-segment ${segment.className}`;
    part.dataset.rating = segment.key;
    part.tabIndex = 0;
    part.setAttribute('role', 'button');
    const proportionalWidth = (value / imageList.length) * 100;
    const minChars = `${segment.label} ${value}`.length*2 + 1;
    part.style.flexGrow = String(value);
    part.style.flexShrink = '0';
    part.style.flexBasis = '0';
    part.style.minWidth = `${minChars}ch`;
    part.title = `${segment.label}: ${value}`;
    part.textContent = `${segment.label} ${value}`;
    statsBar.appendChild(part);
  }

  fitStatsBarToWidth();
  window.requestAnimationFrame(fitStatsBarToWidth);
  photoStatsDirty = false;
}

function setGridLoading(isLoading, label = 'Loading images...') {
  grid.dataset.loading = isLoading ? 'true' : 'false';
  if (isLoading) {
    grid.dataset.loadingLabel = label;
    return;
  }
  delete grid.dataset.loadingLabel;
}

function setGridLoadingLabel(label) {
  if (grid.dataset.loading !== 'true') {
    return;
  }
  grid.dataset.loadingLabel = label || 'Loading images...';
}

function createImageLoadId() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    return window.crypto.randomUUID();
  }
  return `load-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function formatImageLoadProgress(progress) {
  if (!progress || typeof progress !== 'object') {
    return 'Loading images...';
  }
  const phase = String(progress.phase || 'Loading images').trim();
  const processed = Number(progress.processed) || 0;
  const total = Number(progress.total) || 0;
  if (total > 0) {
    const percent = Math.min(100, Math.round((processed / total) * 100));
    return `${phase} (${processed}/${total}, ${percent}%)`;
  }
  return phase || 'Loading images...';
}

function stopImageLoadProgressPolling() {
  if (imageLoadProgressTimer !== null) {
    window.clearTimeout(imageLoadProgressTimer);
    imageLoadProgressTimer = null;
  }
}

function nextAnimationFrame() {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

async function pollImageLoadProgress(loadId, requestId) {
  if (requestId !== imageLoadRequestId || grid.dataset.loading !== 'true') {
    return;
  }

  try {
    const res = await apiFetch(`/api/load_progress?load_id=${encodeURIComponent(loadId)}`);
    if (res.ok && requestId === imageLoadRequestId) {
      const progress = await res.json();
      setGridLoadingLabel(formatImageLoadProgress(progress));
    }
  } catch (error) {
    if (requestId === imageLoadRequestId) {
      setGridLoadingLabel('Loading images...');
    }
  }

  if (requestId !== imageLoadRequestId || grid.dataset.loading !== 'true') {
    return;
  }

  imageLoadProgressTimer = window.setTimeout(() => {
    pollImageLoadProgress(loadId, requestId);
  }, 250);
}

function renderTagChips(container, tagNames, people) {
  container.textContent = '';
  for (const name of people || []) {
    const chip = document.createElement('span');
    chip.className = 'person-chip';
    chip.textContent = `\u{1F464} ${name}`;
    container.appendChild(chip);
  }
  for (const name of tagNames || []) {
    const def = tagDefs.find((t) => t.name === name);
    const chip = document.createElement('span');
    chip.className = 'tag-chip';
    chip.textContent = name;
    chip.style.setProperty('--tag-color', def ? def.color : '#888888');
    container.appendChild(chip);
  }
}

function buildCell(item, index) {
  const cell = document.createElement('div');
  cell.className = 'cell';
  cell.dataset.index = String(index);
  if (selectedIndexes.has(index)) cell.classList.add('selected');
  if (index === activeIndex) cell.classList.add('active');

  const img = document.createElement('img');
  img.dataset.src = `/thumb?path=${encodeURIComponent(item.path)}&v=${item.mtime || 0}`;
  img.decoding = 'async';
  img.dataset.path = item.path;
  img.alt = item.name;
  img.classList.add('lazy');

  const info = document.createElement('div');
  info.className = 'cell-info';

  const top = document.createElement('div');
  top.className = 'cell-info-top';

  const name = document.createElement('span');
  name.className = 'cell-info-chip name';
  name.textContent = item.name;

  const datetime = document.createElement('span');
  datetime.className = 'cell-info-chip datetime';
  datetime.textContent = item.date && item.time ? `${item.date} ${item.time}` : item.date || item.time || '';

  const exif = document.createElement('span');
  exif.className = 'cell-info-chip exif';
  exif.textContent = item.exif || 'no exif info';

  const meta = document.createElement('span');
  meta.className = 'cell-info-meta';
  meta.appendChild(datetime);
  meta.appendChild(exif);

  top.appendChild(name);
  top.appendChild(meta);

  const bottom = document.createElement('div');
  bottom.className = 'cell-info-bottom';

  const stars = document.createElement('span');
  stars.className = 'cell-info-chip rating';
  stars.textContent = ratingToStars(item.rating);
  stars.style.cursor = 'pointer';

  const tagBox = document.createElement('span');
  tagBox.className = 'cell-tags';
  renderTagChips(tagBox, item.tags, item.people);

  const average = document.createElement('span');
  average.className = 'cell-info-chip average';
  renderAverage(average, item);

  bottom.appendChild(stars);
  bottom.appendChild(average);
  bottom.appendChild(tagBox);
  info.appendChild(top);
  info.appendChild(bottom);

  cell.appendChild(img);
  cell.appendChild(info);
  imgObserver.observe(img);
  return cell;
}

/* ── Virtualized grid ───────────────────────────────────────────
   Only the rows near the viewport exist in the DOM. A layout pass computes, for every row, its
   offset and height (cells are square; group separators are full-width rows that break the flow),
   and padding on #grid stands in for the rows that are not rendered, so the scroll bar and the
   existing CSS (grid columns, aspect-ratio cells, separators) keep working unchanged. */
const GRID_GAP = 4;                 // keep in sync with #grid { gap } in app.css
const GRID_OVERSCAN = 1;            // viewports rendered above and below the visible area
const GRID_KEEP = 2.5;              // viewports kept before rows are dropped (hysteresis)

let gridLayout = { rows: [], rowOfIndex: new Int32Array(0), total: 0, width: 0 };
let renderedRows = { first: 0, last: -1, els: new Map() };   // row number -> [elements]
const cellEls = new Map();          // image index -> .cell element (rendered cells only)
let separatorHeight = 0;
let gridScrollQueued = false;

function measureSeparatorHeight() {
  const probe = document.createElement('div');
  probe.className = 'rating-group-separator';
  probe.style.visibility = 'hidden';
  const label = document.createElement('span');
  label.className = 'rating-group-label';
  label.textContent = 'Probe';
  probe.appendChild(label);
  grid.appendChild(probe);
  const style = window.getComputedStyle(probe);
  const height = probe.getBoundingClientRect().height + parseFloat(style.marginTop || '0') + parseFloat(style.marginBottom || '0');
  probe.remove();
  return height > 0 ? height : 26;
}

function computeGridLayout() {
  const n = imageList.length;
  const width = grid.clientWidth || Math.max(0, gallery.clientWidth - 16);
  // Whole-pixel columns make every row height exactly predictable (fractional widths get rounded
  // differently by the browser, which would make rendered rows drift from the computed offsets).
  const cellSize = Math.max(1, Math.floor((width - GRID_GAP * (cols - 1)) / cols));
  grid.style.gridTemplateColumns = `repeat(${cols}, ${cellSize}px)`;
  grid.style.justifyContent = 'space-between';
  const rows = [];
  const rowOfIndex = new Int32Array(n);
  const primarySortKind = getPrimarySortKind(sortMode);
  const showGroups = groupSeparatorsVisible && !searchQuery;
  if (showGroups && separatorHeight === 0) separatorHeight = measureSeparatorHeight();

  let y = 0;
  let previousGroupKey = null;
  let current = null;
  for (let i = 0; i < n; i += 1) {
    if (showGroups) {
      const info = getGroupInfoForItem(imageList[i], primarySortKind);
      if (info.key !== previousGroupKey) {
        rows.push({ top: y, height: separatorHeight, label: info.label, start: i, count: 0 });
        y += separatorHeight + GRID_GAP;
        previousGroupKey = info.key;
        current = null;
      }
    }
    if (current === null || current.count === cols) {
      current = { top: y, height: cellSize, label: null, start: i, count: 0 };
      rows.push(current);
      y += cellSize + GRID_GAP;
    }
    current.count += 1;
    rowOfIndex[i] = rows.length - 1;
  }
  gridLayout = { rows, rowOfIndex, total: rows.length ? y - GRID_GAP : 0, width };
}

function gridTopInGallery() {
  return grid.getBoundingClientRect().top - gallery.getBoundingClientRect().top + gallery.scrollTop;
}

function rowAtOffset(offset) {
  const rows = gridLayout.rows;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rows[mid].top <= offset) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function buildSeparator(label) {
  const separator = document.createElement('div');
  separator.className = 'rating-group-separator';
  const span = document.createElement('span');
  span.className = 'rating-group-label';
  span.textContent = label;
  separator.appendChild(span);
  return separator;
}

function createRowElements(rowNumber) {
  const row = gridLayout.rows[rowNumber];
  if (row.label !== null) return [buildSeparator(row.label)];
  const els = [];
  for (let i = row.start; i < row.start + row.count; i += 1) {
    const cell = buildCell(imageList[i], i);
    cellEls.set(i, cell);
    els.push(cell);
  }
  return els;
}

function removeRenderedRow(rowNumber) {
  const els = renderedRows.els.get(rowNumber);
  if (!els) return;
  const row = gridLayout.rows[rowNumber];
  els.forEach((el) => {
    const img = el.querySelector && el.querySelector('img');
    if (img) {
      imgObserver.unobserve(img);
      cancelThumbLoad(img);
    }
    el.remove();
  });
  if (row && row.label === null) {
    for (let i = row.start; i < row.start + row.count; i += 1) cellEls.delete(i);
  }
  renderedRows.els.delete(rowNumber);
}

function clearRenderedGrid() {
  imgObserver.disconnect();
  grid.textContent = '';
  cellEls.clear();
  renderedRows = { first: 0, last: -1, els: new Map() };
  grid.style.paddingTop = '';
  grid.style.paddingBottom = '';
}

function applyGridPadding() {
  const rows = gridLayout.rows;
  if (renderedRows.last < renderedRows.first) return;
  const first = rows[renderedRows.first];
  const last = rows[renderedRows.last];
  grid.style.paddingTop = `${first.top}px`;
  grid.style.paddingBottom = `${Math.max(0, gridLayout.total - (last.top + last.height))}px`;
}

/** Make the DOM hold the rows around the viewport. `force` rebuilds the window from scratch. */
function updateGridWindow(force = false) {
  const rows = gridLayout.rows;
  if (rows.length === 0) return;
  const viewHeight = gallery.clientHeight;
  const viewTop = gallery.scrollTop - gridTopInGallery();
  const viewBottom = viewTop + viewHeight;
  const needFirst = rowAtOffset(viewTop - GRID_OVERSCAN * viewHeight);
  const needLast = rowAtOffset(viewBottom + GRID_OVERSCAN * viewHeight);

  const empty = renderedRows.last < renderedRows.first;
  if (force || empty || renderedRows.last < needFirst || renderedRows.first > needLast) {
    clearRenderedGrid();
    const frag = document.createDocumentFragment();
    for (let r = needFirst; r <= needLast; r += 1) {
      const els = createRowElements(r);
      renderedRows.els.set(r, els);
      els.forEach((el) => frag.appendChild(el));
    }
    grid.appendChild(frag);
    renderedRows.first = needFirst;
    renderedRows.last = needLast;
    applyGridPadding();
    return;
  }

  let changed = false;
  if (needFirst < renderedRows.first) {
    const frag = document.createDocumentFragment();
    for (let r = needFirst; r < renderedRows.first; r += 1) {
      const els = createRowElements(r);
      renderedRows.els.set(r, els);
      els.forEach((el) => frag.appendChild(el));
    }
    grid.insertBefore(frag, grid.firstChild);
    renderedRows.first = needFirst;
    changed = true;
  }
  if (needLast > renderedRows.last) {
    const frag = document.createDocumentFragment();
    for (let r = renderedRows.last + 1; r <= needLast; r += 1) {
      const els = createRowElements(r);
      renderedRows.els.set(r, els);
      els.forEach((el) => frag.appendChild(el));
    }
    grid.appendChild(frag);
    renderedRows.last = needLast;
    changed = true;
  }

  const keepFirst = rowAtOffset(viewTop - GRID_KEEP * viewHeight);
  const keepLast = rowAtOffset(viewBottom + GRID_KEEP * viewHeight);
  while (renderedRows.first < keepFirst) {
    removeRenderedRow(renderedRows.first);
    renderedRows.first += 1;
    changed = true;
  }
  while (renderedRows.last > keepLast) {
    removeRenderedRow(renderedRows.last);
    renderedRows.last -= 1;
    changed = true;
  }
  if (changed) applyGridPadding();
}

function scheduleGridWindowUpdate() {
  if (gridScrollQueued) return;
  gridScrollQueued = true;
  window.requestAnimationFrame(() => {
    gridScrollQueued = false;
    updateGridWindow();
  });
}

/** Recompute row geometry (columns or width changed) while keeping the same photo at the top. */
function relayoutGrid() {
  if (imageList.length === 0 || gridLayout.rows.length === 0) return;
  const oldRows = gridLayout.rows;
  const anchorRow = oldRows[rowAtOffset(gallery.scrollTop - gridTopInGallery())];
  const anchorIndex = anchorRow ? anchorRow.start : 0;
  computeGridLayout();
  clearRenderedGrid();
  // Give the grid its full height first, otherwise the browser clamps the scroll position.
  grid.style.paddingBottom = `${gridLayout.total}px`;
  const row = gridLayout.rows[gridLayout.rowOfIndex[anchorIndex]];
  if (row) gallery.scrollTop = gridTopInGallery() + row.top;
  updateGridWindow();
}

function renderGrid() {
  clearRenderedGrid();
  syncMobileUi();
  grid.style.setProperty('--cols', cols);
  grid.dataset.fitMode = fitMode;
  updatePhotoStats();
  setInfoOverlayVisible(infoOverlayVisible);
  setRatingsOverlayVisible(ratingsOverlayVisible);

  if (imageList.length === 0) {
    gridLayout = { rows: [], rowOfIndex: new Int32Array(0), total: 0, width: 0 };
    if (grid.dataset.loading === 'true') return;
    const msg = document.createElement('p');
    msg.id = 'empty-msg';
    msg.textContent = 'No images in this folder.';
    grid.appendChild(msg);
    return;
  }

  computeGridLayout();
  updateGridWindow(true);
}

gallery.addEventListener('scroll', scheduleGridWindowUpdate, { passive: true });

/** Average over every profile that rated the photo, including the current one: "Ø 3.7 (3)". */
function renderAverage(el, item) {
  const [othersSum, othersCount] = item.others || [0, 0];
  const own = getRatingValue(item);
  const count = othersCount + (own ? 1 : 0);
  el.textContent = count ? `Ø ${((othersSum + own) / count).toFixed(1)} (${count})` : '';
  el.title = count ? `Average rating of ${count} profile${count > 1 ? 's' : ''}` : '';
}

function ratingToStars(rating) {
  const n = Number(rating);
  if (!Number.isInteger(n) || n < 1 || n > 5) return '🤔';
  return `${'⭐'.repeat(n)}`;
}

function ratingGroupLabelFromValue(value) {
  if (value >= 1 && value <= 5) {
    return `Rating ${'⭐'.repeat(value)}`;
  }
  return 'Rating Unrated';
}

function datetimeGroupInfoFromItem(item) {
  const date = String(item.date || '').trim();
  const time = String(item.time || '').trim();
  const dateMatch = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const hourMatch = time.match(/^(\d{2})/);

  if (!dateMatch) {
    return { key: `datetime-unknown-${dateGroupingInterval}`, label: 'Date Unknown' };
  }

  const year = dateMatch[1];
  const month = dateMatch[2];
  const day = dateMatch[3];

  if (dateGroupingInterval === 'year') {
    return { key: `datetime-year-${year}`, label: `Date ${year}` };
  }

  if (dateGroupingInterval === 'month') {
    return { key: `datetime-month-${year}-${month}`, label: `Date ${year}-${month}` };
  }

  if (dateGroupingInterval === 'hour') {
    if (!hourMatch) {
      return { key: `datetime-hour-${year}-${month}-${day}-unknown`, label: `Date ${year}-${month}-${day} (hour unknown)` };
    }
    const hour = hourMatch[1];
    return {
      key: `datetime-hour-${year}-${month}-${day}-${hour}`,
      label: `Date ${year}-${month}-${day} ${hour}:00`,
    };
  }

  return { key: `datetime-day-${year}-${month}-${day}`, label: `Date ${year}-${month}-${day}` };
}

function nameGroupInfoFromItem(item) {
  const rawName = String(item.name || '').trim();
  if (!rawName) {
    return { key: 'name-empty', label: 'Name (empty)' };
  }

  const prefix = rawName.slice(0, nameGroupingPrefixLength);
  return {
    key: `name-${prefix.toLocaleLowerCase()}`,
    label: `Name ${prefix}`,
  };
}

function getGroupInfoForItem(item, primarySortKind) {
  if (primarySortKind === 'rating') {
    const rating = getRatingValue(item);
    return {
      key: `rating-${rating}`,
      label: ratingGroupLabelFromValue(rating),
    };
  }

  if (primarySortKind === 'datetime') {
    return datetimeGroupInfoFromItem(item);
  }

  return nameGroupInfoFromItem(item);
}

function getSelectedPaths() {
  return Array.from(selectedIndexes)
    .filter((index) => index >= 0 && index < imageList.length)
    .map((index) => imageList[index].path);
}

function parseDownloadFilename(contentDisposition, fallback) {
  if (!contentDisposition) return fallback;

  const utf8Match = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match && utf8Match[1]) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch {
      // Ignore malformed encoding and continue with fallback parsing.
    }
  }

  const quotedMatch = contentDisposition.match(/filename="([^"]+)"/i);
  if (quotedMatch && quotedMatch[1]) return quotedMatch[1];

  const plainMatch = contentDisposition.match(/filename=([^;]+)/i);
  if (plainMatch && plainMatch[1]) return plainMatch[1].trim();

  return fallback;
}

async function downloadSelection(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return;

  const fallbackName = paths.length === 1
    ? imageList.find((item) => item.path === paths[0])?.name || 'photo'
    : (currentDir && currentDir !== '/'
      ? `files_${currentDir.replace(/^\/+|\/+$/g, '').replace(/[\\/]+/g, '_')}.zip`
      : 'files.zip');

  downloadConfirmBtn.disabled = true;
  downloadConfirmBtn.textContent = 'Downloading...';
  downloadBtn.disabled = true;

  try {
    const res = await apiFetch('/api/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paths,
        dir: currentDir,
        keepStructure: paths.length > 1 ? Boolean(downloadKeepCheckbox?.checked) : true,
      }),
    });
    if (!res.ok) throw new Error(res.statusText || 'Download failed');

    const blob = await res.blob();
    const name = parseDownloadFilename(res.headers.get('Content-Disposition'), fallbackName);
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (error) {
    console.error('Failed to download selection:', error);
  } finally {
    downloadConfirmBtn.disabled = false;
    downloadConfirmBtn.textContent = 'Download';
    downloadBtn.disabled = false;
  }
}

function setDownloadConfirmVisible(visible) {
  downloadModal.classList.toggle('hidden', !visible);
  if (visible) {
    downloadConfirmBtn.focus();
  }
}

function openDownloadConfirm() {
  const paths = getSelectedPaths();
  if (paths.length === 0) return;

  if (paths.length === 1) {
    const item = imageList.find((img) => img.path === paths[0]);
    const label = item?.name || 'this image';
    downloadMessage.textContent = `Download "${label}"?`;
    if (downloadKeepWrap) downloadKeepWrap.classList.add('hidden');
  } else {
    downloadMessage.textContent = `Download ${paths.length} selected images as ZIP?`;
    if (downloadKeepWrap) downloadKeepWrap.classList.remove('hidden');
    if (downloadKeepCheckbox) downloadKeepCheckbox.checked = true;
  }

  setDownloadConfirmVisible(true);
}

function closeDownloadConfirm() {
  setDownloadConfirmVisible(false);
}

async function confirmDownloadFromModal() {
  const paths = getSelectedPaths();
  closeDownloadConfirm();
  await downloadSelection(paths);
}

async function setRatingForSelection(rating) {
  const paths = getSelectedPaths();
  if (paths.length === 0) return;

  try {
    const res = await apiFetch('/api/rate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths, rating }),
    });
    if (!res.ok) throw new Error(res.statusText);

    selectedIndexes.forEach((index) => {
      if (index >= 0 && index < imageList.length) {
        imageList[index].rating = rating;
      }
    });

    markPhotoStatsDirty();
    updatePhotoStats();

    cellEls.forEach((cell, index) => {
      if (!selectedIndexes.has(index) || index >= imageList.length) return;
      const ratingNode = cell.querySelector('.cell-info-chip.rating');
      if (ratingNode) ratingNode.textContent = ratingToStars(imageList[index].rating);
      const averageNode = cell.querySelector('.cell-info-chip.average');
      if (averageNode) renderAverage(averageNode, imageList[index]);
    });
    updateStaleBadge();
  } catch (error) {
    console.error('Failed to set rating:', error);
  }
}

/* ── Rating selector popup ──────────────────────────────────── */
function closeRatingSelector() {
  if (ratingSelector && ratingSelector.parentElement) {
    ratingSelector.remove();
  }
  if (ratingSelectorBackdrop && ratingSelectorBackdrop.parentElement) {
    ratingSelectorBackdrop.remove();
  }
  ratingSelector = null;
  ratingSelectorBackdrop = null;
  ratingSelectorSourceElement = null;
}

function openRatingSelector(sourceElement, imageIndex) {
  closeRatingSelector();

  const ratingOptions = [
    { rating: '', label: '🤔 Unrated', key: 'unrated' },
    { rating: '1', label: '⭐ 1 star', key: 'r1' },
    { rating: '2', label: '⭐⭐ 2 stars', key: 'r2' },
    { rating: '3', label: '⭐⭐⭐ 3 stars', key: 'r3' },
    { rating: '4', label: '⭐⭐⭐⭐ 4 stars', key: 'r4' },
    { rating: '5', label: '⭐⭐⭐⭐⭐ 5 stars', key: 'r5' },
  ];

  ratingSelector = document.createElement('div');
  ratingSelector.className = 'rating-selector';

  ratingOptions.forEach((option) => {
    const optionEl = document.createElement('div');
    optionEl.className = 'rating-selector-option';
    optionEl.textContent = option.label;
    optionEl.addEventListener('click', (e) => {
      e.stopPropagation();
      setRatingForIndex(imageIndex, option.rating);
      closeRatingSelector();
    });
    ratingSelector.appendChild(optionEl);
  });

  ratingSelectorBackdrop = document.createElement('div');
  ratingSelectorBackdrop.className = 'rating-selector-backdrop';
  ratingSelectorBackdrop.addEventListener('click', closeRatingSelector);

  document.body.appendChild(ratingSelectorBackdrop);
  document.body.appendChild(ratingSelector);
  ratingSelectorSourceElement = sourceElement;

  // Position the selector with viewport awareness
  const rect = sourceElement.getBoundingClientRect();
  const selectorRect = ratingSelector.getBoundingClientRect();
  const viewportHeight = window.innerHeight;
  const viewportWidth = window.innerWidth;
  const gap = 4;
  const padding = 8;

  let top = rect.bottom + gap;
  let left = rect.left;

  // If popup would go off-screen bottom, position above instead
  if (top + selectorRect.height > viewportHeight - padding) {
    top = rect.top - selectorRect.height - gap;
  }

  // Keep top within viewport bounds
  if (top < padding) {
    top = padding;
  }

  // Center horizontally on the rating element, but keep within viewport
  left = rect.left + rect.width / 2 - selectorRect.width / 2;
  if (left < padding) {
    left = padding;
  }
  if (left + selectorRect.width > viewportWidth - padding) {
    left = viewportWidth - selectorRect.width - padding;
  }

  ratingSelector.style.left = `${left}px`;
  ratingSelector.style.top = `${top}px`;
}

async function setRatingForIndex(imageIndex, rating) {
  if (imageIndex < 0 || imageIndex >= imageList.length) return;

  const item = imageList[imageIndex];
  const paths = [item.path];

  try {
    const res = await apiFetch('/api/rate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths, rating }),
    });
    if (!res.ok) throw new Error(res.statusText);

    imageList[imageIndex].rating = rating;
    markPhotoStatsDirty();
    updatePhotoStats();

    const ratingNode = cellEls.get(imageIndex)?.querySelector('.cell-info-chip.rating');
    if (ratingNode) {
      ratingNode.textContent = ratingToStars(rating);
    }
    const averageNode = cellEls.get(imageIndex)?.querySelector('.cell-info-chip.average');
    if (averageNode) renderAverage(averageNode, item);

    if (fullPageIndex === imageIndex) {
      fullPageRating.textContent = ratingToStars(rating);
      renderAverage(fullPageAverage, item);
    }
    updateStaleBadge();
  } catch (error) {
    console.error('Failed to set rating for image:', error);
  }
}

function selectOnly(index) {
  selectedIndexes.clear();
  selectedIndexes.add(index);
}

function toggleOrAddSelection(index) {
  if (selectedIndexes.has(index)) {
    selectedIndexes.delete(index);
  } else {
    selectedIndexes.add(index);
  }
}

function addRangeSelection(fromIndex, toIndex) {
  const start = Math.min(fromIndex, toIndex);
  const end = Math.max(fromIndex, toIndex);
  for (let i = start; i <= end; i += 1) {
    selectedIndexes.add(i);
  }
}

function updateSelectionStyles() {
  // Only rendered cells exist; cells created later pick up their state in buildCell().
  cellEls.forEach((cell, index) => {
    cell.classList.toggle('selected', selectedIndexes.has(index));
    cell.classList.toggle('active', index === activeIndex);
  });
  syncMobileUi();
}

function handleCellSelection(index, event) {
  setKeyboardTarget('grid');
  const isCtrlLike = event.ctrlKey || event.metaKey;
  if (event.shiftKey && anchorIndex !== -1) {
    addRangeSelection(anchorIndex, index);
  } else if (isCtrlLike) {
    toggleOrAddSelection(index);
  } else {
    selectOnly(index);
  }

  activeIndex = index;
  anchorIndex = index;
  updateSelectionStyles();
}

function setDefaultSelection() {
  selectedIndexes.clear();
  if (imageList.length > 0) {
    if (!isTouchUi()) selectedIndexes.add(0);
    activeIndex = 0;
    anchorIndex = 0;
  } else {
    activeIndex = -1;
    anchorIndex = -1;
  }
}

function getArrowTargetIndex(key) {
  if (imageList.length === 0) return -1;
  const base = activeIndex >= 0 ? activeIndex : 0;

  switch (key) {
    case 'Home':
      return 0;
    case 'End':
      return imageList.length - 1;
    case 'ArrowLeft':
      return base > 0 ? base - 1 : -1;
    case 'ArrowRight':
      return base < imageList.length - 1 ? base + 1 : -1;
    case 'ArrowUp': {
      const target = base - cols;
      return target >= 0 ? target : -1;
    }
    case 'ArrowDown': {
      const target = base + cols;
      return target < imageList.length ? target : -1;
    }
    default:
      return -1;
  }
}

function keepCellVisible(index) {
  const { rows, rowOfIndex } = gridLayout;
  if (rows.length === 0 || index < 0 || index >= imageList.length) return;
  const rowNumber = rowOfIndex[index];
  const row = rows[rowNumber];
  // When revealing the first row of a group, bring its separator along.
  const topRowNumber = rowNumber > 0 && rows[rowNumber - 1].label !== null ? rowNumber - 1 : rowNumber;
  const top = gridTopInGallery() + row.top;
  const bottom = top + row.height;
  if (top - GRID_GAP < gallery.scrollTop) {
    gallery.scrollTop = topRowNumber === 0 ? 0 : Math.max(0, gridTopInGallery() + rows[topRowNumber].top - GRID_GAP);
  } else if (bottom + GRID_GAP > gallery.scrollTop + gallery.clientHeight) {
    gallery.scrollTop = bottom + GRID_GAP - gallery.clientHeight;
  }
  updateGridWindow();
}

function setKeyboardTarget(target) {
  keyboardTarget = target === 'tree' ? 'tree' : 'grid';
  document.body.dataset.keyboardTarget = keyboardTarget;

  if (keyboardTarget === 'tree') {
    const activeRow = treeRoot.querySelector('.tree-row.active') || treeRoot.querySelector('.tree-row');
    if (activeRow) {
      setActiveRow(activeRow);
      activeRow.scrollIntoView({ block: 'nearest' });
    }
    return;
  }

  if (activeIndex !== -1) {
    keepCellVisible(activeIndex);
  }
}

function getVisibleTreeRows() {
  return Array.from(treeRoot.querySelectorAll('.tree-row'))
    .filter((row) => row.getClientRects().length > 0);
}

function getParentTreeRow(row) {
  const node = row.closest('.tree-node');
  if (!node) return null;
  const parentChildren = node.parentElement;
  if (!parentChildren || !parentChildren.classList.contains('tree-children')) return null;
  const parentNode = parentChildren.parentElement;
  if (!parentNode || !parentNode.classList.contains('tree-node')) return null;
  return parentNode.querySelector(':scope > .tree-row');
}

function handleTreeArrowNavigation(key) {
  const visibleRows = getVisibleTreeRows();
  if (visibleRows.length === 0) return false;

  let activeRow = treeRoot.querySelector('.tree-row.active');
  if (!activeRow || !visibleRows.includes(activeRow)) {
    activeRow = visibleRows[0];
    setActiveRow(activeRow);
  }

  const currentIndex = visibleRows.indexOf(activeRow);

  if (key === 'ArrowUp' || key === 'ArrowDown' || key === 'Home' || key === 'End') {
    let nextIndex = currentIndex;
    if (key === 'ArrowUp') nextIndex = Math.max(0, currentIndex - 1);
    if (key === 'ArrowDown') nextIndex = Math.min(visibleRows.length - 1, currentIndex + 1);
    if (key === 'Home') nextIndex = 0;
    if (key === 'End') nextIndex = visibleRows.length - 1;

    const nextRow = visibleRows[nextIndex];
    if (!nextRow) return false;
    setActiveRow(nextRow);
    nextRow.scrollIntoView({ block: 'nearest' });
    nextRow.click();
    return true;
  }

  const toggle = activeRow.querySelector(':scope > .tree-toggle:not(.leaf)');
  if (key === 'ArrowRight') {
    if (toggle && !toggle.classList.contains('open')) {
      toggle.click();
      return true;
    }
    return false;
  }

  if (key === 'ArrowLeft') {
    if (toggle && toggle.classList.contains('open')) {
      toggle.click();
      return true;
    }

    const parentRow = getParentTreeRow(activeRow);
    if (parentRow) {
      setActiveRow(parentRow);
      parentRow.scrollIntoView({ block: 'nearest' });
      parentRow.click();
      return true;
    }
  }

  return false;
}

/* ── Full-page view ─────────────────────────────────────────── */
function updateFullPageBar() {
  if (fullPageIndex < 0 || fullPageIndex >= imageList.length) return;
  const item = imageList[fullPageIndex];
  fullPageName.textContent = item.name;
  fullPageDateTime.textContent = item.date && item.time ? `${item.date} ${item.time}` : item.date || item.time || '';
  fullPageExif.textContent = item.exif || 'no exif info';
  fullPageRating.textContent = ratingToStars(item.rating);
  renderAverage(fullPageAverage, item);
  renderTagChips(fullPageTags, item.tags, item.people);
  fullPageCounter.textContent = `${fullPageIndex + 1} / ${imageList.length}`;
}

/* The viewer shows a screen-sized cached JPEG (/preview) instead of the multi-megabyte original.
   The already cached thumbnail is shown at once as a placeholder and swapped for the preview as soon
   as that has been decoded; the neighbouring photos are fetched ahead of time. */
const PREVIEW_BUCKETS = [1600, 2560, 3840];   // keep in sync with PREVIEW_SIZES in photo_cull.py
const VIEWER_PREFETCH_AHEAD = 2;
let viewerToken = 0;
let viewerLoader = null;
let viewerPrefetched = [];

function previewWidth() {
  const dpr = window.devicePixelRatio || 1;
  const needed = Math.max(window.screen.width, window.screen.height) * dpr;
  return PREVIEW_BUCKETS.find((size) => size >= needed) || PREVIEW_BUCKETS[PREVIEW_BUCKETS.length - 1];
}

function viewerUrl(kind, item) {
  const base = `/${kind}?path=${encodeURIComponent(item.path)}&v=${item.mtime || 0}`;
  return kind === 'preview' ? `${base}&w=${previewWidth()}` : base;
}

function cancelViewerLoad() {
  viewerToken += 1;
  if (viewerLoader) {
    viewerLoader.onload = null;
    viewerLoader.onerror = null;
    viewerLoader.src = '';
    viewerLoader = null;
  }
}

function prefetchViewerNeighbours(index) {
  const wanted = [];
  for (let step = 1; step <= VIEWER_PREFETCH_AHEAD; step += 1) wanted.push(index + step);
  wanted.push(index - 1);
  viewerPrefetched = wanted
    .filter((i) => i >= 0 && i < imageList.length)
    .map((i) => {
      const img = new Image();
      img.src = viewerUrl('preview', imageList[i]);
      return img;   // keep a reference so the request is not dropped
    });
}

function loadViewerImage(index) {
  cancelViewerLoad();
  exitZoom();
  const token = viewerToken;
  const item = imageList[index];
  fullPageImg.alt = item.name;
  fullPageImg.src = `/thumb?path=${encodeURIComponent(item.path)}&v=${item.mtime || 0}`;

  const target = viewerUrl('preview', item);
  const loader = new Image();
  viewerLoader = loader;
  const show = () => {
    if (token !== viewerToken) return;
    viewerLoader = null;
    fullPageImg.src = target;
    prefetchViewerNeighbours(index);
  };
  loader.onload = show;
  loader.onerror = () => {
    if (token !== viewerToken) return;
    viewerLoader = null;
    fullPageImg.src = viewerUrl('photo', item);   // preview unavailable: fall back to the original
  };
  loader.src = target;
}

/* ── 1:1 zoom ──────────────────────────────────────────────────
   Zooming loads the original file and shows it at one image pixel per device pixel
   (CSS size = natural size / devicePixelRatio). Drag or scroll to pan. A click or the
   "zoom" shortcut toggles it, and navigating to another photo leaves the zoom. */
const zoomState = { active: false, loading: false, x: 0, y: 0, w: 0, h: 0, loader: null, drag: null };

function clampZoomPos() {
  const vw = fullPageEl.clientWidth;
  const vh = fullPageEl.clientHeight;
  const axis = (pos, size, vp) => (size <= vp ? (vp - size) / 2 : Math.min(0, Math.max(vp - size, pos)));
  zoomState.x = axis(zoomState.x, zoomState.w, vw);
  zoomState.y = axis(zoomState.y, zoomState.h, vh);
}

function applyZoomTransform() {
  clampZoomPos();
  fullPageImg.style.transform = `translate(${zoomState.x}px, ${zoomState.y}px)`;
}

function exitZoom() {
  if (zoomState.loader) {
    zoomState.loader.onload = null;
    zoomState.loader.onerror = null;
    zoomState.loader.src = '';
    zoomState.loader = null;
  }
  zoomState.active = false;
  zoomState.loading = false;
  zoomState.drag = null;
  fullPageEl.classList.remove('zoomed', 'zoom-loading');
  fullPageImg.style.width = '';
  fullPageImg.style.height = '';
  fullPageImg.style.transform = '';
}

// focus: optional {x, y} client point to keep under the cursor; defaults to the viewport centre.
function enterZoom(focus) {
  if (fullPageIndex < 0 || zoomState.active || zoomState.loading) return;
  const item = imageList[fullPageIndex];
  const token = viewerToken;
  const index = fullPageIndex;
  const rect = fullPageImg.getBoundingClientRect();
  const point = focus || { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  const fx = rect.width ? Math.min(1, Math.max(0, (point.x - rect.left) / rect.width)) : 0.5;
  const fy = rect.height ? Math.min(1, Math.max(0, (point.y - rect.top) / rect.height)) : 0.5;

  const loader = new Image();
  zoomState.loader = loader;
  zoomState.loading = true;
  fullPageEl.classList.add('zoom-loading');
  loader.onload = () => {
    if (token !== viewerToken || index !== fullPageIndex) return;
    zoomState.loader = null;
    zoomState.loading = false;
    fullPageEl.classList.remove('zoom-loading');
    const dpr = window.devicePixelRatio || 1;
    zoomState.w = loader.naturalWidth / dpr;
    zoomState.h = loader.naturalHeight / dpr;
    zoomState.x = point.x - fx * zoomState.w;
    zoomState.y = point.y - fy * zoomState.h;
    fullPageImg.src = loader.src;
    fullPageImg.style.width = `${zoomState.w}px`;
    fullPageImg.style.height = `${zoomState.h}px`;
    zoomState.active = true;
    fullPageEl.classList.add('zoomed');
    applyZoomTransform();
  };
  loader.onerror = () => {
    zoomState.loader = null;
    zoomState.loading = false;
    fullPageEl.classList.remove('zoom-loading');
  };
  loader.src = viewerUrl('photo', item);
}

function toggleZoom(focus) {
  if (fullPageIndex < 0) return;
  if (zoomState.active) {
    // Back to fit: the preview is cheap to show again (already cached by the browser).
    exitZoom();
    fullPageImg.src = viewerUrl('preview', imageList[fullPageIndex]);
  } else {
    enterZoom(focus);
  }
}

(function initZoomInteractions() {
  const DRAG_THRESHOLD = 4;
  fullPageEl.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || fullPageIndex < 0 || event.pointerType === 'touch') return;   // touch: initViewerTouch
    zoomState.drag = { sx: event.clientX, sy: event.clientY, ox: zoomState.x, oy: zoomState.y, moved: false };
    if (zoomState.active) fullPageEl.setPointerCapture(event.pointerId);
  });
  fullPageEl.addEventListener('pointermove', (event) => {
    const drag = zoomState.drag;
    if (!drag) return;
    const dx = event.clientX - drag.sx;
    const dy = event.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    drag.moved = true;
    if (!zoomState.active) return;
    fullPageEl.classList.add('panning');
    zoomState.x = drag.ox + dx;
    zoomState.y = drag.oy + dy;
    applyZoomTransform();
  });
  const endDrag = (event) => {
    const drag = zoomState.drag;
    zoomState.drag = null;
    fullPageEl.classList.remove('panning');
    if (!drag || drag.moved || event.type === 'pointercancel') return;
    if (event.target.closest && event.target.closest('button, a, select, input')) return;
    toggleZoom({ x: event.clientX, y: event.clientY });
  };
  fullPageEl.addEventListener('pointerup', endDrag);
  fullPageEl.addEventListener('pointercancel', endDrag);
  fullPageEl.addEventListener('wheel', (event) => {
    if (!zoomState.active) return;
    event.preventDefault();
    zoomState.x -= event.shiftKey ? event.deltaY : event.deltaX;
    zoomState.y -= event.shiftKey ? 0 : event.deltaY;
    applyZoomTransform();
  }, { passive: false });
  window.addEventListener('resize', () => { if (zoomState.active) applyZoomTransform(); });
})();

function openFullPage(index) {
  if (index < 0 || index >= imageList.length) return;
  fullPageIndex = index;
  loadViewerImage(index);
  updateFullPageBar();
  applyFullPageOverlayVisibility();
  fullPageEl.classList.remove('hidden');
  syncMobileUi();
}

function closeFullPage() {
  closeRatingSelector();
  fullPageEl.classList.add('hidden');
  const returnIndex = fullPageIndex;
  fullPageIndex = -1;
  cancelViewerLoad();
  exitZoom();
  viewerPrefetched = [];
  fullPageImg.src = '';
  document.body.classList.remove('m-bare');
  if (returnIndex >= 0 && returnIndex < imageList.length) {
    selectedIndexes.clear();
    if (!isTouchUi()) selectedIndexes.add(returnIndex);
    activeIndex = returnIndex;
    anchorIndex = returnIndex;
    updateSelectionStyles();
    keepCellVisible(returnIndex);
  }
}

function fullPageNavigate(delta) {
  const next = fullPageIndex + delta;
  if (next < 0 || next >= imageList.length) return;
  openFullPage(next);
}

async function setRatingForPhoto(index, rating) {
  await setRatingForIndex(index, rating);
}

function isNoModifier(event) {
  return !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
}

function isCtrlLikeOnly(event) {
  return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
}

function isShiftOnly(event) {
  return event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
}

function isDownloadModalOpen() {
  return downloadModal && !downloadModal.classList.contains('hidden');
}

document.addEventListener('keydown', (event) => {
  if (isDownloadModalOpen() || isDialogOpen() || shortcutCapture) return;

  const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  if (event.target && (event.target.tagName === 'INPUT' || event.target.tagName === 'TEXTAREA' || event.target.tagName === 'SELECT')) return;
  if (event.altKey) return;

  // In full-page view only Left/Right navigate; other keys fall through to grid
  if (fullPageIndex >= 0) {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      fullPageNavigate(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      fullPageNavigate(1);
    }
    return;
  }

  if (keyboardTarget === 'tree') {
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (handleTreeArrowNavigation(event.key)) {
      event.preventDefault();
    }
    return;
  }

  const nextIndex = getArrowTargetIndex(event.key);
  if (nextIndex === -1) return;

  event.preventDefault();

  const isCtrlLike = event.ctrlKey || event.metaKey;
  if (event.shiftKey && anchorIndex !== -1) {
    addRangeSelection(anchorIndex, nextIndex);
  } else if (isCtrlLike) {
    selectedIndexes.add(nextIndex);
  } else {
    selectOnly(nextIndex);
  }

  activeIndex = nextIndex;
  anchorIndex = nextIndex;
  updateSelectionStyles();
  keepCellVisible(nextIndex);
});

/* ── Tags ───────────────────────────────────────────────────── */
const tagFilterSelect = document.getElementById('tag-filter');
const aiModal = document.getElementById('ai-modal');
const aiSearchForm = document.getElementById('ai-search-form');
const aiSearchInput = document.getElementById('ai-search-input');
const aiSimilarBtn = document.getElementById('ai-similar-btn');
const aiBtn = document.getElementById('ai-btn');
const searchBadge = document.getElementById('search-badge');
const suggestActions = document.getElementById('suggest-actions');
let facesEnabled = false;  // AI edition with face recognition: the grid can name people
let aiEnabled = false;   // AI edition with a usable engine: tags get a Suggest button
const peopleModal = document.getElementById('people-modal');
const peopleBtn = document.getElementById('people-btn');
const assignModal = document.getElementById('assign-modal');
const reassignModal = document.getElementById('reassign-modal');
const assignPersonBtn = document.getElementById('assign-person-btn');
const personFilterSelect = document.getElementById('person-filter');
const tagsBtn         = document.getElementById('tags-btn');
const tagsModal       = document.getElementById('tags-modal');
const tagsList        = document.getElementById('tags-list');
const tagsError       = document.getElementById('tags-error');
const tagAddForm      = document.getElementById('tag-add-form');
const tagAddName      = document.getElementById('tag-add-name');
const tagAddColor     = document.getElementById('tag-add-color');
const fullPageTags    = document.getElementById('fullpage-tags');

const NO_TAG_FILTER = '__none__';
const staleBadge = document.getElementById('stale-badge');
const ratingFilterSelect = document.getElementById('rating-filter');

function matchesTagFilter(item) {
  if (!tagFilter) return true;
  if (tagFilter === NO_TAG_FILTER) return !(item.tags && item.tags.length);
  return (item.tags || []).includes(tagFilter);
}

function matchesRatingFilter(item) {
  if (!ratingFilter) return true;
  const value = getRatingValue(item);
  if (ratingFilter === 'none') return value === 0;
  const [op, n] = ratingFilter.split(':');
  return op === 'eq' ? value === Number(n) : value >= Number(n);
}

function matchesPersonFilter(item) {
  return !personFilter || (item.people || []).includes(personFilter);
}

function filterImages(list) {
  if (!tagFilter && !ratingFilter && !personFilter) return list.slice();
  return list.filter((item) => matchesTagFilter(item) && matchesRatingFilter(item) && matchesPersonFilter(item));
}

/* The view (filter + sort) is "sticky": edits never move or hide images by themselves.
   When an edit makes the view out of date, a badge offers an explicit refresh. */
function isViewStale() {
  const visible = new Set(imageList);
  const expected = filterImages(allImages);
  if (expected.length !== visible.size || expected.some((item) => !visible.has(item))) return true;
  if (!searchQuery && (sortModeUsesRating(sortMode) || sortModeUsesRating(secondarySortMode))) {
    for (let i = 1; i < imageList.length; i += 1) {
      const a = imageList[i - 1];
      const b = imageList[i];
      const primary = compareBySortMode(a, b, sortMode);
      if (primary > 0) return true;
      if (primary === 0) {
        const secondary = compareBySortMode(a, b, secondarySortMode);
        if (secondary > 0 || (secondary === 0 && compareByName(a, b) > 0)) return true;
      }
    }
  }
  return false;
}

function updateStaleBadge() {
  syncMobileUi();
  const stale = isViewStale();
  staleBadge.classList.toggle('hidden', !stale);
  if (stale) {
    const combo = formatCombo(bindingFor(actionById('refresh-view')));
    staleBadge.textContent = `↻ View out of date – refresh${combo ? ` (${combo})` : ''}`;
  }
}

function refreshView() {
  const selectedPaths = new Set(getSelectedPaths());
  const activePath = activeIndex >= 0 && activeIndex < imageList.length ? imageList[activeIndex].path : '';
  const anchorPath = anchorIndex >= 0 && anchorIndex < imageList.length ? imageList[anchorIndex].path : '';
  imageList = filterImages(allImages);
  applyCurrentSort();
  remapSelectionByPaths(selectedPaths, activePath, anchorPath);
  markPhotoStatsDirty();
  renderGrid();
  updateStaleBadge();
  if (activeIndex !== -1) keepCellVisible(activeIndex);
}

function refreshTagFilterOptions() {
  if (tagFilter && tagFilter !== NO_TAG_FILTER && !tagDefs.some((t) => t.name === tagFilter)) {
    tagFilter = '';
  }
  tagFilterSelect.textContent = '';
  const add = (value, label) => {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    tagFilterSelect.appendChild(opt);
  };
  add('', 'All images');
  add(NO_TAG_FILTER, 'Untagged');
  tagDefs.forEach((t) => add(t.name, `Tag: ${t.name}`));
  tagFilterSelect.value = tagFilter;
}

async function loadTags() {
  try {
    const res = await apiFetch('/api/tags');
    if (res.ok) tagDefs = await res.json();
  } catch (error) {
    console.error('Failed to load tags:', error);
  }
  refreshTagFilterOptions();
  rebuildKeyIndex();   // tag actions only exist once the tags are known
}

function refreshAllTagChips() {
  cellEls.forEach((cell, index) => {
    const item = imageList[index];
    const box = cell.querySelector('.cell-tags');
    if (item && box) renderTagChips(box, item.tags, item.people);
  });
  if (fullPageIndex >= 0 && fullPageIndex < imageList.length) {
    renderTagChips(fullPageTags, imageList[fullPageIndex].tags, imageList[fullPageIndex].people);
  }
}

async function postJson(url, body) {
  const res = await apiFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let message = res.statusText;
    try {
      const m = (await res.text()).match(/<p>([^<]*)<\/p>/);
      if (m && m[1]) message = m[1];
    } catch (_) { /* ignore */ }
    throw new Error(message);
  }
  return res.json();
}

async function toggleTagOnTargets(name) {
  if (!tagDefs.some((t) => t.name === name)) return;
  const indexes = fullPageIndex >= 0 ? [fullPageIndex] : [...selectedIndexes];
  const items = indexes.map((i) => imageList[i]).filter(Boolean);
  if (items.length === 0) return;

  const mode = items.every((item) => (item.tags || []).includes(name)) ? 'remove' : 'add';
  try {
    await postJson('/api/tag_apply', { paths: items.map((i) => i.path), tag: name, mode });
  } catch (error) {
    console.error('Failed to apply tag:', error);
    return;
  }
  const order = (tag) => tagDefs.findIndex((t) => t.name === tag);
  for (const item of items) {
    const set = new Set(item.tags || []);
    if (mode === 'add') set.add(name); else set.delete(name);
    item.tags = [...set].sort((a, b) => order(a) - order(b));
  }
  refreshAllTagChips();
  updateStaleBadge();
}

function renameTagLocally(oldName, newName) {
  for (const item of allImages) {
    if (item.tags && item.tags.includes(oldName)) {
      item.tags = item.tags.map((t) => (t === oldName ? newName : t));
    }
  }
  if (tagFilter === oldName) tagFilter = newName;
  const oldId = `tag:${oldName}`;
  if (Object.prototype.hasOwnProperty.call(userBindings, oldId)) {
    userBindings[`tag:${newName}`] = userBindings[oldId];
    delete userBindings[oldId];
    saveBindings();
  }
}

async function saveTag(name, color, oldName = '') {
  tagsError.textContent = '';
  try {
    const data = await postJson('/api/tag_save', { name, color, oldName });
    tagDefs = data.tags;
    if (oldName && oldName !== name) renameTagLocally(oldName, name);
    refreshTagFilterOptions();
    refreshAllTagChips();
    rebuildKeyIndex();
    renderTagsDialog();
    return true;
  } catch (error) {
    tagsError.textContent = error.message;
    renderTagsDialog();
    return false;
  }
}

async function deleteTag(name) {
  if (!window.confirm(`Delete tag "${name}"? It will be removed from all images.`)) return;
  try {
    const data = await postJson('/api/tag_delete', { name });
    tagDefs = data.tags;
  } catch (error) {
    tagsError.textContent = error.message;
    return;
  }
  for (const item of allImages) {
    if (item.tags) item.tags = item.tags.filter((t) => t !== name);
  }
  delete userBindings[`tag:${name}`];
  saveBindings();
  const filterWasDeleted = tagFilter === name;
  refreshTagFilterOptions();
  rebuildKeyIndex();
  renderTagsDialog();
  if (filterWasDeleted) refreshView(); else { refreshAllTagChips(); updateStaleBadge(); }
}

function renderTagsDialog() {
  tagsList.textContent = '';
  if (tagDefs.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'dialog-hint';
    empty.textContent = 'No tags yet. Add one below.';
    tagsList.appendChild(empty);
  }
  for (const tag of tagDefs) {
    const row = document.createElement('div');
    row.className = 'tag-row';

    const color = document.createElement('input');
    color.type = 'color';
    color.value = tag.color;
    color.addEventListener('change', () => saveTag(tag.name, color.value));

    const name = document.createElement('input');
    name.type = 'text';
    name.maxLength = 40;
    name.value = tag.name;
    const commitRename = () => {
      const next = name.value.trim();
      if (next && next !== tag.name) saveTag(next, color.value, tag.name);
      else name.value = tag.name;
    };
    name.addEventListener('change', commitRename);
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); name.blur(); }
    });

    const keyBtn = createBindingButton(actionById(`tag:${tag.name}`));

    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = 'Delete';
    del.addEventListener('click', () => deleteTag(tag.name));

    row.append(color, name, keyBtn);
    if (aiEnabled) {
      const suggest = document.createElement('button');
      suggest.type = 'button';
      suggest.textContent = 'Suggest';
      suggest.title = `Suggest more photos for “${tag.name}”, learned from the photos already tagged`;
      suggest.addEventListener('click', () => aiReviewTag(tag.name));
      row.append(suggest);
    }
    row.append(del);
    tagsList.appendChild(row);
  }
}

function openTagsDialog() {
  setHelpVisible(false);
  shortcutCapture = null;
  tagsError.textContent = '';
  renderTagsDialog();
  tagsModal.classList.remove('hidden');
  tagAddName.focus();
}

function closeTagsDialog() {
  shortcutCapture = null;
  tagsModal.classList.add('hidden');
}

tagsBtn.addEventListener('click', openTagsDialog);
document.getElementById('tags-close').addEventListener('click', closeTagsDialog);
tagsModal.addEventListener('click', (e) => { if (e.target === tagsModal) closeTagsDialog(); });
tagFilterSelect.addEventListener('change', () => {
  tagFilter = tagFilterSelect.value;
  tagFilterSelect.blur();
  refreshView();
});
staleBadge.addEventListener('click', () => { if (fullPageIndex < 0) refreshView(); });
ratingFilterSelect.addEventListener('change', () => {
  ratingFilter = ratingFilterSelect.value;
  ratingFilterSelect.blur();
  refreshView();
});
(function initRatingFilterOptions() {
  const opts = [['', 'Any rating'], ['none', 'Unrated'], ['eq:1', '⭐ only'], ['eq:2', '⭐⭐ only'], ['eq:3', '⭐⭐⭐ only'],
    ['eq:4', '⭐⭐⭐⭐ only'], ['eq:5', '⭐⭐⭐⭐⭐ only'], ['gte:2', '2+ stars'], ['gte:3', '3+ stars'], ['gte:4', '4+ stars']];
  for (const [value, label] of opts) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    ratingFilterSelect.appendChild(opt);
  }
})();

tagAddForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = tagAddName.value.trim();
  if (!name) return;
  if (await saveTag(name, tagAddColor.value)) {
    tagAddName.value = '';
    tagAddName.focus();
  }
});

/* ── Shortcuts: action registry + customizable key bindings ─── */
const shortcutsModal = document.getElementById('shortcuts-modal');
const shortcutsList  = document.getElementById('shortcuts-list');
const shortcutsError = document.getElementById('shortcuts-error');
const helpContent    = document.getElementById('help-content');

// Keys that keep a fixed meaning and cannot be rebound.
const RESERVED_KEYS = new Set(['Escape', 'Tab', 'Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

// Combos the browser handles before (or regardless of) the page; binding them would not work reliably.
const BROWSER_RESERVED = new Set([
  'Ctrl+w', 'Ctrl+t', 'Ctrl+n', 'Ctrl+q', 'Ctrl+l', 'Ctrl+r', 'Ctrl+Tab', 'Ctrl+Shift+n', 'Ctrl+Shift+t',
  'Ctrl+Shift+w', 'Ctrl+Shift+r', 'Ctrl+Shift+i', 'Ctrl+Shift+j', 'Alt+F4', 'F1', 'F3', 'F5', 'F6', 'F11', 'F12',
]);

function persistToggle(key, getValue) {
  prefSet(key, getValue() ? 'true' : 'false');
}

const ACTIONS = [
  { id: 'viewer-toggle', group: 'Navigation', label: 'Open/close full-page view of the active photo', defaultKey: 'Space',
    run: () => { if (fullPageIndex >= 0) closeFullPage(); else if (activeIndex >= 0) openFullPage(activeIndex); } },
  { id: 'select-all', group: 'Navigation', context: 'grid', label: 'Select all images in the current view', defaultKey: 'Ctrl+a',
    run: () => {
      if (imageList.length === 0) return false;
      selectedIndexes = new Set(imageList.map((_, index) => index));
      if (activeIndex < 0 || activeIndex >= imageList.length) activeIndex = 0;
      anchorIndex = activeIndex;
      updateSelectionStyles();
      keepCellVisible(activeIndex);
    } },
  { id: 'cols-fewer', group: 'View', repeatable: true, label: 'Fewer columns (larger images)', defaultKey: '+', run: () => setColumns(cols - 1) },
  { id: 'cols-more', group: 'View', repeatable: true, label: 'More columns (smaller images)', defaultKey: '-', run: () => setColumns(cols + 1) },
  { id: 'toggle-info', group: 'View', label: 'Show/hide filename and date-time overlay', defaultKey: 'Shift+i',
    run: () => { setInfoOverlayVisible(!infoOverlayVisible); persistToggle('showInfoOverlay', () => infoOverlayVisible); } },
  { id: 'toggle-ratings', group: 'View', label: 'Show/hide ratings and tags overlay', defaultKey: 'Shift+r',
    run: () => { setRatingsOverlayVisible(!ratingsOverlayVisible); persistToggle('showRatingsOverlay', () => ratingsOverlayVisible); } },
  { id: 'toggle-average', group: 'View', needs: 'profiles', label: 'Show/hide the average rating of all profiles', defaultKey: 'Shift+e',
    run: () => toggleAverage() },
  { id: 'toggle-exif', group: 'View', label: 'Show/hide EXIF info', defaultKey: 'Shift+x',
    run: () => { setExifOverlayVisible(!exifOverlayVisible); persistToggle('showExifOverlay', () => exifOverlayVisible); } },
  { id: 'toggle-groups', group: 'View', label: 'Show/hide group separators', defaultKey: 'Shift+g',
    run: () => { setGroupSeparatorsVisible(!groupSeparatorsVisible); persistToggle('showGroupSeparators', () => groupSeparatorsVisible); renderGrid(); } },
  { id: 'toggle-counter', group: 'View', context: 'viewer', label: 'Show/hide photo counter (full-page view)', defaultKey: 'Shift+c',
    run: () => {
      if (fullPageIndex < 0) return false;
      fullPageCounterVisible = !fullPageCounterVisible;
      applyFullPageOverlayVisibility();
    } },
  { id: 'toggle-zoom', group: 'View', context: 'viewer', label: 'Toggle 1:1 zoom (full-page view)', defaultKey: 'Shift+z', run: () => toggleZoom() },
  { id: 'toggle-fit', group: 'View', label: 'Toggle fit/fill image mode', defaultKey: 'Shift+f',
    run: () => { setFitMode(fitMode === 'fill' ? 'fit' : 'fill'); prefSet('fitMode', fitMode); } },
  { id: 'toggle-theme', group: 'View', label: 'Cycle theme (light / dark / system)', defaultKey: 'Shift+l',
    run: () => cycleTheme() },
  { id: 'toggle-sidebar', group: 'View', label: 'Show/hide directories sidebar', defaultKey: 'Shift+b', run: () => toggleSidebarVisibility() },
  { id: 'toggle-scope', group: 'View', context: 'grid', label: 'Toggle current directory / include subdirectories', defaultKey: 'Shift+a', run: () => toggleDirectoryScope() },
  { id: 'sort-primary', group: 'View', context: 'grid', label: 'Cycle primary sort mode', defaultKey: 'Shift+s', run: () => cycleSortMode() },
  { id: 'refresh-view', group: 'View', context: 'grid', label: 'Refresh view (re-apply filters and sorting after edits)', defaultKey: 'Shift+v', run: () => refreshView() },
  { id: 'sort-secondary', group: 'View', context: 'grid', label: 'Cycle secondary sort mode', defaultKey: 'Alt+Shift+s', run: () => cycleSecondarySortMode() },
  ...[1, 2, 3, 4, 5].map((n) => ({
    id: `rate-${n}`, group: 'Rating', label: `Set rating to ${n} star${n > 1 ? 's' : ''}`, defaultKey: String(n),
    run: () => applyRating(String(n)),
  })),
  { id: 'rate-clear', group: 'Rating', label: 'Remove rating', defaultKey: '0', run: () => applyRating('') },
  { id: 'download', group: 'Other', label: 'Download selected image(s)', defaultKey: 'Shift+d', run: () => openDownloadConfirm() },
  { id: 'help', group: 'Other', label: 'Show/hide this help panel', defaultKey: '?', run: () => toggleHelp() },
  { id: 'tags-dialog', group: 'Other', label: 'Manage tags', defaultKey: 'Shift+t', run: () => openTagsDialog() },
  { id: 'similar', group: 'Other', needs: 'ai', label: 'Find photos similar to the active photo', defaultKey: 'Shift+m', run: () => runSimilar() },
  { id: 'assign-person', group: 'Other', needs: 'faces', label: 'Identify faces: say who is in the selected photos', defaultKey: 'Shift+p', run: () => openAssignDialog() },
  { id: 'shortcuts-dialog', group: 'Other', label: 'Customize keyboard shortcuts', defaultKey: 'Shift+k', run: () => openShortcutsDialog() },
];

function applyRating(rating) {
  // In full-page view a rating key applies only to the photo being shown.
  if (fullPageIndex >= 0) setRatingForPhoto(fullPageIndex, rating);
  else setRatingForSelection(rating);
}

function getAllActions() {
  const tagActions = tagDefs.map((tag) => ({
    id: `tag:${tag.name}`, group: 'Tags', context: 'any', label: `Toggle tag "${tag.name}" on selected image(s)`, defaultKey: '',
    run: () => toggleTagOnTargets(tag.name),
  }));
  const on = { ai: aiEnabled, faces: facesEnabled, profiles: profiles.length > 1 };
  return [...ACTIONS.filter((a) => !a.needs || on[a.needs]), ...tagActions];
}

function actionById(id) {
  return getAllActions().find((a) => a.id === id);
}

let userBindings = {};

function loadBindings() {
  try {
    const stored = JSON.parse(prefGet('keyBindings') || '{}');
    userBindings = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  } catch (_) {
    userBindings = {};
  }
}

function contextOf(action) {
  return action.context || 'any';
}

function contextsOverlap(a, b) {
  const ca = contextOf(a);
  const cb = contextOf(b);
  return ca === 'any' || cb === 'any' || ca === cb;
}

function currentContext() {
  return fullPageIndex >= 0 ? 'viewer' : 'grid';
}

function saveBindings() {
  prefSet('keyBindings', JSON.stringify(userBindings));
}

function bindingFor(action) {
  if (!action) return '';
  return Object.prototype.hasOwnProperty.call(userBindings, action.id) ? userBindings[action.id] : action.defaultKey;
}

let keyIndex = new Map();   // combo -> [action, …] (several only when their contexts don't overlap)

function rebuildKeyIndex() {
  keyIndex = new Map();
  for (const action of getAllActions()) {
    const combo = bindingFor(action);
    if (!combo) continue;
    if (!keyIndex.has(combo)) keyIndex.set(combo, []);
    keyIndex.get(combo).push(action);
  }
  renderHelp();
  // Top-bar tooltips always show the current binding, so this runs after every binding change.
  const hint = (id) => { const c = formatCombo(bindingFor(actionById(id))); return c ? ` (${c})` : ''; };
  const tips = [
    [fitBtn, 'Toggle fill / fit image mode', 'toggle-fit'],
    [infoBtn, 'Toggle filename and date-time overlay', 'toggle-info'],
    [ratingBtn, 'Toggle ratings and tags overlay', 'toggle-ratings'],
    [averageBtn, 'Show the average rating of all profiles next to yours', 'toggle-average'],
    [directoryScopeBtn, 'Toggle current folder / include subdirectories', 'toggle-scope'],
    [sortBtn, 'Cycle primary sort mode', 'sort-primary'],
    [sort2Btn, 'Cycle secondary sort mode', 'sort-secondary'],
    [groupBtn, 'Toggle group separators', 'toggle-groups'],
    [staleBadge, 'Filters or sorting no longer match the edited images. Click to refresh the view', 'refresh-view'],
    [tagsBtn, 'Manage tags', 'tags-dialog'],
    [downloadBtn, 'Download selected images', 'download'],
    [themeBtn, 'Cycle theme: light, dark, system', 'toggle-theme'],
    [helpBtn, 'Show help and shortcuts', 'help'],
    [sidebarBtn, 'Toggle directory tree', 'toggle-sidebar'],
  ];
  for (const [el, text, id] of tips) if (el) el.title = text + hint(id);
  renderBindingUIs();
  if (typeof updateStaleBadge === 'function' && staleBadge) updateStaleBadge();
}

/** Normalise a keydown event to a combo string such as "Ctrl+a", "Shift+s", "?", "Space", "F5". */
function eventToCombo(event) {
  let key = event.key;
  if (!key || ['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'Dead'].includes(key)) return '';
  if (key === ' ') key = 'Space';
  const isChar = key.length === 1;
  if (isChar) key = key.toLowerCase();
  const altGraph = event.getModifierState && event.getModifierState('AltGraph');
  const mods = [];
  if ((event.ctrlKey || event.metaKey) && !altGraph) mods.push('Ctrl');
  if (event.altKey && !altGraph) mods.push('Alt');
  // For printable symbols/digits the character already encodes Shift ('?' vs '/').
  if (event.shiftKey && (!isChar || /[a-z]/.test(key))) mods.push('Shift');
  return [...mods, key].join('+');
}

function splitCombo(combo) {
  let base;
  let rest;
  if (combo.endsWith('+')) {
    base = '+';
    rest = combo.slice(0, -1);
  } else {
    const i = combo.lastIndexOf('+');
    base = i < 0 ? combo : combo.slice(i + 1);
    rest = i < 0 ? '' : combo.slice(0, i);
  }
  return { mods: rest.split('+').filter(Boolean), base };
}

function formatCombo(combo) {
  if (!combo) return '';
  const { mods, base } = splitCombo(combo);
  const label = base.length === 1 ? base.toUpperCase() : base;
  return [...mods, label].join('+');
}

function renderHelp() {
  helpContent.textContent = '';
  const addLine = (keys, text) => {
    const p = document.createElement('p');
    if (keys) {
      const kbd = document.createElement('kbd');
      kbd.textContent = keys;
      p.append(kbd, ` : ${text}`);
    } else {
      p.textContent = text;
    }
    helpContent.appendChild(p);
  };

  if (isTouchUi()) {
    addLine('Tap', 'open a photo, or add/remove it while selecting.');
    addLine('Long press', 'start selecting; again on another photo to select everything in between.');
    addLine('Pinch (grid)', 'change the number of columns.');
    addLine('Swipe (full-page)', 'left / right for the next / previous photo, down to close.');
    addLine('Pinch or double tap (full-page)', 'zoom; tap once to hide the controls.');
    addLine('Star', 'rate; tap the current rating again to remove it.');
  }
  addLine('Arrow keys', 'move selection by one cell (Shift extends range, Ctrl adds target).');
  addLine('Home / End', 'jump to first / last image.');
  addLine('Tab', 'switch keyboard focus between the grid and the directory tree.');
  addLine('Left / Right (full-page)', 'previous / next photo.');
  addLine('Click / drag (full-page)', 'click toggles 1:1 zoom; drag or scroll to pan when zoomed.');
  addLine('Escape', 'close full-page view, dialogs or this help panel.');

  let lastGroup = '';
  for (const action of getAllActions()) {
    const combo = bindingFor(action);
    if (!combo) continue;
    if (action.group !== lastGroup) {
      lastGroup = action.group;
      const h = document.createElement('h3');
      h.textContent = action.group;
      helpContent.appendChild(h);
    }
    addLine(formatCombo(combo), action.label + '.');
  }

  addLine('', 'Rating and tag shortcuts apply to the selected images, or only to the shown photo in full-page view.');
  addLine('', 'Date grouping (Year/Month/Day/Hour) appears when the main sort is Date; name prefix length when it is Name.');
}

/* Shortcut editor (shared by the shortcuts dialog and the tag dialog) */
let shortcutCapture = null;   // { actionId }

function showBindingMessage(text) {
  shortcutsError.textContent = text;
  tagsError.textContent = text;
}

function renderBindingUIs() {
  if (!shortcutsModal.classList.contains('hidden')) renderShortcutsDialog();
  if (!tagsModal.classList.contains('hidden')) renderTagsDialog();
}

/** Create a button that shows an action's binding and starts capturing a new one when clicked. */
function createBindingButton(action) {
  const keyBtn = document.createElement('button');
  keyBtn.type = 'button';
  keyBtn.className = 'shortcut-key';
  const combo = bindingFor(action);
  const capturing = shortcutCapture && shortcutCapture.actionId === action.id;
  keyBtn.textContent = capturing ? 'Press keys…' : (combo ? formatCombo(combo) : 'unassigned');
  keyBtn.classList.toggle('unassigned', !combo && !capturing);
  keyBtn.classList.toggle('capturing', Boolean(capturing));
  keyBtn.title = 'Click, then press the new key combination';
  keyBtn.addEventListener('click', () => startShortcutCapture(action.id));
  return keyBtn;
}

function renderShortcutsDialog() {
  shortcutsList.textContent = '';
  let lastGroup = '';
  for (const action of getAllActions()) {
    if (action.group !== lastGroup) {
      lastGroup = action.group;
      const h = document.createElement('h3');
      h.textContent = action.group;
      shortcutsList.appendChild(h);
    }
    const row = document.createElement('div');
    row.className = 'shortcut-row';

    const label = document.createElement('span');
    label.className = 'shortcut-label';
    label.textContent = action.label;

    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'shortcut-reset';
    reset.textContent = '↺';
    reset.title = action.defaultKey ? `Reset to default (${formatCombo(action.defaultKey)})` : 'Reset to default (unassigned)';
    reset.disabled = !Object.prototype.hasOwnProperty.call(userBindings, action.id);
    reset.addEventListener('click', () => {
      const previous = userBindings[action.id];
      delete userBindings[action.id];
      if (action.defaultKey && !tryAssign(action.id, action.defaultKey, { reset: true })) {
        userBindings[action.id] = previous;
        return;
      }
      saveBindings();
      rebuildKeyIndex();
    });

    row.append(label, createBindingButton(action), reset);
    shortcutsList.appendChild(row);
  }
}

function startShortcutCapture(actionId) {
  showBindingMessage('');
  shortcutCapture = { actionId };
  renderBindingUIs();
}

function cancelShortcutCapture() {
  shortcutCapture = null;
  renderBindingUIs();
}

/** Bind `combo` to the action, asking before taking it away from another action. Returns false if declined. */
function tryAssign(actionId, combo, { reset = false } = {}) {
  const action = actionById(actionId);
  if (combo) {
    const clashes = getAllActions().filter(
      (other) => other.id !== actionId && bindingFor(other) === combo && contextsOverlap(action, other)
    );
    if (clashes.length > 0) {
      const names = clashes.map((c) => `"${c.label}"`).join(', ');
      if (!window.confirm(`${formatCombo(combo)} is already used by ${names}.\n\nAssign it here and unassign the other?`)) {
        return false;
      }
      for (const other of clashes) userBindings[other.id] = '';
    }
  }
  if (!reset) userBindings[actionId] = combo;
  return true;
}

function assignBinding(actionId, combo) {
  showBindingMessage('');
  if (!tryAssign(actionId, combo)) return;
  saveBindings();
  rebuildKeyIndex();
}

function handleShortcutCaptureKey(event) {
  event.preventDefault();
  event.stopPropagation();
  const { actionId } = shortcutCapture;
  if (event.key === 'Escape') {
    cancelShortcutCapture();
    return;
  }
  const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
  if (plain && (event.key === 'Backspace' || event.key === 'Delete')) {
    shortcutCapture = null;
    assignBinding(actionId, '');
    return;
  }
  const combo = eventToCombo(event);
  if (!combo) return;   // only a modifier so far
  if (RESERVED_KEYS.has(splitCombo(combo).base)) {
    showBindingMessage(`"${formatCombo(combo)}" is reserved for navigation and cannot be assigned.`);
    return;
  }
  if (BROWSER_RESERVED.has(combo)) {
    showBindingMessage(`"${formatCombo(combo)}" is handled by the browser and cannot be assigned reliably.`);
    return;
  }
  shortcutCapture = null;
  assignBinding(actionId, combo);
}

function openShortcutsDialog() {
  setHelpVisible(false);
  shortcutCapture = null;
  shortcutsError.textContent = '';
  renderShortcutsDialog();
  shortcutsModal.classList.remove('hidden');
}

function closeShortcutsDialog() {
  shortcutCapture = null;
  shortcutsModal.classList.add('hidden');
}

function isDialogOpen() {
  return !tagsModal.classList.contains('hidden') || !shortcutsModal.classList.contains('hidden')
    || !aiModal.classList.contains('hidden') || !peopleModal.classList.contains('hidden')
    || !assignModal.classList.contains('hidden') || !reassignModal.classList.contains('hidden')
    || !profilesModal.classList.contains('hidden');
}

document.getElementById('shortcuts-close').addEventListener('click', closeShortcutsDialog);
document.getElementById('help-shortcuts-btn').addEventListener('click', openShortcutsDialog);
document.getElementById('shortcuts-reset').addEventListener('click', () => {
  if (!window.confirm('Reset all keyboard shortcuts to their defaults?')) return;
  userBindings = {};
  shortcutCapture = null;
  showBindingMessage('');
  saveBindings();
  rebuildKeyIndex();
});
shortcutsModal.addEventListener('click', (e) => { if (e.target === shortcutsModal) closeShortcutsDialog(); });

document.addEventListener('keydown', (event) => {
  if (shortcutCapture) {
    handleShortcutCaptureKey(event);
    return;
  }

  if (isDialogOpen()) {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!profilesModal.classList.contains('hidden')) closeProfilesDialog();
      else if (!reassignModal.classList.contains('hidden')) closeReassignDialog();
      else if (!assignModal.classList.contains('hidden')) closeAssignDialog();
      else if (!peopleModal.classList.contains('hidden')) closePeopleDialog();
      else if (!aiModal.classList.contains('hidden')) closeAiDialog();
      else if (!shortcutsModal.classList.contains('hidden')) closeShortcutsDialog(); else closeTagsDialog();
    }
    return;
  }

  const editable = event.target && (event.target.tagName === 'INPUT' || event.target.tagName === 'TEXTAREA' || event.target.tagName === 'SELECT');
  if (editable && !isDownloadModalOpen()) return;

  if (isDownloadModalOpen()) {
    if (event.key === 'Escape' && isNoModifier(event)) {
      event.preventDefault();
      closeDownloadConfirm();
      return;
    }

    if (event.key === 'Enter' && isNoModifier(event)) {
      event.preventDefault();
      confirmDownloadFromModal();
      return;
    }

    if (isNoModifier(event) && event.key.toLowerCase() === 'k') {
      if (downloadKeepWrap && !downloadKeepWrap.classList.contains('hidden') && downloadKeepCheckbox) {
        event.preventDefault();
        downloadKeepCheckbox.checked = !downloadKeepCheckbox.checked;
      }
      return;
    }

    // Ignore all unrelated shortcuts while modal is open.
    return;
  }

  if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    if (fullPageIndex >= 0 || !helpModal.classList.contains('hidden')) return;
    event.preventDefault();
    const hasTreeRows = !sidebar.classList.contains('hidden') && treeRoot.querySelector('.tree-row');
    if (!hasTreeRows) {
      setKeyboardTarget('grid');
      return;
    }
    setKeyboardTarget(keyboardTarget === 'grid' ? 'tree' : 'grid');
    return;
  }

  if (event.key === 'Escape' && isNoModifier(event)) {
    if (fullPageIndex >= 0) {
      event.preventDefault();
      closeFullPage();
      return;
    }
    if (!helpModal.classList.contains('hidden')) {
      event.preventDefault();
      setHelpVisible(false);
    }
    return;
  }

  const candidates = keyIndex.get(eventToCombo(event));
  if (!candidates) return;
  const context = currentContext();
  const action = candidates.find((a) => contextOf(a) === 'any' || contextOf(a) === context);
  if (!action) return;
  if (event.repeat && !action.repeatable) {
    event.preventDefault();   // holding a key must not flip toggles back and forth
    return;
  }
  if (action.run() !== false) {
    event.preventDefault();
  }
});

infoBtn.addEventListener('click', () => {
  setInfoOverlayVisible(!infoOverlayVisible);
  prefSet('showInfoOverlay', infoOverlayVisible ? 'true' : 'false');
});

ratingBtn.addEventListener('click', () => {
  setRatingsOverlayVisible(!ratingsOverlayVisible);
  prefSet('showRatingsOverlay', ratingsOverlayVisible ? 'true' : 'false');
});

averageBtn.addEventListener('click', toggleAverage);

groupBtn.addEventListener('click', () => {
  setGroupSeparatorsVisible(!groupSeparatorsVisible);
  prefSet('showGroupSeparators', groupSeparatorsVisible ? 'true' : 'false');
  renderGrid();
});

groupDateIntervalSelect.addEventListener('change', () => {
  setDateGroupingInterval(groupDateIntervalSelect.value);
  prefSet('dateGroupingInterval', dateGroupingInterval);
  renderGrid();
});

groupNamePrefixInput.addEventListener('change', () => {
  setNameGroupingPrefixLength(groupNamePrefixInput.value);
  prefSet('nameGroupingPrefixLength', String(nameGroupingPrefixLength));
  renderGrid();
});

groupNamePrefixInput.addEventListener('input', () => {
  setNameGroupingPrefixLength(groupNamePrefixInput.value);
  prefSet('nameGroupingPrefixLength', String(nameGroupingPrefixLength));
  debouncedGroupNameRender();
});

downloadBtn.addEventListener('click', () => {
  openDownloadConfirm();
});

downloadCancelBtn.addEventListener('click', () => {
  closeDownloadConfirm();
});

downloadConfirmBtn.addEventListener('click', () => {
  confirmDownloadFromModal();
});

downloadModal.addEventListener('click', (event) => {
  if (event.target === downloadModal) {
    closeDownloadConfirm();
  }
});

sortBtn.addEventListener('click', () => {
  cycleSortMode();
});

sort2Btn.addEventListener('click', () => {
  cycleSecondarySortMode();
});

helpBtn.addEventListener('click', () => {
  toggleHelp();
});

helpCloseBtn.addEventListener('click', () => {
  setHelpVisible(false);
});

directoryScopeBtn.addEventListener('click', () => {
  toggleDirectoryScope();
});

helpModal.addEventListener('click', (event) => {
  if (event.target === helpModal) {
    setHelpVisible(false);
  }
});

fullPageRating.addEventListener('click', (event) => {
  if (fullPageIndex >= 0 && fullPageIndex < imageList.length) {
    event.stopPropagation();
    openRatingSelector(fullPageRating, fullPageIndex);
  }
});

/* ── Image loading ──────────────────────────────────────────── */
async function loadImages(dir) {
  document.body.classList.remove('m-drawer');
  clearSearchState();
  currentDir = dir || '';
  noteViewReloaded();
  imageLoadRequestId += 1;
  const requestId = imageLoadRequestId;
  const loadId = createImageLoadId();
  stopImageLoadProgressPolling();
  setGridLoading(true, 'Preparing folder...');
  allImages = [];
  imageList = [];
  markPhotoStatsDirty();
  setDefaultSelection();
  renderGrid();
  gallery.scrollTop = 0;
  pollImageLoadProgress(loadId, requestId);

  if (imageLoadController) {
    imageLoadController.abort();
  }
  imageLoadController = new AbortController();

  try {
    const res = await apiFetch(`/api/images?dir=${encodeURIComponent(dir)}&recursive=${includeSubdirectories ? '1' : '0'}&load_id=${encodeURIComponent(loadId)}`, {
      signal: imageLoadController.signal,
    });
    if (!res.ok) throw new Error(res.statusText);
    if (requestId !== imageLoadRequestId) return;
    setGridLoadingLabel('Receiving image list...');
    allImages = await res.json();
    imageList = filterImages(allImages);
    updateStaleBadge();
    markPhotoStatsDirty();
    if (requestId !== imageLoadRequestId) return;
    setGridLoadingLabel('Sorting images...');
    applyCurrentSort();
  } catch (e) {
    if (requestId !== imageLoadRequestId) return;
    if (e.name === 'AbortError') return;
    allImages = [];
    imageList = [];
    console.error('Failed to load images:', e);
  } finally {
    if (requestId === imageLoadRequestId) {
      stopImageLoadProgressPolling();
    }
  }
  if (requestId !== imageLoadRequestId) return;
  setDefaultSelection();
  setGridLoading(false);
  gallery.scrollTop = 0;
  renderGrid();
}

/* ── Directory tree ─────────────────────────────────────────── */
async function fetchTreeChildren(dir) {
  const res = await apiFetch(`/api/tree?dir=${encodeURIComponent(dir)}`);
  if (!res.ok) return [];
  return res.json();
}

function setActiveRow(row) {
  document.querySelectorAll('.tree-row.active').forEach(r => r.classList.remove('active'));
  row.classList.add('active');
}

function buildTreeNode(item) {
  const node = document.createElement('div');
  node.className = 'tree-node';

  const row = document.createElement('div');
  row.className = 'tree-row';

  const toggle = document.createElement('span');
  toggle.className = 'tree-toggle' + (item.hasChildren ? '' : ' leaf');
  toggle.textContent = '\u25b6';   // ▶

  const name = document.createElement('span');
  name.className = 'tree-name';
  name.textContent = item.name;

  row.appendChild(toggle);
  row.appendChild(name);
  node.appendChild(row);

  const children = document.createElement('div');
  children.className = 'tree-children';
  node.appendChild(children);

  let loaded = false;
  let isExpanded = false;
  node.treeNode = {
    item,
    childrenEl: children,
    isLoaded: () => loaded,
    setHasChildren(value) {
      item.hasChildren = value;
      toggle.classList.toggle('leaf', !value);
    },
  };

  async function toggleExpand() {
    if (!item.hasChildren) return;
    if (!loaded) {
      loaded = true;
      try {
        const sub = await fetchTreeChildren(item.path);
        for (const child of sub) {
          children.appendChild(buildTreeNode(child));
        }
      } catch (e) {
        console.error('Failed to load tree children:', e);
      }
    }
    // Toggle the expanded state
    isExpanded = !isExpanded;
    children.classList.toggle('open', isExpanded);
    toggle.classList.toggle('open', isExpanded);
  }

  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleExpand();
  });

  row.addEventListener('click', () => {
    setKeyboardTarget('tree');
    setActiveRow(row);
    loadImages(item.path);
  });

  row.addEventListener('dblclick', () => {
    if (!item.hasChildren) return;
    toggleExpand();
  });

  return node;
}

/* Re-read the folder tree after folders were added/removed outside the app, keeping the
   expanded folders and the selection. Only levels that were already loaded are fetched. */
async function refreshTreeLevel(container, dir) {
  const items = await fetchTreeChildren(dir);
  const existing = new Map();
  for (const el of container.children) {
    if (el.treeNode) existing.set(el.treeNode.item.path, el);
  }
  const wanted = new Set(items.map(i => i.path));
  for (const [path, el] of existing) {
    if (!wanted.has(path)) el.remove();
  }
  for (const item of items) {
    let el = existing.get(item.path);
    if (el) {
      el.treeNode.setHasChildren(item.hasChildren);
      if (el.treeNode.isLoaded()) await refreshTreeLevel(el.treeNode.childrenEl, item.path);
    } else {
      el = buildTreeNode(item);
    }
    container.appendChild(el);      // also puts an existing node in its new sorted position
  }
}

async function initTree() {
  await loadTags();
  // Root entry (always visible, loads images from base dir)
  const rootRow = document.createElement('div');
  rootRow.className = 'tree-row active';

  const rootIcon = document.createElement('span');
  rootIcon.className = 'tree-toggle leaf';
  rootIcon.textContent = '\u25b6';

  const rootName = document.createElement('span');
  rootName.className = 'tree-name';
  rootName.textContent = '/ (root)';

  rootRow.appendChild(rootIcon);
  rootRow.appendChild(rootName);
  treeRoot.appendChild(rootRow);

  rootRow.addEventListener('click', () => {
    setKeyboardTarget('tree');
    setActiveRow(rootRow);
    loadImages('');
  });

  try {
    const items = await fetchTreeChildren('');
    for (const item of items) {
      treeRoot.appendChild(buildTreeNode(item));
    }
  } catch (e) {
    console.error('Failed to load tree:', e);
  }

  setIncludeSubdirectories(prefGet('includeSubdirectories') === 'true');

  // Load root images on startup
  loadImages('');
}

/* ── Changes made outside the app ───────────────────────────────
   The server watches the photo folder (photo_cull_watch.py) and publishes a debounced
   "generation" number. We poll it cheaply and offer a reload instead of moving the grid
   under the user's hands. */
const changesBadge = document.getElementById('changes-badge');
const CHANGES_POLL_MS = 4000;
let changesGen = null;            // last generation seen; null until the first poll
let changesPendingDirs = new Set();
let changesPendingTree = false;
let changesPendingAll = false;
let changesTimer = 0;

function changeAffectsView() {
  if (changesPendingAll) return true;
  const base = currentDir.replace(/^\/+|\/+$/g, '');
  for (const d of changesPendingDirs) {
    if (d === base) return true;
    if (includeSubdirectories && (base === '' || d.startsWith(base + '/'))) return true;
  }
  return false;
}

function updateChangesBadge() {
  const viewChanged = changeAffectsView();
  const show = viewChanged || changesPendingTree;
  changesBadge.classList.toggle('hidden', !show);
  if (show) {
    changesBadge.textContent = viewChanged
      ? '↻ Folder changed on disk – reload'
      : '↻ Folders changed on disk – reload';
  }
}

/* A (re)load of the view picks up every pending change that concerns it. */
function noteViewReloaded() {
  if (!changesPendingAll && changesPendingDirs.size === 0) return;
  const base = currentDir.replace(/^\/+|\/+$/g, '');
  for (const d of [...changesPendingDirs]) {
    if (d === base || (includeSubdirectories && (base === '' || d.startsWith(base + '/')))) {
      changesPendingDirs.delete(d);
    }
  }
  changesPendingAll = false;
  updateChangesBadge();
}

async function pollChanges() {
  changesTimer = 0;
  let again = true;
  try {
    if (!document.hidden) {
      const res = await apiFetch(`/api/changes?since=${changesGen ?? 0}`);
      if (res.ok) {
        const data = await res.json();
        if (!data.enabled) { again = false; return; }       // watching unavailable: stop polling
        if (changesGen !== null && data.gen !== changesGen) {
          if (data.overflow) changesPendingAll = true;
          for (const d of data.dirs) changesPendingDirs.add(d);
          changesPendingTree = changesPendingTree || data.tree;
          updateChangesBadge();
        }
        changesGen = data.gen;
      }
    }
  } catch (e) {
    /* server briefly unreachable: try again next tick */
  } finally {
    if (again) changesTimer = setTimeout(pollChanges, CHANGES_POLL_MS);
  }
}

async function applyChanges() {
  const treeChanged = changesPendingTree || changesPendingAll;
  changesPendingDirs = new Set();
  changesPendingTree = false;
  changesPendingAll = false;
  changesBadge.classList.add('hidden');
  if (treeChanged) {
    try { await refreshTreeLevel(treeRoot, ''); } catch (e) { console.error('Failed to refresh tree:', e); }
  }
  loadImages(currentDir);
}

changesBadge.addEventListener('click', () => { if (fullPageIndex < 0) applyChanges(); });
changesTimer = setTimeout(pollChanges, 0);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && changesGen !== null) {      // catch up right away on return to the tab
    clearTimeout(changesTimer);
    changesTimer = setTimeout(pollChanges, 0);
  }
});

/* ── Sidebar resize ──────────────────────────────────────────── */
const resizeHandle = document.getElementById('sidebar-resize-handle');
let isResizing = false;
let resizePointerId = null;
let startX = 0;
let startWidth = 0;
let sidebarWidth = sidebar.offsetWidth || 260;
let pendingSidebarWidth = null;
let sidebarResizeRafId = 0;

function applySidebarWidth(width) {
  const maxWidth = Math.floor(window.innerWidth * 0.7);
  const clamped = Math.max(200, Math.min(width, maxWidth));
  sidebarWidth = clamped;
  if (!sidebar.classList.contains('hidden')) {
    const nextWidth = `${clamped}px`;
    if (sidebar.style.width !== nextWidth) {
      sidebar.style.width = nextWidth;
    }
  }
}

function flushSidebarResize() {
  sidebarResizeRafId = 0;
  if (pendingSidebarWidth == null) return;
  applySidebarWidth(pendingSidebarWidth);
  pendingSidebarWidth = null;
}

function queueSidebarWidth(width) {
  pendingSidebarWidth = width;
  if (sidebarResizeRafId !== 0) return;
  sidebarResizeRafId = requestAnimationFrame(flushSidebarResize);
}

function beginSidebarResize(event) {
  if (sidebar.classList.contains('hidden')) return;

  isResizing = true;
  resizePointerId = event.pointerId;
  startX = event.clientX;
  startWidth = sidebar.offsetWidth;
  resizeHandle.classList.add('resizing');
  document.body.style.cursor = 'ew-resize';
  document.body.style.userSelect = 'none';
  sidebar.style.transition = 'none';

  if (typeof resizeHandle.setPointerCapture === 'function') {
    try {
      resizeHandle.setPointerCapture(event.pointerId);
    } catch (_) {
      // Ignore capture failures and continue with document-level listeners.
    }
  }
}

function endSidebarResize() {
  if (!isResizing) return;

  isResizing = false;
  resizePointerId = null;

  if (sidebarResizeRafId !== 0) {
    cancelAnimationFrame(sidebarResizeRafId);
    sidebarResizeRafId = 0;
  }
  if (pendingSidebarWidth != null) {
    applySidebarWidth(pendingSidebarWidth);
    pendingSidebarWidth = null;
  }

  resizeHandle.classList.remove('resizing');
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  sidebar.style.transition = '';
}

function toggleSidebarVisibility() {
  if (isMobileUi()) {
    if (document.body.classList.contains('m-drawer')) closeMobilePanels(); else openMobilePanel('m-drawer');
    return;
  }
  const willHide = !sidebar.classList.contains('hidden');
  if (willHide) {
    sidebarWidth = sidebar.offsetWidth || sidebarWidth;
    sidebar.classList.add('hidden');
    sidebar.style.width = '0px';
    if (keyboardTarget === 'tree') {
      setKeyboardTarget('grid');
    }
    return;
  }

  sidebar.classList.remove('hidden');
  applySidebarWidth(sidebarWidth);
}

sidebarBtn.addEventListener('click', () => {
  toggleSidebarVisibility();
});

resizeHandle.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  beginSidebarResize(event);
});

document.addEventListener('pointermove', (event) => {
  if (!isResizing) return;
  if (resizePointerId !== null && event.pointerId !== resizePointerId) return;

  const diff = event.clientX - startX;
  queueSidebarWidth(startWidth - diff);
});

document.addEventListener('pointerup', (event) => {
  if (!isResizing) return;
  if (resizePointerId !== null && event.pointerId !== resizePointerId) return;
  endSidebarResize();
});

document.addEventListener('pointercancel', (event) => {
  if (!isResizing) return;
  if (resizePointerId !== null && event.pointerId !== resizePointerId) return;
  endSidebarResize();
});

window.addEventListener('blur', () => {
  endSidebarResize();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    endSidebarResize();
  }
});


gallery.addEventListener('click', () => {
  if (isTouchUi()) return;   // it would scroll back to the active photo
  setKeyboardTarget('grid');
});

sidebar.addEventListener('click', () => {
  if (!sidebar.classList.contains('hidden')) {
    setKeyboardTarget('tree');
  }
});

/* ── Theme toggle ───────────────────────────────────────────── */
themeBtn.addEventListener('click', cycleTheme);

/* ── Columns control ────────────────────────────────────────── */
colsInput.addEventListener('change', () => setColumns(parseInt(colsInput.value, 10) || 4));
colsInput.addEventListener('input',  () => setColumns(parseInt(colsInput.value, 10) || 4));

/* ── Fill/Fit control ───────────────────────────────────────── */
fitBtn.addEventListener('click', () => {
  const nextMode = fitMode === 'fill' ? 'fit' : 'fill';
  setFitMode(nextMode);
  prefSet('fitMode', fitMode);
});

/* ── Profiles ───────────────────────────────────────────────── */
const profilesModal   = document.getElementById('profiles-modal');
const profilesTitle   = document.getElementById('profiles-title');
const profilesList    = document.getElementById('profiles-list');
const profilesError   = document.getElementById('profiles-error');
const profilesClose   = document.getElementById('profiles-close');
const profileAddName  = document.getElementById('profile-add-name');
const profileBtn      = document.getElementById('profile-current');

function useProfile(id) {
  flushPrefs();   // still as the previous profile
  window.localStorage.setItem(PROFILE_STORAGE_KEY, String(id));
  window.location.reload();
}

/** Apply a new list of profiles: with a single one, nothing about profiles is shown in the top bar. */
function setProfiles(list) {
  profiles = list;
  if (currentProfile) currentProfile = profiles.find((p) => p.id === currentProfile.id) || currentProfile;
  const several = profiles.length > 1;
  profileBtn.classList.toggle('hidden', !several || !currentProfile);
  profileBtn.textContent = currentProfile ? `👤 ${currentProfile.name}` : '';
  averageBtn.classList.toggle('hidden', !several);
  setAverageVisible(averageVisible);
}

async function changeProfiles(url, body) {
  profilesError.textContent = '';
  try {
    const data = await postJson(url, body);
    setProfiles(data.profiles);
    rebuildKeyIndex();
    renderProfilesDialog();
    return true;
  } catch (error) {
    profilesError.textContent = error.message;
    renderProfilesDialog();
    return false;
  }
}

function renderProfilesDialog() {
  profilesList.textContent = '';
  for (const profile of profiles) {
    const isCurrent = currentProfile !== null && profile.id === currentProfile.id;
    const row = document.createElement('div');
    row.className = 'tag-row';

    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'profile-use';
    use.textContent = isCurrent ? 'Current' : 'Use';
    use.disabled = isCurrent;
    use.addEventListener('click', () => useProfile(profile.id));

    if (!currentProfile) {      // choosing at startup: names only, nothing to edit by mistake
      use.textContent = profile.name;
      row.append(use);
      profilesList.appendChild(row);
      continue;
    }

    const name = document.createElement('input');
    name.type = 'text';
    name.maxLength = 40;
    name.value = profile.name;
    name.title = 'Rename';
    name.addEventListener('change', () => {
      const next = name.value.trim();
      if (next && next !== profile.name) changeProfiles('/api/profile_save', { id: profile.id, name: next });
      else name.value = profile.name;
    });
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); name.blur(); }
    });

    const count = document.createElement('span');
    count.className = 'dialog-hint';
    count.textContent = `${profile.ratings} rated`;

    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = 'Delete';
    del.disabled = isCurrent;
    del.title = isCurrent ? 'Switch to another profile to delete this one' : 'Delete this profile and its ratings';
    del.addEventListener('click', () => {
      if (window.confirm(`Delete profile "${profile.name}" and its ratings (${profile.ratings})? This cannot be undone.`)) {
        changeProfiles('/api/profile_delete', { id: profile.id });
      }
    });

    row.append(use, name, count, del);
    profilesList.appendChild(row);
  }
}

async function fetchProfiles() {
  const res = await apiFetch('/api/profiles');
  if (!res.ok) throw new Error(res.statusText);
  return res.json();
}

async function openProfilesDialog() {
  setHelpVisible(false);
  profilesError.textContent = '';
  profilesTitle.textContent = currentProfile ? 'Profiles' : 'Who is rating?';
  profilesClose.classList.toggle('hidden', !currentProfile);
  renderProfilesDialog();
  profilesModal.classList.remove('hidden');
  if (!currentProfile) return;
  try {
    setProfiles(await fetchProfiles());     // counts and profiles changed by others
    renderProfilesDialog();
  } catch (error) {
    profilesError.textContent = error.message;
  }
}

function closeProfilesDialog() {
  if (currentProfile) profilesModal.classList.add('hidden');   // at startup a choice is needed
}

/** Find out who is using the page. Returns false when the user has to choose first. */
async function initProfile() {
  let list;
  try {
    list = await fetchProfiles();
  } catch (error) {
    console.error('Failed to load profiles:', error);
    return true;
  }
  const saved = Number(window.localStorage.getItem(PROFILE_STORAGE_KEY));
  currentProfile = list.find((p) => p.id === saved) || (list.length === 1 ? list[0] : null);
  setProfiles(list);
  if (currentProfile) {
    window.localStorage.setItem(PROFILE_STORAGE_KEY, String(currentProfile.id));
    return true;
  }
  openProfilesDialog();
  return false;
}

document.getElementById('profiles-btn').addEventListener('click', openProfilesDialog);
profileBtn.addEventListener('click', openProfilesDialog);
profilesClose.addEventListener('click', closeProfilesDialog);
profilesModal.addEventListener('click', (e) => { if (e.target === profilesModal) closeProfilesDialog(); });
document.getElementById('profile-add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = profileAddName.value.trim();
  if (name && await changeProfiles('/api/profile_save', { name })) profileAddName.value = '';
});

/* ── Mobile interface ───────────────────────────────────────────
   body.mobile: compact layout, on touch-first devices and in narrow windows.
   body.touch: the main pointer is a finger. A tap opens a photo and a long press starts selecting, so
   nothing is selected by default (it would be an invisible target for ratings and tags). */
const mobileQuery = window.matchMedia('(pointer: coarse), (max-width: 760px)');
const touchQuery = window.matchMedia('(pointer: coarse)');
const mobileActions = document.getElementById('m-actions');
const mobileSheet = document.getElementById('m-sheet');
const MOBILE_PANELS = ['m-drawer', 'm-options', 'm-sheet'];
const LONG_PRESS_MS = 450;
const TOUCH_SLOP = 10;
let suppressGridClick = false;   // the click that follows a long press or a pinch

function isMobileUi() { return mobileQuery.matches; }
function isTouchUi() { return touchQuery.matches; }

function openMobilePanel(name) {
  MOBILE_PANELS.forEach((panel) => document.body.classList.toggle(panel, panel === name));
  if (name === 'm-sheet') renderMobileSheet();
  armBackButton();
}

function closeMobilePanels() { document.body.classList.remove(...MOBILE_PANELS); }

/** The photos the rating bar and the sheet act on. */
function mobileTargets() {
  const indexes = fullPageIndex >= 0 ? [fullPageIndex] : [...selectedIndexes];
  return indexes.map((i) => imageList[i]).filter(Boolean);
}

function commonRating() {
  const ratings = new Set(mobileTargets().map((item) => String(item.rating || '')));
  return ratings.size === 1 ? [...ratings][0] : '';
}

/** Bring the mobile controls in line with the selection, the viewer and the current folder. */
function syncMobileUi() {
  const selecting = isTouchUi() && fullPageIndex < 0 && selectedIndexes.size > 0;
  document.body.classList.toggle('m-selecting', selecting);
  document.body.classList.toggle('m-viewer', fullPageIndex >= 0);
  if (!isMobileUi()) return;
  const folder = currentDir.replace(/\/+$/, '').split('/').pop() || 'Root folder';
  document.getElementById('m-title').textContent = selecting
    ? `${selectedIndexes.size} selected`
    : `${searchQuery ? 'Results' : folder} (${imageList.length})`;
  const rating = Number(commonRating());
  mobileActions.querySelectorAll('.m-star').forEach((star) => {
    star.classList.toggle('on', Number(star.dataset.rating) <= rating);
  });
  if (mobileTargets().length === 0) document.body.classList.remove('m-sheet');
  else if (document.body.classList.contains('m-sheet')) renderMobileSheet();
  armBackButton();
}

function clearTouchSelection() {
  selectedIndexes.clear();
  updateSelectionStyles();
}

function renderMobileSheet() {
  const items = mobileTargets();
  mobileSheet.textContent = '';
  const heading = (text) => {
    const h = document.createElement('h2');
    h.textContent = text;
    mobileSheet.appendChild(h);
    const row = document.createElement('div');
    row.className = 'm-row';
    mobileSheet.appendChild(row);
    return row;
  };
  const button = (row, text, run) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = text;
    el.addEventListener('click', run);
    row.appendChild(el);
    return el;
  };
  // Every action but tagging leaves the sheet and works on the grid selection.
  const action = (row, text, run) => button(row, text, () => {
    closeMobilePanels();
    if (fullPageIndex >= 0) { selectedIndexes = new Set([fullPageIndex]); activeIndex = fullPageIndex; }
    else if (selectedIndexes.size === 1) [activeIndex] = selectedIndexes;
    run();
  });

  const tags = heading(items.length === 1 ? 'Tags' : `Tags of ${items.length} photos`);
  for (const tag of tagDefs) {
    const el = button(tags, tag.name, () => toggleTagOnTargets(tag.name));
    el.className = 'm-tag';
    el.style.setProperty('--tag-color', tag.color);
    el.setAttribute('aria-pressed', String(items.every((item) => (item.tags || []).includes(tag.name))));
  }
  action(tags, tagDefs.length ? 'Edit tags…' : 'Create a tag…', openTagsDialog);

  const actions = heading('Actions');
  action(actions, 'Download', openDownloadConfirm);
  if (facesEnabled) action(actions, 'Identify faces', openAssignDialog);
  if (aiEnabled && items.length === 1) action(actions, 'Find similar', runSimilar);
}

/* Back button: while something is open over the grid there is an extra history entry, so "back" closes
   it instead of leaving the page. */
function openDialogElement() {
  return document.querySelector('.dialog-modal:not(.hidden), #help-modal:not(.hidden), #download-modal:not(.hidden)');
}

function mobileLayerOpen() {
  if (!currentProfile) return false;   // the profile choice at startup can't be dismissed
  return Boolean(ratingSelector || openDialogElement() || fullPageIndex >= 0
    || MOBILE_PANELS.some((panel) => document.body.classList.contains(panel))
    || document.body.classList.contains('m-selecting'));
}

function armBackButton() {
  if (!isMobileUi() || (window.history.state && window.history.state.photoCullLayer) || !mobileLayerOpen()) return;
  window.history.pushState({ photoCullLayer: true }, '');
}

function closeTopLayer() {
  if (ratingSelector) closeRatingSelector();
  else if (MOBILE_PANELS.some((panel) => document.body.classList.contains(panel))) closeMobilePanels();
  else if (openDialogElement()) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  else if (fullPageIndex >= 0) closeFullPage();
  else clearTouchSelection();
}

window.addEventListener('popstate', () => {
  if (!isMobileUi() || !mobileLayerOpen()) return;
  closeTopLayer();
  armBackButton();
});
document.addEventListener('click', () => window.setTimeout(armBackButton, 0), true);

/** A tap on the grid. Returns false when the normal click handling should go on. */
function handleGridTap(event) {
  if (suppressGridClick) { suppressGridClick = false; return true; }
  const cell = event.target.closest('.cell');
  if (!isTouchUi() || !cell) return false;
  const index = Number(cell.dataset.index);
  if (selectedIndexes.size > 0) {
    toggleOrAddSelection(index);
    activeIndex = index;
    anchorIndex = index;
    updateSelectionStyles();
    return true;
  }
  if (event.target.closest('.cell-info-chip.rating')) return false;
  activeIndex = index;
  openFullPage(index);
  return true;
}

(function initGridTouch() {
  let timer = 0;
  let start = null;
  let pinch = null;
  const cancel = () => { window.clearTimeout(timer); timer = 0; };
  gallery.addEventListener('pointerdown', (event) => {
    cancel();
    if (!isTouchUi() || !event.isPrimary) return;
    suppressGridClick = false;
    const cell = event.target.closest('.cell');
    if (!cell) return;
    start = { x: event.clientX, y: event.clientY };
    timer = window.setTimeout(() => {
      const index = Number(cell.dataset.index);
      if (!cell.isConnected || index >= imageList.length) return;
      suppressGridClick = true;
      if (selectedIndexes.size > 0 && anchorIndex >= 0) addRangeSelection(anchorIndex, index);
      else selectOnly(index);
      activeIndex = index;
      anchorIndex = index;
      if (navigator.vibrate) navigator.vibrate(15);
      updateSelectionStyles();
    }, LONG_PRESS_MS);
  });
  gallery.addEventListener('pointermove', (event) => {
    if (timer && Math.hypot(event.clientX - start.x, event.clientY - start.y) > TOUCH_SLOP) cancel();
  });
  gallery.addEventListener('pointerup', cancel);
  gallery.addEventListener('pointercancel', cancel);
  gallery.addEventListener('contextmenu', (event) => { if (isTouchUi()) event.preventDefault(); });

  // Pinch changes the number of columns, once per gesture: re-laying out the grid removes the touched cells.
  const spread = (touches) => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
  gallery.addEventListener('touchstart', (event) => {
    pinch = event.touches.length === 2 ? { from: spread(event.touches), to: 0 } : null;
    if (pinch) cancel();
  }, { passive: true });
  gallery.addEventListener('touchmove', (event) => {
    if (pinch && event.touches.length === 2) pinch.to = spread(event.touches);
  }, { passive: true });
  gallery.addEventListener('touchend', () => {
    if (!pinch) return;
    const ratio = pinch.to && pinch.from ? pinch.to / pinch.from : 1;
    pinch = null;
    suppressGridClick = true;
    if (ratio > 1.2) setColumns(Math.min(cols - 1, Math.round(cols / ratio)));
    else if (ratio < 0.83) setColumns(Math.max(cols + 1, Math.round(cols / ratio)));
  });
  gallery.addEventListener('touchcancel', () => { pinch = null; });
})();

/* Touch in the full-page view: swipe sideways to change photo and down to close, pinch or double tap to
   zoom, drag to pan, tap to hide the controls. */
(function initViewerTouch() {
  const DOUBLE_TAP_MS = 280;
  const MAX_ZOOM = 10;           // times the size that fits the window
  const pointers = new Map();
  let gesture = null;
  let lastTap = null;
  let tapTimer = 0;

  const points = () => [...pointers.values()];
  const middle = ([a, b]) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const distance = ([a, b]) => Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  const fitWidth = () => zoomState.w * Math.min(fullPageEl.clientWidth / zoomState.w, fullPageEl.clientHeight / zoomState.h);

  function applySize(w, h) {
    zoomState.w = w;
    zoomState.h = h;
    fullPageImg.style.width = `${w}px`;
    fullPageImg.style.height = `${h}px`;
  }

  function startPinch() {
    if (!zoomState.active) {
      exitZoom();                // also drops a swipe in progress or a zoom still loading
      const rect = fullPageImg.getBoundingClientRect();
      if (!rect.width || !rect.height) { gesture = null; return; }
      zoomState.x = rect.left;
      zoomState.y = rect.top;
      zoomState.active = true;
      fullPageEl.classList.add('zoomed');
      applySize(rect.width, rect.height);
      applyZoomTransform();
    }
    const pair = points();
    gesture = { type: 'pinch', mid: middle(pair), dist: distance(pair), x: zoomState.x, y: zoomState.y, w: zoomState.w, h: zoomState.h };
  }

  function movePinch() {
    const pair = points();
    const mid = middle(pair);
    const g = gesture;
    const scale = Math.min(distance(pair) / g.dist, Math.max(1, (fitWidth() * MAX_ZOOM) / g.w));
    applySize(g.w * scale, g.h * scale);
    zoomState.x = mid.x - (g.mid.x - g.x) * scale;
    zoomState.y = mid.y - (g.mid.y - g.y) * scale;
    applyZoomTransform();
  }

  function endPinch() {
    const item = imageList[fullPageIndex];
    if (zoomState.w <= fitWidth() * 1.05) {
      exitZoom();
      fullPageImg.src = viewerUrl('preview', item);
      return;
    }
    // Zoomed in: replace the preview with the original, at the size already on screen.
    const url = viewerUrl('photo', item);
    if (zoomState.loader || fullPageImg.getAttribute('src') === url) return;
    const token = viewerToken;
    const loader = new Image();
    zoomState.loader = loader;
    loader.onload = () => {
      zoomState.loader = null;
      if (token === viewerToken && zoomState.active) fullPageImg.src = url;
    };
    loader.onerror = () => { zoomState.loader = null; };
    loader.src = url;
  }

  function startDrag(point, moved) {
    gesture = { type: zoomState.active ? 'pan' : 'swipe', sx: point.x, sy: point.y, x: zoomState.x, y: zoomState.y,
      axis: '', dx: 0, dy: 0, moved, time: performance.now() };
  }

  function endSwipe(g) {
    const speed = Math.abs(g.dx) / Math.max(1, performance.now() - g.time);
    if (!zoomState.active) fullPageImg.style.transform = '';
    if (g.axis === 'y' && g.dy > 90) closeFullPage();
    else if (g.axis === 'x' && (Math.abs(g.dx) > 70 || (Math.abs(g.dx) > 25 && speed > 0.4))) fullPageNavigate(g.dx < 0 ? 1 : -1);
  }

  function tap(event) {
    const now = performance.now();
    const point = { x: event.clientX, y: event.clientY };
    window.clearTimeout(tapTimer);
    if (lastTap && now - lastTap.time < DOUBLE_TAP_MS && Math.hypot(point.x - lastTap.x, point.y - lastTap.y) < 40) {
      lastTap = null;
      toggleZoom(point);
      return;
    }
    lastTap = { ...point, time: now };
    tapTimer = window.setTimeout(() => {
      if (fullPageIndex >= 0) document.body.classList.toggle('m-bare');
    }, DOUBLE_TAP_MS);
  }

  fullPageEl.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'touch' || fullPageIndex < 0) return;
    if (event.isPrimary) pointers.clear();
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 1) startDrag(points()[0], false);
    else if (pointers.size === 2) startPinch();
  });
  fullPageEl.addEventListener('pointermove', (event) => {
    if (!pointers.has(event.pointerId) || !gesture) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (gesture.type === 'pinch') { movePinch(); return; }
    const g = gesture;
    g.dx = event.clientX - g.sx;
    g.dy = event.clientY - g.sy;
    if (!g.moved && Math.hypot(g.dx, g.dy) < TOUCH_SLOP) return;
    g.moved = true;
    if (g.type === 'pan') {
      zoomState.x = g.x + g.dx;
      zoomState.y = g.y + g.dy;
      applyZoomTransform();
      return;
    }
    if (zoomState.active) return;      // a double-tap zoom finished loading under the finger
    if (!g.axis) g.axis = Math.abs(g.dx) >= Math.abs(g.dy) ? 'x' : 'y';
    const next = fullPageIndex + (g.dx < 0 ? 1 : -1);
    const resist = next < 0 || next >= imageList.length ? 0.25 : 1;
    fullPageImg.style.transform = g.axis === 'x' ? `translateX(${g.dx * resist}px)` : `translateY(${Math.max(0, g.dy)}px)`;
  });
  const end = (event) => {
    if (!pointers.delete(event.pointerId) || !gesture) return;
    const g = gesture;
    gesture = null;
    if (fullPageIndex < 0) return;
    if (g.type === 'pinch') {
      endPinch();
      if (pointers.size === 1) startDrag(points()[0], true);   // the other finger goes on panning
    } else if (event.type === 'pointercancel') {
      if (!zoomState.active) fullPageImg.style.transform = '';
    } else if (g.moved) {
      if (g.type === 'swipe') endSwipe(g);
    } else if (!event.target.closest('.rating')) {
      tap(event);
    }
  };
  fullPageEl.addEventListener('pointerup', end);
  fullPageEl.addEventListener('pointercancel', end);
})();

(function initMobileUi() {
  for (let n = 1; n <= 5; n += 1) {
    const star = document.createElement('button');
    star.type = 'button';
    star.className = 'm-star';
    star.dataset.rating = String(n);
    star.textContent = '★';
    star.setAttribute('aria-label', `${n} star${n > 1 ? 's' : ''}`);
    star.addEventListener('click', () => applyRating(commonRating() === String(n) ? '' : String(n)));
    mobileActions.insertBefore(star, document.getElementById('m-more'));
  }
  const on = (id, run) => document.getElementById(id).addEventListener('click', run);
  on('m-more', () => openMobilePanel('m-sheet'));
  on('m-folders', () => openMobilePanel('m-drawer'));
  on('m-options', () => openMobilePanel('m-options'));
  on('m-backdrop', closeMobilePanels);
  on('m-viewer-close', closeFullPage);
  on('m-clear', clearTouchSelection);
  on('m-all', () => actionById('select-all').run());
  on('m-refresh', () => (changesBadge.classList.contains('hidden') ? staleBadge : changesBadge).click());

  // Leave the options once something in them opens a dialog or changes what the grid shows.
  const header = document.getElementById('header');
  header.addEventListener('click', (event) => {
    if (event.target.closest('#manage-menu button, #profile-current, #help-toggle, #ai-similar-btn, #changes-badge, #stale-badge, .stats-segment')) closeMobilePanels();
  });
  header.addEventListener('submit', closeMobilePanels);

  const apply = () => {
    if (isTouchUi() && !document.body.classList.contains('touch')) selectedIndexes.clear();   // selected by default for the keyboard
    document.body.classList.toggle('mobile', isMobileUi());
    document.body.classList.toggle('touch', isTouchUi());
    if (!isMobileUi()) closeMobilePanels();
    updateSelectionStyles();
  };
  mobileQuery.addEventListener('change', apply);
  touchQuery.addEventListener('change', () => { apply(); renderHelp(); });
  apply();

  if (isMobileUi()) setColumns(Math.max(3, Math.round(window.innerWidth / 130)));
  // Turning the device keeps the photos at about the same size.
  const orientation = window.screen.orientation;
  if (orientation && orientation.addEventListener) {
    let landscape = orientation.type.startsWith('landscape');
    orientation.addEventListener('change', () => {
      const now = orientation.type.startsWith('landscape');
      if (now === landscape || !isTouchUi()) return;
      landscape = now;
      const ratio = Math.max(window.screen.width, window.screen.height) / Math.min(window.screen.width, window.screen.height);
      setColumns(Math.max(2, Math.round(now ? cols * ratio : cols / ratio)));
    });
  }
})();

/* ── Installable app ────────────────────────────────────────── */
/* Browsers only install pages from a secure address: https, or this computer itself. */
let installPrompt = null;    // the browser's own install dialog, when it offers one

function installHelp() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios) return 'In Safari, tap Share, then "Add to Home Screen".';
  if (!window.isSecureContext) {
    return 'This browser can only install Photo Cull from an https address, or on the computer that runs it '
      + 'at http://127.0.0.1. See "Install as an app" in the README.\n\n'
      + 'You can still use "Add to Home screen" in the browser menu to get a shortcut.';
  }
  return 'Use "Install" in the browser menu or in the address bar (Chrome, Edge), or "Add to Dock" in Safari. '
    + 'If it is not there, Photo Cull may be installed already.';
}

(function initInstall() {
  const button = document.getElementById('install-btn');
  const installed = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  button.classList.toggle('hidden', installed);
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installPrompt = event;
  });
  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    button.classList.add('hidden');
  });
  button.addEventListener('click', () => {
    if (!installPrompt) { window.alert(installHelp()); return; }
    installPrompt.prompt();
    installPrompt = null;      // can be used only once; the browser sends another if it was dismissed
  });
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((error) => console.error('Service worker not registered:', error));
  }
})();

/* ── Init ───────────────────────────────────────────────────── */
(async function init() {
  if (!await initProfile()) return;   // choosing a profile reloads the page
  await loadPrefs();
  loadBindings();
  initTheme();
  initFitMode();
  initInfoOverlay();
  initRatingsOverlay();
  setAverageVisible(prefGet('showAverage') === 'true');
  initExifOverlay();
  initGroupSeparators();
  initGroupingOptions();
  updateSortButton();
  updateSecondarySortButton();
  rebuildKeyIndex();
  initTree();
  setKeyboardTarget('grid');

})();


/* ── Manage menu (tags, people, AI index) ───────────────────── */
{
  const btn = document.getElementById('manage-btn');
  const menu = document.getElementById('manage-menu');
  const setOpen = (open) => { menu.classList.toggle('hidden', !open); btn.setAttribute('aria-expanded', String(open)); };
  btn.addEventListener('click', (e) => { e.stopPropagation(); setOpen(menu.classList.contains('hidden')); });
  menu.addEventListener('click', () => setOpen(false));
  document.addEventListener('click', (e) => { if (!menu.contains(e.target)) setOpen(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); }, true);
}

/* ── AI search (only active when the server edition bundles it) ─────────────────────────── */
let aiInfo = null;
let aiPollTimer = 0;

function clearSearchState() {
  searchQuery = '';
  suggestTag = '';
  searchBadge.classList.add('hidden');
  suggestActions.classList.add('hidden');
}

async function aiFetchStatus() {
  try {
    const res = await apiFetch('/api/ai_status');
    if (!res.ok) return null;
    aiInfo = await res.json();
  } catch (e) {
    aiInfo = null;
  }
  return aiInfo;
}

function showSearchResults(label, items, reviewTag = '') {
  allImages = items;
  searchQuery = label;
  suggestTag = reviewTag;
  suggestActions.classList.toggle('hidden', !reviewTag);
  document.getElementById('suggest-hint').textContent = isTouchUi()
    ? 'Long-press, then tap the photos that really match:' : 'Select the photos that really match, then:';
  if (reviewTag) {
    document.getElementById('suggest-accept').textContent = `Tag selected “${reviewTag}”`;
    document.getElementById('suggest-reject').textContent = `Not “${reviewTag}”`;
  }
  imageList = filterImages(allImages);
  markPhotoStatsDirty();
  setDefaultSelection();
  gallery.scrollTop = 0;
  searchBadge.textContent = `✕ ${label} (${items.length})`;
  searchBadge.classList.remove('hidden');
  updateStaleBadge();
  renderGrid();
}

async function aiRunSearch(url, label, reviewTag = '') {
  setGridLoading(true, 'Searching...');
  try {
    const res = await apiFetch(url);
    if (!res.ok) {
      const text = (await res.text()).replace(/<[^>]*>/g, ' ').trim();
      throw new Error(res.status === 409 ? (text.match(/(?:Model|This photo|Stop)[^.]*/) || [text])[0] : res.statusText);
    }
    imageLoadRequestId += 1;          // supersede any folder load still in flight
    showSearchResults(label, await res.json(), reviewTag);
  } catch (e) {
    window.alert(`Search failed: ${e.message}`);
  } finally {
    setGridLoading(false);
  }
}

function aiScopeParams() {
  return `dir=${encodeURIComponent(currentDir)}&recursive=${includeSubdirectories ? '1' : '0'}`;
}

aiSearchForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const q = aiSearchInput.value.trim();
  if (!q) { if (searchQuery) loadImages(currentDir); return; }
  aiRunSearch(`/api/ai_search?q=${encodeURIComponent(q)}&${aiScopeParams()}`, `“${q}”`);
  aiSearchInput.blur();
});
aiSearchInput.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') aiSearchInput.blur();
  event.stopPropagation();
});
function runSimilar() {
  const index = fullPageIndex >= 0 ? fullPageIndex : activeIndex;
  const item = imageList[index];
  if (!item) return false;
  if (fullPageIndex >= 0) closeFullPage();
  aiRunSearch(`/api/ai_similar?path=${encodeURIComponent(item.path)}&${aiScopeParams()}`, `Similar to ${item.name}`);
}
aiSimilarBtn.addEventListener('click', runSimilar);
searchBadge.addEventListener('click', () => loadImages(currentDir));
document.addEventListener('keydown', (event) => {
  if (event.key !== '/' || !aiInfo || !aiInfo.available || isDialogOpen()) return;
  const t = event.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
  event.preventDefault();
  aiSearchInput.focus();
  aiSearchInput.select();
}, true);


/* Tag suggestions */
function aiReviewTag(tag) {
  closeAiDialog();
  closeTagsDialog();
  tagFilter = '';                    // the tag filter would hide every candidate
  tagFilterSelect.value = '';
  aiRunSearch(`/api/ai_suggest?tag=${encodeURIComponent(tag)}&${aiScopeParams()}`, `Suggestions for “${tag}”`, tag);
}

function dropFromSuggestions(paths) {
  const gone = new Set(paths);
  allImages = allImages.filter((item) => !gone.has(item.path));
  refreshView();
  searchBadge.textContent = `✕ ${searchQuery} (${allImages.length})`;
  setDefaultSelection();
  renderGrid();
}

async function suggestionAction(endpoint, body) {
  const paths = getSelectedPaths();
  if (!suggestTag || paths.length === 0) return;
  const res = await apiFetch(`/api/${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths, tag: suggestTag, ...body }),
  });
  if (!res.ok) { window.alert(`Failed: ${res.statusText}`); return; }
  dropFromSuggestions(paths);
}

document.getElementById('suggest-accept').addEventListener('click', () => suggestionAction('tag_apply', { mode: 'add' }));
document.getElementById('suggest-reject').addEventListener('click', () => suggestionAction('ai_reject', {}));
document.getElementById('suggest-done').addEventListener('click', () => loadImages(currentDir));

async function aiAnalyzeTags() {
  const list = document.getElementById('ai-tags-list');
  const btn = document.getElementById('ai-tags-btn');
  btn.disabled = true;
  list.textContent = 'Analyzing…';
  try {
    const res = await apiFetch(`/api/ai_suggest_summary?${aiScopeParams()}`);
    if (!res.ok) throw new Error(res.statusText);
    const rows = await res.json();
    list.textContent = '';
    if (rows.length === 0) list.textContent = 'No tags yet.';
    for (const row of rows) {
      const el = document.createElement('div');
      el.className = 'ai-tag-row';
      const swatch = document.createElement('span');
      swatch.className = 'swatch';
      const def = tagDefs.find((t) => t.name === row.tag);
      swatch.style.background = def ? def.color : '#888';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = row.tag;
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = row.candidates === null
        ? `${row.photos} photos – needs at least 3 indexed`
        : `${row.photos} photos – ${row.candidates} suggestions`;
      const review = document.createElement('button');
      review.type = 'button';
      review.textContent = 'Review';
      review.disabled = !row.candidates;
      review.addEventListener('click', () => aiReviewTag(row.tag));
      el.append(swatch, name, count, review);
      list.appendChild(el);
    }
  } catch (e) {
    list.textContent = `Failed: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
}
document.getElementById('ai-tags-btn').addEventListener('click', aiAnalyzeTags);


/* ── People (faces) ──────────────────────────────────────────── */
let peopleInfo = null;
let peopleList = [];
let peopleTimer = 0;
let peopleDirty = false;
let openPerson = null;           // {id, name} while a profile is shown
let selectedFaces = new Set();
let faceAnchor = null;
const peopleBusy = () => peopleInfo && ['downloading', 'indexing', 'grouping'].includes(peopleInfo.state);
const faceUrl = (id) => `/api/face_crop?id=${id}`;

async function apiJson(url, options) {
  const res = await apiFetch(url, options);
  if (!res.ok) {
    const text = (await res.text()).replace(/<[^>]*>/g, ' ');
    const m = text.match(/(?:Name|'|Unknown|Tag)[^\n]{0,120}/);
    throw new Error(res.status === 409 && m ? m[0].trim() : res.statusText);
  }
  return res.json();
}

function facesEdit(body) {
  peopleDirty = true;
  return apiJson('/api/faces_edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

function refreshPersonFilterOptions() {
  if (personFilter && !peopleList.some((p) => p.name === personFilter)) personFilter = '';
  personFilterSelect.textContent = '';
  personFilterSelect.add(new Option('Any person', ''));
  sortedProfiles().forEach((p) => personFilterSelect.add(new Option(`Person: ${p.name}`, p.name)));
  personFilterSelect.value = personFilter;
  personFilterSelect.classList.toggle('hidden', peopleList.length === 0);
  const names = document.getElementById('people-names');
  names.textContent = '';
  peopleList.forEach((p) => names.appendChild(new Option(p.name)));
}

personFilterSelect.addEventListener('change', () => {
  personFilter = personFilterSelect.value;
  personFilterSelect.blur();
  refreshView();
});

async function loadPeople() {
  try {
    peopleList = await apiJson('/api/faces_people');
  } catch (e) {
    peopleList = [];
  }
  refreshPersonFilterOptions();
  return peopleList;
}

function setHidden(id, hidden) { document.getElementById(id).classList.toggle('hidden', hidden); }

function renderPeopleOverview() {
  const st = peopleInfo;
  if (!st) return;
  const busy = peopleBusy();
  document.getElementById('people-summary').textContent =
    `${st.faces.toLocaleString()} faces in ${st.photos.toLocaleString()} processed photos · ${st.people} profiles · ${st.groups} groups to name · ${st.toCheck} faces to verify. Faces are analysed on the CPU.`;
  setHidden('people-progress-wrap', !busy);
  const { done, total } = st.progress;
  document.getElementById('people-progress-bar').style.width = total ? `${Math.min(100, (done / total) * 100)}%` : '0';
  let message = st.message || '';
  if (st.state === 'downloading' && total) message = `Downloading face models… ${formatBytes(done)} / ${formatBytes(total)}`;
  else if (st.state === 'indexing') message = `Detecting faces — ${done.toLocaleString()} / ${total.toLocaleString()} photos`;
  document.getElementById('people-message').textContent = message;
  document.getElementById('people-error').textContent = st.state === 'error' ? st.message : '';
  const detect = document.getElementById('people-detect-btn');
  detect.disabled = busy;
  detect.textContent = st.modelsReady ? 'Detect faces in new photos' : 'Download models and detect faces';
  document.getElementById('people-group-btn').disabled = busy;
  setHidden('people-stop-btn', !busy);
}

function makeCrop(id, className) {
  const img = document.createElement('img');
  img.loading = 'lazy';
  img.src = faceUrl(id);
  if (className) img.className = className;
  return img;
}

/* Profiles (in the People dialog and the person filter) are listed most popular first
   (photos, then faces) by default, or by name. */
const peopleSortSelect = document.getElementById('people-sort');
const peopleSortMode = () => (prefGet('peopleSort') === 'name' ? 'name' : 'popular');

function sortedProfiles() {
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  const list = peopleList.slice();
  if (peopleSortMode() === 'name') return list.sort(byName);
  return list.sort((a, b) => (b.photos - a.photos) || (b.faces - a.faces) || byName(a, b));
}

peopleSortSelect.addEventListener('change', () => {
  prefSet('peopleSort', peopleSortSelect.value);
  peopleSortSelect.blur();
  renderProfiles();
  refreshPersonFilterOptions();
});

function renderProfiles() {
  const list = document.getElementById('people-list');
  list.textContent = peopleList.length ? '' : 'No profiles yet. Name a group below to create one.';
  peopleSortSelect.value = peopleSortMode();
  for (const person of sortedProfiles()) {
    const row = document.createElement('div');
    row.className = 'person-row';
    if (person.sample) row.appendChild(makeCrop(person.sample));
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = person.name;
    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = `${person.photos} photos · ${person.faces} faces`;
    row.append(name, count);
    if (person.toCheck) {
      const badge = document.createElement('span');
      badge.className = 'verify';
      badge.textContent = `${person.toCheck} to verify`;
      row.appendChild(badge);
    }
    row.addEventListener('click', () => showPerson(person));
    list.appendChild(row);
  }
}

async function renderGroups() {
  const box = document.getElementById('people-groups');
  let groups = [];
  try { groups = await apiJson('/api/faces_groups?limit=30'); } catch (e) { /* none */ }
  box.textContent = groups.length ? '' : 'No unnamed groups.';
  for (const group of groups) {
    const row = document.createElement('div');
    row.className = 'group-row';
    const crops = document.createElement('div');
    crops.className = 'crops';
    group.faces.forEach((id) => crops.appendChild(makeCrop(id)));
    const size = document.createElement('span');
    size.className = 'size';
    size.textContent = `${group.size} faces`;
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 40;
    input.placeholder = 'Name (new or existing person)';
    input.setAttribute('list', 'people-names');
    const assign = document.createElement('button');
    assign.type = 'button';
    assign.textContent = 'Assign';
    const submit = async () => {
      const name = input.value.trim();
      if (!name) { input.focus(); return; }
      assign.disabled = true;
      try {
        await facesEdit({ action: 'assign', cluster: group.cluster, name });
        await refreshPeopleDialog();
      } catch (e) { window.alert(e.message); assign.disabled = false; }
    };
    assign.addEventListener('click', submit);
    input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') submit(); });
    row.append(crops, size, input, assign);
    box.appendChild(row);
  }
}

async function refreshPeopleDialog() {
  peopleInfo = await apiJson('/api/faces_status');
  await loadPeople();
  renderPeopleOverview();
  if (openPerson) {
    const still = peopleList.find((p) => p.id === openPerson.id);
    if (!still) { openPerson = null; setHidden('people-detail', true); setHidden('people-overview', false); }
    else { openPerson = still; await renderPersonFaces(); }
  }
  if (!openPerson) { renderProfiles(); await renderGroups(); }
}

async function peoplePoll() {
  clearTimeout(peopleTimer);
  const wasBusy = peopleBusy();
  try { peopleInfo = await apiJson('/api/faces_status'); } catch (e) { return; }
  renderPeopleOverview();
  if (peopleBusy()) peopleTimer = setTimeout(peoplePoll, 1000);
  else if (wasBusy) refreshPeopleDialog();
}

const personFacesShown = new Map();   // face id -> confirmed, for the faces last listed (used by undo)
let personView = 'candidates';   // 'candidates' | 'accepted' | 'rejected'

function setPersonView(view) {
  personView = view;
  document.querySelectorAll('.person-tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  const rejected = view === 'rejected';
  setHidden('person-confirm', rejected || view === 'accepted');
  setHidden('person-reject', rejected);
  setHidden('person-restore', !rejected);
  setHidden('person-forget', !rejected);
  document.getElementById('person-hint').textContent = rejected
    ? 'Faces you said are not this person. Hover a face to see who it is now. Select faces to put them back or to stop excluding them.'
    : view === 'accepted'
      ? 'Faces you confirmed as this person. Select the wrong ones and press “Not this person…”.'
      : 'Faces matched automatically that still need your check. Select them and press Confirm, or Not this person…; they then leave this list.';
}
document.querySelectorAll('.person-tab').forEach((t) => t.addEventListener('click', () => {
  if (!openPerson) return;
  setPersonView(t.dataset.view);
  selectedFaces = new Set();
  faceAnchor = null;
  renderPersonFaces();
}));

function showPerson(person) {
  if (!openPerson || openPerson.id !== person.id) setPersonView('candidates');
  openPerson = person;
  selectedFaces = new Set();
  faceAnchor = null;
  setHidden('people-overview', true);
  setHidden('people-detail', false);
  document.getElementById('person-name').value = person.name;
  const merge = document.getElementById('person-merge');
  merge.textContent = '';
  merge.add(new Option('Merge into…', ''));
  peopleList.filter((p) => p.id !== person.id).forEach((p) => merge.add(new Option(p.name, String(p.id))));
  renderPersonFaces();
}

async function renderPersonFaces() {
  const grid = document.getElementById('person-faces');
  const faces = await apiJson(`/api/faces_of?person=${openPerson.id}&limit=300&view=${personView}`);
  selectedFaces = new Set([...selectedFaces].filter((id) => faces.some((f) => f.id === id)));
  faces.forEach((f) => personFacesShown.set(f.id, f.confirmed));
  grid.textContent = '';
  const els = [];
  if (!faces.some((f) => f.id === faceAnchor)) faceAnchor = null;
  faces.forEach((face, index) => {
    const el = document.createElement('div');
    el.className = `face${face.confirmed || personView === 'rejected' ? '' : ' auto'}${personView === 'rejected' ? ' rejected' : ''}${selectedFaces.has(face.id) ? ' selected' : ''}`;
    el.title = personView === 'rejected' ? `${face.path}\n${face.person ? `Now: ${face.person}${face.confirmed ? '' : ' (to verify)'}` : 'Now: unknown'}` : face.path;
    el.appendChild(makeCrop(face.id));
    el.addEventListener('click', (e) => {
      const anchorIndex = faceAnchor === null ? -1 : faces.findIndex((f) => f.id === faceAnchor);
      if (e.shiftKey && anchorIndex >= 0) {
        // Shift+click: select the whole range from the last clicked face.
        window.getSelection()?.removeAllRanges();
        const [from, to] = anchorIndex < index ? [anchorIndex, index] : [index, anchorIndex];
        for (let i = from; i <= to; i++) {
          selectedFaces.add(faces[i].id);
          els[i].classList.add('selected');
        }
      } else {
        if (selectedFaces.has(face.id)) selectedFaces.delete(face.id); else selectedFaces.add(face.id);
        el.classList.toggle('selected', selectedFaces.has(face.id));
        faceAnchor = face.id;
      }
    });
    els.push(el);
    grid.appendChild(el);
  });
}

async function personAction(body, backToList = false) {
  try {
    await facesEdit(body);
    if (backToList) { openPerson = null; setHidden('people-detail', true); setHidden('people-overview', false); }
    await refreshPeopleDialog();
  } catch (e) { window.alert(e.message); }
}

document.getElementById('person-back').addEventListener('click', () => { openPerson = null; setHidden('people-detail', true); setHidden('people-overview', false); refreshPeopleDialog(); });
document.getElementById('person-rename').addEventListener('click', () => personAction({ action: 'rename', personId: openPerson.id, name: document.getElementById('person-name').value }));
document.getElementById('person-delete').addEventListener('click', () => {
  if (window.confirm(`Delete the profile “${openPerson.name}”? Its faces go back to the unknown ones.`)) personAction({ action: 'delete', personId: openPerson.id }, true);
});
document.getElementById('person-merge').addEventListener('change', (e) => {
  const target = Number(e.target.value);
  if (target && window.confirm(`Merge “${openPerson.name}” into “${peopleList.find((p) => p.id === target).name}”?`)) personAction({ action: 'merge', source: openPerson.id, target }, true);
  else e.target.value = '';
});
document.getElementById('person-confirm').addEventListener('click', () => {
  const ids = selectedFaces.size ? [...selectedFaces] : null;
  if (ids) personAction({ action: 'confirm', faceIds: ids });
});
document.getElementById('person-reject').addEventListener('click', openReassignDialog);
document.getElementById('person-restore').addEventListener('click', () => {
  if (selectedFaces.size) personAction({ action: 'assign', faceIds: [...selectedFaces], personId: openPerson.id });
});
document.getElementById('person-forget').addEventListener('click', () => {
  if (selectedFaces.size) personAction({ action: 'forget_rejection', faceIds: [...selectedFaces], personId: openPerson.id });
});
document.getElementById('person-show').addEventListener('click', () => {
  const name = openPerson.name;
  closePeopleDialog();
  personFilter = name;
  personFilterSelect.value = name;
  refreshView();
});

document.getElementById('people-detect-btn').addEventListener('click', async () => {
  try { peopleInfo = await apiJson('/api/faces_index', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (e) { window.alert(e.message); }
  peopleDirty = true;
  renderPeopleOverview();
  peoplePoll();
});
document.getElementById('people-group-btn').addEventListener('click', async () => {
  try { peopleInfo = await apiJson('/api/faces_group'); } catch (e) { window.alert(e.message); }
  peopleDirty = true;
  renderPeopleOverview();
  peoplePoll();
});
document.getElementById('people-stop-btn').addEventListener('click', async () => {
  try { peopleInfo = await apiJson('/api/faces_stop'); } catch (e) { /* ignore */ }
  renderPeopleOverview();
});

function openPeopleDialog() {
  peopleModal.classList.remove('hidden');
  openPerson = null;
  setHidden('people-detail', true);
  setHidden('people-overview', false);
  refreshPeopleDialog().then(() => { if (peopleBusy()) peoplePoll(); });
}
function closePeopleDialog() {
  peopleModal.classList.add('hidden');
  clearTimeout(peopleTimer);
  if (peopleDirty) {
    peopleDirty = false;
    if (!searchQuery) loadImages(currentDir);     // refresh the people shown on the photos
  }
}
peopleBtn.addEventListener('click', openPeopleDialog);

/* Name the person in the selected photos straight from the grid */
let assignFaces = [];          // faces of the photo when exactly one photo is selected
let assignFaceId = null;       // the face picked in that photo
let assignPhoto = '';
let assignMarked = [];         // people marked in that photo without a visible face

function setAssignError(text) { document.getElementById('assign-error').textContent = text || ''; }

async function openAssignDialog() {
  const paths = getSelectedPaths();
  if (paths.length === 0) return false;
  setHelpVisible(false);
  const single = paths.length === 1;
  document.getElementById('assign-count').textContent = single
    ? paths[0].split('/').pop() : `${paths.length} selected photos`;
  setAssignError('');
  assignFaces = [];
  assignFaceId = null;
  assignPhoto = single ? paths[0] : '';
  assignMarked = [];
  setHidden('assign-faces-wrap', true);
  setHidden('assign-marked-wrap', true);
  setHidden('assign-multi-hint', single);
  assignModal.classList.remove('hidden');
  const input = document.getElementById('assign-name');
  input.value = '';
  input.focus();
  if (single) await loadAssignFaces();
}

function syncPhotoPeople(path, faces, marked = []) {
  const item = allImages.find((i) => i.path === path);
  if (!item) return;
  const names = [...new Set([...faces.filter((f) => f.person).map((f) => f.person), ...marked.map((m) => m.person)])];
  item.people = names.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  refreshAllTagChips();
}

async function loadAssignFaces() {
  const path = assignPhoto;
  const wrap = document.getElementById('assign-faces-wrap');
  setAssignError('Looking for faces…');
  let faces;
  let marked;
  try {
    ({ faces, marked } = await apiJson(`/api/faces_in_photo?path=${encodeURIComponent(path)}`));
  } catch (e) {
    if (assignPhoto === path) setAssignError(`Could not read the faces: ${e.message}`);
    return;
  }
  if (assignPhoto !== path || assignModal.classList.contains('hidden')) return;
  assignFaces = faces;
  assignMarked = marked;
  if (!faces.some((f) => f.id === assignFaceId)) assignFaceId = faces.length === 1 ? faces[0].id : null;
  syncPhotoPeople(path, faces, marked);
  renderAssignMarked();
  if (faces.length === 0) { setAssignError('No face found in this photo. You can still add a person without a face.'); return; }
  setAssignError('');
  setHidden('assign-faces-wrap', false);
  renderAssignFaces();
  wrap.scrollIntoView({ block: 'nearest' });
}

function renderAssignMarked() {
  const box = document.getElementById('assign-marked');
  box.textContent = '';
  setHidden('assign-marked-wrap', assignMarked.length === 0);
  for (const m of assignMarked) {
    const chip = document.createElement('span');
    chip.className = 'marked-chip';
    chip.textContent = m.person;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = `Remove ${m.person} from this photo`;
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        await facesEdit({ action: 'unmark_photos', paths: [assignPhoto], personId: m.personId });
        await loadPeople();
        await loadAssignFaces();
      } catch (e) { setAssignError(e.message); remove.disabled = false; }
    });
    chip.appendChild(remove);
    box.appendChild(chip);
  }
}

function pickAssignFace(id) {
  assignFaceId = id;
  renderAssignFaces();
  document.getElementById('assign-name').focus();
}

function renderAssignFaces() {
  const item = allImages.find((i) => i.path === assignPhoto);
  const img = document.getElementById('assign-photo-img');
  const src = `/thumb?path=${encodeURIComponent(assignPhoto)}&v=${(item && item.mtime) || 0}`;
  if (img.getAttribute('src') !== src) img.src = src;
  const boxes = document.getElementById('assign-boxes');
  const grid = document.getElementById('assign-faces');
  boxes.textContent = '';
  grid.textContent = '';
  assignFaces.forEach((face, index) => {
    const selected = face.id === assignFaceId;
    const box = document.createElement('div');
    box.className = `face-box${selected ? ' selected' : ''}${face.person ? ' named' : ''}`;
    Object.assign(box.style, { left: `${face.x * 100}%`, top: `${face.y * 100}%`, width: `${face.w * 100}%`, height: `${face.h * 100}%` });
    const num = document.createElement('span');
    num.textContent = String(index + 1);
    box.appendChild(num);
    box.addEventListener('click', () => pickAssignFace(face.id));
    boxes.appendChild(box);

    const tile = document.createElement('div');
    tile.className = `face-tile${selected ? ' selected' : ''}`;
    const crop = makeCrop(face.id);
    crop.addEventListener('click', () => pickAssignFace(face.id));
    const label = document.createElement('div');
    label.className = 'face-label';
    label.textContent = `${index + 1}. ${face.person || 'Unknown'}${face.person && !face.confirmed ? ' (to verify)' : ''}`;
    tile.append(crop, label);
    if (face.person) {
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.textContent = 'Remove';
      clear.title = `This is not ${face.person}: remove the name from this face`;
      clear.addEventListener('click', async () => {
        clear.disabled = true;
        try {
          await facesEdit({ action: 'unassign', faceIds: [face.id] });
          await loadPeople();
          await loadAssignFaces();
        } catch (e) { setAssignError(e.message); clear.disabled = false; }
      });
      tile.appendChild(clear);
    }
    grid.appendChild(tile);
  });
}

function closeAssignDialog() {
  assignModal.classList.add('hidden');
  assignPhoto = '';
}
assignPersonBtn.addEventListener('click', openAssignDialog);
document.getElementById('assign-close').addEventListener('click', closeAssignDialog);
assignModal.addEventListener('click', (e) => { if (e.target === assignModal) closeAssignDialog(); });
document.getElementById('assign-noface').addEventListener('click', async () => {
  const input = document.getElementById('assign-name');
  const name = input.value.trim();
  if (!name) { setAssignError('Type a name.'); input.focus(); return; }
  const paths = getSelectedPaths();
  try {
    const out = await facesEdit({ action: 'mark_photos', paths, name });
    await loadPeople();
    peopleDirty = true;
    if (assignPhoto) {
      input.value = '';
      await loadAssignFaces();
    } else {
      const done = new Set(out.paths);
      for (const item of allImages) {
        if (done.has(item.path) && !(item.people || []).includes(out.name)) {
          item.people = [...(item.people || []), out.name].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
        }
      }
      refreshAllTagChips();
      closeAssignDialog();
    }
  } catch (err) { setAssignError(err.message); }
});
document.getElementById('assign-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('assign-name');
  const name = input.value.trim();
  if (!name) { setAssignError('Type a name.'); return; }
  if (assignPhoto && assignFaces.length) {
    // One photo with its faces on screen: the user says which face it is.
    if (assignFaceId === null) { setAssignError('Click the face to name first.'); return; }
    const path = assignPhoto;
    try {
      await facesEdit({ action: 'assign', faceIds: [assignFaceId], name });
      await loadPeople();
      input.value = '';
      await loadAssignFaces();
      if (assignPhoto === path && assignFaces.every((f) => f.person && f.confirmed)) closeAssignDialog();
    } catch (err) { setAssignError(err.message); }
    return;
  }
  const paths = getSelectedPaths();
  try {
    const out = await facesEdit({ action: 'assign_photos', paths, name });
    const done = new Set(out.paths);
    for (const item of allImages) {
      if (done.has(item.path) && !(item.people || []).includes(out.name)) {
        item.people = [...(item.people || []), out.name].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
      }
    }
    closeAssignDialog();
    await loadPeople();
    refreshAllTagChips();
    peopleDirty = true;      // other photos may now be matched automatically
    const skipped = out.noFaces ? ` ${out.noFaces} had no usable face.` : '';
    if (out.noFaces || out.paths.length === 0) window.alert(`${out.paths.length} photo(s) assigned to “${out.name}”.${skipped}`);
  } catch (err) { setAssignError(err.message); }
});

/* "Not this person": say who it is instead, or skip */
let reassignFaceIds = [];
function openReassignDialog() {
  if (!openPerson || selectedFaces.size === 0) return;
  reassignFaceIds = [...selectedFaces];
  const n = reassignFaceIds.length;
  document.getElementById('reassign-info').textContent =
    `${n} face${n > 1 ? 's' : ''} will be removed from “${openPerson.name}” and never matched to them again. Who is it instead?`;
  document.getElementById('reassign-error').textContent = '';
  reassignModal.classList.remove('hidden');
  const input = document.getElementById('reassign-name');
  input.value = '';
  input.focus();
}
function closeReassignDialog() { reassignModal.classList.add('hidden'); }
async function finishReassign(name) {
  const error = document.getElementById('reassign-error');
  if (name && openPerson && name.toLowerCase() === openPerson.name.toLowerCase()) {
    error.textContent = `That is the same person (“${openPerson.name}”). Pick another name, or press Skip.`;
    return;
  }
  const from = openPerson;
  const ids = reassignFaceIds;
  const confirmedIds = ids.filter((id) => personFacesShown.get(id));
  try {
    await facesEdit({ action: 'unassign', faceIds: ids });
    if (name) await facesEdit({ action: 'assign', faceIds: ids, name });
    closeReassignDialog();
    await refreshPeopleDialog();
    peopleDirty = true;
    showUndo(`${ids.length} face${ids.length > 1 ? 's' : ''} removed from “${from.name}”${name ? ` and given to “${name}”` : ''}`, async () => {
      await facesEdit({ action: 'restore', faceIds: ids, personId: from.id, confirmedIds });
      await refreshPeopleDialog();
    });
  } catch (e) { error.textContent = e.message; }
}

/* Undo toast */
let undoTimer = null;
function hideUndo() { clearTimeout(undoTimer); document.getElementById('undo-toast').classList.add('hidden'); }
function showUndo(text, undo) {
  clearTimeout(undoTimer);
  document.getElementById('undo-text').textContent = text;
  const btn = document.getElementById('undo-btn');
  btn.disabled = false;
  btn.onclick = async () => {
    btn.disabled = true;
    try { await undo(); hideUndo(); } catch (e) { window.alert(e.message); hideUndo(); }
  };
  document.getElementById('undo-toast').classList.remove('hidden');
  undoTimer = setTimeout(hideUndo, 10000);
}
document.getElementById('reassign-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = document.getElementById('reassign-name').value.trim();
  if (!name) { document.getElementById('reassign-error').textContent = 'Type a name, or press Skip.'; return; }
  finishReassign(name);
});
document.getElementById('reassign-skip').addEventListener('click', () => finishReassign(''));
document.getElementById('reassign-close').addEventListener('click', closeReassignDialog);
reassignModal.addEventListener('click', (e) => { if (e.target === reassignModal) closeReassignDialog(); });
document.getElementById('reassign-name').addEventListener('keydown', (e) => e.stopPropagation());
document.getElementById('assign-name').addEventListener('keydown', (e) => e.stopPropagation());
document.getElementById('people-close').addEventListener('click', closePeopleDialog);
peopleModal.addEventListener('click', (e) => { if (e.target === peopleModal) closePeopleDialog(); });

/* AI dialog */
const aiModelSelect = document.getElementById('ai-model');
const aiCpuBox = document.getElementById('ai-cpu');
const aiIndexBtn = document.getElementById('ai-index-btn');
const aiStopBtn = document.getElementById('ai-stop-btn');

function formatBytes(n) {
  return n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${Math.round(n / 1e6)} MB`;
}

function renderAiDialog() {
  const info = aiInfo;
  if (!info || !info.available) return;
  const busy = ['downloading', 'loading', 'indexing'].includes(info.state);
  document.getElementById('ai-summary').textContent =
    `Device: ${info.device}. Indexed photos: ${info.indexed.toLocaleString()}. Model ${info.modelReady ? 'installed' : 'not downloaded yet'}.`;
  if (aiModelSelect.options.length !== info.models.length) {
    aiModelSelect.textContent = '';
    info.models.forEach((m) => aiModelSelect.add(new Option(m.label, m.id)));
  }
  aiModelSelect.value = info.model;
  aiCpuBox.checked = info.forceCpu;
  aiModelSelect.disabled = busy;
  aiCpuBox.disabled = busy;
  const wrap = document.getElementById('ai-progress-wrap');
  wrap.classList.toggle('hidden', !busy);
  const { done, total } = info.progress;
  document.getElementById('ai-progress-bar').style.width = total ? `${Math.min(100, (done / total) * 100)}%` : '0';
  let message = info.message || '';
  if (info.state === 'downloading' && total) message = `Downloading model… ${formatBytes(done)} / ${formatBytes(total)}`;
  else if (info.state === 'indexing') message = `${info.message} — ${done.toLocaleString()} / ${total.toLocaleString()} photos`;
  document.getElementById('ai-message').textContent = message;
  document.getElementById('ai-error').textContent = info.state === 'error' ? info.error : '';
  aiIndexBtn.textContent = info.modelReady ? 'Index this folder and subfolders' : 'Download model and index this folder';
  aiIndexBtn.disabled = busy;
  aiStopBtn.classList.toggle('hidden', !busy);
}

async function aiPoll() {
  clearTimeout(aiPollTimer);
  const wasBusy = aiInfo && ['downloading', 'loading', 'indexing'].includes(aiInfo.state);
  await aiFetchStatus();
  renderAiDialog();
  const busy = aiInfo && ['downloading', 'loading', 'indexing'].includes(aiInfo.state);
  if (busy) aiPollTimer = setTimeout(aiPoll, 1000);
  else if (wasBusy && aiInfo && aiInfo.state === 'idle' && aiInfo.indexed) { /* finished */ }
}

async function aiPost(endpoint, body) {
  const res = await apiFetch(`/api/${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  if (res.ok) aiInfo = await res.json();
  renderAiDialog();
  return res.ok;
}

function openAiDialog() {
  aiModal.classList.remove('hidden');
  aiPoll();
}
function closeAiDialog() {
  aiModal.classList.add('hidden');
  clearTimeout(aiPollTimer);
}
aiBtn.addEventListener('click', openAiDialog);
document.getElementById('ai-close').addEventListener('click', closeAiDialog);
aiModal.addEventListener('click', (e) => { if (e.target === aiModal) closeAiDialog(); });
aiModelSelect.addEventListener('change', () => aiPost('ai_config', { model: aiModelSelect.value }));
aiCpuBox.addEventListener('change', () => aiPost('ai_config', { forceCpu: aiCpuBox.checked }));
aiIndexBtn.addEventListener('click', async () => {
  await aiPost('ai_index', { dir: '' });
  aiPoll();
});
aiStopBtn.addEventListener('click', () => aiPost('ai_stop'));

(async function initAI() {
  const info = await aiFetchStatus();
  const credits = document.getElementById('help-credits');
  credits.querySelectorAll('li[data-needs]').forEach((li) => {
    li.classList.toggle('hidden', !(li.dataset.needs === 'faces' ? info && info.faces : info && info.available));
  });
  credits.classList.toggle('hidden', !(info && (info.available || info.faces)));
  if (info && info.faces) {
    facesEnabled = true;
    peopleBtn.classList.remove('hidden');
    assignPersonBtn.classList.remove('hidden');
    rebuildKeyIndex();
    loadPeople();
  }
  if (!info || !info.available) return;
  [aiSearchForm, aiSimilarBtn, aiBtn].forEach((el) => el.classList.remove('hidden'));
  aiEnabled = true;
  rebuildKeyIndex();
  renderTagsDialog();
  if (['downloading', 'loading', 'indexing'].includes(info.state)) openAiDialog();
})();

// Re-layout the virtual grid when its width changes; just refill the window when only the height does.
{
  let lastGridWidth = 0;
  let lastGalleryHeight = 0;
  new ResizeObserver(() => {
    const width = grid.clientWidth;
    const height = gallery.clientHeight;
    if (width > 0 && width !== lastGridWidth && lastGridWidth !== 0) relayoutGrid();
    else if (height !== lastGalleryHeight) updateGridWindow();
    lastGridWidth = width;
    lastGalleryHeight = height;
  }).observe(gallery);
}

// Use ResizeObserver to efficiently track stats bar width changes
if (statsBarWrap) {
  const resizeObserver = new ResizeObserver(() => {
    fitStatsBarToWidth();
  });
  resizeObserver.observe(statsBarWrap);
}
