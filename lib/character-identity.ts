import type { Character } from "./character-types";
import { loadCharacters } from "./character-storage";

export function resolveCharacterIdentityRootId(
    characterId: string,
    characters: Character[] = loadCharacters(),
): string {
    const byId = new Map(characters.map(character => [character.id, character]));
    const visited = new Set<string>();
    let currentId = characterId;
    while (!visited.has(currentId)) {
        visited.add(currentId);
        const nextId = byId.get(currentId)?.identityGroupId?.trim();
        if (!nextId || nextId === currentId) return currentId;
        currentId = nextId;
    }
    return currentId;
}

export function getCharacterIdentityMembers(
    characterId: string,
    characters: Character[] = loadCharacters(),
): Character[] {
    const rootId = resolveCharacterIdentityRootId(characterId, characters);
    return characters
        .filter(character => resolveCharacterIdentityRootId(character.id, characters) === rootId)
        .sort((a, b) => {
            if (a.id === characterId) return -1;
            if (b.id === characterId) return 1;
            if (a.id === rootId) return -1;
            if (b.id === rootId) return 1;
            return a.createdAt.localeCompare(b.createdAt);
        });
}

export function formatCharacterIdentityContext(
    characterId: string,
    characters: Character[] = loadCharacters(),
): string {
    const members = getCharacterIdentityMembers(characterId, characters);
    if (members.length <= 1) return "";
    const current = members.find(member => member.id === characterId);
    const accountNames = members.map(member =>
        member.id === characterId ? `${member.name}（当前账号）` : member.name
    );
    return [
        "【同一真人多账号｜皮下记忆共享，公开聊天隔离】",
        `当前使用账号：${current?.name ?? "当前角色"}。同一真人的账号包括：${accountNames.join("、")}。`,
        "这些账号属于同一个现实人物，因此你在皮下完整知道所有账号经历；共享的是你的内在记忆，不是把不同账号的聊天窗口合并成同一段对话。",
        "回复时必须首先承接当前账号自己的聊天记录、公开身份和关系进度。其他账号的私聊、线下经历和应用经历只能作为皮下背景影响你的判断与情绪，不能被当前账号直接续接、引用或表现成曾经公开聊过。",
        "如果当前账号刚重新加回好友、刚建立会话或本账号没有相关前文，必须按当前账号的关系状态自然开场；严禁拿另一个账号最近的消息填补当前窗口的空白。",
        "保持当前账号自己的姓名、公开身份、人设、语气与表达习惯；不要把其他账号称作另一个独立人物，也不要向对方解释账号组、共享记忆或系统机制。",
    ].join("\n");
}
