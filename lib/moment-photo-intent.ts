/**
 * 朋友圈照片的出镜意图不能只依赖模型是否正确输出新版标签。
 * 旧预设常输出 `[照片:描述]`，而旧兜底只识别“自拍”，导致普通人像被当成
 * 无参考图生图，最终出现与发帖角色无关的陌生人。
 */

const PERSON_VISUAL_RE = /(?:自拍|selfie|对镜|镜面自拍|合照|人像|肖像|出镜|露脸|面部|面孔|五官|侧脸|正脸|背影|身影|人物|发帖人|博主|角色本人|本人|自己|男生|女生|男人|女人|男性|女性|青年|少年|少女|情侣|朋友|他(?:正|在|穿|坐|站|躺|靠|倚|走|看|望|低|抬)|她(?:正|在|穿|坐|站|躺|靠|倚|走|看|望|低|抬)|穿着|身穿|坐在|站在|躺在|靠在|倚在|走在|看向|望向|低头|抬头)/i;

export function momentPhotoDepictsPerson(description: string, characterName?: string): boolean {
    const text = description.trim();
    if (!text) return false;
    const name = characterName?.trim();
    if (name && text.includes(name)) return true;
    return PERSON_VISUAL_RE.test(text);
}

export function resolveAutomaticMomentPhotoReference(params: {
    description: string;
    requestedUseReference: boolean;
    characterName?: string;
    hasReferenceImage: boolean;
}): boolean {
    if (!params.hasReferenceImage) return false;
    return params.requestedUseReference
        || momentPhotoDepictsPerson(params.description, params.characterName);
}

/**
 * 将“使用参考图”变成真正的身份约束；未使用参考图则明确限定为无人风景/静物。
 * 约束只进入生图请求，不覆盖朋友圈里展示和编辑的原始画面描述。
 */
export function buildMomentPhotoGenerationDescription(params: {
    description: string;
    useReferenceImage: boolean;
    characterName?: string;
    identityLabels?: string[];
}): string {
    const description = params.description.trim();
    return [description, buildPhotoGenerationHardConstraint(params)].join("\n");
}

/**
 * 必须放在用户的全局生图固定提示词之后，防止“人像/自拍”风格词重新覆盖无人构图。
 */
export function buildPhotoGenerationHardConstraint(params: {
    useReferenceImage: boolean;
    characterName?: string;
    identityLabels?: string[];
}): string {
    if (params.useReferenceImage) {
        const identities = (params.identityLabels || []).map(label => label.trim()).filter(Boolean);
        const identity = identities.length > 0
            ? identities.map(label => `“${label}”`).join("、")
            : `“${params.characterName?.trim() || "发帖角色"}”`;
        return `【人物身份硬约束｜最高优先级】画面中所有可辨识人物只能是${identity}，必须严格依据所附人物参考图分别保持同一张脸、发型与身份辨识度；禁止替换成陌生人，禁止新增无参考图人物，禁止交换或混合面孔。`;
    }
    return "【无人构图硬约束｜最高优先级】这是拍摄者从镜头后方拍到的第一视角画面，不是自拍。只生成纯风景、室内环境或静物。镜头前不得出现任何人物、人脸、头部、人体、手臂、背影、身影、倒影、剪影或人形主体，也不得擅自添加陌生人。The photographer stays entirely behind the camera. NO PEOPLE, NO PERSON, NO HUMAN, NO FACE, NO BODY, NOT A SELFIE.";
}
