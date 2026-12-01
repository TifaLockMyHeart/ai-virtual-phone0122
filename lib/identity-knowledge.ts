import type { Character } from "./character-types";
import { loadCharacters } from "./character-storage";
import { getCharacterIdentityMembers, resolveCharacterIdentityRootId } from "./character-identity";
import { loadUserIdentities } from "./settings-storage";
import { getUserIdentityMembers, resolveUserIdentityRootId, type UserIdentityAccount } from "./user-identity-group";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";

const IDENTITY_KNOWLEDGE_KEY = "ai_phone_identity_knowledge_v1";
registerKvMigration(IDENTITY_KNOWLEDGE_KEY);

type IdentityKnowledgeState = {
    characterKnowsUser: string[];
    userKnowsCharacter: string[];
};

function loadState(): IdentityKnowledgeState {
    if (typeof window === "undefined") return { characterKnowsUser: [], userKnowsCharacter: [] };
    try {
        const raw = kvGet(IDENTITY_KNOWLEDGE_KEY);
        if (!raw) return { characterKnowsUser: [], userKnowsCharacter: [] };
        const parsed = JSON.parse(raw) as Partial<IdentityKnowledgeState>;
        return {
            characterKnowsUser: Array.isArray(parsed.characterKnowsUser) ? parsed.characterKnowsUser : [],
            userKnowsCharacter: Array.isArray(parsed.userKnowsCharacter) ? parsed.userKnowsCharacter : [],
        };
    } catch {
        return { characterKnowsUser: [], userKnowsCharacter: [] };
    }
}

function saveState(state: IdentityKnowledgeState): void {
    if (typeof window === "undefined") return;
    kvSet(IDENTITY_KNOWLEDGE_KEY, JSON.stringify(state));
}

function pairKey(characterId: string, userIdentityId: string): string {
    const characterRoot = resolveCharacterIdentityRootId(characterId);
    const userRoot = resolveUserIdentityRootId(userIdentityId);
    return `${characterRoot}::${userRoot}`;
}

function updateSet(field: keyof IdentityKnowledgeState, key: string, known: boolean): void {
    const state = loadState();
    const values = new Set(state[field]);
    if (known) values.add(key);
    else values.delete(key);
    state[field] = Array.from(values);
    saveState(state);
}

export function doesCharacterKnowUserAliases(characterId: string, userIdentityId: string): boolean {
    return loadState().characterKnowsUser.includes(pairKey(characterId, userIdentityId));
}

export function setCharacterKnowsUserAliases(characterId: string, userIdentityId: string, known: boolean): void {
    updateSet("characterKnowsUser", pairKey(characterId, userIdentityId), known);
}

export function doesUserKnowCharacterAliases(userIdentityId: string, characterId: string): boolean {
    return loadState().userKnowsCharacter.includes(pairKey(characterId, userIdentityId));
}

export function setUserKnowsCharacterAliases(userIdentityId: string, characterId: string, known: boolean): void {
    updateSet("userKnowsCharacter", pairKey(characterId, userIdentityId), known);
}

export function listCharacterAliasGroups(characters: Character[] = loadCharacters()): Character[][] {
    const grouped = new Map<string, Character[]>();
    for (const character of characters) {
        const rootId = resolveCharacterIdentityRootId(character.id, characters);
        const group = grouped.get(rootId) ?? [];
        group.push(character);
        grouped.set(rootId, group);
    }
    return Array.from(grouped.values()).filter(group => group.length > 1);
}

export function formatSecretIdentityContext(characterId: string, userIdentityId?: string): string {
    if (!userIdentityId) return "";
    const characters = loadCharacters();
    const identities = loadUserIdentities() as UserIdentityAccount[];
    const characterMembers = getCharacterIdentityMembers(characterId, characters);
    const userMembers = getUserIdentityMembers(userIdentityId, identities);
    if (characterMembers.length <= 1 && identities.length <= 1) return "";

    const currentCharacter = characters.find(character => character.id === characterId);
    const currentUser = identities.find(identity => identity.id === userIdentityId);
    const lines = ["【秘密身份知情状态｜必须遵守】"];

    if (identities.length > 1) {
        lines.push(`当前聊天对象的公开身份是「${currentUser?.name ?? "当前身份"}」。你对每个公开身份的认识、关系、好感与经历都必须分别归档；切换聊天对象不等于换世界，也不等于清空你作为同一真人的记忆。`);
        lines.push("你可以在皮下记得自己与其他独立人物发生过什么，但不得把其他人物的私密经历归因给当前对象，也不得把其他聊天框当作当前聊天的公开前文。");
    }

    if (userMembers.length > 1) {
        const aliases = userMembers.map(identity => identity.name).join("、");
        if (doesCharacterKnowUserAliases(characterId, userIdentityId)) {
            lines.push(`你已经确认对方的身份「${aliases}」属于同一个人；可以把这些身份下与你发生的经历联系起来，但仍按对方当前使用的身份「${currentUser?.name ?? "当前身份"}」称呼和互动。`);
        } else {
            lines.push(`对方当前公开身份是「${currentUser?.name ?? "当前身份"}」。你尚不知道「${aliases}」属于同一个人，必须把这些身份当作彼此独立的人；不得推断、暗示或调用其他身份的私密经历来对待当前身份。`);
        }
    }

    if (characterMembers.length > 1) {
        const aliases = characterMembers.map(character => character.name).join("、");
        if (doesUserKnowCharacterAliases(userIdentityId, characterId)) {
            lines.push(`对方已经确认你的身份「${aliases}」属于同一个人；你无需继续假装彼此无关，但当前仍以「${currentCharacter?.name ?? "当前账号"}」的公开身份和口吻行动。`);
        } else {
            lines.push(`对方尚未确认你的身份「${aliases}」属于同一个人，当前默认处于藏皮状态。`);
            lines.push(`其他账号的聊天与经历只是你的皮下共享记忆，不是「${currentCharacter?.name ?? "当前账号"}」这个聊天框的公开前文。回复必须优先承接当前账号自己的消息；不得直接回答、追问、引用或补充另一账号刚谈过的内容，也不得用只有另一账号才知道的私密事实主动开启话题。`);
            lines.push("即使对方在所有账号中使用的是同一个公开身份，也只代表你知道对方是谁，不代表对方已经识破你的多个账号；这两个方向必须分开判断。");
            lines.push("若对方根据朋友圈、语气或其他线索明确试探、认出或质问你的身份，你可以按人设和当前关系否认、装傻、回避、试探或承认。你也可以在剧情动机充分时主动揭露，但必须是一次有意识、明确的剧情选择，不能因顺嘴续接共享记忆而意外掉皮。");
        }
    }

    lines.push("同一真人拥有多个账号时，皮下记忆属于同一个人；公开发言仍必须服从当前账号的人设、当前聊天框和掉马状态。");
    lines.push("知情状态只以这里记录为准；相似语气、巧合或模型自身推测不能自动视为掉皮。");
    return lines.join("\n");
}
