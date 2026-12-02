import assert from 'node:assert/strict';
import test from 'node:test';

import { renderFrontier } from '../../src/core/compact.js';
import { computeFrontier } from '../../src/core/frontier.js';
import { addNode, createGraphState } from '../../src/core/graph.js';
import { computePlan, planFromShape } from '../../src/core/policy.js';
import { shapeOf } from '../../src/core/shape.js';

const NOW = '2026-01-01T00:00:00.000Z';

function state() {
    return createGraphState({ workspaceRoot: 'C:/ws', now: NOW });
}

function goalTree() {
    const graph = state();
    const goal = addNode(graph, { kind: 'goal', title: '目标', status: 'active' }, { now: NOW });
    const topic = addNode(graph, { parentId: goal.id, kind: 'topic', title: '主题', status: 'active' }, { now: NOW });
    return { graph, goal, topic };
}

test('chronicle 先补论据链，不直接推验证', () => {
    const { graph, goal, topic } = goalTree();
    const first = addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '假设一' }, { now: NOW });
    addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '假设二' }, { now: NOW });
    addNode(graph, { parentId: goal.id, kind: 'evidence', title: '已有证据' }, { now: NOW });

    const plan = computePlan(graph, { rootId: goal.id });
    assert.equal(plan.verdict, 'chronicle');
    assert.equal(plan.steps[0].move, 'attach');
    assert.ok([first.id, 'n4'].includes(plan.steps[0].targetId), '优先接未链接 claim');
    assert.ok(plan.steps.every((step) => step.move !== 'verify'), 'gate 下不应出现直接验证');
    assert.ok(plan.steps.some((step) => step.move === 'attach'));
    assert.match(plan.notes, /形状：chronicle/);
});

test('one-sided 先设计能推翻的观察，再收敛', () => {
    const { graph, goal } = goalTree();
    for (let index = 0; index < 3; index += 1) {
        const claim = addNode(graph, { parentId: goal.id, kind: 'hypothesis', title: '单侧 ' + index }, { now: NOW });
        addNode(graph, { parentId: claim.id, kind: 'evidence', title: '支持 ' + index }, { now: NOW });
    }

    const plan = computePlan(graph, { rootId: goal.id });
    assert.equal(plan.verdict, 'one-sided');
    assert.equal(plan.steps[0].move, 'falsify');
    assert.match(plan.steps[0].probe, /不是给它找支持/);
    assert.ok(plan.avoid.some((line) => line.includes('不要继续只补支持')));
});

test('deep-narrow 换分支，不在主轴上继续嵌套', () => {
    const { graph, goal } = goalTree();
    let parent = goal.id;
    for (let index = 0; index < 5; index += 1) {
        const claim = addNode(graph, { parentId: parent, kind: 'hypothesis', title: '链 ' + index }, { now: NOW });
        addNode(graph, { parentId: claim.id, kind: 'evidence', title: '证据 ' + index }, { now: NOW });
        parent = claim.id;
    }

    const plan = computePlan(graph, { rootId: goal.id });
    assert.equal(plan.verdict, 'deep-narrow');
    assert.ok(plan.steps.some((step) => step.move === 'diversify'));
    assert.ok(plan.avoid.some((line) => line.includes('不要再沿主轴')));
});

test('saturated 只收敛，不新增假设', () => {
    const { graph, goal } = goalTree();
    const claim = addNode(graph, { parentId: goal.id, kind: 'hypothesis', title: '已解决', status: 'done' }, { now: NOW });
    addNode(graph, { parentId: claim.id, kind: 'conclusion', title: '结论', status: 'done' }, { now: NOW });

    const plan = computePlan(graph, { rootId: goal.id });
    assert.equal(plan.verdict, 'saturated');
    assert.equal(plan.steps[0].move, 'consolidate');
    assert.match(plan.steps[0].probe, /停止扩张/);
    assert.ok(plan.avoid.some((line) => line.includes('不要新增假设')));
});

test('会话游标指向 claim 时，计划回到所属 goal', () => {
    const { graph, goal, topic } = goalTree();
    const claim = addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '当前焦点' }, { now: NOW });
    graph.sessions.set('s1', { id: 's1', activeNodeId: claim.id });

    const plan = computePlan(graph, { sessionId: 's1' });
    assert.equal(plan.rootId, goal.id);
    assert.ok(plan.steps.length > 0);
});

test('frontier 附带可直接执行的 plan', () => {
    const { graph, goal, topic } = goalTree();
    addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '假设' }, { now: NOW });

    const result = computeFrontier(graph, { sessionId: null });
    assert.ok(result.plan !== null);
    assert.equal(result.plan.rootId, goal.id);
    assert.ok(result.plan.steps.length >= 1);
    assert.match(renderFrontier(result), /执行计划/);
});

test('planFromShape 接受已算好的 shape，且空图返回 null', () => {
    const empty = state();
    assert.equal(computePlan(empty, {}), null);

    const { graph, goal, topic } = goalTree();
    addNode(graph, { parentId: topic.id, kind: 'hypothesis', title: '假设' }, { now: NOW });
    const shape = shapeOf(graph, goal.id, { now: NOW });
    const plan = planFromShape(graph, shape);
    assert.equal(plan.rootId, goal.id);
    assert.ok(plan.steps.length >= 1);
});
