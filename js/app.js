/**
 * LeadLog: capture leads at exhibitions and career fairs.
 * All data stays on the device (IndexedDB). The app makes no network requests
 * of its own; the service worker only serves the app's own files.
 */

import * as store from './db.js';
import { t, setLanguage, language, LANGUAGES } from './i18n.js';
import { icon, iconTile } from './icons.js';
import { illustration } from './illustrations.js';
import { parseContact } from './contact-parser.js';
import { CameraScanner, decodeImageFile, compressPhoto, cameraPermission } from './scanner.js';
import { buildXlsx, buildCsv, shareFile, fileSafe } from './export.js';
import {
  h, append, installMotion, animate, collapse, countUp, reducedMotion, toast, hud, actionSheet, openSheet,
  pushPage, popAllPages, section, fieldRow, navRow, switchRow, checklist, segmented, alertDialog, EASE_IOS
} from './ui.js';
import { RELEASES } from './whats-new.js';
import { buildShowFile, readShowFile, planMerge, encodeLeadQr, decodeLeadQr, sameShow, LEAD_QR_PREFIX } from './sharing.js';
import { readTable, detectColumns, buildEntries, findEntry, fillFromEntry } from './roster.js';
import {
  seedTags, tagName, findTag, entryLabel, normalizeEntries, namesForSharing, newTagId,
  isTagEntry, tagEntry, entryId, sameName, interestList, isLockedTag
} from './tags.js';
import { countryValue, displayCountry, countrySearchText, suggestCountries } from './countries.js';

export const APP_VERSION = '1.6.0';

/** Leads saved with tags and country codes (1.5.0) and several photos (1.6.0). Older leads are converted when the app starts. */
const LEAD_SCHEMA = 3;
const MAX_PHOTOS = 10;

/** A lead's photo ids (older leads had a single photoId). */
const photoIdsOf = (lead) => (Array.isArray(lead.photoIds) ? lead.photoIds : (lead.photoId ? [lead.photoId] : []));

/** Pause on the green "found" frame before the lead form opens. */
const SCAN_CONFIRM_MS = 700;

/* ---------- State ---------- */

const state = {
  settings: { language: 'auto', userName: '', company: '', tags: null, cameraAllowed: false, scanMode: 'badge' },
  shows: [],
  showId: null,
  leads: [],
  rosters: new Map(),
  photoUrls: new Map(),
  tab: 'capture',
  leadFilter: 'all',
  search: '',
  shown: {},
  flashId: null,
  animateBars: false
};

const $root = document.getElementById('screen');
const $navbar = document.getElementById('navbar');
const $navTitle = document.getElementById('nav-title');
const $tabbar = document.getElementById('tabbar');

/* ---------- Formatting ---------- */

const locale = () => (language() === 'cs' ? 'cs-CZ' : 'en-GB');
const fmtTime = (iso) => new Date(iso).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
const fmtDate = (iso) => new Date(iso).toLocaleDateString(locale(), { day: 'numeric', month: 'short' });
const fmtDayLong = (iso) => new Date(iso).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' });
const fmtNumber = (n) => n.toLocaleString(locale());
function dayKey(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const todayKey = () => dayKey(new Date().toISOString());
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

/* ---------- Data access ---------- */

const currentShow = () => state.shows.find((s) => s.id === state.showId) || null;
const showById = (id) => state.shows.find((s) => s.id === id) || null;
const leadsOf = (showId) => state.leads.filter((l) => l.showId === showId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
const showLeads = () => leadsOf(state.showId);
/** A tag list: 'business', 'career' or 'followups'. */
const tagList = (key) => state.settings.tags[key];
const saveTags = () => store.setSetting('tags', state.settings.tags);
const showTypeOf = (lead) => showById(lead.showId)?.type || 'business';
/** A lead's interests or follow-ups as names, in a language. */
const labels = (lead, key, lang = language()) => {
  const listKey = key === 'followups' ? 'followups' : interestList(showTypeOf(lead));
  return (lead[key] || []).map((entry) => entryLabel(entry, tagList(listKey), lang, lead.tagNames));
};
const me = () => state.settings.userName;
/** A lead that only has a badge ID and no name yet. */
const isIdOnly = (l) => l.badgeCode && !l.badgeHasDetails && !l.name;

async function loadAll() {
  const [shows, leads, settings, rosters] = await Promise.all([
    store.getAll('shows'), store.getAll('leads'), store.getAll('settings'), store.getAll('rosters')
  ]);
  const map = Object.fromEntries(settings.map((s) => [s.key, s.value]));
  state.settings.language = map.language || 'auto';
  setLanguage(state.settings.language);
  state.settings.userName = map.userName || '';
  state.settings.company = map.company || '';
  state.settings.cameraAllowed = Boolean(map.cameraAllowed);
  state.settings.scanMode = map.scanMode || 'badge';
  state.settings.readerReady = map.readerReady || '';
  state.settings.seenVersion = map.seenVersion || '';
  // 1.5.0: the old option lists are replaced by the built-in tags (once).
  const seeded = seedTags(map.tags || null, map.tagsSeeded);
  state.settings.tags = seeded.tags;
  if (seeded.changed) await Promise.all([saveTags(), store.setSetting('tagsSeeded', seeded.seeded)]);
  if (map.options) await store.remove('settings', 'options');
  state.shows = shows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  state.leads = await upgradeLeads(leads);
  // A tag someone added with a locked tag's name was folded into it: point leads there.
  const replaced = Object.entries(seeded.replaced || {});
  if (replaced.length) {
    const swap = (entries) => [...new Set((entries || []).map((e) => {
      const hit = replaced.find(([from]) => e === tagEntry(from));
      return hit ? tagEntry(hit[1]) : e;
    }))];
    const changed = state.leads.filter((l) => replaced.some(([from]) => [...(l.interests || []), ...(l.followups || [])].includes(tagEntry(from))))
      .map((l) => ({ ...l, interests: swap(l.interests), followups: swap(l.followups) }));
    await saveLeads(changed);
  }
  state.rosters = new Map(rosters.map((r) => [r.showId, r]));
  const last = map.currentShow;
  state.showId = state.shows.some((s) => s.id === last) ? last : (state.shows.at(-1)?.id || null);
}

/**
 * Bring a lead up to date: interests and follow-ups as tags where they match,
 * country as a code where it's recognised. Used for older leads and for leads
 * received from colleagues.
 */
function normalizeLead(lead, showType) {
  const names = lead.tagNames && typeof lead.tagNames === 'object' ? lead.tagNames : undefined;
  const out = {
    ...lead,
    interests: normalizeEntries(lead.interests, tagList(interestList(showType)), names),
    followups: normalizeEntries(lead.followups, tagList('followups'), names),
    schema: LEAD_SCHEMA
  };
  if (out.country) out.country = countryValue(out.country);
  delete out.tagNames;
  // One photo (before 1.6.0) becomes the first of a list; it was usually the business card.
  if (!Array.isArray(out.photoIds)) {
    out.photoIds = out.photoId ? [out.photoId] : [];
    out.cardPhotoId = out.photoId || null;
  }
  delete out.photoId;
  return out;
}

/** A lead as sent to a colleague: with the names of its own tags, so their phone can match them. */
function shareable(lead) {
  const list = tagList(interestList(showTypeOf(lead)));
  const tagNames = { ...(lead.tagNames || {}), ...namesForSharing(lead.interests, list), ...namesForSharing(lead.followups, tagList('followups')) };
  return Object.keys(tagNames).length ? { ...lead, tagNames } : lead;
}

async function upgradeLeads(leads) {
  const byShow = new Map(state.shows.map((s) => [s.id, s.type]));
  const changed = [];
  const result = leads.map((lead) => {
    if (lead.schema >= LEAD_SCHEMA) return lead;
    const updated = normalizeLead(lead, byShow.get(lead.showId) || 'business');
    changed.push(updated);
    return updated;
  });
  if (changed.length) await store.putMany(changed.map((value) => ({ store: 'leads', value })));
  return result;
}

async function selectShow(id) {
  state.showId = id;
  await store.setSetting('currentShow', id);
  render();
}

async function photoUrl(photoId) {
  if (!photoId) return null;
  if (state.photoUrls.has(photoId)) return state.photoUrls.get(photoId);
  const record = await store.get('photos', photoId);
  if (!record) return null;
  const url = URL.createObjectURL(record.blob);
  state.photoUrls.set(photoId, url);
  return url;
}

function forgetPhoto(photoId) {
  const url = state.photoUrls.get(photoId);
  if (url) URL.revokeObjectURL(url);
  state.photoUrls.delete(photoId);
}

/** An <img> whose source is filled in once the photo has been read from storage. */
function storedImage(photoId, className, alt = '') {
  const img = h('img', { class: className, alt });
  photoUrl(photoId).then((url) => { if (url) img.src = url; else img.remove(); });
  return img;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function base64ToBlob(data, type) {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: type || 'image/jpeg' });
}

async function encodePhotos(ids) {
  const out = [];
  for (const id of ids) {
    const p = await store.get('photos', id);
    if (p) out.push({ id: p.id, type: p.blob.type, data: await blobToBase64(p.blob) });
  }
  return out;
}

/** Share a file; if the browser wants a fresh tap first, offer one in a toast. */
async function deliverFile(blob, filename) {
  const result = await whileBusy(() => shareFile(blob, filename));
  if (result === 'blocked') toast(t('share.ready'), { label: t('share.share'), run: () => shareFile(blob, filename) });
  return result;
}

/** A hidden file input. onFile receives the chosen file. */
/** A hidden file picker that lets several files be chosen at once. */
function filesInput(accept, onFiles) {
  const input = h('input', { type: 'file', accept, multiple: true, class: 'visually-hidden', tabindex: '-1', 'aria-hidden': 'true' });
  input.addEventListener('change', () => {
    const files = [...(input.files || [])];
    input.value = '';
    if (files.length) onFiles(files);
  });
  return input;
}

function fileInput(accept, onFile, capture) {
  const input = h('input', { type: 'file', accept, capture, class: 'visually-hidden', tabindex: '-1', 'aria-hidden': 'true' });
  input.addEventListener('change', () => {
    const file = input.files && input.files[0];
    input.value = '';
    if (file) onFile(file);
  });
  return input;
}

function emptyState(drawing, title, body, button) {
  return h('div', { class: 'empty' },
    illustration(drawing),
    h('h2', { text: title }),
    body ? h('p', { text: body }) : null,
    button || null);
}

/* ---------- Welcome (first launch) ---------- */

function showWelcome() {
  return new Promise((resolve) => {
    let lang = state.settings.language === 'auto' ? language() : state.settings.language;
    const values = { name: '', company: state.settings.company };
    const root = h('div', { class: 'welcome', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'welcome-title' });
    let first = true;

    const draw = () => {
      setLanguage(lang);
      const nameRow = fieldRow('welcome-name', t('welcome.name'), values.name, { autocomplete: 'name', autocapitalize: 'words', placeholder: t('welcome.required'), required: true });
      const companyRow = fieldRow('welcome-company', t('settings.company'), values.company, { autocomplete: 'organization', autocapitalize: 'words', placeholder: t('welcome.optional'), enterkeyhint: 'done' });
      const nameInput = nameRow.querySelector('input');
      const companyInput = companyRow.querySelector('input');
      const go = h('button', { type: 'button', class: 'button prominent', text: t('welcome.continue'), disabled: !values.name.trim(), onClick: finish });
      nameInput.addEventListener('input', () => { values.name = nameInput.value; go.disabled = !values.name.trim(); });
      companyInput.addEventListener('input', () => { values.company = companyInput.value; });
      nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); companyInput.focus(); } });
      companyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (!go.disabled) finish(); } });

      root.textContent = '';
      root.className = `welcome${first ? ' stagger' : ''}`;
      append(root, [
        h('div', { class: 'hero' }, illustration('stand'), h('h1', { id: 'welcome-title', text: t('welcome.title') }), h('p', { text: t('welcome.body') })),
        section(t('welcome.you'), [nameRow, companyRow], t('welcome.name.footer')),
        section(t('settings.language'), [h('div', { class: 'row segment-row' },
          segmented(LANGUAGES.filter((l) => l.code !== 'auto').map((l) => ({ value: l.code, label: l.label })), lang, (v) => { lang = v; first = false; draw(); }, t('settings.language')))]),
        h('div', { class: 'continue' }, go)
      ]);
    };

    async function finish() {
      const name = values.name.trim();
      if (!name) return;
      state.settings.userName = name;
      state.settings.company = values.company.trim();
      state.settings.language = lang;
      // A new install has nothing to catch up on in What's New.
      state.settings.seenVersion = APP_VERSION;
      await Promise.all([store.setSetting('userName', name), store.setSetting('company', state.settings.company), store.setSetting('language', lang), store.setSetting('seenVersion', APP_VERSION)]);
      // Leads saved before names existed (version 1.0) were all captured on this phone.
      const unnamed = state.leads.filter((l) => !l.capturedBy).map((l) => ({ ...l, capturedBy: name }));
      if (unnamed.length) {
        await store.putMany(unnamed.map((value) => ({ store: 'leads', value })));
        const byId = new Map(unnamed.map((l) => [l.id, l]));
        state.leads = state.leads.map((l) => byId.get(l.id) || l);
      }
      setLanguage(lang);
      renderTabbar();
      render();
      root.classList.add('leaving');
      setTimeout(() => { root.remove(); document.documentElement.classList.remove('locked'); resolve(); }, reducedMotion() ? 50 : 450);
    }

    draw();
    document.body.append(root);
    // The app underneath must not scroll while the welcome screen covers it.
    document.documentElement.classList.add('locked');
  });
}

/* ---------- Shows ---------- */

function openShowEditor(show) {
  const draft = { name: show?.name || '', type: show?.type || 'business' };
  let dirty = false;
  let logoBlob = null;
  let removeLogo = false;

  const nameInput = h('input', {
    id: 'show-name', type: 'text', value: draft.name, placeholder: t('show.name.placeholder'),
    autocomplete: 'off', autocapitalize: 'words', enterkeyhint: 'done'
  });

  const logoHost = h('div');
  const logoInput = fileInput('image/*', async (file) => {
    try { logoBlob = await compressPhoto(file, { maxSide: 600, keepTransparency: true }); removeLogo = false; dirty = true; drawLogo(); } catch { toast(t('photo.unreadable')); }
  });
  async function drawLogo() {
    logoHost.textContent = '';
    let url = null;
    if (logoBlob) url = URL.createObjectURL(logoBlob);
    else if (show?.logoId && !removeLogo) url = await photoUrl(show.logoId);
    const rows = url
      ? [
        h('div', { class: 'row' }, h('img', { class: 'photo-thumb logo', src: url, alt: '' }), h('span', { class: 'row-label', text: t('show.logo.current') })),
        h('button', { type: 'button', class: 'row action', text: t('show.logo.replace'), onClick: () => logoInput.click() }),
        h('button', { type: 'button', class: 'row destructive-text', text: t('show.logo.remove'), onClick: () => { logoBlob = null; removeLogo = true; dirty = true; drawLogo(); } })
      ]
      : [h('button', { type: 'button', class: 'row action', onClick: () => logoInput.click() }, icon('image', 'row-chevron'), h('span', { class: 'row-label', text: t('show.logo.add') }))];
    logoHost.append(section(t('show.logo'), rows, t('show.logo.footer')));
  }

  const content = [
    section(null, [h('div', { class: 'row field' }, h('label', { for: 'show-name', text: t('show.name') }), nameInput)]),
    section(t('show.type'), [h('div', { class: 'row segment-row' },
      segmented([
        { value: 'business', label: t('show.type.business') },
        { value: 'career', label: t('show.type.career') }
      ], draft.type, (v) => { draft.type = v; dirty = true; }, t('show.type')))]),
    logoHost,
    logoInput
  ];

  if (show) {
    content.push(rosterSection(show));
    content.push(section(null, [h('button', {
      type: 'button', class: 'row destructive', text: t('show.delete'),
      onClick: async () => {
        const count = leadsOf(show.id).length;
        const ok = await actionSheet({ message: t('show.delete.confirm', { name: show.name, count }), actions: [{ label: t('common.delete'), destructive: true, value: true }] });
        if (!ok) return;
        await store.removeShow(show.id);
        state.shows = state.shows.filter((s) => s.id !== show.id);
        state.leads = state.leads.filter((l) => l.showId !== show.id);
        state.rosters.delete(show.id);
        sheet.close();
        if (state.showId === show.id) await selectShow(state.shows.at(-1)?.id || null); else render();
      }
    })]));
  }

  const save = async () => {
    const name = nameInput.value.trim();
    if (!name) { nameInput.focus(); animate(nameInput.closest('.group'), [{ transform: 'translateX(-6px)' }, { transform: 'translateX(5px)' }, { transform: 'none' }], { duration: 300 }); return; }
    const record = show ? { ...show, name, type: draft.type } : { id: store.newId(), name, type: draft.type, createdAt: new Date().toISOString() };
    const writes = [];
    if (logoBlob) {
      if (record.logoId) { await store.remove('photos', record.logoId); forgetPhoto(record.logoId); }
      record.logoId = store.newId();
      writes.push({ store: 'photos', value: { id: record.logoId, blob: logoBlob } });
    } else if (removeLogo && record.logoId) {
      await store.remove('photos', record.logoId);
      forgetPhoto(record.logoId);
      delete record.logoId;
    }
    writes.push({ store: 'shows', value: record });
    await store.putMany(writes);
    state.shows = show ? state.shows.map((s) => (s.id === show.id ? record : s)) : [...state.shows, record];
    sheet.close();
    if (!show) await selectShow(record.id); else render();
  };
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
  nameInput.addEventListener('input', () => { dirty = true; });
  const sheet = openSheet({ title: show ? t('show.edit') : t('show.new'), confirmLabel: t('common.save'), onConfirm: save, content, isDirty: () => dirty });
  drawLogo();
  if (!show) setTimeout(() => nameInput.focus(), 450);
}

/** The organiser's lead list for a show: import, re-import, remove. */
function rosterSection(show) {
  const host = h('div');
  const input = fileInput('.csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', async (file) => {
    if (await importRoster(show, file)) draw();
  });
  function draw() {
    host.textContent = '';
    const roster = state.rosters.get(show.id);
    const rows = roster
      ? [
        h('div', { class: 'row' }, h('span', { class: 'row-label' }, t('roster.loaded', { count: fmtNumber(roster.entries.length) }),
          h('span', { class: 'row-sub', text: `${roster.fileName} · ${fmtDate(roster.importedAt)}` }))),
        h('button', { type: 'button', class: 'row action', onClick: () => input.click() }, icon('listImport', 'row-chevron'), h('span', { class: 'row-label', text: t('roster.reimport') })),
        h('button', {
          type: 'button', class: 'row destructive-text', text: t('roster.remove'),
          onClick: async () => {
            const ok = await actionSheet({ message: t('roster.remove.confirm'), actions: [{ label: t('roster.remove'), destructive: true, value: true }] });
            if (!ok) return;
            await store.remove('rosters', show.id);
            state.rosters.delete(show.id);
            draw();
          }
        })
      ]
      : [h('button', { type: 'button', class: 'row action', onClick: () => input.click() }, icon('listImport', 'row-chevron'), h('span', { class: 'row-label', text: t('roster.import') }))];
    host.append(section(t('roster.title'), rows, t('roster.footer')), input);
  }
  draw();
  return host;
}

/** Read the organiser's list, store the useful columns and fill in badge-only leads. */
async function importRoster(show, file) {
  let rows;
  try {
    rows = await readTable(file);
  } catch (err) {
    toast(err && err.message === 'old-excel' ? t('roster.oldExcel') : t('roster.unreadable'));
    return false;
  }
  if (rows.length < 2) { toast(t('roster.empty')); return false; }
  const idOnly = leadsOf(show.id).filter((l) => l.badgeCode && !l.badgeHasDetails);
  const detected = detectColumns(rows, idOnly.map((l) => l.badgeCode));
  if (detected.columns.code === undefined) {
    const choice = await actionSheet({
      message: t('roster.whichColumn'),
      actions: detected.header.slice(0, 15).map((name, i) => ({ label: name || t('roster.column', { n: i + 1 }), value: String(i) }))
    });
    if (choice === null) return false;
    detected.columns.code = Number(choice);
  }
  const entries = buildEntries(rows, detected);
  if (!entries.length) { toast(t('roster.empty')); return false; }
  const roster = { showId: show.id, fileName: String(file.name || '').slice(0, 120), importedAt: new Date().toISOString(), entries };
  const career = show.type === 'career';
  const updates = [];
  for (const lead of idOnly) {
    const entry = findEntry(entries, lead.badgeCode);
    const filled = entry && fillFromEntry(lead, entry, career);
    if (filled) updates.push({ ...filled, updatedAt: new Date().toISOString() });
  }
  await store.putMany([{ store: 'rosters', value: roster }, ...updates.map((value) => ({ store: 'leads', value }))]);
  state.rosters.set(show.id, roster);
  const byId = new Map(updates.map((u) => [u.id, u]));
  state.leads = state.leads.map((l) => byId.get(l.id) || l);
  hud(t('roster.done'));
  toast(idOnly.length
    ? t('roster.matched', { matched: updates.length, total: idOnly.length })
    : t('roster.stored', { count: fmtNumber(entries.length) }));
  render();
  return true;
}

async function openShowPicker() {
  const show = currentShow();
  const choice = await actionSheet({
    actions: [
      ...state.shows.slice().reverse().map((s) => ({ label: s.name + (s.id === state.showId ? ' ✓' : ''), value: s.id })),
      ...(show ? [{ label: t('show.editNamed', { name: show.name }), value: '__edit' }] : []),
      { label: t('show.new'), value: '__new' }
    ]
  });
  if (choice === '__new') openShowEditor(null);
  else if (choice === '__edit') openShowEditor(show);
  else if (choice) selectShow(choice);
}

/* ---------- Lead editor ---------- */

/**
 * Lead fields a business card can fill, for each show type (card field → lead field).
 */
const CARD_FIELDS = {
  business: { name: 'name', company: 'company', jobTitle: 'jobTitle', country: 'country', email: 'email', phone: 'phone' },
  career: { name: 'name', company: 'school', email: 'email', phone: 'phone', linkedin: 'linkedin' }
};

/**
 * Country suggestions under the Country field, as you type. The best match is
 * highlighted; Enter takes it (or keeps the text if nothing matches) and moves on.
 */
function countrySuggestions(input, onDone, onChange) {
  const box = h('div', { class: 'suggest', role: 'listbox', 'aria-label': t('lead.country.suggestions'), hidden: true });
  input.closest('.row').after(box);
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  let items = [];
  const hide = () => { items = []; box.hidden = true; box.replaceChildren(); input.setAttribute('aria-expanded', 'false'); };
  const take = (item) => {
    input.value = item.name;
    hide();
    onChange();
    onDone();
  };
  const show = () => {
    const typed = input.value.trim();
    items = typed ? suggestCountries(typed, language(), 4) : [];
    // Nothing to suggest once the field already holds a country's full name.
    if (items.length && sameName(items[0].name, typed)) items = [];
    if (!items.length) { hide(); return; }
    box.replaceChildren(...items.map((item, i) => {
      const row = h('button', { type: 'button', class: `row suggest-row${i === 0 ? ' active' : ''}`, role: 'option', 'aria-selected': String(i === 0), tabindex: '-1' },
        h('span', { class: 'suggest-pad', 'aria-hidden': 'true' }), h('span', { class: 'row-label', text: item.name }));
      row.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the keyboard open
      row.addEventListener('click', () => take(item));
      return row;
    }));
    box.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  };
  input.addEventListener('input', show);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (items.length) take(items[0]); else onDone();
    } else if (e.key === 'Escape') hide();
  });
  input.addEventListener('blur', () => setTimeout(hide, 120));
}

/**
 * @param {object|null} lead existing lead, or null for a new one
 * @param {object} [prefill] values for a new lead (from a scan or a colleague)
 * @param {{photoBlob?: Blob, fromCard?: boolean}} [extras] a photo to attach, and whether the details were read from a business card
 */
function openLeadEditor(lead, prefill, extras = {}) {
  const isNew = !lead;
  const showId = lead ? lead.showId : (prefill?.showId || state.showId);
  const show = showById(showId);
  if (!show) return;
  const type = show.type;
  const data = lead ? structuredClone(lead) : {
    id: store.newId(), showId, priority: 'warm', interests: [], followups: [],
    consent: false, followedUp: false, capturedBy: me(), ...prefill
  };
  data.showId = showId;
  const interests = new Set(data.interests || []);
  const followups = new Set(data.followups || []);
  let priority = data.priority || 'warm';
  // Photos: up to MAX_PHOTOS. A business card photo, if any, comes first and is
  // the one "Fill In from Business Card" reads.
  const photos = photoIdsOf(data).map((id) => ({ id, card: id === (data.cardPhotoId ?? data.photoId) }));
  if (extras.photoBlob) photos.unshift({ blob: extras.photoBlob, card: true });
  const removedPhotos = [];
  let dirty = Boolean(prefill);
  const markDirty = () => { dirty = true; };

  const fields = type === 'career'
    ? [
      ['name', t('lead.name'), { autocapitalize: 'words', autocomplete: 'off' }],
      ['school', t('lead.school'), { autocapitalize: 'words' }],
      ['field', t('lead.field')],
      ['year', t('lead.year')],
      ['email', t('lead.email'), { type: 'email', inputmode: 'email', autocapitalize: 'none' }],
      ['phone', t('lead.phone'), { type: 'tel', inputmode: 'tel' }],
      ['linkedin', t('lead.linkedin'), { type: 'url', inputmode: 'url', autocapitalize: 'none' }]
    ]
    : [
      ['name', t('lead.name'), { autocapitalize: 'words' }],
      ['company', t('lead.company'), { autocapitalize: 'words' }],
      ['jobTitle', t('lead.jobTitle')],
      ['country', t('lead.country'), { autocapitalize: 'words' }],
      ['email', t('lead.email'), { type: 'email', inputmode: 'email', autocapitalize: 'none' }],
      ['phone', t('lead.phone'), { type: 'tel', inputmode: 'tel' }]
    ];

  const errorEl = h('p', { class: 'error', role: 'alert', hidden: true });
  const photoRowHost = h('div');
  const photoSrc = async (p) => (p.blob ? (p.url ||= URL.createObjectURL(p.blob)) : photoUrl(p.id));
  const cardPhoto = () => photos.find((p) => p.card) || photos[0] || null;
  /** Add photos (shrunk to save space); a business card photo goes first. */
  const addPhotos = async (files, card = false) => {
    let added = 0;
    for (const file of files) {
      if (photos.length >= MAX_PHOTOS) { toast(t('photos.limit', { max: MAX_PHOTOS })); break; }
      try {
        const entry = { blob: await compressPhoto(file), card };
        if (card) { for (const p of photos) p.card = false; photos.unshift(entry); } else photos.push(entry);
        added++;
      } catch {
        toast(t('photo.unreadable'));
      }
    }
    if (added) { markDirty(); renderPhoto(); }
    return added > 0;
  };
  const removePhotoEntry = (p) => {
    const at = photos.indexOf(p);
    if (at < 0) return;
    photos.splice(at, 1);
    if (p.id) removedPhotos.push(p.id);
    if (p.url) URL.revokeObjectURL(p.url);
    markDirty();
    renderPhoto();
  };
  const photoInput = filesInput('image/*', (files) => addPhotos(files));
  // After an ID-only badge: photograph the card, then read it.
  const cardInput = fileInput('image/*', async (file) => {
    if (!(await addPhotos([file], true))) return;
    if (callout) collapse(callout, () => callout.remove());
    fillFromCard();
  }, 'environment');

  /** Read the business card photo and fill in fields that are still empty. */
  let reading = false;
  async function fillFromCard() {
    if (reading) return;
    const card = cardPhoto();
    const blob = card && (card.blob || (await store.get('photos', card.id))?.blob);
    if (!blob) return;
    reading = true;
    renderPhoto();
    try {
      const { readLines } = await import('./card-reader.js');
      const { parseCard } = await import('./card-parser.js');
      const { fields: found } = parseCard(await readLines(blob), { language: language() });
      let filled = 0;
      for (const [from, to] of Object.entries(CARD_FIELDS[type])) {
        const input = document.getElementById(`lead-${to}`);
        if (!input || input.value.trim() || !found[from]) continue;
        input.value = found[from];
        filled++;
        animate(input.closest('.row'), [{ backgroundColor: 'var(--tint-soft)' }, { backgroundColor: 'transparent' }], { duration: 1400, easing: 'ease-out' });
      }
      if (filled) markDirty();
      toast(filled ? t('card.filled', { count: filled }) : t('card.nothingNew'));
    } catch {
      toast(t('card.failed'));
    } finally {
      reading = false;
      renderPhoto();
    }
  }

  function renderPhoto() {
    const rows = [];
    if (photos.length) {
      const strip = h('div', { class: 'photo-strip', role: 'list' }, photos.map((p, i) => {
        const img = h('img', { alt: '' });
        photoSrc(p).then((url) => { if (url) img.src = url; });
        const label = p.card ? t('photos.card') : t('photos.photo', { n: i + 1 });
        return h('button', {
          type: 'button', class: 'photo-tile', role: 'listitem', 'aria-label': label,
          onClick: async () => viewPhoto(await photoSrc(p), { label, onDelete: () => removePhotoEntry(p) })
        }, img, p.card ? h('span', { class: 'photo-badge', 'aria-hidden': 'true' }, icon('scanText')) : null);
      }));
      rows.push(h('div', { class: 'row photo-row' }, strip));
      rows.push(h('button', { type: 'button', class: 'row action', disabled: reading, onClick: fillFromCard },
        icon('scanText', 'row-chevron'), h('span', { class: 'row-label', text: reading ? t('card.reading') : t('card.fill') })));
    }
    if (photos.length < MAX_PHOTOS) {
      rows.push(h('button', { type: 'button', class: 'row action', onClick: () => photoInput.click() },
        icon('camera', 'row-chevron'), h('span', { class: 'row-label', text: t('lead.photo.add') })));
    }
    photoRowHost.replaceChildren(section(t('lead.photos'), rows, t('lead.photos.footer', { count: photos.length, max: MAX_PHOTOS })));
  }

  const content = [];

  // Details read from a business card: ask for a quick check.
  // Badge that only holds an ID: offer a business card photo straight away.
  let callout = null;
  if (isNew && extras.fromCard) {
    callout = h('div', { class: 'callout' }, iconTile('scanText', 'brand'),
      h('h3', { text: t('card.read.title') }), h('p', { text: t('card.read.body') }));
    content.push(callout);
  } else if (isNew && data.badgeCode && !data.badgeHasDetails && !photos.length) {
    callout = data.matchedFromList
      ? h('div', { class: 'callout' }, iconTile('listImport', 'brand'),
        h('h3', { text: t('lead.matched.title') }), h('p', { text: t('lead.matched.body') }))
      : h('div', { class: 'callout' }, iconTile('camera', 'orange'),
        h('h3', { text: t('lead.idOnly.title') }), h('p', { text: t('lead.idOnly.body') }),
        h('button', { type: 'button', class: 'callout-button', onClick: () => { loadCardReader(); cardInput.click(); } }, icon('camera'), t('lead.idOnly.photo')));
    content.push(callout);
  }

  if (isNew && !prefill) {
    content.push(section(null, [h('button', {
      type: 'button', class: 'row action',
      onClick: () => { sheet.close(); setTimeout(openScanner, 200); }
    }, icon('qr', 'row-chevron'), h('span', { class: 'row-label', text: t('capture.scan') }))]));
  }
  const contactRows = fields.map(([key, label, opts]) => fieldRow(`lead-${key}`, label, key === 'country' ? displayCountry(data.country, language()) : data[key], opts));
  content.push(section(type === 'career' ? t('lead.section.student') : t('lead.section.contact'), contactRows));
  // Enter moves on to the next field; in Country it first takes the highlighted suggestion.
  const inputs = contactRows.map((row) => row.querySelector('input'));
  const focusAfter = (input) => {
    const next = inputs[inputs.indexOf(input) + 1];
    if (next) next.focus(); else input.blur();
  };
  for (const input of inputs) {
    if (input.id === 'lead-country') countrySuggestions(input, () => focusAfter(input), markDirty);
    else input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); focusAfter(input); } });
  }
  content.push(errorEl);
  const tagRows = (listKey, selected) => {
    const list = tagList(listKey);
    return checklist(list.map((tag) => ({ value: tagEntry(tag.id), label: tagName(tag, language()) })), selected, markDirty,
      (entry) => entryLabel(entry, list, language(), data.tagNames));
  };
  content.push(section(type === 'career' ? t('lead.interests.career') : t('lead.interests.business'), tagRows(interestList(type), interests)));
  content.push(section(t('lead.followups'), tagRows('followups', followups)));
  content.push(section(t('lead.priority'), [h('div', { class: 'row segment-row' },
    segmented([
      { value: 'hot', label: t('lead.priority.hot') },
      { value: 'warm', label: t('lead.priority.warm') },
      { value: 'cold', label: t('lead.priority.cold') }
    ], priority, (v) => { priority = v; markDirty(); }, t('lead.priority')))]));
  content.push(section(t('lead.notes'), [h('div', { class: 'row textarea' },
    h('textarea', { id: 'lead-notes', 'aria-label': t('lead.notes'), placeholder: t('lead.notes.placeholder'), text: data.notes || '' }))]));

  const statusRows = [switchRow('lead-consent', t('lead.consent'), data.consent)];
  if (!isNew) statusRows.push(switchRow('lead-followed', t('lead.followedUp'), data.followedUp));
  const company = state.settings.company.trim();
  content.push(section(null, statusRows, company ? t('lead.consent.footer.company', { company }) : t('lead.consent.footer.generic')));

  content.push(photoRowHost, photoInput, cardInput);

  // The raw code is shown only for badges that carry an ID instead of contact details.
  if (data.badgeCode && !data.badgeHasDetails) {
    content.push(section(t('lead.badge'), [h('div', { class: 'row' }, h('span', { class: 'row-label', text: data.badgeCode }))],
      t('lead.badge.footer')));
  }
  if (!isNew) {
    content.push(section(null, [h('button', { type: 'button', class: 'row action', onClick: () => openHandover(data) },
      icon('qr', 'row-chevron'), h('span', { class: 'row-label', text: t('handover.title') }))], t('handover.footer')));
    const added = `${fmtDate(data.createdAt)} ${fmtTime(data.createdAt)}`;
    content.push(h('p', { class: 'section-footer centered', text: data.capturedBy ? t('lead.addedBy', { date: added, name: data.capturedBy }) : t('lead.added', { date: added }) }));
    content.push(section(null, [h('button', {
      type: 'button', class: 'row destructive', text: t('lead.delete'),
      onClick: async () => {
        const ok = await actionSheet({ message: t('lead.delete.confirm'), actions: [{ label: t('lead.delete'), destructive: true, value: true }] });
        if (!ok) return;
        await store.remove('leads', data.id);
        for (const id of photoIdsOf(data)) { await store.remove('photos', id); forgetPhoto(id); }
        state.leads = state.leads.filter((l) => l.id !== data.id);
        sheet.close();
        toast(t('lead.deleted'));
        const row = $root.querySelector(`[data-lead-id="${CSS.escape(data.id)}"]`);
        await collapse(row);
        render();
      }
    })]));
  } else if (data.capturedBy && data.capturedBy !== me()) {
    content.push(h('p', { class: 'section-footer centered', text: t('lead.from', { name: data.capturedBy }) }));
  }

  const save = async () => {
    const value = (id) => (document.getElementById(id)?.value || '').trim();
    for (const [key] of fields) data[key] = value(`lead-${key}`);
    if ('country' in data) data.country = countryValue(data.country);
    data.notes = value('lead-notes');
    if (!(data.name || data.company || data.school || data.email || data.phone || data.badgeCode)) {
      errorEl.textContent = t('lead.required');
      errorEl.hidden = false;
      document.getElementById('lead-name').focus();
      return;
    }
    if (data.email && !isEmail(data.email)) {
      errorEl.textContent = t('lead.emailInvalid');
      errorEl.hidden = false;
      document.getElementById('lead-email').focus();
      return;
    }
    errorEl.hidden = true;
    data.interests = [...interests];
    data.followups = [...followups];
    data.schema = LEAD_SCHEMA;
    data.priority = priority;
    data.consent = document.getElementById('lead-consent').checked;
    if (!isNew) data.followedUp = document.getElementById('lead-followed').checked;
    const now = new Date().toISOString();
    data.updatedAt = now;
    if (!data.createdAt) data.createdAt = now;
    if (!data.capturedBy) data.capturedBy = me();

    const writes = [];
    for (const p of photos) {
      if (p.id) continue;
      p.id = store.newId();
      writes.push({ store: 'photos', value: { id: p.id, blob: p.blob } });
    }
    for (const id of removedPhotos) { await store.remove('photos', id); forgetPhoto(id); }
    data.photoIds = photos.map((p) => p.id);
    data.cardPhotoId = photos.find((p) => p.card)?.id || null;
    delete data.photoId;
    writes.push({ store: 'leads', value: data });
    await store.putMany(writes);
    state.leads = isNew ? [...state.leads, data] : state.leads.map((l) => (l.id === data.id ? data : l));
    if (isNew) {
      store.requestPersistence();
      state.flashId = data.id;
      if (data.showId !== state.showId) { state.showId = data.showId; store.setSetting('currentShow', data.showId); }
    }
    sheet.close();
    if (isNew) hud(t('lead.saved')); else toast(t('lead.updated'));
    render();
  };

  const sheet = openSheet({ title: isNew ? t('lead.new') : t('lead.edit'), confirmLabel: t('common.save'), onConfirm: save, content, isDirty: () => dirty });
  sheet.body.addEventListener('input', markDirty);
  sheet.body.addEventListener('change', markDirty);
  renderPhoto();
}

/** Show a photo full screen. Tap anywhere to close; onDelete adds a Delete button. */
function viewPhoto(url, { label = '', onDelete } = {}) {
  if (!url) return;
  const close = () => animate(view, [{ opacity: 1 }, { opacity: 0 }], { duration: 200, easing: 'ease' }).then(() => view.remove());
  const view = h('div', { class: 'photo-view', role: 'dialog', 'aria-modal': 'true', 'aria-label': label || null, onClick: close },
    h('img', { src: url, alt: label }),
    h('button', { type: 'button', class: 'icon-button glass close', 'aria-label': t('common.close'), onClick: close }, icon('close')),
    onDelete ? h('button', {
      type: 'button', class: 'button glass destructive photo-delete',
      onClick: (e) => { e.stopPropagation(); onDelete(); close(); }
    }, icon('trash'), t('photos.delete')) : null);
  document.body.append(view);
}

/* ---------- Hand a lead to a colleague by QR code ---------- */

async function openHandover(lead) {
  const show = showById(lead.showId);
  let svg;
  let shortened = false;
  try {
    const { qrSvg } = await import('./qr-code.js');
    const encoded = encodeLeadQr(shareable(lead), show);
    shortened = encoded.shortened;
    svg = qrSvg(encoded.text, 'M');
  } catch {
    toast(t('handover.tooLong'));
    return;
  }
  svg.setAttribute('aria-label', t('handover.title'));
  const who = lead.name || lead.company || lead.school || lead.email || lead.phone || lead.badgeCode;
  openSheet({
    title: t('handover.title'),
    content: [
      h('div', { class: 'qr-card' }, svg),
      h('div', { class: 'sheet-intro' }, h('h3', { text: who }), h('p', { text: t('handover.body') })),
      shortened ? h('p', { class: 'section-footer centered', text: t('handover.shortened') }) : null,
      h('p', { class: 'section-footer centered', text: t('handover.noPhotos') })
    ]
  });
}

async function receiveLead(decoded) {
  if (!decoded) { toast(t('handover.invalid')); return; }
  const existing = state.leads.find((l) => l.id === decoded.lead.id);
  if (existing) { toast(t('handover.already')); openLeadEditor(existing); return; }
  let target = state.shows.find((s) => sameShow(s, { id: '', ...decoded.show })) || currentShow();
  if (!target) {
    target = { id: store.newId(), name: decoded.show.name || t('show.untitled'), type: decoded.show.type, createdAt: new Date().toISOString() };
    await store.put('shows', target);
    state.shows = [...state.shows, target];
    await selectShow(target.id);
  }
  toast(t('handover.received', { name: decoded.lead.capturedBy || t('merge.colleague') }));
  openLeadEditor(null, { ...normalizeLead(decoded.lead, target.type), showId: target.id });
}

/* ---------- Scanner ---------- */

function platform() {
  const ua = navigator.userAgent;
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
  return 'other';
}

/** Start loading the business card reader in the background (it takes a moment the first time). */
function loadCardReader() {
  import('./card-reader.js').then((m) => m.loadReader()).catch(() => { /* tried again when needed */ });
}

/** Turn what was read from a business card into lead values for this show type. */
function cardPrefill(found, showType) {
  const prefill = {};
  for (const [from, to] of Object.entries(CARD_FIELDS[showType])) if (found[from]) prefill[to] = found[from];
  return prefill;
}

function canvasToBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/jpeg', 0.85));
}

/**
 * The camera screen, with two modes:
 * - badge: reads QR codes on badges continuously
 * - card: photograph a business card and read the text on it
 */
async function openScanner() {
  if (!currentShow()) return;
  let mode = state.settings.scanMode === 'card' ? 'card' : 'badge';
  const video = h('video', { playsinline: true, muted: true, autoplay: true, 'aria-hidden': 'true' });
  const frame = h('div', { class: `frame searching hidden${mode === 'card' ? ' card' : ''}`, 'aria-hidden': 'true' });
  const hint = h('p', { class: 'hint', role: 'status', text: t('scan.starting') });
  const flash = h('div', { class: 'flash', 'aria-hidden': 'true' });
  const panelHost = h('div');
  let closed = false;
  let found = false;
  let blocked = false;
  let live = false;
  let reading = false;
  let permission = null;

  const hintFor = () => (mode === 'card' ? t('scan.card.hint') : t('scan.hint'));
  const title = h('h2', { text: mode === 'card' ? t('scan.title.card') : t('scan.title') });

  const photoPicker = fileInput('image/*', async (file) => {
    if (mode === 'card') {
      try { readCard(await compressPhoto(file, { maxSide: 2000 }), null); } catch { toast(t('photo.unreadable')); }
      return;
    }
    hint.textContent = t('scan.reading');
    const text = await decodeImageFile(file);
    if (text) confirmFound(text, null);
    else hint.textContent = t('scan.notFound');
  }, 'environment');

  const shutter = h('button', { type: 'button', class: 'shutter', 'aria-label': t('scan.card.capture'), hidden: mode !== 'card', onClick: () => captureCard() });
  const photoLabel = h('span', { text: mode === 'card' ? t('scan.card.choose') : t('scan.photo') });
  // In card mode the photo button offers the iPhone's own camera or the photo library.
  const photoButton = h('button', { type: 'button', class: 'text-button', onClick: () => photoPicker.click() }, photoLabel);
  const modes = segmented([
    { value: 'badge', label: t('scan.mode.badge') },
    { value: 'card', label: t('scan.mode.card') }
  ], mode, (value) => setMode(value), t('scan.mode'));
  modes.classList.add('scan-modes');

  const overlay = h('div', { class: 'scanner', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('scan.title') },
    video, flash, frame, panelHost,
    h('div', { class: 'top' },
      title,
      h('button', { type: 'button', class: 'icon-button glass', 'aria-label': t('common.close'), onClick: () => close() }, icon('close'))),
    h('div', { class: 'bottom' }, hint, shutter, modes, photoButton, photoPicker)
  );

  const scanner = new CameraScanner(video, (text, corners) => confirmFound(text, corners));
  scanner.paused = mode === 'card';

  function setMode(value) {
    if (value === mode || found || reading) return;
    mode = value;
    state.settings.scanMode = value;
    store.setSetting('scanMode', value);
    scanner.paused = value === 'card';
    frame.classList.toggle('card', value === 'card');
    shutter.hidden = value !== 'card';
    photoLabel.textContent = value === 'card' ? t('scan.card.choose') : t('scan.photo');
    title.textContent = value === 'card' ? t('scan.title.card') : t('scan.title');
    photoPicker.toggleAttribute('capture', value !== 'card');
    if (live) hint.textContent = hintFor();
    if (value === 'card') loadCardReader();
  }
  photoPicker.toggleAttribute('capture', mode !== 'card');
  if (mode === 'card') loadCardReader();

  function onVisible() {
    if (document.visibilityState !== 'visible' || !blocked || closed) return;
    cameraPermission().then((p) => { if (!p || p.state !== 'denied') startCamera(); });
  }
  document.addEventListener('visibilitychange', onVisible);

  function close(after) {
    if (closed) return;
    closed = true;
    scanner.stop();
    document.removeEventListener('visibilitychange', onVisible);
    if (permission) permission.onchange = null;
    document.documentElement.classList.remove('locked');
    animate(overlay, [{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: 'ease' }).then(() => {
      overlay.remove();
      if (after) after();
    });
  }

  function showPanel(children) {
    panelHost.textContent = '';
    panelHost.append(h('div', { class: 'panel' }, children));
    frame.classList.add('hidden');
  }

  function showPrimer() {
    hint.textContent = '';
    showPanel([
      illustration('camera'),
      h('h3', { text: t('camera.primer.title') }),
      h('p', { text: t('camera.primer.body') }),
      h('button', { type: 'button', class: 'button prominent', onClick: startCamera }, t('camera.primer.allow'))
    ]);
  }

  function showBlocked() {
    blocked = true;
    hint.textContent = '';
    const os = platform();
    const steps = [1, 2, 3].map((n) => t(`camera.steps.${os}.${n}`, { site: location.host })).filter((s) => !s.startsWith('camera.steps'));
    showPanel([
      illustration('camera'),
      h('h3', { text: t('camera.blocked.title') }),
      h('p', { text: t('camera.blocked.body') }),
      steps.length ? h('ol', null, steps.map((s) => h('li', { text: s }))) : null,
      h('button', { type: 'button', class: 'button prominent', onClick: startCamera }, t('camera.blocked.retry'))
    ]);
  }

  async function startCamera() {
    if (closed || found) return;
    hint.textContent = t('scan.starting');
    const result = await scanner.start();
    if (closed) { scanner.stop(); return; }
    if (result === 'ok') {
      blocked = false;
      panelHost.textContent = '';
      if (!state.settings.cameraAllowed) { state.settings.cameraAllowed = true; store.setSetting('cameraAllowed', true); }
      // Show the picture only once the first full-size frame is ready, then fade it in.
      scanner.whenShowing(() => {
        if (closed) return;
        live = true;
        video.classList.add('live');
        frame.classList.remove('hidden');
        if (!found && !reading) hint.textContent = hintFor();
      });
    } else if (result === 'denied') {
      hint.textContent = '';
      const panel = panelHost.querySelector('.panel');
      if (blocked && panel) animate(panel, [{ transform: 'translate(-50%, -54%) translateX(-8px)' }, { transform: 'translate(-50%, -54%) translateX(6px)' }, { transform: 'translate(-50%, -54%)' }], { duration: 320 });
      else showBlocked();
    } else {
      hint.textContent = t('scan.noCamera');
    }
  }

  /** The frame's area in video pixels (the picture is scaled to cover the screen). */
  function frameInVideo(margin) {
    const box = overlay.getBoundingClientRect();
    const r = frame.getBoundingClientRect();
    const scale = Math.max(box.width / video.videoWidth, box.height / video.videoHeight);
    const ox = (box.width - video.videoWidth * scale) / 2;
    const oy = (box.height - video.videoHeight * scale) / 2;
    const mx = r.width * margin;
    const my = r.height * margin;
    return { x: (r.left - mx - ox) / scale, y: (r.top - my - oy) / scale, width: (r.width + mx * 2) / scale, height: (r.height + my * 2) / scale };
  }

  async function captureCard() {
    if (!live || reading || found) return;
    reading = true;
    shutter.disabled = true;
    const canvas = await scanner.captureSharpest(frameInVideo(0.12));
    reading = false;
    scanner.freeze();
    if (!reducedMotion()) animate(flash, [{ opacity: 0.85 }, { opacity: 0 }], { duration: 320, easing: 'ease-out' });
    readCard(await canvasToBlob(canvas), canvas);
  }

  /** Read a business card photo; open the lead form with what was found. */
  async function readCard(blob, canvas) {
    if (reading || found || closed) return;
    reading = true;
    overlay.classList.add('busy');
    shutter.disabled = true;
    hint.textContent = t('card.reading');
    try {
      const reader = await import('./card-reader.js');
      const { parseCard } = await import('./card-parser.js');
      await reader.loadReader((m) => {
        if (/loading|initializ/i.test(m.status || '') && m.progress < 1) hint.textContent = t('card.preparing');
      });
      hint.textContent = t('card.reading');
      const { fields: read, found: count } = parseCard(await reader.readLines(canvas || blob), { language: language() });
      if (closed) return;
      if (!count) throw new Error('nothing');
      found = true;
      if (navigator.vibrate) navigator.vibrate(35);
      overlay.classList.add('done');
      hint.textContent = t('card.done');
      frame.classList.remove('searching', 'hidden');
      frame.classList.add('success');
      const r = frame.getBoundingClientRect();
      const check = h('div', { class: 'scan-check', 'aria-hidden': 'true' }, icon('check'));
      check.style.setProperty('--cx', `${r.left + r.width / 2}px`);
      check.style.setProperty('--cy', `${r.top + r.height / 2}px`);
      overlay.append(check);
      const prefill = cardPrefill(read, currentShow().type);
      setTimeout(() => close(() => openLeadEditor(null, prefill, { photoBlob: blob, fromCard: true })), SCAN_CONFIRM_MS);
    } catch {
      if (closed) return;
      hint.textContent = t('card.nothing');
      scanner.resume();
      reading = false;
      shutter.disabled = false;
      overlay.classList.remove('busy');
    }
  }

  /** Code found: freeze, snap the frame onto the code, show a green check, then open the lead. */
  function confirmFound(text, corners) {
    if (found || closed) return;
    found = true;
    if (navigator.vibrate) navigator.vibrate(35);
    overlay.classList.add('done');
    panelHost.textContent = '';
    hint.textContent = t('scan.found');
    const box = overlay.getBoundingClientRect();
    let target = null;
    if (corners && video.videoWidth) {
      const scale = Math.max(box.width / video.videoWidth, box.height / video.videoHeight);
      const ox = (box.width - video.videoWidth * scale) / 2;
      const oy = (box.height - video.videoHeight * scale) / 2;
      const xs = corners.map((p) => p.x * scale + ox);
      const ys = corners.map((p) => p.y * scale + oy);
      const limit = Math.min(box.width, box.height) - 32;
      const size = Math.min(limit, Math.max(96, Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) + 28));
      const clamp = (v, max) => Math.min(Math.max(16, v), max - size - 16);
      const left = clamp((Math.max(...xs) + Math.min(...xs)) / 2 - size / 2, box.width);
      const top = clamp((Math.max(...ys) + Math.min(...ys)) / 2 - size / 2, box.height);
      target = { left, top, width: size, height: size };
    }
    frame.classList.remove('hidden', 'searching');
    const from = frame.getBoundingClientRect();
    const setRect = (r) => {
      frame.style.setProperty('--fx', `${r.left}px`);
      frame.style.setProperty('--fy', `${r.top}px`);
      frame.style.setProperty('--fw', `${r.width}px`);
      frame.style.setProperty('--fh', `${r.height}px`);
    };
    setRect(from);
    frame.classList.add('locked', 'instant');
    void frame.offsetWidth;
    frame.classList.remove('instant');
    const end = target && !reducedMotion() ? target : from;
    requestAnimationFrame(() => setRect(end));
    const check = h('div', { class: 'scan-check', 'aria-hidden': 'true' }, icon('check'));
    check.style.setProperty('--cx', `${end.left + end.width / 2}px`);
    check.style.setProperty('--cy', `${end.top + end.height / 2}px`);
    overlay.append(check);
    setTimeout(() => close(() => handleCode(text)), SCAN_CONFIRM_MS);
  }

  document.body.append(overlay);
  document.documentElement.classList.add('locked');
  animate(overlay, [{ opacity: 0, transform: 'scale(1.04)' }, { opacity: 1, transform: 'none' }], { duration: 320 });

  permission = await cameraPermission();
  if (permission) {
    permission.onchange = () => { if (permission.state === 'granted' && blocked && !closed) startCamera(); };
  }
  const known = permission ? permission.state : 'unknown';
  if (known === 'denied') showBlocked();
  else if (known !== 'granted' && !state.settings.cameraAllowed) showPrimer();
  else startCamera();
}

function handleCode(raw) {
  const code = String(raw).trim().slice(0, 4000);
  if (code.startsWith(LEAD_QR_PREFIX)) { receiveLead(decodeLeadQr(code)); return; }
  const existing = showLeads().find((l) => l.badgeCode === code);
  if (existing) {
    toast(t('scan.duplicate', { time: fmtTime(existing.createdAt) }));
    openLeadEditor(existing);
    return;
  }
  const parsed = parseContact(code);
  const show = currentShow();
  const career = show.type === 'career';
  let prefill = { badgeCode: code, badgeHasDetails: parsed.hasDetails };
  const f = parsed.fields;
  for (const key of ['name', 'email', 'phone', 'linkedin']) if (f[key]) prefill[key] = f[key];
  if (career) {
    if (f.company) prefill.school = f.company;
  } else {
    if (f.company) prefill.company = f.company;
    if (f.jobTitle) prefill.jobTitle = f.jobTitle;
    if (f.country) prefill.country = f.country;
  }
  // A badge with only an ID: look it up in the organiser's list, if one was imported.
  if (!parsed.hasDetails) {
    const roster = state.rosters.get(show.id);
    const entry = roster && findEntry(roster.entries, code);
    const filled = entry && fillFromEntry(prefill, entry, career);
    if (filled) prefill = filled;
  }
  openLeadEditor(null, prefill);
}

/* ---------- Screens ---------- */

function showLogo(show, className) {
  return show.logoId ? storedImage(show.logoId, className) : null;
}

/** The show name under a screen title; tap it to switch shows. */
function showSwitcher(show) {
  return h('button', { type: 'button', class: 'subtitle subtitle-button', 'aria-label': `${show.name}. ${t('show.switch')}`, onClick: openShowPicker },
    h('span', { text: show.name }), icon('chevronDown', 'chevron'));
}

function showTitle(show) {
  return h('div', { class: 'show-header' },
    showLogo(show, 'show-banner'),
    h('button', { type: 'button', class: 'title-button', 'aria-label': `${show.name}. ${t('show.switch')}`, onClick: openShowPicker },
      h('h1', { class: 'large-title', text: show.name }), icon('chevronDown', 'chevron')));
}

/** A big number that counts to its new value. */
function statValue(key, value) {
  const el = h('span', { class: 'value', text: value });
  const previous = state.shown[key];
  state.shown[key] = value;
  countUp(el, previous === undefined ? 0 : previous, value);
  return el;
}

function stat(key, value, label, brand) {
  return h('div', { class: `stat${brand ? ' brand' : ''}` }, statValue(key, value), h('span', { class: 'label', text: label }));
}

function leadRow(lead) {
  const showType = showById(lead.showId)?.type;
  const primary = lead.name || lead.company || lead.school || lead.email || lead.phone || t('lead.badgeOnly');
  const secondary = [
    lead.name ? (showType === 'career' ? lead.school : lead.company) : '',
    showType === 'career' ? lead.field : lead.jobTitle,
    lead.capturedBy && lead.capturedBy !== me() ? t('lead.by', { name: lead.capturedBy }) : ''
  ].filter(Boolean).join(' · ');
  return h('button', { type: 'button', class: `row lead-row${lead.id === state.flashId ? ' new' : ''}`, 'data-lead-id': lead.id, onClick: () => openLeadEditor(lead) },
    h('span', { class: `dot ${lead.priority || 'warm'}`, 'aria-label': t(`lead.priority.${lead.priority || 'warm'}`) }),
    h('span', { class: 'row-label' }, primary, secondary ? h('span', { class: 'row-sub', text: secondary }) : null),
    lead.followedUp ? icon('checkCircle', 'done') : null,
    h('span', { class: 'time', text: fmtTime(lead.createdAt) }),
    icon('chevronRight', 'row-chevron'));
}

function noShows(title) {
  return [
    h('h1', { class: 'large-title', text: title }),
    emptyState('stand', t('show.none.title'), t('show.none.body'),
      h('button', { type: 'button', class: 'button prominent', onClick: () => openShowEditor(null) }, icon('plus'), t('show.new')))
  ];
}

function captureScreen() {
  const show = currentShow();
  if (!show) return noShows(t('app.name'));
  const today = todayKey();
  const leads = showLeads();
  const leadsToday = leads.filter((l) => dayKey(l.createdAt) === today);
  const recent = leads.slice(0, 5);
  return [
    showTitle(show),
    h('p', { class: 'subtitle', text: `${show.type === 'career' ? t('show.type.career') : t('show.type.business')} · ${fmtDayLong(new Date().toISOString())}` }),
    h('div', { class: 'stats' },
      stat('today', leadsToday.length, t('capture.leadsToday'), true),
      stat('total', leads.length, t('capture.leadsTotal'))),
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'button prominent', onClick: () => openLeadEditor(null) }, icon('personAdd'), t('capture.newLead')),
      h('button', { type: 'button', class: 'button', onClick: openScanner }, icon('qr'), t('capture.scan'))),
    recent.length
      ? section(t('capture.recent'), recent.map(leadRow))
      : emptyState('badge', t('capture.empty.title'), t('capture.empty.body'))
  ];
}

function leadsScreen() {
  const show = currentShow();
  if (!show) return noShows(t('tab.leads'));
  const all = showLeads();

  /** The leads matching the search and filter, grouped by day. */
  const results = () => {
    let list = all;
    if (state.leadFilter === 'hot') list = list.filter((l) => l.priority === 'hot');
    if (state.leadFilter === 'todo') list = list.filter((l) => !l.followedUp);
    const q = state.search.trim();
    if (q) {
      // Accents don't matter ("cesko" finds Česko); a country is found by its code or
      // its name in either language, a tag by its name.
      const fold = (v) => v.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
      const query = fold(q);
      list = list.filter((l) => fold([l.name, l.company, l.school, l.field, l.jobTitle, countrySearchText(l.country), l.email, l.notes, l.capturedBy, l.badgeCode,
        ...labels(l, 'interests'), ...labels(l, 'followups')].filter(Boolean).join(' ')).includes(query));
    }
    if (!list.length) return [h('div', { class: 'empty' }, h('h2', { text: t('leads.noMatch') }))];
    const byDay = new Map();
    for (const lead of list) {
      const key = dayKey(lead.createdAt);
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push(lead);
    }
    return [...byDay].map(([key, leads]) => {
      const header = key === todayKey() ? t('common.today') : fmtDayLong(leads[0].createdAt);
      return section(`${header} · ${leads.length}`, leads.map(leadRow));
    });
  };

  const out = [
    h('h1', { class: 'large-title', text: t('tab.leads') }),
    showSwitcher(show)
  ];
  if (!all.length) {
    out.push(emptyState('badge', t('leads.empty'), t('leads.empty.body')));
    return out;
  }

  // Leads that only have a badge ID: suggest importing the organiser's list.
  const waiting = all.filter(isIdOnly).length;
  if (waiting && !state.rosters.has(show.id)) {
    const input = fileInput('.csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', (file) => whileBusy(() => importRoster(show, file)));
    out.push(h('div', { class: 'callout' }, iconTile('listImport', 'brand'),
      h('h3', { text: t('leads.idOnly.title', { count: waiting }) }),
      h('p', { text: t('leads.idOnly.body') }),
      h('button', { type: 'button', class: 'callout-button', onClick: () => input.click() }, icon('listImport'), t('roster.import')),
      input));
  }

  // Typing only refreshes the list below; the search field itself is never redrawn,
  // so the keyboard stays put.
  const resultsBox = h('div', { class: 'lead-results' }, results());
  const searchInput = h('input', { type: 'search', placeholder: t('leads.search'), 'aria-label': t('leads.search'), value: state.search, enterkeyhint: 'search' });
  searchInput.addEventListener('input', () => {
    state.search = searchInput.value;
    resultsBox.replaceChildren(...results());
  });
  searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchInput.blur(); });

  out.push(
    h('div', { class: 'search' }, icon('search'), searchInput),
    h('div', { class: 'filter' }, segmented([
      { value: 'all', label: t('leads.filter.all') },
      { value: 'hot', label: t('leads.filter.hot') },
      { value: 'todo', label: t('leads.filter.todo') }
    ], state.leadFilter, (v) => { state.leadFilter = v; setTimeout(() => resultsBox.replaceChildren(...results()), 120); }, t('tab.leads'))),
    resultsBox
  );
  return out;
}

function bars(items, empty) {
  if (!items.length) return h('div', { class: 'group chart' }, h('p', { class: 'chart-empty', text: empty }));
  const max = Math.max(...items.map((i) => i.total));
  const grow = state.animateBars;
  return h('div', { class: 'group chart' }, h('div', { class: 'bar-list' }, items.map((item, index) => {
    const track = h('div', { class: 'bar-track', 'aria-hidden': 'true' });
    const seg = h('span', { class: 'a' });
    seg.style.width = `${max ? (item.total / max) * 100 : 0}%`;
    track.append(seg);
    if (grow) requestAnimationFrame(() => animate(seg, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], { duration: 650, delay: 60 + index * 45, easing: EASE_IOS, fill: 'backwards' }));
    return h('div', { class: 'bar-item' },
      h('span', { class: 'name', title: item.label, text: item.label }), track, h('span', { class: 'count', text: item.total }));
  })));
}

/** Count values; the same name in different capitals counts once (shown as first seen). */
function tally(values) {
  const counts = new Map();
  for (const v of values) {
    if (!v) continue;
    const key = v.trim().toLowerCase().replace(/\s+/g, ' ');
    const entry = counts.get(key) || { label: v.trim(), total: 0 };
    entry.total++;
    counts.set(key, entry);
  }
  return [...counts.values()].sort((a, b) => b.total - a.total);
}

function hourBuckets(leads) {
  const days = new Set(leads.map((l) => dayKey(l.createdAt)));
  const multiDay = days.size > 1;
  const buckets = new Map();
  for (const l of leads) {
    const d = new Date(l.createdAt);
    const sort = `${dayKey(l.createdAt)} ${String(d.getHours()).padStart(2, '0')}`;
    const label = `${multiDay ? `${fmtDate(l.createdAt)} ` : ''}${String(d.getHours()).padStart(2, '0')}:00`;
    const b = buckets.get(sort) || { label, sort, leads: 0 };
    b.leads++;
    buckets.set(sort, b);
  }
  return [...buckets.values()].sort((a, b) => a.sort.localeCompare(b.sort));
}

function reportScreen() {
  const show = currentShow();
  if (!show) return noShows(t('tab.report'));
  const leads = showLeads();
  const header = [h('h1', { class: 'large-title', text: t('tab.report') }), showSwitcher(show)];
  if (!leads.length) return [...header, emptyState('report', t('report.empty.title'), t('report.empty.body'))];
  const career = show.type === 'career';
  const hours = hourBuckets(leads).map((b) => ({ label: b.label, total: b.leads }));
  const people = tally(leads.map((l) => l.capturedBy).filter(Boolean));

  return [
    ...header,
    h('div', { class: 'metric-grid' },
      stat('r-leads', leads.length, t('report.leads'), true),
      stat('r-hot', leads.filter((l) => l.priority === 'hot').length, t('report.hot')),
      stat('r-consent', leads.filter((l) => l.consent).length, t('report.consent')),
      stat('r-todo', leads.filter((l) => !l.followedUp).length, t('report.todo'))),
    h('div', { class: 'spacer' }),
    h('section', { class: 'section' },
      h('h2', { class: 'section-header', text: t('report.byHour') }),
      bars(hours, t('report.nothing'))),
    h('section', { class: 'section' },
      h('h2', { class: 'section-header', text: career ? t('report.interests.career') : t('report.interests.business') }),
      bars(tally(leads.flatMap((l) => labels(l, 'interests'))), t('report.nothing'))),
    h('section', { class: 'section' },
      h('h2', { class: 'section-header', text: career ? t('report.schools') : t('report.countries') }),
      bars(tally(leads.map((l) => (career ? l.school : displayCountry(l.country, language()))?.trim())).slice(0, 12), t('report.nothing'))),
    people.length > 1
      ? h('section', { class: 'section' }, h('h2', { class: 'section-header', text: t('report.byPerson') }), bars(people, t('report.nothing')))
      : null,
    section(t('report.export'), [
      h('button', { type: 'button', class: 'row action', onClick: () => exportShow('xlsx') }, icon('share', 'row-chevron'), h('span', { class: 'row-label', text: t('report.export.xlsx') })),
      h('button', { type: 'button', class: 'row action', onClick: () => exportShow('csv') }, icon('share', 'row-chevron'), h('span', { class: 'row-label', text: t('report.export.csv') })),
      h('button', { type: 'button', class: 'row action', onClick: exportMailchimp }, icon('share', 'row-chevron'),
        h('span', { class: 'row-label' }, t('report.export.mailchimp'), h('span', { class: 'row-sub', text: t('report.export.mailchimp.sub', { count: mailchimpRows(leads).length }) })))
    ], t('report.export.footer'))
  ];
}

/* ---------- Settings ---------- */

const OPTION_LISTS = {
  business: { title: 'settings.options.business', tile: ['tag', 'orange'] },
  career: { title: 'settings.options.career', tile: ['gradcap', 'purple'] },
  followups: { title: 'settings.options.followups', tile: ['checklist', 'teal'] }
};

function openOptionsPage(listKey) {
  pushPage({
    title: t(OPTION_LISTS[listKey].title),
    onPop: () => render(),
    render: (page) => optionsPageContent(listKey, page)
  });
}

/** The leads whose interests (or follow-ups) use a tag list, and which field holds them. */
function leadsUsing(listKey) {
  const key = listKey === 'followups' ? 'followups' : 'interests';
  const leads = listKey === 'followups' ? state.leads : state.leads.filter((l) => interestList(showTypeOf(l)) === listKey);
  return { key, leads };
}

async function saveLeads(changed) {
  if (!changed.length) return;
  await store.putMany(changed.map((value) => ({ store: 'leads', value })));
  const byId = new Map(changed.map((l) => [l.id, l]));
  state.leads = state.leads.map((l) => byId.get(l.id) || l);
}

function optionsPageContent(listKey, page) {
  const list = tagList(listKey);
  const lang = language();
  const rows = list.map((tag, index) => {
    const name = tagName(tag, lang);
    const label = h('button', { type: 'button', class: 'row-label rename', text: name, 'aria-label': t('options.rename', { value: name }) });
    label.addEventListener('click', () => startRename(tag, label));
    // Locked tags can be renamed and moved, not removed.
    const row = h('div', { class: 'row', 'data-index': String(index) },
      isLockedTag(tag.id)
        ? h('span', { class: 'mini-button locked', 'aria-hidden': 'true' })
        : h('button', {
          type: 'button', class: 'mini-button remove', 'aria-label': `${t('common.delete')} ${name}`,
          onClick: () => collapse(row, () => removeTag(tag))
        }, icon('minusCircle')),
      label,
      h('span', { class: 'grip', role: 'img', 'aria-label': t('options.reorder', { value: name }) }, icon('grip')));
    return row;
  });

  /** Tap a name to edit it in place. Renaming a tag renames it on every lead. */
  function startRename(tag, label) {
    const before = tagName(tag, lang);
    const input = h('input', { type: 'text', class: 'rename-input', value: before, 'aria-label': t('options.rename', { value: before }), enterkeyhint: 'done', autocomplete: 'off', autocapitalize: 'sentences', spellcheck: 'false' });
    label.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = async (keep) => {
      if (done) return;
      done = true;
      const name = input.value.replace(/\s+/g, ' ').trim();
      if (!keep || !name || name === before) { page.refresh(); return; }
      const other = findTag(list, name);
      if (other && other !== tag) { toast(t('options.exists')); page.refresh(); return; }
      tag.name = name;
      // Typing a built-in tag's own name back makes it switch language again.
      if (!tag.id.startsWith('u.') && findTag([{ id: tag.id }], name)) delete tag.name;
      await saveTags();
      page.refresh();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  async function removeTag(tag) {
    const at = list.indexOf(tag);
    if (at < 0) return;
    const name = tagName(tag, lang);
    // Leads that used it keep its name, so they still show it.
    const { key, leads } = leadsUsing(listKey);
    const entry = tagEntry(tag.id);
    await saveLeads(leads.filter((l) => (l[key] || []).includes(entry)).map((l) => ({ ...l, tagNames: { ...(l.tagNames || {}), [tag.id]: name } })));
    list.splice(at, 1);
    await saveTags();
    page.refresh();
    toast(t('options.removed', { value: name }), {
      label: t('common.undo'),
      run: async () => { list.splice(Math.min(at, list.length), 0, tag); await saveTags(); page.refresh(); }
    });
  }

  const input = h('input', { type: 'text', placeholder: t('settings.options.add'), 'aria-label': t('settings.options.add'), enterkeyhint: 'done', autocomplete: 'off', autocapitalize: 'sentences' });
  const add = async () => {
    const name = input.value.replace(/\s+/g, ' ').trim();
    if (!name) return;
    if (findTag(list, name)) { input.value = ''; toast(t('options.exists')); return; }
    list.push({ id: newTagId(), name });
    await saveTags();
    page.refresh();
    const again = page.body.querySelector('input');
    if (again) again.focus();
    const rowsNow = page.body.querySelectorAll('.row[data-index]');
    const last = rowsNow[rowsNow.length - 1];
    if (last) animate(last, [{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }], { duration: 350 });
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  rows.push(h('div', { class: 'row field' },
    h('button', { type: 'button', class: 'mini-button add', 'aria-label': t('common.add'), onClick: add }, icon('plus')),
    input));
  const group = h('div', { class: 'group reorder' }, rows);
  enableReorder(group, list, async () => { await saveTags(); page.refresh(); });
  return [
    h('section', { class: 'section' }, group, h('p', { class: 'section-footer', text: t('options.footer') })),
    section(null, [h('button', { type: 'button', class: 'row action', onClick: () => openMergeTags(listKey, page) },
      icon('merge', 'row-chevron'), h('span', { class: 'row-label', text: t('tags.merge') }))], t('tags.merge.footer'))
  ];
}

/**
 * Merge tags that mean the same thing (for example the same interest added in two
 * languages). Every lead using any of them ends up with the one name kept.
 * Names on leads that aren't in the list (older text, colleagues' tags) can be merged too.
 */
function openMergeTags(listKey, page) {
  const list = tagList(listKey);
  const lang = language();
  const { key, leads } = leadsUsing(listKey);
  // Everything that can be merged: the list's tags, then other names found on leads.
  const items = list.map((tag) => ({ id: `#${tag.id}`, label: tagName(tag, lang), entries: [tagEntry(tag.id)], tag }));
  for (const lead of leads) {
    for (const entry of lead[key] || []) {
      if (isTagEntry(entry) && list.some((tag) => tag.id === entryId(entry))) continue;
      const label = entryLabel(entry, list, lang, lead.tagNames);
      const same = items.find((item) => !item.tag && sameName(item.label, label));
      if (same) { if (!same.entries.includes(entry)) same.entries.push(entry); } else items.push({ id: `x:${items.length}`, label, entries: [entry] });
    }
  }
  const uses = (item) => leads.filter((l) => (l[key] || []).some((e) => item.entries.includes(e))).length;
  const picked = new Set();
  const itemRow = (item) => {
    const count = uses(item);
    const row = h('button', { type: 'button', class: 'row', role: 'checkbox', 'aria-checked': 'false' },
      h('span', { class: 'row-label' }, item.label, h('span', { class: 'row-sub', text: t('tags.merge.uses', { count }) })), icon('check', 'check'));
    row.addEventListener('click', () => {
      if (picked.has(item)) picked.delete(item); else picked.add(item);
      row.setAttribute('aria-checked', String(picked.has(item)));
    });
    return row;
  };
  const inList = items.filter((item) => item.tag);
  const others = items.filter((item) => !item.tag);
  const content = [section(t('tags.merge.inList'), inList.map(itemRow), t('tags.merge.pick'))];
  if (others.length) content.push(section(t('tags.merge.others'), others.map(itemRow), t('tags.merge.others.footer')));

  const sheet = openSheet({
    title: t('tags.merge'),
    confirmLabel: t('tags.merge.confirm'),
    content,
    onConfirm: async () => {
      if (picked.size < 2) { toast(t('tags.merge.min')); return; }
      const chosen = [...picked];
      const keep = await actionSheet({ message: t('tags.merge.keep'), actions: chosen.map((item) => ({ label: item.label, value: item })) });
      if (!keep) return;
      // The tag that stays: the one picked, or (if a plain name was picked) the first
      // tag among those merged, renamed to that name.
      // A locked tag is never merged away: it stays and takes the name picked.
      const locked = chosen.filter((item) => item.tag && isLockedTag(item.tag.id));
      if (locked.length > 1) { toast(t('tags.merge.lockedTwo')); return; }
      const survivor = locked[0]?.tag || keep.tag || chosen.find((item) => item.tag)?.tag || null;
      if (survivor && keep.tag !== survivor) survivor.name = keep.label;
      const target = survivor ? tagEntry(survivor.id) : keep.entries[0];
      const merging = new Set(chosen.flatMap((item) => item.entries));
      const changed = [];
      for (const lead of leads) {
        const entries = lead[key] || [];
        if (!entries.some((e) => merging.has(e))) continue;
        const next = [];
        for (const e of entries) {
          const value = merging.has(e) ? target : e;
          if (!next.includes(value)) next.push(value);
        }
        changed.push({ ...lead, [key]: next });
      }
      await saveLeads(changed);
      for (const item of chosen) {
        if (item.tag && item.tag !== survivor) list.splice(list.indexOf(item.tag), 1);
      }
      await saveTags();
      sheet.close();
      page.refresh();
      toast(t('tags.merge.done', { name: survivor ? tagName(survivor, lang) : keep.label, count: changed.length }));
    }
  });
}

/** Drag the grip of a row to move it, as in iPhone edit mode. */
function enableReorder(group, list, onDone) {
  group.addEventListener('pointerdown', (event) => {
    const grip = event.target.closest('.grip');
    if (!grip) return;
    const row = grip.closest('.row');
    const rows = Array.from(group.querySelectorAll('.row[data-index]'));
    const from = rows.indexOf(row);
    if (from < 0) return;
    event.preventDefault();
    try { grip.setPointerCapture(event.pointerId); } catch { /* capture isn't essential */ }
    const rects = rows.map((r) => r.getBoundingClientRect());
    const startY = event.clientY;
    const height = rects[from].height;
    let to = from;
    row.classList.add('lifted');
    group.classList.add('dragging');
    if (navigator.vibrate) navigator.vibrate(8);
    const offsetFor = (index) => {
      if (index > from) return rects.slice(from + 1, index + 1).reduce((s, r) => s + r.height, 0);
      if (index < from) return -rects.slice(index, from).reduce((s, r) => s + r.height, 0);
      return 0;
    };
    const move = (e) => {
      const dy = Math.max(rects[0].top - rects[from].top, Math.min(rects.at(-1).bottom - rects[from].bottom, e.clientY - startY));
      row.style.setProperty('--dy', `${dy}px`);
      const centre = rects[from].top + height / 2 + dy;
      to = from;
      for (let i = 0; i < from; i++) if (centre < rects[i].top + rects[i].height / 2) { to = i; break; }
      for (let i = rows.length - 1; i > from; i--) if (centre > rects[i].top + rects[i].height / 2) { to = i; break; }
      rows.forEach((r, i) => {
        if (r === row) return;
        let shift = 0;
        if (from < to && i > from && i <= to) shift = -height;
        if (to < from && i >= to && i < from) shift = height;
        r.classList.add('shifting');
        r.style.transform = shift ? `translateY(${shift}px)` : '';
      });
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      row.style.setProperty('--dy', `${offsetFor(to)}px`);
      row.classList.add('settling');
      setTimeout(async () => {
        group.classList.remove('dragging');
        if (to !== from) {
          const [moved] = list.splice(from, 1);
          list.splice(to, 0, moved);
          if (navigator.vibrate) navigator.vibrate(8);
        }
        await onDone();
      }, reducedMotion() ? 0 : 260);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  });
}

function openLanguagePage() {
  pushPage({
    title: t('settings.language'),
    onPop: () => { renderTabbar(); render(); },
    render: (page) => [section(null, LANGUAGES.map((lang) => {
      const row = h('button', { type: 'button', class: 'row', role: 'radio', 'aria-checked': String(state.settings.language === lang.code) },
        h('span', { class: 'row-label', text: lang.label || t(lang.labelKey) }), icon('check', 'check'));
      row.addEventListener('click', async () => {
        state.settings.language = lang.code;
        await store.setSetting('language', lang.code);
        setLanguage(lang.code);
        page.page.querySelector('.page-nav h1').textContent = t('settings.language');
        page.refresh();
      });
      return row;
    }), t('settings.language.footer'))]
  });
}

function languageLabel() {
  const lang = LANGUAGES.find((l) => l.code === state.settings.language) || LANGUAGES[0];
  return lang.label || t(lang.labelKey);
}

function settingsScreen() {
  const nameRow = fieldRow('set-name', t('settings.name'), state.settings.userName, { tile: ['person', 'grey'], autocomplete: 'name', autocapitalize: 'words', enterkeyhint: 'done' });
  const nameInput = nameRow.querySelector('input');
  nameInput.addEventListener('change', async () => {
    const value = nameInput.value.trim();
    if (!value) { nameInput.value = state.settings.userName; toast(t('settings.name.required')); return; }
    state.settings.userName = value;
    await store.setSetting('userName', value);
  });
  const companyRow = fieldRow('set-company', t('settings.company'), state.settings.company, { tile: ['building', 'indigo'], autocomplete: 'organization', autocapitalize: 'words', enterkeyhint: 'done' });
  const companyInput = companyRow.querySelector('input');
  companyInput.addEventListener('change', async () => {
    state.settings.company = companyInput.value.trim();
    await store.setSetting('company', state.settings.company);
  });
  for (const input of [nameInput, companyInput]) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });

  const showRows = state.shows.slice().reverse().map((s) => navRow({
    tile: s.logoId ? storedImage(s.logoId, 'icon-tile') : iconTile('calendar', 'red'),
    label: s.name,
    sub: `${s.type === 'career' ? t('show.type.career') : t('show.type.business')} · ${t('settings.leadCount', { count: leadsOf(s.id).length })}`,
    onClick: () => openShowEditor(s)
  }));
  showRows.push(h('button', { type: 'button', class: 'row action', onClick: () => openShowEditor(null) }, icon('plus', 'row-chevron'), h('span', { class: 'row-label', text: t('settings.addShow') })));

  const storageValue = h('span', { class: 'row-value', text: '…' });
  store.isPersisted().then((p) => { storageValue.textContent = p ? t('settings.storage.persisted') : t('settings.storage.temporary'); });

  const restoreInput = fileInput('application/json,.json', (file) => whileBusy(() => restoreBackup(file)));
  const mergeInput = fileInput('application/json,.json', (file) => whileBusy(() => mergeFromFile(file)));

  const tileRow = (tile, label, onClick) => h('button', { type: 'button', class: 'row with-tile', onClick },
    iconTile(tile[0], tile[1]), h('span', { class: 'row-label', text: label }));

  return [
    h('h1', { class: 'large-title', text: t('tab.settings') }),
    h('div', { class: 'spacer' }),
    section(null, [
      navRow({ tile: ['send', 'green'], label: t('send.title'), onClick: sendToColleague }),
      navRow({ tile: ['merge', 'blue'], label: t('merge.title'), onClick: () => mergeInput.click() }),
      mergeInput
    ], t('settings.colleagues.footer')),
    section(null, [nameRow, companyRow]),
    section(null, [navRow({ tile: ['globe', 'blue'], label: t('settings.language'), value: languageLabel(), onClick: openLanguagePage })]),
    section(t('settings.shows'), showRows),
    section(t('settings.lists'), Object.entries(OPTION_LISTS).map(([key, def]) => navRow({
      tile: def.tile, label: t(def.title), value: String(tagList(key).length), onClick: () => openOptionsPage(key)
    }))),
    section(t('settings.data'), [
      tileRow(['backup', 'grey'], t('settings.backup'), backupAll),
      tileRow(['restore', 'grey'], t('settings.restore'), () => restoreInput.click()),
      h('div', { class: 'row with-tile' }, iconTile('storage', 'grey'), h('span', { class: 'row-label', text: t('settings.storage') }), storageValue),
      restoreInput
    ], t('settings.data.footer')),
    section(t('settings.about'), [
      h('div', { class: 'row with-tile' }, iconTile('info', 'grey'), h('span', { class: 'row-label', text: t('settings.version') }), h('span', { class: 'row-value', text: APP_VERSION })),
      navRow({ tile: ['sparkle', 'indigo'], label: t('news.title'), className: hasNews() ? 'has-dot' : '', onClick: openWhatsNew }),
      (updates.row = updateRow()),
      h('div', { class: 'row with-tile' }, iconTile('doc', 'grey'), h('span', { class: 'row-label' }, t('settings.licenses'), h('span', { class: 'row-sub', text: t('settings.licenses.body') })))
    ])
  ];
}

/* ---------- Colleagues: send and merge ---------- */

async function sendToColleague() {
  if (!state.shows.length) { toast(t('send.noShows')); return; }
  let show = currentShow();
  if (state.shows.length > 1) {
    const id = await actionSheet({
      message: t('send.which'),
      actions: state.shows.slice().reverse().map((s) => ({ label: `${s.name} (${leadsOf(s.id).length})`, value: s.id }))
    });
    if (!id) return;
    show = showById(id);
  }
  const leads = leadsOf(show.id);
  if (!leads.length) { toast(t('send.empty', { show: show.name })); return; }
  const photoIds = leads.flatMap(photoIdsOf);
  let includePhotos = photoIds.length > 0;
  let prepared = null;

  const sendButton = h('button', { type: 'button', class: 'button prominent', disabled: true }, icon('share'), t('send.button'));
  const prepare = async () => {
    prepared = null;
    sendButton.disabled = true;
    const photos = includePhotos ? await encodePhotos(photoIds) : [];
    // photoId (the first photo) is kept for colleagues still on a version before 1.6.0.
    const file = buildShowFile({
      show,
      leads: leads.map((l) => {
        const ids = includePhotos ? photoIdsOf(l) : [];
        return { ...shareable(l), photoIds: ids, cardPhotoId: includePhotos ? (l.cardPhotoId || null) : null, photoId: ids[0] || null };
      }),
      photos,
      sentBy: me()
    });
    prepared = {
      blob: new Blob([JSON.stringify(file)], { type: 'application/json' }),
      name: `LeadLog-${fileSafe(show.name)}-${fileSafe(me())}.json`
    };
    sendButton.disabled = false;
  };
  // The file is prepared before the tap, so the share sheet opens straight away.
  sendButton.addEventListener('click', async () => {
    if (!prepared) return;
    const result = await deliverFile(prepared.blob, prepared.name);
    if (result === 'shared' || result === 'downloaded') { sheet.close(); hud(t('send.done')); }
  });

  const content = [
    h('div', { class: 'sheet-intro' }, illustration('exchange', 'small'),
      h('h3', { text: show.name }),
      h('p', { text: t('send.body', { count: leads.length }) })),
    photoIds.length ? section(null, [switchRow('send-photos', t('send.photos', { count: photoIds.length }), includePhotos)], t('send.photos.footer')) : null,
    h('div', { class: 'sheet-actions' }, sendButton),
    h('p', { class: 'section-footer centered', text: t('send.footer') })
  ];
  const sheet = openSheet({ title: t('send.title'), content });
  const toggle = sheet.body.querySelector('#send-photos');
  if (toggle) toggle.addEventListener('change', () => { includePhotos = toggle.checked; prepare(); });
  prepare();
}

async function mergeFromFile(file) {
  let data = null;
  try { data = JSON.parse(await file.text()); } catch { data = null; }
  if (data && data.app === 'leadlog' && !data.kind && Array.isArray(data.leads)) { toast(t('merge.isBackup')); return; }
  const incoming = readShowFile(data);
  if (!incoming) { toast(t('merge.invalid')); return; }
  const plan = planMerge({ shows: state.shows, leads: state.leads }, incoming);
  const from = incoming.sentBy || t('merge.colleague');
  if (!plan.add.length) { toast(t('merge.nothing', { show: plan.target.name })); return; }
  const message = plan.skipped
    ? t('merge.confirm.skipped', { count: plan.add.length, from, show: plan.target.name, skipped: plan.skipped })
    : t('merge.confirm', { count: plan.add.length, from, show: plan.target.name });
  const ok = await actionSheet({ message, actions: [{ label: t('merge.action'), value: true }] });
  if (!ok) return;

  const writes = [];
  if (plan.isNewShow) writes.push({ store: 'shows', value: plan.target });
  const photos = new Map(incoming.photos.map((p) => [p.id, p]));
  // The colleague's tags and countries are matched to this phone's.
  plan.add = plan.add.map((lead) => normalizeLead(lead, plan.target.type));
  for (const lead of plan.add) {
    const kept = [];
    for (const id of lead.photoIds.slice(0, MAX_PHOTOS)) {
      const photo = photos.get(id);
      if (!photo) continue;
      try {
        writes.push({ store: 'photos', value: { id: photo.id, blob: base64ToBlob(photo.data, photo.type) } });
        kept.push(id);
      } catch { /* skip a damaged photo */ }
    }
    lead.photoIds = kept;
    if (!kept.includes(lead.cardPhotoId)) lead.cardPhotoId = null;
    writes.push({ store: 'leads', value: lead });
  }
  await store.putMany(writes);
  if (plan.isNewShow) state.shows = [...state.shows, plan.target];
  state.leads = [...state.leads, ...plan.add];
  state.showId = plan.target.id;
  await store.setSetting('currentShow', plan.target.id);
  hud(t('merge.done'));
  toast(t('merge.added', { count: plan.add.length, from }));
  render();
}

/* ---------- Export, backup, restore ---------- */

/** The badge code is exported only when the badge held an ID rather than contact details. */
const badgeId = (lead) => (lead.badgeCode && !lead.badgeHasDetails ? lead.badgeCode : '');

/** Exports are always in English, whatever language the app is in. */
const en = (key, vars) => t(key, vars, 'en');
const exportTime = (iso) => { const d = new Date(iso); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

function leadTable(show, leads) {
  const yes = (b) => (b ? en('export.yes') : en('export.no'));
  const career = show.type === 'career';
  const columns = career
    ? [['export.date', 11], ['export.time', 7], ['lead.name', 22], ['lead.school', 24], ['lead.field', 20], ['lead.year', 12], ['lead.email', 26], ['lead.phone', 16], ['lead.linkedin', 28], ['lead.interests.career', 28], ['lead.followups', 26], ['lead.priority', 9], ['lead.notes', 40], ['lead.consent', 12], ['lead.followedUp', 11], ['export.capturedBy', 20], ['lead.badge', 20]]
    : [['export.date', 11], ['export.time', 7], ['lead.name', 22], ['lead.company', 24], ['lead.jobTitle', 20], ['lead.country', 14], ['lead.email', 26], ['lead.phone', 16], ['lead.interests.business', 28], ['lead.followups', 26], ['lead.priority', 9], ['lead.notes', 40], ['lead.consent', 12], ['lead.followedUp', 11], ['export.capturedBy', 20], ['lead.badge', 20]];
  const rows = leads.slice().reverse().map((l) => {
    const common = [dayKey(l.createdAt), exportTime(l.createdAt), l.name || ''];
    const priority = en(`lead.priority.${l.priority || 'warm'}`);
    const tail = [labels(l, 'interests', 'en').join(', '), labels(l, 'followups', 'en').join(', '), priority, l.notes || '', yes(l.consent), yes(l.followedUp), l.capturedBy || '', badgeId(l)];
    return career
      ? [...common, l.school || '', l.field || '', l.year || '', l.email || '', l.phone || '', l.linkedin || '', ...tail]
      : [...common, l.company || '', l.jobTitle || '', displayCountry(l.country, 'en'), l.email || '', l.phone || '', ...tail];
  });
  return { header: columns.map(([key]) => en(key)), widths: columns.map(([, w]) => w), rows };
}

/* Mailchimp: only people who may be contacted and have an email; name split into first and last. */

const NAME_TITLE = /^(?:ing|mgr|bc|dr|mudr|judr|phdr|rndr|paeddr|mvdr|doc|prof|ph\.?d|csc|drsc|mba|msc|bsc|ma|ba|dis|dipl\.?-?ing|llm|mph|mr|mrs|ms|miss|herr|frau)\.?,?$/i;

function splitName(full) {
  const words = String(full || '').replace(/,/g, ' ').split(/\s+/).filter((w) => w && !NAME_TITLE.test(w));
  if (!words.length) return ['', ''];
  return [words[0], words.slice(1).join(' ')];
}

function mailchimpRows(leads) {
  return leads.filter((l) => l.consent && l.email).map((l) => {
    const [first, last] = splitName(l.name);
    return [l.email, first, last, l.company || l.school || ''];
  });
}

async function exportMailchimp() {
  const show = currentShow();
  if (!show) return;
  const rows = mailchimpRows(showLeads());
  if (!rows.length) { toast(t('report.export.mailchimp.none')); return; }
  const header = ['Email Address', 'First Name', 'Last Name', 'Company'];
  await deliverFile(buildCsv([header, ...rows]), `${fileSafe(show.name)}-mailchimp.csv`);
}

async function exportShow(format) {
  const show = currentShow();
  if (!show) return;
  const { header, widths, rows } = leadTable(show, showLeads());
  const name = `${fileSafe(show.name)}-leads`;
  if (format === 'csv') {
    await deliverFile(buildCsv([header, ...rows]), `${name}.csv`);
    return;
  }
  const hours = hourBuckets(showLeads()).map((b) => [b.sort.replace(/ (\d\d)$/, ' $1:00'), b.leads]);
  const blob = buildXlsx([
    { name: en('export.sheet.leads'), rows: [header, ...rows], widths },
    { name: en('export.sheet.hours'), rows: [[en('export.hour'), en('report.leads')], ...hours], widths: [18, 10] }
  ]);
  await deliverFile(blob, `${name}.xlsx`);
}

async function backupAll() {
  const [shows, leads, settings, photos, rosters] = await Promise.all([
    store.getAll('shows'), store.getAll('leads'), store.getAll('settings'), store.getAll('photos'), store.getAll('rosters')
  ]);
  const encodedPhotos = [];
  for (const p of photos) encodedPhotos.push({ id: p.id, type: p.blob.type, data: await blobToBase64(p.blob) });
  const backup = { app: 'leadlog', format: 2, exportedAt: new Date().toISOString(), shows, leads, settings, rosters, photos: encodedPhotos };
  const stamp = new Date().toISOString().slice(0, 10);
  await deliverFile(new Blob([JSON.stringify(backup)], { type: 'application/json' }), `LeadLog-backup-${stamp}.json`);
}

async function restoreBackup(file) {
  let backup;
  try {
    backup = JSON.parse(await file.text());
  } catch {
    backup = null;
  }
  if (backup && backup.kind === 'show-share') { toast(t('restore.isShare')); return; }
  if (!backup || backup.app !== 'leadlog' || !Array.isArray(backup.leads) || !Array.isArray(backup.shows)) {
    toast(t('settings.restoreFailed'));
    return;
  }
  const ok = await actionSheet({ message: t('restore.confirm', { count: backup.leads.length }), actions: [{ label: t('settings.restore'), value: true }] });
  if (!ok) return;
  const isRecord = (r) => r && typeof r === 'object' && typeof r.id === 'string';
  const writes = [];
  backup.shows.filter(isRecord).forEach((value) => writes.push({ store: 'shows', value }));
  backup.leads.filter(isRecord).forEach((value) => writes.push({ store: 'leads', value }));
  (backup.settings || []).filter((s) => s && typeof s.key === 'string').forEach((value) => writes.push({ store: 'settings', value }));
  (backup.rosters || []).filter((r) => r && typeof r.showId === 'string' && Array.isArray(r.entries)).forEach((value) => writes.push({ store: 'rosters', value }));
  for (const p of (backup.photos || []).filter(isRecord)) {
    try { writes.push({ store: 'photos', value: { id: p.id, blob: base64ToBlob(p.data, p.type) } }); } catch { /* skip a damaged photo */ }
  }
  await store.putMany(writes);
  await loadAll();
  renderTabbar();
  render();
  hud(t('restore.done'));
  toast(t('settings.restored', { leads: backup.leads.length }));
}

/* ---------- Tab bar and rendering ---------- */

const TABS = [
  { id: 'capture', icon: 'capture' },
  { id: 'leads', icon: 'leads' },
  { id: 'report', icon: 'report' },
  { id: 'settings', icon: 'settings' }
];

function renderTabbar() {
  $tabbar.textContent = '';
  $tabbar.append(h('span', { class: 'tab-indicator', 'aria-hidden': 'true' }));
  for (const tab of TABS) {
    const b = h('button', { type: 'button', role: 'tab', 'data-tab': tab.id, 'aria-selected': String(state.tab === tab.id), 'aria-controls': 'screen' },
      icon(tab.icon), h('span', { text: t(`tab.${tab.id}`) }));
    b.addEventListener('click', () => selectTab(tab.id));
    $tabbar.append(b);
  }
  $tabbar.style.setProperty('--tab-i', String(TABS.findIndex((tab) => tab.id === state.tab)));
}

function selectTab(id) {
  popAllPages();
  if (state.tab === id) { window.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' }); return; }
  state.tab = id;
  for (const b of $tabbar.querySelectorAll('button')) b.setAttribute('aria-selected', String(b.dataset.tab === id));
  $tabbar.style.setProperty('--tab-i', String(TABS.findIndex((tab) => tab.id === id)));
  state.animateBars = id === 'report';
  window.scrollTo(0, 0);
  render({ enter: true });
  state.animateBars = false;
}

function render(opts = {}) {
  const screens = { capture: captureScreen, leads: leadsScreen, report: reportScreen, settings: settingsScreen };
  const children = screens[state.tab]();
  $root.textContent = '';
  append($root, children);
  if (opts.enter && !reducedMotion()) {
    $root.classList.remove('entering');
    void $root.offsetWidth;
    $root.classList.add('entering');
  }
  const show = currentShow();
  $navTitle.textContent = state.tab === 'capture' ? (show ? show.name : t('app.name')) : t(`tab.${state.tab}`);
  document.title = t('app.name');
  updateNavbar();
  state.flashId = null;
}

$root.addEventListener('animationend', (e) => { if (e.target === $root) $root.classList.remove('entering'); });

let navFrame = 0;
function updateNavbar() {
  cancelAnimationFrame(navFrame);
  navFrame = requestAnimationFrame(() => {
    const p = Math.min(1, Math.max(0, (window.scrollY - 12) / 28));
    $navbar.style.setProperty('--nav-p', p.toFixed(3));
  });
}

/* ---------- Service worker and updates ---------- */

const UPDATE_CHECK_EVERY = 30 * 60 * 1000;
const IDLE_FOR = 2500; // no touches for this long before the update prompt may appear
const AWAY_FOR = 10 * 60 * 1000; // coming back after this long counts as opening the app again

const updates = {
  registration: null,
  waiting: null, // an installed update, ready to take over
  info: null, // { version, required } from the waiting update
  checking: false,
  dismissed: false, // "Later" was tapped; asked again next time the app is opened
  prompt: null,
  applying: false,
  lastCheck: 0,
  row: null // the update row in Settings, when shown
};
let lastTouch = Date.now();
let pickerOpenUntil = 0;
let busyTasks = 0;

/** Run a task the update prompt must not interrupt (sharing, importing). */
async function whileBusy(task) {
  busyTasks++;
  try { return await task(); } finally { busyTasks--; }
}

/**
 * The update prompt may appear only when nothing is going on: the app is in front,
 * on Capture, Leads or Report, with nothing open on top (sheets, pages, the scanner,
 * the camera or photo picker, menus, the keyboard), no task running, no Undo on
 * offer, and no touch for a moment. Anything added later that opens on top is
 * covered by the same checks.
 */
function isIdle() {
  if (document.visibilityState !== 'visible') return false;
  if (!['capture', 'leads', 'report'].includes(state.tab)) return false;
  if (busyTasks > 0 || Date.now() < pickerOpenUntil) return false;
  if (Date.now() - lastTouch < IDLE_FOR) return false;
  if (document.documentElement.classList.contains('locked')) return false;
  if (document.querySelector('[aria-modal="true"], .page, .sheet, .action-sheet, .sheet-backdrop')) return false;
  const active = document.activeElement;
  if (active && active.matches('input, textarea, select, [contenteditable="true"]')) return false;
  if (document.querySelector('#toast.show button')) return false;
  return true;
}

function watchActivity() {
  const touched = () => { lastTouch = Date.now(); pickerOpenUntil = 0; };
  for (const type of ['pointerdown', 'keydown', 'touchstart', 'wheel']) document.addEventListener(type, touched, { capture: true, passive: true });
  window.addEventListener('scroll', () => { lastTouch = Date.now(); }, { passive: true });
  // A file or photo picker opened from the app: wait until it's closed.
  document.addEventListener('click', (e) => {
    if (e.target instanceof HTMLInputElement && e.target.type === 'file') pickerOpenUntil = Date.now() + 10 * 60 * 1000;
  }, true);
  for (const type of ['change', 'cancel']) {
    document.addEventListener(type, (e) => {
      if (e.target instanceof HTMLInputElement && e.target.type === 'file') { pickerOpenUntil = 0; lastTouch = Date.now(); }
    }, true);
  }
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > AWAY_FOR) updates.dismissed = false;
    lastTouch = Date.now();
    if (Date.now() - updates.lastCheck > 60 * 1000) checkForUpdate();
  });
  setInterval(() => {
    if (document.visibilityState === 'visible' && Date.now() - updates.lastCheck >= UPDATE_CHECK_EVERY) checkForUpdate();
    maybePromptUpdate();
  }, 1000);
}

/** Ask a waiting update which version it is (and whether it's required). */
function askUpdateInfo(worker) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve({ version: null, required: false }), 1500);
    channel.port1.onmessage = (e) => { clearTimeout(timer); resolve({ version: e.data?.version || null, required: Boolean(e.data?.required) }); };
    try { worker.postMessage({ type: 'INFO' }, [channel.port2]); } catch { clearTimeout(timer); resolve({ version: null, required: false }); }
  });
}

async function updateFound(worker) {
  if (!worker || updates.waiting === worker) return;
  updates.waiting = worker;
  updates.info = await askUpdateInfo(worker);
  refreshUpdateRow();
  maybePromptUpdate();
}

function waitInstalled(worker, timeout) {
  return new Promise((resolve) => {
    if (!timeout || worker.state === 'installed' || worker.state === 'redundant') { resolve(); return; }
    const timer = setTimeout(resolve, timeout);
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed' || worker.state === 'redundant' || worker.state === 'activated') { clearTimeout(timer); resolve(); }
    });
  });
}

/** Look for a new version. By hand (Settings), it says when there's nothing new. */
async function checkForUpdate({ manual = false } = {}) {
  const reg = updates.registration;
  if (!reg || updates.checking || updates.applying) return;
  updates.checking = true;
  updates.lastCheck = Date.now();
  refreshUpdateRow();
  let failed = false;
  try {
    await reg.update();
    if (reg.installing) await waitInstalled(reg.installing, manual ? 60 * 1000 : 0);
  } catch {
    failed = true;
  }
  updates.checking = false;
  if (reg.waiting && navigator.serviceWorker.controller) await updateFound(reg.waiting);
  else if (manual) toast(failed ? t('update.offline') : t('update.upToDate'));
  refreshUpdateRow();
}

function maybePromptUpdate() {
  if (!updates.waiting || updates.prompt || updates.applying) return;
  if (updates.dismissed && !updates.info?.required) return;
  if (!isIdle()) return;
  const required = Boolean(updates.info?.required);
  const version = updates.info?.version;
  const message = [version ? t('update.body.version', { version }) : t('update.body'), required ? t('update.required') : ''].filter(Boolean).join(' ');
  updates.prompt = alertDialog({
    title: t('update.title'),
    message,
    buttons: [
      ...(required ? [] : [{
        label: t('update.later'),
        onClick: (close) => { updates.dismissed = true; updates.prompt = null; close(); lastTouch = Date.now(); }
      }]),
      { label: t('update.install'), primary: true, onClick: (close, button) => applyUpdate(button) }
    ]
  });
}

/** Switch to the waiting version; the page reloads with it. Leads are untouched. */
function applyUpdate(button) {
  if (updates.applying) return;
  updates.applying = true;
  if (button) {
    for (const b of button.parentElement.querySelectorAll('button')) b.disabled = true;
    button.textContent = t('update.updating');
  }
  refreshUpdateRow();
  const worker = updates.registration?.waiting || updates.waiting;
  if (worker) worker.postMessage({ type: 'SKIP_WAITING' });
  // The new version takes over and the page reloads (controllerchange); reload anyway if it doesn't.
  setTimeout(() => window.location.reload(), 4000);
}

/** The Settings row: Check for Updates, Checking…, or Update to x.y.z. */
function updateRow() {
  let row;
  if (updates.applying) {
    row = h('div', { class: 'row with-tile' }, iconTile('update', 'green'), h('span', { class: 'row-label', text: t('update.updating') }));
  } else if (updates.waiting) {
    const version = updates.info?.version;
    row = h('button', { type: 'button', class: 'row with-tile action', onClick: () => applyUpdate() },
      iconTile('update', 'green'),
      h('span', { class: 'row-label' }, version ? t('update.installVersion', { version }) : t('update.installNow'),
        h('span', { class: 'row-sub', text: t('update.installNow.sub') })));
  } else {
    row = h('button', { type: 'button', class: 'row with-tile', disabled: updates.checking || !updates.registration, onClick: () => checkForUpdate({ manual: true }) },
      iconTile('update', 'grey'),
      h('span', { class: 'row-label', text: updates.checking ? t('update.checking') : t('update.check') }));
  }
  return row;
}

function refreshUpdateRow() {
  if (!updates.row || !updates.row.isConnected) return;
  const next = updateRow();
  updates.row.replaceWith(next);
  updates.row = next;
}

function registerServiceWorker() {
  watchActivity();
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('./sw.js').then((registration) => {
    updates.registration = registration;
    refreshUpdateRow();
    if (registration.waiting && navigator.serviceWorker.controller) updateFound(registration.waiting);
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) updateFound(worker);
      });
    });
    checkForUpdate();
  }).catch(() => { /* the app still works without offline support */ });

  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading) return;
    reloading = true;
    window.location.reload();
  });
}

/* ---------- What's New ---------- */

const hasNews = () => state.settings.seenVersion !== APP_VERSION;

function openWhatsNew() {
  const lang = language() === 'cs' ? 'cs' : 'en';
  const date = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' });
  const [latest, ...older] = RELEASES;
  if (hasNews()) {
    state.settings.seenVersion = APP_VERSION;
    store.setSetting('seenVersion', APP_VERSION);
  }
  pushPage({
    title: t('news.title'),
    onPop: () => render(),
    render: () => [
      section(t('news.version', { version: latest.version }),
        latest[lang].map((line) => h('div', { class: 'row news-line' }, h('span', { class: 'row-label', text: line }))),
        date(latest.date)),
      section(t('news.history'), older.map((r) => h('div', { class: 'row news-entry' },
        h('span', { class: 'row-label' }, h('span', { class: 'news-head' }, h('strong', { text: r.version }), h('span', { text: date(r.date) })),
          h('span', { class: 'row-sub', text: r[lang].join(' ') })))))
    ]
  });
}

/* ---------- Business card reader: offline readiness ---------- */

const READER_VERSION = 'paddle-v6-ort-1.23.2';

/**
 * Load the business card reader once in the background while online, so the
 * service worker keeps its files and card reading works at a show without signal.
 */
function prepareCardReaderOffline() {
  if (state.settings.readerReady === READER_VERSION || !navigator.onLine) return;
  if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) return;
  setTimeout(async () => {
    try {
      const reader = await import('./card-reader.js');
      await reader.loadReader();
      if (!document.querySelector('.scanner')) await reader.closeReader();
      state.settings.readerReady = READER_VERSION;
      await store.setSetting('readerReady', READER_VERSION);
    } catch { /* tried again on the next start */ }
  }, 8000);
}

/* ---------- Status bar colour ---------- */

/**
 * iPhone Home Screen apps colour the status bar from theme-color but ignore
 * per-mode (media) variants, so one value is kept in step with light/dark mode.
 */
function syncStatusBar() {
  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  const meta = document.getElementById('theme-color');
  const apply = () => { if (meta) meta.setAttribute('content', dark.matches ? '#061c21' : '#e8f1f2'); };
  apply();
  dark.addEventListener('change', apply);
}

/* ---------- Start ---------- */

async function start() {
  installMotion();
  syncStatusBar();
  try {
    await loadAll();
  } catch (err) {
    $root.textContent = '';
    $root.append(h('div', { class: 'empty' }, h('h2', { text: 'Storage unavailable' }),
      h('p', { text: 'This browser blocked local storage, so leads can’t be saved. Open the app from the Home Screen or turn off private browsing.' })));
    console.error(err);
    return;
  }
  renderTabbar();
  render({ enter: true });
  window.addEventListener('scroll', updateNavbar, { passive: true });
  registerServiceWorker();
  prepareCardReaderOffline();
  if (!state.settings.userName) await showWelcome();
}

start();
