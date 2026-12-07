import { NextResponse } from "next/server";
import { proxyFetch } from "@/lib/proxy-fetch";

export const runtime = "nodejs";
export const maxDuration = 20;

const DEFAULT_BASE_URL = "https://api.elevenlabs.io/v1";

function normalizeBaseUrl(value: unknown): string {
    const raw = typeof value === "string" && value.trim() ? value.trim() : DEFAULT_BASE_URL;
    return raw.replace(/\/+$/, "");
}

function getRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function extractVoices(payload: unknown): { id: string; name: string }[] {
    const root = getRecord(payload);
    const voices = Array.isArray(root.voices) ? root.voices : [];
    return voices.flatMap(item => {
        const voice = getRecord(item);
        const id = typeof voice.voice_id === "string" ? voice.voice_id.trim() : "";
        if (!id) return [];
        const name = typeof voice.name === "string" && voice.name.trim() ? voice.name.trim() : id;
        const category = typeof voice.category === "string" && voice.category.trim() ? ` · ${voice.category.trim()}` : "";
        return [{ id, name: `${name}${category}` }];
    });
}

export async function POST(request: Request) {
    try {
        const body = await request.json().catch(() => ({}));
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        const baseUrl = normalizeBaseUrl(body.baseUrl);
        if (!apiKey) return NextResponse.json({ error: "missing_api_key", message: "ElevenLabs API Key 未配置" }, { status: 400 });

        // /v1/voices remains the account-scoped endpoint and returns premade,
        // cloned and professional voices in a single response.
        const response = await proxyFetch(`${baseUrl}/voices`, {
            method: "GET",
            headers: { "xi-api-key": apiKey, Accept: "application/json" },
        });
        const text = await response.text();
        let data: unknown;
        try { data = JSON.parse(text); } catch { data = null; }

        if (!response.ok || !data) {
            const root = getRecord(data);
            const detail = getRecord(root.detail);
            const message = String(detail.message || root.message || root.detail || text || `HTTP ${response.status}`);
            return NextResponse.json(
                { error: "elevenlabs_voices_failed", message: message.slice(0, 500) },
                { status: response.status >= 400 && response.status < 500 ? response.status : 502 },
            );
        }

        return NextResponse.json({ ok: true, voices: extractVoices(data) });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return NextResponse.json({ error: "elevenlabs_voices_failed", message: message.slice(0, 500) }, { status: 502 });
    }
}
