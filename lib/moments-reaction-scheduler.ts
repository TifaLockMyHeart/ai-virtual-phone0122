import { loadCharacters } from "./character-storage";
import { resolveCharacterIdentityRootId } from "./character-identity";
import { isMomentRealCharacterAllowedForPost } from "./character-world-storage";
import { loadChatContacts } from "./chat-storage";
import {
    addPendingReaction,
    loadAIMomentSchedule,
    loadMomentsConfig,
    loadPendingReactions,
    saveAIMomentSchedule,
    savePendingReactions,
    type MomentsInteractionConfig,
} from "./moments-storage";
import type { MomentPost, PendingMomentReactionItem, PendingReaction } from "./moments-types";

function jitteredMs(value: number, unitMs: number, ratio = 0.1): number {
    const safe = Math.max(0, value);
    const factor = 1 - ratio + Math.random() * ratio * 2;
    return Math.max(250, safe * unitMs * factor);
}

function shuffled<T>(items: T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

/** Schedule independent like/comment decisions from real contacts for any new post. */
export function scheduleRealCharacterReactions(post: MomentPost): void {
    const config = loadMomentsConfig();
    const characters = loadCharacters();
    const byId = new Map(characters.map(character => [character.id, character]));
    const authorRootId = post.authorType === "character"
        ? resolveCharacterIdentityRootId(post.authorId, characters)
        : null;

    const candidates = shuffled(loadChatContacts()
        .filter(contact => post.visibility.includes(contact.characterId))
        .filter(contact => {
            if (post.authorType !== "character") return true;
            if (resolveCharacterIdentityRootId(contact.characterId, characters) === authorRootId) return false;
            return isMomentRealCharacterAllowedForPost(post, contact.characterId, post.authorId);
        })
        .map(contact => byId.get(contact.characterId))
        .filter((character): character is NonNullable<typeof character> => Boolean(character))
        .map(character => ({
            character,
            shouldComment: Math.random() < config.commentProb,
            shouldLike: Math.random() < config.likeProb,
        }))
        .filter(candidate => candidate.shouldComment || candidate.shouldLike));

    let fireAt = Date.now() + jitteredMs(config.firstCommentDelaySec, 1_000, 0.1);
    for (const candidate of candidates) {
        addPendingReaction({
            type: "character_reaction",
            postId: post.id,
            characterId: candidate.character.id,
            fireAt,
            shouldComment: candidate.shouldComment,
            shouldLike: candidate.shouldLike,
        });
        fireAt += jitteredMs(config.commentGapSec, 1_000, 0.15);
    }
}

/** Character-authored posts get a separate temporary-NPC generation pass. */
export function scheduleNpcReactionGeneration(post: MomentPost, characterId: string): void {
    const config = loadMomentsConfig();
    addPendingReaction({
        type: "npc_reaction",
        postId: post.id,
        characterId,
        fireAt: Date.now() + jitteredMs(config.npcReactionDelayMin, 60_000, 0.1),
    });
}

/** Persist a generated batch as individually visible items instead of dumping it into the feed. */
export function scheduleNpcReactionItems(post: MomentPost, items: PendingMomentReactionItem[]): void {
    if (items.length === 0) return;
    const config = loadMomentsConfig();
    const now = Date.now();
    let commentFireAt = now + 250;
    let likeFireAt = now + Math.min(5_000, Math.max(750, config.commentGapSec * 250));
    for (const item of items.filter(candidate => candidate.kind === "comment")) {
        addPendingReaction({
            type: "npc_reaction_item",
            postId: post.id,
            characterId: post.authorId,
            fireAt: commentFireAt,
            reactionItem: item,
        });
        commentFireAt += jitteredMs(config.commentGapSec, 1_000, 0.15);
    }
    for (const item of items.filter(candidate => candidate.kind === "like")) {
        addPendingReaction({
            type: "npc_reaction_item",
            postId: post.id,
            characterId: post.authorId,
            fireAt: likeFireAt,
            reactionItem: item,
        });
        likeFireAt += jitteredMs(Math.min(15, Math.max(3, config.commentGapSec * 0.25)), 1_000, 0.2);
    }
}

function groupAndReschedule(
    tasks: PendingReaction[],
    matches: (task: PendingReaction) => boolean,
    firstDelayMs: () => number,
    gapMs: () => number,
): void {
    const groups = new Map<string, PendingReaction[]>();
    for (const task of tasks.filter(matches)) {
        const group = groups.get(task.postId) ?? [];
        group.push(task);
        groups.set(task.postId, group);
    }
    for (const group of groups.values()) {
        group.sort((a, b) => a.fireAt - b.fireAt);
        let fireAt = Date.now() + firstDelayMs();
        for (const task of group) {
            task.fireAt = fireAt;
            fireAt += gapMs();
        }
    }
}

/** Apply timing slider changes to tasks that have not fired yet. */
export function reschedulePendingMomentTasks(
    previous: MomentsInteractionConfig,
    next: MomentsInteractionConfig,
): void {
    const tasks = loadPendingReactions();
    let changed = false;

    if (previous.npcReactionDelayMin !== next.npcReactionDelayMin) {
        for (const task of tasks) {
            if (task.type !== "npc_reaction") continue;
            task.fireAt = Date.now() + jitteredMs(next.npcReactionDelayMin, 60_000, 0.1);
            changed = true;
        }
    }

    if (previous.firstCommentDelaySec !== next.firstCommentDelaySec
        || previous.commentGapSec !== next.commentGapSec) {
        groupAndReschedule(
            tasks,
            task => task.type === "character_reaction" || task.type === "ai_comment",
            () => jitteredMs(next.firstCommentDelaySec, 1_000, 0.1),
            () => jitteredMs(next.commentGapSec, 1_000, 0.15),
        );
        groupAndReschedule(
            tasks,
            task => task.type === "npc_reaction_item" && task.reactionItem?.kind === "comment",
            () => 250,
            () => jitteredMs(next.commentGapSec, 1_000, 0.15),
        );
        groupAndReschedule(
            tasks,
            task => task.type === "npc_reaction_item" && task.reactionItem?.kind === "like",
            () => Math.min(5_000, Math.max(750, next.commentGapSec * 250)),
            () => jitteredMs(Math.min(15, Math.max(3, next.commentGapSec * 0.25)), 1_000, 0.2),
        );
        changed = true;
    }

    if (previous.replyDelaySec !== next.replyDelaySec) {
        for (const task of tasks) {
            if (task.type !== "character_reply" && task.type !== "npc_reply") continue;
            task.fireAt = Date.now() + jitteredMs(next.replyDelaySec, 1_000, 0.15);
            changed = true;
        }
    }

    if (changed) savePendingReactions(tasks);

    if (previous.postIntervalMinHours !== next.postIntervalMinHours
        || previous.postIntervalMaxHours !== next.postIntervalMaxHours) {
        const schedules = loadAIMomentSchedule();
        const range = Math.max(0, next.postIntervalMaxHours - next.postIntervalMinHours);
        for (const schedule of schedules) {
            schedule.nextPostAfter = Date.now()
                + (next.postIntervalMinHours + Math.random() * range) * 60 * 60 * 1_000;
        }
        saveAIMomentSchedule(schedules);
    }
}

/** On foreground, show one overdue item now and keep the rest naturally spaced. */
export function staggerOverdueMomentTasks(): void {
    const tasks = loadPendingReactions();
    const now = Date.now();
    const config = loadMomentsConfig();
    const overdue = tasks.filter(task =>
        task.fireAt <= now
        && (task.type === "npc_reaction_item" || task.type === "character_reaction" || task.type === "ai_comment")
    );
    if (overdue.length <= 1) return;

    const overdueIds = new Set(overdue.map(task => task.id));
    const groups = new Map<string, PendingReaction[]>();
    for (const task of overdue) {
        // Comments from both pipelines share one visible lane. Likes have no
        // per-item timestamp in the UI and can advance independently.
        const lane = task.type === "npc_reaction_item" && task.reactionItem?.kind === "like"
            ? `${task.postId}:like`
            : `${task.postId}:comment`;
        const group = groups.get(lane) ?? [];
        group.push(task);
        groups.set(lane, group);
    }
    for (const [lane, group] of groups) {
        group.sort((a, b) => a.fireAt - b.fireAt);
        let fireAt = now;
        for (const task of group) {
            task.fireAt = fireAt;
            fireAt += lane.endsWith(":like")
                ? jitteredMs(Math.min(15, Math.max(3, config.commentGapSec * 0.25)), 1_000, 0.2)
                : jitteredMs(config.commentGapSec, 1_000, 0.15);
        }
    }
    if (overdueIds.size > 0) savePendingReactions(tasks);
}
