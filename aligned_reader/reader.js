'use strict';

const manifest = JSON.parse(document.getElementById('readerData').textContent);
const byId = (id) => document.getElementById(id);
const audio = byId('audio');
const reader = byId('reader');
const chapterList = byId('chapterList');
const chapterTitle = byId('chapterTitle');
const playButton = byId('playButton');
const prevButton = byId('prevButton');
const nextButton = byId('nextButton');
const seekBar = byId('seekBar');
const timeLabel = byId('timeLabel');
const chapterTime = byId('chapterTime');
const speedSelect = byId('speedSelect');
const settingsButton = byId('settingsButton');
const settingsPanel = byId('settingsPanel');
const fontSizeInput = byId('fontSizeInput');
const fontSizeValue = byId('fontSizeValue');
const audioDisplayInputs = [...document.querySelectorAll('input[name="audioDisplay"]')];
const storagePrefix = 'iqbal-aligned-reader-v1-';
const playbackSpeeds = [...speedSelect.options].map((option) => Number(option.value));
let currentIndex = 0;
let currentUnitId = null;
let pendingStartTime = null;
let animationFrame = null;
let lastSavedAt = 0;
let searchQuery = '';
let searchUnitId = null;

function readSaved(key, fallback = null) {
  try { return JSON.parse(localStorage.getItem(storagePrefix + key)) ?? fallback; }
  catch { return fallback; }
}

function writeSaved(key, value) {
  try { localStorage.setItem(storagePrefix + key, JSON.stringify(value)); } catch {}
}

function formatTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600), m = Math.floor(total % 3600 / 60), s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function applyReadingSettings(settings = {}) {
  const size = Number(settings?.fontSize);
  const fontSize = Number.isInteger(size) && size >= 14 && size <= 30 ? size : 16;
  const display = ['full', 'speed', 'hidden'].includes(settings?.audioDisplay) ? settings.audioDisplay : 'full';
  document.documentElement.style.setProperty('--reader-font-size', `${fontSize}px`);
  document.body.dataset.audioDisplay = display;
  fontSizeInput.value = String(fontSize);
  fontSizeValue.textContent = `${fontSize} px`;
  audioDisplayInputs.forEach((input) => { input.checked = input.value === display; });
}

function saveReadingSettings() {
  const settings = { fontSize: Number(fontSizeInput.value), audioDisplay: audioDisplayInputs.find((input) => input.checked)?.value || 'full' };
  applyReadingSettings(settings);
  writeSaved('settings', settings);
}

function setSettingsOpen(open, returnFocus = false) {
  settingsPanel.hidden = !open;
  settingsButton.setAttribute('aria-expanded', String(open));
  if (open) fontSizeInput.focus();
  else if (returnFocus) settingsButton.focus();
}

function setPlaybackSpeed(value) {
  const rate = playbackSpeeds.includes(Number(value)) ? Number(value) : 1;
  speedSelect.value = String(rate);
  audio.defaultPlaybackRate = audio.playbackRate = rate;
  audio.preservesPitch = true;
}

function localTime() {
  return pendingStartTime ?? (Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
}

function findPlaybackUnitAt(chapter, time) {
  const units = chapter.units;
  let lo = 0, hi = units.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (units[mid].start <= time) { found = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return found >= 0 && time < units[found].end ? units[found] : null;
}

function saveProgress() {
  writeSaved('progress', { chapterIndex: currentIndex, localTime: localTime() });
  lastSavedAt = performance.now();
}

function scrollToUnit(id, force = false) {
  const element = byId(id);
  if (!element) return;
  const box = element.getBoundingClientRect();
  const player = document.querySelector('.player');
  const bottom = player.getBoundingClientRect().height;
  if (force || box.top < 70 || box.bottom > window.innerHeight - bottom - 35) {
    element.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

function updateHighlight(time) {
  const unit = findPlaybackUnitAt(manifest.chapters[currentIndex], time);
  const nextId = unit?.id ?? null;
  if (nextId === currentUnitId) return;
  if (currentUnitId) byId(currentUnitId)?.classList.remove('is-speaking');
  currentUnitId = nextId;
  if (currentUnitId) {
    byId(currentUnitId)?.classList.add('is-speaking');
    if (!audio.paused) scrollToUnit(currentUnitId);
  }
}

function updateTimes() {
  const chapter = manifest.chapters[currentIndex];
  const time = localTime();
  timeLabel.textContent = `${formatTime(chapter.start + time)} / ${formatTime(manifest.duration)}`;
  chapterTime.textContent = `${formatTime(time)} / ${formatTime(chapter.duration)}`;
  seekBar.value = String(Math.round(time / chapter.duration * 1000));
  seekBar.setAttribute('aria-valuetext', `${formatTime(time)} of ${formatTime(chapter.duration)}`);
  updateHighlight(time);
}

async function startPlayback() {
  byId('audioStatus').hidden = true;
  try { await audio.play(); }
  catch (error) {
    if (error.name === 'AbortError') return;
    byId('audioStatus').textContent = 'Playback could not start. Press Play to try again.';
    byId('audioStatus').hidden = false;
  }
}

function seekTo(time, autoplay = false) {
  const duration = manifest.chapters[currentIndex].duration;
  const target = Math.max(0, Math.min(Number(time) || 0, duration));
  pendingStartTime = target;
  if (audio.readyState >= 1) {
    audio.currentTime = target;
    pendingStartTime = null;
  }
  updateTimes();
  saveProgress();
  if (autoplay) startPlayback();
}

function activateUnit(unit, autoplay) {
  audio.pause();
  seekTo(unit.start, autoplay);
}

function renderParagraph(units, index) {
  const paragraph = document.createElement('p');
  paragraph.className = 'paragraph';
  paragraph.id = `part-${currentIndex + 1}-paragraph-${index + 1}`;
  units.forEach((unit, position) => {
    if (position) paragraph.append(document.createTextNode(' '));
    const span = document.createElement('span');
    span.className = 'playback-unit';
    span.id = unit.id;
    span.textContent = unit.text;
    span.tabIndex = 0;
    span.setAttribute('role', 'button');
    span.title = `Play from ${formatTime(unit.start)} · Double-click to pause here`;
    span.addEventListener('click', () => activateUnit(unit, true));
    span.addEventListener('dblclick', (event) => {
      event.preventDefault();
      activateUnit(unit, false);
    });
    span.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        activateUnit(unit, true);
      }
    });
    paragraph.append(span);
  });
  return paragraph;
}

function renderNav() {
  chapterList.textContent = '';
  manifest.chapters.forEach((chapter, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chapter-link' + (index === currentIndex ? ' active' : '');
    if (index === currentIndex) button.setAttribute('aria-current', 'true');
    button.textContent = chapter.title;
    button.title = `${chapter.title} · ${formatTime(chapter.duration)}`;
    button.addEventListener('click', () => {
      loadChapter(index, true);
      window.scrollTo({ top: 0, behavior: 'instant' });
    });
    chapterList.append(button);
  });
}

function loadChapter(index, autoplay = false, startTime = 0) {
  audio.pause();
  cancelAnimationFrame(animationFrame);
  currentIndex = Math.max(0, Math.min(index, manifest.chapters.length - 1));
  const chapter = manifest.chapters[currentIndex];
  currentUnitId = null;
  pendingStartTime = Math.max(0, Math.min(Number(startTime) || 0, chapter.duration));
  byId('audioStatus').hidden = true;
  audio.src = chapter.audio;
  setPlaybackSpeed(speedSelect.value);
  chapterTitle.textContent = chapter.title;
  document.title = `${chapter.title} — Iqbal`;
  reader.textContent = '';
  const fragment = document.createDocumentFragment();
  chapter.paragraphs.forEach((indices, i) => {
    fragment.append(renderParagraph(indices.map((n) => chapter.units[n]), i));
  });
  reader.append(fragment);
  renderNav();
  prevButton.disabled = currentIndex === 0;
  nextButton.disabled = currentIndex === manifest.chapters.length - 1;
  updateTimes();
  saveProgress();
  if (autoplay) startPlayback();
}

function searchSentences(query) {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return null;
  const matches = [];
  manifest.chapters.forEach((chapter, chapterIndex) => {
    let offset = 0;
    const starts = chapter.units.map((unit) => {
      const start = offset;
      offset += unit.text.length + 1;
      return start;
    });
    const text = chapter.units.map((unit) => unit.text).join(' ').toLocaleLowerCase();
    let from = 0, found;
    while ((found = text.indexOf(needle, from)) !== -1) {
      let unitIndex = starts.length - 1;
      while (unitIndex > 0 && starts[unitIndex] > found) unitIndex--;
      matches.push({ chapterIndex, unit: chapter.units[unitIndex], occurrence: found });
      from = found + Math.max(needle.length, 1);
    }
  });
  if (!matches.length) return null;
  const now = manifest.chapters[currentIndex].start + localTime();
  return matches.find((match) => manifest.chapters[match.chapterIndex].start + match.unit.start > now + 0.01) || matches[0];
}

function promptSearch() {
  const query = window.prompt('Search all four recordings', searchQuery);
  if (query === null || !query.trim()) return;
  searchQuery = query;
  const match = searchSentences(query);
  if (!match) { window.alert('No match found.'); return; }
  if (searchUnitId) byId(searchUnitId)?.classList.remove('search-match');
  loadChapter(match.chapterIndex, false, match.unit.start);
  searchUnitId = match.unit.id;
  byId(searchUnitId)?.classList.add('search-match');
  requestAnimationFrame(() => scrollToUnit(searchUnitId, true));
}

playButton.addEventListener('click', () => audio.paused ? startPlayback() : audio.pause());
prevButton.addEventListener('click', () => loadChapter(currentIndex - 1, !audio.paused));
nextButton.addEventListener('click', () => loadChapter(currentIndex + 1, !audio.paused));
byId('searchButton').addEventListener('click', promptSearch);
settingsButton.addEventListener('click', () => setSettingsOpen(settingsPanel.hidden));
fontSizeInput.addEventListener('input', saveReadingSettings);
audioDisplayInputs.forEach((input) => input.addEventListener('change', saveReadingSettings));
document.addEventListener('click', (event) => {
  if (!settingsPanel.hidden && !settingsPanel.contains(event.target) && !settingsButton.contains(event.target)) setSettingsOpen(false);
});
document.addEventListener('focusin', (event) => {
  if (!settingsPanel.hidden && !settingsPanel.contains(event.target) && !settingsButton.contains(event.target)) setSettingsOpen(false);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !settingsPanel.hidden) { event.preventDefault(); setSettingsOpen(false, true); }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); promptSearch(); }
  if (event.code === 'Space' && !event.target.closest('button,input,select,[role="button"]')) {
    event.preventDefault();
    audio.paused ? startPlayback() : audio.pause();
  }
});
speedSelect.addEventListener('change', () => {
  setPlaybackSpeed(speedSelect.value);
  writeSaved('speed', Number(speedSelect.value));
});
seekBar.addEventListener('input', () => seekTo(Number(seekBar.value) / 1000 * manifest.chapters[currentIndex].duration));
audio.addEventListener('loadedmetadata', () => {
  if (pendingStartTime !== null) {
    audio.currentTime = pendingStartTime;
    pendingStartTime = null;
  }
  updateTimes();
});
audio.addEventListener('play', () => {
  playButton.textContent = 'Pause';
  cancelAnimationFrame(animationFrame);
  function paint() {
    updateTimes();
    if (!audio.paused && !audio.ended) animationFrame = requestAnimationFrame(paint);
  }
  animationFrame = requestAnimationFrame(paint);
});
audio.addEventListener('pause', () => {
  playButton.textContent = 'Play';
  cancelAnimationFrame(animationFrame);
  saveProgress();
});
audio.addEventListener('timeupdate', () => {
  updateTimes();
  if (performance.now() - lastSavedAt > 3000) saveProgress();
});
audio.addEventListener('seeked', () => { updateTimes(); saveProgress(); });
audio.addEventListener('ended', () => {
  if (currentIndex < manifest.chapters.length - 1) {
    loadChapter(currentIndex + 1, true);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
});
audio.addEventListener('error', () => {
  if (!audio.error) return;
  byId('audioStatus').textContent = 'Audio could not be loaded. Keep the reader folder beside the original MP3 files.';
  byId('audioStatus').hidden = false;
  playButton.textContent = 'Play';
});
window.addEventListener('pagehide', saveProgress);
document.addEventListener('visibilitychange', () => { if (document.hidden) saveProgress(); });

applyReadingSettings(readSaved('settings', {}));
setPlaybackSpeed(readSaved('speed', 1));
const saved = readSaved('progress');
if (saved && Number.isInteger(saved.chapterIndex) && manifest.chapters[saved.chapterIndex] && Number.isFinite(saved.localTime)) {
  loadChapter(saved.chapterIndex, false, saved.localTime);
  requestAnimationFrame(() => { if (currentUnitId) scrollToUnit(currentUnitId, true); });
} else loadChapter(0);
