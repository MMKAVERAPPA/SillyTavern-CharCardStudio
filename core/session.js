/**
 * CharCardStudio v4.0.0 — Session Manager
 *
 * Manages persistent session state per character using localforage.
 * Each character gets its own session keyed by avatar filename.
 *
 * Key pattern:  session_{characterAvatar}
 * Memory key:   memory_global  (cross-character preferences)
 * Memory key:   memory_{characterAvatar}  (per-character preferences)
 *
 * Session state is the single source of truth for the extension.
 * All UI components read from it; all mutations go through exported helpers.
 */

// ─── Constants ──────────────────────────────────────────────────────────────

const CURRENT_VERSION = 5;
const SAVE_DEBOUNCE_MS = 3000;
const STORE_NAME = 'SillyTavern_CharCardStudio';
const KEY_PREFIX = 'session_';
const MEMORY_GLOBAL_KEY = 'memory_global';
const MEMORY_PREFIX = 'memory_';

// Persona sessions (Persona mode) are not tied to an ST character. Their
// "characterAvatar" is a synthetic id with this prefix, and they are stored
// under PERSONA_KEY_PREFIX so they never collide with (or show up among)
// character sessions, which are keyed by the character's avatar filename.
export const PERSONA_ID_PREFIX = 'ccs-persona-';
const PERSONA_KEY_PREFIX = 'persona_session_';

/**
 * Whether a session id / avatar key belongs to a Persona-mode session.
 * @param {string} avatar
 * @returns {boolean}
 */
export function isPersonaKey(avatar) {
    return typeof avatar === 'string' && avatar.startsWith(PERSONA_ID_PREFIX);
}

/**
 * Whether the given (or current) session is a Persona-mode session.
 * @param {SessionState|null} [session]
 * @returns {boolean}
 */
export function isPersonaSession(session = currentSession) {
    return !!session && (session.sessionType === 'persona' || isPersonaKey(session.characterAvatar));
}

/**
 * Generate a fresh id for a new Persona-mode session.
 * @returns {string}
 */
export function newPersonaSessionId() {
    return `${PERSONA_ID_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

// Lazy import to avoid circular deps (pillars.js imports from session.js)
let _ensurePillars = null;
let _syncPillarsWithCard = null;
async function getPillarFns() {
    if (!_ensurePillars) {
        const mod = await import('./pillars.js');
        _ensurePillars = mod.ensurePillars;
        _syncPillarsWithCard = mod.syncPillarsWithCard;
    }
    return { ensurePillars: _ensurePillars, syncPillarsWithCard: _syncPillarsWithCard };
}

// ─── Module State ───────────────────────────────────────────────────────────

/** @type {import('localforage')} */
let store = null;

/** @type {SessionState|null} */
let currentSession = null;

/** @type {number|null} */
let saveTimerId = null;

/** @type {Set<(session: SessionState|null) => void>} */
const changeListeners = new Set();

// ─── Types (JSDoc) ──────────────────────────────────────────────────────────

/**
 * @typedef {Object} Message
 * @property {string} id          - Unique message ID
 * @property {'user'|'ai'|'system'|'tool_result'} role
 * @property {string} content     - Message text (may contain markdown)
 * @property {number} timestamp   - Date.now() when created
 * @property {string} [toolName]  - If role=tool_result, the tool that produced it
 * @property {boolean} [hidden]   - If true, not rendered in chat (stealth tool results)
 */

/**
 * @typedef {Object} PillarState
 * @property {string} id           - Unique pillar ID (e.g. 'description', 'wp_neo_tokyo')
 * @property {string} name         - Display name
 * @property {'structural'|'world'} category
 * @property {'pending'|'in_progress'|'done'|'skipped'} status
 * @property {number} weight       - Weight for progress calculation (core=2, standard=1)
 * @property {string|null} field   - Linked card field (structural pillars only)
 * @property {string[]} linkedFields      - Fields that address this pillar (world pillars)
 * @property {string[]} linkedLoreEntries - Lore entries that address this pillar
 * @property {string|null} summary - Brief resolution summary
 * @property {boolean} isCustom    - User-created pillar
 * @property {number} updatedAt    - Last status change timestamp
 */

/**
 * @typedef {Object} StagedDraft
 * @property {string} id              - Unique draft ID
 * @property {string} field           - Target card field
 * @property {DraftVersion[]} versions - Version history (swipeable)
 * @property {number} activeVersion   - Currently displayed version index
 * @property {'pending'|'applied'|'discarded'|'skipped'} status
 * @property {number|null} greetingIndex - For alternate_greetings, which index
 * @property {string|null} conflictId - If this draft resolves a conflict
 * @property {number} createdAt
 */

/**
 * @typedef {Object} DraftVersion
 * @property {string} content
 * @property {number} tokenCount
 * @property {'ai'|'ai_regen'|'manual'|'conflict_resolution'} source
 * @property {number} createdAt
 */

/**
 * @typedef {Object} Conflict
 * @property {string} id
 * @property {string} fieldA
 * @property {string} fieldB
 * @property {string} description
 * @property {'low'|'medium'|'high'} severity
 * @property {'open'|'pending_fix'|'resolved'|'ignored'|'snoozed'} status
 * @property {string|null} suggestion
 * @property {number} detectedAt
 */

/**
 * @typedef {Object} SessionMemory
 * @property {MemoryEntry[]} globalRules   - Persist across all sessions
 * @property {MemoryEntry[]} sessionRules  - This session only
 * @property {MemoryEntry[]} learnings     - AI observations
 */

/**
 * @typedef {Object} MemoryEntry
 * @property {string} id
 * @property {string} content
 * @property {number} addedAt
 * @property {'user'|'ai'} source
 */

/**
 * @typedef {Object} SessionState
 * @property {number} version          - Schema version for migration
 * @property {string} characterAvatar  - ST character avatar filename (unique key)
 * @property {string} characterName    - Display name
 * @property {'studio'|'janitor'|'html'|'imageprompt'} mode
 * @property {'ideate'|'build'|'lore'|'audit'} phase
 * @property {'prose'|'plist'} cardFormat
 * @property {Message[]} messages
 * @property {PillarState[]} pillarStates
 * @property {StagedDraft[]} stagedDrafts
 * @property {Conflict[]} conflicts
 * @property {Object[]} loreCategories
 * @property {Object<string, string>} fieldHashes  - { fieldName: hash }
 * @property {Object<string, string>} fieldFormats - { fieldName: 'prose'|'plist' }
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {string} autoSummary      - Auto-generated context summary
 * @property {string|null} lorePlan    - Markdown lore plan written by AI in Lore phase
 */

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Generate a short unique ID.
 * @param {string} [prefix='']
 * @returns {string}
 */
export function generateId(prefix = '') {
    const rand = Math.random().toString(36).substring(2, 9);
    const ts = Date.now().toString(36);
    return prefix ? `${prefix}_${ts}${rand}` : `${ts}${rand}`;
}

/**
 * Simple string hash (djb2). Used for manual edit detection.
 * @param {string} str
 * @returns {string}
 */
export function hashString(str) {
    if (!str) return '0';
    let hash = 5381;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
    }
    return hash.toString(36);
}

/**
 * Create a default empty session for a character.
 * @param {string} avatar - Character avatar filename
 * @param {string} [name=''] - Character display name
 * @returns {SessionState}
 */
function createDefaultSession(avatar, name = '') {
    const isPersona = isPersonaKey(avatar);
    return {
        version: CURRENT_VERSION,
        sessionType: isPersona ? 'persona' : 'character', // 'character' | 'persona'
        characterAvatar: avatar,
        characterName: name,
        // Persona mode only: the persona being designed (applied drafts land here)
        personaFields: isPersona ? { name: '', description: '', title: '' } : undefined,
        savedPersonaAvatar: null,    // Persona mode: avatar id of the ST persona this was saved as
        mode: 'studio',
        phase: 'ideate',
        cardFormat: 'prose',
        cardType: null,              // Identified card type: 'A'|'B'|'C'|'D'|'E' or null
        cardTypeDescription: null,   // Human-readable card type description
        targetPlatform: 'sillyTavern', // 'sillyTavern' or 'janitorai'
        platformNote: null,          // Optional notes about platform-specific constraints
        conceptBrief: null,          // Markdown brief written by AI during ideation
        briefAnnotation: '',         // User annotations added to the brief
        lorePlan: null,              // Markdown lore plan written by AI in Lore phase
        personalityMatrix: null,     // { introvert, logical, chaotic, aggressive, serious, secretive }
        messages: [],
        pillarStates: [],
        stagedDrafts: [],
        conflicts: [],
        loreCategories: [],
        fieldHashes: {},
        fieldFormats: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
        autoSummary: '',
        autoSummaryCount: 0,       // Tracks how many messages were in last summary
        falsePositives: [],         // Ignored/marked false-positive conflicts
        lorebookName: null,          // Name of the selected external lorebook (persists per character)
        scratchpad: '',               // User's private freeform notes (never sent to AI)
        loreDrafts: [],             // Staged lore entry drafts pending user apply
        cardDrafts: {},             // Staged card field drafts: { fieldKey: StagedDraft }
        modeHistories: {            // Per-mode isolated chat histories
            studio: [],
            janitor: [],
            html: [],
            imageprompt: [],
            fictionlab: [],
        },
    };
}

/**
 * Migrate a loaded session to the current schema version.
 * Each version bump gets a migration step.
 * @param {Object} data - Raw session data from storage
 * @returns {SessionState}
 */
function migrateSession(data) {
    if (!data || typeof data !== 'object') {
        console.warn('[CCS] Invalid session data, returning null');
        return null;
    }

    let session = { ...data };

    // Version 0 → 1: Initial migration (add missing fields)
    if (!session.version || session.version < 1) {
        session.version = 1;
        session.fieldFormats = session.fieldFormats || {};
        session.autoSummary = session.autoSummary || '';
        session.autoSummaryCount = session.autoSummaryCount || 0;
        session.conflicts = session.conflicts || [];
        session.falsePositives = session.falsePositives || [];
        session.loreCategories = session.loreCategories || [];
        session.fieldHashes = session.fieldHashes || {};
        session.loreDrafts = session.loreDrafts || [];
        session.cardDrafts = session.cardDrafts || {};
        console.log('[CCS] Migrated session to v1:', session.characterAvatar);
    }

    // Version 1 → 2: Add per-mode chat histories
    if (session.version < 2) {
        session.modeHistories = session.modeHistories || {
            studio: [],
            janitor: [],
            html: [],
            imageprompt: [],
            fictionlab: [],
        };
        // Existing messages belong to whatever mode is active (almost always studio)
        if (session.messages?.length > 0 && session.modeHistories.studio.length === 0) {
            session.modeHistories.studio = [...session.messages];
        }
        session.version = 2;
        console.log('[CCS] Migrated session to v2 (mode histories):', session.characterAvatar);
    }

    // Version 2 → 3: Add external lorebook selection and scratchpad
    if (session.version < 3) {
        session.lorebookName = session.lorebookName ?? null;
        session.scratchpad = session.scratchpad ?? '';
        session.version = 3;
        console.log('[CCS] Migrated session to v3 (lorebookName, scratchpad):', session.characterAvatar);
    }

    // Version 3 → 4: Add card type and platform tracking
    if (session.version < 4) {
        session.cardType = session.cardType ?? null;
        session.cardTypeDescription = session.cardTypeDescription ?? null;
        session.targetPlatform = session.targetPlatform ?? 'sillyTavern';
        session.platformNote = session.platformNote ?? null;
        session.version = 4;
        console.log('[CCS] Migrated session to v4 (cardType, targetPlatform):', session.characterAvatar);
    }

    // Version 4 → 5: Add concept brief and personality matrix
    if (session.version < 5) {
        session.conceptBrief = session.conceptBrief ?? null;
        session.briefAnnotation = session.briefAnnotation ?? '';
        session.personalityMatrix = session.personalityMatrix ?? null;
        session.version = 5;
        console.log('[CCS] Migrated session to v5 (conceptBrief, personalityMatrix):', session.characterAvatar);
    }

    // Not a schema bump: older sessions are all character sessions.
    if (!session.sessionType) {
        session.sessionType = isPersonaKey(session.characterAvatar) ? 'persona' : 'character';
    }
    if (session.sessionType === 'persona' && !session.personaFields) {
        session.personaFields = { name: '', description: '', title: '' };
    }

    return session;
}

// ─── Storage Key Helpers ────────────────────────────────────────────────────

export function sessionKey(avatar) {
    if (isPersonaKey(avatar)) return `${PERSONA_KEY_PREFIX}${avatar.slice(PERSONA_ID_PREFIX.length)}`;
    return `${KEY_PREFIX}${avatar}`;
}

function memoryKey(avatar) {
    return avatar ? `${MEMORY_PREFIX}${avatar}` : MEMORY_GLOBAL_KEY;
}

// ─── Initialization ─────────────────────────────────────────────────────────

/**
 * Initialize the session manager. Must be called once at extension startup.
 * Creates the localforage instance.
 */
export function initSessionManager() {
    if (store) {
        console.warn('[CCS] Session manager already initialized');
        return;
    }

    // window.localforage is a legacy shim; SillyTavern.libs is the supported export.
    const lf = window.localforage ?? SillyTavern?.libs?.localforage;
    if (!lf) {
        console.error('[CCS] localforage not available — session persistence disabled');
        return;
    }

    store = lf.createInstance({
        name: STORE_NAME,
        storeName: 'sessions',
        description: 'CharCardStudio session data',
    });

    console.log('[CCS] Session manager initialized');
}

// ─── Session CRUD ───────────────────────────────────────────────────────────

/**
 * Get the current active session.
 * @returns {SessionState|null}
 */
export function getSession() {
    return currentSession;
}

/**
 * Shallow-merge a patch into the current session and save.
 * @param {object} patch - Key/value pairs to merge into session
 * @returns {Promise<void>}
 */
export async function updateSession(patch) {
    if (!currentSession) return;
    Object.assign(currentSession, patch);
    currentSession.updatedAt = Date.now();
    saveSession();
    notifyListeners();
}

/**
 * Load a session for a character. Creates a new one if none exists.
 * Sets it as the current active session.
 *
 * @param {string} avatar - Character avatar filename
 * @param {string} [name=''] - Character display name (used for new sessions)
 * @returns {Promise<SessionState>}
 */
export async function loadSession(avatar, name = '') {
    if (!store) {
        console.warn('[CCS] Store not initialized, using in-memory session');
        currentSession = createDefaultSession(avatar, name);
        notifyListeners();
        return currentSession;
    }

    if (!avatar) {
        console.error('[CCS] Cannot load session: no avatar provided');
        return null;
    }

    try {
        const key = sessionKey(avatar);
        const data = await store.getItem(key);

        if (data) {
            currentSession = migrateSession(data);
            // Update name in case it changed
            if (name && currentSession.characterName !== name) {
                currentSession.characterName = name;
            }
            console.log(`[CCS] Loaded session for "${currentSession.characterName}" (${avatar})`);
        } else {
            currentSession = createDefaultSession(avatar, name);
            console.log(`[CCS] Created new session for "${name}" (${avatar})`);
        }

        // Ensure pillar states are initialized and synced with card
        try {
            const { ensurePillars, syncPillarsWithCard } = await getPillarFns();
            ensurePillars(currentSession);
            syncPillarsWithCard();
        } catch (e) {
            console.warn('[CCS] Pillar init deferred:', e.message);
        }

        notifyListeners();
        return currentSession;
    } catch (err) {
        console.error('[CCS] Failed to load session:', err);
        currentSession = createDefaultSession(avatar, name);
        notifyListeners();
        return currentSession;
    }
}

/**
 * Save the current session to localforage.
 * Debounced by default (3s). Pass force=true to save immediately.
 *
 * @param {boolean} [force=false] - Skip debounce and save immediately
 * @returns {Promise<void>|void}
 */
export function saveSession(force = false) {
    if (!currentSession) return;

    currentSession.updatedAt = Date.now();

    if (force) {
        // Cancel any pending debounced save
        if (saveTimerId) {
            clearTimeout(saveTimerId);
            saveTimerId = null;
        }
        return _saveNow();
    }

    // Debounced save
    if (saveTimerId) {
        clearTimeout(saveTimerId);
    }
    saveTimerId = setTimeout(() => {
        saveTimerId = null;
        _saveNow();
    }, SAVE_DEBOUNCE_MS);
}

// Bug 12: cap stored messages to avoid unbounded session growth.
// modeHistories duplicates messages[] per mode — cap those too.
const MAX_STORED_MESSAGES = 200;
const MAX_MODE_HISTORY = 100;

/**
 * Internal: persist current session to localforage immediately.
 * @returns {Promise<void>}
 */
async function _saveNow() {
    if (!store || !currentSession) return;

    try {
        const key = sessionKey(currentSession.characterAvatar);

        // Bug 12: trim messages and modeHistories before cloning to prevent
        // unbounded JSON size growth (blocks main thread on every save).
        const toSave = JSON.parse(JSON.stringify({
            ...currentSession,
            // Keep only the most recent N messages in the active window
            messages: currentSession.messages.length > MAX_STORED_MESSAGES
                ? currentSession.messages.slice(-MAX_STORED_MESSAGES)
                : currentSession.messages,
            // Cap each mode's history independently
            modeHistories: currentSession.modeHistories
                ? Object.fromEntries(
                    Object.entries(currentSession.modeHistories).map(([mode, msgs]) => [
                        mode,
                        Array.isArray(msgs) && msgs.length > MAX_MODE_HISTORY
                            ? msgs.slice(-MAX_MODE_HISTORY)
                            : msgs,
                    ])
                )
                : currentSession.modeHistories,
        }));

        await store.setItem(key, toSave);
        // console.debug('[CCS] Session saved:', key);
    } catch (err) {
        console.error('[CCS] Failed to save session:', err);
    }
}

/**
 * Delete a session from storage.
 * If it's the current session, clears it.
 *
 * @param {string} avatar
 * @returns {Promise<void>}
 */
export async function deleteSession(avatar) {
    if (!store) return;

    try {
        await store.removeItem(sessionKey(avatar));
        if (currentSession?.characterAvatar === avatar) {
            currentSession = null;
            notifyListeners();
        }
        console.log(`[CCS] Deleted session: ${avatar}`);
    } catch (err) {
        console.error('[CCS] Failed to delete session:', err);
    }
}

/**
 * Merge a patch into a stored session by avatar/id. If it is the current
 * session, the in-memory copy is updated instead (and saved as usual).
 * Used when an async action finishes after the user switched sessions.
 * @param {string} avatar
 * @param {object} patch
 * @returns {Promise<boolean>}
 */
export async function patchStoredSession(avatar, patch) {
    if (!avatar) return false;
    if (currentSession?.characterAvatar === avatar) {
        await updateSession(patch);
        return true;
    }
    if (!store) return false;
    try {
        const key = sessionKey(avatar);
        const data = await store.getItem(key);
        if (!data || typeof data !== 'object') return false;
        await store.setItem(key, { ...data, ...patch, updatedAt: Date.now() });
        return true;
    } catch (err) {
        console.error('[CCS] Failed to patch stored session:', err);
        return false;
    }
}

/**
 * Drop the current session reference WITHOUT saving it (cancels any pending
 * debounced save). Used when the session is about to be deleted.
 */
export function discardCurrentSession() {
    if (saveTimerId) {
        clearTimeout(saveTimerId);
        saveTimerId = null;
    }
    currentSession = null;
    notifyListeners();
}

/**
 * Delete a stored session AND its per-session memory (e.g. an abandoned
 * persona draft). Does not touch the current session reference unless it
 * is the one being deleted.
 * @param {string} avatar
 */
export async function deleteSessionAndMemory(avatar) {
    if (!store || !avatar) return;
    try {
        await store.removeItem(sessionKey(avatar));
        await store.removeItem(memoryKey(avatar));
        if (currentSession?.characterAvatar === avatar) {
            currentSession = null;
            notifyListeners();
        }
    } catch (err) {
        console.error('[CCS] Failed to delete session data:', err);
    }
}

/**
 * List all stored sessions (avatar + name + updatedAt).
 * Useful for session management UI.
 *
 * @returns {Promise<Array<{avatar: string, name: string, updatedAt: number}>>}
 */
export async function listSessions() {
    if (!store) return [];

    try {
        const keys = await store.keys();
        const sessions = [];

        for (const key of keys) {
            if (!key.startsWith(KEY_PREFIX)) continue;

            const data = await store.getItem(key);
            if (data && typeof data === 'object') {
                sessions.push({
                    avatar: data.characterAvatar || key.replace(KEY_PREFIX, ''),
                    name: data.characterName || 'Unknown',
                    updatedAt: data.updatedAt || 0,
                    mode: data.mode || 'studio',
                    phase: data.phase || 'ideate',
                });
            }
        }

        // Sort by most recently updated
        sessions.sort((a, b) => b.updatedAt - a.updatedAt);
        return sessions;
    } catch (err) {
        console.error('[CCS] Failed to list sessions:', err);
        return [];
    }
}

/**
 * Clear the current session reference (does NOT delete from storage).
 * Used when closing the studio or switching characters.
 */
export function clearCurrentSession() {
    // Flush any pending save first
    if (saveTimerId && currentSession) {
        clearTimeout(saveTimerId);
        saveTimerId = null;
        _saveNow();
    }
    currentSession = null;
    notifyListeners();
}

// ─── Session Memory ─────────────────────────────────────────────────────────

/**
 * Load session memory (global or per-character).
 * @param {string} [avatar] - If provided, loads per-character memory. Otherwise global.
 * @returns {Promise<SessionMemory>}
 */
export async function loadMemory(avatar) {
    if (!store) return createDefaultMemory();

    try {
        const key = memoryKey(avatar);
        const data = await store.getItem(key);
        if (data && typeof data === 'object') {
            return {
                globalRules: data.globalRules || [],
                sessionRules: data.sessionRules || [],
                learnings: data.learnings || [],
            };
        }
    } catch (err) {
        console.error('[CCS] Failed to load memory:', err);
    }

    return createDefaultMemory();
}

/**
 * Save session memory.
 * @param {SessionMemory} memory
 * @param {string} [avatar] - If provided, saves as per-character memory. Otherwise global.
 * @returns {Promise<void>}
 */
export async function saveMemory(memory, avatar) {
    if (!store) return;

    try {
        const key = memoryKey(avatar);
        await store.setItem(key, JSON.parse(JSON.stringify(memory)));
    } catch (err) {
        console.error('[CCS] Failed to save memory:', err);
    }
}

function createDefaultMemory() {
    return {
        globalRules: [],
        sessionRules: [],
        learnings: [],
    };
}

// ─── Session Mutation Helpers ───────────────────────────────────────────────

/**
 * Add a message to the current session.
 * @param {Message} message
 */
export function addMessage(message) {
    if (!currentSession) return;
    if (!message.id) message.id = generateId('msg');
    if (!message.timestamp) message.timestamp = Date.now();
    currentSession.messages.push(message);
    saveSession();
    notifyListeners();
}

/**
 * Remove a message from the current session by ID.
 * @param {string} messageId
 * @returns {boolean} Whether the message was found and removed
 */
export function removeMessage(messageId) {
    if (!currentSession) return false;
    const idx = currentSession.messages.findIndex(m => m.id === messageId);
    if (idx === -1) return false;
    currentSession.messages.splice(idx, 1);
    saveSession();
    notifyListeners();
    return true;
}

/**
 * Update a message in the current session.
 * @param {string} messageId
 * @param {Partial<Message>} updates
 * @returns {boolean}
 */
export function updateMessage(messageId, updates) {
    if (!currentSession) return false;
    const msg = currentSession.messages.find(m => m.id === messageId);
    if (!msg) return false;
    Object.assign(msg, updates);
    saveSession();
    notifyListeners();
    return true;
}

/**
 * Add a staged draft to the current session.
 * @param {StagedDraft} draft
 */
export function addStagedDraft(draft) {
    if (!currentSession) return;
    if (!draft.id) draft.id = generateId('draft');
    if (!draft.createdAt) draft.createdAt = Date.now();
    currentSession.stagedDrafts.push(draft);
    saveSession();
    notifyListeners();
}

/**
 * Get a staged draft by ID.
 * @param {string} draftId
 * @returns {StagedDraft|undefined}
 */
export function getStagedDraft(draftId) {
    return currentSession?.stagedDrafts.find(d => d.id === draftId);
}

/**
 * Get the active staged draft for a field (if any).
 * @param {string} field
 * @returns {StagedDraft|undefined}
 */
export function getStagedDraftForField(field) {
    return currentSession?.stagedDrafts.find(
        d => d.field === field && d.status === 'pending'
    );
}

/**
 * Update session mode.
 * @param {'studio'|'janitor'|'html'|'imageprompt'|'fictionlab'} mode
 */
export function setMode(mode) {
    if (!currentSession) return;
    currentSession.mode = mode;
    saveSession();
    notifyListeners();
}

/**
 * Swap chat histories when switching modes.
 * Saves the current messages[] into modeHistories[oldMode],
 * then loads modeHistories[newMode] into messages[].
 *
 * @param {string} oldMode - The mode being switched away from
 * @param {string} newMode - The mode being switched to
 */
export function swapModeHistory(oldMode, newMode) {
    if (!currentSession) return;

    // Ensure modeHistories object exists
    if (!currentSession.modeHistories) {
        currentSession.modeHistories = {
            studio: [], janitor: [], html: [], imageprompt: [], fictionlab: [],
        };
    }

    // Save current messages to old mode's history
    if (oldMode && currentSession.messages?.length > 0) {
        currentSession.modeHistories[oldMode] = [...currentSession.messages];
    }

    // Load new mode's history into messages
    currentSession.messages = [...(currentSession.modeHistories[newMode] || [])];

    // Update mode
    currentSession.mode = newMode;
    saveSession();
    notifyListeners();
    console.log(`[CCS] Mode history swapped: ${oldMode} → ${newMode} (${currentSession.messages.length} messages loaded)`);
}

/**
 * Update session phase.
 * @param {'ideate'|'build'|'lore'} phase
 */
export function setPhase(phase) {
    if (!currentSession) return;
    currentSession.phase = phase;
    saveSession();
    notifyListeners();
}

/**
 * Update card format.
 * @param {'prose'|'plist'} format
 */
export function setCardFormat(format) {
    if (!currentSession) return;
    currentSession.cardFormat = format;
    saveSession();
    notifyListeners();
}

/**
 * Update a field hash (for manual edit detection).
 * @param {string} field
 * @param {string} content
 */
export function updateFieldHash(field, content) {
    if (!currentSession) return;
    currentSession.fieldHashes[field] = hashString(content);
}

// ─── Change Listeners ───────────────────────────────────────────────────────

/**
 * Register a callback that fires whenever the session changes.
 * Returns an unsubscribe function.
 *
 * @param {(session: SessionState|null) => void} callback
 * @returns {() => void} Unsubscribe function
 */
export function onSessionChange(callback) {
    changeListeners.add(callback);
    return () => changeListeners.delete(callback);
}

/**
 * Notify all registered listeners of a session change.
 */
function notifyListeners() {
    for (const cb of changeListeners) {
        try {
            cb(currentSession);
        } catch (err) {
            console.error('[CCS] Session change listener error:', err);
        }
    }
}

// ─── Clear Session ──────────────────────────────────────────────────────────

/**
 * Reset the current session's data (messages, drafts, pillars) while keeping
 * character identity. Useful for "start over" functionality.
 */
export function resetCurrentSession() {
    if (!currentSession) return;

    currentSession.messages = [];
    currentSession.cardDrafts = {};
    currentSession.loreDrafts = [];
    currentSession.pillarStates = [];
    currentSession.modeHistories = {
        studio: [], janitor: [], html: [], imageprompt: [], fictionlab: [],
    };
    currentSession.phase = 'ideate';
    currentSession.mode = 'studio';
    currentSession.fieldHashes = {};
    currentSession.falsePositives = [];
    if (isPersonaSession(currentSession)) {
        currentSession.personaFields = { name: '', description: '', title: '' };
        currentSession.savedPersonaAvatar = null;
    }

    saveSession();

    // Clear character-specific memory from IndexedDB
    if (store && currentSession.characterAvatar) {
        store.removeItem(memoryKey(currentSession.characterAvatar)).catch(err => {
            console.error('[CCS] Failed to clear character memory during session reset:', err);
        });
    }

    notifyListeners();
    console.log('[CCS] Current session reset (data cleared, identity preserved)');
}

// ─── Cleanup ────────────────────────────────────────────────────────────────

/**
 * Flush any pending saves and clean up.
 * Call on extension unload or page unload.
 */
export function destroySessionManager() {
    if (saveTimerId) {
        clearTimeout(saveTimerId);
        saveTimerId = null;
    }
    // Final save
    if (currentSession && store) {
        _saveNow();
    }
    currentSession = null;
    changeListeners.clear();
    console.log('[CCS] Session manager destroyed');
}
