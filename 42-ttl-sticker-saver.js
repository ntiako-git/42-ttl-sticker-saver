// ==UserScript==
// @name         42 TTL Sticker Saver (Test)
// @namespace    https://42.fr/
// @version      0.5.0
// @description  Compte les instances uniques de stickers, gere FR/EN via localStorage.lang, masque l'expiration et tooltips TTL, normalise l'anneau SVG
// @match        https://intra.42.tech/student/home
// @grant        none
// ==/UserScript==

(function () {
    "use strict";

    const STORAGE_KEY = "ttl_sticker_archive_v2";
    const STYLE_ID = "ttl-sticker-saver-styles";
    const TARGET_PATH = "/student/home";

    // Identifiants canoniques (sans accent, independants de la langue) + alias FR/EN normalises
    const STICKER_CATALOG = {
        cookie: {
            aliases: ["cookie"],
            labels: { fr: "Cookie", en: "Cookie" }
        },
        flower: {
            aliases: ["fleur", "flower"],
            labels: { fr: "Fleur", en: "Flower" }
        },
        trophy: {
            aliases: ["trophee", "trophy"],
            labels: { fr: "Troph\u00e9e", en: "Trophy" }
        },
        towel: {
            aliases: ["serviette", "towel"],
            labels: { fr: "Serviette", en: "Towel" }
        },
        coffee: {
            aliases: ["cafe", "coffee"],
            labels: { fr: "Caf\u00e9", en: "Coffee" }
        }
    };

    const WINS_SECTION_SELECTOR = '[data-tour="home-wins"]';
    const GIFTS_GRID_SELECTOR = '[data-tour="home-wins"] .grid';

    const SETTLE_DELAY_MS = 650;
    const MAX_WAIT_MS = 8000;

    const MAX_BACKWARD_CLOCK_DRIFT_MS = 60 * 1000;
    const MAX_UNEXPLAINED_JUMP_MS = 6 * 3600 * 1000;

    const DEFAULT_STATE = {
        stickers: {},
        clockGuard: { lastWallMs: null, lastMonoMs: null, clockTampered: false }
    };

    let isRunning = false;
    let observer = null;
    let debounceTimer = null;
    let settleTimer = null;
    let waitStartMono = null;
    let lastPathname = window.location.pathname;
    let lastLang = getSiteLang();

    function getSiteLang() {
        try {
            const raw = (localStorage.getItem("lang") || "").toLowerCase().trim();
            return raw === "en" ? "en" : "fr";
        } catch {
            return "fr";
        }
    }

    function normalizeText(str) {
        return (str || "")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
    }

    function resolveCanonicalId(rawName) {
        const norm = normalizeText(rawName);
        if (!norm) return null;

        for (const [id, cfg] of Object.entries(STICKER_CATALOG)) {
            if (id === norm || cfg.aliases.includes(norm)) {
                return id;
            }
        }
        return null;
    }

    function getStickerLabel(canonicalId, lang = getSiteLang()) {
        const cfg = STICKER_CATALOG[canonicalId];
        if (!cfg) return canonicalId;
        return cfg.labels[lang] || cfg.labels.fr || canonicalId;
    }

    function ensureStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent =
            '[data-ttl-hidden-expiry="true"],[data-ttl-decorative-ring="true"]{display:none!important}' +
            '[data-scope="tooltip"][data-part="positioner"]:has([role="tooltip"]),[role="tooltip"]{transition:none!important}';
        (document.head || document.documentElement).appendChild(style);
    }

    function isHomePage() {
        return window.location.pathname === TARGET_PATH;
    }

    function removeAllReinjected() {
        document.querySelectorAll("[data-ttl-reinjected]").forEach((el) => el.remove());
    }

    // Normalise une cle d'instance vers l'ID canonique (ex. "Trophée|exp6h:83218|#0" -> "trophy|exp6h:83218|#0")
    function normalizeInstanceKey(key) {
        if (typeof key !== "string") return "";
        const parts = key.split("|");
        if (parts.length < 2) return normalizeText(key);
        const canonId = resolveCanonicalId(parts[0]) || normalizeText(parts[0]);
        parts[0] = canonId;
        return parts.join("|");
    }

    // Fusionne et dedoublonne les anciennes entrees (ex. "Trophee" et "Trophee" / doublons seenKeys)
    function migrateAndDeduplicateStickers(rawStickers) {
        const merged = {};
        if (!rawStickers || typeof rawStickers !== "object") return merged;

        for (const [rawKey, rawEntry] of Object.entries(rawStickers)) {
            if (!rawEntry || typeof rawEntry !== "object") continue;
            const canonId = resolveCanonicalId(rawKey) || normalizeText(rawKey);
            if (!canonId) continue;

            if (!merged[canonId]) {
                merged[canonId] = {
                    count: 0,
                    templateHtml: "",
                    seenKeys: []
                };
            }

            const target = merged[canonId];
            if (typeof rawEntry.templateHtml === "string" && rawEntry.templateHtml) {
                target.templateHtml = rawEntry.templateHtml;
            }

            const rawSeen = Array.isArray(rawEntry.seenKeys) ? rawEntry.seenKeys : [];
            for (const sk of rawSeen) {
                const normKey = normalizeInstanceKey(sk);
                if (normKey && !target.seenKeys.includes(normKey)) {
                    target.seenKeys.push(normKey);
                }
            }

            // Corrige les surcomptages accidentels quand aucune nouvelle cle unique n'a ete ajoutee
            const numericCount = typeof rawEntry.count === "number" && rawEntry.count >= 0 ? rawEntry.count : 0;
            if (target.seenKeys.length > 0) {
                target.count = Math.min(numericCount || target.seenKeys.length, target.seenKeys.length);
            } else {
                target.count = Math.max(target.count, numericCount);
            }
        }

        return merged;
    }

    function loadState() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return structuredClone(DEFAULT_STATE);
            const parsed = JSON.parse(raw);
            return {
                stickers: migrateAndDeduplicateStickers(parsed.stickers),
                clockGuard: {
                    lastWallMs: typeof parsed.clockGuard?.lastWallMs === "number" ? parsed.clockGuard.lastWallMs : null,
                    lastMonoMs: typeof parsed.clockGuard?.lastMonoMs === "number" ? parsed.clockGuard.lastMonoMs : null,
                    clockTampered: Boolean(parsed.clockGuard?.clockTampered)
                }
            };
        } catch {
            return structuredClone(DEFAULT_STATE);
        }
    }

    function saveState(state) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    }

    function evaluateClockIntegrity(state) {
        const nowWall = Date.now();
        const nowMono = performance.now();
        const guard = state.clockGuard;
        let allowIncrement = true;

        if (typeof guard.lastWallMs === "number") {
            const wallDelta = nowWall - guard.lastWallMs;
            if (wallDelta < -MAX_BACKWARD_CLOCK_DRIFT_MS) {
                guard.clockTampered = true;
                allowIncrement = false;
            }
            if (typeof guard.lastMonoMs === "number" && nowMono >= guard.lastMonoMs) {
                const driftVsMono = Math.abs(wallDelta - (nowMono - guard.lastMonoMs));
                if (driftVsMono > MAX_UNEXPLAINED_JUMP_MS) {
                    guard.clockTampered = true;
                    allowIncrement = false;
                }
            }
            if (guard.clockTampered && nowWall < guard.lastWallMs - MAX_BACKWARD_CLOCK_DRIFT_MS) {
                allowIncrement = false;
            } else if (guard.clockTampered && wallDelta >= 0 && wallDelta < MAX_UNEXPLAINED_JUMP_MS) {
                guard.clockTampered = false;
            }
        }

        if (!guard.clockTampered || typeof guard.lastWallMs !== "number" || nowWall > guard.lastWallMs) {
            guard.lastWallMs = nowWall;
            guard.lastMonoMs = nowMono;
        }

        return allowIncrement;
    }

    function isExpiryString(txt) {
        const clean = normalizeText(txt);
        if (!clean) return false;
        return (
            /disparait\s+dans/i.test(clean) ||
            /disappears\s+in/i.test(clean) ||
            /expires?\s+in/i.test(clean) ||
            /\bencore\s+\d/i.test(clean) ||
            /\bleft\b/i.test(clean) ||
            /\b\d+\s*[jd]\s+\d+\s*h\b/i.test(clean) ||
            /\b\d{1,2}\s+(janv|fevr|mars|avr|mai|juin|juil|aout|sept|oct|nov|dec)\b/i.test(clean) ||
            /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+\d{1,2}\b/i.test(clean)
        );
    }

    function hideExpiryTooltips() {
        document.querySelectorAll('[role="tooltip"],[data-scope="tooltip"][data-part="content"]').forEach((contentEl) => {
            if (!isExpiryString(contentEl.textContent || "")) return;
            const pos = contentEl.closest('[data-scope="tooltip"][data-part="positioner"]') || contentEl;
            if (pos.getAttribute("data-ttl-hidden-expiry") !== "true") {
                pos.setAttribute("data-ttl-hidden-expiry", "true");
                pos.style.setProperty("display", "none", "important");
                pos.style.setProperty("visibility", "hidden", "important");
                pos.style.setProperty("opacity", "0", "important");
                pos.style.setProperty("pointer-events", "none", "important");
            }
        });
    }

    function normalizeStickerRings(root) {
        if (!root) return;
        root.querySelectorAll('svg[viewBox="0 0 64 64"]').forEach((svg) => {
            svg.querySelectorAll("circle").forEach((circle) => {
                const dashArray = (circle.getAttribute("stroke-dasharray") || "").trim();
                const radius = Number(circle.getAttribute("r") || "0");
                const pathLength = circle.getAttribute("pathLength");
                const parts = dashArray.split(/\s+/).filter(Boolean);

                const isDottedRing = parts.length === 2 && Number(parts[0]) <= 3 && Number(parts[1]) <= 3;
                const isSmallDot = radius > 0 && radius <= 3.5;

                if (isDottedRing || isSmallDot) {
                    if (circle.getAttribute("data-ttl-decorative-ring") !== "true") {
                        circle.setAttribute("data-ttl-decorative-ring", "true");
                    }
                    return;
                }

                if (pathLength === "100" || parts.length === 2) {
                    circle.setAttribute("pathLength", "100");
                    if (circle.getAttribute("stroke-dasharray") !== "100 100") {
                        circle.setAttribute("stroke-dasharray", "100 100");
                    }
                    if (circle.getAttribute("stroke-dashoffset") !== "0") {
                        circle.setAttribute("stroke-dashoffset", "0");
                    }
                }
            });
        });
    }

    function parseExpirationBucket(text, nowWall) {
        const clean = normalizeText(text);
        const daysMatch = clean.match(/(\d+)\s*[jd]/i);
        const hoursMatch = clean.match(/(\d+)\s*h/i);
        const minsMatch = clean.match(/(\d+)\s*m(?:in)?/i);

        if (daysMatch || hoursMatch || minsMatch) {
            const totalHours =
                Number(daysMatch?.[1] || 0) * 24 +
                Number(hoursMatch?.[1] || 0) +
                Number(minsMatch?.[1] || 0) / 60;
            const bucket6h = Math.round((nowWall + totalHours * 3600 * 1000) / (6 * 3600 * 1000));
            return "exp6h:" + bucket6h;
        }

        const slashDateMatch = clean.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})\b/);
        if (slashDateMatch) {
            const year = slashDateMatch[3].length === 2 ? "20" + slashDateMatch[3] : slashDateMatch[3];
            return "date:" + year + "-" + slashDateMatch[2].padStart(2, "0") + "-" + slashDateMatch[1].padStart(2, "0");
        }

        const frDateMatch = clean.match(/\b(\d{1,2})\s+(janv|fevr|mars|avr|mai|juin|juil|aout|sept|oct|nov|dec)\S*\s+(\d{4})\b/i);
        if (frDateMatch) {
            return "frdate:" + frDateMatch[1] + "_" + frDateMatch[2].slice(0, 3).toUpperCase() + "_" + frDateMatch[3];
        }

        const enDateMatch = clean.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\S*\s+(\d{1,2}),?\s+(\d{4})\b/i);
        if (enDateMatch) {
            return "endate:" + enDateMatch[2].padStart(2, "0") + "_" + enDateMatch[1].slice(0, 3).toUpperCase() + "_" + enDateMatch[3];
        }

        return "exp:unknown";
    }

    // Recherche une carte native correspondant a un identifiant canonique (FR ou EN)
    function findStickerCardByCanonicalId(canonicalId) {
        const scope = document.querySelector(WINS_SECTION_SELECTOR) || document.body;
        const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
        let node;

        while ((node = walker.nextNode())) {
            const resolved = resolveCanonicalId(node.nodeValue);
            if (resolved !== canonicalId) continue;

            let el = node.parentElement;
            if (!el || el.closest("[data-ttl-reinjected]")) continue;

            const textLen = normalizeText(node.nodeValue).length;
            for (let i = 0; i < 5 && el && el.parentElement; i++) {
                if (el.tagName === "BUTTON" || (el.parentElement.childElementCount > 1 && normalizeText(el.innerText).length > textLen)) {
                    break;
                }
                el = el.parentElement;
            }
            if (el && !el.closest("[data-ttl-reinjected]")) return el;
        }
        return null;
    }

    function hideExpirationTexts(card, nowWall) {
        if (!card) return "exp:none";
        let bucket = "exp:none";

        card.querySelectorAll("p,span,div,time,small").forEach((el) => {
            if (el === card || el.contains(card) || el.hasAttribute("data-ttl-counter")) return;
            const txt = (el.textContent || "").trim();
            if (!txt || !isExpiryString(txt)) return;

            if (bucket === "exp:none") bucket = parseExpirationBucket(txt, nowWall);
            if (el.getAttribute("data-ttl-hidden-expiry") !== "true") {
                el.setAttribute("data-ttl-hidden-expiry", "true");
            }
        });

        const aria = card.getAttribute("aria-label") || "";
        if (bucket === "exp:none" && aria) {
            bucket = parseExpirationBucket(aria, nowWall);
        }
        return bucket;
    }

    function applyCounterBadge(card, count) {
        if (!card) return;
        let badge = card.querySelector("[data-ttl-counter]");
        if (!badge) {
            badge = document.createElement("p");
            badge.setAttribute("data-ttl-counter", "true");
            badge.style.fontWeight = "700";
            badge.style.marginTop = "4px";
            card.appendChild(badge);
        }
        if (badge.textContent !== "x" + count) {
            badge.textContent = "x" + count;
        }
    }

    // Met a jour le libelle visible du sticker selon la langue courante ("fr" ou "en")
    function syncCardLanguageLabel(card, canonicalId, lang) {
        if (!card) return;
        const desiredLabel = getStickerLabel(canonicalId, lang);
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
            if (resolveCanonicalId(node.nodeValue) === canonicalId) {
                if (node.nodeValue !== desiredLabel) {
                    node.nodeValue = desiredLabel;
                }
                break;
            }
        }
    }

    function buildCleanTemplate(card) {
        const clone = card.cloneNode(true);
        clone.querySelectorAll("[data-ttl-counter]").forEach((n) => n.remove());
        clone.removeAttribute("id");
        clone.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
        return clone.outerHTML;
    }

    function cleanupDuplicateReinjected(visibleCanonicalIds) {
        document.querySelectorAll("[data-ttl-reinjected]").forEach((el) => {
            const canonId = resolveCanonicalId(el.getAttribute("data-ttl-reinjected")) || el.getAttribute("data-ttl-reinjected");
            if (visibleCanonicalIds.has(canonId)) {
                el.remove();
            }
        });
    }

    function fadeInElement(el) {
        el.style.opacity = "0";
        el.style.transition = "opacity 220ms ease";
        requestAnimationFrame(() => {
            el.style.opacity = "1";
        });
    }

    function reinjectMissingStickers(state, visibleCanonicalIds, nowWall, targetGrid, lang) {
        if (!targetGrid) return;

        Object.entries(state.stickers).forEach(([canonicalId, entry]) => {
            if (!entry || entry.count <= 0 || !entry.templateHtml || visibleCanonicalIds.has(canonicalId)) return;

            const existing = targetGrid.querySelectorAll('[data-ttl-reinjected="' + CSS.escape(canonicalId) + '"]');
            if (existing.length > 1) {
                for (let i = 1; i < existing.length; i++) existing[i].remove();
            }
            if (existing.length === 1) {
                const cardEl = existing[0].firstElementChild || existing[0];
                syncCardLanguageLabel(cardEl, canonicalId, lang);
                normalizeStickerRings(cardEl);
                applyCounterBadge(cardEl, entry.count);
                return;
            }

            const wrapper = document.createElement("div");
            wrapper.setAttribute("data-ttl-reinjected", canonicalId);
            wrapper.innerHTML = entry.templateHtml;

            const reinjectedCard = wrapper.firstElementChild || wrapper;
            hideExpirationTexts(reinjectedCard, nowWall);
            syncCardLanguageLabel(reinjectedCard, canonicalId, lang);
            normalizeStickerRings(reinjectedCard);
            applyCounterBadge(reinjectedCard, entry.count);
            targetGrid.appendChild(wrapper);
            fadeInElement(wrapper);
        });
    }

    function run({ allowReinject = true } = {}) {
        if (isRunning) return;
        isRunning = true;

        try {
            ensureStyles();
            hideExpiryTooltips();

            const currentLang = getSiteLang();
            if (currentLang !== lastLang) {
                lastLang = currentLang;
                removeAllReinjected();
            }

            if (!isHomePage()) {
                removeAllReinjected();
                return;
            }

            const state = loadState();
            const allowIncrement = evaluateClockIntegrity(state);
            const nowWall = Date.now();
            const visibleCanonicalIds = new Set();
            const perBucketIndex = {};

            Object.keys(STICKER_CATALOG).forEach((canonicalId) => {
                const card = findStickerCardByCanonicalId(canonicalId);
                if (!card) return;

                visibleCanonicalIds.add(canonicalId);

                const bucket = hideExpirationTexts(card, nowWall);
                normalizeStickerRings(card);

                const rankKey = canonicalId + "|" + bucket;
                const idx = perBucketIndex[rankKey] || 0;
                perBucketIndex[rankKey] = idx + 1;
                const instanceKey = canonicalId + "|" + bucket + "|#" + idx;

                if (!state.stickers[canonicalId]) {
                    state.stickers[canonicalId] = {
                        count: 0,
                        templateHtml: buildCleanTemplate(card),
                        seenKeys: []
                    };
                }

                const entry = state.stickers[canonicalId];
                entry.templateHtml = buildCleanTemplate(card);

                if (allowIncrement && !entry.seenKeys.includes(instanceKey)) {
                    entry.seenKeys.push(instanceKey);
                    entry.count += 1;
                }

                applyCounterBadge(card, entry.count);
            });

            cleanupDuplicateReinjected(visibleCanonicalIds);

            const targetGrid = document.querySelector(GIFTS_GRID_SELECTOR);
            if (allowReinject && targetGrid) {
                reinjectMissingStickers(state, visibleCanonicalIds, nowWall, targetGrid, currentLang);
            }

            saveState(state);
        } finally {
            isRunning = false;
        }
    }

    function resetWaitCycle() {
        waitStartMono = performance.now();
        clearTimeout(settleTimer);
        settleTimer = null;
    }

    function scheduleSmoothRun() {
        if (window.location.pathname !== lastPathname) {
            lastPathname = window.location.pathname;
            removeAllReinjected();
            resetWaitCycle();
        }

        if (!isHomePage()) {
            removeAllReinjected();
            return;
        }

        if (waitStartMono === null) waitStartMono = performance.now();

        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
            if (!observer) return;
            observer.disconnect();
            run({ allowReinject: false });
            observer.observe(document.body, { childList: true, subtree: true });
        }, 150);

        clearTimeout(settleTimer);
        const elapsed = performance.now() - waitStartMono;
        const hasGrid = Boolean(document.querySelector(GIFTS_GRID_SELECTOR));

        if (hasGrid || elapsed >= MAX_WAIT_MS) {
            settleTimer = setTimeout(() => {
                if (!observer) return;
                observer.disconnect();
                run({ allowReinject: true });
                observer.observe(document.body, { childList: true, subtree: true });
            }, SETTLE_DELAY_MS);
        }
    }

    function hookHistoryNavigation() {
        ["pushState", "replaceState"].forEach((method) => {
            const orig = history[method];
            history[method] = function (...args) {
                const res = orig.apply(this, args);
                window.dispatchEvent(new Event("ttl:routechange"));
                return res;
            };
        });

        window.addEventListener("popstate", () => {
            resetWaitCycle();
            scheduleSmoothRun();
        });
        window.addEventListener("ttl:routechange", () => {
            resetWaitCycle();
            scheduleSmoothRun();
        });
        window.addEventListener("storage", (e) => {
            if (e.key === "lang") {
                removeAllReinjected();
                scheduleSmoothRun();
            }
        });
    }

    window.runStickerTracker = () => run({ allowReinject: true });
    window.resetStickerTracker = () => {
        localStorage.removeItem(STORAGE_KEY);
        removeAllReinjected();
        document.querySelectorAll("[data-ttl-counter]").forEach((el) => el.remove());
        console.log("Sticker tracker reset.");
    };

    function start() {
        ensureStyles();
        resetWaitCycle();
        hookHistoryNavigation();
        scheduleSmoothRun();

        observer = new MutationObserver(scheduleSmoothRun);
        observer.observe(document.body, { childList: true, subtree: true });
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start);
    } else {
        start();
    }
})();