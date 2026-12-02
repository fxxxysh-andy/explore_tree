import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { addNode, createGraphState, sessionOf, setActiveNode, toJSON } from '../../src/core/graph.js';
import { planGraphCleanup } from '../../src/core/migrate-clean.js';
import { WorkspaceGraphStore } from '../../src/core/store.js';

const NOW = '2026-11-01T00:00:00.000Z';

function setup() {
    const state = createGraphState({ workspaceRoot: '/tmp/clean-test', now: NOW });
    const goal = addNode(state, { kind: 'goal', title: '清理历史图', now: NOW });
    const topic = addNode(state, {
        kind: 'topic',
        parentId: goal.id,
        title: '建树算法',
        summary: '配额先到先得导致过程旁白占满槽位',
        now: NOW,
    });
    const step = addNode(state, { kind: 'step', parentId: goal.id, title: '第 1 轮：优化建树', now: NOW });
    const hypothesis = addNode(state, {
        kind: 'hypothesis',
        parentId: step.id,
        title: '配额先到先得导致过程旁白占满槽位',
        now: NOW,
    });
    const emptyStep = addNode(state, { kind: 'step', parentId: goal.id, title: '第 2 轮：空步骤', now: NOW });
    const keep = addNode(state, { kind: 'hypothesis', parentId: topic.id, title: 'graph.json', now: NOW });
    const drop = addNode(state, { kind: 'hypothesis', parentId: topic.id, title: 'graph.json', now: NOW });
    addNode(state, { kind: 'artifact', parentId: keep.id, title: 'graph.json 快照', now: NOW });
    const noise = addNode(state, {
        kind: 'question',
        parentId: topic.id,
        title: '要不要先看看代码？',
        tags: ['reasoning-noise'],
        now: NOW,
    });
    const note = addNode(state, { kind: 'note', parentId: step.id, title: '让我先看看代码', now: NOW });
    const archived = addNode(state, {
        kind: 'hypothesis',
        parentId: topic.id,
        title: '旧假设：先做全量重建',
        tags: ['archived', 'auto-curated'],
        now: NOW,
    });
    const longTitle = '这是一条非常长的标题'.repeat(8);
    const long = addNode(state, { kind: 'conclusion', parentId: topic.id, title: longTitle, now: NOW });
    return { state, goal, topic, step, emptyStep, hypothesis, keep, drop, noise, note, archived, long };
}

test('planGraphCleanup：合并、迁移、删除噪声/note/归档/空 step、截断标题', () => {
    const { state, topic, step, hypothesis, keep, drop, noise, note, archived, long } = setup();
    sessionOf(state, 'session-drop', NOW);
    setActiveNode(state, 'session-drop', drop.id, NOW);
    sessionOf(state, 'session-noise', NOW);
    setActiveNode(state, 'session-noise', noise.id, NOW);
    const plan = planGraphCleanup(state, { maxTitle: 60 });
    assert.equal(state.nodes.get(hypothesis.id).parentId, step.id, 'plan 不应改动图');

    const merges = plan.operations.filter((op) => op.t === 'merge');
    assert.equal(merges.length, 1);
    assert.equal(merges[0].keepId, keep.id, '保留有子节点的重复项');
    assert.equal(merges[0].dropId, drop.id);

    const move = plan.operations.find((op) => op.t === 'moveNode' && op.id === hypothesis.id);
    assert.ok(move, '相关假设应迁到 topic');
    assert.equal(move.parentId, topic.id);
    assert.equal(move.preserveUpdatedAt, true);

    const removedIds = new Set(plan.operations.filter((op) => op.t === 'remove').map((op) => op.id));
    assert.ok(removedIds.has(drop.id), '合并占位应删除');
    assert.ok(removedIds.has(noise.id), '噪声叶应删除');
    assert.ok(removedIds.has(note.id), '旧 note 应删除');
    assert.ok(removedIds.has(archived.id), '归档节点应删除');
    assert.ok(removedIds.has(step.id), '语义子节点迁走后 step 变空，应删除');
    assert.ok(removedIds.size >= 6);

    const titleOp = plan.operations.find((op) => op.t === 'updateNode' && op.id === long.id);
    assert.ok(titleOp, '超长标题应截断');
    assert.ok(titleOp.patch.title.length <= 61, '截断后含省略号不超过 61 字');
    assert.equal(titleOp.preserveUpdatedAt, true);
    assert.equal(plan.summary.remaining, state.nodes.size - removedIds.size);

    const sessionOps = plan.operations.filter((op) => op.t === 'session');
    assert.deepEqual(
        sessionOps.map((op) => [op.sessionId, op.activeNodeId]).sort(),
        [['session-drop', keep.id], ['session-noise', topic.id]],
        '被合并/删除节点的会话游标应回填到保留者或父节点',
    );
    assert.equal(plan.summary.sessions, 2);
});

test('planGraphCleanup：激进模式删除 trace 与 dead_end，保留论据节点', () => {
    const { state, step, hypothesis } = setup();
    const artifact = addNode(state, { kind: 'artifact', parentId: step.id, title: 'graph.json', now: NOW });
    const failure = addNode(state, { kind: 'dead_end', parentId: step.id, title: '失败：run_code', now: NOW });
    const plan = planGraphCleanup(state, { dropTrace: true, dropDeadEnds: true });
    const removedIds = new Set(plan.operations.filter((op) => op.t === 'remove').map((op) => op.id));
    assert.ok(removedIds.has(step.id), 'step 应删除');
    assert.ok(removedIds.has(artifact.id), 'artifact 应删除');
    assert.ok(removedIds.has(failure.id), 'dead_end 应删除');
    assert.ok(!removedIds.has(hypothesis.id), '论据节点应保留');
    assert.equal(plan.summary.trace, 4, '两个 step 与两个 artifact 计入 trace');
    assert.equal(plan.summary.deadEnds, 1);
    assert.ok(plan.summary.remaining < state.nodes.size);
});

test('planGraphCleanup + store：按计划落盘后节点减少且旧时间戳不变', async () => {
    const { state, topic, step, hypothesis, long } = setup();
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'explore-clean-'));
    await fsp.mkdir(path.join(dir, '.explore-tree'), { recursive: true });
    await fsp.writeFile(path.join(dir, '.explore-tree', 'graph.json'), JSON.stringify(toJSON(state)), 'utf8');

    const store = new WorkspaceGraphStore({ root: dir, flushDelayMs: 0 });
    await store.open();
    const beforeUpdatedAt = store.state.nodes.get(long.id).updatedAt;
    const plan = planGraphCleanup(store.state, { maxTitle: 60 });
    const applied = await store.applyMany(plan.operations);
    assert.equal(applied, plan.operations.length, '批量应用应全部成功');
    await store.flush();

    const moved = store.state.nodes.get(hypothesis.id);
    assert.equal(moved.parentId, topic.id, '假设应迁到 topic');
    assert.equal(moved.stepId, step.id, '迁移保留原 stepId 作为时间轴');
    assert.equal(store.state.nodes.get(long.id).updatedAt, beforeUpdatedAt, '清理不应刷新旧节点 updatedAt');
    assert.ok(store.state.nodes.get(long.id).title.length <= 61);

    await store.close();
    await fsp.rm(dir, { recursive: true, force: true });
});
