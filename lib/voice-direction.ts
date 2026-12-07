/**
 * Hidden voice-direction markers used inside the outer [语音条:...] protocol.
 *
 * The LLM must not emit ElevenLabs' square-bracket tags directly because the
 * first closing bracket would terminate Float's rich-media directive.  It
 * emits {{voice:...}} instead; the parser keeps a clean transcript for UI and
 * history, while this module builds a separate ElevenLabs synthesis script.
 */

const VOICE_MARKER_RE = /\{\{\s*voice\s*:\s*([^{}\[\]\r\n]{1,96})\s*\}\}/gi;

// Audio tags are natural-language directions, not arbitrary prompt injection.
// Keep the accepted alphabet deliberately narrow while still allowing useful
// directions such as "after a beat, more serious now".
const SAFE_DIRECTION_RE = /^[A-Za-z][A-Za-z0-9 ,.'’\-]{0,95}$/;

export type ParsedVoiceDirection = {
    /** Transcript shown in the chat bubble and returned to future LLM context. */
    displayText: string;
    /** Script sent only to ElevenLabs v3/v4; includes square-bracket audio tags. */
    elevenLabsText: string;
    hasDirections: boolean;
};

export function supportsElevenLabsAudioTags(model: string | undefined): boolean {
    const normalized = (model || "").trim().toLowerCase();
    return normalized === "eleven_v3"
        || normalized === "eleven_v4"
        || normalized === "eleven_v4_turbo";
}

function normalizeDirection(value: string): string | null {
    const normalized = value.replace(/\s+/g, " ").trim();
    if (!normalized || !SAFE_DIRECTION_RE.test(normalized)) return null;
    return normalized;
}

export function parseVoiceDirectionText(rawText: string): ParsedVoiceDirection {
    let hasDirections = false;
    const elevenLabsText = rawText.replace(VOICE_MARKER_RE, (_match, rawDirection: string) => {
        const direction = normalizeDirection(rawDirection);
        if (!direction) return "";
        hasDirections = true;
        return `[${direction}]`;
    }).trim();

    // Remove every marker from the visible transcript, including malformed
    // directions. Hidden control syntax must never leak into the bubble.
    const displayText = rawText.replace(VOICE_MARKER_RE, "").trim();

    return {
        displayText,
        elevenLabsText: elevenLabsText || displayText,
        hasDirections,
    };
}

