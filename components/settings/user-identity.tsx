"use client";

import { useState, useEffect, useCallback, useContext } from "react";
import { Plus, User, Trash2, FileEdit, AlertCircle, Camera, Link, X, Check } from "lucide-react";
import { SettingsContext } from "../phone-settings-app";
import {
    getActiveUserIdentityId,
    loadUserIdentities,
    saveUserIdentities,
    setActiveUserIdentity,
} from "@/lib/settings-storage";
import { loadCharacters } from "@/lib/character-storage";
import { resolveCharacterIdentityRootId } from "@/lib/character-identity";
import { getUserIdentityMembers, resolveUserIdentityRootId } from "@/lib/user-identity-group";
import {
    doesCharacterKnowUserAliases,
    doesUserKnowCharacterAliases,
    listCharacterAliasGroups,
    setCharacterKnowsUserAliases,
    setUserKnowsCharacterAliases,
} from "@/lib/identity-knowledge";
import { Input } from "@/components/ui/form";
import { ConfirmDialog } from "@/components/ui/modal";

export type UserIdentity = {
    id: string;
    name: string;
    avatarUrl?: string;
    bio: string;
    gender: string;
    age: string;
    occupation: string;
    customSettings: string;
    identityGroupId?: string;
};

const DEFAULT_IDENTITIES: UserIdentity[] = [
    {
        id: "identity-1",
        name: "李斯特",
        bio: "一个普通的上班族，喜欢在周末去咖啡馆看书。",
        gender: "男",
        age: "26",
        occupation: "程序员",
        customSettings: "性格温和，说话带有一点理性逻辑。",
    },
    {
        id: "identity-2",
        name: "匿名用户",
        bio: "神秘的过客。",
        gender: "保密",
        age: "未知",
        occupation: "自由职业者",
        customSettings: "说话简短，带有神秘色彩。",
    }
];

function fileToDataUrl(file: File, maxSize = 400, quality = 0.8): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                const canvas = document.createElement("canvas");
                const scale = Math.min(maxSize / img.width, maxSize / img.height, 1);
                canvas.width = img.width * scale;
                canvas.height = img.height * scale;
                const ctx = canvas.getContext("2d")!;
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(canvas.toDataURL("image/webp", quality));
            };
            img.onerror = reject;
            img.src = reader.result as string;
        };
        reader.onerror = reject;
        reader.readAsDataURL(file);
    });
}

export function UserIdentitySettings() {
    const { setSubpageRightAction } = useContext(SettingsContext);
    const [identities, setIdentitiesRaw] = useState<UserIdentity[]>([]);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [isNewIdentity, setIsNewIdentity] = useState(false);
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
    const [activeIdentityId, setActiveIdentityId] = useState<string | undefined>(undefined);
    const [, setKnowledgeVersion] = useState(0);

    useEffect(() => {
        const saved = loadUserIdentities();
        const initial = saved.length > 0 ? saved : DEFAULT_IDENTITIES;
        if (saved.length === 0) saveUserIdentities(DEFAULT_IDENTITIES);
        setIdentitiesRaw(initial);

        const activeId = getActiveUserIdentityId() ?? initial[0]?.id;
        setActiveIdentityId(activeId);
        if (activeId) setActiveUserIdentity(activeId);
    }, []);

    const setIdentities = useCallback((next: UserIdentity[]) => {
        setIdentitiesRaw(next);
        saveUserIdentities(next);
    }, []);

    const addIdentity = useCallback(() => {
        const newIdentity: UserIdentity = {
            id: `identity-${Date.now()}`,
            name: "新身份",
            bio: "",
            gender: "保密",
            age: "",
            occupation: "",
            customSettings: "",
        };
        const next = [newIdentity, ...identities];
        setIdentities(next);
        setIsNewIdentity(true);
        setEditingId(newIdentity.id);
    }, [identities, setIdentities]);

    useEffect(() => {
        setSubpageRightAction("identity",
            <button
                onClick={addIdentity}
                className="inline-flex h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-[20px] bg-black px-4 text-xs font-bold text-white shadow-sm transition-all hover:bg-gray-800 hover:shadow-md active:scale-95 focus:outline-none"
            >
                <Plus size={15} strokeWidth={1.8} />
                <span>新增身份</span>
            </button>
        );
        return () => setSubpageRightAction("identity", null);
    }, [addIdentity, setSubpageRightAction]);

    const updateIdentity = (id: string, updates: Partial<UserIdentity>) => {
        setIdentities(identities.map(i => i.id === id ? { ...i, ...updates } : i));
    };

    const activateIdentity = useCallback((id: string) => {
        if (!setActiveUserIdentity(id)) return;
        setActiveIdentityId(id);
        // A full refresh clears any mounted chat/contact state from the previous account.
        window.setTimeout(() => window.location.reload(), 80);
    }, []);

    const removeIdentity = (id: string) => {
        const next = identities.filter(i => i.id !== id);
        if (activeIdentityId === id && next[0]) {
            setActiveUserIdentity(next[0].id);
            setActiveIdentityId(next[0].id);
        }
        setIdentities(next);
        if (editingId === id) {
            setEditingId(null);
            setIsNewIdentity(false);
        }
    };

    return (
        <div className="flex flex-col gap-6">
            <div className="flex flex-col gap-2">
                <h2 className="m-0 mx-2 ts-28 font-bold italic leading-none text-black">User Identity</h2>
                <p className="menu-desc mx-2">
                    选择一个身份作为当前使用号码。切换后，好友、聊天与私人记忆会进入该号码自己的空间。
                </p>
            </div>

            {identities.length === 0 ? (
                <div className="ui-empty">
                    <div className="ui-icon-circle">
                        <User size={24} />
                    </div>
                    <span className="menu-label font-semibold">没有身份卡片</span>
                    <span className="menu-desc max-w-[240px]">
                        在此管理您的个人身份信息，以便 AI 能够更好地了解您。
                    </span>
                    <button onClick={addIdentity} className="ui-btn ui-btn-primary rounded-[20px] mt-2">
                        <Plus size={16} /> 添加身份
                    </button>
                </div>
            ) : (
                <div className="grid grid-cols-2 gap-3">
                    {identities.map(identity => (
                        <div
                            key={identity.id}
                            className={`ui-config-card min-w-0 cursor-pointer overflow-hidden ${activeIdentityId === identity.id ? "ring-2 ring-black ring-offset-1" : ""}`}
                            style={{ aspectRatio: "3 / 2", padding: "12px", justifyContent: "space-between" }}
                            role="button"
                            tabIndex={0}
                            aria-label={activeIdentityId === identity.id
                                ? `编辑 ${identity.name || "身份"}`
                                : `切换为 ${identity.name || "身份"}`}
                            onClick={() => {
                                if (activeIdentityId === identity.id) setEditingId(identity.id);
                                else activateIdentity(identity.id);
                            }}
                            onKeyDown={(event) => {
                                if (event.target !== event.currentTarget) return;
                                if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    if (activeIdentityId === identity.id) setEditingId(identity.id);
                                    else activateIdentity(identity.id);
                                }
                            }}
                        >
                            <div className="min-w-0 flex flex-col gap-1">
                                <div className="flex min-w-0 items-center gap-2">
                                    <span className="truncate text-[calc(14.4px*var(--app-text-scale,1))] font-bold leading-tight text-[var(--c-text-title)]">{identity.name || "未命名身份"}</span>
                                    {activeIdentityId === identity.id && (
                                        <span className="shrink-0 rounded-full bg-black px-2 py-0.5 text-[10px] font-bold text-white">当前使用</span>
                                    )}
                                </div>
                                <span className="menu-desc truncate">
                                    {activeIdentityId === identity.id
                                        ? (identity.occupation || identity.bio || identity.gender || "未填写身份信息")
                                        : "点击切换到此号码"}
                                </span>
                            </div>
                            <div className="flex items-end justify-between gap-2">
                                {identity.avatarUrl ? (
                                    <img src={identity.avatarUrl} alt={identity.name} className="h-9 w-9 rounded-full object-cover shrink-0" />
                                ) : (
                                    <div className="h-9 w-9 rounded-full bg-[var(--c-page-body-bg)] text-[var(--c-icon)] grid place-items-center shrink-0">
                                        <User size={18} />
                                    </div>
                                )}

                                <div className="flex gap-2 shrink-0 items-center">
                                    <button
                                        type="button"
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            setEditingId(identity.id);
                                        }}
                                        className="ui-link-btn"
                                    >
                                        <FileEdit size={18} />
                                    </button>
                                    <button
                                        type="button"
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            setConfirmDeleteId(identity.id);
                                        }}
                                        className="ui-link-btn"
                                        data-variant="danger"
                                    >
                                        <Trash2 size={18} />
                                    </button>
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            )}

            {editingId && (
                <div className="modal-overlay modal-overlay-bottom">
                    <div className="modal-sheet" data-ui="modal-sheet">
                        <div className="modal-header" data-ui="modal-header">
                            <button onClick={() => { if (isNewIdentity && editingId) removeIdentity(editingId); setIsNewIdentity(false); setEditingId(null); }} className="modal-header-btn modal-header-btn-muted"><X size={18} /></button>
                            <span className="modal-header-title">{isNewIdentity ? "添加身份" : "编辑身份"}</span>
                            <button onClick={() => { setIsNewIdentity(false); setEditingId(null); }} className="modal-header-btn modal-header-btn-action"><Check size={18} /></button>
                        </div>

                        <div className="modal-body hide-scrollbar flex flex-col gap-4 pb-10" data-ui="modal-body">
                            {(() => {
                                const identity = identities.find(c => c.id === editingId);
                                if (!identity) return null;
                                const userGroupMembers = getUserIdentityMembers(identity.id, identities);
                                const characterGroups = listCharacterAliasGroups(loadCharacters());
                                return (
                                    <>
                                        {/* Avatar upload + URL */}
                                        <div className="flex flex-col items-center gap-2">
                                            <div
                                                onClick={() => {
                                                    const input = document.createElement("input");
                                                    input.type = "file";
                                                    input.accept = "image/*";
                                                    input.onchange = async () => {
                                                        const file = input.files?.[0];
                                                        if (!file) return;
                                                        try {
                                                            const dataUrl = await fileToDataUrl(file);
                                                            updateIdentity(identity.id, { avatarUrl: dataUrl });
                                                        } catch { /* ignore */ }
                                                    };
                                                    input.click();
                                                }}
                                                className="ui-avatar-upload"
                                            >
                                                {identity.avatarUrl ? (
                                                    <>
                                                        <img src={identity.avatarUrl} alt="" className="w-full h-full object-cover" />
                                                        <div className="absolute bottom-0 left-0 right-0 flex justify-center ui-avatar-upload-overlay">
                                                            <Camera size={14} color="#fff" />
                                                        </div>
                                                    </>
                                                ) : (
                                                    <>
                                                        <User size={28} className="text-[var(--c-icon-active)]" />
                                                        <span className="ts-10 mt-[2px] text-[var(--c-icon-active)]">点击上传</span>
                                                    </>
                                                )}
                                            </div>
                                            <div className="flex items-center gap-[6px] w-full max-w-[280px]">
                                                <Link size={14} className="shrink-0 text-[var(--c-text)]" />
                                                <Input
                                                    type="text"
                                                    value={identity.avatarUrl?.startsWith("data:") ? "" : (identity.avatarUrl || "")}
                                                    onChange={(e) => updateIdentity(identity.id, { avatarUrl: e.target.value })}
                                                    placeholder="或粘贴图片URL..."
                                                    className="flex-1 ts-12 px-[10px] py-[6px]"
                                                />
                                            </div>
                                        </div>

                                        <div className="flex gap-3">
                                            <div className="flex flex-col gap-1 flex-1 min-w-0">
                                                <label className="menu-desc ml-1">名字 (Name)</label>
                                                <Input
                                                    type="text"
                                                    value={identity.name}
                                                    onChange={(e) => updateIdentity(identity.id, { name: e.target.value })}
                                                    placeholder="您希望AI怎么称呼您..."
                                                    className="font-medium"
                                                />
                                            </div>
                                            <div className="flex flex-col gap-1 w-[90px] shrink-0">
                                                <label className="menu-desc ml-1">性别</label>
                                                <select
                                                    value={identity.gender}
                                                    onChange={(e) => updateIdentity(identity.id, { gender: e.target.value })}
                                                    className="ui-select"
                                                >
                                                    <option value="保密">保密</option>
                                                    <option value="男">男</option>
                                                    <option value="女">女</option>
                                                    <option value="其他">其他</option>
                                                </select>
                                            </div>
                                        </div>

                                        <div className="flex gap-3">
                                            <div className="flex flex-col gap-1 flex-1 min-w-0">
                                                <label className="menu-desc ml-1">年龄 (Age)</label>
                                                <input
                                                    type="text"
                                                    value={identity.age}
                                                    onChange={(e) => updateIdentity(identity.id, { age: e.target.value })}
                                                    placeholder="例如: 24, 未知"
                                                    className="ui-input"
                                                />
                                            </div>
                                            <div className="flex flex-col gap-1 flex-1 min-w-0">
                                                <label className="menu-desc ml-1">职业 (Occupation)</label>
                                                <input
                                                    type="text"
                                                    value={identity.occupation}
                                                    onChange={(e) => updateIdentity(identity.id, { occupation: e.target.value })}
                                                    placeholder="例如: 学生, 自由职业"
                                                    className="ui-input"
                                                />
                                            </div>
                                        </div>

                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">简介 (Bio)</label>
                                            <textarea
                                                value={identity.bio}
                                                onChange={(e) => updateIdentity(identity.id, { bio: e.target.value })}
                                                placeholder="简单描述一下自己，这会作为AI了解您的基础背景..."
                                                rows={3}
                                                className="ui-textarea"
                                            />
                                        </div>

                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">自定义设定 (Custom Settings)</label>
                                            <textarea
                                                value={identity.customSettings}
                                                onChange={(e) => updateIdentity(identity.id, { customSettings: e.target.value })}
                                                placeholder="更深度的性格爱好描述，对话的特殊要求等..."
                                                rows={4}
                                                className="ui-textarea"
                                            />
                                        </div>

                                        <div className="rounded-xl border border-[var(--c-panel-border)] bg-[var(--c-panel-bg)] p-3">
                                            <div className="ts-12 font-bold">同一真人小号</div>
                                            <select
                                                value={identity.identityGroupId || ""}
                                                onChange={(event) => {
                                                    const selectedId = event.target.value;
                                                    const rootId = selectedId
                                                        ? resolveUserIdentityRootId(selectedId, identities)
                                                        : undefined;
                                                    updateIdentity(identity.id, {
                                                        identityGroupId: rootId && rootId !== identity.id ? rootId : undefined,
                                                    });
                                                }}
                                                className="ui-select mt-2 w-full"
                                            >
                                                <option value="">独立身份 / 当前身份作为主号</option>
                                                {identities
                                                    .filter(candidate => candidate.id !== identity.id)
                                                    .map(candidate => (
                                                        <option key={candidate.id} value={candidate.id}>
                                                            与「{candidate.name}」属于同一个人
                                                        </option>
                                                    ))}
                                            </select>
                                            <p className="menu-desc mt-2">
                                                这里只确认皮下是同一个人，不会自动让任何角色识破，也不会自动揭露对方马甲。
                                            </p>
                                            {!identity.identityGroupId && userGroupMembers.length > 1 && (
                                                <p className="menu-desc mt-1 font-medium">
                                                    当前是主号；已连接：{userGroupMembers.filter(member => member.id !== identity.id).map(member => member.name).join("、")}
                                                </p>
                                            )}
                                        </div>

                                        {userGroupMembers.length > 1 && characterGroups.length > 0 && (
                                            <div className="rounded-xl border border-[var(--c-panel-border)] bg-[var(--c-panel-bg)] p-3">
                                                <div className="ts-12 font-bold">掉皮 / 知情关系</div>
                                                <p className="menu-desc mt-1">
                                                    默认全部保密。剧情真正掉皮后，再打开对应开关。
                                                </p>
                                                <div className="mt-3 flex flex-col gap-3">
                                                    {characterGroups.map(group => {
                                                        const characterRoot = resolveCharacterIdentityRootId(group[0].id, group);
                                                        const characterLabel = group.map(character => character.name).join(" / ");
                                                        const characterKnows = doesCharacterKnowUserAliases(characterRoot, identity.id);
                                                        const userKnows = doesUserKnowCharacterAliases(identity.id, characterRoot);
                                                        return (
                                                            <div key={characterRoot} className="rounded-lg border border-[var(--c-panel-border)] p-3">
                                                                <div className="ts-12 font-semibold">{characterLabel}</div>
                                                                <label className="mt-2 flex items-start gap-2 ts-11 leading-relaxed">
                                                                    <input
                                                                        type="checkbox"
                                                                        checked={characterKnows}
                                                                        onChange={event => {
                                                                            setCharacterKnowsUserAliases(characterRoot, identity.id, event.target.checked);
                                                                            setKnowledgeVersion(value => value + 1);
                                                                        }}
                                                                    />
                                                                    <span>对方已识破：他知道「{userGroupMembers.map(member => member.name).join(" / ")}」是同一个人</span>
                                                                </label>
                                                                <label className="mt-2 flex items-start gap-2 ts-11 leading-relaxed">
                                                                    <input
                                                                        type="checkbox"
                                                                        checked={userKnows}
                                                                        onChange={event => {
                                                                            setUserKnowsCharacterAliases(identity.id, characterRoot, event.target.checked);
                                                                            setKnowledgeVersion(value => value + 1);
                                                                        }}
                                                                    />
                                                                    <span>我已识破：我知道「{characterLabel}」是同一个人</span>
                                                                </label>
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            </div>
                                        )}
                                    </>
                                )
                            })()}
                        </div>
                    </div>
                </div>
            )}

            {confirmDeleteId && (
                <ConfirmDialog
                    title="确认删除？"
                    message="删除身份卡片后无法恢复。是否继续？"
                    icon={AlertCircle}
                    variant="danger"
                    confirmLabel="确认删除"
                    cancelLabel="取消"
                    onConfirm={() => {
                        removeIdentity(confirmDeleteId);
                        setConfirmDeleteId(null);
                    }}
                    onCancel={() => setConfirmDeleteId(null)}
                />
            )}
        </div>
    );
}
