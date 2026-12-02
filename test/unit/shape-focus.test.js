import assert from 'node:assert/strict';
import test from 'node:test';

import { addNode, createGraphState } from '../../src/core/graph.js';
import { shapeOf } from '../../src/core/shape.js';

const NOW = '2026-01-01T00:00:00.000Z';

test('节点 id 超过 9 时，焦点仍选最近创建的叶子而不是按字符串排序', () => {
    const graph = createGraphState({ workspaceRoot: 'C:/ws', now: NOW });
    const goal = addNode(graph, { kind: 'goal', title: '目标', status: 'active' }, { now: NOW });
    let parent = goal.id;
    let leaf = goal;
    for (let index = 0; index < 12; index += 1) {
        leaf = addNode(graph, { parentId: parent, kind: 'hypothesis', title: '链 ' + index }, { now: NOW });
        addNode(graph, { parentId: leaf.id, kind: 'evidence', title: '证据 ' + index }, { now: NOW });
        parent = leaf.id;
    }

    const shape = shapeOf(graph, goal.id, { now: NOW });
    assert.equal(shape.spine[shape.spine.length - 1], leaf.id);
    assert.equal(shape.spineDepth, 12);
});
