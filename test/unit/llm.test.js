import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeConfig } from '../../src/host/config.js';
import {
    buildDigestPrompt,
    buildExtractPrompt,
    buildGoalPrompt,
    buildTurnPlanPrompt,
    callLlmText,
    chooseGoalWithLlm,
    parseExtractResponse,
    parseGoalResponse,
    parseTurnPlanResponse,
    planTurnWithLlm,
    summarizeTopicWithLlm,
} from '../../src/host/llm.js';

function fakeLlm(chunks) {
    const calls = [];
    const llm = {
        async prepareCall(config, signal) {
            calls.push({ config, signal });
            assert.ok(signal === undefined || typeof signal.throwIfAborted === 'function');
            return {
                config,
                stream: async function* stream(options) {
                    calls.push({ options });
                    for (const chunk of chunks) yield chunk;
                },
            };
        },
    };
    return { llm, calls };
}

test('parseExtractResponse：容错代码块、过滤非法 kind、限制条数与父节点', () => {
    const text = '```json\n{"claims":[\n'
        + '{"kind":"hypothesis","title":"缓存失配源于工具顺序","summary":"diff 显示 system 段多了 214 字节","parentId":"n12"},\n'
        + '{"kind":"goal","title":"非法类型不应落库"},\n'
        + '{"kind":"evidence","title":"  "},\n'
        + '{"kind":"evidence","title":"请求前缀多了 214 字节","parentId":"not-a-node"}\n'
        + ']}\n```';
    const claims = parseExtractResponse(text, 5);
    assert.equal(claims.length, 2);
    assert.equal(claims[0].kind, 'hypothesis');
    assert.equal(claims[0].parentId, 'n12');
    assert.equal(claims[1].parentId, null, '非法 parentId 要丢掉');
    assert.ok(parseExtractResponse('not json').length === 0);
    assert.ok(parseExtractResponse('{"claims":[{"kind":"hypothesis","title":"a"},{"kind":"hypothesis","title":"b"}]}', 1).length === 1);
});

test('buildExtractPrompt：包含意图、已有节点与推理摘录', () => {
    const prompt = buildExtractPrompt({
        intent: '优化建树算法',
        reasoning: '假设：配额先到先得导致后面真正重要的结论进不来。'.repeat(6),
        claims: [{ id: 'n3', kind: 'hypothesis', title: '配额先到先得' }],
        maxClaims: 4,
        maxInputChars: 2000,
    });
    assert.ok(prompt.includes('优化建树算法'));
    assert.ok(prompt.includes('n3 hypothesis: 配额先到先得'));
    assert.ok(prompt.includes('最多 4 条'));
    assert.ok(prompt.includes('推理摘录'));
});

test('parseGoalResponse：复用 id / 新建标题 / 非法结构回退', () => {
    assert.deepEqual(parseGoalResponse('\u0060\u0060\u0060json\n{"goalId":"n12"}\n\u0060\u0060\u0060'), { goalId: 'n12' });
    assert.deepEqual(parseGoalResponse('{"title":" 缓存前缀稳定性 ","summary":"确认工具面与提示段不变"}'), {
        title: '缓存前缀稳定性',
        summary: '确认工具面与提示段不变',
    });
    assert.equal(parseGoalResponse('not json'), null);
    assert.equal(parseGoalResponse('{"goalId":"bad"}'), null);
    assert.equal(parseGoalResponse('{"title":"   "}'), null);
});

test('parseTurnPlanResponse：过滤非法 kind/边、限制 claims、保留主题', () => {
    const text = JSON.stringify({
        topic: { title: '前缀稳定性', summary: '工具面与提示段保持不变', digest: '已定位到工具面' },
        claims: [
            { tempId: 'c1', kind: 'hypothesis', title: '工具面变化会破坏前缀', summary: '对比两次快照', parent: 'topic', status: 'open' },
            { tempId: 'c2', kind: 'evidence', title: '快照字节一致', summary: '前后 diff 为空', parent: 'c1', status: 'done' },
            { tempId: 'c3', kind: 'goal', title: '非法类型' },
            { tempId: 'c4', kind: 'question', title: '   ' },
        ],
        links: [
            { from: 'c2', to: 'c1', kind: 'supports' },
            { from: 'c2', to: 'c1', kind: 'invalid' },
            { from: 'c2', to: 'c2', kind: 'related' },
        ],
    });
    const plan = parseTurnPlanResponse(text, 12);
    assert.equal(plan.topic.title, '前缀稳定性');
    assert.equal(plan.topic.digest, '已定位到工具面');
    assert.equal(plan.claims.length, 2);
    assert.equal(plan.claims[0].tempId, 'c1');
    assert.equal(plan.claims[1].parent, 'c1');
    assert.equal(plan.claims[1].status, 'done');
    assert.deepEqual(plan.links, [{ from: 'c2', to: 'c1', kind: 'supports' }]);
    assert.equal(parseTurnPlanResponse(text, 1).claims.length, 1, 'claims 受 maxNodes 限制');
    assert.equal(parseTurnPlanResponse('not json'), null);
});

test('buildGoalPrompt/buildTurnPlanPrompt：带上已有目标、主题、节点与输出约束', () => {
    const goalPrompt = buildGoalPrompt({
        text: '继续研究前缀稳定性',
        goals: [{ id: 'n3', title: '前缀稳定性', summary: '工具面不变' }],
    });
    assert.ok(goalPrompt.includes('n3 前缀稳定性'));
    assert.ok(goalPrompt.includes('复用旧目标'));
    const planPrompt = buildTurnPlanPrompt({
        intent: '检查工具面',
        goal: { id: 'n3', title: '前缀稳定性' },
        topics: [{ id: 'n7', title: '工具面', openLeaves: 2 }],
        nodes: [{ id: 'n9', kind: 'hypothesis', title: '工具面变化会破坏前缀', parentId: 'n7' }],
        reasoning: '对比两次快照'.repeat(20),
        answer: '前缀未变',
        maxNodes: 5,
    });
    assert.ok(planPrompt.includes('n7 工具面（未决叶根 2）'));
    assert.ok(planPrompt.includes('n9 [hypothesis] 工具面变化会破坏前缀（父 n7）'));
    assert.ok(planPrompt.includes('最多 5 条 claims'));
});

test('chooseGoalWithLlm/planTurnWithLlm：走宿主 llm 并解析结构', async () => {
    const { llm, calls } = fakeLlm([
        { type: 'text-delta', text: '{"goalId":"n3"}' },
        { type: 'finish', reason: { kind: 'stop' } },
    ]);
    const decision = await chooseGoalWithLlm({
        llm,
        config: { provider: 'deepseek', model: 'chat', timeoutMs: 5000 },
        text: '继续研究前缀稳定性',
        goals: [{ id: 'n3', title: '前缀稳定性' }],
    });
    assert.deepEqual(decision, { goalId: 'n3' });
    assert.equal(calls[0].config.provider, 'deepseek');
    assert.equal(calls[1].options.purpose, 'explore-tree-goal');

    const { llm: planLlm, calls: planCalls } = fakeLlm([
        { type: 'text-delta', text: '{"topic":{"id":"n7"},"claims":[{"tempId":"c1","kind":"hypothesis","title":"工具面变化","parent":"topic"}]}' },
        { type: 'finish', reason: { kind: 'stop' } },
    ]);
    const plan = await planTurnWithLlm({
        llm: planLlm,
        config: { provider: 'p', model: 'm', maxClaims: 3, maxOutputTokens: 900 },
        payload: { intent: '检查工具面', goal: { id: 'n3', title: '前缀稳定性' } },
    });
    assert.deepEqual(plan.topic, { id: 'n7' });
    assert.equal(plan.claims.length, 1);
    assert.equal(planCalls[1].options.purpose, 'explore-tree-plan');
    assert.equal(planCalls[0].config.maxTokens, 900);
});

test('callLlmText：走宿主 llm 服务并用 text-delta 拼出回复', async () => {
    const { llm, calls } = fakeLlm([
        { type: 'text-delta', text: '{"claims":[' },
        { type: 'text-delta', text: '{"kind":"conclusion","title":"固定工具面"}]}' },
        { type: 'finish', reason: { kind: 'stop' } },
    ]);
    const text = await callLlmText({ llm, provider: 'deepseek', model: 'chat', prompt: 'hi', system: 'sys' });
    assert.ok(text.includes('固定工具面'));
    assert.equal(calls[0].config.provider, 'deepseek');
    assert.equal(calls[0].config.model, 'chat');
    assert.equal(calls[1].options.messages[0].role, 'user');
    assert.equal(calls[1].options.system, 'sys');
});

test('callLlmText：终端 finish 为 error 时抛错', async () => {
    const { llm } = fakeLlm([{ type: 'finish', reason: { kind: 'error', failure: { message: 'quota exceeded' } } }]);
    await assert.rejects(() => callLlmText({ llm, provider: 'p', model: 'm', prompt: 'hi' }), /quota/);
});

test('normalizeConfig：llm 字段收敛与默认值', () => {
    const defaults = normalizeConfig({});
    assert.equal(defaults.llm.enabled, false);
    assert.equal(defaults.llm.primary, true, '语义主路径默认开启，但受 enabled 总开关约束');
    assert.equal(defaults.llm.planMaxNodes, 12);
    assert.equal(defaults.llm.maxClaims, 6);
    const custom = normalizeConfig({ llm: { enabled: true, primary: false, planMaxNodes: 999, provider: ' deepseek ', model: 'chat', maxClaims: 99, timeoutMs: 10, unknown: 1 } });
    assert.equal(custom.llm.enabled, true);
    assert.equal(custom.llm.provider, 'deepseek');
    assert.equal(custom.llm.model, 'chat');
    assert.equal(custom.llm.primary, false);
    assert.equal(custom.llm.planMaxNodes, 40, 'planMaxNodes 收敛到上限');
    assert.equal(custom.llm.maxClaims, 20, '超界值收敛到上限');
    assert.equal(custom.llm.timeoutMs, 1000, '低于下限收敛');
});

test('summarizeTopicWithLlm：清洗代码块并截断到 120 字', async () => {
    const { llm, calls } = fakeLlm([
        { type: 'text-delta', text: '```\n核心结论：' },
        { type: 'text-delta', text: '长'.repeat(140) + '\n```' },
        { type: 'finish', reason: { kind: 'stop' } },
    ]);
    const digest = await summarizeTopicWithLlm({
        llm,
        config: { provider: 'deepseek', model: 'chat', timeoutMs: 5000, maxOutputTokens: 300 },
        topic: { title: '处理面板结构问题' },
        children: [{ kind: 'hypothesis', title: '节点详情过长', digest: '收成摘要 + 展开' }],
    });
    assert.ok(digest.startsWith('核心结论'));
    assert.ok(digest.length <= 120);
    const prompt = buildDigestPrompt({ title: '处理面板结构问题' }, [
        { kind: 'hypothesis', title: '节点详情过长', digest: '收成摘要 + 展开' },
    ]);
    assert.ok(prompt.includes('1. [hypothesis] 节点详情过长（收成摘要 + 展开）'));
    assert.ok(prompt.includes('不得补充新事实'));
    assert.equal(calls[1].options.purpose, 'explore-tree-digest');
});
