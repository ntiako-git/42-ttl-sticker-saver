// ==UserScript==
// @name         42 TTL Sticker Saver
// @namespace    https://github.com/ntiako-git/42-ttl-sticker-saver
// @version      1.0.2
// @description  Garde en local les stickers du LMS TTL de 42 (même expirés) et affiche le total par sticker. Aucune donnée ne quitte ton navigateur.
// @homepageURL  https://github.com/ntiako-git/42-ttl-sticker-saver
// @supportURL   https://github.com/ntiako-git/42-ttl-sticker-saver/issues
// @updateURL    https://raw.githubusercontent.com/ntiako-git/42-ttl-sticker-saver/main/42-ttl-sticker-saver.user.js
// @downloadURL  https://raw.githubusercontent.com/ntiako-git/42-ttl-sticker-saver/main/42-ttl-sticker-saver.user.js
// @match        https://intra.42.tech/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==
//
// Principe : le script LIT uniquement ce que la page d'accueil affiche déjà, le range dans le stockage local
// du navigateur (stockage Tampermonkey + copie localStorage) et réaffiche les stickers expirés.
// Aucune requête réseau, aucune écriture côté 42. Désactive le script et tout redevient normal.
// Pour publier une mise à jour : incrémente @version, puis push (Tampermonkey met à jour tout seul).

(function () {
    "use strict";

    // ---------------------------------------------------------------- Réglages
    const CONFIG = {
        hideExpiry: true,          // masque les compte à rebours / dates d'expiration
        markArchived: false,       // true = petite étiquette "expiré" sur les stickers archivés (désactivé : ils ressemblent aux vrais)
        debounceMs: 500,           // délai après la dernière mutation du DOM avant de scanner
        archiveDelayMs: 2500,      // attente avant d'afficher l'archive si la grille de cadeaux n'est pas (encore) là
        baseToleranceMs: 30 * 60 * 1000, // marge de rapprochement entre deux lectures du même sticker
        maxGlyphs: 8
    };

    const STORAGE_KEY = "ttl_sticker_saver_v3";
    const LEGACY_KEY = "ttl_sticker_archive_v2"; // ancien format (v0.5), migré automatiquement
    const HOME_PATH = "/student/home";
    const WINS = '[data-tour="home-wins"]';
    const STYLE_ID = "ttl-sticker-saver-styles";
    const HOUR = 3600 * 1000;

    // Noms connus (sert uniquement à relier FR/EN sans attendre d'avoir vu les deux langues).
    // Les nouveaux stickers n'ont PAS besoin d'être ajoutés ici : ils sont détectés automatiquement.
    const SEED = {
        cookie: { fr: "Cookie", en: "Cookie" },
        flower: { fr: "Fleur", en: "Flower" },
        trophy: { fr: "Troph\u00e9e", en: "Trophy" },
        towel: { fr: "Serviette", en: "Towel" },
        coffee: { fr: "Caf\u00e9", en: "Coffee" }
    };

    const I18N = {
        fr: {
            gifts: "Cadeaux", archived: "expir\u00e9", total: "Total",
            menuStats: "Stickers : statistiques", menuExport: "Stickers : exporter (JSON)",
            menuImport: "Stickers : importer (JSON)", menuReset: "Stickers : tout r\u00e9initialiser",
            empty: "Aucun sticker enregistr\u00e9 pour l'instant.",
            resetAsk: "Effacer TOUS les stickers enregistr\u00e9s par le script ? (action irr\u00e9versible, pense \u00e0 exporter avant)",
            importOk: "Import termin\u00e9.", importKo: "Fichier invalide."
        },
        en: {
            gifts: "Gifts", archived: "expired", total: "Total",
            menuStats: "Stickers: stats", menuExport: "Stickers: export (JSON)",
            menuImport: "Stickers: import (JSON)", menuReset: "Stickers: reset everything",
            empty: "No sticker saved yet.",
            resetAsk: "Erase ALL stickers saved by the script? (cannot be undone, export first)",
            importOk: "Import done.", importKo: "Invalid file."
        }
    };

    // ---------------------------------------------------------------- Utilitaires
    function getLang() {
        try {
            const raw = (localStorage.getItem("lang") || document.documentElement.lang || "").toLowerCase().trim();
            return raw.startsWith("en") ? "en" : "fr";
        } catch {
            return "fr";
        }
    }

    function t() {
        return I18N[getLang()];
    }

    function normalizeText(str) {
        return (str || "")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
    }

    function hashString(str) {
        let h = 0x811c9dc5;
        for (let i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(36);
    }

    function isHome() {
        return window.location.pathname.replace(/\/+$/, "") === HOME_PATH;
    }

    function isExpiryString(txt) {
        const clean = normalizeText(txt);
        if (!clean) return false;
        return (
            /disparait\s+dans/.test(clean) ||
            /disappears\s+in/.test(clean) ||
            /expires?\s+in/.test(clean) ||
            // "Encore 45m", "45m left", "45m restantes", "Xh remaining"...
            (/\d/.test(clean) && /\b(encore|left|restantes?|restants?|remaining)\b/.test(clean)) ||
            // durée seule : "45m", "1d 18h", "5h 20m"
            /^(\d+\s*(?:d|j|h|min|m)\s*)+$/.test(clean) ||
            /\b\d+\s*[jd]\s+\d+\s*h\b/.test(clean) ||
            /\b\d+\s*h\s+\d+\s*m/.test(clean) ||
            /\b\d{1,2}\s+(janv|fevr|mars|avr|mai|juin|juil|aout|sept|oct|nov|dec)/.test(clean) ||
            /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b/.test(clean)
        );
    }

    // "1d 18h", "1j 18h", "5h 20m", "45m"... -> { ms, prec }
    // Les unités sont tronquées par le site : la valeur réelle est dans [ms, ms + prec[
    function parseRemaining(text) {
        const s = normalizeText(text);
        const d = s.match(/(\d+)\s*[dj]\b/);
        const h = s.match(/(\d+)\s*h\b/);
        const m = s.match(/(\d+)\s*m(?:in)?\b/);
        if (!d && !h && !m) return null;
        const ms =
            Number(d ? d[1] : 0) * 24 * HOUR +
            Number(h ? h[1] : 0) * HOUR +
            Number(m ? m[1] : 0) * 60 * 1000;
        return { ms, prec: m ? 60 * 1000 : HOUR };
    }

    // ---------------------------------------------------------------- Stockage
    const hasGM = typeof GM_getValue === "function" && typeof GM_setValue === "function";

    function readRaw() {
        try {
            if (hasGM) {
                const v = GM_getValue(STORAGE_KEY, "");
                if (v) return v;
            }
        } catch { /* ignore */ }
        try {
            return localStorage.getItem(STORAGE_KEY);
        } catch {
            return null;
        }
    }

    // Double écriture : si l'un des deux est vidé (logout du site, "effacer les données"), l'autre sert de secours.
    function writeRaw(str) {
        try { if (hasGM) GM_setValue(STORAGE_KEY, str); } catch { /* ignore */ }
        try { localStorage.setItem(STORAGE_KEY, str); } catch { /* ignore */ }
    }

    function emptyState() {
        return { v: 3, stickers: {} };
    }

    function num(v, fallback) {
        return typeof v === "number" && Number.isFinite(v) ? v : fallback;
    }

    function sanitizeState(raw) {
        const out = emptyState();
        if (!raw || typeof raw !== "object" || !raw.stickers || typeof raw.stickers !== "object") return out;

        for (const [id, s] of Object.entries(raw.stickers)) {
            if (!s || typeof s !== "object") continue;
            const names = {};
            for (const l of ["fr", "en"]) {
                if (s.names && typeof s.names[l] === "string" && s.names[l]) names[l] = s.names[l].slice(0, 80);
            }
            const glyphs = Array.isArray(s.glyphs)
                ? s.glyphs.filter((g) => typeof g === "string").slice(0, CONFIG.maxGlyphs)
                : [];
            const instances = (Array.isArray(s.instances) ? s.instances : [])
                .filter((i) => i && typeof i === "object")
                .slice(0, 5000)
                .map((i) => ({
                    exp: num(i.exp, null),
                    prec: num(i.prec, HOUR) > 0 ? num(i.prec, HOUR) : HOUR,
                    first: num(i.first, 0),
                    last: num(i.last, 0)
                }));
            out.stickers[String(id).slice(0, 64)] = {
                names,
                glyphs,
                badge: typeof s.badge === "string" && s.badge.length < 20000 ? s.badge : "",
                instances
            };
        }
        return out;
    }

    function migrateLegacy() {
        const state = emptyState();
        let parsed;
        try {
            parsed = JSON.parse(localStorage.getItem(LEGACY_KEY) || "null");
        } catch {
            return null;
        }
        if (!parsed || typeof parsed.stickers !== "object" || !parsed.stickers) return null;

        for (const [id, entry] of Object.entries(parsed.stickers)) {
            if (!SEED[id] || !entry || typeof entry !== "object") continue;
            const instances = [];
            for (const key of Array.isArray(entry.seenKeys) ? entry.seenKeys : []) {
                const m = String(key).match(/exp6h:(\d+)/);
                const exp = m ? Number(m[1]) * 6 * HOUR : null;
                instances.push({ exp, prec: 6 * HOUR, first: exp || 0, last: exp || 0 });
            }
            const wanted = typeof entry.count === "number" ? entry.count : instances.length;
            while (instances.length < wanted) instances.push({ exp: null, prec: HOUR, first: 0, last: 0 });

            let badge = "";
            if (typeof entry.templateHtml === "string") {
                const el = parseBadge(entry.templateHtml);
                if (el) badge = el.outerHTML;
            }
            state.stickers[id] = { names: Object.assign({}, SEED[id]), glyphs: [], badge, instances };
        }
        return state;
    }

    function loadState() {
        const raw = readRaw();
        if (raw) {
            try {
                return sanitizeState(JSON.parse(raw));
            } catch { /* retombe sur la migration / état vide */ }
        }
        const migrated = migrateLegacy();
        if (migrated) {
            saveState(migrated);
            return migrated;
        }
        return emptyState();
    }

    function saveState(state) {
        writeRaw(JSON.stringify(state));
    }

    // ---------------------------------------------------------------- Lecture des cartes
    function glyphSignature(svg) {
        const attrs = ["d", "cx", "cy", "r", "x", "y", "width", "height", "points", "x1", "x2", "y1", "y2"];
        return Array.from(svg.querySelectorAll("*"))
            .map((el) => el.tagName + ":" + attrs.map((a) => el.getAttribute(a) || "").join(","))
            .join("|");
    }

    function readCard(card, now) {
        const label = card.getAttribute("aria-label") || "";
        const nameEl = card.querySelector("span.font-semibold");
        const name = ((nameEl && nameEl.textContent) || label.split(",")[0] || "").trim();

        const commaAt = label.indexOf(",");
        let remaining = commaAt >= 0 ? parseRemaining(label.slice(commaAt + 1)) : null;
        if (!remaining) {
            for (const el of card.querySelectorAll("span,p,time,small")) {
                if (el.hasAttribute("data-ttl-counter")) continue;
                if (isExpiryString(el.textContent) && (remaining = parseRemaining(el.textContent))) break;
            }
        }

        const glyphSvg = card.querySelector(".geodesic-glyph-slot svg");
        const sig = glyphSvg ? glyphSignature(glyphSvg) : "";

        return {
            name,
            glyph: sig ? hashString(sig) : null,
            exp: remaining ? now + remaining.ms + remaining.prec / 2 : null,
            prec: remaining ? remaining.prec : HOUR
        };
    }

    // ---------------------------------------------------------------- Identité des stickers (indépendante de la langue)
    function newSticker() {
        return { names: {}, glyphs: [], badge: "", instances: [] };
    }

    // Retourne l'id du sticker correspondant à la carte (le crée au besoin).
    function resolveSticker(state, info, lang) {
        const wantedName = normalizeText(info.name);
        let id = null;
        let changed = false;

        if (info.glyph) {
            id = Object.keys(state.stickers).find((k) => state.stickers[k].glyphs.includes(info.glyph)) || null;
        }
        if (!id && wantedName) {
            id = Object.keys(state.stickers).find((k) => normalizeText(state.stickers[k].names[lang]) === wantedName) || null;
        }
        if (!id && wantedName) {
            const seedId = Object.keys(SEED).find((k) => normalizeText(SEED[k][lang]) === wantedName);
            if (seedId) {
                id = seedId;
                if (!state.stickers[id]) {
                    state.stickers[id] = newSticker();
                    state.stickers[id].names = Object.assign({}, SEED[id]);
                    changed = true;
                }
            }
        }
        if (!id) {
            id = info.glyph ? "g" + info.glyph : "n" + hashString(wantedName || String(Math.random()));
            if (!state.stickers[id]) state.stickers[id] = newSticker();
            changed = true;
        }

        const s = state.stickers[id];
        if (info.name && s.names[lang] !== info.name) {
            s.names[lang] = info.name;
            changed = true;
        }
        if (info.glyph && !s.glyphs.includes(info.glyph)) {
            s.glyphs.push(info.glyph);
            if (s.glyphs.length > CONFIG.maxGlyphs) s.glyphs.shift();
            changed = true;
        }
        return { id, changed };
    }

    // ---------------------------------------------------------------- Dédoublonnage par proximité d'expiration
    // Chaque exemplaire = un instant d'expiration estimé. Une carte visible est rattachée à l'exemplaire
    // connu le plus proche (un pour un) ; sinon c'est un nouvel exemplaire -> +1.
    function reconcile(sticker, estimates, now) {
        let changed = false;
        const pairs = [];
        estimates.forEach((e, ei) => {
            if (e.exp == null) return;
            sticker.instances.forEach((inst, ii) => {
                if (inst.exp == null) return;
                const tol = (e.prec + inst.prec) / 2 + CONFIG.baseToleranceMs;
                const diff = Math.abs(e.exp - inst.exp);
                if (diff <= tol) pairs.push({ ei, ii, diff });
            });
        });
        pairs.sort((a, b) => a.diff - b.diff);

        const usedE = new Set();
        const usedI = new Set();
        for (const p of pairs) {
            if (usedE.has(p.ei) || usedI.has(p.ii)) continue;
            usedE.add(p.ei);
            usedI.add(p.ii);
            const inst = sticker.instances[p.ii];
            const e = estimates[p.ei];
            if (e.prec <= inst.prec && (inst.exp !== e.exp || inst.prec !== e.prec)) {
                inst.exp = e.exp;
                inst.prec = e.prec;
                changed = true;
            }
            if (now - inst.last > 5 * 60 * 1000) {
                inst.last = now;
                changed = true;
            }
        }

        estimates.forEach((e, ei) => {
            if (usedE.has(ei)) return;
            if (e.exp == null) {
                // Expiration illisible : on rattache à un exemplaire "sans date" vu récemment, sinon nouveau.
                const idx = sticker.instances.findIndex(
                    (inst, ii) => inst.exp == null && !usedI.has(ii) && now - inst.last < 72 * HOUR
                );
                if (idx >= 0) {
                    usedI.add(idx);
                    sticker.instances[idx].last = now;
                    changed = true;
                    return;
                }
            }
            sticker.instances.push({ exp: e.exp, prec: e.prec, first: now, last: now });
            changed = true;
        });

        return changed;
    }

    // ---------------------------------------------------------------- DOM : styles, masquage, anneaux
    // Le LMS réécrit l'anneau (stroke-dasharray) chaque minute. Une règle CSS l'emporte toujours sur un attribut
    // de présentation SVG : on force donc l'anneau "plein" en CSS plutôt que de courir derrière React.
    function ensureStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement("style");
        style.id = STYLE_ID;
        const ring = WINS + " .geodesic-badge ";
        const css = [
            '[data-ttl-hidden-expiry="true"]{display:none!important}',
            '[role="tooltip"]{transition:none!important}'
        ];
        if (CONFIG.hideExpiry) {
            css.push(
                // anneau de progression -> toujours plein
                ring + 'circle[pathLength="100"],' + ring + 'circle[data-ttl-ring="progress"]{stroke-dasharray:100 100!important;stroke-dashoffset:0!important;transition:none!important}',
                // anneau pointillé et point repère -> masqués (ils matérialisent le temps restant)
                ring + 'circle[stroke-dasharray="1.6 1.6"],' + ring + 'circle[r="2"],' + ring + 'circle[data-ttl-ring="decor"]{display:none!important}'
            );
        }
        style.textContent = css.join("\n");
        (document.head || document.documentElement).appendChild(style);
    }

    function hideExpiryTooltips() {
        document.querySelectorAll('[role="tooltip"]').forEach((el) => {
            if (!isExpiryString(el.textContent || "")) return;
            const pos = el.closest('[data-scope="tooltip"][data-part="positioner"]') || el;
            pos.setAttribute("data-ttl-hidden-expiry", "true");
        });
    }

    // Liste blanche : dans une carte on ne garde que le badge, le nom et notre compteur.
    // Tout autre texte (Encore 45m, 45m left, 45m restantes, date...) est masqué, quelle que soit sa formulation.
    function hideExpiryTexts(card) {
        const nameEl = card.querySelector("span.font-semibold");
        card.querySelectorAll("*").forEach((el) => {
            if (el === nameEl || el.closest("[data-ttl-counter]") || el.closest(".geodesic-badge")) return;
            const ownText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim());
            // Sans nom identifiable on retombe sur la détection par motif, pour ne jamais cacher le nom.
            if (ownText && (nameEl || isExpiryString(el.textContent || ""))) {
                if (el.getAttribute("data-ttl-hidden-expiry") !== "true") el.setAttribute("data-ttl-hidden-expiry", "true");
            }
        });
    }

    // Filet de sécurité : le CSS fait l'essentiel, ceci marque les cercles dont les attributs auraient un autre format.
    function normalizeRings(root) {
        root.querySelectorAll('svg[viewBox="0 0 64 64"]').forEach((svg) => {
            svg.querySelectorAll("circle").forEach((circle) => {
                const parts = (circle.getAttribute("stroke-dasharray") || "").trim().split(/\s+/).filter(Boolean);
                const radius = Number(circle.getAttribute("r") || "0");
                const dotted = parts.length === 2 && Number(parts[0]) <= 3 && Number(parts[1]) <= 3;
                const smallDot = radius > 0 && radius <= 3.5;
                if (dotted || smallDot) circle.setAttribute("data-ttl-ring", "decor");
                else if (circle.getAttribute("pathLength") === "100" || parts.length === 2) circle.setAttribute("data-ttl-ring", "progress");
            });
        });
    }

    function setCounter(card, count) {
        let badge = card.querySelector("[data-ttl-counter]");
        if (count == null) {
            if (badge) badge.remove();
            return;
        }
        if (!badge) {
            badge = document.createElement("p");
            badge.setAttribute("data-ttl-counter", "true");
            badge.style.fontWeight = "700";
            badge.style.marginTop = "4px";
            card.appendChild(badge);
        }
        const txt = "x" + count;
        if (badge.textContent !== txt) badge.textContent = txt;
    }

    // ---------------------------------------------------------------- Badge (visuel) : capture et reconstruction sûre
    function captureBadge(card) {
        const el = card.querySelector(".geodesic-badge");
        if (!el) return "";
        const clone = el.cloneNode(true);
        clone.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
        clone.querySelectorAll("[data-ttl-hidden-expiry]").forEach((n) => n.removeAttribute("data-ttl-hidden-expiry"));
        const html = clone.outerHTML;
        return html.length < 20000 ? html : "";
    }

    // On ne réinjecte jamais du HTML brut : on parse, on filtre, puis on importe les noeuds.
    function parseBadge(html) {
        if (typeof html !== "string" || !html) return null;
        const doc = new DOMParser().parseFromString("<body>" + html + "</body>", "text/html");
        const root = doc.body.querySelector(".geodesic-badge") || doc.body.firstElementChild;
        if (!root) return null;

        root.querySelectorAll("script,style,foreignObject,iframe,object,embed,link,meta,a,image,use").forEach((n) => n.remove());
        [root].concat(Array.from(root.querySelectorAll("*"))).forEach((el) => {
            Array.from(el.attributes).forEach((attr) => {
                const n = attr.name.toLowerCase();
                if (n.startsWith("on") || n === "id" || n === "href" || n === "xlink:href") el.removeAttribute(attr.name);
            });
        });
        return document.importNode(root, true);
    }

    // ---------------------------------------------------------------- Archive (stickers sans exemplaire visible)
    function removeArchive() {
        document.querySelectorAll("[data-ttl-archive]").forEach((el) => el.remove());
    }

    function stickerLabel(sticker, id, lang) {
        return sticker.names[lang] || sticker.names.fr || sticker.names.en || id;
    }

    function buildArchivedCard(sticker, id, lang) {
        const card = document.createElement("div");
        card.setAttribute("data-ttl-archived-card", id);
        card.style.cssText =
            "display:flex;flex-direction:column;align-items:center;gap:2px;min-width:0;padding:.5rem .25rem;text-align:center;";

        const badgeWrap = document.createElement("span");
        badgeWrap.style.cssText = "display:block;margin-bottom:8px;";
        const badge = parseBadge(sticker.badge);
        if (badge) {
            normalizeRings(badge);
            badgeWrap.appendChild(badge);
        }
        card.appendChild(badgeWrap);

        const name = document.createElement("span");
        name.className = "text-base w-full font-semibold break-words";
        name.style.cssText = "width:100%;font-weight:600;word-break:break-word;";
        name.textContent = stickerLabel(sticker, id, lang);
        card.appendChild(name);

        if (CONFIG.markArchived) {
            const tag = document.createElement("span");
            tag.className = "text-xs";
            tag.style.cssText = "opacity:.65;font-size:.75rem;";
            tag.textContent = I18N[lang].archived;
            card.appendChild(tag);
        }

        setCounter(card, sticker.instances.length);
        return card;
    }

    function renderArchive(state, liveIds, section, liveGrid, lang) {
        const archived = Object.entries(state.stickers)
            .filter(([id, s]) => s.instances.length > 0 && s.badge && !liveIds.has(id))
            .sort((a, b) => stickerLabel(a[1], a[0], lang).localeCompare(stickerLabel(b[1], b[0], lang)));

        const existing = document.querySelector("[data-ttl-archive]");
        if (!archived.length) {
            if (existing) existing.remove();
            return;
        }

        const mode = liveGrid ? "after" : "standalone";
        const sig = mode + "|" + lang + "|" + archived.map(([id, s]) => id + ":" + s.instances.length + ":" + (s.names[lang] || "")).join(",");
        const stillGood =
            existing &&
            document.contains(existing) &&
            existing.getAttribute("data-ttl-sig") === sig &&
            (mode === "standalone" || existing.previousElementSibling === liveGrid);
        if (stillGood) return;
        if (existing) existing.remove();

        const wrap = document.createElement("div");
        wrap.setAttribute("data-ttl-archive", "true");
        wrap.setAttribute("data-ttl-sig", sig);

        let container = null;
        if (mode === "standalone") {
            const refLabel = section.querySelector("p.uppercase");
            container = refLabel ? refLabel.parentElement : section;

            const sep = document.createElement("div");
            sep.setAttribute("role", "separator");
            sep.className = "shrink-0 border-solid border-t border-brand-900/20 dark:border-white/15 w-full my-3";
            wrap.appendChild(sep);

            const label = document.createElement("p");
            label.className = refLabel ? refLabel.className : "text-xs font-mono font-medium uppercase";
            label.textContent = I18N[lang].gifts;
            wrap.appendChild(label);
        } else {
            wrap.style.marginTop = ".75rem";
        }

        const grid = document.createElement("div");
        grid.style.cssText = "display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.75rem;";
        if (mode === "standalone") grid.style.marginTop = ".5rem";
        archived.forEach(([id, s]) => grid.appendChild(buildArchivedCard(s, id, lang)));
        wrap.appendChild(grid);

        if (mode === "after") liveGrid.insertAdjacentElement("afterend", wrap);
        else container.appendChild(wrap);
    }

    // ---------------------------------------------------------------- Scan principal
    // Le site peut répartir les cartes dans plusieurs conteneurs (ex. "Voir plus / Voir moins") :
    // on prend donc TOUTES les cartes-stickers de la section, pas seulement celles d'une grille.
    function findLiveCards(section) {
        return Array.from(section.querySelectorAll("button[aria-label]")).filter(
            (b) => !b.closest("[data-ttl-archive]") && b.querySelector(".geodesic-badge")
        );
    }

    let homeSince = performance.now();

    // Retourne un délai (ms) si un nouveau passage est nécessaire sans attendre une mutation du DOM.
    function scan() {
        if (!isHome()) {
            removeArchive();
            return;
        }
        const section = document.querySelector(WINS);
        if (!section) return;

        ensureStyles();
        if (CONFIG.hideExpiry) hideExpiryTooltips();

        const lang = getLang();
        const now = Date.now();
        const state = loadState();
        let dirty = false;

        const cards = findLiveCards(section);
        const liveGrid = cards.length ? cards[0].parentElement : null;

        const byId = new Map();
        for (const card of cards) {
            const info = readCard(card, now);
            if (!info.name) continue;
            const res = resolveSticker(state, info, lang);
            if (res.changed) dirty = true;
            if (!state.stickers[res.id].badge) {
                const b = captureBadge(card);
                if (b) {
                    state.stickers[res.id].badge = b;
                    dirty = true;
                }
            }
            if (!byId.has(res.id)) byId.set(res.id, []);
            byId.get(res.id).push({ card, est: { exp: info.exp, prec: info.prec } });
        }

        const liveIds = new Set(byId.keys());
        for (const [id, list] of byId) {
            const sticker = state.stickers[id];
            if (reconcile(sticker, list.map((x) => x.est), now)) dirty = true;

            list.forEach((item, i) => {
                if (CONFIG.hideExpiry) {
                    hideExpiryTexts(item.card);
                    normalizeRings(item.card);
                }
                // Total affiché sur la première carte du sticker (évite "x5 x5" si plusieurs exemplaires visibles)
                setCounter(item.card, i === 0 ? sticker.instances.length : null);
            });
        }

        if (dirty) saveState(state);

        const waited = performance.now() - homeSince;
        if (liveGrid || waited >= CONFIG.archiveDelayMs) {
            renderArchive(state, liveIds, section, liveGrid, lang);
            return;
        }
        return CONFIG.archiveDelayMs - waited + 50;
    }

    // ---------------------------------------------------------------- Menu : stats / export / import / reset
    function mergeInto(base, incoming) {
        for (const [id, s] of Object.entries(incoming.stickers)) {
            if (!base.stickers[id]) base.stickers[id] = newSticker();
            const target = base.stickers[id];
            for (const l of ["fr", "en"]) if (!target.names[l] && s.names[l]) target.names[l] = s.names[l];
            for (const g of s.glyphs) if (!target.glyphs.includes(g)) target.glyphs.push(g);
            target.glyphs = target.glyphs.slice(-CONFIG.maxGlyphs);
            if (!target.badge && s.badge) target.badge = s.badge;

            for (const inst of s.instances) {
                const dup = target.instances.some((x) => {
                    if (x.exp == null || inst.exp == null) return false;
                    return Math.abs(x.exp - inst.exp) <= (x.prec + inst.prec) / 2 + CONFIG.baseToleranceMs;
                });
                const nullDup = inst.exp == null && target.instances.some((x) => x.exp == null);
                if (!dup && !nullDup) target.instances.push(inst);
            }
        }
        return base;
    }

    function showStats() {
        const lang = getLang();
        const state = loadState();
        const rows = Object.entries(state.stickers)
            .filter(([, s]) => s.instances.length)
            .map(([id, s]) => stickerLabel(s, id, lang) + " : x" + s.instances.length);
        const total = Object.values(state.stickers).reduce((n, s) => n + s.instances.length, 0);
        alert(rows.length ? rows.join("\n") + "\n\n" + I18N[lang].total + " : " + total : I18N[lang].empty);
    }

    function exportState() {
        const blob = new Blob([JSON.stringify(loadState(), null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "42-stickers-" + new Date().toISOString().slice(0, 10) + ".json";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
    }

    function importState() {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "application/json,.json";
        input.addEventListener("change", () => {
            const file = input.files && input.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
                try {
                    const incoming = sanitizeState(JSON.parse(String(reader.result)));
                    saveState(mergeInto(loadState(), incoming));
                    alert(t().importOk);
                    schedule();
                } catch {
                    alert(t().importKo);
                }
            };
            reader.readAsText(file);
        });
        input.click();
    }

    function resetState() {
        if (!confirm(t().resetAsk)) return;
        try { if (hasGM) GM_setValue(STORAGE_KEY, ""); } catch { /* ignore */ }
        try {
            localStorage.removeItem(STORAGE_KEY);
            localStorage.removeItem(LEGACY_KEY);
        } catch { /* ignore */ }
        removeArchive();
        document.querySelectorAll("[data-ttl-counter]").forEach((el) => el.remove());
        schedule();
    }

    function registerMenu() {
        if (typeof GM_registerMenuCommand !== "function") return;
        const m = t();
        GM_registerMenuCommand(m.menuStats, showStats);
        GM_registerMenuCommand(m.menuExport, exportState);
        GM_registerMenuCommand(m.menuImport, importState);
        GM_registerMenuCommand(m.menuReset, resetState);
    }

    // ---------------------------------------------------------------- Boucle (SPA : on observe le DOM)
    let observer = null;
    let timer = null;
    let lastPath = window.location.pathname;

    function schedule(delay) {
        clearTimeout(timer);
        timer = setTimeout(run, typeof delay === "number" ? delay : CONFIG.debounceMs);
    }

    function run() {
        if (observer) observer.disconnect();
        let retry;
        try {
            retry = scan();
        } catch (err) {
            console.error("[42 TTL Sticker Saver]", err);
        } finally {
            if (observer) observer.observe(document.body, { childList: true, subtree: true });
        }
        if (typeof retry === "number") schedule(retry);
    }

    function start() {
        registerMenu();
        ensureStyles();
        observer = new MutationObserver(() => schedule());
        observer.observe(document.body, { childList: true, subtree: true });

        // Changement de route (le site est une SPA)
        setInterval(() => {
            if (window.location.pathname !== lastPath) {
                lastPath = window.location.pathname;
                homeSince = performance.now();
                if (!isHome()) removeArchive();
                schedule();
            }
        }, 1000);

        // Filet de sécurité : rescan léger toutes les 20 s sur l'accueil (compteurs / masquages remis si le LMS re-rend)
        setInterval(() => {
            if (isHome()) schedule();
        }, 20000);

        // Changement de langue faite dans un autre onglet
        window.addEventListener("storage", (e) => {
            if (e.key === "lang") schedule();
        });

        schedule();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start);
    } else {
        start();
    }
})();
