/**
 * Character Card Studio — core/persona.js
 *
 * Persona mode: design a user persona (the character the USER plays) and save
 * it into SillyTavern's Persona Management.
 *
 * Persona sessions are not tied to any ST character. They are keyed by a
 * synthetic id (see PERSONA_ID_PREFIX in session.js) and the active one is
 * remembered in localStorage, so opening the Studio with no character
 * selected still works.
 *
 * Saving uses SillyTavern's own persona functions where available
 * (/scripts/personas.js: initPersona, getUserAvatars, setUserAvatar,
 * setPersonaDescription) and the /api/avatars/upload endpoint for the image,
 * the same way ST's "Create persona" button and /persona-create do it.
 */

import { getSession, updateSession, isPersonaSession, isPersonaKey, newPersonaSessionId, patchStoredSession } from './session.js';
import { getCtx } from './st-context.js';

// ─── Persona fields ──────────────────────────────────────────────────────────

/** Draft field name (ccs_write_field) → key in session.personaFields */
export const PERSONA_FIELD_KEYS = {
    persona_name: 'name',
    persona_description: 'description',
    persona_title: 'title',
};

export const PERSONA_FIELD_LABELS = {
    persona_name: 'Persona Name',
    persona_description: 'Persona Description',
    persona_title: 'Title',
};

export function isPersonaField(field) {
    return Object.prototype.hasOwnProperty.call(PERSONA_FIELD_KEYS, field);
}

/** @returns {{name: string, description: string, title: string}} */
export function getPersonaFields(session = getSession()) {
    const f = session?.personaFields || {};
    return { name: f.name || '', description: f.description || '', title: f.title || '' };
}

/**
 * Set one persona field on the current persona session.
 * @param {string} field - persona_name | persona_description | persona_title
 * @param {string} value
 */
export async function setPersonaField(field, value) {
    const session = getSession();
    if (!isPersonaSession(session)) return false;
    const key = PERSONA_FIELD_KEYS[field];
    if (!key) return false;
    const personaFields = { ...getPersonaFields(session), [key]: String(value ?? '') };
    const patch = { personaFields };
    if (key === 'name') patch.characterName = personaFields.name;
    await updateSession(patch);
    return true;
}

// ─── Session kind (Character vs Persona) ─────────────────────────────────────

const KIND_STORAGE_KEY = 'ccs_session_kind';
const ACTIVE_PERSONA_STORAGE_KEY = 'ccs_active_persona_session';

/** @returns {'character'|'persona'} */
export function getSessionKind() {
    try {
        return localStorage.getItem(KIND_STORAGE_KEY) === 'persona' ? 'persona' : 'character';
    } catch (_) {
        return 'character';
    }
}

/** @param {'character'|'persona'} kind */
export function setSessionKind(kind) {
    try { localStorage.setItem(KIND_STORAGE_KEY, kind === 'persona' ? 'persona' : 'character'); } catch (_) { /* ignore */ }
}

/**
 * Make an existing persona session id the active one (e.g. after an import).
 * @param {string} id
 */
export function setActivePersonaSessionId(id) {
    if (!isPersonaKey(id)) return;
    try { localStorage.setItem(ACTIVE_PERSONA_STORAGE_KEY, id); } catch (_) { /* ignore */ }
}

/**
 * Get the id of the active persona session, creating one if none exists.
 * @param {boolean} [forceNew=false] - Start a brand-new persona draft
 * @returns {string}
 */
export function getActivePersonaSessionId(forceNew = false) {
    let id = null;
    try { id = localStorage.getItem(ACTIVE_PERSONA_STORAGE_KEY); } catch (_) { /* ignore */ }
    if (forceNew || !isPersonaKey(id)) {
        id = newPersonaSessionId();
        try { localStorage.setItem(ACTIVE_PERSONA_STORAGE_KEY, id); } catch (_) { /* ignore */ }
    }
    return id;
}

// ─── SillyTavern persona helpers ─────────────────────────────────────────────

let _personasModule;

/** Dynamic import of ST's personas module (same instance ST itself uses). */
async function _getPersonasModule() {
    if (_personasModule !== undefined) return _personasModule;
    try {
        _personasModule = await import('/scripts/personas.js');
    } catch (err) {
        console.warn('[CCS] Could not import /scripts/personas.js, using fallback:', err?.message);
        _personasModule = null;
    }
    return _personasModule;
}

function _powerUser() {
    return getCtx()?.powerUserSettings || null;
}

/**
 * List existing ST personas.
 * @returns {Array<{avatarId: string, name: string, title: string}>}
 */
export function listExistingPersonas() {
    const pu = _powerUser();
    if (!pu?.personas) return [];
    return Object.entries(pu.personas).map(([avatarId, name]) => ({
        avatarId,
        name: String(name ?? ''),
        title: pu.persona_descriptions?.[avatarId]?.title || '',
    }));
}

/** Same id scheme ST uses for new personas (Date + ASCII name). */
function _makeAvatarId(name) {
    const pu = _powerUser();
    let id;
    do {
        id = `${Date.now()}-${String(name).replace(/[^a-zA-Z0-9]/g, '')}.png`;
    } while (pu?.personas && Object.prototype.hasOwnProperty.call(pu.personas, id));
    return id;
}

/**
 * Upload an avatar image under a fixed file name.
 * @param {string} avatarId
 * @param {File|Blob|null} imageFile - User-picked image; null = ST's default user avatar
 */
async function _uploadAvatar(avatarId, imageFile) {
    const ctx = getCtx();
    let file = imageFile;
    if (!file) {
        const res = await fetch('/img/user-default.png');
        if (!res.ok) throw new Error('Default avatar image not found');
        file = new File([await res.blob()], 'avatar.png', { type: 'image/png' });
    } else {
        // ST converts formats Jimp cannot read (e.g. webp) before upload.
        try {
            const utils = await import('/scripts/utils.js');
            if (typeof utils.ensureImageFormatSupported === 'function') {
                file = await utils.ensureImageFormatSupported(file);
            }
        } catch (_) { /* best effort */ }
    }

    const formData = new FormData();
    formData.append('avatar', file);
    formData.append('overwrite_name', avatarId);

    const headers = ctx?.getRequestHeaders?.({ omitContentType: true }) || {};
    // getRequestHeaders on some versions ignores omitContentType — never send a JSON content type with FormData.
    delete headers['Content-Type'];
    delete headers['content-type'];

    const resp = await fetch('/api/avatars/upload', {
        method: 'POST',
        headers,
        cache: 'no-cache',
        body: formData,
    });
    if (!resp.ok) {
        throw new Error(`Avatar upload failed (${resp.status}): ${await resp.text().catch(() => '')}`);
    }
    const data = await resp.json().catch(() => ({}));
    return data?.path || avatarId;
}

/**
 * Ask the user how to proceed when a save could collide with an existing persona.
 * @returns {Promise<'update'|'new'|'cancel'>}
 */
async function _askCollision(message, { allowUpdate }) {
    const ctx = getCtx();
    if (ctx?.callGenericPopup && ctx?.POPUP_TYPE) {
        const opts = allowUpdate
            ? { okButton: 'Update it', cancelButton: 'Cancel', customButtons: [{ text: 'Create a new persona', result: 2 }] }
            : { okButton: 'Create anyway', cancelButton: 'Cancel' };
        const result = await ctx.callGenericPopup(message, ctx.POPUP_TYPE.CONFIRM, '', opts);
        if (result === 2) return 'new';
        if (result === 1 || result === true) return allowUpdate ? 'update' : 'new';
        return 'cancel';
    }
    // Fallback for very old ST builds
    // eslint-disable-next-line no-alert
    if (allowUpdate) return window.confirm(`${message}\n\nOK = update it, Cancel = abort`) ? 'update' : 'cancel';
    // eslint-disable-next-line no-alert
    return window.confirm(message) ? 'new' : 'cancel';
}

function _escape(str) {
    const span = document.createElement('span');
    span.textContent = String(str ?? '');
    return span.innerHTML;
}

/**
 * Save the current persona session as a SillyTavern persona.
 *
 * Never overwrites silently: if this draft was already saved, or another
 * persona has the same name, the user is asked first. The avatar file name is
 * always new, so no existing image is ever replaced.
 *
 * @param {object} [opts]
 * @param {File|null} [opts.imageFile=null] - Avatar image; null = ST default avatar
 * @param {boolean} [opts.switchTo=false] - Select the persona after saving
 * @returns {Promise<{success: boolean, avatarId?: string, updated?: boolean, cancelled?: boolean, error?: string}>}
 */
let _saveInProgress = false;

/** True while Save as Persona runs (the UI blocks session switching). */
export function isPersonaSaveInProgress() {
    return _saveInProgress;
}

export async function savePersonaToST(opts = {}) {
    if (_saveInProgress) return { success: false, error: 'A save is already in progress.' };
    _saveInProgress = true;
    try {
        return await _savePersonaToST(opts);
    } finally {
        _saveInProgress = false;
    }
}

async function _savePersonaToST({ imageFile = null, switchTo = false } = {}) {
    const session = getSession();
    if (!isPersonaSession(session)) return { success: false, error: 'No persona session is active.' };
    // Capture the session identity now: the result must be recorded on THIS
    // draft even if the user switches sessions while popups/uploads run.
    const sessionId = session.characterAvatar;

    const ctx = getCtx();
    const pu = _powerUser();
    if (!ctx || !pu) return { success: false, error: 'SillyTavern context not available.' };
    if (!pu.personas) pu.personas = {};
    if (!pu.persona_descriptions) pu.persona_descriptions = {};

    const { name, description, title } = getPersonaFields(session);
    const trimmedName = name.trim();
    if (!trimmedName) return { success: false, error: 'Give the persona a name first.' };

    const mod = await _getPersonasModule();

    // ── Collision checks ────────────────────────────────────────────────
    let targetId = null; // set when updating an existing persona
    const prevId = session.savedPersonaAvatar;
    if (prevId && Object.prototype.hasOwnProperty.call(pu.personas, prevId)) {
        const choice = await _askCollision(
            `This draft was already saved as the persona <b>${_escape(pu.personas[prevId])}</b>.<br>Update that persona with the current name and description, or create a new one?`,
            { allowUpdate: true },
        );
        if (choice === 'cancel') return { success: false, cancelled: true };
        if (choice === 'update') targetId = prevId;
    }

    if (!targetId) {
        const sameName = listExistingPersonas().filter(p => p.name.trim().toLowerCase() === trimmedName.toLowerCase());
        if (sameName.length) {
            const choice = await _askCollision(
                `A persona named <b>${_escape(trimmedName)}</b> already exists.<br>Create another persona with the same name? The existing one is not changed.`,
                { allowUpdate: false },
            );
            if (choice === 'cancel') return { success: false, cancelled: true };
        }
    }

    try {
        if (targetId) {
            // ── Update the persona this draft created earlier ───────────────
            // Upload first: if it fails, nothing has been changed yet.
            if (imageFile) await _uploadAvatar(targetId, imageFile);

            pu.personas[targetId] = trimmedName;
            const descriptor = pu.persona_descriptions[targetId] || (pu.persona_descriptions[targetId] = {});
            descriptor.description = description;
            descriptor.title = title;

            // Keep the live prompt and user name in sync if this persona is the active one
            if (mod?.user_avatar === targetId) {
                pu.persona_description = description;
                try { mod.setPersonaDescription?.(); } catch (_) { /* UI-only */ }
                try {
                    // setUserName is exported by /script.js (not on getContext in 1.19.1)
                    const main = await import('/script.js');
                    if (typeof main.setUserName === 'function') {
                        main.setUserName(trimmedName, { toastPersonaNameChange: false });
                    } else if (typeof ctx.setUserName === 'function') {
                        ctx.setUserName(trimmedName);
                    }
                } catch (e) {
                    console.warn('[CCS] Could not update the user name:', e);
                }
            }
        } else {
            // ── Create a new persona ────────────────────────────────────────
            targetId = _makeAvatarId(trimmedName);
            // Upload first so a failed upload never leaves a persona without an image
            const uploadedId = await _uploadAvatar(targetId, imageFile);
            if (uploadedId && uploadedId !== targetId) targetId = uploadedId;

            if (typeof mod?.initPersona === 'function') {
                await mod.initPersona(targetId, trimmedName, description, title);
            } else {
                // Fallback: same shape initPersona writes in ST 1.19
                pu.personas[targetId] = trimmedName;
                pu.persona_descriptions[targetId] = {
                    description,
                    position: 0, // persona_description_positions.IN_PROMPT
                    depth: 2,
                    role: 0,
                    lorebook: '',
                    title,
                };
            }
        }

        ctx.saveSettingsDebounced?.();

        // Refresh ST's Persona Management list
        try { await mod?.getUserAvatars?.(true, targetId); } catch (e) { console.warn('[CCS] getUserAvatars failed:', e); }

        if (switchTo) {
            try {
                if (typeof mod?.setUserAvatar === 'function') {
                    await mod.setUserAvatar(targetId);
                } else {
                    console.warn('[CCS] setUserAvatar not available; persona not selected.');
                }
            } catch (e) {
                console.warn('[CCS] Could not switch persona:', e);
            }
        }

        const updated = targetId === prevId;
        await patchStoredSession(sessionId, { savedPersonaAvatar: targetId });
        return { success: true, avatarId: targetId, updated };
    } catch (err) {
        console.error('[CCS] Save as persona failed:', err);
        return { success: false, error: err.message };
    }
}
