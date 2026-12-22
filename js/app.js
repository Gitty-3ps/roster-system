/**
 * app.js — Application controller.
 *
 * Features wired here:
 *  • Access gate — Admin (passcode) vs Guest (view only)
 *  • Real-time roster sync (Firestore onSnapshot)
 *  • Offline-first (Firestore IndexedDB persistence)
 *  • "Last updated" + online/offline status indicator
 *  • Offline-capable PDF export (jsPDF bundled via Service Worker cache)
 */

import {
  toDateStr,
  getNextSaturday,
  getSunsetTimestamp,
  sunsetLabel,
  formatDateShort,
} from './utils.js';

import {
  subscribeRoster,
  saveRoster,
  loadServiceState,
  saveServiceState,
  loadRosterTemplates,
  saveRosterTemplates,
} from './storage.js';

import {
  showToast,
  updateClock,
  syncServiceBar,
  updateWeekLabel,
  updateSunsetNotice,
  renderRoster,
  setConnectionStatus,
  setLastUpdated,
  openModal,
  closeModal,
  getModalValues,
  getAddFormValues,
  resetAddForm,
  getFilterValue,
  showGate,
  hideGate,
  showChoiceScreen,
  showPasscodeScreen,
  showGateError,
  getPasscodeInput,
  applyRole,
  renderTemplates,
  openTemplateModal,
  closeTemplateModal,
  addTemplateRoleRow,
  getTemplateValues,
} from './ui.js';

import { downloadPDF } from './pdf.js';
import { firebaseConfig } from '../firebase-config.js';
///const app = initializeApp(firebaseConfig);

// ── Access gate (MVP auth) ────────────────────────────────
//
// TODO: this is a hardcoded MVP passcode. Replace with real
// per-user auth (Firebase Auth, etc.) before this goes further
// than a small trusted group.
const ADMIN_PASSCODE = firebaseConfig.AdminPasscode;
const ROLE_KEY        = 'graceboard_role';

let role = localStorage.getItem(ROLE_KEY); // 'admin' | 'guest' | null

function _requireAdmin() {
  if (role !== 'admin') {
    showToast('View-only mode — enter the admin passcode to edit.');
    return false;
  }
  return true;
}

function chooseAdmin() {
  showPasscodeScreen();
}

function chooseGuest() {
  role = 'guest';
  localStorage.setItem(ROLE_KEY, role);
  _enterApp();
}

function backToChoice() {
  showChoiceScreen();
}

function submitPasscode() {
  const entered = getPasscodeInput();
  if (entered === ADMIN_PASSCODE) {
    role = 'admin';
    localStorage.setItem(ROLE_KEY, role);
    _enterApp();
  } else {
    showGateError();
  }
}

function logout() {
  role = null;
  localStorage.removeItem(ROLE_KEY);
  if (_unsubscribe) _unsubscribe();
  showChoiceScreen();
  showGate();
}

function _enterApp() {
  hideGate();
  applyRole(role);
  renderTemplates(_templates);
  boot();
}

// ── State ─────────────────────────────────────────────────

let state = loadServiceState() ?? {
  name: 'Saturday Service',
  date: toDateStr(getNextSaturday(new Date())),
};

let _templates = loadRosterTemplates();
let editingId      = null;
let editingTemplateId = null;
let _currentRoster = [];      // in-memory cache of the live roster
let _unsubscribe   = null;    // current Firestore listener teardown fn
let _booted        = false;   // guards against double-booting

// ── Internal helpers ──────────────────────────────────────

function _saveState() {
  saveServiceState(state);
}

// Starts (or restarts) the real-time Firestore listener for state.date.
// Any change from any user triggers a re-render automatically.
function _subscribe() {
  if (_unsubscribe) _unsubscribe();   // tear down previous listener

  _unsubscribe = subscribeRoster(state.date, (roster, { fromCache, updatedAt }) => {
    _currentRoster = roster;
    renderRoster(roster, getFilterValue(), state.date);
    setConnectionStatus(fromCache ? 'offline' : 'online');
    if (updatedAt) setLastUpdated(updatedAt);
  });
}

async function _refreshRoster() {
  renderRoster(_currentRoster, getFilterValue(), state.date);
}

function _syncAll() {
  syncServiceBar(state);
  updateWeekLabel(state.date);
  updateSunsetNotice(`sunset (~${sunsetLabel(state.date)})`);
  _subscribe();   // subscribe (or resubscribe) for new date
}

// ── Online / offline detection ────────────────────────────

window.addEventListener('online',  () => setConnectionStatus('online'));
window.addEventListener('offline', () => setConnectionStatus('offline'));

// ── Sunset auto-roll ──────────────────────────────────────

function checkSunsetReset() {
  const now = Date.now();
  if (toDateStr(new Date()) === state.date && now >= getSunsetTimestamp(state.date)) {
    const next = new Date(`${state.date}T20:00:00`);
    next.setDate(next.getDate() + 7);
    state.date = toDateStr(getNextSaturday(next));
    _saveState();
    showToast('Rolled over to next Saturday.');
    _syncAll();
  }
}

// ── Week navigation (available to both roles — browsing, not editing) ──

function shiftWeek(dir) {
  const d = new Date(`${state.date}T12:00:00`);
  d.setDate(d.getDate() + dir * 7);
  state.date = toDateStr(getNextSaturday(d));
  _saveState();
  _syncAll();
  showToast(`Jumped to ${formatDateShort(state.date)}`);
}

function resetToNextSaturday() {
  state.date = toDateStr(getNextSaturday(new Date()));
  _saveState();
  _syncAll();
  showToast('Reset to next Saturday.');
}

function onDateChange() {
  if (!_requireAdmin()) { syncServiceBar(state); return; }
  const val = document.getElementById('serviceDate').value;
  if (!val) return;
  state.date = val;
  _saveState();
  updateWeekLabel(state.date);
  updateSunsetNotice(`sunset (~${sunsetLabel(state.date)})`);
  _subscribe();
}

// ── Roster templates (admin only) ─────────────────────────

function _persistTemplates(templates) {
  try {
    saveRosterTemplates(templates);
    _templates = templates;
    renderTemplates(templates);
    return true;
  } catch (error) {
    console.error('Could not save roster templates.', error);
    showToast('Template could not be saved on this device.');
    return false;
  }
}

function newTemplate() {
  if (!_requireAdmin()) return;
  editingTemplateId = null;
  openTemplateModal({
    roles: _currentRoster.map(({ role, time, note }) => ({ role, time: time || '', note: note || '' })),
  });
}

function editTemplate(id) {
  if (!_requireAdmin()) return;
  const template = _templates.find((item) => item.id === id);
  if (!template) return;
  editingTemplateId = id;
  openTemplateModal(template);
}

function duplicateTemplate(id) {
  if (!_requireAdmin()) return;
  const template = _templates.find((item) => item.id === id);
  if (!template) return;

  const baseName = `${template.name} (copy)`;
  const existingNames = new Set(_templates.map((item) => item.name.toLowerCase()));
  let name = baseName;
  let copyNumber = 2;
  while (existingNames.has(name.toLowerCase())) {
    name = `${template.name} (copy ${copyNumber})`;
    copyNumber += 1;
  }

  const duplicate = {
    ...template,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    roles: template.roles.map((item) => ({ ...item })),
  };
  if (_persistTemplates([..._templates, duplicate])) {
    showToast(`Created "${name}".`);
  }
}

function saveTemplate(event) {
  event.preventDefault();
  if (!_requireAdmin()) return;

  const { name, color, roles } = getTemplateValues();
  if (!name) { showToast('Enter a name for this template.'); return; }
  if (!roles.length || roles.some((item) => !item.role)) {
    showToast('Add a program part or complete each program part name.');
    return;
  }

  const template = {
    id: editingTemplateId || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    color,
    roles,
  };
  const wasEditing = Boolean(editingTemplateId);
  const templates = editingTemplateId
    ? _templates.map((item) => item.id === editingTemplateId ? template : item)
    : [..._templates, template];

  if (!_persistTemplates(templates)) return;
  closeTemplateModal();
  editingTemplateId = null;
  showToast(wasEditing ? 'Template updated.' : 'Template saved.');
}

function deleteTemplate(id) {
  if (!_requireAdmin()) return;
  const template = _templates.find((item) => item.id === id);
  if (!template || !confirm(`Delete the "${template.name}" template?`)) return;
  const templates = _templates.filter((item) => item.id !== id);
  if (_persistTemplates(templates)) showToast('Template deleted.');
}

async function applyTemplate(id) {
  if (!_requireAdmin()) return;
  const template = _templates.find((item) => item.id === id);
  if (!template) return;

  if (_currentRoster.length && !confirm(`Use "${template.name}" for ${formatDateShort(state.date)}? This will replace the current roster.`)) return;

  const roster = template.roles.map((item, index) => ({
    id: index + 1,
    name: '',
    role: item.role,
    time: item.time || '',
    note: item.note || '',
    status: 'pending',
  }));

  try {
    await saveRoster(state.date, roster);
    _currentRoster = roster;
    renderRoster(roster, getFilterValue(), state.date);
    showToast(`"${template.name}" loaded for ${formatDateShort(state.date)}. Assign people to each part.`);
  } catch (error) {
    console.error('Could not apply roster template.', error);
    showToast('Template could not be applied. Please try again.');
  }
}

// ── Roster CRUD (admin only) ──────────────────────────────

async function addPerson() {
  if (!_requireAdmin()) return;

  const { name, role: part, time, note, status } = getAddFormValues();
  if (!name || !part) { showToast('Enter a name and program part first.'); return; }

  const roster = [..._currentRoster];
  const id     = roster.length ? Math.max(...roster.map((r) => r.id)) + 1 : 1;
  roster.push({ id, name, role: part, time, note, status });

  await saveRoster(state.date, roster);
  resetAddForm();
  showToast(`${name} added to roster.`);
  // UI updates automatically via the onSnapshot listener
}

async function deletePerson(id, askConfirmation = true) {
  if (!_requireAdmin()) return;

  const person = _currentRoster.find((r) => r.id === id);
  if (!person) return;
  if (askConfirmation && !confirm(`Remove ${person.name} from the roster?`)) return;

  await saveRoster(state.date, _currentRoster.filter((r) => r.id !== id));
  showToast(`${person.name} removed.`);
}

function openEdit(id) {
  if (!_requireAdmin()) return;

  const person = _currentRoster.find((r) => r.id === id);
  if (!person) return;
  editingId = id;
  openModal(person);
}

async function saveEdit() {
  if (!_requireAdmin()) return;

  const { name, role: part, time, note, status } = getModalValues();
  if (!name || !part) { showToast('Name and program part are required.'); return; }

  const roster = _currentRoster.map((r) =>
    r.id === editingId ? { ...r, name, role: part, time, note, status } : r,
  );
  await saveRoster(state.date, roster);
  closeModal();
  editingId = null;
  showToast('Changes saved.');
}

async function reorderPerson(sourceId, targetId, insertAfter) {
  if (!_requireAdmin()) return;

  const sourceIndex = _currentRoster.findIndex((person) => person.id === sourceId);
  if (sourceIndex === -1) return;
  if (sourceId === targetId) return;

  const roster = [..._currentRoster];
  const [person] = roster.splice(sourceIndex, 1);
  const targetIndex = targetId === null ? -1 : roster.findIndex((entry) => entry.id === targetId);
  roster.splice(targetIndex === -1 ? roster.length : targetIndex + (insertAfter ? 1 : 0), 0, person);

  await saveRoster(state.date, roster);
  _currentRoster = roster;
  renderRoster(roster, getFilterValue(), state.date);
}

// ── PDF export (available to both roles) ──────────────────

async function handleDownloadPDF() {
  downloadPDF({
    serviceName: state.name,
    serviceDate: state.date,
    roster:      _currentRoster,
    onError:     showToast,
    onSuccess:   () => showToast('PDF downloaded.'),
  });
}

// ── Event listeners ───────────────────────────────────────

document.getElementById('serviceName').addEventListener('change', function () {
  if (!_requireAdmin()) { this.value = state.name; return; }
  state.name = this.value.trim() || 'Saturday Service';
  _saveState();
});

document.getElementById('editModal').addEventListener('click', function (e) {
  if (e.target === this) closeModal();
});

const templateModal = document.getElementById('templateModal');
const templateRoleList = document.getElementById('templateRoleList');

document.getElementById('templateForm').addEventListener('submit', saveTemplate);
document.getElementById('cancelTemplateBtn').addEventListener('click', closeTemplateModal);
document.getElementById('addTemplateRoleBtn').addEventListener('click', () => addTemplateRoleRow());
templateModal.addEventListener('click', (event) => {
  if (event.target === templateModal) closeTemplateModal();
});
templateRoleList.addEventListener('click', (event) => {
  const removeButton = event.target.closest('.template-remove-role');
  if (removeButton) removeButton.closest('.template-role-row').remove();
});
document.getElementById('templateList').addEventListener('click', (event) => {
  const button = event.target.closest('[data-template-action]');
  if (!button) return;
  const { templateAction, templateId } = button.dataset;
  if (templateAction === 'apply') applyTemplate(templateId);
  if (templateAction === 'edit') editTemplate(templateId);
  if (templateAction === 'duplicate') duplicateTemplate(templateId);
  if (templateAction === 'delete') deleteTemplate(templateId);
});

const rosterList = document.getElementById('rosterList');
let draggingId = null;
let pointerDrag = null;
let swipeGesture = null;

function clearDragStyles() {
  rosterList.querySelectorAll('.dragging, .drag-over-before, .drag-over-after').forEach((item) => {
    item.classList.remove('dragging', 'drag-over-before', 'drag-over-after');
  });
}

function getDropTarget(clientY, target) {
  const card = target.closest('.roster-entry[data-entry-id]');
  if (!card || !rosterList.contains(card)) return null;
  const insertAfter = clientY > card.getBoundingClientRect().top + card.getBoundingClientRect().height / 2;
  return { card, insertAfter };
}

function showDropIndicator(clientY, target) {
  rosterList.querySelectorAll('.drag-over-before, .drag-over-after').forEach((item) => {
    item.classList.remove('drag-over-before', 'drag-over-after');
  });
  const dropTarget = getDropTarget(clientY, target);
  if (dropTarget) {
    dropTarget.card.classList.add(dropTarget.insertAfter ? 'drag-over-after' : 'drag-over-before');
  }
  return dropTarget;
}

async function finishPointerDrag(event, cancelled = false) {
  if (!pointerDrag || event.pointerId !== pointerDrag.pointerId) return;

  const { handle, sourceId, active } = pointerDrag;
  pointerDrag = null;
  draggingId = null;
  if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);

  if (active && !cancelled) {
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const dropTarget = target && getDropTarget(event.clientY, target);
    await reorderPerson(
      sourceId,
      dropTarget ? Number(dropTarget.card.dataset.entryId) : null,
      dropTarget ? dropTarget.insertAfter : false,
    );
  }

  clearDragStyles();
}

async function finishSwipe(event, cancelled = false) {
  if (!swipeGesture || event.pointerId !== swipeGesture.pointerId) return;

  const { card, wrapper, sourceId, startX, active } = swipeGesture;
  const deleteThreshold = Math.min(card.offsetWidth * 0.65, 170);
  const shouldRemove = active && !cancelled && event.clientX - startX >= deleteThreshold;
  swipeGesture = null;
  if (card.hasPointerCapture(event.pointerId)) card.releasePointerCapture(event.pointerId);

  if (shouldRemove) {
    event.preventDefault();
    card.classList.add('swipe-removing');
    await new Promise((resolve) => setTimeout(resolve, 180));
    await deletePerson(sourceId, false);
    return;
  }

  card.style.transform = '';
  wrapper.classList.remove('swipe-active');
}

rosterList.addEventListener('dragstart', (event) => {
  if (!_requireAdmin()) { event.preventDefault(); return; }
  if (event.target.closest('button, a, input, select, textarea')) {
    event.preventDefault();
    return;
  }

  const card = event.target.closest('.roster-entry[data-entry-id]');
  if (!card) return;
  draggingId = Number(card.dataset.entryId);
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', String(draggingId));
  card.classList.add('dragging');
});

rosterList.addEventListener('pointerdown', (event) => {
  if (event.pointerType === 'mouse' || !_requireAdmin()) return;
  const handle = event.target.closest('.entry-grip');
  const card = handle && handle.closest('.roster-entry[data-entry-id]');
  if (handle && card) {
    event.preventDefault();
    pointerDrag = {
      pointerId: event.pointerId,
      handle,
      sourceId: Number(card.dataset.entryId),
      startY: event.clientY,
      active: false,
    };
    handle.setPointerCapture(event.pointerId);
    return;
  }

  const swipeCard = event.target.closest('.roster-entry[data-entry-id]');
  if (!swipeCard || event.target.closest('button, a, input, select, textarea')) return;
  const wrapper = swipeCard.closest('.roster-entry-wrap');
  swipeGesture = {
    pointerId: event.pointerId,
    card: swipeCard,
    wrapper,
    sourceId: Number(swipeCard.dataset.entryId),
    startX: event.clientX,
    startY: event.clientY,
    active: false,
  };
  swipeCard.setPointerCapture(event.pointerId);
});

rosterList.addEventListener('pointermove', (event) => {
  if (swipeGesture && event.pointerId === swipeGesture.pointerId) {
    const deltaX = event.clientX - swipeGesture.startX;
    const deltaY = event.clientY - swipeGesture.startY;
    if (!swipeGesture.active && (deltaX < 8 || Math.abs(deltaX) <= Math.abs(deltaY))) return;
    event.preventDefault();
    swipeGesture.active = true;
    swipeGesture.wrapper.classList.add('swipe-active');
    const distance = Math.min(Math.max(deltaX, 0), swipeGesture.card.offsetWidth * 0.72);
    swipeGesture.card.style.transform = `translateX(${distance}px)`;
    return;
  }

  if (!pointerDrag || event.pointerId !== pointerDrag.pointerId) return;

  if (!pointerDrag.active && Math.abs(event.clientY - pointerDrag.startY) < 8) return;
  event.preventDefault();

  if (!pointerDrag.active) {
    pointerDrag.active = true;
    draggingId = pointerDrag.sourceId;
    pointerDrag.handle.closest('.roster-entry').classList.add('dragging');
  }

  const target = document.elementFromPoint(event.clientX, event.clientY);
  if (target) showDropIndicator(event.clientY, target);
});

rosterList.addEventListener('dragover', (event) => {
  const card = event.target.closest('.roster-entry[data-entry-id]');
  if (draggingId === null) return;

  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  if (card) showDropIndicator(event.clientY, event.target);
});

rosterList.addEventListener('drop', async (event) => {
  if (draggingId === null) return;

  event.preventDefault();
  const card = event.target.closest('.roster-entry[data-entry-id]');
  const targetId = card ? Number(card.dataset.entryId) : null;
  const insertAfter = targetId !== null &&
    event.clientY > card.getBoundingClientRect().top + card.getBoundingClientRect().height / 2;
  await reorderPerson(draggingId, targetId, insertAfter);
  draggingId = null;
});

rosterList.addEventListener('dragend', () => {
  draggingId = null;
  clearDragStyles();
});

rosterList.addEventListener('pointerup', (event) => finishPointerDrag(event));
rosterList.addEventListener('pointercancel', (event) => finishPointerDrag(event, true));
rosterList.addEventListener('pointerup', (event) => finishSwipe(event));
rosterList.addEventListener('pointercancel', (event) => finishSwipe(event, true));

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeModal();
    closeTemplateModal();
  }
  if (e.key === 'Enter' && templateModal.style.display === 'flex' && e.target.tagName !== 'BUTTON') {
    e.preventDefault();
    document.getElementById('templateForm').requestSubmit();
  }
  if (e.key === 'Enter' && document.getElementById('editModal').style.display === 'flex') {
    saveEdit();
  }
});

// ── Expose methods for inline HTML handlers ───────────────

window.app = {
  chooseAdmin,
  chooseGuest,
  backToChoice,
  submitPasscode,
  logout,
  shiftWeek,
  resetToNextSaturday,
  onDateChange,
  addPerson,
  deletePerson,
  openEdit,
  saveEdit,
  closeModal,
  downloadPDF:   handleDownloadPDF,
  refreshRoster: _refreshRoster,
  newTemplate,
};

// ── Service Worker registration (offline shell caching) ───

//if ('serviceWorker' in navigator) {
//   navigator.serviceWorker.register('/sw.js').catch((err) => {
//     console.warn('Service Worker registration failed:', err);
//   });
// }

const isLocal = ['localhost', '127.0.0.1'].includes(location.hostname);
if ('serviceWorker' in navigator && !isLocal) {
  navigator.serviceWorker.register('sw.js');
}

// ── Boot ──────────────────────────────────────────────────
// The clock always runs. Everything roster-related waits until
// a role has been chosen at the access gate.

function boot() {
  if (_booted) return;
  _booted = true;
  checkSunsetReset();
  _syncAll();
  setInterval(checkSunsetReset, 60_000);
}

updateClock();
setInterval(updateClock, 1_000);

if (role === 'admin' || role === 'guest') {
  hideGate();
  applyRole(role);
  renderTemplates(_templates);
  boot();
} else {
  showChoiceScreen();
  showGate();
  renderTemplates(_templates);
}
