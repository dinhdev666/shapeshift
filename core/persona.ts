// One frozen persona record per (salt, origin) that every surface reads.
//
// Why this file exists (FEAT-02): each surface used to pick its own value from
// its own hash stream, so a page could always find a pair that disagreed -
// `deviceMemory: 16` on a browser that caps at 8, `es-ES` beside `Asia/Bangkok`,
// `MacIntel` beside `maxTouchPoints: 5`, a spoofed panel beside a `device-width`
// query answered by the real one. A single wrong value is a hypothesis; two
// values that cannot belong to one machine are a proof, and that proof costs a
// fingerprinter nothing. This module is the one place that decides WHICH machine
// the page is looking at: OS family, locale, timezone, screen geometry, core
// count, memory class and the touch capability that follows from the OS.
//
// Two rules the derivation obeys:
//
//   1. PURITY. The record is a function of (seed, host hints, pinned persona)
//      and nothing else - no `Math.random`, no `Date.now`, no `new Date()` with
//      no argument. The host is read ONCE by `readHost()` and used only as
//      a FILTER (which zones are plausible on this machine, how many cores it
//      really has, what its panel scale is), never as a hash key. That is what
//      makes the same (salt, origin) report the same zone on both sides of a
//      DST boundary (ORACLE-22): today's offset never reaches the derivation.
//
//   2. ONE COPY, TWO WORLDS. page_world_injector.js cannot load this file - the
//      manifest injects it alone into the MAIN world, exactly like
//      core/chrome-versions.js - so it carries an inlined copy of the tables and
//      of `readHost`/`createPersona`. The two copies MUST stay identical;
//      scripts/tests/persona.ts evaluates both and compares the records they
//      produce over hundreds of seeds, hosts and pins.
(function () {
  'use strict';

  // --- OS families ---------------------------------------------------------
  //
  // The three desktop families the rest of the engine can build a coherent
  // machine from. hooks_useragent.js, hooks_webgl.js and page_world_injector.js
  // all fold this SAME list with this SAME (seed, ':persona') key, so the UA
  // platform, the client hints, the GPU renderer and this record can never
  // describe three different machines. The order is part of the contract: the
  // pick is an unsigned hash modulo the length.
  const DESKTOP_OS = ['windows', 'mac', 'linux'];

  // 'android' is reserved and NOT reachable from a stored config: the schema's
  // `persona` enum offers only the three desktop families, and neither
  // `PERSONA_MODES` copy lists it (SHAPE-27 - this comment used to claim an
  // explicit `persona: 'android'` pin could reach it, which no config could
  // carry). The profile is kept because the record it produces is what the
  // mobile branch ORACLE-08/-09 exercises directly, and because a future
  // Android persona needs somewhere to start. Shipping that pin means adding
  // 'android' to the schema enum, to both PERSONA_MODES lists and to the UA hook
  // and WebGL renderer tables IN THE SAME COMMIT - a persona that claims mobile,
  // touch and Roboto beside a `Win32` platform and a Windows renderer is a
  // harder tell than the desktop set it would replace.
  const OS_PROFILES = {
    windows: { mobile: false, memory: [4, 8] },
    mac: { mobile: false, memory: [8] },
    linux: { mobile: false, memory: [2, 4, 8] },
    android: { mobile: true, memory: [2, 4] }
  };

  // PROP-23: this used to carry an `OS_FONTS` allowlist per family, published on
  // the record as `record.fonts` for "the font surface to answer
  // document.fonts.check() from". Nothing read it: the live answer comes from
  // FONT_FAMILIES in content/hooks_fonts.js and its inlined copy in
  // page_world_injector.js, and by the time this was removed the dead table had
  // already drifted from both (6 families for windows against 59, 5 for linux
  // against 22) - so the one record a page-facing surface reads described a
  // machine the surface did not answer from. A second font list is a trap, not a
  // fallback: there is exactly one now.

  // --- Locale / timezone coherence (ORACLE-02) -----------------------------
  //
  // A locale and a timezone are two halves of one identity: a real machine's
  // navigator locale names the region it sits in, and its IANA zone names the
  // same region. `es-ES` beside `Asia/Bangkok` is not a machine that exists, so
  // the two are no longer chosen independently - a locale is only ever paired
  // with a zone from ITS OWN list, and a zone is only ever paired with a locale
  // that lists it.
  //
  // BUG-08: every key is an assigned BCP-47 primary language whose region is
  // the ZONE_COUNTRY of every zone it lists. The old table carried unassigned
  // language subtags (mm-MM, ws-WS, ki-KI, ...) and listed zones in countries
  // whose language the tag did not name (es-AR on Chile, en-US on Greenland),
  // so a shuffled locale could report a pair no real browser produces. Each
  // zone now belongs only to locales of its own country; the two bilingual
  // entries that remain (Toronto en-CA/fr-CA, Kolkata en-IN/hi-IN) name the
  // same country in both languages.
  const LOCALE_ZONES = {
    'en-US': [
      'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
      'America/Phoenix', 'America/Anchorage', 'Pacific/Honolulu', 'America/Adak', 'America/Juneau',
      'America/Nome', 'America/Sitka'
    ],
    'en-GB': ['Europe/London'],
    'en-CA': [
      'America/Toronto', 'America/Vancouver', 'America/Edmonton', 'America/Winnipeg',
      'America/Halifax', 'America/St_Johns', 'America/Glace_Bay', 'America/Moncton',
      'America/Whitehorse'
    ],
    'en-AU': [
      'Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane', 'Australia/Perth',
      'Australia/Adelaide', 'Australia/Darwin', 'Australia/Eucla', 'Australia/Lord_Howe',
      'Australia/Broken_Hill'
    ],
    'en-IN': ['Asia/Kolkata'],
    'en-NZ': ['Pacific/Auckland', 'Pacific/Chatham'],
    'en-ZA': ['Africa/Johannesburg'],
    'de-DE': ['Europe/Berlin'],
    'de-AT': ['Europe/Vienna'],
    'fr-FR': ['Europe/Paris'],
    'fr-CA': ['America/Toronto'],
    'es-ES': ['Europe/Madrid', 'Atlantic/Canary'],
    'es-MX': [
      'America/Mexico_City', 'America/Monterrey', 'America/Tijuana', 'America/Hermosillo',
      'America/Mazatlan'
    ],
    'es-AR': ['America/Argentina/Buenos_Aires'],
    'pt-BR': [
      'America/Sao_Paulo', 'America/Bahia', 'America/Fortaleza', 'America/Manaus', 'America/Noronha'
    ],
    'pt-PT': ['Europe/Lisbon', 'Atlantic/Azores'],
    'ja-JP': ['Asia/Tokyo'],
    'vi-VN': ['Asia/Ho_Chi_Minh'],
    'th-TH': ['Asia/Bangkok'],
    'id-ID': ['Asia/Jakarta'],
    'km-KH': ['Asia/Phnom_Penh'],
    'lo-LA': ['Asia/Vientiane'],
    'zh-CN': ['Asia/Shanghai'],
    'zh-TW': ['Asia/Taipei'],
    'zh-HK': ['Asia/Hong_Kong'],
    'ko-KR': ['Asia/Seoul'],
    'en-SG': ['Asia/Singapore'],
    'en-PH': ['Asia/Manila'],
    'en-NG': ['Africa/Lagos'],
    'en-KE': ['Africa/Nairobi'],
    'en-AE': ['Asia/Dubai'],
    'en-PK': ['Asia/Karachi'],
    'en-BD': ['Asia/Dhaka'],
    'en-LK': ['Asia/Colombo'],
    'hi-IN': ['Asia/Kolkata'],
    'uz-UZ': ['Asia/Tashkent'],
    'az-AZ': ['Asia/Baku'],
    'ru-RU': [
      'Europe/Moscow', 'Asia/Vladivostok', 'Asia/Anadyr', 'Asia/Magadan', 'Asia/Sakhalin',
      'Asia/Srednekolymsk'
    ],
    'it-IT': ['Europe/Rome'],
    'nl-NL': ['Europe/Amsterdam'],
    'pl-PL': ['Europe/Warsaw'],
    'fr-BE': ['Europe/Brussels'],
    'tr-TR': ['Europe/Istanbul'],
    'ar-EG': ['Africa/Cairo'],
    'ar-SA': ['Asia/Riyadh'],
    'es-CO': ['America/Bogota'],
    'es-PE': ['America/Lima'],
    'el-GR': ['Europe/Athens'],
    'fi-FI': ['Europe/Helsinki'],
    'ro-RO': ['Europe/Bucharest'],
    'ky-KG': ['Asia/Bishkek'],
    'es-BO': ['America/La_Paz'],
    'es-VE': ['America/Caracas'],
    'es-CL': ['America/Coyhaique', 'America/Santiago', 'Pacific/Easter'],
    'fr-PF': ['Pacific/Marquesas', 'Pacific/Gambier', 'Pacific/Tahiti'],
    'pt-CV': ['Atlantic/Cape_Verde'],
    'ne-NP': ['Asia/Katmandu'],
    'fa-IR': ['Asia/Tehran'],
    'mh-MH': ['Pacific/Kwajalein', 'Pacific/Majuro'],
    'to-TO': ['Pacific/Tongatapu'],
    'fj-FJ': ['Pacific/Fiji'],
    'kl-GL': ['America/Godthab', 'America/Scoresbysund', 'America/Thule'],
    'en-UM': ['Pacific/Midway', 'Pacific/Wake'],
    'sm-AS': ['Pacific/Pago_Pago'],
    'en-GH': ['Africa/Accra'],
    'en-AQ': ['Antarctica/McMurdo', 'Antarctica/Troll'],
    'en-GS': ['Atlantic/South_Georgia'],
    'en-PN': ['Pacific/Pitcairn'],
    'en-BM': ['Atlantic/Bermuda'],
    'en-CC': ['Indian/Cocos'],
    'en-NF': ['Pacific/Norfolk'],
    'en-CK': ['Pacific/Rarotonga'],
    'fr-CI': ['Africa/Abidjan'],
    'ar-DZ': ['Africa/Algiers'],
    'ar-TN': ['Africa/Tunis'],
    'fr-PM': ['America/Miquelon'],
    'es-PY': ['America/Asuncion'],
    'pt-MZ': ['Africa/Maputo'],
    'fa-AF': ['Asia/Kabul'],
    'kk-KZ': ['Asia/Almaty', 'Asia/Qostanay'],
    'my-MM': ['Asia/Rangoon'],
    'en-KI': ['Pacific/Enderbury', 'Pacific/Kiritimati', 'Pacific/Tarawa'],
    'en-FM': ['Pacific/Kosrae', 'Pacific/Ponape'],
    'en-TK': ['Pacific/Fakaofo'],
    'sm-WS': ['Pacific/Apia'],
    'en-PG': ['Pacific/Bougainville'],
    'bi-VU': ['Pacific/Efate'],
    'en-SB': ['Pacific/Guadalcanal'],
    'na-NR': ['Pacific/Nauru'],
    'en-NU': ['Pacific/Niue'],
    'fr-NC': ['Pacific/Noumea'],
    'en-TV': ['Pacific/Funafuti'],
    'fr-WF': ['Pacific/Wallis']
  };

  // Reverse index, built once. A zone reachable from two locales (Toronto is
  // both en-CA and fr-CA in Canada) keeps BOTH, so the locale pick below can
  // land on either and still describe the same region.
  const ZONE_LOCALES = (function () {
    const index = {} as Record<string, string[]>;
    for (const locale in LOCALE_ZONES) {
      const zones = LOCALE_ZONES[locale];
      for (let i = 0; i < zones.length; i++) {
        if (!index[zones[i]]) index[zones[i]] = [];
        if (index[zones[i]].indexOf(locale) === -1) index[zones[i]].push(locale);
      }
    }
    return index;
  })();

  // Sorted so the candidate pool has one order that never depends on the order
  // the tables above happen to be written in - a table edit must not silently
  // reshuffle every existing identity's zone.
  const ALL_ZONES = Object.keys(ZONE_LOCALES).sort();

  // ORACLE-22 (IP plausibility): the ISO country a zone belongs to. A zone's DST
  // signature is shared by whole continents - Asia/Bangkok, Asia/Jakarta,
  // Asia/Phnom_Penh and Asia/Vientiane all answer [+420, +420] exactly like
  // Asia/Ho_Chi_Minh - so a signature-only pool let a Vietnamese address claim
  // Indonesia while the request came from a Vietnamese IP. Timezone-to-IP is one
  // of the cheapest cross-checks a bot manager runs, and it does not need the
  // offset to be wrong to fire: the IANA NAME is the tell.
  //
  // IP-06: this used to be DERIVED from the locale table - "the region of the
  // first locale that lists this zone" - and that answer was wrong for every zone
  // whose first locale is a foreign-language one. `Asia/Singapore` is listed by
  // `en-SG` and by `en-GB`, and `en-GB` comes first in LOCALE_ZONES, so the
  // Singapore zone was reported as GB: a host on a Singapore IP was matched
  // against a pool of British zones, and the same-country filter - the whole
  // point of ORACLE-22 - inverted into a cross-country one. The country is a
  // property of the ZONE, not of which locale happens to mention it, so it is
  // written down explicitly. One entry per zone in the table; the determinism
  // suite fails on a missing one.
  const ZONE_COUNTRY: Record<string, string> = {
    'Africa/Abidjan': 'CI',
    'Africa/Accra': 'GH',
    'Africa/Algiers': 'DZ',
    'Africa/Cairo': 'EG',
    'Africa/Johannesburg': 'ZA',
    'Africa/Lagos': 'NG',
    'Africa/Maputo': 'MZ',
    'Africa/Nairobi': 'KE',
    'Africa/Tunis': 'TN',
    'America/Adak': 'US',
    'America/Anchorage': 'US',
    'America/Argentina/Buenos_Aires': 'AR',
    'America/Asuncion': 'PY',
    'America/Bahia': 'BR',
    'America/Bogota': 'CO',
    'America/Caracas': 'VE',
    'America/Chicago': 'US',
    'America/Coyhaique': 'CL',
    'America/Denver': 'US',
    'America/Edmonton': 'CA',
    'America/Fortaleza': 'BR',
    'America/Glace_Bay': 'CA',
    'America/Godthab': 'GL',
    'America/Halifax': 'CA',
    'America/Hermosillo': 'MX',
    'America/Juneau': 'US',
    'America/La_Paz': 'BO',
    'America/Lima': 'PE',
    'America/Los_Angeles': 'US',
    'America/Manaus': 'BR',
    'America/Mazatlan': 'MX',
    'America/Mexico_City': 'MX',
    'America/Miquelon': 'PM',
    'America/Moncton': 'CA',
    'America/Monterrey': 'MX',
    'America/New_York': 'US',
    'America/Nome': 'US',
    'America/Noronha': 'BR',
    'America/Phoenix': 'US',
    'America/Santiago': 'CL',
    'America/Sao_Paulo': 'BR',
    'America/Scoresbysund': 'GL',
    'America/Sitka': 'US',
    'America/St_Johns': 'CA',
    'America/Thule': 'GL',
    'America/Tijuana': 'MX',
    'America/Toronto': 'CA',
    'America/Vancouver': 'CA',
    'America/Whitehorse': 'CA',
    'America/Winnipeg': 'CA',
    'Antarctica/McMurdo': 'AQ',
    'Antarctica/Troll': 'AQ',
    'Asia/Almaty': 'KZ',
    'Asia/Anadyr': 'RU',
    'Asia/Baku': 'AZ',
    'Asia/Bangkok': 'TH',
    'Asia/Bishkek': 'KG',
    'Asia/Colombo': 'LK',
    'Asia/Dhaka': 'BD',
    'Asia/Dubai': 'AE',
    'Asia/Ho_Chi_Minh': 'VN',
    'Asia/Hong_Kong': 'HK',
    'Asia/Jakarta': 'ID',
    'Asia/Kabul': 'AF',
    'Asia/Karachi': 'PK',
    'Asia/Katmandu': 'NP',
    'Asia/Kolkata': 'IN',
    'Asia/Magadan': 'RU',
    'Asia/Manila': 'PH',
    'Asia/Phnom_Penh': 'KH',
    'Asia/Qostanay': 'KZ',
    'Asia/Rangoon': 'MM',
    'Asia/Riyadh': 'SA',
    'Asia/Sakhalin': 'RU',
    'Asia/Seoul': 'KR',
    'Asia/Shanghai': 'CN',
    'Asia/Singapore': 'SG',
    'Asia/Srednekolymsk': 'RU',
    'Asia/Taipei': 'TW',
    'Asia/Tashkent': 'UZ',
    'Asia/Tehran': 'IR',
    'Asia/Tokyo': 'JP',
    'Asia/Vientiane': 'LA',
    'Asia/Vladivostok': 'RU',
    'Atlantic/Azores': 'PT',
    'Atlantic/Bermuda': 'BM',
    'Atlantic/Canary': 'ES',
    'Atlantic/Cape_Verde': 'CV',
    'Atlantic/South_Georgia': 'GS',
    'Australia/Adelaide': 'AU',
    'Australia/Brisbane': 'AU',
    'Australia/Broken_Hill': 'AU',
    'Australia/Darwin': 'AU',
    'Australia/Eucla': 'AU',
    'Australia/Lord_Howe': 'AU',
    'Australia/Melbourne': 'AU',
    'Australia/Perth': 'AU',
    'Australia/Sydney': 'AU',
    'Europe/Amsterdam': 'NL',
    'Europe/Athens': 'GR',
    'Europe/Berlin': 'DE',
    'Europe/Brussels': 'BE',
    'Europe/Bucharest': 'RO',
    'Europe/Helsinki': 'FI',
    'Europe/Istanbul': 'TR',
    'Europe/Lisbon': 'PT',
    'Europe/London': 'GB',
    'Europe/Madrid': 'ES',
    'Europe/Moscow': 'RU',
    'Europe/Paris': 'FR',
    'Europe/Rome': 'IT',
    'Europe/Vienna': 'AT',
    'Europe/Warsaw': 'PL',
    'Indian/Cocos': 'CC',
    'Pacific/Apia': 'WS',
    'Pacific/Auckland': 'NZ',
    'Pacific/Bougainville': 'PG',
    'Pacific/Chatham': 'NZ',
    'Pacific/Easter': 'CL',
    'Pacific/Efate': 'VU',
    'Pacific/Enderbury': 'KI',
    'Pacific/Fakaofo': 'TK',
    'Pacific/Fiji': 'FJ',
    'Pacific/Funafuti': 'TV',
    'Pacific/Gambier': 'PF',
    'Pacific/Guadalcanal': 'SB',
    'Pacific/Honolulu': 'US',
    'Pacific/Kiritimati': 'KI',
    'Pacific/Kosrae': 'FM',
    'Pacific/Kwajalein': 'MH',
    'Pacific/Majuro': 'MH',
    'Pacific/Marquesas': 'PF',
    'Pacific/Midway': 'UM',
    'Pacific/Nauru': 'NR',
    'Pacific/Niue': 'NU',
    'Pacific/Norfolk': 'NF',
    'Pacific/Noumea': 'NC',
    'Pacific/Pago_Pago': 'AS',
    'Pacific/Pitcairn': 'PN',
    'Pacific/Ponape': 'FM',
    'Pacific/Rarotonga': 'CK',
    'Pacific/Tahiti': 'PF',
    'Pacific/Tarawa': 'KI',
    'Pacific/Tongatapu': 'TO',
    'Pacific/Wake': 'UM',
    'Pacific/Wallis': 'WF'
  };

  // The country of a zone, or null when the table has no entry (which excludes it
  // from a same-country pool rather than guessing). Region-less locales (a bare
  // `en`) never reach this function any more: the country comes from the zone.
  function zoneCountry (zone: string): string | null {
    const country = ZONE_COUNTRY[zoneKey(zone) as string];
    return country || null;
  }

  // ORACLE-22 (zone aliases): the name a machine reports is not always the name
  // this table is keyed by. `Intl.DateTimeFormat().resolvedOptions().timeZone`
  // answers `Asia/Saigon` on a host whose table entry is `Asia/Ho_Chi_Minh`, and
  // `US/Eastern` where the table says `America/New_York`. A raw-string lookup
  // therefore found no country for those hosts and skipped the filter entirely -
  // the failure was silent, which is why it needed a live probe to see. `zoneKey`
  // maps either spelling onto the table's entry.
  //
  // The fast path is a plain table hit, which is what a host whose zone is
  // written the table's way takes. Only a miss pays for the alias index, and only
  // once per realm: it asks `Intl` for the canonical name of every table zone
  // (the same pure call `zoneOffsetMinutes` already makes) and answers the
  // written name back. No clock, no RNG, no network.
  let aliasIndex: Record<string, string> | null = null;
  function canonicalName (zone: string): string | null {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
    } catch (_) {
      return null;
    }
  }

  // IMP-02: zoneReportName is called for the chosen zone and every companion
  // zone on each derivation, so an uncached call built one Intl.DateTimeFormat
  // per name. The mapping is a pure property of the realm's tz database; cache
  // it per realm.
  const zoneReportNameCache = new Map<string, string>();
  // The name to REPORT for a zone: the one the engine resolves it to. Only zones
  // a browser would itself answer are legal answers to
  // `resolvedOptions().timeZone`, and the tzdb keeps backward aliases
  // (`Asia/Ho_Chi_Minh`, `Asia/Calcutta`, `Europe/Kiev`) that it never reports.
  function zoneReportName (zone: string): string {
    const cached = zoneReportNameCache.get(zone);
    if (cached !== undefined) return cached;
    const reported = canonicalName(zone) || zone;
    zoneReportNameCache.set(zone, reported);
    return reported;
  }
  // IMP-02: the cold alias probe used to canonicalise all 146 table zones just
  // to map one host alias onto its table key. These are the canonical names
  // this table's zone set resolves to that are not themselves table keys (the
  // tzdb's backward aliases). A static hit is the same answer with no Intl
  // sweep; an unknown host spelling still falls back to the dynamic index.
  const ZONE_CANONICAL_ALIASES: Record<string, string> = {
    'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
    'Asia/Saigon': 'Asia/Ho_Chi_Minh',
    'Asia/Calcutta': 'Asia/Kolkata'
  };
  function zoneKey (zone: string | null | undefined): string | null {
    if (!zone) return null;
    if (ZONE_LOCALES[zone]) return zone;
    const staticAlias = ZONE_CANONICAL_ALIASES[zone];
    if (staticAlias && ZONE_LOCALES[staticAlias]) return staticAlias;
    const canonical = canonicalName(zone);
    if (canonical && ZONE_LOCALES[canonical]) return canonical;
    if (!aliasIndex) {
      aliasIndex = {};
      for (let i = 0; i < ALL_ZONES.length; i++) {
        const written = ALL_ZONES[i];
        if (!aliasIndex[written]) aliasIndex[written] = written;
        const canon = canonicalName(written);
        if (canon && !aliasIndex[canon]) aliasIndex[canon] = written;
      }
    }
    if (canonical && aliasIndex[canonical]) return aliasIndex[canonical];
    return aliasIndex[zone] || canonical || zone;
  }

  // BUG-08: locale selection is a function of the zone's COUNTRY, never the
  // alphabetical first candidate. The old `slice().sort()[0]` gave Chile
  // es-AR (Argentina), Greenland en-US and American Samoa as-AS because the
  // wrong-country tag sorted first. Every candidate is filtered to the zone's
  // ZONE_COUNTRY; bilingual zones use an explicit preferred tag, and any
  // remaining ambiguity falls back to table order (stable in source, not a
  // locale-name sort).
  const ZONE_PREFERRED_LOCALE: Record<string, string> = {
    'America/Toronto': 'en-CA',
    'Asia/Kolkata': 'en-IN'
  };
  function localeRegion (locale: string): string {
    const dash = locale.indexOf('-');
    return dash === -1 ? '' : locale.slice(dash + 1);
  }
  function chooseLocaleForZone (zone: string): string | null {
    const choices = ZONE_LOCALES[zone];
    if (!choices || choices.length === 0) return null;
    const country = zoneCountry(zone);
    const sameCountry: string[] = [];
    if (country) {
      for (let i = 0; i < choices.length; i++) {
        if (localeRegion(choices[i]) === country) sameCountry.push(choices[i]);
      }
    }
    const pool = sameCountry.length > 0 ? sameCountry : choices;
    if (pool.length === 1) return pool[0];
    const preferred = ZONE_PREFERRED_LOCALE[zone];
    if (preferred && pool.indexOf(preferred) !== -1) return preferred;
    return pool[0];
  }

  // --- Screen families -----------------------------------------------------
  //
  // The weighted real-world resolution table that used to be copy-pasted into
  // hooks_screen.js and page_world_injector.js. One copy now, and both worlds
  // read the record instead of sampling it themselves.
  const SCREEN_FAMILIES = [
    { w: 1920, h: 1080, weight: 0.30 },  // Most common
    { w: 1366, h: 768, weight: 0.14 },
    { w: 2560, h: 1440, weight: 0.11 },
    { w: 1536, h: 864, weight: 0.09 },
    { w: 1440, h: 900, weight: 0.07 },
    { w: 1600, h: 900, weight: 0.06 },
    { w: 3840, h: 2160, weight: 0.04 },  // 4K
    { w: 2880, h: 1800, weight: 0.03 },  // Retina
    { w: 1280, h: 720, weight: 0.03 },
    { w: 1680, h: 1050, weight: 0.04 },  // Common laptop
    { w: 1920, h: 1200, weight: 0.04 },  // Common laptop
    { w: 3440, h: 1440, weight: 0.05 }   // Ultrawide monitor
  ];

  // Two FIXED instants, mid-January and mid-July 2024. A zone's offsets on
  // these two dates describe its DST RULES, which are constant, instead of what
  // its offset happens to be today (ORACLE-22). `Date.UTC` on literals is pure:
  // it never reads the wall clock.
  const SAMPLE_A_MS = Date.UTC(2024, 0, 15, 12, 0, 0);
  const SAMPLE_B_MS = Date.UTC(2024, 6, 15, 12, 0, 0);

  // Minutes EAST of UTC for `zone` at the fixed instant `ms` (so Europe/Berlin
  // is +60 in January and +120 in July). null when the zone is unknown to this
  // build's tz database, which makes it ineligible rather than guessed.
  function zoneOffsetMinutes (zone: string, ms: number): number | null {
    try {
      const dtf = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hour12: false,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit'
      });
      const date = new Date(ms);
      const parts = dtf.formatToParts(date);
      const m = {} as Record<string, string>;
      for (let i = 0; i < parts.length; i++) {
        if (parts[i].type !== 'literal') m[parts[i].type] = parts[i].value;
      }
      const asUTC = Date.UTC(+m.year, +m.month - 1, +m.day, +m.hour, +m.minute, +m.second);
      return Math.round((asUTC - ms) / 60000);
    } catch (_) {
      return null;
    }
  }

  // Per-zone DST signature: minutes east of UTC on the two fixed instants below.
  //
  // GAP-39: this table used to be computed at runtime - a `DateTimeFormat` plus
  // a `formatToParts` per zone on two instants: 156 constructions for the 78
  // zones plus 3 for the host's own offsets, 4.82 ms measured for the FIRST
  // derivation in a realm, against 0.031 ms for every later one. That cost was
  // paid on every document, at document_start, in BOTH worlds, so a page with 20
  // frames spent ~96 ms of main-thread time before a single hook was installed.
  // The signature is a property of the tz database and of two FIXED instants,
  // i.e. of this source file, so it is committed here instead of rebuilt per
  // realm. `zoneOffsetMinutes` stays: it is still the only way to read the
  // HOST's own two offsets in readHost. The table is the authority, so refreshing
  // it on a tz-database release is the deliberate `node scripts/regen-zones.ts`
  // step (its diff is the review artefact) rather than a test that compares this
  // file against whichever tzdata the runner happens to carry;
  // scripts/tests/determinism.ts gates what the derivation actually depends on -
  // complete coverage, legal entries, and no inverted pair.
  const ZONE_SIGNATURES = {
    'Africa/Abidjan': [0, 0],
    'Africa/Accra': [0, 0],
    'Africa/Algiers': [60, 60],
    'Africa/Cairo': [120, 180],
    'Africa/Johannesburg': [120, 120],
    'Africa/Lagos': [60, 60],
    'Africa/Maputo': [120, 120],
    'Africa/Nairobi': [180, 180],
    'Africa/Tunis': [60, 60],
    'America/Adak': [-600, -540],
    'America/Anchorage': [-540, -480],
    'America/Argentina/Buenos_Aires': [-180, -180],
    'America/Asuncion': [-180, -240],
    'America/Bahia': [-180, -180],
    'America/Bogota': [-300, -300],
    'America/Caracas': [-240, -240],
    'America/Chicago': [-360, -300],
    'America/Coyhaique': [-180, -240],
    'America/Denver': [-420, -360],
    'America/Edmonton': [-420, -360],
    'America/Fortaleza': [-180, -180],
    'America/Glace_Bay': [-240, -180],
    'America/Godthab': [-120, -60],
    'America/Halifax': [-240, -180],
    'America/Hermosillo': [-420, -420],
    'America/Juneau': [-540, -480],
    'America/La_Paz': [-240, -240],
    'America/Lima': [-300, -300],
    'America/Los_Angeles': [-480, -420],
    'America/Manaus': [-240, -240],
    'America/Mazatlan': [-420, -420],
    'America/Mexico_City': [-360, -360],
    'America/Miquelon': [-180, -120],
    'America/Moncton': [-240, -180],
    'America/Monterrey': [-360, -360],
    'America/New_York': [-300, -240],
    'America/Nome': [-540, -480],
    'America/Noronha': [-120, -120],
    'America/Phoenix': [-420, -420],
    'America/Santiago': [-180, -240],
    'America/Sao_Paulo': [-180, -180],
    'America/Scoresbysund': [-60, -60],
    'America/Sitka': [-540, -480],
    'America/St_Johns': [-210, -150],
    'America/Thule': [-240, -180],
    'America/Tijuana': [-480, -420],
    'America/Toronto': [-300, -240],
    'America/Vancouver': [-480, -420],
    'America/Whitehorse': [-420, -420],
    'America/Winnipeg': [-360, -300],
    'Antarctica/McMurdo': [780, 720],
    'Antarctica/Troll': [0, 120],
    'Asia/Almaty': [360, 300],
    'Asia/Anadyr': [720, 720],
    'Asia/Baku': [240, 240],
    'Asia/Bangkok': [420, 420],
    'Asia/Bishkek': [360, 360],
    'Asia/Colombo': [330, 330],
    'Asia/Dhaka': [360, 360],
    'Asia/Dubai': [240, 240],
    'Asia/Ho_Chi_Minh': [420, 420],
    'Asia/Hong_Kong': [480, 480],
    'Asia/Jakarta': [420, 420],
    'Asia/Kabul': [270, 270],
    'Asia/Karachi': [300, 300],
    'Asia/Katmandu': [345, 345],
    'Asia/Kolkata': [330, 330],
    'Asia/Magadan': [660, 660],
    'Asia/Manila': [480, 480],
    'Asia/Phnom_Penh': [420, 420],
    'Asia/Qostanay': [360, 300],
    'Asia/Rangoon': [390, 390],
    'Asia/Riyadh': [180, 180],
    'Asia/Sakhalin': [660, 660],
    'Asia/Seoul': [540, 540],
    'Asia/Shanghai': [480, 480],
    'Asia/Singapore': [480, 480],
    'Asia/Srednekolymsk': [660, 660],
    'Asia/Taipei': [480, 480],
    'Asia/Tashkent': [300, 300],
    'Asia/Tehran': [210, 210],
    'Asia/Tokyo': [540, 540],
    'Asia/Vientiane': [420, 420],
    'Asia/Vladivostok': [600, 600],
    'Atlantic/Azores': [-60, 0],
    'Atlantic/Bermuda': [-240, -180],
    'Atlantic/Canary': [0, 60],
    'Atlantic/Cape_Verde': [-60, -60],
    'Atlantic/South_Georgia': [-120, -120],
    'Australia/Adelaide': [630, 570],
    'Australia/Brisbane': [600, 600],
    'Australia/Broken_Hill': [630, 570],
    'Australia/Darwin': [570, 570],
    'Australia/Eucla': [525, 525],
    'Australia/Lord_Howe': [660, 630],
    'Australia/Melbourne': [660, 600],
    'Australia/Perth': [480, 480],
    'Australia/Sydney': [660, 600],
    'Europe/Amsterdam': [60, 120],
    'Europe/Athens': [120, 180],
    'Europe/Berlin': [60, 120],
    'Europe/Brussels': [60, 120],
    'Europe/Bucharest': [120, 180],
    'Europe/Helsinki': [120, 180],
    'Europe/Istanbul': [180, 180],
    'Europe/Lisbon': [0, 60],
    'Europe/London': [0, 60],
    'Europe/Madrid': [60, 120],
    'Europe/Moscow': [180, 180],
    'Europe/Paris': [60, 120],
    'Europe/Rome': [60, 120],
    'Europe/Vienna': [60, 120],
    'Europe/Warsaw': [60, 120],
    'Indian/Cocos': [390, 390],
    'Pacific/Apia': [780, 780],
    'Pacific/Auckland': [780, 720],
    'Pacific/Bougainville': [660, 660],
    'Pacific/Chatham': [825, 765],
    'Pacific/Easter': [-300, -360],
    'Pacific/Efate': [660, 660],
    'Pacific/Enderbury': [780, 780],
    'Pacific/Fakaofo': [780, 780],
    'Pacific/Fiji': [720, 720],
    'Pacific/Funafuti': [720, 720],
    'Pacific/Gambier': [-540, -540],
    'Pacific/Guadalcanal': [660, 660],
    'Pacific/Honolulu': [-600, -600],
    'Pacific/Kiritimati': [840, 840],
    'Pacific/Kosrae': [660, 660],
    'Pacific/Kwajalein': [720, 720],
    'Pacific/Majuro': [720, 720],
    'Pacific/Marquesas': [-570, -570],
    'Pacific/Midway': [-660, -660],
    'Pacific/Nauru': [720, 720],
    'Pacific/Niue': [-660, -660],
    'Pacific/Norfolk': [720, 660],
    'Pacific/Noumea': [660, 660],
    'Pacific/Pago_Pago': [-660, -660],
    'Pacific/Pitcairn': [-480, -480],
    'Pacific/Ponape': [660, 660],
    'Pacific/Rarotonga': [-600, -600],
    'Pacific/Tahiti': [-600, -600],
    'Pacific/Tarawa': [720, 720],
    'Pacific/Tongatapu': [780, 780],
    'Pacific/Wake': [720, 720],
    'Pacific/Wallis': [720, 720]
  };

  // Per-zone DST signature, resolved once per realm. It is a property of the tz
  // database, not of the clock, so memoising it cannot make two derivations on
  // the same machine disagree.
  let zoneSignatureCache: Record<string, { a: number | null; b: number | null }> | null = null;

  function zoneSignatures (): Record<string, { a: number | null; b: number | null }> {
    if (zoneSignatureCache) return zoneSignatureCache;
    const table = {} as Record<string, { a: number | null; b: number | null }>;
    for (let i = 0; i < ALL_ZONES.length; i++) {
      const zone = ALL_ZONES[i];
      const committed = ZONE_SIGNATURES[zone];
      // A zone that reached LOCALE_ZONES without the table being regenerated is
      // measured the old way rather than dropped: correctness first, and the
      // determinism suite fails on the missing entry so it cannot stay that way.
      table[zone] = committed
        ? { a: committed[0], b: committed[1] }
        : {
            a: zoneOffsetMinutes(zone, SAMPLE_A_MS),
            b: zoneOffsetMinutes(zone, SAMPLE_B_MS)
          };
    }
    zoneSignatureCache = table;
    return table;
  }

  // Host hints: the only things this module is allowed to learn from the
  // machine. Read once, by the caller, and then only used as filters.
  //
  // GAP-76: this used to re-read the globals on every createPersona() call.
  // The ISOLATED hooks patch `screen.width`, `devicePixelRatio` and
  // `hardwareConcurrency` with the persona's own values, so the SECOND read
  // saw the spoofed screen and fed it back in as the "real" host - the record
  // for a given seed drifted once the hooks were installed, and the drift was
  // different per seed. Measured: 22.9 % of identities produced a different
  // record after the hooks ran. The hints are now captured ONCE per realm and
  // reused; a caller that wants a synthetic machine still passes it through
  // the `host` option to createPersona(), which bypasses the cache.
  let hostHints: ssPersonaHostHints | null = null;
  function readHost (): ssPersonaHostHints {
    if (hostHints) return hostHints;
    // The JSDoc type is the narrowing `tsc --noEmit` needs: the `|| {}` fallback
    // makes the initializer a `Navigator | {}` union, and every read below is on
    // the host field this module is allowed to touch.
    const nav = /** @type {{ hardwareConcurrency?: number }} */ (
      (typeof navigator !== 'undefined' && navigator) || {} as { hardwareConcurrency?: number }
    );
    // Read off `globalThis` rather than as bare identifiers: this module also
    // loads in the Node harness and in the ISOLATED world's sandboxes, where
    // `screen` and `devicePixelRatio` are simply absent, and a bare reference to
    // an undeclared global is a ReferenceError rather than `undefined`.
    const scr = /** @type {{ width?: number, height?: number }} */ (
      globalThis.screen || {} as { width?: number, height?: number }
    );
    const num = function (value: unknown, fallback: number): number {
      return typeof value === 'number' && isFinite(value) ? value : fallback;
    };
    let zone: string | null = null;
    try {
      zone = new Intl.DateTimeFormat().resolvedOptions().timeZone || null;
    } catch (_) {
      zone = null;
    }
    hostHints = {
      // Floored at 1 rather than 2: the persona's own floor is applied later,
      // so a host that hides the field must not silently become a 4-core box.
      cores: Math.max(1, Math.round(num(nav.hardwareConcurrency, 4))),
      dpr: num(globalThis.devicePixelRatio, 1),
      screenW: Math.max(1, Math.round(num(scr.width, 1920))),
      screenH: Math.max(1, Math.round(num(scr.height, 1080))),
      zone: zone,
      // East-of-UTC minutes on the two fixed instants, or null when the host has
      // no readable zone. Never today's offset: that is the ORACLE-22 bug.
      offsetA: zone ? zoneOffsetMinutes(zone, SAMPLE_A_MS) : null,
      offsetB: zone ? zoneOffsetMinutes(zone, SAMPLE_B_MS) : null
    };
    return hostHints;
  }

  /**
   * Pick a panel from the weighted family table.
   *
   * Round 6 (IMP-13): the pick ignored the host, so a 1366x768 panel could be
   * chosen on a 2560x1440 display. `innerWidth` is deliberately left real and is
   * a CSS measurement, exactly like the `screen.width` reported here, so a
   * maximised window then read `innerWidth > screen.width` - a state no real
   * machine can be in, and a standard spoof check. (Raising devicePixelRatio
   * cannot fix it: `screen.width` is CSS px, not device px.)
   *
   * Walk forward from the weighted pick to the first family that covers the
   * host's real screen, so the choice stays deterministic per seed. If no family
   * is large enough, fall back to the host's own size - coherence beats a
   * different number.
   *
   * @param {number} seed
   * @param {{screenW?: number, screenH?: number}} [host]
   * @returns {{w: number, h: number}}
   */
  function sampleResolution (seed: number, host?: { screenW?: number; screenH?: number }): { w: number; h: number } {
    const r = (globalThis.ssHashString ? globalThis.ssHashString(seed + ':screen:resolution') : 0) / 4294967296;
    let start = -1;
    let cumulative = 0;
    for (let i = 0; i < SCREEN_FAMILIES.length; i++) {
      cumulative += SCREEN_FAMILIES[i].weight;
      if (r < cumulative) { start = i; break; }
    }
    if (start === -1) start = 0;
    const realW = Number(host && host.screenW) || 0;
    const realH = Number(host && host.screenH) || 0;
    if (realW <= 0 || realH <= 0) {
      return { w: SCREEN_FAMILIES[start].w, h: SCREEN_FAMILIES[start].h };
    }
    for (let step = 0; step < SCREEN_FAMILIES.length; step++) {
      const family = SCREEN_FAMILIES[(start + step) % SCREEN_FAMILIES.length];
      if (family.w >= realW && family.h >= realH) return { w: family.w, h: family.h };
    }
    return { w: realW, h: realH };
  }

  type PersonaRecord = {
    os: string;
    mobile: boolean;
    locale: string | null;
    languages: string[] | null;
    zone: string | null;
    zones: string[];
    screen: { w: number; h: number; dpr: number };
    cores: number;
    memory: number;
    /**
     * IP-23: the touch-point count that goes with `mobile` - 0 on a desktop,
     * 5 on Android, 10 on a Windows touch machine. It is a separate observable
     * from the `mobile` flag (`navigator.maxTouchPoints` beside
     * `(pointer: coarse)`), so it is derived from the same flag and frozen with
     * the rest of the record: a surface reads it instead of inventing one.
     */
    maxTouchPoints: number;
  };

  function freezeRecord (record: PersonaRecord): PersonaRecord {
    try {
      Object.freeze(record.screen);
      Object.freeze(record.zones);
      if (record.languages) Object.freeze(record.languages);
      return Object.freeze(record);
    } catch (_) {
      return record;
    }
  }

  /**
   * Derive the persona record for one identity.
   * @param {number} seed - The per-origin seed (already derived from salt+origin).
   * @param {{pin?: string, host?: object}} [options]
   *   `pin` is the user's explicit OS family (config.persona / a per-origin
   *   override); `host` is the hint object from readHost(), injected so callers
   *   (and tests) can supply a synthetic machine.
   * @returns {object} Frozen persona record.
   */
  function derivePersona (seed: number, options?: { pin?: string; host?: ssPersonaHostHints }): Record<string, unknown> {
    const opts = options || {};
    const host = opts.host || readHost();
    const seedU = (seed >>> 0) || 0;
    const hash = globalThis.ssHashString;
    const pick = function <T>(key: string, list: T[]): T {
      return list[(hash ? hash(seedU + ':' + key) : 0) % list.length];
    };

    // --- OS family -------------------------------------------------------
    // Same key, same list, same modulo the UA and WebGL hooks use, so a page
    // that cross-checks platform against renderer against touch capability sees
    // one machine. A pinned family (Options "Identity", or a per-origin
    // override) wins over the draw.
    // `android` is accepted here so a test can drive the mobile branch, but no
    // config can deliver it (see the OS_PROFILES comment above).
    const allOs = ['windows', 'mac', 'linux', 'android'];
    const os = allOs.indexOf(opts.pin as string) !== -1
      ? opts.pin as string
      : DESKTOP_OS[(hash ? hash(seedU + ':persona') : 0) % DESKTOP_OS.length];
    const profile = OS_PROFILES[os];

    // --- Cores and memory (ORACLE-01) ------------------------------------
    // The core count stays host-relative on purpose: a 16-core claim from a
    // dual-core laptop is measurable through scheduling, and no page can tell a
    // 6 from an 8. The step is deterministic, so two reads never disagree.
    const CORE_STEPS = [-2, -1, 0, 1, 2];
    const cores = Math.max(2, host.cores + CORE_STEPS[(hash ? hash(seedU + ':nav:cores') : 0) % CORE_STEPS.length]);
    // `Navigator.deviceMemory` is specified as exactly one of
    // 0.25/0.5/1/2/4/8 and Chrome caps at 8. The old fuzz was
    // `max(4, real + hash % 5 - 2)`, which emitted 14-18: a value no browser
    // can report, and the cheapest "this is modified" probe there is. Pick from
    // the legal set for the family instead.
    const memory = pick<number>('persona:memory', profile.memory);

    // --- Screen geometry (ORACLE-05) -------------------------------------
    const resolution = sampleResolution(seedU, host);
    // The panel scale keeps tracking the host: screen.width / devicePixelRatio
    // has to imply a CSS screen size close to the real window, or the spoofed
    // screen contradicts the live viewport (P1 2.10). It is snapped to the
    // quarter steps an OS display-scale setting can actually produce - a raw
    // 1.81 is a ratio no operating system offers, and `(resolution: 1.81dppx)`
    // is a one-line tell on its own.
    const widthScale = host.screenW > 0 ? resolution.w / host.screenW : 1;
    const dpr = Math.min(3, Math.max(1, Math.round(host.dpr * widthScale * 4) / 4));

    // --- Locale and timezone (ORACLE-02 / ORACLE-22) ----------------------
    // The candidate pool is every zone whose DST SIGNATURE matches the host's -
    // both fixed-instant offsets equal - so the zone we pick can never
    // contradict the real `getTimezoneOffset()` on any date the page probes.
    // The hash is keyed on the seed alone; the host only filters, which is why
    // a January load and a July load from the same machine agree.
    const signatures: Record<string, { a: number | null; b: number | null }> = zoneSignatures();
    const eligible: string[] = [];
    if (typeof host.offsetA === 'number' && typeof host.offsetB === 'number') {
      for (let i = 0; i < ALL_ZONES.length; i++) {
        const sig = signatures[ALL_ZONES[i]];
        if (sig && sig.a === host.offsetA && sig.b === host.offsetB) eligible.push(ALL_ZONES[i]);
      }
    }

    // ORACLE-22: a matching DST signature keeps `getTimezoneOffset()` honest but
    // says nothing about WHERE the machine is, and the country is what a request
    // leaks through its IP. Prefer the host zone's own country when the tables
    // can name it; keep the signature-only pool when they cannot, so a host whose
    // zone is not in the table keeps the old (offset-correct) behaviour instead
    // of losing the surface.
    let pool = eligible;
    const hostCountry = host.zone ? zoneCountry(host.zone) : null;
    if (hostCountry) {
      const sameCountry: string[] = [];
      for (let i = 0; i < eligible.length; i++) {
        if (zoneCountry(eligible[i]) === hostCountry) sameCountry.push(eligible[i]);
      }
      if (sameCountry.length > 0) pool = sameCountry;
    }

    let zone: string | null = null;
    let locale: string | null = null;
    let zones: string[] = [];
    if (pool.length > 0) {
      zone = pool[(hash ? hash(seedU + ':tz') : 0) % pool.length];
      // IP-06/BUG-08: the locale is a FUNCTION of the zone, so the seed is NOT
      // consulted here. The country match + preferred map makes the answer the
      // same for every seed and every host without an alphabetical sort.
      locale = chooseLocaleForZone(zone) as string;
      zones = LOCALE_ZONES[locale].slice().sort();
      // ORACLE-22 (canonical spelling): the name this table is keyed by is not
      // always the name the engine reports. `Asia/Ho_Chi_Minh` is a backward
      // alias in the tzdb Chrome and Node ship - it is ABSENT from
      // `Intl.supportedValuesOf('timeZone')` while every zone a real machine
      // reports is present, and `Intl.DateTimeFormat(...).resolvedOptions()
      // .timeZone` answers `Asia/Saigon` - so reporting the table's spelling was
      // a one-line oracle. Emit the canonical name the engine itself would
      // report, for the zone and for the companion list, so they stay in step.
      zone = zoneReportName(zone);
      zones = zones.map(zoneReportName);
    } else {
      // No zone in the table shares this host's DST rules (an exotic offset, or
      // a host whose zone cannot be read). Coherence beats coverage: the real
      // zone and the real locale are the one pair that is guaranteed to agree,
      // so both surfaces are left alone rather than spoofed into a combination
      // no machine has. Callers see `locale === null` and skip the locale
      // spoof for the same reason.
      zone = host.zone || null;
      zones = host.zone ? [host.zone] : [];
    }

    return freezeRecord({
      os: os,
      // ORACLE-08/-09: `maxTouchPoints`, `(pointer: coarse)` and `(hover: none)`
      // are read from this one flag, so a desktop persona can never advertise a
      // touch surface and a touch persona can never advertise a mouse.
      mobile: profile.mobile === true,
      // IP-23: the NUMBER of touch points is a separate observable from the
      // `mobile` flag, and it used to be left to each surface to invent.
      // `navigator.maxTouchPoints` on a real device is 5 on Android and 10 on a
      // Windows touch machine, and 0 on every desktop - a mobile persona
      // answering 0 (or a desktop answering 5) is a one-line contradiction of
      // the `pointer: coarse` the same record advertises. Derived from the
      // record's own flags, so it can never disagree with them, and frozen with
      // the rest.
      maxTouchPoints: profile.mobile === true ? (os === 'windows' ? 10 : 5) : 0,
      locale: locale,
      // [primary, ...secondary] exactly like navigator.languages: the primary
      // tag first, then its base language, which is what a real browser keeps.
      languages: locale ? [locale, String(locale).split('-')[0]] : null,
      zone: zone,
      zones: zones,
      screen: { w: resolution.w, h: resolution.h, dpr: dpr },
      cores: cores,
      memory: memory
    });
  }

  // IMP-02: four ISOLATED hooks derive the same record for one frame, and the
  // derivation rebuilds locale/zone candidate lists and Intl formatters each
  // time. A host-free call is a pure function of (seed, pin) because readHost()
  // is captured once per realm, so memoise it. A caller that supplies synthetic
  // host hints (tests) bypasses the cache: the same (seed, pin) can describe
  // different machines, and those paths must stay host-keyed.
  const PERSONA_CACHE_MAX = 32;
  const personaCache = new Map<string, Record<string, unknown>>();
  function createPersona (seed: number, options?: { pin?: string; host?: ssPersonaHostHints }): Record<string, unknown> {
    const opts = options || {};
    if (opts.host) return derivePersona(seed, options);
    const seedU = (seed >>> 0) || 0;
    const pin = typeof opts.pin === 'string' ? opts.pin : '';
    const cacheKey = seedU + '\u0000' + pin;
    const cached = personaCache.get(cacheKey);
    if (cached) {
      // LRU: a revisited identity stays at the newest position.
      personaCache.delete(cacheKey);
      personaCache.set(cacheKey, cached);
      return cached;
    }
    const record = derivePersona(seed, options);
    personaCache.set(cacheKey, record);
    while (personaCache.size > PERSONA_CACHE_MAX) {
      const oldest = personaCache.keys().next().value as string;
      personaCache.delete(oldest);
    }
    return record;
  }

  globalThis.ssCreatePersona = createPersona;
})();
