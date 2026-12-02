/**
 * 节点内容卫生（v0.33）：把「过程旁白 / 连接词开头 / 句子碎片」挡在节点之外。
 *
 * 设计原则：
 *  - 纯函数，不读写图、不调用模型；
 *  - 只做保守清理：不改变命题含义，只去掉口癖、重复和截断噪声；
 *  - 标题优先在标点/空格边界截断，再退化为按字符截断，避免词中间断句；
 *  - 摘要与标题完全重复时丢弃摘要，避免卡片上下两行说同一句话。
 *
 * @module core/quality
 */

const CODE_FENCE_PATTERN = /```[\s\S]*?```/gu;

/** 英文句首连接词/口头语：只清理，不据此丢节点。 */
const EN_LEAD_PATTERN = /^(?:(?:so|also|but|and|yet|then|now|next|first|second|third|finally|meanwhile|however|therefore|thus|hence|well|okay|ok|hmm+|interesting|wait|actually|earlier|later|still|instead|alternatively|plus|besides|anyway|overall|basically|essentially|really|just|in short|in addition|moreover|that said|on second thought|i think|i guess|i wonder|it seems|it appears|it looks like)\b[,;:：\s—–-]*)+/iu;

/** 中文句首连接词/口头语。 */
const CJK_LEAD_PATTERN = /^(?:所以|但是|不过|另外|然后|接下来|现在|首先|其次|最后|因此|其实|那么|而且|同时|还有|好的|嗯+|让我|我先|我来|接着|再来看|总之|就是说)[,，:：、\s—–-]*/u;

/** 文本里出现这些信号时，即使像计划句也保留（可能承载结论/失败/取舍）。 */
const STRONG_SIGNAL_PATTERN = /(?:结论|综上|因此|所以|失败|报错|不可行|走不通|决定|选择|采用|取舍|回退)|\b(?:therefore|thus|hence|conclusion|failed|doesn'?t work|won'?t work|decided|chose|instead)\b/iu;

/** 命令式 + 限定词（Read the memory…）：工具动词后紧跟 the/a/… 才算自我指令。 */
const IMPERATIVE_DETERMINER_PATTERN = /^(?:read|write|edit|open|inspect|print|list|show|grep|search|update|fix|apply|install|create|delete|move|rename|verify|review|check|look|see)\b\s+(?:the|a|an|this|that|these|those|my|our|your|its|their|all|both|each|every)\b/iu;
/** 命令式 + 文件名（Read select.js …）。 */
const IMPERATIVE_FILE_PATTERN = /^(?:read|write|edit|open|inspect|grep|check|verify|review|parse|test|run)\b\s+\S*\.(?:js|mjs|cjs|ts|json|md|markdown|ya?ml|html|css|txt)\b/iu;
/** 运行工具链（Run npm test）。 */
const RUN_TOOL_PATTERN = /^(?:run|execute|start|stop)\b\s+(?:npm|pnpm|npx|node|git|tsc|vitest|jest|make)\b/iu;
/** 发布/版本操作（bump package version 0.2.0）。 */
const RELEASE_PATTERN = /^(?:bump|release|commit|push)\b\s+(?:the\s+)?(?:version|package|changelog|release|branch|tag)\b/iu;
const FIRST_PERSON_PLAN_PATTERN = /^(?:let me|let's|i'?ll|i will|i need to|i should|i'?m going to|i am going to|i (?:might|may|could|must|should) have|next,? i|then,? i|now,? i|we need to|we should|we'?ll|we will)\b/iu;
const PLAN_VERB_PATTERN = /\b(?:read|write|run|check|look|open|inspect|search|grep|glob|test|verify|update|add|fix|edit|apply|install|start|stop|build|create|delete|move|rename|commit|push|release|bump|print|list|show|use|try|make)\b/iu;
const META_EVIDENCE_PATTERN = /^(?:this|that|it)\s+(?:gives|shows|tells|means|proves)\s+(?:me|us)?\s*(?:evidence|insight|information|a sense|what|how|why)\b/iu;
const FINAL_ANSWER_PATTERN = /^(?:final answer|最终答案|最终回答)\b/iu;

/** 归一化：用于标题/摘要去重（忽略标点、空白、大小写）。 */
function normalizeForCompare(value) {
    return String(value ?? '')
        .toLowerCase()
        .replace(/[\s，,、;；:：.。!！?？'"“”‘’「」『』—–\-…]+/gu, '');
}

/**
 * 反复剥掉句首连接词/口头语（最多 4 轮，避免死循环）。
 * @param {string} text
 * @returns {string}
 */
export function stripNarrationLead(text) {
    let value = String(text ?? '').trim();
    for (let round = 0; round < 4; round += 1) {
        const next = value.replace(EN_LEAD_PATTERN, '').replace(CJK_LEAD_PATTERN, '').trim();
        if (next === value) break;
        value = next;
    }
    return value;
}

/**
 * 在 max 字符内按标点/空格边界截断，避免把单词切断；末尾补「…」。
 * 找不到合适边界时退回按字符截断。
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function truncateAtBoundary(text, max = 120) {
    const value = String(text ?? '').trim();
    const limit = Number.isInteger(max) && max > 8 ? max : 120;
    if (value.length <= limit) return value;
    const head = value.slice(0, Math.max(1, limit - 1));
    let cut = -1;
    for (let index = head.length - 1; index >= Math.floor(head.length * 0.6); index -= 1) {
        if (/[。！？；，、,;:!?]/u.test(head[index])) {
            cut = index + 1;
            break;
        }
    }
    if (cut < 0) {
        const space = head.lastIndexOf(' ');
        if (space >= Math.floor(head.length * 0.6)) cut = space;
    }
    if (cut <= 0) cut = head.length;
    let out = head.slice(0, cut).replace(/[\s，,、;；:：]+$/u, '').trimEnd();
    // 截在连接词/介词上时再退一格，避免「… because …」这种悬空结尾。
    out = out.replace(/[\s，,、;；:：]*\b(?:and|but|or|so|because|since|with|for|to|of|in|on|at|by|as|that|which|when|while|if|then|than|from|into|over|under|between|via|using)$/iu, '').trimEnd();
    if (out === '') out = head.trimEnd();
    return `${out}…`;
}

/**
 * 清理节点标题：去代码块/markdown/引号、剥连接词与类型标签、优先取冒号左侧的
 * 自包含短句、边界截断、首字母大写。
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
const ROLE_PROMPT_PATTERN = /^(?:你是|您是|你作为|你是一名|你是一位|作为|you are|you’re|you're|act as)/iu;
const PLACEHOLDER_TITLE_PATTERN = /^(?:本轮研究|第\s*\d+\s*轮(?:研究)?|第\s*\d+\s*轮（缺少开始事件）|接入前的研究过程|未命名研究)$/u;

/**
 * 是否是「你是……/You are……」这类角色提示。子代理会话的首条用户消息通常是它，
 * 直接当 goal/topic 标题会把整棵树变成一排模板句。
 * @param {string} text
 * @returns {boolean}
 */
export function isRolePromptTitle(text) {
    return ROLE_PROMPT_PATTERN.test(String(text ?? '').trim());
}

/**
 * 是否是占位标题（本轮研究 / 第 N 轮研究 / 接入前的研究过程）。
 * @param {string} text
 * @returns {boolean}
 */
export function isPlaceholderTopicTitle(text) {
    return PLACEHOLDER_TITLE_PATTERN.test(String(text ?? '').trim());
}

export function cleanNodeTitle(text, max = 120) {
    let value = String(text ?? '')
        .replace(CODE_FENCE_PATTERN, ' ')
        .replace(/[#>*_`~]/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim();
    if (value === '') return '';
    value = stripNarrationLead(value);
    value = value.replace(/^(?:假设|假定|推测|猜测|怀疑|猜想|证据|依据|观察|决定|选择|采用|结论|问题|关键问题|answer|hypothesis|evidence|decision|conclusion|question)\s*[:：]\s*/iu, '').trim();
    value = value.replace(/^["“”'‘’「『]+|["“”'‘’」』]+$/gu, '').trim();
    if (value === '') return '';
    const colon = /^([^：:]{2,}?)[：:]\s*(.+)$/u.exec(value);
    if (colon !== null) {
        const left = colon[1].trim();
        const right = colon[2].trim();
        if (left.length >= 12 && left.length <= max - 4 && right.length >= 8) value = left;
        else if (left.length < 6 && right.length >= 8) value = right;
    }
    value = truncateAtBoundary(stripNarrationLead(value), max);
    value = value.replace(/[\s，,、;；:：.。]+$/u, '').trim();
    if (value === '') return '';
    if (/^[a-z]/u.test(value)) value = `${value[0].toUpperCase()}${value.slice(1)}`;
    return value;
}

/**
 * 清理节点摘要，并在与标题重复时返回空字符串（卡片不再上下重复同一句）。
 * 标题截断（以「…」结尾）时，若摘要是同一句的完整版，则返回截断点之后的增量。
 * @param {string} text
 * @param {string} title
 * @returns {string}
 */
export function cleanNodeSummary(text, title = '') {
    let value = String(text ?? '')
        .replace(CODE_FENCE_PATTERN, ' ')
        .replace(/\r\n?/gu, '\n')
        .replace(/[ \t]+/gu, ' ')
        .trim();
    if (value === '') return '';
    const leadStripped = stripNarrationLead(value);
    if (leadStripped !== value) {
        value = leadStripped;
        if (/^[a-z]/u.test(value)) value = `${value[0].toUpperCase()}${value.slice(1)}`;
    }
    const titleNorm = normalizeForCompare(title);
    if (titleNorm !== '' && normalizeForCompare(value) === titleNorm) return '';
    const ellipsis = String(title ?? '').endsWith('…') ? String(title).slice(0, -1) : '';
    if (ellipsis !== '' && value.startsWith(ellipsis)) {
        const rest = value.slice(ellipsis.length).replace(/^[\s，,、;；:：.。—–-]+/u, '').trim();
        return rest.length >= 24 ? rest : '';
    }
    return value;
}

/**
 * 是否纯「自我指令/过程旁白」：Let me read…、Read the memory…、Final answer…、
 * This gives evidence of what…。只挡没有结论/失败/取舍信号的过程句。
 * @param {string} text
 * @returns {boolean}
 */
export function isSelfInstruction(text) {
    let value = String(text ?? '').replace(/\s+/gu, ' ').trim();
    if (value === '') return true;
    // 问句优先保留（Check whether… / What about…）。
    if (/[?？]/u.test(value)) return false;
    value = stripNarrationLead(value);
    if (value === '') return true;
    if (FINAL_ANSWER_PATTERN.test(value)) return true;
    if (META_EVIDENCE_PATTERN.test(value)) return true;
    if (STRONG_SIGNAL_PATTERN.test(value)) return false;
    if (FIRST_PERSON_PLAN_PATTERN.test(value)) {
        const firstSentence = value.split(/(?<=[。！？!?])\s*/u)[0] ?? value;
        if (PLAN_VERB_PATTERN.test(firstSentence.slice(0, 160))) return true;
    }
    return IMPERATIVE_DETERMINER_PATTERN.test(value)
        || IMPERATIVE_FILE_PATTERN.test(value)
        || RUN_TOOL_PATTERN.test(value)
        || RELEASE_PATTERN.test(value);
}
