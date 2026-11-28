/**
 * Interests, "looking for" options and follow-ups are tags.
 * A lead stores "#<id>" for a tag, so renaming a tag renames it on every lead.
 * Text that isn't a tag (from older versions or colleagues) is stored as it was.
 *
 * Built-in tags are the same on every phone, so leads from colleagues match.
 * A built-in tag has an English name and, if it switches with the language, a Czech one.
 * Locked tags can be renamed and moved but not removed; a phone missing one gets it back.
 * Tags people add have one name, used in both languages.
 * The functions here are pure (no storage, no interface) so they are easy to test.
 */

export const TAG_LISTS = ['business', 'career', 'followups'];

export const BUILTIN_TAGS = {
  business: [
    { id: 'b.fiber', en: 'Fiber Optic Connectivity', locked: true },
    { id: 'b.opto', en: 'Opto / Electronic Technology', locked: true },
    { id: 'b.services', en: 'Services', also: ['Služby'], locked: true },
    { id: 'b.partnership', en: 'Partnership', cs: 'Spolupráce' },
    { id: 'b.supplier', en: 'Becoming a supplier', cs: 'Stát se dodavatelem' },
    { id: 'b.careers', en: 'Careers', cs: 'Kariéra' }
  ],
  career: [
    { id: 'c.internship', en: 'Internship', cs: 'Stáž' },
    { id: 'c.parttime', en: 'Part-time job', cs: 'Brigáda' },
    { id: 'c.fulltime', en: 'Full-time job', cs: 'Plný úvazek' },
    { id: 'c.thesis', en: 'Thesis topic', cs: 'Téma závěrečné práce' },
    { id: 'c.summer', en: 'Summer job', cs: 'Letní brigáda' }
  ],
  followups: [
    { id: 'f.email', en: 'Reach out by email', cs: 'Napsat e-mail' },
    { id: 'f.info', en: 'Send information', cs: 'Poslat informace' },
    { id: 'f.meeting', en: 'Arrange a meeting', cs: 'Domluvit schůzku' },
    { id: 'f.call', en: 'Call back', cs: 'Zavolat zpět' },
    { id: 'f.colleague', en: 'Pass to a colleague', cs: 'Předat kolegovi' }
  ]
};

const BUILTIN = new Map(Object.values(BUILTIN_TAGS).flat().map((d) => [d.id, d]));
const ALL_BUILTIN_IDS = [...BUILTIN.keys()];

/** A tag that can't be removed (it can still be renamed and moved). */
export const isLockedTag = (id) => Boolean(BUILTIN.get(id)?.locked);

export const isTagEntry = (entry) => typeof entry === 'string' && entry.startsWith('#');
export const tagEntry = (id) => `#${id}`;
export const entryId = (entry) => entry.slice(1);

/** For comparing names: same letters, ignoring capitals and spacing. */
export const sameName = (a, b) => norm(a) === norm(b);
const norm = (v) => String(v || '').normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');

/** Which tag list a lead's interests belong to. */
export const interestList = (showType) => (showType === 'career' ? 'career' : 'business');

/** A list's tags start with the built-in ones; nothing is stored for them unless renamed. */
export function defaultTags() {
  return Object.fromEntries(TAG_LISTS.map((key) => [key, BUILTIN_TAGS[key].map(({ id }) => ({ id }))]));
}

/**
 * Add built-in tags this phone hasn't had yet (new in an update). A built-in tag
 * someone deleted is not added back, except locked ones, which always return
 * (in their usual place). A tag someone added with a locked tag's name is folded into it.
 * @returns {{tags: object, seeded: string[], changed: boolean, replaced: Record<string, string>}}
 *   replaced: ids of folded tags → the locked tag's id, for updating leads
 */
export function seedTags(stored, seeded) {
  if (!stored) return { tags: defaultTags(), seeded: ALL_BUILTIN_IDS.slice(), changed: true, replaced: {} };
  const tags = Object.fromEntries(TAG_LISTS.map((key) => [key, Array.isArray(stored[key]) ? stored[key].slice() : []]));
  const had = new Set(seeded || []);
  let changed = false;
  for (const key of TAG_LISTS) {
    for (const { id } of BUILTIN_TAGS[key]) {
      if (had.has(id)) continue;
      if (!tags[key].some((tag) => tag.id === id)) tags[key].push({ id });
      had.add(id);
      changed = true;
    }
  }
  const replaced = {};
  for (const key of TAG_LISTS) {
    const builtins = BUILTIN_TAGS[key];
    builtins.forEach((def, order) => {
      if (!def.locked) return;
      const list = tags[key];
      // A tag of someone's own with this name becomes the locked tag again.
      for (const tag of list.slice()) {
        if (!BUILTIN.has(tag.id) && tag.name && [def.en, def.cs, ...(def.also || [])].some((n) => n && sameName(n, tag.name))) {
          replaced[tag.id] = def.id;
          list.splice(list.indexOf(tag), 1);
          changed = true;
        }
      }
      if (!list.some((t) => t.id === def.id)) {
        // Back in its usual place: after the built-in tags that come before it.
        const before = builtins.slice(0, order).map((d) => d.id);
        let at = 0;
        list.forEach((t, i) => { if (before.includes(t.id)) at = i + 1; });
        list.splice(at, 0, { id: def.id });
        changed = true;
      }
    });
  }
  return { tags, seeded: [...had], changed, replaced };
}

/** A tag's name in a language. */
export function tagName(tag, lang = 'en') {
  if (tag.name) return tag.name;
  const def = BUILTIN.get(tag.id);
  return def ? (def[lang] || def.en) : tag.id;
}

/** Every name a tag answers to (for matching text from older versions and colleagues). */
function namesOf(tag) {
  if (tag.name) return [tag.name];
  const def = BUILTIN.get(tag.id);
  return def ? [def.en, def.cs, ...(def.also || [])].filter(Boolean) : [];
}

/** The tag in a list with this name, if any. */
export function findTag(list, name) {
  return list.find((tag) => namesOf(tag).some((n) => sameName(n, name))) || null;
}

/**
 * What to show for a lead's entry.
 * @param {object[]} list the tag list the entry belongs to
 * @param {Record<string, string>} [names] names the lead kept for tags since deleted
 */
export function entryLabel(entry, list, lang = 'en', names) {
  if (!isTagEntry(entry)) return String(entry || '');
  const id = entryId(entry);
  const tag = list.find((t) => t.id === id);
  if (tag) return tagName(tag, lang);
  if (names && names[id]) return names[id];
  const def = BUILTIN.get(id);
  return def ? (def[lang] || def.en) : id;
}

/**
 * Turn a lead's entries into tags of this phone's list where they match: tags
 * this phone knows stay, others (text, or a colleague's tag) are matched by name,
 * and what doesn't match is kept as text.
 */
export function normalizeEntries(entries, list, names) {
  const out = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry !== 'string' || !entry.trim()) continue;
    let value;
    if (isTagEntry(entry)) {
      const id = entryId(entry);
      if (list.some((t) => t.id === id)) value = entry;
      else {
        const name = (names && names[id]) || (BUILTIN.get(id) ? BUILTIN.get(id).en : '');
        const match = name && findTag(list, name);
        value = match ? tagEntry(match.id) : (name || null);
      }
    } else {
      const text = entry.trim();
      const match = findTag(list, text);
      value = match ? tagEntry(match.id) : text;
    }
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

/** Names of a lead's own (non built-in) tags, sent along so a colleague's phone can match them. */
export function namesForSharing(entries, list) {
  const names = {};
  for (const entry of entries || []) {
    if (!isTagEntry(entry)) continue;
    const id = entryId(entry);
    const tag = list.find((t) => t.id === id);
    if (tag && (tag.name || !BUILTIN.has(id))) names[id] = tagName(tag, 'en');
  }
  return names;
}

/** A new id for a tag someone adds. */
export function newTagId() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `u.${Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 10)}`;
}
