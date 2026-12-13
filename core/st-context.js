/**
 * CharCardStudio v5.0.0 — core/st-context.js
 *
 * Tiny zero-dependency wrapper around the SillyTavern global context.
 *
 * WHY THIS FILE EXISTS (Bug E — circular import fix):
 * The circular chain  tools.js → index.js → app.js → tools.js  caused
 * partially-evaluated modules when the bundle was first loaded, making
 * getCtx() potentially undefined at call time in tools.js.
 *
 * By extracting getCtx() here (no imports at all), every module that
 * needs the ST context can import from this single, leaf-node file with
 * no risk of a circular dependency.
 */

/**
 * Return the live SillyTavern context object, or null if not available.
 * Safe to call at any time — never throws.
 * @returns {object|null}
 */
export function getCtx() {
    return SillyTavern?.getContext?.() ?? null;
}

/**
 * Return the selected character's card fields as stored on the card, keyed like
 * ST's getCharacterCardFields() (description, personality, scenario, firstMessage,
 * mesExamples, system, creatorNotes, charDepthPrompt, alternateGreetings).
 *
 * ST's getCharacterCardFields() is meant for prompt building: it substitutes
 * {{char}}/{{user}} macros, applies per-chat scenario/example overrides and returns
 * an empty system prompt unless "Prefer Char. Prompt" is on. An editor must read the
 * raw values, otherwise a write-back replaces macros with literal names.
 * Falls back to getCharacterCardFields() if the character object is unavailable.
 * @param {object|null} [ctx]
 * @returns {object}
 */
export function getRawCardFields(ctx = getCtx()) {
    const char = ctx?.characters?.[ctx?.characterId];
    if (!char) return ctx?.getCharacterCardFields?.() || {};
    const data = char.data || {};
    const str = (v) => (typeof v === 'string' ? v.trim() : '');
    return {
        description: str(char.description ?? data.description),
        personality: str(char.personality ?? data.personality),
        scenario: str(char.scenario ?? data.scenario),
        firstMessage: str(char.first_mes ?? data.first_mes),
        mesExamples: str(char.mes_example ?? data.mes_example),
        system: str(data.system_prompt),
        jailbreak: str(data.post_history_instructions),
        version: data.character_version ?? '',
        creatorNotes: str(data.creator_notes ?? char.creatorcomment),
        charDepthPrompt: str(data.extensions?.depth_prompt?.prompt),
        alternateGreetings: Array.isArray(data.alternate_greetings) ? data.alternate_greetings.map(g => str(g)) : [],
    };
}
