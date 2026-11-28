/**
 * Countries are saved as two-letter codes (CZ, DE, GB) and shown by name in the
 * current language, so "Czechia", "Česko", "Czech Republic" and "CZ" are one country.
 * Text that can't be matched to a country is kept as it was typed.
 */

/** ISO 3166-1 country codes (plus Kosovo, XK). */
const CODES = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  + 'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR '
  + 'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP '
  + 'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT '
  + 'MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW '
  + 'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG '
  + 'UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW').split(' ');
const CODE_SET = new Set(CODES);

/** Other ways people write a country: short forms, older names, local names. */
const ALIASES = {
  CZ: ['czech republic', 'czech rep', 'czech', 'ceska republika', 'ceska rep', 'cr', 'cze', 'tschechien', 'tschechische republik', 'czechy', 'cesko republika'],
  SK: ['slovak republic', 'slovenska republika', 'svk', 'slowakei', 'slovak'],
  GB: ['uk', 'u k', 'great britain', 'britain', 'england', 'scotland', 'wales', 'northern ireland', 'velka britanie', 'anglie', 'skotsko', 'gbr', 'united kingdom of great britain and northern ireland'],
  US: ['usa', 'u s', 'u s a', 'united states of america', 'america', 'spojene staty americke', 'americka'],
  DE: ['deutschland', 'bundesrepublik deutschland', 'brd', 'deu', 'ger'],
  AT: ['osterreich', 'oesterreich', 'aut'],
  PL: ['polska', 'pol'],
  HU: ['magyarorszag', 'hun'],
  CH: ['schweiz', 'suisse', 'svizzera', 'che'],
  NL: ['holland', 'nederland', 'the netherlands', 'nizozemi', 'holandsko', 'nld'],
  BE: ['belgie', 'belgique', 'belgien'],
  FR: ['fra', 'frankreich'],
  IT: ['italia', 'ita', 'italien'],
  ES: ['espana', 'esp', 'spanien'],
  PT: ['prt'],
  DK: ['danmark', 'dnk'],
  SE: ['sverige', 'swe', 'schweden'],
  NO: ['norge', 'nor'],
  FI: ['suomi', 'fin'],
  GR: ['hellas', 'ellada', 'grc'],
  TR: ['turkey', 'turkiye', 'tur', 'turkei'],
  RU: ['russian federation', 'rossiya', 'rus'],
  UA: ['ukrajina', 'ukraina', 'ukr'],
  AE: ['uae', 'u a e', 'emirates'],
  KR: ['korea', 'republic of korea', 'kor'],
  CN: ['prc', 'peoples republic of china', 'chn'],
  SI: ['slovenija', 'svn'],
  HR: ['hrvatska', 'hrv'],
  RS: ['srbija', 'srb'],
  BA: ['bosna i hercegovina', 'bosnia'],
  RO: ['rou'],
  BG: ['balgariya', 'bgr'],
  LT: ['lietuva', 'ltu'],
  LV: ['latvija', 'lva'],
  EE: ['eesti', 'est'],
  IE: ['eire', 'irl'],
  LU: ['letzebuerg', 'lux'],
  IN: ['bharat', 'ind'],
  JP: ['nippon', 'jpn'],
  VA: ['holy see', 'vatican'],
  MK: ['macedonia'],
  CI: ['ivory coast'],
  CV: ['cabo verde'],
  SZ: ['swaziland'],
  MM: ['burma'],
  TL: ['east timor']
};

/** Countries offered first when several match equally well. */
const COMMON = 'CZ SK DE AT PL HU GB US FR IT ES NL BE CH SE DK NO FI IE PT GR RO BG HR SI RS UA TR LT LV EE LU CN JP KR IN AE IL CA AU BR MX SG'.split(' ');
const rank = (code) => { const i = COMMON.indexOf(code); return i < 0 ? COMMON.length : i; };

const LANGS = ['en', 'cs'];
const namers = {};

function namer(lang) {
  if (!(lang in namers)) {
    try { namers[lang] = new Intl.DisplayNames([lang], { type: 'region' }); } catch { namers[lang] = null; }
  }
  return namers[lang];
}

/** Lower case, no accents, no punctuation: "Česká republika" → "ceska republika". */
export function fold(text) {
  return String(text || '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\./g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\bst\b/g, 'saint')
    .trim()
    .replace(/^the /, '');
}

export const isCountryCode = (value) => typeof value === 'string' && CODE_SET.has(value);

/** The country's name in a language ('en' or 'cs'). */
export function countryName(code, lang = 'en') {
  if (!isCountryCode(code)) return '';
  const n = namer(lang) || namer('en');
  try { return (n && n.of(code)) || code; } catch { return code; }
}

let index = null;
let entries = null;

function build() {
  index = new Map();
  entries = CODES.map((code) => {
    const names = new Set([code.toLowerCase()]);
    for (const lang of LANGS) names.add(fold(countryName(code, lang)));
    for (const alias of ALIASES[code] || []) names.add(fold(alias));
    names.delete('');
    for (const name of names) if (!index.has(name)) index.set(name, code);
    return { code, names: [...names] };
  });
}

/** The code for something typed or read ("Česká republika" → "CZ"), or '' when unknown. */
export function countryCode(text) {
  // "ČR" is Czechia; without the accent it would read as Costa Rica's code.
  if (/^\s*Č\.?\s*R\.?\s*$/iu.test(String(text || ''))) return 'CZ';
  const key = fold(text);
  if (!key) return '';
  if (!index) build();
  return index.get(key) || '';
}

/** What to save: the code when the country is recognised, otherwise the text as typed. */
export function countryValue(text) {
  if (isCountryCode(text)) return text;
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return countryCode(clean) || clean;
}

/** What to show: the name in the given language, or the saved text. */
export function displayCountry(value, lang = 'en') {
  return isCountryCode(value) ? countryName(value, lang) : String(value || '');
}

/** Every name a saved country goes by, for search. */
export function countrySearchText(value) {
  if (!isCountryCode(value)) return String(value || '');
  return [value, ...LANGS.map((lang) => countryName(value, lang))].join(' ');
}

/**
 * Countries matching what has been typed so far, best first.
 * @returns {{code: string, name: string}[]}
 */
export function suggestCountries(query, lang = 'en', limit = 4) {
  const q = fold(query);
  if (!q) return [];
  if (!index) build();
  // Typed accents mean a name, not a code ("ně" is the start of Německo, not Niger's NE).
  const accented = /[^\p{ASCII}]/u.test(String(query));
  const scored = [];
  for (const { code, names } of entries) {
    const own = fold(countryName(code, lang));
    const codeName = code.toLowerCase();
    let score = Infinity;
    for (const name of names) {
      let s = Infinity;
      if (name === codeName) { if (name === q && !accented) s = 1.5; }
      else if (name === q) s = 0;
      else if (name.startsWith(q)) s = name === own ? 1 : 2;
      else if (q.length >= 2 && name.includes(` ${q}`)) s = 3;
      else if (q.length >= 3 && name.includes(q)) s = 4;
      if (s < score) score = s;
    }
    if (score < Infinity) scored.push({ code, name: countryName(code, lang), score });
  }
  return scored.sort((a, b) => a.score - b.score || rank(a.code) - rank(b.code) || a.name.localeCompare(b.name, lang))
    .slice(0, limit).map(({ code, name }) => ({ code, name }));
}
