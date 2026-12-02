import assert from 'node:assert/strict';
import test from 'node:test';

import { addNode, createGraphState, linkNodes } from '../../src/core/graph.js';
import {
    formatShape,
    semanticChildren,
    semanticSubtree,
    shapeOf,
    workspaceShape,
} from '../../src/core/shape.js';

const NOW = '2026-01-01T00:00:00.000Z';
const OLD = '2025-01-01T00:00:00.000Z';

function state() {
    return createGraphState({ workspaceRoot: 'C:/ws', now: NOW });
}

function tree() {
    const graph = state();
    const goal = addNode(graph, { kind: 'goal', title: '目标', status: 'active' }, { now: NOW });
    const topic = addNode(graph, { parentId: goal.id, kind: 'topic', title: '主题', status: 'active' }, { now: NOW });
    return { graph, goal, topic };
}

test('语义遍历穿透 step：旧图里挂在 step 下的 claim 仍被看见', () => {
    const { graph, topic } = tree();
    const step = addNode(graph, { parentId: topic.id, kind: 'step', title: '第 1 轮' }, { now: NOW });
    const hypothesis = addNode(graph, { parentId: step.id, kind: 'hypothesis', title: '假设' }, { now: NOW });

    assert.deepEqual(semanticChildren(graph, topic.id).map((node) => node.id), [hypothesis.id]);
    const shape = shapeOf(graph, topic.id, { now: NOW });
    assert.equal(shape.openClaims, 1);
    assert.equal(shape.claimCount, 1);
    assert.equal(shape.nodeCount, 2, 'topic + hypothesis，不含 step');
});

test('没有证据的未决 claim 触发 chronicle gate，而不是 verify 建议', () => {
    const { graph, topic } = tree();
    addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '假设一' }, { now: NOW });
    addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '假设二' }, { now: NOW });
    addNode(graph, { parentId: topic.id, kind: 'question', title: '问题' }, { now: NOW });

    const shape = shapeOf(graph, topic.id, { now: NOW });
    assert.equal(shape.openClaims, 3);
    assert.equal(shape.linkedClaims, 0);
    assert.equal(shape.linkage, 0);
    assert.equal(shape.verdict, 'chronicle');
    assert.equal(shape.gate.code, 'linkage');
    assert.match(formatShape(shape), /GATE 补链/);
});

test('证据后代与 contradicts 入边分别计入 coverage 与 falsification', () => {
    const { graph, topic } = tree();
    const supported = addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '有支持' }, { now: NOW });
    const refuted = addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '被反驳' }, { now: NOW });
    addNode(graph, { parentId: supported.id, kind: 'evidence', title: '支持证据' }, { now: NOW });
    const counter = addNode(graph, { kind: 'evidence', title: '反驳证据' }, { now: NOW });
    linkNodes(graph, counter.id, refuted.id, 'contradicts');

    const shape = shapeOf(graph, topic.id, { now: NOW });
    assert.equal(shape.openClaims, 2);
    assert.equal(shape.linkedClaims, 2);
    assert.equal(shape.falsifiedClaims, 1);
    assert.equal(shape.linkage, 1);
    assert.equal(shape.falsification, 0.5);
    assert.equal(shape.gate, null);
    assert.ok(shape.flags.includes('one-sided') === false, 'linked 只有 2 条，不触发 one-sided 门槛');
});

test('单链深树给出 deep-narrow：spineDepth 与 maxWidth', () => {
    const { graph, topic } = tree();
    let parent = topic.id;
    const ids = [];
    for (let index = 0; index < 5; index += 1) {
        const hypothesis = addNode(graph, { parentId: parent, kind: 'hypothesis', title: '链 ' + index }, { now: NOW });
        ids.push(hypothesis.id);
        parent = hypothesis.id;
    }
    addNode(graph, { parentId: ids[0], kind: 'evidence', title: '证据 0' }, { now: NOW });
    addNode(graph, { parentId: ids[1], kind: 'evidence', title: '证据 1' }, { now: NOW });

    const shape = shapeOf(graph, topic.id, { now: NOW });
    assert.equal(shape.openClaims, 5);
    assert.equal(shape.maxWidth, 1);
    assert.equal(shape.branchPoints, 0);
    assert.equal(shape.spineDepth, 5);
    assert.ok(shape.flags.includes('deep-narrow'));
    assert.equal(shape.verdict, 'deep-narrow');
});

test('宽而浅的 topic 给出 wide-shallow（linkage 过 gate 但低于 0.5）', () => {
    const { graph, topic } = tree();
    const hypotheses = [];
    for (let index = 0; index < 7; index += 1) {
        hypotheses.push(addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '并行 ' + index }, { now: NOW }));
    }
    for (let index = 0; index < 3; index += 1) {
        addNode(graph, { parentId: hypotheses[index].id, kind: 'evidence', title: '证据 ' + index }, { now: NOW });
    }

    const shape = shapeOf(graph, topic.id, { now: NOW });
    assert.equal(shape.openClaims, 7);
    assert.equal(shape.maxWidth, 7);
    assert.equal(shape.branchPoints, 1);
    assert.equal(shape.linkage, 0.429);
    assert.equal(shape.gate, null);
    assert.ok(shape.flags.includes('wide-shallow'));
    assert.ok(shape.flags.includes('one-sided'));
    assert.equal(shape.verdict, 'wide-shallow', 'wide 优先于 one-sided');
});

test('只有支持、没有反驳的已链接 claim 给出 one-sided', () => {
    const { graph, topic } = tree();
    for (let index = 0; index < 3; index += 1) {
        const hypothesis = addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '单侧 ' + index }, { now: NOW });
        addNode(graph, { parentId: hypothesis.id, kind: 'evidence', title: '支持 ' + index }, { now: NOW });
    }

    const shape = shapeOf(graph, topic.id, { now: NOW });
    assert.equal(shape.linkedClaims, 3);
    assert.equal(shape.falsifiedClaims, 0);
    assert.ok(shape.flags.includes('one-sided'));
    assert.equal(shape.verdict, 'one-sided');
});

test('长期无证据、无子问题的 open claim 计为 dust 并触发 stalled', () => {
    const { graph, topic } = tree();
    addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '陈旧', updatedAt: OLD }, { now: OLD });
    const fresh = addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '新鲜', updatedAt: NOW }, { now: NOW });
    addNode(graph, { parentId: fresh.id, kind: 'evidence', title: '证据' }, { now: NOW });

    const shape = shapeOf(graph, topic.id, { now: NOW });
    assert.equal(shape.openClaims, 2);
    assert.equal(shape.dustCount, 1);
    assert.equal(shape.dustRatio, 0.5);
    assert.ok(shape.flags.includes('stalled'));
    assert.equal(shape.verdict, 'stalled');
});

test('所有 claim 都已关闭且有结论时给出 saturated', () => {
    const { graph, topic } = tree();
    const hypothesis = addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '已解决', status: 'done' }, { now: NOW });
    addNode(graph, { parentId: hypothesis.id, kind: 'conclusion', title: '结论', status: 'done' }, { now: NOW });

    const shape = shapeOf(graph, topic.id, { now: NOW });
    assert.equal(shape.openClaims, 0);
    assert.equal(shape.saturation, 1);
    assert.ok(shape.flags.includes('saturated'));
    assert.equal(shape.verdict, 'saturated');
});

test('未挂 claim 的 evidence 计入 unlinkedEvidence；挂 claim 的不计', () => {
    const { graph, topic } = tree();
    addNode(graph, { parentId: topic.id, kind: 'evidence', title: '主题级证据' }, { now: NOW });
    const hypothesis = addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '假设' }, { now: NOW });
    addNode(graph, { parentId: hypothesis.id, kind: 'evidence', title: '假设级证据' }, { now: NOW });

    const shape = shapeOf(graph, topic.id, { now: NOW });
    assert.equal(shape.evidenceCount, 2);
    assert.equal(shape.unlinkedEvidence, 1);
});

test('focusId 决定 spine；不在子树里的 focus 回退到最近更新 claim', () => {
    const { graph, topic } = tree();
    const first = addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '先', updatedAt: OLD }, { now: OLD });
    const second = addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '后', updatedAt: NOW }, { now: NOW });

    const focused = shapeOf(graph, topic.id, { now: NOW, focusId: first.id });
    assert.ok(focused.spine.includes(topic.id));
    assert.ok(focused.spine.includes(first.id));
    assert.ok(!focused.spine.includes(second.id));

    const fallback = shapeOf(graph, topic.id, { now: NOW, focusId: 'n999' });
    assert.ok(fallback.spine.includes(second.id));
});

test('workspaceShape 汇总 totals、topic/goal 形状与全局 gate', () => {
    const { graph, goal, topic } = tree();
    addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '假设' }, { now: NOW });
    const secondGoal = addNode(graph, { kind: 'goal', title: '第二个目标', status: 'active' }, { now: NOW });
    addNode(graph, { parentId: secondGoal.id, kind: 'question', title: '问题' }, { now: NOW });

    const result = workspaceShape(graph, { now: NOW });
    assert.equal(result.totals.goals, 2);
    assert.equal(result.totals.topics, 1);
    assert.equal(result.totals.openClaims, 2);
    assert.equal(result.totals.linkedClaims, 0);
    assert.equal(result.verdict, 'chronicle');
    assert.equal(result.gate.code, 'linkage');
    assert.equal(result.goals.length, 2);
    assert.equal(result.topics.length, 1);
    assert.equal(result.goals[0].rootId, goal.id);
});


test('通过语义边连到 claim 的 evidence 不算未挂', () => {
    const { graph, topic } = tree();
    const hypothesis = addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '假设' }, { now: NOW });
    const evidence = addNode(graph, { parentId: topic.id, kind: 'evidence', title: '游离证据' }, { now: NOW });
    linkNodes(graph, evidence.id, hypothesis.id, 'supports');

    const shape = shapeOf(graph, topic.id, { now: NOW });
    assert.equal(shape.evidenceCount, 1);
    assert.equal(shape.unlinkedEvidence, 0);
    assert.equal(shape.linkedClaims, 1);
});

test('workspaceShape 的 dust 全局计数，不在嵌套 topic 间重复', () => {
    const { graph, topic } = tree();
    const nested = addNode(graph, { parentId: topic.id, kind: 'topic', title: '子主题', status: 'active' }, { now: NOW });
    addNode(graph, { parentId: nested.id, kind: 'hypothesis', title: '陈旧', updatedAt: OLD }, { now: OLD });

    const result = workspaceShape(graph, { now: NOW });
    assert.equal(result.totals.openClaims, 1);
    assert.equal(result.totals.dustCount, 1, '同一个 claim 只计一次');
});

test('workspaceShape 的 dust 覆盖 goal 直属 claim', () => {
    const { graph, goal } = tree();
    addNode(graph, { parentId: goal.id, kind: 'hypothesis', title: '目标级陈旧', updatedAt: OLD }, { now: OLD });

    const result = workspaceShape(graph, { now: NOW });
    assert.equal(result.totals.openClaims, 1);
    assert.equal(result.totals.dustCount, 1, '没有 topic 时也要统计');
});

test('semanticSubtree 只返回论证层节点', () => {
    const { graph, topic } = tree();
    const step = addNode(graph, { parentId: topic.id, kind: 'step', title: '步骤' }, { now: NOW });
    const hypothesis = addNode(graph, { parentId: step.id, kind: 'hypothesis', title: '假设' }, { now: NOW });
    addNode(graph, { parentId: step.id, kind: 'action', title: '动作' }, { now: NOW });

    const ids = semanticSubtree(graph, topic.id).map((node) => node.id);
    assert.deepEqual(ids, [topic.id, hypothesis.id]);
});
