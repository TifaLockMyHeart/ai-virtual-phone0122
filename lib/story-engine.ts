import { loadCharacters } from "./character-storage";
import {
  loadBindingConfig,
  loadApiConfigs,
  loadPresets,
  loadRegexes,
  loadWorldBooks,
  resolveBinding,
  resolveUserIdentity,
} from "./settings-storage";
import type { ApiConfig, PresetConfig, RegexConfig, WorldBookConfig } from "./settings-types";
import { assemblePromptPayload, type LLMMessage } from "./llm-prompt-assembler";
import { previewMessagesForApi, sendLLMRequestPreferStream, ChatEngineError } from "./chat-engine";
import { loadMemoryConfig } from "./memory-storage";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { prepareShortTermContext } from "./short-term-assembler";
import { buildCalendarScheduleMarker, getCurrentCalendarScheduleForPrompt } from "./calendar-storage";
import { getWeekStartIso } from "./calendar-utils";
import { parseStoryResponse } from "./story-parser";
import { STORY_PARSER_VERSION } from "./story-parser";
import {
  loadStoryMessages,
  replaceStoryMessages,
  type StoryCanonMode,
  type StoryContextMode,
  type StoryMessage,
} from "./story-storage";
import type { ChatMessage } from "./chat-storage";
import { MacroEngine } from "./macro-engine";

const DEFAULT_STORY_FOLD_TAGS = "think,thinking,summary";
const DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS = "think,thinking";
const MAX_PRIOR_STORY_SUMMARIES = 20;
const MAX_PRIOR_STORY_SUMMARY_CHARS = 10_000;

export type StoryGenerationResult = {
  rawText: string;
  renderedText: string;
  storySummary: string;
  regexSignature: string;
  parserVersion: number;
  promptMessages: LLMMessage[];
  model: string;
  presetName: string;
};

export type StoryPreviewResult = {
  messages: LLMMessage[];
  characterName: string;
  model: string;
  presetName: string;
};

function escapeTagName(tag: string): string {
  return tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripContextExcludedTags(text: string, excludedTags?: string): string {
  const tags = Array.from(new Set((excludedTags ?? DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS).split(",").map(t => t.trim()).filter(Boolean)));
  if (tags.length === 0) return text;

  const tagAlternation = tags.map(escapeTagName).join("|");
  const rx = new RegExp(`<(${tagAlternation})>[\\s\\S]*?<\\/\\1>`, "gi");
  return text.replace(rx, "").replace(/\n{3,}/g, "\n\n").trim();
}

function toHistoryMessage(message: StoryMessage, contextExcludedTags?: string): ChatMessage {
  return {
    id: message.id,
    sessionId: message.sessionId,
    role: message.role,
    content: stripContextExcludedTags(message.rawContent, contextExcludedTags),
    status: "sent",
    createdAt: message.createdAt,
  };
}

/**
 * Story sessions can contain many complete long-form extras. Sending every old
 * 8k chapter again quickly creates an enormous request, so each session chooses
 * an explicit history window. Stored system rows are generation errors/notices,
 * never story canon, and are always excluded from the next prompt.
 */
export function selectStoryContextHistory(
  history: StoryMessage[],
  contextMode: StoryContextMode = "recent4",
): StoryMessage[] {
  const canonHistory = history.filter((message) => message.role !== "system");
  if (contextMode === "full") return canonHistory;

  const userIndices: number[] = [];
  canonHistory.forEach((message, index) => {
    if (message.role === "user") userIndices.push(index);
  });
  if (userIndices.length === 0) return [];

  const retainedUserTurns = contextMode === "single" ? 1 : 4;
  const firstRetainedUser = userIndices[Math.max(0, userIndices.length - retainedUserTurns)];
  return canonHistory.slice(firstRetainedUser);
}

function compactStorySummary(text: string, maxLength = 600): string {
  const compact = text
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[#>*_`-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return "";
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}…` : compact;
}

/**
 * Keep continuity without resending every old long-form chapter. Summaries for
 * turns whose full assistant output is already selected are omitted to avoid
 * duplication. The newest summaries win when the compact budget is reached.
 */
export function buildPriorStorySummaryDigest(
  history: StoryMessage[],
  selectedHistory: StoryMessage[],
  contextMode: StoryContextMode,
): string {
  if (contextMode === "full") return "";

  const selectedIds = new Set(selectedHistory.map((message) => message.id));
  const summaries: string[] = [];
  let totalChars = 0;

  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index];
    if (message.role !== "assistant" || selectedIds.has(message.id) || !message.storySummary) continue;
    const compact = compactStorySummary(message.storySummary);
    if (!compact) continue;
    if (summaries.length >= MAX_PRIOR_STORY_SUMMARIES) break;
    if (summaries.length > 0 && totalChars + compact.length > MAX_PRIOR_STORY_SUMMARY_CHARS) break;
    summaries.push(compact);
    totalChars += compact.length;
  }

  if (summaries.length === 0) return "";
  return [
    "<prior_story_summaries>",
    "【较早剧情摘要】以下只用于延续共同经历、关系变化和人物状态，不是本轮逐字指令。",
    ...summaries.reverse().map((summary, index) => `${index + 1}. ${summary}`),
    "</prior_story_summaries>",
  ].join("\n");
}

function resolveStoryConfigs(characterId: string): {
  apiConfig: ApiConfig;
  preset: PresetConfig | null;
  regexes: RegexConfig[];
  worldBooks: WorldBookConfig[];
  regexSignature: string;
  summaryTag: string;
} {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }

  const bindings = loadBindingConfig();
  const activeSlot = resolveBinding(bindings, characterId, "story");
  if (!activeSlot.apiConfigId) {
    throw new ChatEngineError(`No API Configuration bound for ${character.name}. Please go to Settings -> 绑定管理 -> 剧情 to assign one.`);
  }

  const apiConfig = loadApiConfigs().find((config) => config.id === activeSlot.apiConfigId);
  if (!apiConfig) {
    throw new ChatEngineError(`API Configuration not found for ${character.name}.`);
  }

  const presets = loadPresets();
  let preset = activeSlot.presetId ? presets.find((item) => item.id === activeSlot.presetId) || null : null;
  if (!preset) {
    preset = presets.find((item) => item.builtIn) ?? null;
  }

  const allRegexes = loadRegexes();
  const charBinding = bindings.characterBindings.find((item) => item.characterId === characterId);
  const storyOverrideRegexIds = charBinding?.appOverrides.story?.regexIds;
  const regexIds = storyOverrideRegexIds && storyOverrideRegexIds.length > 0
    ? storyOverrideRegexIds
    : activeSlot.regexIds || [];
  const regexes = regexIds
    .map((id) => allRegexes.find((regex) => regex.id === id))
    .filter(Boolean) as RegexConfig[];

  const allWorldBooks = loadWorldBooks();
  const worldBooks = (activeSlot.worldBookIds || [])
    .map((id) => allWorldBooks.find((worldBook) => worldBook.id === id))
    .filter(Boolean) as WorldBookConfig[];
  const summaryTag = preset?.story_summary_tag?.trim() || "summary";

  return {
    apiConfig,
    preset,
    regexes,
    worldBooks,
    regexSignature: [...regexes.map((regex) => `${regex.id}:${regex.updatedAt}`), `summary:${summaryTag}`].join("|"),
    summaryTag,
  };
}

export function getStoryRenderSignature(characterId: string): { regexSignature: string; parserVersion: number; regexes: RegexConfig[] } {
  const { regexSignature, regexes } = resolveStoryConfigs(characterId);
  return {
    regexSignature,
    parserVersion: STORY_PARSER_VERSION,
    regexes,
  };
}

export async function generateStoryCompletion(
  characterId: string,
  history: StoryMessage[],
  options?: {
    sessionFoldTags?: string;
    sessionContextExcludedTags?: string;
    sessionContextMode?: StoryContextMode;
    canonMode?: StoryCanonMode;
    signal?: AbortSignal;
  },
): Promise<StoryGenerationResult> {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }

  const { apiConfig, preset, regexes, worldBooks, regexSignature, summaryTag } = resolveStoryConfigs(characterId);
  const effectiveFoldTags = options?.sessionFoldTags?.trim() || DEFAULT_STORY_FOLD_TAGS;
  const effectiveContextExcludedTags = options?.sessionContextExcludedTags?.trim() || DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS;
  const llmMessages = await buildStoryPromptMessages(
    characterId,
    history,
    preset,
    regexes,
    worldBooks,
    effectiveContextExcludedTags,
    options?.canonMode ?? "mainline",
    options?.sessionContextMode ?? "recent4",
  );

  const userIdentity = resolveUserIdentity(characterId, "story");
  const macroEngine = new MacroEngine(character.name, userIdentity?.name ?? "用户");

  // 剧情一次生成很长：优先流式，避免 iOS Safari 约 60 秒无数据就断开（见 sendLLMRequestPreferStream）
  const rawOutput = await sendLLMRequestPreferStream(apiConfig, preset, llmMessages, regexes, {
    characterName: character.name,
  }, { skipOutputRegex: true, includeReasoning: true, appId: "story", appTags: ["story"], signal: options?.signal });

  const parsed = parseStoryResponse(rawOutput, regexes, {
    summaryTag,
    foldTags: effectiveFoldTags,
    macroEngine,
    activeTags: ["story"],
  });
  return {
    rawText: parsed.rawText,
    renderedText: parsed.renderedText,
    storySummary: parsed.summaryText,
    regexSignature,
    parserVersion: STORY_PARSER_VERSION,
    promptMessages: llmMessages,
    model: apiConfig.defaultModel,
    presetName: preset?.name || "默认预设",
  };
}

async function buildStoryPromptMessages(
  characterId: string,
  history: StoryMessage[],
  preset: PresetConfig | null,
  regexes: RegexConfig[],
  worldBooks: WorldBookConfig[],
  contextExcludedTags: string = DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS,
  canonMode: StoryCanonMode = "mainline",
  contextMode: StoryContextMode = "recent4",
): Promise<LLMMessage[]> {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }

  const userIdentity = resolveUserIdentity(characterId, "story");
  const selectedHistory = selectStoryContextHistory(history, contextMode);
  const priorStorySummaryDigest = buildPriorStorySummaryDigest(history, selectedHistory, contextMode);
  const historyMessages = selectedHistory.map((message) => toHistoryMessage(message, contextExcludedTags));
  const memConfig = loadMemoryConfig();
  const { recentBlocks, truncatedHistory, wbActivationContext, unifiedRecentItems } = prepareShortTermContext(characterId, "story", {
    userName: userIdentity?.name ?? "用户",
    userIdentityId: userIdentity?.id,
    history: historyMessages,
    // Parallel stories still need the established voices, intimacy and shared
    // emotional history. The canon boundary below marks reality data as
    // characterization reference rather than literal AU facts.
    excludeMainlineTimeline: false,
  });

  const storyActivationContext = historyMessages.slice(-10).map(message => message.content).join("\n");
  const activationContext = [wbActivationContext, priorStorySummaryDigest, storyActivationContext].filter(Boolean).join("\n");
  const [memories, coreMemories] = await Promise.all([
    retrieveMemoriesForPrompt(characterId, activationContext, memConfig, userIdentity?.id).catch(() => null),
    retrieveCoreMemoriesForPrompt(characterId, memConfig, userIdentity?.id).catch(() => null),
  ]);

  const now = new Date();

  const messages = assemblePromptPayload({
    character,
    history: truncatedHistory,
    preset,
    worldBooks,
    regexes,
    userIdentity,
    appId: "story",
    scheduleSummary: canonMode === "mainline" ? buildCalendarScheduleMarker("character", characterId, getWeekStartIso(now)) : "",
    currentSchedule: canonMode === "mainline" ? getCurrentCalendarScheduleForPrompt("character", characterId, now) : "",
    coreMemories: coreMemories ? formatCoreMemories(coreMemories) : "",
    longTermMemories: memories ? formatLongTermMemories(memories) : "",
    worldBookActivationContext: activationContext,
    recentBlocks,
    unifiedRecentItems,
  });

  if (priorStorySummaryDigest) {
    messages.push({
      role: "system",
      content: priorStorySummaryDigest,
      _debugMeta: { marker: "priorStorySummaries", depth: 0, order: Number.MAX_SAFE_INTEGER - 1 },
    });
  }

  messages.push({
    role: "system",
    content: canonMode === "parallel"
      ? [
        "<story_canon_boundary>",
        "【剧情归属：平行世界】这是与现实主线完全隔离的独立故事线。",
        "现实聊天、朋友圈、日记及长期/核心记忆仅作为角色性格、说话习惯、亲密程度、情感逻辑与两人相处质感的参考。",
        "不得把参考资料中的现实身份、地点、职业、日程或具体事件直接偷渡为本世界已发生事实；本平行剧情明确建立的事实与较早剧情摘要才属于本世界连续经历。",
        "角色的基础人设、性格和已启用世界书仍然有效；除非本会话明确改写背景，不得用‘平行世界’作为失忆、疏离或 OOC 的理由。",
        "本故事不会让现实主线中的角色或用户凭空知情，也不得暗示本段必然发生在现实中。",
        "</story_canon_boundary>",
      ].join("\n")
      : [
        "<story_canon_boundary>",
        "【剧情归属：现实主线】这是角色与用户共同主线中真实发生的长篇叙事。",
        "必须延续已注入的现实聊天、朋友圈、日记、日程、记忆和既有关系；本轮摘要会回流主线，因此不得写成梦、假设、平行世界或无后果番外。",
        "叙事正文与普通聊天不是同一种显示形式，但其中实际发生的事件属于同一条主线。",
        "</story_canon_boundary>",
      ].join("\n"),
    _debugMeta: { marker: "storyCanonBoundary", depth: 0, order: Number.MAX_SAFE_INTEGER },
  });
  return messages;
}

export async function previewStoryPromptPayload(
  characterId: string,
  history: StoryMessage[],
  options?: {
    sessionContextExcludedTags?: string;
    sessionContextMode?: StoryContextMode;
    canonMode?: StoryCanonMode;
  },
): Promise<StoryPreviewResult> {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }
  const { apiConfig, preset, regexes, worldBooks } = resolveStoryConfigs(characterId);
  const effectiveContextExcludedTags = options?.sessionContextExcludedTags?.trim() || DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS;
  const llmMessages = await buildStoryPromptMessages(
    characterId,
    history,
    preset,
    regexes,
    worldBooks,
    effectiveContextExcludedTags,
    options?.canonMode ?? "mainline",
    options?.sessionContextMode ?? "recent4",
  );
  return {
    messages: previewMessagesForApi(apiConfig, preset, llmMessages),
    characterName: character.name,
    model: apiConfig.defaultModel,
    presetName: preset?.name || "默认预设",
  };
}

export function rebuildStorySessionRenderCache(characterId: string, sessionId: string, options?: { sessionFoldTags?: string }): StoryMessage[] {
  const { regexSignature, parserVersion } = getStoryRenderSignature(characterId);
  const { regexes, summaryTag } = resolveStoryConfigs(characterId);
  const effectiveFoldTags = options?.sessionFoldTags?.trim() || DEFAULT_STORY_FOLD_TAGS;

  const character = loadCharacters().find((c) => c.id === characterId);
  const userIdentity = resolveUserIdentity(characterId, "story");
  const macroEngine = new MacroEngine(character?.name ?? "", userIdentity?.name ?? "用户");

  const rebuilt = loadStoryMessages(sessionId).map((message) => {
    if (message.role !== "assistant") {
      return {
        ...message,
        renderedContent: message.renderedContent || message.rawContent,
        regexSignature,
        parserVersion,
      };
    }
    const parsed = parseStoryResponse(message.rawContent, regexes, {
      summaryTag,
      foldTags: effectiveFoldTags,
      macroEngine,
      activeTags: ["story"],
    });
    return {
      ...message,
      renderedContent: parsed.renderedText,
      storySummary: parsed.summaryText || message.storySummary,
      regexSignature,
      parserVersion,
    };
  });
  replaceStoryMessages(sessionId, rebuilt);
  return rebuilt;
}
