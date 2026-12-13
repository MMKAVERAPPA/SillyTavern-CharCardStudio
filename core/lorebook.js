/**
 * CharCardStudio v4.1.0 — core/lorebook.js
 *
 * External Lorebook CRUD via SillyTavern's /api/worldinfo/* REST endpoints.
 * All read/write operations target the NAMED external lorebook stored in
 * session.lorebookName. Embedded character_book mode is no longer used.
 *
 * Confirmed API shape (from ST src/endpoints/worldinfo.js):
 *   POST /api/worldinfo/list                         → [{ file_id, name, extensions }]
 *   POST /api/worldinfo/get    { name }              → { entries: {...} }
 *   POST /api/worldinfo/edit   { name, data:{...} }  → { ok: true }  (creates if absent)
 *   POST /api/worldinfo/delete { name }              → 200
 *
 * After every save we:
 *   1. Invalidate our 30-second TTL cache for that book.
 *   2. Call ctx.reloadWorldInfoEditor(name, true) if available, so ST's
 *      own World Info editor stays in sync with our changes.
 */

import { getSession } from './session.js';
import { countTokensSync } from './token-utils.js';

// ─── Cache ────────────────────────────────────────────────────────────────────

/** @type {Object.<string, {_ts:number, entries:Object}>} */
const _wiCache = {};
const CACHE_TTL = 30_000; // 30 seconds — matches ST-Copilot reference pattern

function _invalidateCache(bookName) {
    if (bookName) {
        delete _wiCache[bookName];
    } else {
        Object.keys(_wiCache).forEach(k => delete _wiCache[k]);
    }
}

// ─── Internal Helpers ─────────────────────────────────────────────────────────

function _getHeaders() {
    const ctx = SillyTavern?.getContext?.();
    return {
        'Content-Type': 'application/json',
        ...(ctx?.getRequestHeaders?.() || {}),
    };
}

/** Get the currently selected lorebook name from the session. */
function _getBookName() {
    return getSession()?.lorebookName ?? null;
}

/**
 * Fetch the full book data object (with TTL cache).
 * @param {string} bookName
 * @returns {Promise<{entries: Object, _ts: number}|null>}
 */
async function _fetchBook(bookName) {
    if (!bookName) return null;

    const cached = _wiCache[bookName];
    if (cached && Date.now() - cached._ts < CACHE_TTL) {
        return cached;
    }

    try {
        let data;
        const ctx = SillyTavern?.getContext?.();
        if (typeof ctx?.loadWorldInfo === 'function') {
            // Read through ST's worldInfoCache (returns a clone) so pending ST-side edits are seen.
            data = await ctx.loadWorldInfo(bookName);
            if (!data) {
                console.error(`[CCS] fetchBook "${bookName}" not found`);
                return null;
            }
        } else {
            const resp = await fetch('/api/worldinfo/get', {
                method: 'POST',
                headers: _getHeaders(),
                body: JSON.stringify({ name: bookName }),
            });
            if (!resp.ok) {
                console.error(`[CCS] fetchBook "${bookName}" HTTP ${resp.status}`);
                return null;
            }
            data = await resp.json();
        }
        if (!data.entries) data.entries = {};
        data._ts = Date.now();
        _wiCache[bookName] = data;
        return data;
    } catch (e) {
        console.error(`[CCS] fetchBook "${bookName}" error:`, e);
        return null;
    }
}

/**
 * Save the full book data back to ST.
 * @param {string} bookName
 * @param {Object} bookData - Full book object (entries + any extra fields)
 * @returns {Promise<boolean>}
 */
async function _saveBook(bookName, bookData) {
    if (!bookName) return false;

    // Strip the cache timestamp before sending
    const { _ts, ...dataToSave } = bookData;
    if (!dataToSave.entries) dataToSave.entries = {};

    try {
        const ctx = SillyTavern?.getContext?.();
        // Checked write first: ST's saveWorldInfo() never looks at the HTTP status.
        const resp = await fetch('/api/worldinfo/edit', {
            method: 'POST',
            headers: _getHeaders(),
            body: JSON.stringify({ name: bookName, data: dataToSave }),
        });
        if (!resp.ok) {
            console.error(`[CCS] saveBook "${bookName}" HTTP ${resp.status}`);
            return false;
        }
        if (typeof ctx?.saveWorldInfo === 'function') {
            // Then sync through ST so its worldInfoCache is updated and WORLDINFO_UPDATED fires.
            // Without this, prompts and the WI editor keep the old entries, and the next
            // ST-side save of this book would overwrite our changes.
            await ctx.saveWorldInfo(bookName, dataToSave, true);
        }
    } catch (e) {
        console.error(`[CCS] saveBook "${bookName}" error:`, e);
        return false;
    }

    // Invalidate cache and sync ST's WI editor (ST-Copilot pattern)
    _invalidateCache(bookName);
    try {
        const ctx = SillyTavern?.getContext?.();
        if (typeof ctx?.reloadWorldInfoEditor === 'function') {
            ctx.reloadWorldInfoEditor(bookName, true);
        }
    } catch (_) { /* ignore if not available */ }

    return true;
}

// ─── Public: Book Management ──────────────────────────────────────────────────

/**
 * List all available external lorebooks.
 * @returns {Promise<Array<{file_id:string, name:string}>>}
 */
export async function listWorldInfoBooks() {
    try {
        const resp = await fetch('/api/worldinfo/list', {
            method: 'POST',
            headers: _getHeaders(),
            body: JSON.stringify({}),
        });
        if (!resp.ok) return [];
        return await resp.json();
    } catch (e) {
        console.error('[CCS] listWorldInfoBooks error:', e);
        return [];
    }
}

/**
 * Create a new empty named external lorebook (or silently succeed if it exists).
 * Uses /api/worldinfo/edit which creates the file atomically.
 * @param {string} name
 * @returns {Promise<{success:boolean, error?:string}>}
 */
export async function createWorldInfoBook(name) {
    if (!name?.trim()) return { success: false, error: 'Name is required' };

    const bookName = name.trim();
    try {
        // Never overwrite an existing book: /api/worldinfo/edit replaces the whole file,
        // keyed by the sanitized file name (the listed "name" can differ from the file name).
        const listResp = await fetch('/api/worldinfo/list', { method: 'POST', headers: _getHeaders(), body: JSON.stringify({}) });
        if (!listResp.ok) return { success: false, error: `Could not check existing lorebooks (HTTP ${listResp.status})` };
        const existing = await listResp.json();
        const norm = (v) => String(v ?? '').replace(/[<>:"/\\|?*\u0000-\u001F]/g, '').replace(/\.json$/i, '').trim().toLowerCase();
        const target = norm(bookName);
        if ((Array.isArray(existing) ? existing : []).some(b => norm(b?.file_id) === target || norm(b?.name ?? b) === target)) {
            return { success: false, error: `A lorebook named "${bookName}" already exists` };
        }
        const resp = await fetch('/api/worldinfo/edit', {
            method: 'POST',
            headers: _getHeaders(),
            body: JSON.stringify({ name: bookName, data: { entries: {} } }),
        });
        if (!resp.ok) return { success: false, error: `Server error: ${resp.status}` };
        console.log(`[CCS] Created lorebook: "${bookName}"`);
        // Let ST pick up the new file (world_names, WI dropdowns, editor reloads)
        try { await SillyTavern?.getContext?.()?.updateWorldInfoList?.(); } catch (_) { /* optional */ }
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

// ─── Public: Read ─────────────────────────────────────────────────────────────

/**
 * Get lorebook entries from the session's selected external book.
 * @param {boolean} [forceRefresh=false]
 * @returns {Promise<{entries: Object[], bookName: string|null}>}
 */
export async function getLorebookEntries(forceRefresh = false) {
    const bookName = _getBookName();
    if (!bookName) return { entries: [], bookName: null };

    if (forceRefresh) _invalidateCache(bookName);

    const book = await _fetchBook(bookName);
    if (!book) return { entries: [], bookName };

    const entries = Object.values(book.entries || {}).map(e => ({
        uid: e.uid,
        name: e.comment || e.name || '',
        content: e.content || '',
        keys: Array.isArray(e.key) ? e.key : (e.key ? [e.key] : []),
        secondaryKeys: Array.isArray(e.keysecondary) ? e.keysecondary : [],
        constant: !!e.constant,
        enabled: e.disable !== true,
        position: _positionToString(e.position),
        depth: e.depth ?? 4,
        order: e.order ?? 100,
        preventRecursion: !!(e.excludeRecursion || e.preventRecursion),
        selectiveLogic: e.selectiveLogic ?? 0,
        tokens: countTokensSync(e.content || ''),
        group: e.group || '',
        scanDepth: e.scanDepth ?? null,
        caseSensitive: !!e.caseSensitive,
        matchWholeWords: e.matchWholeWords ?? null,
        automationId: e.automationId || '',
    }));

    return { entries, bookName };
}

/**
 * Get token budget summary for the selected lorebook.
 * @returns {Promise<{total:number, enabled:number, constantTokens:number, conditionalTokens:number, estimatedUsage:number}>}
 */
export async function getLorebookTokenBudget() {
    const { entries } = await getLorebookEntries();
    const constantTokens = entries
        .filter(e => e.constant && e.enabled)
        .reduce((s, e) => s + e.tokens, 0);
    const conditionalTokens = entries
        .filter(e => !e.constant && e.enabled)
        .reduce((s, e) => s + e.tokens, 0);
    return {
        total: entries.length,
        enabled: entries.filter(e => e.enabled).length,
        constantTokens,
        conditionalTokens,
        estimatedUsage: constantTokens + Math.round(conditionalTokens * 0.7),
    };
}

// ─── Public: Create ───────────────────────────────────────────────────────────

/**
 * Create a new entry in the selected external lorebook.
 * @param {Object} entry
 * @returns {Promise<{success:boolean, uid?:number, error?:string}>}
 */
export async function createLorebookEntry(entry) {
    const bookName = _getBookName();
    if (!bookName) return { success: false, error: 'No lorebook selected. Pick one in the Lore tab.' };

    try {
        const book = await _fetchBook(bookName) || { entries: {} };
        const existingUids = Object.keys(book.entries || {}).map(Number).filter(n => !isNaN(n));
        const nextUid = existingUids.length > 0 ? Math.max(...existingUids) + 1 : 0;

        const stEntry = {
            uid: nextUid,
            key: entry.keys || [],
            keysecondary: entry.secondaryKeys || [],
            comment: entry.name || '',
            content: entry.content || '',
            constant: entry.constant || false,
            selective: (entry.secondaryKeys?.length > 0),
            selectiveLogic: entry.selectiveLogic ?? 0,
            addMemo: true,
            order: entry.order ?? 100,
            position: _stringToPosition(entry.position || 'after_char'),
            disable: false,
            excludeRecursion: entry.preventRecursion || false,
            preventRecursion: entry.preventRecursion || false,
            depth: entry.depth ?? 4,
            group: entry.group || '',
            groupOverride: false,
            groupWeight: 100,
            scanDepth: entry.scanDepth ?? null,
            caseSensitive: entry.caseSensitive || false,
            matchWholeWords: entry.matchWholeWords ?? null,
            automationId: entry.automationId || '',
            role: null,
            vectorized: false,
        };

        book.entries = book.entries || {};
        book.entries[nextUid] = stEntry;

        const saved = await _saveBook(bookName, book);
        if (!saved) return { success: false, error: 'Failed to save lorebook' };

        console.log(`[CCS] Created lore entry "${entry.name}" (uid:${nextUid}) in "${bookName}"`);
        return { success: true, uid: nextUid };
    } catch (e) {
        console.error('[CCS] createLorebookEntry error:', e);
        return { success: false, error: e.message };
    }
}

// ─── Public: Update ───────────────────────────────────────────────────────────

/**
 * Update an existing lorebook entry by UID.
 * @param {number} uid
 * @param {Object} changes
 * @returns {Promise<{success:boolean, error?:string}>}
 */
export async function updateLorebookEntry(uid, changes) {
    const bookName = _getBookName();
    if (!bookName) return { success: false, error: 'No lorebook selected' };

    try {
        const book = await _fetchBook(bookName);
        if (!book?.entries?.[uid]) return { success: false, error: `Entry ${uid} not found` };

        const entry = book.entries[uid];
        if (changes.content !== undefined)      entry.content = changes.content;
        if (changes.keys !== undefined)         entry.key = changes.keys;
        if (changes.name !== undefined)         entry.comment = changes.name;
        if (changes.constant !== undefined)     entry.constant = changes.constant;
        if (changes.position !== undefined)     entry.position = _stringToPosition(changes.position);
        if (changes.enabled !== undefined)      entry.disable = !changes.enabled;
        if (changes.order !== undefined)        entry.order = changes.order;
        if (changes.depth !== undefined)        entry.depth = changes.depth;
        if (changes.group !== undefined)        entry.group = changes.group;
        if (changes.scanDepth !== undefined)    entry.scanDepth = changes.scanDepth;
        if (changes.caseSensitive !== undefined) entry.caseSensitive = changes.caseSensitive;
        if (changes.automationId !== undefined) entry.automationId = changes.automationId;

        const saved = await _saveBook(bookName, book);
        if (!saved) return { success: false, error: 'Failed to save lorebook' };

        console.log(`[CCS] Updated lore entry uid:${uid} in "${bookName}"`);
        return { success: true };
    } catch (e) {
        console.error('[CCS] updateLorebookEntry error:', e);
        return { success: false, error: e.message };
    }
}

// ─── Public: Delete ───────────────────────────────────────────────────────────

/**
 * Delete a lorebook entry by UID.
 * @param {number} uid
 * @returns {Promise<{success:boolean, error?:string}>}
 */
export async function deleteLorebookEntry(uid) {
    const bookName = _getBookName();
    if (!bookName) return { success: false, error: 'No lorebook selected' };

    try {
        const book = await _fetchBook(bookName);
        if (!book?.entries?.[uid]) return { success: false, error: `Entry ${uid} not found` };

        delete book.entries[uid];

        const saved = await _saveBook(bookName, book);
        if (!saved) return { success: false, error: 'Failed to save lorebook' };

        console.log(`[CCS] Deleted lore entry uid:${uid} from "${bookName}"`);
        return { success: true };
    } catch (e) {
        console.error('[CCS] deleteLorebookEntry error:', e);
        return { success: false, error: e.message };
    }
}

// ─── Position Helpers ─────────────────────────────────────────────────────────

function _positionToString(pos) {
    switch (pos) {
        case 0: return 'before_char';
        case 1: return 'after_char';
        case 2: return 'before_author';
        case 3: return 'after_author';
        case 4: return 'at_depth';
        default: return 'after_char';
    }
}

function _stringToPosition(str) {
    switch (str) {
        case 'before_char':   return 0;
        case 'after_char':    return 1;
        case 'before_author': return 2;
        case 'after_author':  return 3;
        case 'at_depth':      return 4;
        default:              return 1;
    }
}

// ─── Recursion Detection ──────────────────────────────────────────────────────

/**
 * Detect potential recursion chains in lorebook entries.
 * @param {Object[]} [entries] - Entries array (fetched if not provided)
 * @returns {Promise<{chains: Object[], maxDepth: number, warnings: string[]}>}
 */
export async function detectRecursion(entries) {
    if (!entries) {
        const data = await getLorebookEntries();
        entries = data.entries || [];
    }

    const enabledEntries = entries.filter(e => e.enabled && !e.preventRecursion);
    const chains = [];
    const warnings = [];
    const triggerMap = new Map();
    const nameOf = new Map(enabledEntries.map(e => [e.uid, e.name || `uid:${e.uid}`]));
    const lowerContent = enabledEntries.map(e => (e.content || '').toLowerCase());

    for (let i = 0; i < enabledEntries.length; i++) {
        const entry = enabledEntries[i];
        const triggered = [];
        for (const other of enabledEntries) {
            if (other.uid === entry.uid) continue;
            // Check if THIS entry's content triggers the OTHER entry's keys
            for (const key of (other.keys || [])) {
                if (key && key.length >= 2 && lowerContent[i].includes(String(key).toLowerCase())) {
                    triggered.push(other.uid);
                    break;
                }
            }
        }
        if (triggered.length > 0) triggerMap.set(entry.uid, triggered);
    }

    // CRASH FIX: the previous implementation enumerated every simple path from
    // every entry (one stack frame + Set copy + path copy per path, and one
    // warning string per cycle closure). That is exponential in the number of
    // cross-references: a 96-entry lorebook where each entry mentions 2-3 others
    // reached >3 GB of heap within seconds and froze/crashed the tab. It ran on
    // every Lore tab render, i.e. on studio open and on every ccs:card-updated
    // (fired by tool calls such as ccs_write_brief during a chat send).
    //
    // Now: (1) recursion depth = BFS level count from each entry, which is the
    // number of recursion passes ST actually performs (O(V·(V+E)) total);
    // (2) cycles = back edges of one backtracking DFS (O(V+E)), capped.
    const MAX_CYCLE_WARNINGS = 10;
    let cycleCount = 0;

    // (2) Cycle detection — iterative DFS with backtracking, no per-frame copies.
    const done = new Set();
    for (const startEntry of enabledEntries) {
        const startUid = startEntry.uid;
        if (done.has(startUid)) continue;
        const path = [startUid];
        const inPath = new Set([startUid]);
        const stack = [[startUid, 0]];
        while (stack.length > 0) {
            const frame = stack[stack.length - 1];
            const neighbors = triggerMap.get(frame[0]) || [];
            if (frame[1] < neighbors.length) {
                const next = neighbors[frame[1]++];
                if (inPath.has(next)) {
                    cycleCount++;
                    if (cycleCount <= MAX_CYCLE_WARNINGS) {
                        const cycle = path.slice(path.indexOf(next)).map(u => nameOf.get(u) || `uid:${u}`);
                        warnings.push(`Circular recursion detected: ${cycle.join(' -> ')} -> loops to ${nameOf.get(next) || `uid:${next}`}`);
                    }
                } else if (!done.has(next)) {
                    path.push(next);
                    inPath.add(next);
                    stack.push([next, 0]);
                }
            } else {
                stack.pop();
                path.pop();
                inPath.delete(frame[0]);
                done.add(frame[0]);
            }
        }
    }
    if (cycleCount > MAX_CYCLE_WARNINGS) {
        warnings.push(`…and ${cycleCount - MAX_CYCLE_WARNINGS} more circular recursion loop(s) not listed`);
    }

    // (1) Recursion depth — BFS levels from each entry.
    let maxDepth = 0;

    for (const entry of enabledEntries) {
        const seen = new Set([entry.uid]);
        let frontier = [entry.uid];
        let depth = 0;
        while (frontier.length > 0) {
            const nextFrontier = [];
            for (const uid of frontier) {
                for (const nextUid of (triggerMap.get(uid) || [])) {
                    if (!seen.has(nextUid)) {
                        seen.add(nextUid);
                        nextFrontier.push(nextUid);
                    }
                }
            }
            if (nextFrontier.length > 0) depth++;
            frontier = nextFrontier;
        }
        if (depth > 1) {
            chains.push({ uid: entry.uid, name: entry.name || `uid:${entry.uid}`, depth });
            maxDepth = Math.max(maxDepth, depth);
        }
    }

    const MAX_DEPTH_WARNINGS = 10;
    const deepChains = chains.filter(c => c.depth > 3).sort((a, b) => b.depth - a.depth);
    for (const chain of deepChains.slice(0, MAX_DEPTH_WARNINGS)) {
        warnings.push(`"${chain.name}" has recursion depth ${chain.depth} — consider enabling preventRecursion`);
    }
    if (deepChains.length > MAX_DEPTH_WARNINGS) {
        warnings.push(`…and ${deepChains.length - MAX_DEPTH_WARNINGS} more entries with recursion depth > 3`);
    }

    if (maxDepth > 3) console.warn(`[CCS] Lorebook recursion: max depth ${maxDepth}`, chains);
    return { chains, maxDepth, warnings };
}
