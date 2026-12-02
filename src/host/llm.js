/**
 * 可选的 LLM 辅助提取：把一轮推理交给宿主已注册的模型，换回结构化 claim。
 *
 * 设计约束：
 * - 只有显式配置 `llm.enabled` + `llm.provider` + `llm.model` 才会被调用，默认零额外请求；
 * - 调用是轮末异步旁路，不阻塞事件摄取；失败只记日志，不影响确定性提取；
 * - 模型只做「语义判断」（哪些想法值得成为节点、彼此什么关系），落库仍走指纹去重。
 *
 * 宿主服务：`ctx.llm`（@deepseek-ai/dsh-llm 的 LlmRuntime）。这里不 import 该包：
 * 插件是 link 安装的独立包，运行期只依赖注入进来的服务对象。
 *
 * @module dsh-explore-tree/host/llm
 */
import { randomUUID } from 'node:crypto';

/** 允许 LLM 产出的节点类型（不含 goal/step/artifact/action）。 */
export const LLM_CLAIM_KINDS = ['hypothesis', 'evidence', 'decision', 'conclusion', 'dead_end', 'question'];

const KIND_LABEL = {
    hypothesis: '假设',
    evidence: '证据',
    decision: '决策',
    conclusion: '结论',
    dead_end: '死路',
    question: '问题',
};

export const LLM_SYSTEM_PROMPT = [
    '你是研究轨迹提取器，负责从一轮 AI 推理中挑出真正有信息量的想法，组成研究树的节点。',
    '你只输出 JSON，不要解释、不要 Markdown 代码块。',
].join('\n');

/**
 * 生成本轮提取提示词。
 * @param {{intent?: string, reasoning?: string, claims?: Array<{id:string,kind:string,title:string}>, maxClaims?: number, maxInputChars?: number}} input
 * @returns {string}
 */
export function buildExtractPrompt(input) {
    const maxClaims = input.maxClaims ?? 6;
    const maxInputChars = input.maxInputChars ?? 12000;
    const intent = typeof input.intent === 'string' && input.intent.trim() !== '' ? input.intent.trim().slice(0, 400) : '（未捕获）';
    const reasoning = clipMiddle(String(input.reasoning ?? ''), maxInputChars);
    const known = Array.isArray(input.claims) ? input.claims.slice(0, 24) : [];
    const knownLines = known.map((claim) => `- ${claim.id} ${claim.kind}: ${claim.title}`);
    return [
        '## 本轮用户意图',
        intent,
        '',
        knownLines.length > 0 ? '## 本轮已提取的节点（可作为父节点 parentId）' : '## 本轮已提取的节点',
        knownLines.length > 0 ? knownLines.join('\n') : '（无）',
        '',
        '## 推理摘录',
        reasoning,
        '',
        '## 输出格式',
        `{"claims":[{"kind":"hypothesis|evidence|decision|conclusion|dead_end|question","title":"…","summary":"…","parentId":"n123"}]}`,
        '',
        '## 规则',
        `1. 最多 ${maxClaims} 条；没有值得保留的想法就输出 {"claims":[]}。`,
        '2. kind 只能取上面列出的六种：提出可验证判断=hypothesis；支撑/反驳判断的事实=evidence；做出取舍=decision；收敛结论=conclusion；确认走不通=dead_end；仍需回答的问题=question。',
        '3. title ≤ 40 个字符，具体可检索；不要写「继续分析」「让我看看」这类过程旁白。',
        '4. summary ≤ 120 字，写清依据或结论要点，不要复述标题。',
        '5. parentId 可选，只能引用上面列出的节点 id；省略表示挂在当前轮次下。',
        '6. 不要重复「已提取的节点」里已有的想法。',
    ].join('\n');
}

/**
 * 调用宿主的 llm 服务，收集文本回复。
 * @param {{llm: object, provider: string, model: string, prompt: string, system?: string, maxTokens?: number, timeoutMs?: number, purpose?: string}} options
 * @returns {Promise<string>}
 */
export async function callLlmText(options) {
    const { llm, provider, model } = options;
    if (llm === null || typeof llm !== 'object' || typeof llm.prepareCall !== 'function') {
        throw new Error('宿主未提供可用的 llm 服务');
    }
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
        throw new Error('llm.provider 与 llm.model 必须同时配置');
    }
    const timeoutMs = options.timeoutMs ?? 20000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const maxTokens = options.maxTokens ?? 1200;
        const call = await llm.prepareCall({ provider, model, maxTokens }, controller.signal);
        const messages = [{
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: options.prompt }],
            source: { kind: 'explore-tree-llm' },
        }];
        let text = '';
        let finish = null;
        const stream = call.stream({
            ...call.config,
            messages,
            ...(typeof options.system === 'string' && options.system !== '' ? { system: options.system } : {}),
            purpose: options.purpose ?? 'explore-tree-extract',
            signal: controller.signal,
        });
        for await (const chunk of stream) {
            if (chunk === null || typeof chunk !== 'object') continue;
            if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
            else if (chunk.type === 'finish') finish = chunk.reason ?? null;
        }
        if (finish !== null && typeof finish === 'object') {
            if (finish.kind === 'error') throw new Error(finish.failure?.message ?? 'LLM 调用失败');
            if (finish.kind === 'aborted') throw new Error('LLM 调用被取消');
        }
        return text;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 解析模型返回的 JSON；容错代码块/前后缀，过滤非法条目。
 * @param {string} text
 * @param {number} [maxClaims]
 * @returns {Array<{kind: string, title: string, summary: string, parentId: string|null}>}
 */
export function parseExtractResponse(text, maxClaims = 6) {
    if (typeof text !== 'string' || text.trim() === '') return [];
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fenced === null ? text : fenced[1];
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start < 0 || end <= start) return [];
    let parsed;
    try {
        parsed = JSON.parse(body.slice(start, end + 1));
    } catch {
        return [];
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.claims)) return [];
    const out = [];
    for (const raw of parsed.claims) {
        if (raw === null || typeof raw !== 'object') continue;
        if (!LLM_CLAIM_KINDS.includes(raw.kind)) continue;
        const title = typeof raw.title === 'string' ? raw.title.trim() : '';
        if (title === '') continue;
        const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
        const parentId = typeof raw.parentId === 'string' && /^n\d+$/u.test(raw.parentId) ? raw.parentId : null;
        out.push({
            kind: raw.kind,
            title: title.slice(0, 80),
            summary: summary.slice(0, 400),
            parentId,
            label: KIND_LABEL[raw.kind] ?? raw.kind,
        });
        if (out.length >= maxClaims) break;
    }
    return out;
}

/**
 * 一次提取：提示词 → 模型 → 解析。
 * @param {{llm: object, config: {provider?: string, model?: string, maxClaims?: number, maxInputChars?: number, timeoutMs?: number, maxOutputTokens?: number}, intent?: string, reasoning: string, claims?: Array<{id:string,kind:string,title:string}>}} input
 */
export async function extractClaimsWithLlm(input) {
    const config = input.config ?? {};
    const prompt = buildExtractPrompt({
        intent: input.intent,
        reasoning: input.reasoning,
        claims: input.claims,
        maxClaims: config.maxClaims,
        maxInputChars: config.maxInputChars,
    });
    const text = await callLlmText({
        llm: input.llm,
        provider: config.provider,
        model: config.model,
        prompt,
        system: LLM_SYSTEM_PROMPT,
        maxTokens: config.maxOutputTokens,
        timeoutMs: config.timeoutMs,
    });
    return parseExtractResponse(text, config.maxClaims ?? 6);
}

/**
 * 生成 topic 摘要用的提示词：只读子节点标题/摘要，不允许补充新事实。
 *
 * @param {{title: string, digest?: string|null}} topic
 * @param {Array<{kind: string, title: string, digest?: string|null}>} children
 */
export function buildDigestPrompt(topic, children) {
    const lines = [
        `用不超过 120 个汉字总结研究主题「${topic.title}」当前的进展。`,
        '只能使用下面的子节点信息，不得补充新事实；输出纯文本摘要，不要 JSON、不要标题、不要列表符号。',
    ];
    for (const [index, child] of children.entries()) {
        const digest = typeof child.digest === 'string' && child.digest !== '' ? `（${child.digest}）` : '';
        lines.push(`${index + 1}. [${child.kind}] ${child.title}${digest}`);
    }
    return lines.join('\n');
}

/**
 * 让宿主模型生成 topic digest（可选，默认关闭）。失败由调用方回退模板摘要。
 *
 * @param {{llm: object, config: object, topic: object, children: object[]}} input
 * @returns {Promise<string>}
 */
export async function summarizeTopicWithLlm(input) {
    const config = input.config ?? {};
    const prompt = buildDigestPrompt(input.topic, input.children ?? []);
    const text = await callLlmText({
        llm: input.llm,
        provider: config.provider,
        model: config.model,
        prompt,
        system: '你是研究树的摘要器：只输出一段不超过 120 字的摘要正文。',
        maxTokens: Math.min(Number.isInteger(config.maxOutputTokens) ? config.maxOutputTokens : 1200, 600),
        timeoutMs: config.timeoutMs,
        purpose: 'explore-tree-digest',
    });
    const cleaned = String(text ?? '')
        .replace(/```[a-z]*\n?/giu, '')
        .replace(/```/gu, '')
        .replace(/\s+/gu, ' ')
        .trim();
    return cleaned.slice(0, 120);
}


// ───────────────────── 语义建树（LLM 主路径） ─────────────────────

export const SEMANTIC_EDGE_KINDS = ['supports', 'contradicts', 'refines', 'depends', 'related', 'continues'];
const SEMANTIC_STATUS = ['open', 'active', 'done', 'abandoned'];

export const SEMANTIC_SYSTEM_PROMPT = [
    '你是研究树的语义构建器。你只负责语义结构：复用或新建研究目标、选择或新建主题、抽取值得留痕的想法、判断父子关系与旁支关系。',
    '你不执行工具、不评价用户，也不复述过程旁白。只输出 JSON，不要解释、不要 Markdown 代码块。',
].join('\n');

function jsonBody(text) {
    if (typeof text !== 'string' || text.trim() === '') return null;
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/iu);
    const body = fenced === null ? text : fenced[1];
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        const parsed = JSON.parse(body.slice(start, end + 1));
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function shortText(value, limit) {
    return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

/**
 * 目标判定提示词：新会话首条实质消息到达时，决定复用旧目标还是新建。
 * @param {{text: string, goals?: Array<{id:string,title:string,summary?:string}>}} input
 */
export function buildGoalPrompt(input) {
    const goals = Array.isArray(input.goals) ? input.goals.slice(0, 40) : [];
    const lines = goals.map((goal) => `- ${goal.id} ${goal.title}${goal.summary ? ` — ${String(goal.summary).slice(0, 160)}` : ''}`);
    return [
        '## 用户消息',
        shortText(input.text, 4000),
        '',
        '## 已有研究目标',
        lines.length > 0 ? lines.join('\n') : '（无）',
        '',
        '## 输出格式',
        '复用旧目标：{"goalId":"n123"}',
        '新建目标：{"title":"不超过 60 字的目标标题","summary":"一两句话说明目标范围"}',
        '',
        '## 规则',
        '1. 只有用户消息在继续同一个研究问题时才复用旧目标；换了问题、只是短续接（继续/好的/下一步）或旧目标已结束都不要复用。',
        '2. 新建目标的 title 要具体、可检索，不要写「继续分析」「用户请求」这类空话。',
        '3. 不要选择角色提示、子代理模板或已归档目标；不确定时新建。',
    ].join('\n');
}

/**
 * 解析目标判定。
 * @param {string} text
 * @returns {{goalId: string}|{title: string, summary: string}|null}
 */
export function parseGoalResponse(text) {
    const parsed = jsonBody(text);
    if (parsed === null) return null;
    if (typeof parsed.goalId === 'string' && /^n\d+$/u.test(parsed.goalId)) return { goalId: parsed.goalId };
    const title = shortText(parsed.title, 120);
    if (title === '') return null;
    return { title, summary: shortText(parsed.summary, 800) };
}

/**
 * 轮末语义建树提示词：把一轮推理/回答变成「主题 + 节点 + 关系」。
 *
 * @param {{
 *   intent?: string, reasoning?: string, answer?: string,
 *   goal?: {id:string,title:string}|null,
 *   topics?: Array<{id:string,title:string,digest?:string,openLeaves?:number}>,
 *   nodes?: Array<{id:string,kind:string,title:string,parentId?:string|null}>,
 *   failures?: Array<{tool:string,error:string}>,
 *   maxNodes?: number, maxInputChars?: number
 * }} input
 */
export function buildTurnPlanPrompt(input) {
    const maxNodes = input.maxNodes ?? 12;
    const maxInputChars = input.maxInputChars ?? 12000;
    const goal = input.goal ?? null;
    const topics = Array.isArray(input.topics) ? input.topics.slice(0, 16) : [];
    const nodes = Array.isArray(input.nodes) ? input.nodes.slice(0, 60) : [];
    const failures = Array.isArray(input.failures) ? input.failures.slice(0, 6) : [];
    const topicLines = topics.map((topic) => `- ${topic.id} ${topic.title}${typeof topic.openLeaves === 'number' ? `（未决叶根 ${topic.openLeaves}）` : ''}${topic.digest ? ` — ${String(topic.digest).slice(0, 120)}` : ''}`);
    const nodeLines = nodes.map((node) => `- ${node.id} [${node.kind}] ${node.title}${node.parentId ? `（父 ${node.parentId}）` : ''}`);
    const failureLines = failures.map((item) => `- ${item.tool}: ${String(item.error).slice(0, 160)}`);
    return [
        '## 本轮用户意图',
        shortText(input.intent, 1200) || '（未捕获）',
        '',
        '## 研究目标',
        goal === null ? '（未归属）' : `- ${goal.id} ${goal.title}`,
        '',
        '## 现有主题（可复用 id）',
        topicLines.length > 0 ? topicLines.join('\n') : '（无）',
        '',
        '## 已有节点（可作为 parent / link 的目标）',
        nodeLines.length > 0 ? nodeLines.join('\n') : '（无）',
        '',
        failures.length > 0 ? '## 工具失败' : '',
        failures.length > 0 ? failureLines.join('\n') : '',
        failures.length > 0 ? '' : '',
        '## 推理摘录',
        clipMiddle(String(input.reasoning ?? ''), Math.max(2000, maxInputChars - 2500)),
        '',
        '## 最终回答摘录',
        clipMiddle(String(input.answer ?? ''), 2500),
        '',
        '## 输出格式',
        JSON.stringify({
            topic: { id: 'n123' },
            claims: [{ tempId: 'c1', kind: 'hypothesis', title: '…', summary: '…', parent: 'topic', status: 'open' }],
            links: [{ from: 'c1', to: 'n123', kind: 'supports' }],
        }),
        'topic 也可以写成 {"title":"新主题标题","summary":"主题范围"} 或 null。',
        '',
        '## 规则',
        `1. 最多 ${maxNodes} 条 claims；只保留对研究有复用价值的判断、证据、取舍、结论、死路、问题，不保留「让我看看」「接下来执行」这类过程旁白。`,
        '2. kind 只能是 hypothesis / evidence / decision / conclusion / dead_end / question。',
        '3. title 不超过 40 个字符，具体可检索；summary 不超过 160 字，写依据或结论要点。',
        '4. parent 只能是 "topic"、"step"、已有节点 id，或本轮更早的 tempId；依赖型想法应挂在它支撑/反驳的假设或问题上。',
        '5. 同一轮里用 links 补充旁支关系：evidence 对 hypothesis 用 supports/contradicts；子假设/细化用 refines；依赖用 depends；其余 related。',
        '6. 新问题或新方向就新建 topic；同一主题的后续轮次复用已有 topic id。没有值得建树的语义内容就输出 {"topic":null,"claims":[],"links":[]}。',
    ].filter((line) => line !== '').join('\n');
}

/**
 * 解析语义建树结果；结构非法时返回 null，让调用方回退确定性提取。
 * @param {string} text
 * @param {number} [maxNodes]
 */
export function parseTurnPlanResponse(text, maxNodes = 12) {
    const parsed = jsonBody(text);
    if (parsed === null) return null;
    let topic = null;
    if (parsed.topic !== null && parsed.topic !== undefined && typeof parsed.topic === 'object') {
        if (typeof parsed.topic.id === 'string' && /^n\d+$/u.test(parsed.topic.id)) {
            topic = { id: parsed.topic.id };
        } else {
            const title = shortText(parsed.topic.title, 120);
            if (title !== '') {
                topic = {
                    title,
                    summary: shortText(parsed.topic.summary, 600),
                    digest: shortText(parsed.topic.digest, 160),
                };
            }
        }
    }
    const claims = [];
    const rawClaims = Array.isArray(parsed.claims) ? parsed.claims : [];
    for (const raw of rawClaims) {
        if (raw === null || typeof raw !== 'object') continue;
        if (!LLM_CLAIM_KINDS.includes(raw.kind)) continue;
        const title = shortText(raw.title, 80);
        if (title === '') continue;
        const tempId = typeof raw.tempId === 'string' && /^[A-Za-z][\w-]{0,31}$/u.test(raw.tempId) ? raw.tempId : null;
        const parent = typeof raw.parent === 'string' ? raw.parent.trim().slice(0, 40) : '';
        const status = SEMANTIC_STATUS.includes(raw.status) ? raw.status : undefined;
        claims.push({
            tempId,
            kind: raw.kind,
            title,
            summary: shortText(raw.summary, 400),
            parent: parent === '' ? null : parent,
            ...(status !== undefined ? { status } : {}),
        });
        if (claims.length >= maxNodes) break;
    }
    const links = [];
    const rawLinks = Array.isArray(parsed.links) ? parsed.links : [];
    for (const raw of rawLinks) {
        if (raw === null || typeof raw !== 'object') continue;
        const from = typeof raw.from === 'string' ? raw.from.trim() : '';
        const to = typeof raw.to === 'string' ? raw.to.trim() : '';
        if (from === '' || to === '' || from === to) continue;
        if (!SEMANTIC_EDGE_KINDS.includes(raw.kind)) continue;
        links.push({ from, to, kind: raw.kind });
    }
    return { topic, claims, links };
}

/**
 * 调用模型选择/新建目标。
 * @param {{llm: object, config: object, text: string, goals?: object[]}} input
 */
export async function chooseGoalWithLlm(input) {
    const config = input.config ?? {};
    const text = await callLlmText({
        llm: input.llm,
        provider: config.provider,
        model: config.model,
        prompt: buildGoalPrompt({ text: input.text, goals: input.goals ?? [] }),
        system: SEMANTIC_SYSTEM_PROMPT,
        maxTokens: Math.min(Number.isInteger(config.maxOutputTokens) ? config.maxOutputTokens : 1200, 800),
        timeoutMs: config.timeoutMs,
        purpose: 'explore-tree-goal',
    });
    return parseGoalResponse(text);
}

/**
 * 调用模型生成一轮的语义建树计划。
 * @param {{llm: object, config: object, payload: object}} input
 */
export async function planTurnWithLlm(input) {
    const config = input.config ?? {};
    const maxNodes = Number.isInteger(config.maxClaims) ? config.maxClaims : 12;
    const text = await callLlmText({
        llm: input.llm,
        provider: config.provider,
        model: config.model,
        prompt: buildTurnPlanPrompt({ ...input.payload, maxNodes, maxInputChars: config.maxInputChars }),
        system: SEMANTIC_SYSTEM_PROMPT,
        maxTokens: config.maxOutputTokens,
        timeoutMs: config.timeoutMs,
        purpose: 'explore-tree-plan',
    });
    return parseTurnPlanResponse(text, maxNodes);
}

/** 保留头尾的截断，避免把「结论在最后」的推理丢掉。 */function clipMiddle(text, limit) {
    if (typeof text !== 'string') return '';
    if (limit <= 0 || text.length <= limit) return text;
    const head = Math.floor(limit * 0.7);
    const tail = limit - head;
    return `${text.slice(0, head)}\n…（中间省略 ${text.length - limit} 字）…\n${text.slice(-tail)}`;
}
