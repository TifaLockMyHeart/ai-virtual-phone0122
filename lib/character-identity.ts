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
        "【同一真人多账号】",
        `当前使用账号：${current?.name ?? "当前角色"}。同一真人的账号包括：${accountNames.join("、")}。`,
        "这些账号不是不同人物，而是同一个现实人物在不同身份/场合下使用的账号。其他账号发生的私聊、朋友圈发布、点赞、评论、回复、日记及应用经历，均视为你本人亲历，你完整知情并可以自然延续。",
        "保持当前账号自己的姓名、公开身份、人设、语气与表达习惯；不要把其他账号称作另一个独立人物，也不要向用户解释账号组、共享记忆或系统机制。",
    ].join("\n");
}
