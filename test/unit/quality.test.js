import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ResearchExtractor } from '../../src/core/extract.js';
import {
    cleanNodeSummary,
    cleanNodeTitle,
    isPlaceholderTopicTitle,
    isRolePromptTitle,
    isSelfInstruction,
    stripNarrationLead,
    truncateAtBoundary,
} from '../../src/core/quality.js';
import { classifyClaim } from '../../src/core/select.js';
import { WorkspaceGraphStore } from '../../src/core/store.js';

const SESSION = 's1';

test('isRolePromptTitle/isPlaceholderTopicTitle：角色提示与占位标题不进主干', () => {
    assert.equal(isRolePromptTitle('你是 code-auditor，负责审计并发安全。'), true);
    assert.equal(isRolePromptTitle('你是一名研究员，请调查缓存问题'), true);
    assert.equal(isRolePromptTitle('You are a code reviewer.'), true);
    assert.equal(isRolePromptTitle('Act as a reviewer for this patch'), true);
    assert.equal(isRolePromptTitle('作为验证者，检查失败重试逻辑'), true);
    assert.equal(isRolePromptTitle('加固 graph.lock 瞬时错误重试'), false);
    assert.equal(isPlaceholderTopicTitle('本轮研究'), true);
    assert.equal(isPlaceholderTopicTitle('第 2 轮研究'), true);
    assert.equal(isPlaceholderTopicTitle('第 2 轮（缺少开始事件）'), true);
    assert.equal(isPlaceholderTopicTitle('接入前的研究过程'), true);
    assert.equal(isPlaceholderTopicTitle('排查文件锁竞争'), false);
});

test('stripNarrationLead：反复剥连接词/口头语，不动实义主语', () => {
    assert.equal(stripNarrationLead('But also the cache is cold'), 'the cache is cold');
    assert.equal(stripNarrationLead('So 增加动画'), '增加动画');
    assert.equal(stripNarrationLead('The cache is cold'), 'The cache is cold');
});

test('truncateAtBoundary：按词/标点边界截断，不切断单词', () => {
    const source = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega '.repeat(3);
    const out = truncateAtBoundary(source, 120);
    assert.ok(out.length <= 120);
    assert.ok(out.endsWith('…'));
    const head = out.slice(0, -1);
    assert.ok(source.startsWith(head), '截断后仍是原文前缀');
    const next = source[head.length];
    assert.ok(next === ' ' || next === undefined, `截断点应落在空格边界，实际下一字符是 ${JSON.stringify(next)}`);
    assert.equal(truncateAtBoundary('short title', 120), 'short title');
});

test('cleanNodeTitle：去口头前缀、按边界截断、保留负号与显式标签后的正文', () => {
    assert.equal(cleanNodeTitle('But also the cache is cold'), 'The cache is cold');
    assert.equal(cleanNodeTitle('假设：配额应该按层分配，而不是先到先得'), '配额应该按层分配，而不是先到先得');
    assert.equal(cleanNodeTitle('-0.5% p95 回归说明新实现略慢'), '-0.5% p95 回归说明新实现略慢');
    const long = 'The running dsh web server may have been started before v0.32.0 was written, so the loaded code is stale and the UI shows the old bundle until the process restarts';
    const title = cleanNodeTitle(long, 120);
    assert.ok(title.length <= 120);
    assert.ok(title.endsWith('…'));
    const head = title.slice(0, -1);
    assert.ok(long.includes(head), '标题前缀应来自原文');
    const next = long[long.indexOf(head) + head.length];
    assert.ok(next === ',' || next === ' ' || next === ';', '截断点不应落在单词中间');
});

test('cleanNodeSummary：与标题完全相同则丢弃，截断标题只保留增量', () => {
    assert.equal(cleanNodeSummary('The cache is cold', 'The cache is cold'), '');
    assert.equal(cleanNodeSummary('The cache is cold', 'the cache is cold'), '');
    const long = 'The running dsh web server may have been started before v0.32.0 was written, so the loaded code is stale and the UI shows the old bundle until the process restarts';
    const title = cleanNodeTitle(long, 60);
    const summary = cleanNodeSummary(long, title);
    assert.ok(summary === '' || summary.length >= 24);
    if (summary !== '') assert.ok(!summary.startsWith(title.slice(0, -1)), '摘要不应再次重复标题前缀');
});

test('isSelfInstruction：只挡过程指令，不误伤观察句与显式假设', () => {
    for (const text of [
        'Read the memory and the key files',
        'Read select.js classifyClaim now plus extract.js quality functions since C is next but after A',
        'Final answer',
        'Final answer in Chinese summarizing the three workflows',
        'This gives evidence of what current extraction produces and what to improve',
        'But I might have read select.js details I need for C',
    ]) {
        assert.equal(isSelfInstruction(text), true, text);
    }
    for (const text of [
        'Check output confirms the lock was released',
        'Test output shows 4 failures in the lock test',
        'Check whether there are uncommitted changes',
        'The running dsh web server may have been started before v0.32.0',
        '假设：缓存键缺少用户命名空间导致数据串用',
    ]) {
        assert.equal(isSelfInstruction(text), false, text);
    }
});

test('classifyClaim：推测语气归假设，过程旁白归 note', () => {
    assert.equal(
        classifyClaim('But the running dsh web server may have been started before v0.32.0 was written, so the loaded code is stale').kind,
        'hypothesis',
        'may have been ... so ... 仍是一条假设，不是已成立的结论',
    );
    for (const text of [
        'Read select.js classifyClaim now plus extract.js quality functions since C is next but after A',
        'Final answer in Chinese summarizing the three workflows',
        'This gives evidence of what current extraction produces and what to improve',
    ]) {
        assert.equal(classifyClaim(text).kind, 'note', text);
    }
});

test('ranked：过程旁白不落节点，长标题不切断单词，摘要不重复标题', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'explore-quality-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = new WorkspaceGraphStore({ root, flushDelayMs: 60_000 });
    const extractor = new ResearchExtractor({
        store,
        logger: { warn: () => {}, error: () => {} },
    });
    const long = 'The running dsh web server may have been started before v0.32.0 was written, so the loaded code is stale and the UI shows the old bundle until the process restarts';
    await extractor.handle({ type: 'turn.start', sessionId: SESSION, turn: 1 });
    await extractor.handle({
        type: 'assistant.reasoning',
        sessionId: SESSION,
        turn: 1,
        text: [
            'Let me read the memory and the key files.',
            'Read select.js classifyClaim now plus extract.js quality functions since C is next but after A.',
            'Final answer in Chinese summarizing the three workflows.',
            'This gives evidence of what current extraction produces and what to improve.',
            '假设：缓存键缺少用户命名空间导致数据串用。',
            `Either way ${long}`,
            '结论：统一缓存键编码后命中率恢复到 98%。',
        ].join('\n\n'),
    });
    await extractor.handle({ type: 'turn.end', sessionId: SESSION, turn: 1, text: '' });

    const thoughts = [...store.state.nodes.values()].filter((node) => (
        ['question', 'hypothesis', 'evidence', 'decision', 'conclusion', 'dead_end'].includes(node.kind)
    ));
    assert.ok(thoughts.length >= 2, '真实的假设与结论应保留');
    assert.ok(thoughts.some((node) => node.kind === 'hypothesis' && node.title.includes('缓存键')), '显式假设保留');
    assert.ok(thoughts.some((node) => node.kind === 'conclusion'), '显式结论保留');
    for (const node of thoughts) {
        assert.ok(!/^(?:Read |Let me|Final answer|This gives evidence)/iu.test(node.title), `旁白不应落节点：${node.title}`);
        assert.ok(node.title.length <= 120, node.title);
        assert.notEqual(node.summary ?? '', node.title, `${node.kind} 的摘要不应与标题完全相同`);
    }
});
