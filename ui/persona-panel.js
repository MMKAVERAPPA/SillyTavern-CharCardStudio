/**
 * Character Card Studio — ui/persona-panel.js
 *
 * Right-panel "Persona" tab for Persona mode: the persona fields (filled by
 * applied drafts, editable by hand), the optional world book used as
 * interview context, the avatar picker, and the "Save as Persona" action.
 *
 * Styling uses SillyTavern's own classes (text_pole, menu_button) and theme
 * variables so it follows the user's theme.
 */

import { getSession, updateSession, isPersonaSession } from '../core/session.js';
import { getPersonaFields, setPersonaField, savePersonaToST, listExistingPersonas } from '../core/persona.js';
import { listWorldInfoBooks } from '../core/lorebook.js';
import { countTokensSync } from '../core/token-utils.js';
import { showToast } from './toast.js';

/** Image picked for the avatar (not persisted; cleared on new draft). */
let _pickedImage = null;
let _pickedImageUrl = null;
let _saving = false;

function _esc(str) {
    const span = document.createElement('span');
    span.textContent = String(str ?? '');
    return span.innerHTML;
}

function _clearPickedImage() {
    if (_pickedImageUrl) URL.revokeObjectURL(_pickedImageUrl);
    _pickedImage = null;
    _pickedImageUrl = null;
}

/** Reset per-draft UI state (call when a new persona draft starts). */
export function resetPersonaPanelState() {
    _clearPickedImage();
}

/**
 * Render (or refresh) the persona panel.
 * @param {HTMLElement} container - #ccs_card_fields
 * @param {HTMLElement|null} tokensEl - header badge
 * @param {{ onNewDraft?: () => void }} [handlers]
 */
export function renderPersonaPanel(container, tokensEl, handlers = {}) {
    const session = getSession();
    if (!container || !isPersonaSession(session)) return;

    const pf = getPersonaFields(session);
    const tokens = countTokensSync(pf.description);
    if (tokensEl) tokensEl.textContent = `${tokens}t`;

    // Already rendered: sync values without destroying focus / typing state.
    const existing = container.querySelector('.ccs-persona-panel');
    if (existing && existing.dataset.sessionId === session.characterAvatar) {
        _syncValues(existing, session);
        return;
    }

    container.innerHTML = `
    <div class="ccs-persona-panel" data-session-id="${_esc(session.characterAvatar)}">
        <p class="ccs-persona-hint">
            <i class="fa-solid fa-circle-info"></i>
            Drafts you <b>Apply</b> in the chat land here. You can also edit the fields directly.
            Nothing is written to SillyTavern until you click <b>Save as Persona</b>.
        </p>

        <label class="ccs-persona-label" for="ccs_persona_name">Persona name</label>
        <input id="ccs_persona_name" class="text_pole ccs-persona-input" type="text" maxlength="100"
            placeholder="The name {{user}} becomes in chat" data-persona-field="persona_name">

        <label class="ccs-persona-label" for="ccs_persona_title">Title <span class="ccs-persona-optional">(optional, display only)</span></label>
        <input id="ccs_persona_title" class="text_pole ccs-persona-input" type="text" maxlength="100"
            placeholder="e.g. Wandering Alchemist" data-persona-field="persona_title">

        <label class="ccs-persona-label" for="ccs_persona_desc">
            Persona description
            <span class="ccs-persona-tokens" id="ccs_persona_desc_tokens"></span>
        </label>
        <textarea id="ccs_persona_desc" class="text_pole ccs-persona-textarea" rows="10"
            placeholder="The text SillyTavern injects into the prompt so the AI knows who you are."
            data-persona-field="persona_description"></textarea>

        <div class="ccs-persona-section">
            <div class="ccs-persona-section-title"><i class="fa-solid fa-earth-americas"></i> World context <span class="ccs-persona-optional">(optional)</span></div>
            <p class="ccs-persona-small">Pick a World Info book (for example your setting lorebook). The interviewer reads it so your persona fits that world. The book is only read, never changed.</p>
            <select id="ccs_persona_world" class="text_pole ccs-persona-input">
                <option value="">None</option>
            </select>
        </div>

        <div class="ccs-persona-section">
            <div class="ccs-persona-section-title"><i class="fa-solid fa-image"></i> Avatar</div>
            <div class="ccs-persona-avatar-row">
                <img id="ccs_persona_avatar_preview" class="ccs-persona-avatar" src="/img/user-default.png" alt="Persona avatar preview">
                <div class="ccs-persona-avatar-actions">
                    <label class="menu_button ccs-persona-file-btn" title="Choose an image file">
                        <i class="fa-solid fa-upload"></i> Choose image
                        <input id="ccs_persona_avatar_file" type="file" accept="image/*" hidden>
                    </label>
                    <div class="menu_button ccs-persona-file-reset" id="ccs_persona_avatar_reset" title="Use SillyTavern's default avatar">
                        <i class="fa-solid fa-rotate-left"></i> Default
                    </div>
                    <span id="ccs_persona_avatar_name" class="ccs-persona-small"></span>
                </div>
            </div>
        </div>

        <div class="ccs-persona-section ccs-persona-save-section">
            <label class="checkbox_label ccs-persona-check">
                <input type="checkbox" id="ccs_persona_switch">
                <span>Switch to this persona after saving</span>
            </label>
            <div id="ccs_persona_save_btn" class="menu_button ccs-persona-save-btn" role="button" tabindex="0">
                <i class="fa-solid fa-floppy-disk"></i> Save as Persona
            </div>
            <div id="ccs_persona_saved_status" class="ccs-persona-small"></div>
        </div>

        <div class="ccs-persona-footer">
            <div id="ccs_persona_new_btn" class="menu_button ccs-persona-new-btn" role="button" tabindex="0" title="Start designing another persona from an empty draft">
                <i class="fa-solid fa-plus"></i> Start a new persona draft
            </div>
        </div>
    </div>`;

    const panel = container.querySelector('.ccs-persona-panel');
    _syncValues(panel, session, true);
    _wire(panel, handlers);
    _populateWorldBooks(panel);
}

function _syncValues(panel, session, force = false) {
    const pf = getPersonaFields(session);
    const map = {
        ccs_persona_name: pf.name,
        ccs_persona_title: pf.title,
        ccs_persona_desc: pf.description,
    };
    for (const [id, value] of Object.entries(map)) {
        const input = panel.querySelector(`#${id}`);
        if (input && (force || document.activeElement !== input) && input.value !== value) input.value = value;
    }
    const tokEl = panel.querySelector('#ccs_persona_desc_tokens');
    if (tokEl) tokEl.textContent = pf.description ? `~${countTokensSync(pf.description)}t` : 'empty';

    const world = panel.querySelector('#ccs_persona_world');
    if (world && document.activeElement !== world) {
        const want = session.lorebookName || '';
        if (want && !world.querySelector(`option[value="${CSS.escape(want)}"]`)) {
            world.insertAdjacentHTML('beforeend', `<option value="${_esc(want)}">${_esc(want)}</option>`);
        }
        world.value = want;
    }

    const preview = panel.querySelector('#ccs_persona_avatar_preview');
    if (preview) preview.src = _pickedImageUrl || '/img/user-default.png';
    const fileName = panel.querySelector('#ccs_persona_avatar_name');
    if (fileName) fileName.textContent = _pickedImage ? _pickedImage.name : 'Default avatar';

    const status = panel.querySelector('#ccs_persona_saved_status');
    if (status) {
        const saved = session.savedPersonaAvatar
            ? listExistingPersonas().find(p => p.avatarId === session.savedPersonaAvatar)
            : null;
        status.innerHTML = saved
            ? `<i class="fa-solid fa-check"></i> Saved as persona <b>${_esc(saved.name)}</b>. Saving again asks before updating it.`
            : '';
    }
}

function _wire(panel, handlers) {
    // Field editing (debounced)
    const timers = {};
    panel.querySelectorAll('[data-persona-field]').forEach(input => {
        input.addEventListener('input', () => {
            const field = input.dataset.personaField;
            clearTimeout(timers[field]);
            timers[field] = setTimeout(() => setPersonaField(field, input.value), 500);
            if (field === 'persona_description') {
                const tokEl = panel.querySelector('#ccs_persona_desc_tokens');
                if (tokEl) tokEl.textContent = input.value ? `~${countTokensSync(input.value)}t` : 'empty';
            }
        });
        input.addEventListener('blur', () => {
            const field = input.dataset.personaField;
            clearTimeout(timers[field]);
            setPersonaField(field, input.value);
        });
    });

    // World book
    panel.querySelector('#ccs_persona_world')?.addEventListener('change', (e) => {
        const value = e.target.value || null;
        updateSession({ lorebookName: value });
        showToast(value ? `World context: ${value}` : 'World context cleared', 'info', 2000);
    });

    // Avatar
    const fileInput = panel.querySelector('#ccs_persona_avatar_file');
    fileInput?.addEventListener('change', () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        if (!file.type.startsWith('image/')) {
            showToast('Please choose an image file.', 'warning');
            fileInput.value = '';
            return;
        }
        _clearPickedImage();
        _pickedImage = file;
        _pickedImageUrl = URL.createObjectURL(file);
        fileInput.value = '';
        _syncValues(panel, getSession());
    });
    panel.querySelector('#ccs_persona_avatar_reset')?.addEventListener('click', () => {
        _clearPickedImage();
        _syncValues(panel, getSession());
    });

    // Save
    const saveBtn = panel.querySelector('#ccs_persona_save_btn');
    const doSave = async () => {
        if (_saving) return;
        // Flush any pending field edits first
        for (const input of panel.querySelectorAll('[data-persona-field]')) {
            clearTimeout(timers[input.dataset.personaField]);
            await setPersonaField(input.dataset.personaField, input.value);
        }
        _saving = true;
        saveBtn.classList.add('disabled');
        _setKindToggleDisabled(true);
        try {
            const switchTo = !!panel.querySelector('#ccs_persona_switch')?.checked;
            const result = await savePersonaToST({ imageFile: _pickedImage, switchTo });
            if (result.success) {
                const name = getPersonaFields().name;
                showToast(
                    result.updated
                        ? `Persona "${name}" updated.`
                        : `Persona "${name}" created${switchTo ? ' and selected' : ''}. Find it in Persona Management.`,
                    'success', 5000,
                );
            } else if (!result.cancelled) {
                showToast(result.error || 'Could not save the persona.', 'error', 5000);
            }
        } finally {
            _saving = false;
            saveBtn.classList.remove('disabled');
            _setKindToggleDisabled(false);
            _syncValues(panel, getSession());
        }
    };
    saveBtn?.addEventListener('click', doSave);
    saveBtn?.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); doSave(); } });

    // New draft
    const newBtn = panel.querySelector('#ccs_persona_new_btn');
    newBtn?.addEventListener('click', async () => {
        const session = getSession();
        const pf = getPersonaFields(session);
        const hasWork = (pf.name || pf.description || session?.messages?.length) && !session?.savedPersonaAvatar;
        if (hasWork) {
            const ctx = SillyTavern?.getContext?.();
            const ok = ctx?.callGenericPopup && ctx?.POPUP_TYPE
                ? await ctx.callGenericPopup('This persona draft was never saved as a persona. Start a new draft anyway? This draft and its chat will be deleted.', ctx.POPUP_TYPE.CONFIRM)
                // eslint-disable-next-line no-alert
                : window.confirm('This persona draft was never saved. Start a new draft anyway? It will be deleted.');
            if (!ok) return;
        }
        handlers.onNewDraft?.();
    });
}

/** Block Character/Persona switching while a save runs. */
function _setKindToggleDisabled(disabled) {
    document.querySelectorAll('#ccs_kind_toggle .ccs-kind-btn').forEach(btn => {
        btn.disabled = disabled;
        btn.title = disabled ? 'Saving the persona…' : (btn.dataset.kind === 'persona'
            ? 'Design your own user persona (no character needed)'
            : 'Build or edit a character card (uses the selected character)');
    });
}

async function _populateWorldBooks(panel) {
    const select = panel.querySelector('#ccs_persona_world');
    if (!select) return;
    const books = await listWorldInfoBooks();
    const current = getSession()?.lorebookName || '';
    const names = new Set();
    select.innerHTML = '<option value="">None</option>' + books.map(b => {
        const id = b.file_id || b.name;
        names.add(id);
        return `<option value="${_esc(id)}">${_esc(b.name || id)}</option>`;
    }).join('');
    if (current && !names.has(current)) {
        select.insertAdjacentHTML('beforeend', `<option value="${_esc(current)}">${_esc(current)} (missing)</option>`);
    }
    select.value = current;
}

// ─── Welcome & chips ─────────────────────────────────────────────────────────

export function getPersonaWelcome() {
    return `
        <div class="ccs-welcome-icon">
            <i class="fa-solid fa-user-pen"></i>
        </div>
        <h3 class="ccs-welcome-title">Persona Studio</h3>
        <p class="ccs-welcome-text">Let's design the persona <b>you</b> will play: name, look, personality, background, skills, how you act and speak in roleplay, and hooks into the world. No character needs to be selected, and no character card is changed.</p>
        <div class="ccs-mode-info">
            <p class="ccs-mode-note"><i class="fa-solid fa-circle-info"></i> Optional: pick a World Info book in the <b>Persona</b> tab so your persona fits that setting. When you're done, use <b>Save as Persona</b> to add it to SillyTavern's Persona Management.</p>
        </div>
    `;
}

export function getPersonaChips() {
    return [
        { text: 'Help me create a persona from scratch', icon: 'fa-solid fa-plus' },
        { text: 'I have a rough idea for my persona, let me describe it', icon: 'fa-solid fa-feather' },
        { text: 'Suggest 3 persona concepts that fit my selected world', icon: 'fa-solid fa-earth-americas' },
        { text: 'Write the persona description from what we have so far', icon: 'fa-solid fa-pen-nib' },
    ];
}
