"use client";

import { useEffect, useState, useRef } from "react";
import { loadCharacters } from "@/lib/character-storage";
import { loadChatContacts } from "@/lib/chat-storage";
import { addMomentPost } from "@/lib/moments-storage";
import { onUserPost } from "@/lib/moments-engine";
import { loadImageGenerationSettings, resolveUserIdentity } from "@/lib/settings-storage";
import { saveChatImageToIndexedDB } from "@/lib/chat-asset-storage";
import { generateImageFromConfiguredApi } from "@/lib/image-generation-service";
import { ChatFallbackAvatar } from "./chat-fallback-avatar";
import { AlertCircle, RefreshCw, Sparkles, Upload } from "lucide-react";

type Props = {
    onClose: () => void;
    onPublished: () => void;
};

export function MomentsCompose({ onClose, onPublished }: Props) {
    // Snapshot the active native USER account for the whole compose session.
    // Switching accounts elsewhere must not change the face or author midway.
    const [userIdentity] = useState(() => resolveUserIdentity());
    const [text, setText] = useState("");
    const [photoAssetId, setPhotoAssetId] = useState<string | null>(null);
    const [photoPreview, setPhotoPreview] = useState<string | null>(null);
    const [photoDesc, setPhotoDesc] = useState("");
    const [location, setLocation] = useState("");
    const [locationDraft, setLocationDraft] = useState("");
    const [mentionIds, setMentionIds] = useState<Set<string>>(new Set());
    const [showMediaPicker, setShowMediaPicker] = useState(false);
    const [showAiGenerator, setShowAiGenerator] = useState(false);
    const [aiPrompt, setAiPrompt] = useState("");
    const [useUserReference, setUseUserReference] = useState(true);
    const [selectedReferenceCharacterIds, setSelectedReferenceCharacterIds] = useState<Set<string>>(new Set());
    const [showReferenceCharacters, setShowReferenceCharacters] = useState(false);
    const [isGenerating, setIsGenerating] = useState(false);
    const [generationError, setGenerationError] = useState("");
    const [generatedPrompt, setGeneratedPrompt] = useState("");
    const [generatedWithReference, setGeneratedWithReference] = useState(false);

    // Panel toggles
    const [showMention, setShowMention] = useState(false);
    const [showLocation, setShowLocation] = useState(false);
    const [showVisibility, setShowVisibility] = useState(false);

    const [visibility, setVisibility] = useState<Record<string, boolean>>(() => {
        const contacts = loadChatContacts();
        const chars = loadCharacters();
        const map: Record<string, boolean> = {};
        contacts.forEach(c => {
            const char = chars.find(ch => ch.id === c.characterId);
            if (char) map[c.characterId] = true;
        });
        return map;
    });

    const fileRef = useRef<HTMLInputElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const generationAbortRef = useRef<AbortController | null>(null);

    const imageGenerationSettings = loadImageGenerationSettings();
    const currentUserReference = userIdentity
        ? imageGenerationSettings.userReferences?.[userIdentity.id]
        : undefined;
    const hasUserReference = Boolean(currentUserReference?.assetId);

    const contacts = loadChatContacts();
    const chars = loadCharacters();

    const enrichedContacts = contacts
        .map(c => ({ ...c, char: chars.find(ch => ch.id === c.characterId) }))
        .filter(c => c.char);

    const visibleCount = Object.values(visibility).filter(Boolean).length;
    const isAllSelected = enrichedContacts.length > 0 && enrichedContacts.every(c => visibility[c.characterId]);

    // ── Handlers ──

    useEffect(() => {
        const frame = window.requestAnimationFrame(() => {
            const textarea = textareaRef.current;
            if (!textarea) return;
            textarea.focus({ preventScroll: true });
            const cursor = textarea.value.length;
            textarea.setSelectionRange(cursor, cursor);
        });
        return () => window.cancelAnimationFrame(frame);
    }, []);

    useEffect(() => () => generationAbortRef.current?.abort(), []);

    const handleSelectAll = () => {
        const newVal = !isAllSelected;
        const map: Record<string, boolean> = {};
        enrichedContacts.forEach(c => { map[c.characterId] = newVal; });
        setVisibility(map);
    };

    const handleToggleChar = (charId: string) => {
        setVisibility(prev => ({ ...prev, [charId]: !prev[charId] }));
    };

    const handleToggleMention = (charId: string) => {
        setMentionIds(prev => {
            const next = new Set(prev);
            if (next.has(charId)) next.delete(charId);
            else next.add(charId);
            return next;
        });
    };

    const handleImageSelect = () => {
        setShowMediaPicker(prev => !prev);
        setShowAiGenerator(false);
        setGenerationError("");
    };

    const handleChooseUpload = () => {
        setShowMediaPicker(false);
        setShowAiGenerator(false);
        fileRef.current?.click();
    };

    const handleChooseAi = () => {
        setShowMediaPicker(false);
        setShowAiGenerator(true);
        setGenerationError("");
        setUseUserReference(hasUserReference);
    };

    const handleToggleReferenceCharacter = (characterId: string) => {
        const hasReference = Boolean(imageGenerationSettings.characterReferences?.[characterId]?.assetId);
        if (!hasReference || isGenerating) return;
        setSelectedReferenceCharacterIds(prev => {
            const next = new Set(prev);
            if (next.has(characterId)) {
                next.delete(characterId);
                return next;
            }
            const total = next.size + (useUserReference ? 1 : 0);
            if (total >= 8) {
                setGenerationError("一次最多使用 8 张人物参考图。");
                return prev;
            }
            next.add(characterId);
            setGenerationError("");
            return next;
        });
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        setGeneratedPrompt("");
        setGeneratedWithReference(false);
        setPhotoDesc("");
        const img = new Image();
        const objectUrl = URL.createObjectURL(file);
        img.onload = () => {
            const canvas = document.createElement("canvas");
            const maxSize = 800;
            let w = img.width, h = img.height;
            if (w > maxSize || h > maxSize) {
                if (w > h) { h = Math.round((h / w) * maxSize); w = maxSize; }
                else { w = Math.round((w / h) * maxSize); h = maxSize; }
            }
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext("2d");
            if (!ctx) return;
            ctx.drawImage(img, 0, 0, w, h);
            canvas.toBlob(blob => {
                URL.revokeObjectURL(objectUrl);
                if (!blob) return;
                // Preview from blob URL (no localStorage cost)
                setPhotoPreview(URL.createObjectURL(blob));
                // Persist to IndexedDB
                saveChatImageToIndexedDB(blob).then(assetId => {
                    setPhotoAssetId(assetId);
                });
            }, "image/jpeg", 0.8);
        };
        img.src = objectUrl;
        e.target.value = "";
    };

    const handleRemovePhoto = () => {
        if (photoPreview) URL.revokeObjectURL(photoPreview);
        setPhotoAssetId(null);
        setPhotoPreview(null);
        setPhotoDesc("");
        setGeneratedPrompt("");
        setGeneratedWithReference(false);
        if (fileRef.current) fileRef.current.value = "";
    };

    const handleGenerateImage = async () => {
        const description = aiPrompt.trim();
        if (!description) {
            setGenerationError("请先填写生图提示词。");
            return;
        }
        if (!userIdentity) {
            setGenerationError("当前没有可用的 USER 身份。");
            return;
        }

        const settings = loadImageGenerationSettings();
        if (!settings.enabled) {
            setGenerationError("图像生成尚未启用，请先在设置中启用生图 API。");
            return;
        }
        const usesAnyReference = useUserReference || selectedReferenceCharacterIds.size > 0;
        if (settings.provider === "novelai" && usesAnyReference) {
            setGenerationError("NovelAI 当前不支持人物锁脸图，请关闭全部锁脸后生成或切换到 OpenAI 兼容引擎。");
            return;
        }

        const referenceImages: Array<{ assetId: string; label: string }> = [];
        if (useUserReference) {
            const ref = settings.userReferences?.[userIdentity.id];
            if (ref?.assetId) referenceImages.push({ assetId: ref.assetId, label: userIdentity.name });
        }
        for (const characterId of selectedReferenceCharacterIds) {
            const character = chars.find(item => item.id === characterId);
            const ref = settings.characterReferences?.[characterId];
            if (!character || !ref?.assetId) {
                setGenerationError(`${character?.name || "有角色"}的锁脸图不存在，请重新选择。`);
                return;
            }
            referenceImages.push({ assetId: ref.assetId, label: character.name });
        }
        if (useUserReference && !settings.userReferences?.[userIdentity.id]?.assetId) {
            setGenerationError(`${userIdentity.name} 尚未设置 USER 锁脸图。`);
            return;
        }

        generationAbortRef.current?.abort();
        const controller = new AbortController();
        generationAbortRef.current = controller;
        setIsGenerating(true);
        setGenerationError("");
        try {
            const result = await generateImageFromConfiguredApi({
                description,
                userIdentityId: userIdentity.id,
                referenceImages,
                useReferenceImage: referenceImages.length > 0,
                signal: controller.signal,
            });
            if (!result) throw new Error("生图接口没有返回图片，请检查当前图像生成配置。");

            const assetId = await saveChatImageToIndexedDB(result.blob);
            if (controller.signal.aborted) return;
            if (photoPreview) URL.revokeObjectURL(photoPreview);
            setPhotoAssetId(assetId);
            setPhotoPreview(URL.createObjectURL(result.blob));
            setPhotoDesc(description);
            setGeneratedPrompt(result.prompt);
            setGeneratedWithReference(result.usedReferenceImage);
        } catch (error) {
            if (controller.signal.aborted) return;
            setGenerationError(error instanceof Error ? error.message : String(error));
        } finally {
            if (generationAbortRef.current === controller) generationAbortRef.current = null;
            if (!controller.signal.aborted) setIsGenerating(false);
        }
    };

    const handleConfirmLocation = () => {
        if (locationDraft.trim()) {
            setLocation(locationDraft.trim());
        }
        setShowLocation(false);
    };

    const handleRemoveLocation = () => {
        setLocation("");
        setLocationDraft("");
    };

    const handleRemoveMention = (charId: string) => {
        setMentionIds(prev => {
            const next = new Set(prev);
            next.delete(charId);
            return next;
        });
    };

    const handlePublish = () => {
        if (!text.trim()) return;

        // Build content with @mentions appended
        let content = text.trim();
        if (mentionIds.size > 0) {
            const names = Array.from(mentionIds)
                .map(id => chars.find(c => c.id === id)?.name)
                .filter(Boolean);
            if (names.length > 0) {
                content += " " + names.map(n => `@${n}`).join(" ");
            }
        }

        const visibleCharIds = Object.entries(visibility)
            .filter(([, v]) => v)
            .map(([k]) => k);

        const post = addMomentPost({
            authorType: "user",
            authorId: "user",
            userIdentityId: userIdentity?.id,
            content,
            photoUrl: photoAssetId ? `asset://${photoAssetId}` : undefined,
            photoDescription: photoDesc.trim() || undefined,
            photoUseReferenceImage: generatedPrompt ? generatedWithReference : undefined,
            photoGenerationStatus: generatedPrompt ? "generated" : undefined,
            photoGenerationPrompt: generatedPrompt || undefined,
            visibility: visibleCharIds,
            location: location || undefined,
        });

        if (post) {
            try { onUserPost(post); } catch (e) { console.warn("[Compose] onUserPost error:", e); }
        }
        onPublished();
    };

    const canPublish = text.trim().length > 0;

    // Get char name/avatar helpers
    const getCharName = (charId: string) => chars.find(c => c.id === charId)?.name ?? "未知";

    return (
        <div className="modal-overlay" data-ui="modal" role="presentation" onClick={onClose}>
            <div
                className="compose-modal"
                data-ui="modal-dialog"
                role="dialog"
                aria-modal="true"
                aria-label="发朋友圈"
                onClick={e => e.stopPropagation()}
            >
                <div className="compose-modal-header">
                    <button onClick={onClose} className="compose-header-icon" aria-label="取消">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                        </svg>
                    </button>
                    <span className="compose-modal-title">发朋友圈</span>
                    <button onClick={handlePublish} disabled={!canPublish} className="compose-header-icon compose-header-send" aria-label="发表">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <line x1="22" y1="2" x2="11" y2="13" /><polygon points="22 2 15 22 11 13 2 9 22 2" />
                        </svg>
                    </button>
                </div>
                <div className="compose-modal-body">
                {/* ── Main Top Area: textarea + photo grid ── */}
                <div className="compose-top-area">
                    <textarea
                        ref={textareaRef}
                        value={text}
                        onChange={e => setText(e.target.value)}
                        placeholder="这一刻的想法..."
                        className="compose-textarea"
                    />

                    {/* Photo block */}
                    <div className="compose-media-grid">
                        {photoPreview ? (
                            <div className="compose-photo-block-preview">
                                <img src={photoPreview} alt="" />
                                <button onClick={handleRemovePhoto} className="ui-close-sm compose-photo-remove">×</button>
                            </div>
                        ) : (
                            <button onClick={handleImageSelect} className="compose-photo-block">
                                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <line x1="12" y1="5" x2="12" y2="19" />
                                    <line x1="5" y1="12" x2="19" y2="12" />
                                </svg>
                            </button>
                        )}
                    </div>
                    {showMediaPicker && !photoPreview && (
                        <div className="compose-media-picker" role="group" aria-label="添加图片">
                            <button type="button" onClick={handleChooseUpload} className="compose-media-choice">
                                <Upload size={20} />
                                <span>
                                    <strong>相册上传</strong>
                                    <small>选择手机里的照片</small>
                                </span>
                            </button>
                            <button type="button" onClick={handleChooseAi} className="compose-media-choice">
                                <Sparkles size={20} />
                                <span>
                                    <strong>AI 生成</strong>
                                    <small>输入提示词生成新照片</small>
                                </span>
                            </button>
                        </div>
                    )}
                    {showAiGenerator && (
                        <div className="compose-ai-generator">
                            <div className="compose-ai-heading">
                                <span>
                                    <Sparkles size={17} />
                                    AI 生成照片
                                </span>
                                <small>当前账号：{userIdentity?.name || "未设置"}</small>
                            </div>
                            <textarea
                                value={aiPrompt}
                                onChange={event => setAiPrompt(event.target.value)}
                                placeholder="描述画面、人物、穿着、动作、场景和摄影风格……"
                                className="compose-ai-prompt"
                                rows={4}
                                disabled={isGenerating}
                            />
                            <div className="compose-ai-reference-row">
                                <span>
                                    使用当前账号锁脸图
                                    <small>{hasUserReference ? `已读取 ${userIdentity?.name} 的参考图` : `${userIdentity?.name || "当前账号"} 尚未设置`}</small>
                                </span>
                                <button
                                    type="button"
                                    role="switch"
                                    aria-checked={useUserReference}
                                    className="ui-toggle"
                                    data-ui="toggle"
                                    data-checked={useUserReference ? "" : undefined}
                                    disabled={!hasUserReference || isGenerating}
                                    onClick={() => {
                                        if (!useUserReference && selectedReferenceCharacterIds.size >= 8) {
                                            setGenerationError("一次最多使用 8 张人物参考图。");
                                            return;
                                        }
                                        setUseUserReference(prev => !prev);
                                        setGenerationError("");
                                    }}
                                >
                                    <span className="ui-toggle-knob" />
                                </button>
                            </div>
                            <div className="compose-ai-cast">
                                <button
                                    type="button"
                                    className="compose-ai-cast-trigger"
                                    onClick={() => setShowReferenceCharacters(prev => !prev)}
                                    disabled={isGenerating}
                                >
                                    <span>
                                        共同出镜角色
                                        <small>
                                            {selectedReferenceCharacterIds.size > 0
                                                ? Array.from(selectedReferenceCharacterIds)
                                                    .map(id => chars.find(character => character.id === id)?.name)
                                                    .filter(Boolean)
                                                    .join("、")
                                                : "可选择角色锁脸图"}
                                        </small>
                                    </span>
                                    <span className="compose-ai-cast-count">{selectedReferenceCharacterIds.size} 人</span>
                                </button>
                                {showReferenceCharacters && (
                                    <div className="compose-ai-cast-list">
                                        {chars.length === 0 ? (
                                            <span className="compose-ai-cast-empty">暂无角色</span>
                                        ) : chars.map(character => {
                                            const hasReference = Boolean(imageGenerationSettings.characterReferences?.[character.id]?.assetId);
                                            const selected = selectedReferenceCharacterIds.has(character.id);
                                            return (
                                                <button
                                                    type="button"
                                                    key={character.id}
                                                    className="compose-ai-cast-item"
                                                    data-selected={selected ? "" : undefined}
                                                    disabled={!hasReference || isGenerating}
                                                    onClick={() => handleToggleReferenceCharacter(character.id)}
                                                >
                                                    <span className="compose-ai-cast-avatar">
                                                        {character.avatar ? <img src={character.avatar} alt="" /> : <ChatFallbackAvatar />}
                                                    </span>
                                                    <span className="compose-ai-cast-copy">
                                                        <strong>{character.name}</strong>
                                                        <small>{hasReference ? "已配置角色锁脸图" : "尚未配置锁脸图"}</small>
                                                    </span>
                                                    <span className="compose-ai-cast-check">{selected ? "✓" : ""}</span>
                                                </button>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                            {generationError && (
                                <div className="compose-ai-error" role="alert">
                                    <AlertCircle size={15} />
                                    <span>{generationError}</span>
                                </div>
                            )}
                            <div className="compose-ai-actions">
                                <button
                                    type="button"
                                    className="ui-btn ui-btn-soft-action"
                                    onClick={() => {
                                        generationAbortRef.current?.abort();
                                        setIsGenerating(false);
                                        setShowAiGenerator(false);
                                        setGenerationError("");
                                    }}
                                >
                                    取消
                                </button>
                                {generatedPrompt && photoPreview && (
                                    <button type="button" className="ui-btn ui-btn-soft-action" onClick={() => setShowAiGenerator(false)}>
                                        使用此图
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="ui-btn ui-btn-success"
                                    onClick={handleGenerateImage}
                                    disabled={isGenerating || !aiPrompt.trim()}
                                >
                                    {isGenerating ? <RefreshCw size={16} className="animate-spin" /> : <Sparkles size={16} />}
                                    {isGenerating ? "生成中…" : generatedPrompt ? "重新生成" : "开始生成"}
                                </button>
                            </div>
                        </div>
                    )}
                    {!photoPreview && (
                        <input
                            value={photoDesc || ""}
                            onChange={e => setPhotoDesc(e.target.value)}
                            placeholder="纯文字朋友圈不需要图片时"
                            className="ui-input w-full mt-2"
                            style={{ display: 'none' }} // Assuming mostly image flows for real, hidden to keep UI clean unless needed
                        />
                    )}
                    <input ref={fileRef} type="file" accept="image/*" onChange={handleFileChange} className="hidden" />
                </div>

                {/* ── Action Rows (Location, Mention, Visibility) ── */}
                <div className="compose-nav-list">
                    {/* Location Section */}
                    <div className="compose-nav-row" onClick={() => { setShowLocation(!showLocation); if (!showLocation) setLocationDraft(location); }}>
                        <div className="compose-nav-left">
                            <svg className="compose-nav-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                                <circle cx="12" cy="10" r="3" />
                            </svg>
                            <span className="compose-nav-label">所在位置</span>
                        </div>
                        <div className="compose-nav-right">
                            <span className="compose-nav-value">{location || ""}</span>
                            <svg className="compose-nav-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: showLocation ? 'rotate(90deg)' : 'none', transition: 'transform 0.2s' }}>
                                <polyline points="9 18 15 12 9 6" />
                            </svg>
                        </div>
                    </div>
                    {showLocation && (
                        <div className="compose-panel-inline" style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 16px" }}>
                            <input
                                className="compose-location-input"
                                value={locationDraft}
                                onChange={e => setLocationDraft(e.target.value)}
                                placeholder="输入地点名称..."
                                onKeyDown={e => { if (e.key === "Enter") handleConfirmLocation(); }}
                            />
                            <button className="compose-inline-btn" onClick={handleConfirmLocation}>确定</button>
                        </div>
                    )}

                    {/* Mentions Section */}
                    <div className="compose-nav-row" onClick={() => setShowMention(!showMention)}>
                        <div className="compose-nav-left">
                            <span className="compose-nav-icon-text">@</span>
                            <span className="compose-nav-label">提醒谁看</span>
                        </div>
                        <div className="compose-nav-right">
                            <span className="compose-nav-value">{mentionIds.size > 0 ? `${Array.from(mentionIds).map(getCharName).join(", ")}` : ""}</span>
                            <svg className="compose-nav-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: showMention ? 'rotate(90deg)' : 'none', transition: 'transform 0.2s' }}>
                                <polyline points="9 18 15 12 9 6" />
                            </svg>
                        </div>
                    </div>
                    {showMention && (
                        <div className="compose-panel-inline" style={{ padding: "12px 16px" }}>
                            <div className="chat-contact-list">
                                {enrichedContacts.map(c => (
                                    <div
                                        key={c.characterId}
                                        className="chat-contact-item"
                                        onClick={() => handleToggleMention(c.characterId)}
                                    >
                                        <div className="chat-contact-avatar" style={mentionIds.has(c.characterId) ? { outline: "2px solid var(--c-primary, #07C160)", outlineOffset: "2px" } : undefined}>
                                            {c.char!.avatar ? (
                                                <img src={c.char!.avatar} alt="" />
                                            ) : (
                                                <ChatFallbackAvatar />
                                            )}
                                        </div>
                                        <span className="chat-contact-name">{c.char!.name}</span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* Visibility Section */}
                    <div className="compose-nav-row" onClick={() => setShowVisibility(!showVisibility)} style={{ borderBottom: showVisibility ? "0.5px solid var(--c-card-border)" : "none" }}>
                        <div className="compose-nav-left">
                            <svg className="compose-nav-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                                <circle cx="12" cy="12" r="3" />
                            </svg>
                            <span className="compose-nav-label">谁可以看</span>
                        </div>
                        <div className="compose-nav-right">
                            <span className="compose-nav-value">{visibleCount === enrichedContacts.length ? "公开" : `部分可见(${visibleCount})`}</span>
                            <svg className="compose-nav-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: showVisibility ? 'rotate(90deg)' : 'none', transition: 'transform 0.2s' }}>
                                <polyline points="9 18 15 12 9 6" />
                            </svg>
                        </div>
                    </div>
                    {showVisibility && (
                        <div className="compose-panel-inline" style={{ padding: "12px 16px", borderBottom: "none" }}>
                            <div className="chat-contact-list">
                                <div
                                    className="chat-contact-item"
                                    onClick={handleSelectAll}
                                >
                                    <div className="chat-contact-avatar" style={isAllSelected ? { outline: "2px solid var(--c-primary, #07C160)", outlineOffset: "2px" } : undefined}>
                                        <span className="chat-contact-avatar-fallback">
                                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                                <circle cx="12" cy="12" r="10" />
                                                <path d="M2 12h20" />
                                                <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
                                            </svg>
                                        </span>
                                    </div>
                                    <span className="chat-contact-name">全部公开</span>
                                </div>
                                {enrichedContacts.map(c => (
                                    <div
                                        key={c.characterId}
                                        className="chat-contact-item"
                                        onClick={() => handleToggleChar(c.characterId)}
                                    >
                                        <div className="chat-contact-avatar" style={visibility[c.characterId] ? { outline: "2px solid var(--c-primary, #07C160)", outlineOffset: "2px" } : undefined}>
                                            {c.char!.avatar ? (
                                                <img src={c.char!.avatar} alt="" />
                                            ) : (
                                                <ChatFallbackAvatar />
                                            )}
                                        </div>
                                        <span className="chat-contact-name">{c.char!.name}</span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </div>

                </div>
            </div>
        </div>
    );
}
