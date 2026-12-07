import { NextResponse } from "next/server";
import { proxyFetch } from "@/lib/proxy-fetch";

export const runtime = "nodejs";
export const maxDuration = 120;

const DEFAULT_BASE_URL = "https://api.elevenlabs.io/v1";
const MAX_TEXT_LENGTH = 40_000;

function normalizeBaseUrl(value: unknown): string {
    const raw = typeof value === "string" && value.trim() ? value.trim() : DEFAULT_BASE_URL;
    return raw.replace(/\/+$/, "");
}

function textField(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

async function upstreamError(response: Response): Promise<string> {
    const text = await response.text().catch(() => "");
    try {
        const data = JSON.parse(text) as { detail?: { message?: string } | string; message?: string };
        if (typeof data.detail === "object" && data.detail?.message) return data.detail.message;
        if (typeof data.detail === "string") return data.detail;
        if (data.message) return data.message;
    } catch { /* plain-text upstream error */ }
    return text || `HTTP ${response.status}`;
}

export async function POST(request: Request) {
    try {
        const body = await request.json().catch(() => ({}));
        const apiKey = textField(body.apiKey);
        const voiceId = textField(body.voiceId);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        const model = textField(body.model) || "eleven_v4";
        const baseUrl = normalizeBaseUrl(body.baseUrl);

        if (!apiKey) return NextResponse.json({ error: "missing_api_key", message: "ElevenLabs API Key 未配置" }, { status: 400 });
        if (!voiceId) return NextResponse.json({ error: "missing_voice_id", message: "ElevenLabs Voice ID 未配置" }, { status: 400 });
        if (!text) return NextResponse.json({ error: "missing_text", message: "没有可合成的文字" }, { status: 400 });
        if (text.length > MAX_TEXT_LENGTH) return NextResponse.json({ error: "text_too_long", message: "单次语音文字过长" }, { status: 400 });

        const response = await proxyFetch(
            `${baseUrl}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
            {
                method: "POST",
                headers: {
                    "xi-api-key": apiKey,
                    "Content-Type": "application/json",
                    Accept: "audio/mpeg",
                },
                body: JSON.stringify({ text, model_id: model }),
            },
        );

        if (!response.ok) {
            return NextResponse.json(
                { error: "elevenlabs_tts_failed", message: (await upstreamError(response)).slice(0, 500) },
                { status: response.status >= 400 && response.status < 500 ? response.status : 502 },
            );
        }

        const audio = await response.arrayBuffer();
        return new Response(audio, {
            status: 200,
            headers: {
                "Content-Type": response.headers.get("content-type") || "audio/mpeg",
                "Cache-Control": "no-store",
            },
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return NextResponse.json({ error: "elevenlabs_tts_failed", message: message.slice(0, 500) }, { status: 502 });
    }
}
