import assert from 'node:assert/strict';
import test from 'node:test';

import { addNode, createGraphState } from '../../src/core/graph.js';
import {
    applyTopicTitleMigration,
    planTopicTitleMigration,
} from '../../src/core/migrate.js';

const NOW = '2026-11-01T00:00:00.000Z';

function setup() {
    const state = createGraphState({ workspaceRoot: '/tmp/topic-title-test', now: NOW });
    const goal = addNode(state, { kind: 'goal', title: '研究轨迹插件' }, { now: NOW });
    return { state, goal };
}

test('planTopicTitleMigration：角色提示/占位标题用子节点标题替换', () => {
    const { state, goal } = setup();
    const roleTopic = addNode(state, {
        kind: 'topic',
        parentId: goal.id,
        title: '你是 code-auditor，负责审计并发安全。',
    }, { now: NOW });
    addNode(state, { kind: 'evidence', parentId: roleTopic.id, title: '回放日志里 3 次双进程进入临界区' }, { now: NOW });
    addNode(state, { kind: 'decision', parentId: roleTopic.id, title: '锁等待应识别瞬时竞争而不是删除锁' }, { now: NOW });

    const hypothesisOnly = addNode(state, {
        kind: 'topic',
        parentId: goal.id,
        title: '你是一名数据工程师，请调查指标',
    }, { now: NOW });
    addNode(state, {
        kind: 'hypothesis',
        parentId: hypothesisOnly.id,
        title: '缓存命中率可能因为 TTL 变短而下降',
    }, { now: NOW });

    const placeholderTopic = addNode(state, {
        kind: 'topic',
        parentId: goal.id,
        title: '本轮研究',
    }, { now: NOW });
    addNode(state, { kind: 'conclusion', parentId: placeholderTopic.id, title: '缓存前缀必须保持稳定' }, { now: NOW });

    const good = addNode(state, { kind: 'topic', parentId: goal.id, title: '建树算法' }, { now: NOW });
    const manual = addNode(state, {
        kind: 'topic',
        parentId: goal.id,
        title: '你是一名研究员，请调查缓存',
        tags: ['manual'],
    }, { now: NOW });
    const archived = addNode(state, {
        kind: 'topic',
        parentId: goal.id,
        title: '接入前的研究过程',
        tags: ['archived'],
    }, { now: NOW });
    const empty = addNode(state, { kind: 'topic', parentId: goal.id, title: '第 2 轮研究' }, { now: NOW });

    const plan = planTopicTitleMigration(state);
    assert.equal(plan.changes.length, 2);
    const byId = new Map(plan.changes.map((change) => [change.id, change]));
    assert.equal(byId.get(roleTopic.id).after, '锁等待应识别瞬时竞争而不是删除锁');
    assert.equal(byId.get(roleTopic.id).reason, '角色提示');
    assert.equal(byId.get(placeholderTopic.id).after, '缓存前缀必须保持稳定');
    assert.equal(byId.get(placeholderTopic.id).reason, '占位标题');
    assert.ok(!byId.has(good.id));
    assert.ok(!byId.has(manual.id));
    assert.ok(!byId.has(archived.id));
    assert.ok(!byId.has(empty.id));
    assert.ok(!byId.has(hypothesisOnly.id));
    assert.ok(plan.skipped.some((item) => item.id === empty.id && item.reason.includes('没有可用子标题')));
    assert.ok(plan.skipped.some((item) => item.id === hypothesisOnly.id && item.reason.includes('没有可用子标题')));

    const beforeUpdatedAt = roleTopic.updatedAt;
    const applied = applyTopicTitleMigration(state, plan);
    assert.equal(applied.updated, 2);
    assert.equal(state.nodes.get(roleTopic.id).title, '锁等待应识别瞬时竞争而不是删除锁');
    assert.equal(state.nodes.get(placeholderTopic.id).title, '缓存前缀必须保持稳定');
    assert.ok(state.nodes.get(roleTopic.id).tags.includes('topic-title-migrated'));
    assert.equal(state.nodes.get(roleTopic.id).updatedAt, beforeUpdatedAt, '改名不应刷新活跃时间');
});

test('planTopicTitleMigration：没有子节点时退回 summary 首行', () => {
    const { state, goal } = setup();
    const topic = addNode(state, {
        kind: 'topic',
        parentId: goal.id,
        title: '你是一名研究员，请调查缓存命中率下降。',
        summary: '缓存命中率下降\n需要对比最近改动。',
    }, { now: NOW });

    const plan = planTopicTitleMigration(state);
    assert.equal(plan.changes.length, 1);
    assert.equal(plan.changes[0].after, '缓存命中率下降');
});
