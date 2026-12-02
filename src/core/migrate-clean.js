/**
 * P3：旧图清理计划。
 *
 * 默认只做四类可逆、可解释的整理：
 *  1. 合并同一父节点下 kind + 标题完全相同的重复项；
 *  2. 把直接挂在 step 下、且与同 goal 的 topic 足够相似的语义节点迁到 topic；
 *  3. 删除占位/噪声/已归档节点（子节点上移，内容不丢）；
 *  4. 把过长标题截断到可读长度（摘要保留全文）。
 * 激进模式还可删除 trace（step/action/artifact）与 dead_end，只保留论据层。
 *
 * 本模块只生成计划，不写 store；脚本负责备份与批量 apply。
 * 所有操作带 preserveUpdatedAt，避免清理把旧节点刷成“最近活跃”。
 *
 * @module core/migrate-clean
 */
import { childrenOf } from './graph.js';
import { planTrunkMigration } from './migrate.js';
import { normalizeKey } from './fingerprint.js';
import { truncateAtBoundary } from './quality.js';
import { isArchived } from './trunk.js';

/** 这些标签的叶节点是自动治理判定出的过程噪声/质量噪声。 */
const NOISE_TAGS = ['quality-noise', 'reasoning-noise'];
/** 这些 kind 不参与重复合并：goal 保留研究根，topic 由摘要主干治理。 */
const MERGE_SKIP_KINDS = new Set(['goal', 'topic']);
/** 这些 kind 即使归档也不物理删除。 */
const REMOVE_SKIP_KINDS = new Set(['goal', 'topic']);

function tagsOf(node) {
    return Array.isArray(node?.tags) ? node.tags : [];
}

function hasAnyTag(node, tags) {
    const own = tagsOf(node);
    return tags.some((tag) => own.includes(tag));
}

function isNoiseLeaf(state, node) {
    return hasAnyTag(node, NOISE_TAGS) && childrenOf(state, node.id).length === 0;
}

function childrenCount(state, node) {
    return childrenOf(state, node.id).length;
}

/** 选择一个重复组的保留者：未归档、子节点多、命中多、创建早。 */
function pickKeep(state, group) {
    const sorted = [...group].sort((a, b) => {
        const archived = Number(isArchived(a)) - Number(isArchived(b));
        if (archived !== 0) return archived;
        const children = childrenCount(state, b) - childrenCount(state, a);
        if (children !== 0) return children;
        if (a.hits !== b.hits) return b.hits - a.hits;
        return (a.order ?? 0) - (b.order ?? 0);
    });
    return sorted[0];
}

/** 同父同 kind 同标题的重复组。 */
function duplicateGroups(state) {
    const groups = new Map();
    for (const node of state.nodes.values()) {
        if (MERGE_SKIP_KINDS.has(node.kind)) continue;
        if (isArchived(node)) continue;
        if (hasAnyTag(node, ['merged-into'])) continue;
        const title = normalizeKey(node.title);
        if (title.length < 3) continue;
        const key = `${node.parentId ?? ''}\u0000${node.kind}\u0000${title}`;
        const list = groups.get(key);
        if (list === undefined) groups.set(key, [node]);
        else list.push(node);
    }
    return [...groups.values()].filter((group) => group.length > 1);
}

/**
 * 生成清理计划（纯函数，不改图）。
 *
 * @param {object} state
 * @param {{
 *   maxTitle?: number,
 *   similarityThreshold?: number,
 *   removeArchived?: boolean,
 *   removeNoise?: boolean,
 *   dropTrace?: boolean,
 *   dropDeadEnds?: boolean,
 *   now?: string,
 * }} [options]
 * @returns {{operations: object[], summary: object, samples: object}}
 */
export function planGraphCleanup(state, options = {}) {
    const maxTitle = Number.isInteger(options.maxTitle) ? options.maxTitle : 60;
    const threshold = Number.isFinite(options.similarityThreshold) ? options.similarityThreshold : 0.08;
    const removeArchived = options.removeArchived !== false;
    const removeNoise = options.removeNoise !== false;
    const removeNotes = options.removeNotes !== false;
    const dropTrace = options.dropTrace === true;
    const dropDeadEnds = options.dropDeadEnds === true;
    const now = typeof options.now === 'string' ? options.now : undefined;
    const actor = 'cleanup';

    const operations = [];
    const mergedDrops = new Set();
    const mergeGroups = [];

    for (const group of duplicateGroups(state)) {
        const keep = pickKeep(state, group);
        const drops = group.filter((node) => node.id !== keep.id);
        if (drops.length === 0) continue;
        mergeGroups.push({ keepId: keep.id, dropIds: drops.map((node) => node.id), title: keep.title });
        for (const drop of drops) {
            operations.push({
                t: 'merge',
                keepId: keep.id,
                dropId: drop.id,
                closeReason: 'duplicate',
                resolutionBy: 'auto',
                actor,
                ...(now !== undefined ? { at: now } : {}),
            });
            mergedDrops.add(drop.id);
        }
    }

    // 迁移计划要在删除前算好：先记录哪些 step 的直接子节点会离开。
    // 复用 migrate.js 的成熟计划（approach 挂 topic、dependent 挂叶根）。
    const trunkPlan = planTrunkMigration(state, { threshold, limit: 1000 });
    const moves = trunkPlan.changes
        .filter((change) => !mergedDrops.has(change.id) && !isArchived(state.nodes.get(change.id)))
        .map((change) => ({
            id: change.id,
            parentId: change.targetParentId,
            stepId: change.stepId,
            topicId: change.topicId,
            reason: change.reason,
        }));
    const movedAway = new Set(moves.map((move) => move.id));
    const moveSamples = {
        topic: moves.slice(0, 5).map((move) => ({ id: move.id, topicId: move.topicId, reason: move.reason })),
        skipped: trunkPlan.skipped.slice(0, 50),
    };

    // 删除候选：合并后的占位、噪声叶、清空后的 step、归档节点。
    const removals = [];
    const removed = new Set();
    const removeSamples = { merged: [], noise: [], note: [], trace: [], deadEnd: [], emptyStep: [], archived: [] };
    const removeCounts = { merged: 0, noise: 0, note: 0, trace: 0, deadEnd: 0, emptyStep: 0, archived: 0 };

    const addRemoval = (node, kind) => {
        if (removed.has(node.id)) return;
        if (node.kind === 'goal' || REMOVE_SKIP_KINDS.has(node.kind)) return;
        removed.add(node.id);
        removals.push(node.id);
        removeCounts[kind] += 1;
        if (removeSamples[kind].length < 5) removeSamples[kind].push(node.id);
    };

    for (const id of mergedDrops) {
        const node = state.nodes.get(id);
        if (node !== undefined) addRemoval(node, 'merged');
    }

    if (removeNoise) {
        for (const node of state.nodes.values()) {
            if (isNoiseLeaf(state, node)) addRemoval(node, 'noise');
        }
    }

    if (removeNotes) {
        for (const node of state.nodes.values()) {
            if (node.kind === 'note') addRemoval(node, 'note');
        }
    }

    // 树只保留论据层；step/action/artifact 是编年史，默认保留，激进模式直接删除。
    if (dropTrace) {
        for (const node of state.nodes.values()) {
            if (node.kind === 'step' || node.kind === 'action' || node.kind === 'artifact') addRemoval(node, 'trace');
        }
    }

    // 工具失败/验证失败留下的 dead_end 叶，默认保留；激进模式视为噪声删除。
    if (dropDeadEnds) {
        for (const node of state.nodes.values()) {
            if (node.kind === 'dead_end') addRemoval(node, 'deadEnd');
        }
    }

    for (const node of state.nodes.values()) {
        if (node.kind !== 'step') continue;
        if (removed.has(node.id)) continue;
        const remaining = childrenOf(state, node.id).filter((child) => !movedAway.has(child.id) && !removed.has(child.id));
        if (remaining.length === 0 && childrenCount(state, node) > 0) addRemoval(node, 'emptyStep');
        else if (childrenCount(state, node) === 0) addRemoval(node, 'emptyStep');
    }

    if (removeArchived) {
        for (const node of state.nodes.values()) {
            if (!isArchived(node)) continue;
            if (hasAnyTag(node, ['manual'])) continue;
            addRemoval(node, 'archived');
        }
    }

    for (const move of moves) {
        operations.push({
            t: 'moveNode',
            id: move.id,
            parentId: move.parentId,
            actor,
            preserveUpdatedAt: true,
            ...(now !== undefined ? { at: now } : {}),
        });
        const node = state.nodes.get(move.id);
        if (node === undefined) continue;
        const tags = [...new Set([...(Array.isArray(node.tags) ? node.tags : []), 'trunk-migrated'])];
        if (node.stepId !== move.stepId || !Array.isArray(node.tags) || !node.tags.includes('trunk-migrated')) {
            operations.push({
                t: 'updateNode',
                id: move.id,
                patch: { stepId: move.stepId, tags },
                actor,
                preserveUpdatedAt: true,
                ...(now !== undefined ? { at: now } : {}),
            });
        }
    }

    for (const id of removals) {
        operations.push({ t: 'remove', id, actor, ...(now !== undefined ? { at: now } : {}) });
    }

    // 被删除/合并的节点可能还是某个会话的 activeNodeId；把游标改到仍存在的
    // 最近祖先或合并保留者，避免 validateGraph 报 missing active node。
    const redirect = new Map();
    for (const group of mergeGroups) {
        for (const dropId of group.dropIds) redirect.set(dropId, group.keepId);
    }
    for (const id of removals) {
        const node = state.nodes.get(id);
        if (node !== undefined && !redirect.has(id)) redirect.set(id, node.parentId ?? null);
    }
    const resolveActive = (startId) => {
        const seen = new Set();
        let current = startId;
        while (current !== null && current !== undefined) {
            if (seen.has(current)) return null;
            seen.add(current);
            if (state.nodes.has(current) && !removed.has(current)) return current;
            if (!redirect.has(current)) return null;
            current = redirect.get(current);
        }
        return null;
    };
    const sessionOps = [];
    for (const session of state.sessions.values()) {
        const activeId = session.activeNodeId ?? null;
        if (activeId !== null && state.nodes.has(activeId) && !removed.has(activeId)) continue;
        let next = resolveActive(activeId);
        if (next === null && typeof session.goalId === 'string' && state.nodes.has(session.goalId) && !removed.has(session.goalId)) {
            next = session.goalId;
        }
        if (next === activeId) continue;
        sessionOps.push({
            t: 'session',
            sessionId: session.sessionId,
            activeNodeId: next,
            actor,
            ...(now !== undefined ? { at: now } : {}),
        });
    }
    operations.push(...sessionOps);

    const titles = [];
    for (const node of state.nodes.values()) {
        if (removed.has(node.id)) continue;
        const title = String(node.title ?? '');
        const next = truncateAtBoundary(title, maxTitle);
        if (next === title || next === '') continue;
        titles.push({ id: node.id, before: title, after: next });
    }
    for (const item of titles) {
        operations.push({
            t: 'updateNode',
            id: item.id,
            patch: { title: item.after },
            actor,
            preserveUpdatedAt: true,
            ...(now !== undefined ? { at: now } : {}),
        });
    }

    const summary = {
        total: state.nodes.size,
        mergeGroups: mergeGroups.length,
        merged: mergedDrops.size,
        moved: moves.length,
        removed: removals.length,
        sessions: sessionOps.length,
        trace: removeCounts.trace,
        deadEnds: removeCounts.deadEnd,
        emptySteps: removeCounts.emptyStep,
        notes: removeCounts.note,
        titled: titles.length,
        remaining: state.nodes.size - removed.size,
    };

    operations.push({
        t: 'meta',
        meta: {
            lastCleanup: {
                at: now ?? new Date().toISOString(),
                merges: summary.merged,
                moves: summary.moved,
                removes: summary.removed,
                trace: summary.trace,
                deadEnds: summary.deadEnds,
                titles: summary.titled,
                remaining: summary.remaining,
            },
        },
        ...(now !== undefined ? { at: now } : {}),
    });

    return {
        operations,
        summary,
        samples: {
            merges: mergeGroups.slice(0, 5),
            moves: moveSamples,
            removes: removeSamples,
            titles: titles.slice(0, 5),
        },
    };
}
