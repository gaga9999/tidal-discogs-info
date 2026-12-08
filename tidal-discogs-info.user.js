// ==UserScript==
// @name         TIDAL × Discogs – Now Playing Info
// @namespace    local.tidal.discogs.info
// @version      1.0.0
// @description  Zeigt rechts oben Release-Datum, Discogs-IDs und Links zum aktuell laufenden TIDAL-Track.
// @author       local
// @match        https://tidal.com/*
// @match        https://listen.tidal.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      api.discogs.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

/* eslint-disable no-undef */
(function () {
  'use strict';

  const TOKEN_KEY = 'discogsToken.v1';
  const CACHE_KEY = 'cache.v1';
  const COLLAPSED_KEY = 'collapsed.v1';
  const ENABLED_KEY = 'enabled.v1';
  const CACHE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 Tage
  const MAX_CACHE = 250;
  const POLL_MS = 1000;

  // ---------------------------------------------------------------- storage

  // Nur der Userscript-Speicher wird verwendet. localStorage wäre für die
  // TIDAL-Seite lesbar und würde Token/Cache gegenüber TIDAL offenlegen.
  const hasGM = typeof GM_getValue === 'function' && typeof GM_setValue === 'function';

  const store = {
    get(key, fallback) {
      if (!hasGM) return fallback;
      try { return GM_getValue(key, fallback); } catch (e) { return fallback; }
    },
    set(key, value) {
      if (!hasGM) return;
      try { GM_setValue(key, value); } catch (e) { /* ignore quota errors */ }
    },
  };

  // ------------------------------------------------------------------ http

  function httpJSON(url, headers) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new Error('GM_xmlhttpRequest nicht verfügbar'));
        return;
      }
      // GM_xmlhttpRequest läuft im Userscript-Kontext, nicht im Seitenkontext:
      // TIDAL sieht diese Anfragen weder im Service Worker noch in Resource
      // Timing / PerformanceObserver.
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        headers: headers || {},
        timeout: 20000,
        onload(res) {
          let body = null;
          try { body = JSON.parse(res.responseText); } catch (e) { /* non-JSON */ }
          if (res.status >= 200 && res.status < 300) return resolve(body);
          const err = new Error('HTTP ' + res.status);
          err.status = res.status;
          err.body = body;
          reject(err);
        },
        onerror() { reject(new Error('Netzwerkfehler')); },
        ontimeout() { reject(new Error('Zeitüberschreitung')); },
      });
    });
  }

  // ---------------------------------------------------------------- helpers

  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  function norm(s) {
    return clean(s)
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  function artistVariants(artist) {
    const out = [];
    const push = (v) => {
      const c = clean(v);
      if (c && !out.some((x) => norm(x) === norm(c))) out.push(c);
    };
    push(artist);
    push(String(artist).split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b|\bwith\b)\s*/i)[0]);
    return out;
  }

  function titleVariants(title) {
    const out = [];
    const push = (v) => {
      const c = clean(v);
      if (c && !out.some((x) => norm(x) === norm(c))) out.push(c);
    };
    push(title);
    push(String(title).replace(/\s*[\(\[][^)\]]*[)\]]\s*$/, ''));
    push(String(title).replace(/\s+-\s+.*$/, ''));
    return out;
  }

  function pickBest(results) {
    const top = results.slice(0, 6);
    return (
      top.find((r) => r.year && r.master_id) ||
      top.find((r) => r.year) ||
      results[0]
    );
  }

  function getIdents(release, re) {
    const ids = (release && release.identifiers) || [];
    const hit = ids.find((i) => re.test(String(i.type || '')));
    return hit ? clean(hit.value) : '';
  }

  function formatOf(release, best) {
    if (release && Array.isArray(release.formats) && release.formats.length) {
      return release.formats
        .map((f) => [f.name].concat(f.descriptions || []).filter(Boolean).join(', '))
        .join(' + ');
    }
    return ((best && best.format) || []).join(', ');
  }

  function labelOf(release, best) {
    const fromRelease = ((release && release.labels) || [])
      .map((l) => clean([l.name, l.catno].filter(Boolean).join(' ')))
      .filter(Boolean);
    if (fromRelease.length) return fromRelease.slice(0, 2).join(' · ');
    const name = ((best && best.label) || [])[0] || '';
    const catno = (best && best.catno) || '';
    return clean([name, catno].filter(Boolean).join(' · '));
  }

  function stripArtistPrefix(title) {
    const t = clean(title);
    const i = t.indexOf(' - ');
    return i > 0 ? t.slice(i + 3) : t;
  }

  function looseTitleMatch(a, b) {
    const na = norm(a);
    const nb = norm(b);
    if (!na || !nb) return false;
    return na === nb || na.includes(nb) || nb.includes(na);
  }

  function manualSearchUrl(track) {
    const qs = new URLSearchParams({ q: clean(track.artist + ' ' + track.title), type: 'release' });
    return 'https://www.discogs.com/search/?' + qs.toString();
  }

  function tidalUrl(track) {
    if (track.trackId) return 'https://tidal.com/browse/track/' + encodeURIComponent(track.trackId);
    const qs = new URLSearchParams({ q: clean(track.artist + ' ' + track.title) });
    return 'https://tidal.com/search?' + qs.toString();
  }

  // ------------------------------------------------------------------ dom

  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;top:78px;right:16px;z-index:2147483646;';
  // Geschlossenes Shadow DOM: Seitenskripte können den Inhalt weder lesen
  // noch über shadowRoot an die Links oder den Token-Input gelangen.
  const root = host.attachShadow({ mode: 'closed' });

  root.innerHTML = `
    <style>
      :host { all: initial; display: block; }
      *, *::before, *::after { box-sizing: border-box; }
      .card {
        --accent: #00e0ff;
        --line: rgba(255,255,255,.10);
        --muted: #93a0ab;
        width: 348px;
        max-width: calc(100vw - 32px);
        background: rgba(9, 11, 13, .93);
        color: #eef3f6;
        border: 1px solid var(--line);
        border-radius: 14px;
        box-shadow: 0 22px 55px rgba(0,0,0,.62), inset 0 1px 0 rgba(255,255,255,.06);
        -webkit-backdrop-filter: blur(20px) saturate(1.25);
        backdrop-filter: blur(20px) saturate(1.25);
        font: 13px/1.45 "Segoe UI", system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif;
        max-height: calc(100vh - 94px);
        overflow-x: hidden;
        overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-width: thin;
        transition: width .18s ease, opacity .18s ease;
      }
      .card.is-collapsed { width: 300px; }
      .card.is-collapsed .body { display: none; }
      .card[hidden] { display: none; }

      header {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 9px 10px 9px 12px;
        border-bottom: 1px solid var(--line);
        background: linear-gradient(180deg, rgba(255,255,255,.045), rgba(255,255,255,0));
        user-select: none;
      }
      .dot {
        width: 7px; height: 7px; border-radius: 50%;
        background: var(--accent);
        box-shadow: 0 0 10px rgba(0,224,255,.8);
        flex: none;
      }
      .brand {
        font-size: 9.5px; letter-spacing: .15em; font-weight: 700;
        color: #8d9aa5; white-space: nowrap;
      }
      .brand b { color: #f2f7fa; font-weight: 750; }
      .brand .x { color: var(--accent); padding: 0 2px; }
      .chip {
        font-size: 10px; font-weight: 700; color: var(--accent);
        border: 1px solid rgba(0,224,255,.3);
        background: rgba(0,224,255,.08);
        border-radius: 999px; padding: 1px 7px;
        font-variant-numeric: tabular-nums;
      }
      .spacer { flex: 1; }
      .icon {
        appearance: none; border: 0; background: transparent;
        color: #8d9aa5; width: 24px; height: 24px; border-radius: 6px;
        cursor: pointer; font: 15px/1 system-ui, sans-serif;
        display: flex; align-items: center; justify-content: center;
      }
      .icon:hover { background: rgba(255,255,255,.08); color: #fff; }

      .body { padding: 13px 14px 14px; }
      .track .t {
        font-size: 15px; font-weight: 650; letter-spacing: -.01em;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .track .a { color: #c6d2da; margin-top: 2px; overflow-wrap: anywhere; }
      .track .al { color: var(--muted); font-size: 11.5px; margin-top: 1px; }
      .track .t[hidden], .track .al[hidden] { display: none; }

      .release {
        margin-top: 12px; padding: 10px 12px 11px;
        background: linear-gradient(135deg, rgba(0,224,255,.13), rgba(0,224,255,.025));
        border: 1px solid rgba(0,224,255,.22);
        border-radius: 10px;
      }
      .release .k {
        font-size: 9px; letter-spacing: .16em; font-weight: 750;
        color: #7fd9e8;
      }
      .release .v {
        font-size: 25px; font-weight: 750; letter-spacing: -.02em;
        line-height: 1.15; margin-top: 2px;
        font-variant-numeric: tabular-nums;
        overflow-wrap: anywhere;
      }
      .release .s { font-size: 11px; color: #a9bac6; margin-top: 2px; }
      .release .s:empty { display: none; }
      .card.is-loading .release .v { animation: tdi-pulse 1.15s ease-in-out infinite; color: rgba(255,255,255,.4); }

      .rows {
        margin-top: 10px;
        display: grid;
        grid-template-columns: 82px minmax(0, 1fr);
        gap: 5px 10px;
      }
      .rows:empty { display: none; }
      .rows .k {
        color: var(--muted); font-size: 9.5px; letter-spacing: .07em;
        text-transform: uppercase; padding-top: 2px;
      }
      .rows .v { font-size: 12px; min-width: 0; overflow-wrap: anywhere; }
      .rows .v.mono {
        font-family: ui-monospace, "Cascadia Mono", Consolas, "Courier New", monospace;
        font-size: 11.5px;
      }

      a { color: var(--accent); text-decoration: none; }
      a:hover { text-decoration: underline; }

      details.alts {
        margin-top: 10px; border-top: 1px solid var(--line); padding-top: 7px;
      }
      details.alts[hidden] { display: none; }
      summary {
        cursor: pointer; font-size: 11px; color: var(--muted);
        list-style: none; user-select: none;
      }
      summary::-webkit-details-marker { display: none; }
      summary::before { content: "▸ "; color: var(--accent); }
      details[open] summary::before { content: "▾ "; }
      .alt {
        display: grid; grid-template-columns: minmax(0,1fr) auto;
        gap: 1px 8px; padding: 6px 0;
        border-bottom: 1px dashed rgba(255,255,255,.07);
      }
      .alt:last-child { border-bottom: 0; }
      .alt .at {
        font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .alt .am { font-size: 10.5px; color: var(--muted); text-align: right; white-space: nowrap; }

      .actions { display: flex; gap: 8px; margin-top: 12px; }
      .actions a { display: flex; align-items: center; justify-content: center; }
      .primary {
        flex: 1; padding: 9px 12px; border-radius: 9px;
        background: var(--accent); color: #04141a;
        font-weight: 750; font-size: 12px;
      }
      .primary:hover { text-decoration: none; filter: brightness(1.08); }
      .secondary {
        padding: 9px 12px; border: 1px solid var(--line);
        border-radius: 9px; color: #c9d6df; font-size: 12px;
      }
      .secondary:hover { text-decoration: none; border-color: rgba(0,224,255,.4); }
      .actions a[hidden] { display: none; }

      .status {
        margin-top: 10px; font-size: 11px; color: var(--muted);
        line-height: 1.45; overflow-wrap: anywhere;
      }
      .status:empty { display: none; }
      .status.error { color: #ff9a9a; }
      .status .linkbtn {
        appearance: none; border: 0; background: transparent; padding: 0;
        color: var(--accent); font: inherit; cursor: pointer; text-decoration: underline;
      }

      .setup { margin-top: 12px; padding-top: 11px; border-top: 1px solid var(--line); }
      .setup[hidden] { display: none; }
      .setup-head { display: flex; align-items: center; gap: 8px; }
      .setup h3 { margin: 0; font-size: 12px; font-weight: 650; flex: 1; }
      .setup-close {
        appearance: none; border: 0; background: transparent; padding: 0 2px;
        color: var(--muted); font: 15px/1 system-ui, sans-serif; cursor: pointer;
      }
      .setup-close:hover { color: #fff; }
      .setup p { margin: 4px 0 7px; font-size: 11px; color: var(--muted); line-height: 1.45; }
      .setup form { display: flex; gap: 6px; margin-top: 8px; }
      .setup input {
        flex: 1; min-width: 0;
        background: #11161a; border: 1px solid var(--line);
        color: #fff; border-radius: 8px; padding: 7px 9px;
        font: 12px/1.2 ui-monospace, Consolas, monospace;
        -webkit-text-security: disc;
      }
      .setup input:focus { outline: none; border-color: var(--accent); }
      .setup button[type=submit] {
        appearance: none; border: 0; border-radius: 8px;
        background: var(--accent); color: #04141a;
        font: 700 11.5px/1 "Segoe UI", system-ui, sans-serif;
        padding: 0 12px; cursor: pointer;
      }
      .setup .msg { margin-top: 6px; font-size: 10.5px; color: var(--muted); min-height: 0; }
      .setup .msg.error { color: #ff9a9a; }
      .setup .clear {
        appearance: none; border: 0; background: transparent; padding: 0;
        margin-top: 6px; color: #7e8b96; font: 10.5px/1.2 system-ui, sans-serif;
        cursor: pointer; text-decoration: underline;
      }
      .setup .clear[hidden] { display: none; }

      @keyframes tdi-pulse { 0%,100% { opacity: .35; } 50% { opacity: .95; } }
      @media (prefers-reduced-motion: reduce) {
        .card, .card.is-loading .release .v { transition: none; animation: none; }
      }
    </style>
    <div class="card" hidden>
      <header>
        <span class="dot"></span>
        <span class="brand"><b>TIDAL</b><span class="x">×</span>DISCOGS</span>
        <span class="chip" hidden></span>
        <span class="spacer"></span>
        <button class="icon" type="button" data-act="settings" title="Discogs-Token / Einstellungen" aria-label="Einstellungen">⚙</button>
        <button class="icon" type="button" data-act="collapse" title="Einklappen" aria-label="Einklappen">−</button>
      </header>
      <div class="body">
        <div class="track">
          <div class="t" title=""></div>
          <div class="a"></div>
          <div class="al" hidden></div>
        </div>
        <div class="release">
          <div class="k">DISCOGS</div>
          <div class="v">—</div>
          <div class="s"></div>
        </div>
        <div class="rows"></div>
        <details class="alts" hidden>
          <summary></summary>
          <div class="alts-body"></div>
        </details>
        <div class="actions">
          <a class="primary" target="_blank" rel="noopener noreferrer" hidden>Discogs öffnen ↗</a>
          <a class="secondary" target="_blank" rel="noopener noreferrer" hidden>TIDAL ↗</a>
        </div>
        <div class="status" role="status" aria-live="polite"></div>
        <div class="setup" hidden>
          <div class="setup-head">
            <h3>Discogs-Token</h3>
            <button class="setup-close" type="button" title="Schließen" aria-label="Schließen">×</button>
          </div>
          <p>Die Discogs-API verlangt für Suche und Release-Daten ein Personal Access Token. Es wird nur lokal in Tampermonkey gespeichert und direkt an api.discogs.com gesendet.</p>
          <a class="token-link" href="https://www.discogs.com/settings/developers" target="_blank" rel="noopener noreferrer">Token erstellen ↗</a>
          <form>
            <input type="text" name="discogs-personal-token" placeholder="Token einfügen" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" aria-label="Discogs Personal Access Token">
            <button type="submit">Speichern</button>
          </form>
          <button class="clear" type="button" hidden>Gespeicherten Token löschen</button>
          <div class="msg"></div>
        </div>
      </div>
    </div>
  `;

  const ui = {
    card: root.querySelector('.card'),
    header: root.querySelector('header'),
    chip: root.querySelector('.chip'),
    collapse: root.querySelector('[data-act="collapse"]'),
    settings: root.querySelector('[data-act="settings"]'),
    title: root.querySelector('.track .t'),
    artist: root.querySelector('.track .a'),
    album: root.querySelector('.track .al'),
    kicker: root.querySelector('.release .k'),
    big: root.querySelector('.release .v'),
    sub: root.querySelector('.release .s'),
    rows: root.querySelector('.rows'),
    alts: root.querySelector('.alts'),
    altsSummary: root.querySelector('.alts summary'),
    altsBody: root.querySelector('.alts-body'),
    primary: root.querySelector('.primary'),
    secondary: root.querySelector('.secondary'),
    status: root.querySelector('.status'),
    setup: root.querySelector('.setup'),
    setupClose: root.querySelector('.setup-close'),
    setupForm: root.querySelector('.setup form'),
    setupInput: root.querySelector('.setup input'),
    setupMsg: root.querySelector('.setup .msg'),
    setupClear: root.querySelector('.setup .clear'),
  };

  document.documentElement.appendChild(host);

  // TIDAL-Shortcuts (Leertaste = Play/Pause usw.) und globale Click-Handler
  // dürfen beim Tippen oder Klicken im Overlay nicht mitfeuern. Die Events
  // werden am anonymen Host gestoppt; die Standardaktion der Links bleibt.
  for (const type of [
    'keydown', 'keyup', 'keypress', 'beforeinput', 'input',
    'click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup',
    'contextmenu', 'dragstart',
  ]) {
    host.addEventListener(type, (event) => event.stopPropagation());
  }

  // ---------------------------------------------------------------- state

  const state = {
    key: null,
    track: null,
    data: null,
    reqId: 0,
    token: store.get(TOKEN_KEY, '') || '',
    enabled: store.get(ENABLED_KEY, true) !== false,
    collapsed: store.get(COLLAPSED_KEY, false) === true,
    settingsOpen: false,
    setupAutoShown: false,
  };

  if (state.collapsed) applyCollapsed();

  function applyCollapsed() {
    ui.card.classList.toggle('is-collapsed', state.collapsed);
    ui.collapse.textContent = state.collapsed ? '+' : '−';
    ui.collapse.title = state.collapsed ? 'Ausklappen' : 'Einklappen';
    ui.collapse.setAttribute('aria-label', ui.collapse.title);
  }

  function showCard(visible) {
    ui.card.hidden = !visible;
  }

  // ---------------------------------------------------------------- track

  function readTrack() {
    let title = '';
    let artist = '';
    let album = '';

    const md = navigator.mediaSession && navigator.mediaSession.metadata;
    if (md) {
      title = clean(md.title);
      artist = clean(md.artist);
      album = clean(md.album);
    }

    const titleEl = document.querySelector('[data-test="footer-track-title"]');
    const artistEl = document.querySelector('[data-test="footer-artist-name"]');

    let footerTitle = '';
    let trackLink = null;
    if (titleEl) {
      const anchor = titleEl.querySelector('a');
      footerTitle = clean(anchor ? anchor.textContent : titleEl.textContent);
      trackLink = titleEl.querySelector('a[href*="/track/"]');
      if (!title) title = footerTitle;
    }
    if (!artist && artistEl) artist = clean(artistEl.textContent);
    if (!trackLink && !titleEl) {
      trackLink = document.querySelector('[id="footerPlayer"] a[href*="/track/"], [data-test="footer-player"] a[href*="/track/"]');
      if (trackLink) footerTitle = clean(trackLink.textContent);
    }

    let trackId = null;
    const href = trackLink ? trackLink.getAttribute('href') : '';
    const m = String(href).match(/\/track\/(\d+)/);
    // Der Footer kann beim Track-Wechsel kurz hinterherhinken. Die ID nur
    // übernehmen, wenn sein Titel zum MediaSession-Titel passt.
    if (m && (!title || !footerTitle || looseTitleMatch(footerTitle, title))) trackId = m[1];

    if (!title || !artist) return null;
    return {
      title,
      artist,
      album,
      trackId,
      key: norm(artist) + '|' + norm(title),
    };
  }

  function renderTrack(track) {
    ui.title.textContent = track.title;
    ui.title.title = track.title;
    ui.artist.textContent = track.artist;
    ui.album.textContent = track.album || '';
    ui.album.hidden = !track.album;

    const url = tidalUrl(track);
    ui.secondary.href = url;
    ui.secondary.hidden = false;
    ui.secondary.textContent = track.trackId ? 'TIDAL ↗' : 'Auf TIDAL suchen ↗';
  }

  // ---------------------------------------------------------------- status

  function setStatus(text, kind, extra) {
    ui.status.replaceChildren();
    ui.status.className = 'status' + (kind ? ' ' + kind : '');
    if (text) ui.status.append(document.createTextNode(text));
    if (extra) {
      if (text) ui.status.append(document.createTextNode(' '));
      if (extra.href) {
        const a = document.createElement('a');
        a.href = extra.href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = extra.label;
        ui.status.append(a);
      } else if (extra.onClick) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'linkbtn';
        b.textContent = extra.label;
        b.addEventListener('click', extra.onClick);
        ui.status.append(b);
      }
    }
  }

  function setRows(items) {
    ui.rows.replaceChildren();
    for (const item of items) {
      if (!item || !item.value) continue;
      const k = document.createElement('div');
      k.className = 'k';
      k.textContent = item.label;
      const v = document.createElement('div');
      v.className = 'v' + (item.mono ? ' mono' : '');
      if (item.href) {
        const a = document.createElement('a');
        a.href = item.href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = item.value;
        v.append(a);
      } else {
        v.textContent = item.value;
      }
      ui.rows.append(k, v);
    }
  }

  function clearResult() {
    state.data = null;
    ui.card.classList.remove('is-loading');
    ui.chip.hidden = true;
    ui.rows.replaceChildren();
    ui.alts.hidden = true;
    ui.alts.open = false;
    ui.altsBody.replaceChildren();
    ui.primary.hidden = true;
    ui.primary.removeAttribute('href');
    ui.secondary.hidden = !state.track;
  }

  function renderLoading() {
    clearResult();
    ui.kicker.textContent = 'DISCOGS';
    ui.big.textContent = '…';
    ui.sub.textContent = 'Release-Daten werden geladen';
    ui.card.classList.add('is-loading');
    setStatus('Suche auf Discogs …');
  }

  function renderNeedToken() {
    clearResult();
    ui.kicker.textContent = 'DISCOGS-TOKEN';
    ui.big.textContent = '—';
    ui.sub.textContent = 'Einmalig einrichten';
    setStatus('Ohne Token liefert Discogs keine Daten.');
    ui.setupMsg.className = 'msg';
    ui.setupMsg.textContent = hasGM
      ? ''
      : 'Userscript-Manager nicht erkannt – Token und Cache gelten nur für diese Sitzung.';
    // Einmal automatisch zeigen; wer das Panel schließt, wird nicht bei
    // jedem Track-Wechsel erneut damit behelligt.
    if (!state.setupAutoShown) {
      state.setupAutoShown = true;
      openSetup(true, false);
    }
  }

  function renderNoResult(track, query) {
    clearResult();
    ui.kicker.textContent = 'DISCOGS';
    ui.big.textContent = '—';
    ui.sub.textContent = 'Kein Treffer';
    const url = manualSearchUrl(track);
    ui.primary.href = url;
    ui.primary.textContent = 'Auf Discogs suchen ↗';
    ui.primary.hidden = false;
    const q = query && query.artist && query.title ? ` (${query.artist} – ${query.title})` : '';
    setStatus('Kein Release gefunden' + q + '.', '', { href: url, label: 'Manuell suchen ↗' });
  }

  function renderError(track, err) {
    clearResult();
    ui.kicker.textContent = 'DISCOGS';
    ui.big.textContent = '—';
    ui.sub.textContent = 'Abruf fehlgeschlagen';
    const status = err && err.status;
    const retry = { label: 'Erneut versuchen', onClick: () => lookup(state.track) };

    if (status === 401 || status === 403) {
      ui.sub.textContent = 'Token ungültig';
      setStatus('Discogs lehnt den Token ab (HTTP ' + status + ').', 'error', retry);
      openSetup(true, false);
      ui.setupMsg.textContent = 'Bitte einen gültigen Token einfügen.';
      ui.setupMsg.className = 'msg error';
    } else if (status === 429) {
      ui.sub.textContent = 'Rate-Limit';
      setStatus('Discogs-Rate-Limit erreicht. Bitte kurz warten.', 'error', retry);
    } else {
      setStatus((err && err.message ? err.message : 'Discogs nicht erreichbar') + '.', 'error', retry);
    }
  }

  function renderData(track, data) {
    clearResult();
    state.data = data;
    ui.card.classList.remove('is-loading');

    const masterYear = data.masterYear || 0;
    const releaseYear = data.releaseYear || 0;
    const released = data.released || '';
    const big = masterYear ? String(masterYear) : (released || releaseYear || '—');
    const sub = [];
    if (masterYear && (released || releaseYear)) {
      sub.push('Release: ' + (released || releaseYear));
    }
    if (data.genres && data.genres.length) sub.push(data.genres.slice(0, 2).join(' · '));

    ui.kicker.textContent = masterYear ? 'ERSTVERÖFFENTLICHUNG' : 'RELEASE-DATUM';
    ui.big.textContent = big;
    ui.sub.textContent = sub.join(' · ');
    ui.chip.textContent = masterYear || String(released).slice(0, 4) || releaseYear || '';
    ui.chip.hidden = !ui.chip.textContent;

    setRows([
      { label: 'Release-ID', value: data.releaseId, href: data.releaseUrl, mono: true },
      { label: 'Master-ID', value: data.masterId, href: data.masterUrl, mono: true },
      { label: 'Label', value: data.label },
      { label: 'Katalog-Nr.', value: data.catno, mono: true },
      { label: 'Format', value: data.formats },
      { label: 'Land', value: data.country },
      { label: 'Barcode', value: data.barcode, mono: true },
      { label: 'ISRC', value: data.isrc, mono: true },
      { label: 'TIDAL-ID', value: track.trackId, href: track.trackId ? tidalUrl(track) : '', mono: true },
    ]);

    if (data.alternatives && data.alternatives.length) {
      ui.alts.hidden = false;
      ui.altsSummary.textContent = `Weitere Treffer (${data.alternatives.length})`;
      ui.altsBody.replaceChildren();
      for (const alt of data.alternatives) {
        const row = document.createElement('div');
        row.className = 'alt';
        const t = document.createElement('a');
        t.className = 'at';
        t.href = alt.url;
        t.target = '_blank';
        t.rel = 'noopener noreferrer';
        t.textContent = alt.title;
        t.title = alt.title;
        const m = document.createElement('div');
        m.className = 'am';
        m.textContent = [alt.year, alt.country, alt.format].filter(Boolean).join(' · ');
        row.append(t, m);
        ui.altsBody.append(row);
      }
    }

    ui.primary.href = data.releaseUrl || data.masterUrl || manualSearchUrl(track);
    ui.primary.textContent = 'Discogs öffnen ↗';
    ui.primary.hidden = false;

    setStatus('');
  }

  // -------------------------------------------------------------- discogs

  async function discogsSearch(track, token) {
    const auth = { Authorization: 'Discogs token=' + token };
    const artists = artistVariants(track.artist).slice(0, 2);
    const titles = titleVariants(track.title).slice(0, 2);
    let attempts = 0;

    for (const artist of artists) {
      for (const title of titles) {
        if (attempts >= 3) break;
        attempts += 1;
        const qs = new URLSearchParams({
          artist,
          track: title,
          type: 'release',
          per_page: '25',
        });
        const data = await httpJSON(
          'https://api.discogs.com/database/search?' + qs.toString(),
          auth
        );
        const results = ((data && data.results) || []).filter(
          (r) => r && r.id && (r.type === 'release' || r.type == null)
        );
        if (results.length) return { results, query: { artist, title } };
      }
    }
    return { results: [], query: { artist: track.artist, title: track.title } };
  }

  async function discogsRelease(best, token) {
    const auth = { Authorization: 'Discogs token=' + token };
    const url =
      best.resource_url && /^https?:\/\//.test(best.resource_url)
        ? best.resource_url.replace(/^http:/, 'https:')
        : 'https://api.discogs.com/releases/' + best.id;
    return httpJSON(url, auth);
  }

  async function discogsMaster(masterId, token) {
    const auth = { Authorization: 'Discogs token=' + token };
    return httpJSON('https://api.discogs.com/masters/' + masterId, auth);
  }

  function buildData(track, best, release, master, results, query) {
    const releaseId = best.id;
    const masterId =
      (release && release.master_id) || best.master_id || (master && master.id) || null;
    const releaseYear =
      (release && release.year) || (String(best.year || '').match(/^\d{4}/) || [])[0] || '';
    const masterYear = master && master.year ? String(master.year) : '';
    const genres = (release && release.genres) || best.genre || [];
    const styles = (release && release.styles) || best.style || [];

    const alternatives = results
      .filter((r) => r.id && r.id !== releaseId)
      .slice(0, 5)
      .map((r) => ({
        id: r.id,
        title: stripArtistPrefix(r.title) || 'Release ' + r.id,
        year: r.year || '',
        country: r.country || '',
        format: (r.format || []).slice(0, 2).join(', '),
        url: 'https://www.discogs.com/release/' + r.id,
      }));

    return {
      releaseId,
      releaseUrl: 'https://www.discogs.com/release/' + releaseId,
      masterId: masterId ? String(masterId) : '',
      masterUrl: masterId ? 'https://www.discogs.com/master/' + masterId : '',
      releaseYear,
      masterYear,
      released: (release && release.released) || '',
      country: (release && release.country) || best.country || '',
      label: labelOf(release, best),
      catno: (release && release.labels && release.labels[0] && release.labels[0].catno) || best.catno || '',
      formats: formatOf(release, best),
      barcode: getIdents(release, /barcode/i),
      isrc: getIdents(release, /^isrc$/i),
      genres: genres.concat(styles.filter((s) => !genres.includes(s))),
      alternatives,
      query,
    };
  }

  async function lookup(track) {
    const reqId = ++state.reqId;
    const token = state.token;
    if (!token) {
      renderNeedToken();
      return;
    }

    const cache = readCache();
    const hit = cache[track.key];
    if (hit && Date.now() - hit.ts < CACHE_TTL) {
      if (hit.data) renderData(track, hit.data);
      else renderNoResult(track, hit.query);
      return;
    }

    renderLoading();
    try {
      const { results, query } = await discogsSearch(track, token);
      if (reqId !== state.reqId) return;

      if (!results.length) {
        cache[track.key] = { ts: Date.now(), data: null, query };
        writeCache(cache);
        renderNoResult(track, query);
        return;
      }

      const best = pickBest(results);
      let release = null;
      let master = null;
      try {
        release = await discogsRelease(best, token);
      } catch (e) {
        if (e && (e.status === 401 || e.status === 403)) throw e;
      }
      if (reqId !== state.reqId) return;

      const masterId = (release && release.master_id) || best.master_id;
      if (masterId) {
        try {
          master = await discogsMaster(masterId, token);
        } catch (e) { /* Master ist optional */ }
      }
      if (reqId !== state.reqId) return;

      const data = buildData(track, best, release, master, results, query);
      cache[track.key] = { ts: Date.now(), data };
      writeCache(cache);
      renderData(track, data);
    } catch (err) {
      if (reqId !== state.reqId) return;
      renderError(track, err);
    }
  }

  // ---------------------------------------------------------------- cache

  function readCache() {
    const c = store.get(CACHE_KEY, {});
    return c && typeof c === 'object' ? c : {};
  }

  function writeCache(cache) {
    const keys = Object.keys(cache).sort((a, b) => (cache[b].ts || 0) - (cache[a].ts || 0));
    const trimmed = {};
    for (const k of keys.slice(0, MAX_CACHE)) trimmed[k] = cache[k];
    store.set(CACHE_KEY, trimmed);
  }

  // ----------------------------------------------------------------- setup

  function openSetup(open, focus) {
    state.settingsOpen = open !== false;
    ui.setup.hidden = !state.settingsOpen;
    ui.setupClear.hidden = !state.token;
    // Nur bei explizitem Öffnen (Zahnrad/Menü) den Fokus setzen. Beim
    // automatischen Hinweis darf das Overlay TIDAL nicht den Fokus stehlen.
    if (state.settingsOpen && focus) {
      setTimeout(() => ui.setupInput.focus(), 30);
    }
  }

  // Passwortmanager erkennen ein echtes Passwortfeld und füllen auf
  // tidal.com gern das TIDAL-Passwort ein. Das Feld ist deshalb ein
  // maskiertes Textfeld; zusätzlich wird nicht selbst getippter Inhalt
  // beim Fokussieren verworfen.
  let tokenTyped = false;
  ui.setupInput.addEventListener('input', () => { tokenTyped = true; });
  ui.setupInput.addEventListener('focus', () => {
    setTimeout(() => {
      if (!tokenTyped) ui.setupInput.value = '';
    }, 60);
  });
  ui.setupInput.addEventListener('blur', () => {
    if (!ui.setupInput.value) tokenTyped = false;
  });

  ui.setupForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const token = clean(ui.setupInput.value);
    if (!token) return;
    state.token = token;
    store.set(TOKEN_KEY, token);
    ui.setupInput.value = '';
    tokenTyped = false;
    ui.setupMsg.textContent = 'Token gespeichert. Suche läuft …';
    ui.setupMsg.className = 'msg';
    ui.setupClear.hidden = false;
    openSetup(false);
    if (state.track) lookup(state.track);
  });

  ui.setupClear.addEventListener('click', () => {
    state.token = '';
    store.set(TOKEN_KEY, '');
    ui.setupClear.hidden = true;
    ui.setupMsg.textContent = 'Token gelöscht.';
    ui.setupMsg.className = 'msg';
    if (state.track) lookup(state.track);
  });

  ui.settings.addEventListener('click', () => openSetup(true, true));
  ui.setupClose.addEventListener('click', () => openSetup(false));

  ui.collapse.addEventListener('click', () => {
    state.collapsed = !state.collapsed;
    store.set(COLLAPSED_KEY, state.collapsed);
    applyCollapsed();
  });

  ui.header.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    if (state.collapsed) {
      state.collapsed = false;
      store.set(COLLAPSED_KEY, false);
      applyCollapsed();
    }
  });

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('Discogs-Token setzen / ändern', () => {
      state.enabled = true;
      store.set(ENABLED_KEY, true);
      if (!state.track) {
        showCard(true);
        ui.title.textContent = 'TIDAL × Discogs';
        ui.artist.textContent = 'Einstellungen';
      }
      openSetup(true, true);
    });
    GM_registerMenuCommand('Overlay ein-/ausblenden', () => {
      state.enabled = !state.enabled;
      store.set(ENABLED_KEY, state.enabled);
      if (!state.enabled) showCard(false);
      else tick();
    });
  }

  // ------------------------------------------------------------------ loop

  function tick() {
    if (!state.enabled) {
      showCard(false);
      return;
    }

    const track = readTrack();
    if (!track) {
      if (!state.settingsOpen) showCard(false);
      return;
    }

    showCard(true);

    const isNew = track.key !== state.key;
    const trackChanged =
      isNew ||
      !state.track ||
      track.trackId !== state.track.trackId ||
      track.album !== state.track.album;

    if (isNew) {
      state.key = track.key;
      state.track = track;
      renderTrack(track);
      lookup(track);
      return;
    }

    state.track = track;
    if (trackChanged) {
      renderTrack(track);
      // Falls die TIDAL-ID erst nach dem Discogs-Abruf im Footer auftaucht,
      // die Trefferliste mit der neuen ID erneut rendern.
      if (state.data) renderData(track, state.data);
    }
  }

  setInterval(tick, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) tick();
  });
  tick();
})();
