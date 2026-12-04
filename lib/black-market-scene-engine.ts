import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import type { ChatMessage } from "./chat-storage";
import { buildCalendarScheduleMarker } from "./calendar-storage";
import { getWeekStartIso } from "./calendar-utils";
import { ChatEngineError, sendLLMRequestPreferStream } from "./chat-engine";
import { assemblePromptPayload, type LLMMessage } from "./llm-prompt-assembler";
import { MacroEngine, postProcessTrim } from "./macro-engine";
import { loadMemoryConfig, incrementEventCounter } from "./memory-storage";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { maybeRunSummarization } from "./memory-summarizer";
import { prepareShortTermContext } from "./short-term-assembler";
import {
  appendBlackMarketSceneMessage,
  endBlackMarketSceneSession,
  getBlackMarketSceneSession,
  loadBlackMarketState,
  recordBlackMarketTheaterProjectionEvent,
} from "./black-market-storage";
import type { BlackMarketOwnedTheater, BlackMarketSceneMessage, BlackMarketSceneSession, BlackMarketTheaterTemplate } from "./black-market-types";
import {
  loadApiConfigs,
  loadBindingConfig,
  loadPresets,
  loadRegexes,
  loadWorldBooks,
  resolveBinding,
  resolveUserIdentity,
} from "./settings-storage";
import type { ApiConfig, BindingSlot, PresetConfig, RegexConfig, WorldBookConfig } from "./settings-types";
import { simpleLLMCallPreferStream } from "./simple-llm-stream";
import { settleRelationshipEvent } from "./relationship-event-settlement";

type SceneConfigs = {
  character: Character;
  apiConfig: ApiConfig;
  preset: PresetConfig | null;
  regexes: RegexConfig[];
  worldBooks: WorldBookConfig[];
};

const BLACK_MARKET_BINDING_APP_ID = "black_market_theater";
const BLACK_MARKET_PROMPT_APP_ID = "black_market_theater";
const BLACK_MARKET_PROMPT_TAGS = ["black_market_theater"];

export type BlackMarketSceneGenerationResult = {
  session: BlackMarketSceneSession;
  reply: string;
  promptMessages: LLMMessage[];
  model: string;
  presetName: string;
};

export type BlackMarketSceneSummaryResult = {
  session: BlackMarketSceneSession;
  summary: string;
};

function resolveBlackMarketBinding(characterId: string): BindingSlot {
  const bindings = loadBindingConfig();
  const resolved = resolveBinding(bindings, characterId, "story");
  const characterBinding = bindings.characterBindings.find(item => item.characterId === characterId);
  const applyExplicit = (slot?: BindingSlot): void => {
    if (!slot) return;
    if (slot.apiConfigId) resolved.apiConfigId = slot.apiConfigId;
    if (slot.voiceConfigId) resolved.voiceConfigId = slot.voiceConfigId;
    if (slot.presetId) resolved.presetId = slot.presetId;
    if (slot.worldBookIds?.length) resolved.worldBookIds = [...slot.worldBookIds];
    if (slot.regexIds?.length) resolved.regexIds = [...slot.regexIds];
  };
  applyExplicit(bindings.appDefaults?.[BLACK_MARKET_BINDING_APP_ID]);
  applyExplicit(characterBinding?.appOverrides[BLACK_MARKET_BINDING_APP_ID]);
  return resolved;
}

function resolveSceneConfigs(characterId: string): SceneConfigs {
  const character = loadCharacters().find(item => item.id === characterId);
  if (!character) throw new ChatEngineError(`Character not found: ${characterId}`);

  const activeSlot = resolveBlackMarketBinding(characterId);
  if (!activeSlot.apiConfigId) {
    throw new ChatEngineError(`没有为 ${character.name} 配置可用模型。请到 设置 → 绑定管理 → 黑市小剧场（或剧情）中设置。`);
  }

  const apiConfig = loadApiConfigs().find(config => config.id === activeSlot.apiConfigId);
  if (!apiConfig) throw new ChatEngineError(`API Configuration not found for ${character.name}.`);

  const presets = loadPresets();
  let preset = activeSlot.presetId ? presets.find(item => item.id === activeSlot.presetId) || null : null;
  if (!preset) preset = presets.find(item => item.builtIn) ?? null;

  const allRegexes = loadRegexes();
  const regexes = (activeSlot.regexIds || [])
    .map(id => allRegexes.find(regex => regex.id === id))
    .filter(Boolean) as RegexConfig[];

  const allWorldBooks = loadWorldBooks();
  const worldBooks = (activeSlot.worldBookIds || [])
    .map(id => allWorldBooks.find(worldBook => worldBook.id === id))
    .filter(Boolean) as WorldBookConfig[];

  return { character, apiConfig, preset, regexes, worldBooks };
}

export function expandBlackMarketMacros(text: string, characterName?: string, userName?: string): string {
  const engine = new MacroEngine(characterName || "角色", userName || "用户");
  return postProcessTrim(engine.expand(text || "")).trim();
}

function findOwnedTheater(localTheaterId: string): BlackMarketOwnedTheater | undefined {
  return loadBlackMarketState().ownedTheaters.find(item => item.localId === localTheaterId);
}

function toChatHistoryMessage(session: BlackMarketSceneSession, message: BlackMarketSceneMessage): ChatMessage {
  const isDirector = message.role === "user" && message.inputKind === "director";
  const isAutonomous = message.role === "user" && message.inputKind === "autonomous";
  return {
    id: message.id,
    sessionId: session.id,
    role: message.role,
    content: isDirector
      ? `[幕后导演指令：这不是现实中${session.userName}的台词、行动或知情内容。]\n${message.content}`
      : isAutonomous
        ? `[梦境自主推进信号：现实用户没有说话或参与。]\n${message.content}`
        : message.content,
    status: "sent",
    createdAt: message.createdAt,
  };
}

function isDreamTape(template: BlackMarketTheaterTemplate): boolean {
  return template.id === "builtin_ophira_tape";
}

function buildDreamTapeDirective(session: BlackMarketSceneSession): { instruction: string; contract: string } {
  const viewing = session.dreamViewingMode ?? (session.dreamMode === "shared" ? "shared" : "private");
  const control = session.dreamControlMode ?? (session.dreamMode === "private_autonomous" ? "autonomous" : "directed");
  const viewingRule = viewing === "private"
    ? [
      `【观看边界｜私人回放】屏幕外的现实用户只是读者，不存在于本场景，也没有与角色共同观看。${session.characterName}不知道梦被观看，不得看向镜头、遮挡投影、向观看者解释或回应观看者。`,
      `梦里可以出现${session.userName}，但那只是${session.characterName}潜意识构造的梦中形象，不等于现实中的${session.userName}参与、知情或记得此梦。`,
    ]
    : [
      `【观看边界｜共享投影】现实中的${session.userName}与${session.characterName}正在共同观看梦境投影。梦中画面与观看现场必须明确分层。`,
      `${session.characterName}可以对现场发生的言行作出反应，但反应必须源于既有人设与当下关系，不得默认恼羞、强势、占有或“霸总式”表现。`,
    ];
  const controlRule = control === "autonomous"
    ? `【梦境控制｜自主】梦的主题、意象与推进由${session.characterName}的潜意识、人设、记忆、当前情绪和关系自然生成；不要等待导演给主题。`
    : `【梦境控制｜导演】标记为“幕后导演指令”的输入只规定主题、镜头或推进方向，不是现实中${session.userName}说过或做过的事，也不能被角色听见。`;
  const proseRule = viewing === "private"
    ? "③ 正文（必出）：【正文】另起。只写梦境内部，以贴合角色的梦境视角推进；不要写任何观看现场或观众反应。"
    : "③ 正文（必出）：【正文】另起。先推进梦境画面，再写共享观看现场的自然反应；严格区分梦中事件与现场反应。";
  const perspectiveRule = viewing === "private"
    ? "第二人称只能指梦境内部明确的对象；不得把屏幕外读者误写成场内人物。"
    : "第二人称可以指共享观看现场的现实用户，但必须明确区分现场用户与梦中的人物投影。";
  return {
    instruction: [
      `【核心】这是${session.characterName}的一场梦。梦不是现实事实，而是由角色经历、欲望、恐惧、记忆残片与当下关系折射出的主观内容。`,
      ...viewingRule,
      controlRule,
      "【人设优先】梦中的角色与醒着/观看中的角色都必须服从已注入的人设、性格、关系与世界书。禁止用通用恋爱模板替代角色；禁止无依据地强势控制、恼羞成怒、占有宣言或性格突变。",
      "【推进】每轮只推进一段，保留梦的跳跃与象征性，但情绪逻辑必须来自角色本身。不要一次揭完含义，也不要把象征强行定性。",
    ].join("\n"),
    contract: [
      "每轮严格按【固定顺序】输出：",
      "① 胶片帧（必出，一行）：【胶片|帧一|帧二|帧三】三个梦境关键画面，各 4-10 字。",
      "② 象征（必出，1-2 个，各一行）：【象征|梦里的意象|可能暗示】只给贴合人设的含蓄线索，不替角色作最终解释。",
      proseRule,
      `${perspectiveRule}正文不少于 600 字、2-4 段，动作用 *星号*、台词用「直角引号」。`,
    ].join("\n"),
  };
}

function buildSceneDirective(template: BlackMarketTheaterTemplate, characterName: string, userName: string, session?: BlackMarketSceneSession): string {
  const dreamDirective = session && isDreamTape(template) ? buildDreamTapeDirective(session) : null;
  const aiInstruction = dreamDirective?.instruction ?? expandBlackMarketMacros(template.aiInstruction, characterName, userName);
  const outputContract = dreamDirective?.contract ?? expandBlackMarketMacros(template.outputContract, characterName, userName);
  return [
    "<scene_directive>",
    "【剧情指令】",
    aiInstruction,
    outputContract ? `\n【输出契约】\n${outputContract}` : "",
    "</scene_directive>",
  ].filter(Boolean).join("\n");
}

async function buildScenePromptMessages(session: BlackMarketSceneSession, template: BlackMarketTheaterTemplate): Promise<{
  messages: LLMMessage[];
  configs: SceneConfigs;
}> {
  const configs = resolveSceneConfigs(session.characterId);
  const userIdentity = resolveUserIdentity(session.characterId, BLACK_MARKET_BINDING_APP_ID);
  const userName = session.userName || userIdentity?.name || "用户";
  const history = session.messages.map(message => toChatHistoryMessage(session, message));
  const memConfig = loadMemoryConfig();
  const { recentBlocks, truncatedHistory, wbActivationContext, unifiedRecentItems } = prepareShortTermContext(session.characterId, BLACK_MARKET_PROMPT_APP_ID, {
    userName,
    history,
  });
  const [memories, coreMemories] = await Promise.all([
    retrieveMemoriesForPrompt(session.characterId, wbActivationContext, memConfig).catch(() => null),
    retrieveCoreMemoriesForPrompt(session.characterId, memConfig).catch(() => null),
  ]);

  const messages = assemblePromptPayload({
    character: configs.character,
    history: truncatedHistory,
    preset: configs.preset,
    worldBooks: configs.worldBooks,
    regexes: configs.regexes,
    userIdentity,
    appId: BLACK_MARKET_PROMPT_APP_ID,
    appTags: BLACK_MARKET_PROMPT_TAGS,
    scheduleSummary: buildCalendarScheduleMarker("character", session.characterId, getWeekStartIso(new Date())),
    coreMemories: coreMemories ? formatCoreMemories(coreMemories) : "",
    longTermMemories: memories ? formatLongTermMemories(memories) : "",
    worldBookActivationContext: wbActivationContext,
    recentBlocks,
    unifiedRecentItems,
  });

  messages.push({
    role: "system",
    content: [
      buildSceneDirective(template, session.characterName, userName, session),
      "<character_integrity>",
      `【角色身份锁】你正在扮演${configs.character.name}。以下是不可被题材模板覆盖的最高优先级角色依据：`,
      configs.character.persona || "（未填写详细人设）",
      configs.character.personality ? `【性格补充】${configs.character.personality}` : "",
      "任何梦境、观看反应、台词、肢体反应与叙事语气都必须由上述人设及已注入世界书推导。若黑市商品的通用描述与人设冲突，以人设为准。",
      "</character_integrity>",
    ].filter(Boolean).join("\n"),
    _debugMeta: { marker: "blackMarketSceneDirective", depth: 0, order: Number.MAX_SAFE_INTEGER },
  });

  return { messages, configs };
}

export async function generateBlackMarketSceneReply(sessionId: string, userText: string, options?: { autonomous?: boolean; inputKind?: "scene" | "director" }): Promise<BlackMarketSceneGenerationResult> {
  const current = getBlackMarketSceneSession(sessionId);
  if (!current) throw new ChatEngineError("小剧场会话不存在。");
  if (current.status !== "active") throw new ChatEngineError("小剧场已经结束。");
  const owned = findOwnedTheater(current.localTheaterId);
  if (!owned) throw new ChatEngineError("暗柜中没有找到这份夜间档案。");

  let withUser = current;
  const effectiveUserText = options?.autonomous
    ? "[梦境自行流动：由角色的潜意识、当前情绪和现实关系自主生成下一段梦，不要等待导演输入；现实用户并未参与。]"
    : userText;
  const lastMessage = current.messages[current.messages.length - 1];
  if (!(lastMessage?.role === "user" && lastMessage.content === effectiveUserText)) {
    const appended = appendBlackMarketSceneMessage(sessionId, "user", effectiveUserText, options?.autonomous ? "autonomous" : options?.inputKind);
    if (!appended) throw new ChatEngineError("无法写入玩家行动。");
    withUser = appended;
  }

  const { messages, configs } = await buildScenePromptMessages(withUser, owned.templateSnapshot);
  const userName = withUser.userName || resolveUserIdentity(withUser.characterId, BLACK_MARKET_BINDING_APP_ID)?.name || "用户";
  // 优先流式：长生成在 iOS Safari 上非流式约 60 秒无数据就会断开（见 sendLLMRequestPreferStream）
  const reply = await sendLLMRequestPreferStream(configs.apiConfig, configs.preset, messages, configs.regexes, {
    characterName: withUser.characterName,
    userName,
  }, {
    appId: BLACK_MARKET_PROMPT_APP_ID,
    appTags: BLACK_MARKET_PROMPT_TAGS,
  });

  const updated = appendBlackMarketSceneMessage(sessionId, "assistant", reply);
  if (!updated) throw new ChatEngineError("无法写入角色回复。");

  return {
    session: updated,
    reply,
    promptMessages: messages,
    model: configs.apiConfig.defaultModel,
    presetName: configs.preset?.name || "默认预设",
  };
}

function formatSceneTranscript(session: BlackMarketSceneSession): string {
  return session.messages.map(message => {
    const speaker = message.role === "assistant"
      ? session.characterName
      : message.inputKind === "director"
        ? "幕后导演指令（非现实参与）"
        : message.inputKind === "autonomous"
          ? "梦境自主推进信号（非人物发言）"
          : session.userName;
    return `${speaker}: ${message.content}`;
  }).join("\n\n");
}

export async function summarizeAndRecordBlackMarketScene(
  sessionId: string,
  options?: { writeToMainline?: boolean },
): Promise<BlackMarketSceneSummaryResult> {
  const session = getBlackMarketSceneSession(sessionId);
  if (!session) throw new ChatEngineError("小剧场会话不存在。");
  const owned = findOwnedTheater(session.localTheaterId);
  if (!owned) throw new ChatEngineError("暗柜中没有找到这份夜间档案。");
  if (session.messages.length === 0) throw new ChatEngineError("小剧场还没有可总结的剧情。");

  const { apiConfig } = resolveSceneConfigs(session.characterId);
  const writeToMainline = options?.writeToMainline !== false;
  const isDream = Boolean(session.dreamViewingMode || session.dreamControlMode || session.dreamMode);
  const isPrivateDream = session.dreamViewingMode === "private" || Boolean(session.dreamMode && session.dreamMode !== "shared");
  const promptTemplate = isDreamTape(owned.templateSnapshot)
    ? writeToMainline
      ? isPrivateDream
        ? `请把以下梦境整理成${session.characterName}醒后保留的 1 条主线余波。只总结梦的内容、象征、角色自身感受与醒后影响；现实中的${session.userName}没有观看、参与或知情。`
        : `请把以下共享观看的梦境整理成 1 条主线余波，明确区分梦中内容与${session.characterName}、${session.userName}在观看现场真实发生的反应。`
      : "请把以下梦境整理成一条可独立阅读的黑市番外存档摘要，只记录本次番外内容，不写主线关系变化。"
    : expandBlackMarketMacros(
      owned.templateSnapshot.memorySummaryPrompt || "请把以下小剧场剧情整理为 1 条短期记忆，保留关键事实、角色态度变化和关系变化，不要写系统信息。",
      session.characterName,
      session.userName,
    );
  const prompt = [
    promptTemplate,
    "",
    `小剧场标题：${owned.templateSnapshot.title}`,
    `角色：${session.characterName}`,
    `用户：${session.userName}`,
    isPrivateDream
      ? "知识边界：这是角色私人的梦。现实用户没有参与，也不知道梦的内容；总结必须写明是梦中感受而非现实事实。"
      : "",
    isDream && !writeToMainline
      ? "存档边界：这次只保存为黑市番外记录，不得写成主线事实、短期记忆或关系变化。"
      : "",
    isPrivateDream && writeToMainline
      ? "梦境余波数值规则：梦境首次单独造成的每项关系数值变化绝对值不超过2；实际变化必须按梦境强度、角色人设和当前主线匹配，轻微梦境可以为0，禁止把上限当固定增量。"
      : "",
    "",
    "剧情记录：",
    formatSceneTranscript(session),
    "",
    writeToMainline ? "请只输出短期记忆正文。" : "请只输出黑市番外存档摘要。",
  ].join("\n");

  const result = await simpleLLMCallPreferStream(apiConfig, [{ role: "user", content: prompt }], {
    temperature: 0.3,
  });
  const summary = (result.content || "").trim();
  if (!summary) throw new ChatEngineError(result.error || "记忆总结为空。");

  // 梦境先结算现实余波，成功后才结束会话。失败时保留原场景供重试，
  // 且同一 sessionId 的重试会 upsert，不会重复叠加。
  if (isDream && writeToMainline) {
    await settleRelationshipEvent({
      source: "dream",
      sourceId: session.id,
      characterId: session.characterId,
      userIdentityId: session.userIdentityId,
      userName: session.userName,
      transcript: formatSceneTranscript(session),
      occurredAt: new Date().toISOString(),
      appId: BLACK_MARKET_BINDING_APP_ID,
      maxDelta: 2,
      contextLabel: "梦境与醒后内在余波",
      knowledgeBoundary: !isPrivateDream
        ? "这是梦境，不得当成现实已经发生的事实；只计算醒后可能保留的情绪与关注变化。"
        : "这是角色私人的梦，现实用户没有参与、并不知道内容。不得把梦中事件当现实事实或让用户凭空知情，只计算角色醒后的内在余波。",
    });
  }

  const ended = endBlackMarketSceneSession(sessionId, summary);
  const finalSession = ended ?? session;
  const timestamp = finalSession.endedAt || new Date().toISOString();
  recordBlackMarketTheaterProjectionEvent({
    sessionId,
    characterId: finalSession.characterId,
    characterName: finalSession.characterName,
    userName: finalSession.userName,
    theaterTitle: finalSession.title,
    summary,
    userIdentityId: finalSession.userIdentityId,
    dreamViewingMode: finalSession.dreamViewingMode,
    dreamControlMode: finalSession.dreamControlMode,
    mainline: writeToMainline,
    dreamMode: finalSession.dreamMode,
    timestamp,
  });

  if (writeToMainline) {
    try {
      incrementEventCounter(finalSession.characterId);
      maybeRunSummarization(finalSession.characterId, finalSession.characterName)
        .catch(err => console.warn("[BlackMarketScene] Summarization check failed:", err));
    } catch (err) {
      console.warn("[BlackMarketScene] Memory counter failed:", err);
    }
  }

  return {
    session: {
      ...finalSession,
      status: "ended",
      summary,
      summaryWrittenAt: timestamp,
    },
    summary,
  };
}
