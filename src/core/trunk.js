/**
 * 摘要主干（v0.13 P0）：topic 的判定、模板摘要、主干视图与不变量校验。
 *
 * 设计（见 docs/tree-structure-research.md）：
 *  - 父子关系只表达问题分解：goal → topic* → 叶根 → 叶；
 *  - topic 的 digest 只由子节点的标题/摘要/状态合成，不读原文；
 *  - 时间轴（step/turn/sessionId）退为元数据，主干视图不显示 step。
 *
 * 纯函数 + 少量就地更新（refreshTopicDigest 通过 graph.updateNode 写回）。
 *
 * @module core/trunk
 */
import { fingerprint } from './fingerprint.js';
import { computeFrontier } from './frontier.js';
import { childrenOf, isDescendant, updateNode } from './graph.js';
import { collectOpenItems, isAutoCuratedNode } from './hygiene.js';
import { phaseOf, statusDigest } from './status.js';
import {
    clampText,
    isLeafRootKind,
    MAX_DIGEST,
    TRUNK_KIND,
} from './model.js';

/** 展示建议长度（硬上限仍是 MAX_DIGEST）。 */
export const DIGEST_DISPLAY_MAX = 120;
/** 主干宽度/深度建议上限。 */
export const TRUNK_MAX_WIDTH = 9;
export const TRUNK_MAX_DEPTH = 4;

/** @param {unknown} node */
export function isTopic(node) {
    return node !== null && typeof node === 'object' && node.kind === TRUNK_KIND;
}

/**
 * 叶根：可作为「研究叶」锚点的想法节点。
 * 结构上要求直接挂在 topic 下（或显式 tags:['leaf-root']）；
 * 叶根下面的 question/evidence/decision 是叶内细节，不再算叶根。
 */
export function isArchived(node) {
    return Array.isArray(node?.tags) && node.tags.includes('archived');
}

/** 叶根：直接挂 topic 的想法节点，或显式打 leaf-root 标签的节点。 */
export function isLeafRoot(state, node) {
    if (node === null || node === undefined) return false;
    if (!isLeafRootKind(node.kind)) return false;
    // 交接记录是审计节点，不是研究叶根，避免污染 topic 进度与摘要。
    if (Array.isArray(node.tags) && node.tags.includes('handoff')) return false;
    if (Array.isArray(node.tags) && node.tags.includes('leaf-root')) return true;
    const parent = state.nodes.get(node.parentId ?? '');
    return isTopic(parent);
}

/** 语义节点（应当挂在 topic/叶根下，而不是时间桶下）。 */
export function isSemanticKind(kind) {
    return kind !== 'goal' && kind !== TRUNK_KIND && kind !== 'step'
        && kind !== 'action' && kind !== 'artifact' && kind !== 'note';
}

/** topic 直接子节点中的叶根。 */
export function leafRootsOf(state, topicId) {
    return childrenOf(state, topicId).filter((node) => isLeafRoot(state, node));
}

/** 子 topic。 */
export function childTopicsOf(state, topicId) {
    return childrenOf(state, topicId).filter((node) => isTopic(node));
}

/** 节点最近的 topic 祖先（含自身）；用于判断 contradicts 边属于哪个主题。 */
function nearestTopicOf(state, nodeId) {
    let cursor = state.nodes.get(nodeId);
    const seen = new Set();
    while (cursor !== undefined && !seen.has(cursor.id)) {
        seen.add(cursor.id);
        if (isTopic(cursor)) return cursor.id;
        cursor = cursor.parentId === null || cursor.parentId === undefined ? undefined : state.nodes.get(cursor.parentId);
    }
    return null;
}

/**
 * topic 级冲突：两端最近 topic 都指向同一个 topic 的 contradicts 边。
 * 冲突不改变节点状态；只作为 trunk/brief/frontier 的可见标记，避免把「讨论过冲突」误当成「已解决」。
 */
export function topicConflicts(state, topicId) {
    if (!Array.isArray(state.edges)) return [];
    return state.edges.filter((edge) => edge.kind === 'contradicts'
        && nearestTopicOf(state, edge.from) === topicId
        && nearestTopicOf(state, edge.to) === topicId);
}

/**
 * 主题进度：直接叶根的完成数、待办数、真死路数。
 * P0 起「待办」只算研究结论类（phase=todo），不再把所有非 done/abandoned 都算进来。
 */
export function topicProgress(state, topicId) {
    const roots = leafRootsOf(state, topicId);
    const todo = roots.filter((node) => phaseOf(node) === 'todo').length;
    return {
        total: roots.length,
        done: roots.filter((node) => node.status === 'done').length,
        open: todo,
        todo,
        dead: roots.filter((node) => phaseOf(node) === 'dead_end').length,
    };
}

/**
 * 模板摘要：只读子 topic 的标题/摘要与叶根标题/状态。
 *
 * @param {object} state
 * @param {object} topic
 * @returns {string}
 */
export function topicDigest(state, topic) {
    const children = childrenOf(state, topic.id);
    const topics = children.filter((node) => isTopic(node));
    const leaves = children.filter((node) => isLeafRoot(state, node));
    const parts = [];
    for (const child of topics.slice(0, 3)) {
        parts.push(`${child.title}${child.status === 'done' ? '✓' : ''}`);
    }
    for (const leaf of leaves.slice(0, 3)) {
        parts.push(`${leaf.title}${leaf.status === 'done' ? '✓' : ''}`);
    }
    if (leaves.length > 3) parts.push(`…等 ${leaves.length} 个叶根`);
    if (parts.length === 0) {
        const summary = typeof topic.summary === 'string' ? topic.summary : '';
        return clampText(summary, DIGEST_DISPLAY_MAX) || '尚未展开';
    }
    const progress = topicProgress(state, topic.id);
    const suffix = progress.total > 0 ? `（完成 ${progress.done}/${progress.total}）` : '';
    return clampText(`${parts.join('；')}${suffix}`, DIGEST_DISPLAY_MAX);
}

/**
 * 摘要依据：子节点 id + 摘要内容哈希。用于判断 digest 是否过期。
 *
 * @param {object} state
 * @param {object} topic
 * @param {string} digest
 */
export function digestBasisOf(state, topic, digest) {
    const children = childrenOf(state, topic.id);
    const ids = children.map((node) => node.id);
    const hash = fingerprint('digest', `${digest}\u0000${ids.join(',')}`);
    return { children: ids, hash };
}

/** digest 是否与当前子节点一致（basis.hash 比对）。 */
export function isDigestStale(state, topic) {
    if (!isTopic(topic) || typeof topic.digest !== 'string' || topic.digest === '') return true;
    const basis = topic.digestBasis;
    if (basis === null || typeof basis !== 'object') return topic.digestSource !== 'human';
    const digest = topicDigest(state, topic);
    return basis.hash !== digestBasisOf(state, topic, digest).hash;
}

/**
 * 重算一个 topic 的模板摘要并写回；人工摘要（human）默认保留。
 *
 * @param {object} state
 * @param {string} topicId
 * @param {{force?: boolean, now?: string}} [opts]
 * @returns {object|null}
 */
export function refreshTopicDigest(state, topicId, opts = {}) {
    const topic = state.nodes.get(topicId);
    if (!isTopic(topic)) return null;
    if (topic.digestSource === 'human' && opts.force !== true) return topic;
    const digest = topicDigest(state, topic);
    const basis = digestBasisOf(state, topic, digest);
    const same = topic.digest === digest
        && topic.digestBasis !== null
        && typeof topic.digestBasis === 'object'
        && topic.digestBasis.hash === basis.hash;
    if (same) return topic;
    return updateNode(state, topicId, {
        digest,
        digestSource: 'template',
        digestBasis: basis,
    }, opts.now !== undefined ? { now: opts.now } : {});
}

/**
 * 从某个节点向上刷新所有祖先 topic（含自身是 topic 的情况）。
 *
 * @param {object} state
 * @param {string} nodeId
 * @param {{force?: boolean, now?: string}} [opts]
 * @returns {object[]} 被更新的 topic
 */
export function refreshAncestorTopics(state, nodeId, opts = {}) {
    const touched = [];
    let current = state.nodes.get(nodeId);
    const seen = new Set();
    if (isTopic(current)) {
        const next = refreshTopicDigest(state, current.id, opts);
        if (next !== null) touched.push(next);
    }
    let guard = 0;
    while (current !== undefined && current.parentId !== null && current.parentId !== undefined && guard < 200) {
        if (seen.has(current.parentId)) break;
        seen.add(current.parentId);
        current = state.nodes.get(current.parentId);
        if (isTopic(current)) {
            const next = refreshTopicDigest(state, current.id, opts);
            if (next !== null) touched.push(next);
        }
        guard += 1;
    }
    return touched;
}

/** 某个 topic 的子树（topic + 叶根 + 叶），供研究视图与测试使用。 */
export function topicSubtree(state, topicId) {
    const root = state.nodes.get(topicId);
    if (!isTopic(root)) return null;
    const build = (node) => ({
        id: node.id,
        kind: node.kind,
        title: node.title,
        status: node.status,
        digest: node.digest ?? null,
        children: childrenOf(state, node.id).map(build),
    });
    return build(root);
}

/**
 * 主干树：goal → topic 递归；叶根只给摘要信息（不展开叶子细节）。
 *
 * @param {object} state
 * @param {{goalId?: string|null}} [opts]
 */
export function trunkOf(state, opts = {}) {
    const goalId = typeof opts.goalId === 'string' ? opts.goalId : null;
    const goals = [...state.nodes.values()]
        .filter((node) => node.kind === 'goal' && (goalId === null || node.id === goalId))
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    return goals.map((goal) => ({
        id: goal.id,
        title: goal.title,
        status: goal.status,
        topics: childrenOf(state, goal.id).filter((node) => isTopic(node)).map((topic) => trunkNode(state, topic)),
    }));
}

function trunkNode(state, topic) {
    const children = childrenOf(state, topic.id);
    const progress = topicProgress(state, topic.id);
    return {
        id: topic.id,
        title: topic.title,
        status: topic.status,
        digest: topic.digest ?? topicDigest(state, topic),
        owner: topic.owner ?? null,
        leaseUntil: topic.leaseUntil ?? null,
        priority: topic.priority ?? null,
        revision: topic.revision ?? 1,
        stale: isDigestStale(state, topic),
        conflicts: topicConflicts(state, topic.id).length,
        progress,
        children: children.filter((node) => isTopic(node)).map((node) => trunkNode(state, node)),
        leaves: children.filter((node) => isLeafRoot(state, node)).map((node) => ({
            id: node.id,
            kind: node.kind,
            title: node.title,
            status: node.status,
            children: childrenOf(state, node.id).length,
            owner: node.owner ?? null,
            archived: isArchived(node),
        })),
    };
}

/** 主干统计（brief/audit/UI 共用）。 */
export function trunkStats(state) {
    const nodes = [...state.nodes.values()];
    const topics = nodes.filter((node) => isTopic(node));
    const leafRoots = nodes.filter((node) => isLeafRoot(state, node) && isTopic(state.nodes.get(node.parentId ?? '')));
    const semanticUnderStep = nodes.filter((node) => isSemanticKind(node.kind)
        && state.nodes.get(node.parentId ?? '')?.kind === 'step');
    return {
        goals: nodes.filter((node) => node.kind === 'goal').length,
        topics: topics.length,
        leafRoots: leafRoots.length,
        doneLeafRoots: leafRoots.filter((node) => node.status === 'done').length,
        openLeafRoots: leafRoots.filter((node) => phaseOf(node) === 'todo').length,
        todoLeafRoots: leafRoots.filter((node) => phaseOf(node) === 'todo').length,
        deadLeafRoots: leafRoots.filter((node) => phaseOf(node) === 'dead_end').length,
        ownedTopics: topics.filter((node) => typeof node.owner === 'string' && node.owner !== '').length,
        semanticUnderStep: semanticUnderStep.length,
        staleDigests: topics.filter((node) => isDigestStale(state, node)).length,
        conflictedTopics: topics.filter((node) => topicConflicts(state, node.id).length > 0).length,
        archivedLeaves: leafRoots.filter((node) => isArchived(node)).length,
        archivedTopics: topics.filter((node) => isArchived(node)).length,
    };
}

/** 深度（根=0）。 */
export function depthOf(state, nodeId) {
    let depth = 0;
    let current = state.nodes.get(nodeId);
    const seen = new Set();
    while (current !== undefined && current.parentId !== null && current.parentId !== undefined) {
        if (seen.has(current.parentId)) break;
        seen.add(current.parentId);
        current = state.nodes.get(current.parentId);
        depth += 1;
        if (depth > 500) break;
    }
    return depth;
}

/**
 * 主干不变量校验（P0）：
 *  - ERROR：topic 父节点不是 goal/topic；topic 子节点不是 topic/叶根；topic 缺 digest。
 *  - WARN：叶根父节点不是 topic；语义节点仍挂在 step；宽度/深度/摘要长度超限；摘要过期。
 *
 * @returns {{ok: boolean, errors: string[], warnings: string[]}}
 */
export function validateTrunk(state) {
    const errors = [];
    const warnings = [];
    const nodes = [...state.nodes.values()];
    for (const node of nodes) {
        if (!isTopic(node)) continue;
        const parent = state.nodes.get(node.parentId ?? '');
        if (parent !== undefined && parent.kind !== 'goal' && !isTopic(parent)) {
            errors.push(`${node.id}: topic 的父节点必须是 goal 或 topic（当前 ${parent.id}/${parent.kind}）`);
        }
        for (const child of childrenOf(state, node.id)) {
            if (isTopic(child)) continue;
            if (isLeafRoot(state, child)) continue;
            errors.push(`${node.id}: topic 子节点 ${child.id}（${child.kind}）必须是 topic 或叶根`);
        }
        if (typeof node.digest !== 'string' || node.digest.trim() === '') {
            errors.push(`${node.id}: topic 缺少 digest（运行 refreshTopicDigest 或人工填写）`);
        } else if (node.digest.length > DIGEST_DISPLAY_MAX) {
            warnings.push(`${node.id}: digest ${node.digest.length} 字，超过建议 ${DIGEST_DISPLAY_MAX}`);
        }
        const width = childrenOf(state, node.id).length;
        if (width > TRUNK_MAX_WIDTH) warnings.push(`${node.id}: 主干宽度 ${width}，建议拆分（上限 ${TRUNK_MAX_WIDTH}）`);
        const depth = depthOf(state, node.id);
        if (depth > TRUNK_MAX_DEPTH) warnings.push(`${node.id}: 主干深度 ${depth}，超过 ${TRUNK_MAX_DEPTH}`);
        if (isDigestStale(state, node)) warnings.push(`${node.id}: digest 已过期（子节点变化后未重算）`);
    }
    for (const node of nodes) {
        if (!isLeafRootKind(node.kind)) continue;
        if (isLeafRoot(state, node)) continue;
        const parent = state.nodes.get(node.parentId ?? '');
        const where = parent !== undefined ? `${parent.id}/${parent.kind}` : '根';
        warnings.push(`${node.id}: 叶根 ${node.kind} 挂在 ${where} 下，应挂到 topic`);
    }
    const underStep = nodes.filter((node) => isSemanticKind(node.kind) && state.nodes.get(node.parentId ?? '')?.kind === 'step');
    if (underStep.length > 0) {
        warnings.push(`${underStep.length} 个语义节点仍挂在 step 下（旧图迁移未完成）`);
    }
    return { ok: errors.length === 0, errors, warnings };
}

/** 主干视图的纯文本渲染（工具输出用）。 */
export function renderTrunk(state, opts = {}) {
    const goalId = typeof opts.goalId === 'string' ? opts.goalId : null;
    const includeArchived = opts.includeArchived === true;
    let hiddenArchived = 0;
    const stats = trunkStats(state);
    const lines = [];
    lines.push(`研究主干：${stats.topics} 个主题 / ${stats.leafRoots} 个叶根（待办 ${stats.todoLeafRoots} / 完成 ${stats.doneLeafRoots} / 真死路 ${stats.deadLeafRoots}）`);
    const goals = trunkOf(state, { goalId });
    if (goals.length === 0) {
        lines.push('（还没有 goal：先用 record add 建一个目标）');
        return lines.join('\n');
    }
    for (const goal of goals) {
        lines.push(`目标 ${goal.id} ${goal.title}`);
        if (goal.topics.length === 0) {
            lines.push('  （尚未建立主干：record add kind=topic，或把已有 leaf root move 到 topic 下）');
            continue;
        }
        for (const topic of goal.topics) hiddenArchived += renderTopicLines(topic, 1, lines, includeArchived);
    }
    if (hiddenArchived > 0) lines.push(`\n已归档 ${hiddenArchived} 个叶根（trunk 传 archived:true 查看）。`);
    if (stats.semanticUnderStep > 0) {
        lines.push(`\n旧图提示：${stats.semanticUnderStep} 个语义节点仍挂在 step 下；audit-graph 会给出 WARN，可用 move 迁到叶根下。`);
    }
    return lines.join('\n');
}

function renderTopicLines(topic, level, lines, includeArchived = false) {
    const indent = '  '.repeat(level);
    const progress = topic.progress.total > 0 ? ` [${topic.progress.done}/${topic.progress.total}]` : '';
    const owner = topic.owner !== null ? ` @${topic.owner}` : '';
    const flag = topic.status === 'done' ? '✓' : (topic.status === 'abandoned' ? '×' : '');
    const conflict = topic.conflicts > 0 ? ' ⚠冲突' : '';
    lines.push(`${indent}- ${topic.id} ${topic.title}${flag}${progress}${owner}${conflict}`);
    lines.push(`${indent}  ${topic.digest}${topic.stale ? '（摘要过期）' : ''}`);
    let hidden = 0;
    for (const child of topic.children) hidden += renderTopicLines(child, level + 1, lines, includeArchived);
    for (const leaf of topic.leaves) {
        if (leaf.archived === true && !includeArchived) {
            hidden += 1;
            continue;
        }
        const mark = leaf.status === 'done' ? '✓' : (leaf.status === 'abandoned' ? '×' : '');
        const size = leaf.children > 0 ? `（${leaf.children} 个细节）` : '';
        lines.push(`${indent}  · ${leaf.id} ${leaf.title}${mark}${size}${leaf.archived === true ? '（已归档）' : ''}`);
    }
    return hidden;
}

/** 认领状态：unowned / leased（租约有效）/ expired（租约过期）/ owned（无到期时间）。 */
export function leaseStatus(node, now = Date.now()) {
    if (node === null || node === undefined) return 'unowned';
    if (typeof node.owner !== 'string' || node.owner === '') return 'unowned';
    if (typeof node.leaseUntil !== 'string' || node.leaseUntil === '') return 'owned';
    const at = Date.parse(node.leaseUntil);
    if (!Number.isFinite(at)) return 'owned';
    return at > now ? 'leased' : 'expired';
}

/** 可被认领/接手的 topic：未认领或租约已过期。 */
export function claimableTopics(state, now = Date.now()) {
    return [...state.nodes.values()]
        .filter((node) => isTopic(node) && node.status !== 'done' && node.status !== 'abandoned' && !isArchived(node))
        .filter((node) => {
            const status = leaseStatus(node, now);
            return status === 'unowned' || status === 'expired';
        });
}

/**
 * Team 任务与树节点的关联标记。任务 description 里出现该标记时，
 * explore_tree action=team 会把真实 Team 任务挂回对应节点。
 */
export const TEAM_TASK_MARKER_PREFIX = '[explore-tree:';

/** @param {string} nodeId */
export function teamTaskMarker(nodeId) {
    return `${TEAM_TASK_MARKER_PREFIX}${nodeId}]`;
}

/** 从 Team 任务描述里解析关联节点 id；没有标记时返回 null。 */
export function parseTeamTaskMarker(text) {
    if (typeof text !== 'string') return null;
    const match = /\[explore-tree:(n\d+)\]/iu.exec(text);
    return match === null ? null : match[1];
}

/** topic ↔ Team task 的映射负载（subject/description/marker/tags；writeScopes 由调用方补文件范围）。 */
export function topicTaskPayload(topic) {
    if (!isTopic(topic)) return null;
    const description = typeof topic.digest === 'string' && topic.digest !== ''
        ? topic.digest
        : (typeof topic.summary === 'string' ? topic.summary : '');
    const marker = teamTaskMarker(topic.id);
    return {
        subject: topic.title,
        description: `${marker}\n${description === '' ? topic.title : description}`,
        marker,
        tags: ['explore-tree', 'topic', ...(topic.priority ? [topic.priority] : [])],
    };
}

/** 是否过期叶子节点（供 brief 排序）。 */
export function leafRootImportance(node) {
    let score = 0;
    if (node.status === 'open' || node.status === 'active') score += 6;
    if (node.kind === 'question' || node.kind === 'hypothesis') score += 3;
    if (node.kind === 'decision') score += 2;
    // 显式写入的未决比自动提取的旧疑问更值得进简报；auto 仍保留为兜底。
    if (node.origin !== 'auto') score += 4;
    return score + (node.hits ?? 1);
}

/**
 * 主干级 frontier：该推进/认领/刷新哪个 topic。叶子级建议仍由 core/frontier 给出。
 *
 * @param {object} state
 * @param {{limit?: number}} [opts]
 */
export function trunkFrontier(state, opts = {}) {
    const limit = Number.isInteger(opts.limit) ? Math.max(1, Math.min(10, opts.limit)) : 3;
    const items = [];
    const topics = [...state.nodes.values()].filter((node) => isTopic(node));
    const activityNow = latestActivityAt(state);
    for (const topic of topics) {
        if (topic.status === 'done' || topic.status === 'abandoned' || isArchived(topic)) continue;
        const leaves = leafRootsOf(state, topic.id);
        const open = leaves.filter((node) => phaseOf(node) === 'todo');
        if (open.length > 0) {
            items.push({
                type: 'advance',
                targetId: topic.id,
                priority: topic.priority ?? null,
                reason: `${open.length} 个待办叶根：${open.slice(0, 2).map((node) => node.title).join('；')}`,
            });
        }
        const lease = leaseStatus(topic);
        // 可认领只提示最近活跃的主题；沉睡的旧主题不该占轮首的认领位。
        if ((lease === 'unowned' || lease === 'expired') && isRecentlyActiveTopic(state, topic, activityNow)) {
            items.push({
                type: 'claim',
                targetId: topic.id,
                priority: topic.priority ?? null,
                reason: lease === 'unowned' ? '未认领（assign 后可交接给 agent）' : '租约已过期，可重新认领',
            });
        }
        for (const leaf of leaves) {
            if (isArchived(leaf)) continue;
            const details = childrenOf(state, leaf.id);
            const turns = new Set(details.map((node) => node.turn).filter((turn) => Number.isInteger(turn)));
            if (details.length >= 6 && turns.size >= 2) {
                items.push({ type: 'promote', targetId: leaf.id, priority: topic.priority ?? null,
                    reason: `${details.length} 个细节、跨 ${turns.size} 轮，可提升为子主题` });
            }
        }
        if (isDigestStale(state, topic)) {
            items.push({ type: 'refresh', targetId: topic.id, priority: topic.priority ?? null, reason: 'digest 已过期（子节点变化后未重算）' });
        }
        const conflicts = topicConflicts(state, topic.id);
        if (conflicts.length > 0) {
            items.push({
                type: 'resolve',
                targetId: topic.id,
                priority: topic.priority ?? null,
                reason: `${conflicts.length} 条 contradicts 边未收敛：${conflicts.slice(0, 2).map((edge) => `${edge.from}↔${edge.to}`).join('；')}`,
            });
        }
    }
    const priorityRank = { P0: 0, P1: 1, P2: 2, P3: 3 };
    items.sort((a, b) => (priorityRank[a.priority] ?? 9) - (priorityRank[b.priority] ?? 9));
    return items.slice(0, limit);
}

/**
 * 当前会话对应的 goal：优先 session.goalId，其次最近创建的 goal。
 * 简报和增量都只围绕一个 goal，避免把其他工作区的目标混进来。
 */
function briefGoalOf(state, sessionId) {
    if (sessionId !== null) {
        const session = state.sessions.get(sessionId);
        if (session?.goalId) {
            const goal = state.nodes.get(session.goalId);
            if (goal !== undefined && goal.kind === 'goal') return goal;
        }
    }
    const goals = [...state.nodes.values()]
        .filter((node) => node.kind === 'goal')
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    return goals[goals.length - 1] ?? null;
}

/** 轮首简报的默认长度上限（字符；约 300 token）。 */
export const BRIEF_MAX_CHARS = 1200;

/**
 * 归一化简报长度上限：默认 1200 字符（约 300 token），下限 200、上限 4000。
 * @param {unknown} value
 */
export function briefMaxCharsOf(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return BRIEF_MAX_CHARS;
    return Math.max(200, Math.min(4000, Math.floor(n)));
}

/** 简报标题的轻量压缩：折叠空白后按字符预算截断。 */
function briefTitleOf(value, max) {
    return clampText(String(value ?? '').replace(/\s+/gu, ' ').trim(), max);
}

/**
 * 标题去重键：去掉空白/括号里的环境说明/标点，取前 12 个字符。
 * 用于避免「目标 / 主干 / 其他主干 / 可认领」重复同一句角色提示。
 */
function briefTitleKey(value) {
    const normalized = String(value ?? '')
        .replace(/\s+/gu, '')
        .replace(/[（(][^）)]{0,80}[）)]/gu, '')
        .replace(/[，,。；;：:]/gu, '');
    return normalized.slice(0, 12);
}

/** 节点最近更新时间（毫秒）；缺失/非法时返回 0，用于按活跃度排序。 */
function updatedAtOf(node) {
    const at = Date.parse(node?.updatedAt ?? '');
    return Number.isFinite(at) ? at : 0;
}

/**
 * 「最近活跃」窗口：14 天。基准取图内最新活动时间而不是墙钟，
 * 这样回放旧图/固定日期的测试不会因为真实今天是几号而漂移。
 */
export const TOPIC_ACTIVITY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** 全图最新活动时间（毫秒）；空图返回 0。 */
export function latestActivityAt(state) {
    let latest = 0;
    for (const node of state?.nodes?.values?.() ?? []) {
        latest = Math.max(latest, updatedAtOf(node));
    }
    return latest;
}

/** 主题自身或其直接子节点的最近活动时间（毫秒）。 */
export function topicLastActivity(state, topic) {
    let latest = updatedAtOf(topic);
    for (const node of state?.nodes?.values?.() ?? []) {
        if (node.parentId === topic.id) latest = Math.max(latest, updatedAtOf(node));
    }
    return latest;
}

/**
 * 主题是否仍在活跃窗口内（默认 14 天，以图内最新活动为 now）。
 * 用于可认领/主干建议：长期没有新节点的旧主题不再占轮首篇幅。
 */
export function isRecentlyActiveTopic(
    state,
    topic,
    now = latestActivityAt(state),
    windowMs = TOPIC_ACTIVITY_WINDOW_MS,
) {
    return now - topicLastActivity(state, topic) <= windowMs;
}

/** 在分句边界截断一行，避免把句子切成半个词。 */
function cutBriefLine(line, room) {
    if (line.length <= room) return line;
    const slice = line.slice(0, Math.max(1, room - 1));
    let cut = -1;
    for (const separator of ['；', '。', '，', ' ']) {
        cut = Math.max(cut, slice.lastIndexOf(separator));
    }
    const body = cut >= Math.floor(room * 0.55) ? slice.slice(0, cut + 1) : slice;
    return `${body.trimEnd()}…`;
}

/** 按行拼装，最后一行在预算内按分句截断；总长度不超过 maxChars。 */
function fitBriefText(lines, maxChars) {
    let text = '';
    for (const line of lines) {
        if (text === '') {
            if (line.length <= maxChars) {
                text = line;
                continue;
            }
            return cutBriefLine(line, maxChars);
        }
        const candidate = `${text}\n${line}`;
        if (candidate.length <= maxChars) {
            text = candidate;
            continue;
        }
        const room = maxChars - text.length - 1;
        if (room > 32) text = `${text}\n${cutBriefLine(line, room)}`;
        else if (maxChars - text.length >= 1) text = `${text}…`;
        break;
    }
    return text;
}

/**
 * 研究简报：目标 / 主干 digest / 未决叶根 / 主干 + 叶子建议。
 * 轮首或 compaction 后注入时使用（source.kind = explore-tree-context）。
 * 默认上限 1200 字符（约 300 token），可用 options.maxChars 覆盖。
 *
 * @param {object} state
 * @param {{sessionId?: string|null, focusId?: string|null, limit?: number, maxChars?: number, scope?: 'workspace'|'goal'}} [options]
 *   scope='workspace'（默认）时额外列「其他主干」，让同工作区的其他 goal 可见；
 *   scope='goal' 保留旧的单 goal 视图。
 */
export function renderBrief(state, options = {}) {
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : null;
    const focusId = options.focusId ?? null;
    const limit = Number.isInteger(options.limit) ? Math.max(1, Math.min(5, options.limit)) : 3;
    const maxChars = briefMaxCharsOf(options.maxChars);
    const scope = options.scope === 'goal' ? 'goal' : 'workspace';
    const goal = briefGoalOf(state, sessionId);
    const topics = goal !== null ? childrenOf(state, goal.id).filter((node) => isTopic(node)) : [];
    const ownTopicIds = new Set(topics.map((topic) => topic.id));
    const otherTopics = scope === 'workspace' && goal !== null
        ? [...state.nodes.values()]
            .filter((node) => isTopic(node) && !ownTopicIds.has(node.id) && !isArchived(node))
            .filter((node) => !isDescendant(state, goal.id, node.id))
            .sort((a, b) => {
                const done = (node) => (node.status === 'done' ? 1 : 0);
                const priority = { P0: 0, P1: 1, P2: 2, P3: 3 };
                // 先看活跃度：旧会话的 topic 不应因为 order 小就长期占据简报。
                return done(a) - done(b)
                    || updatedAtOf(b) - updatedAtOf(a)
                    || (priority[a.priority] ?? 9) - (priority[b.priority] ?? 9)
                    || (a.order ?? 0) - (b.order ?? 0);
            })
        : [];
    const digest = statusDigest(state, { sessionId });
    const digestScope = digest.scope === 'session' ? '（本会话）' : '';
    const lines = [`【研究轨迹简报】待办 ${digest.todo.visible}${digestScope}（强 ${digest.todo.strong}）· 进行中 ${digest.doing} · 死路 ${digest.deadEnd} · 目标：${goal !== null ? briefTitleOf(goal.title, 60) : '（未建目标）'}`];
    // 标题去重键：同一句角色提示/项目名不在「目标 / 主干 / 其他主干 / 可认领」里反复出现。
    const seenTitles = new Set();
    if (goal !== null) seenTitles.add(briefTitleKey(goal.title));
    if (topics.length === 0) {
        // 没有 topic 时不再输出固定的建主题提示；会话里已有的未决/结论比教程更有用。
        const open = collectOpenItems(state, { sessionId, limit: 3 });
        const pending = open.visible.map((item) => briefTitleOf(item.node.title, 40)).filter((title) => title !== '');
        if (pending.length > 0) {
            const more = open.visibleCount > pending.length ? `（另 ${open.visibleCount - pending.length} 项）` : '';
            lines.push(`本会话：${pending.join('；')}${more}`);
        } else if (sessionId !== null) {
            const recent = [...state.nodes.values()]
                .filter((node) => node.sessionId === sessionId && !isArchived(node))
                .filter((node) => node.kind === 'conclusion' || node.kind === 'decision' || node.kind === 'dead_end')
                .sort((a, b) => updatedAtOf(b) - updatedAtOf(a))
                .slice(0, 3);
            if (recent.length > 0) {
                lines.push(`本会话：最近 ${recent.map((node) => `[${node.kind}] ${briefTitleOf(node.title, 40)}`).join('；')}`);
            }
        }
    } else {
        const summary = [];
        // 本目标的主干标题即使与目标同句也保留：否则只剩「主干：（digest）」，读者不知道说的是哪条主干。
        const ownSeen = new Set();
        for (const topic of topics.slice(0, 6)) {
            const key = briefTitleKey(topic.title);
            const duplicate = key !== '' && ownSeen.has(key);
            if (key !== '') {
                ownSeen.add(key);
                seenTitles.add(key);
            }
            const label = typeof topic.digest === 'string' && topic.digest !== '' ? topic.digest : (topic.summary ?? '');
            const conflict = topicConflicts(state, topic.id).length > 0 ? '⚠冲突' : '';
            const title = duplicate ? '' : briefTitleOf(topic.title, 48);
            const digestText = label === '' ? '' : `（${briefTitleOf(label, 48)}）`;
            const body = `${title}${digestText}${conflict}`;
            if (body !== '') summary.push(body);
        }
        if (summary.length > 0) {
            lines.push(`主干：${summary.join('；')}`);
        }
        const conflicted = topics.filter((topic) => topicConflicts(state, topic.id).length > 0);
        if (conflicted.length > 0) {
            lines.push(`冲突：${conflicted.slice(0, 3).map((topic) => briefTitleOf(topic.title, 40)).join('；')}（用 contradicts 边标记，需裁决）`);
        }
    }
    if (otherTopics.length > 0) {
        const shown = [];
        for (const topic of otherTopics) {
            const key = briefTitleKey(topic.title);
            const duplicate = key !== '' && seenTitles.has(key);
            const label = typeof topic.digest === 'string' && topic.digest !== '' ? topic.digest : (topic.summary ?? '');
            // 角色提示类标题挤在一起时只保留 digest，避免四行都是同一句「你是…项目…」。
            if (duplicate && label === '') continue;
            if (key !== '') seenTitles.add(key);
            if (duplicate) {
                shown.push(`（${briefTitleOf(label, 48)}）`);
            } else {
                const owner = typeof topic.owner === 'string' && topic.owner !== '' ? ` @${topic.owner}` : '';
                shown.push(`${briefTitleOf(topic.title, 48)}${owner}${label !== '' ? `（${briefTitleOf(label, 48)}）` : ''}`);
            }
            if (shown.length >= 4) break;
        }
        if (shown.length > 0) lines.push(`其他主干：${shown.join('；')}`);
    }
    const openLeaves = [];
    for (const topic of topics) {
        for (const leaf of leafRootsOf(state, topic.id)) {
            if (phaseOf(leaf) !== 'todo') continue;
            openLeaves.push({ leaf, topic });
        }
    }
    // 待办叶根仍按重要性取前 6 条；同一句标题只保留第一次出现。
    openLeaves.sort((a, b) => leafRootImportance(b.leaf) - leafRootImportance(a.leaf));
    const leafSeen = new Set();
    const leafLines = [];
    for (const { leaf, topic } of openLeaves) {
        const key = briefTitleKey(leaf.title);
        if (key !== '' && leafSeen.has(key)) continue;
        if (key !== '') leafSeen.add(key);
        leafLines.push(`${briefTitleOf(leaf.title, 48)}（${briefTitleOf(topic.title, 36)}）`);
        if (leafLines.length >= 6) break;
    }
    if (leafLines.length > 0) {
        lines.push(`待办叶根：${leafLines.join('；')}`);
    }
    const hasOwnerContext = [...state.nodes.values()]
        .some((node) => isTopic(node) && typeof node.owner === 'string' && node.owner !== '');
    if (hasOwnerContext) {
        const activityNow = latestActivityAt(state);
        const claimable = [];
        for (const topic of claimableTopics(state)) {
            if (!isRecentlyActiveTopic(state, topic, activityNow)) continue;
            const key = briefTitleKey(topic.title);
            if (key !== '' && seenTitles.has(key)) continue;
            if (key !== '') seenTitles.add(key);
            claimable.push(topic);
            if (claimable.length >= 3) break;
        }
        if (claimable.length > 0) {
            lines.push(`可认领：${claimable.map((topic) => briefTitleOf(topic.title, 48)).join('；')}`);
        }
    }
    // 主干建议只针对本会话自己的 topic；没有 topic 时不拿旧目标的主干凑数。
    const trunk = topics.length > 0
        ? trunkFrontier(state, { limit: 6 })
            .filter((item) => ownTopicIds.has(item.targetId))
            .filter((item) => hasOwnerContext || item.type !== 'claim')
            .slice(0, 3)
        : [];
    if (trunk.length > 0) {
        lines.push(`主干建议：${trunk.map((item) => `[${item.type}] ${item.targetId} ${clampText(item.reason, 80)}`).join('；')}`);
    }
    const frontier = computeFrontier(state, { sessionId, focusId, limit: 3 });
    // 只报本会话节点上的建议：旧会话的假设/死路不应主导轮首下一步。
    const leaf = (frontier.suggestions ?? [])
        .filter((item) => {
            if (sessionId === null || item.nodeId === null || item.nodeId === undefined) return true;
            const node = state.nodes.get(item.nodeId);
            return node !== undefined && node.sessionId === sessionId;
        })
        .slice(0, 3)
        .map((item) => {
            const target = item.targetId !== null && item.targetId !== undefined ? ` ${item.targetId}` : '';
            return `[${item.type}]${target} ${clampText(item.reason, 80)}`;
        });
    if (leaf.length > 0) lines.push(`叶子建议：${leaf.join('；')}`);
    return fitBriefText(lines, maxChars);
}

/**
 * 记录「上次注入时」的节点签名，供下一次只推增量。
 * 只保留比较需要的字段，避免把整个 state 挂在 service 上。
 *
 * @param {object} state
 * @returns {Map<string, {id: string, kind: string, title: string, status: string, parentId: string|null, updatedAt: string}>}
 */
export function snapshotBriefState(state) {
    const snapshot = new Map();
    for (const node of state.nodes.values()) {
        if (node === null || typeof node !== 'object' || typeof node.id !== 'string') continue;
        snapshot.set(node.id, {
            id: node.id,
            kind: typeof node.kind === 'string' ? node.kind : '',
            title: String(node.title ?? ''),
            status: typeof node.status === 'string' ? node.status : 'open',
            parentId: node.parentId ?? null,
            updatedAt: String(node.updatedAt ?? ''),
        });
    }
    return snapshot;
}

const BRIEF_DELTA_KINDS = new Set([
    'topic', 'conclusion', 'decision', 'dead_end', 'artifact',
    'question', 'hypothesis', 'evidence',
]);
const BRIEF_DELTA_LABELS = Object.freeze({
    topic: '主题', conclusion: '结论', decision: '决策', dead_end: '死路', artifact: '产物',
    question: '问题', hypothesis: '假设', evidence: '证据',
});
const BRIEF_DELTA_PRIORITY = Object.freeze({
    conclusion: 5, decision: 5, dead_end: 4, topic: 3, artifact: 3,
    hypothesis: 2, question: 2, evidence: 1,
});

function briefDeltaChangedTitles(nodes, max = 5) {
    const shown = nodes.slice(0, max)
        .map((node) => clampText(String(node.title ?? ''), 50))
        .filter((title) => title !== '');
    if (shown.length === 0) return '';
    return nodes.length > max ? `${shown.join('；')} 等 ${nodes.length} 项` : shown.join('；');
}

/**
 * 与上次简报相比的增量：新增关键节点 / 完成 / 放弃 / 标题或父节点变化 / 合并移除，
 * 并带一行当前待办口径与下一步。默认上限 1200 字符（约 300 token）。
 * 没有值得说的变化时返回空串，调用方跳过注入，避免每轮重复同一份简报。
 *
 * @param {object} state
 * @param {Map<string, object>} previous snapshotBriefState 的返回值
 * @param {{sessionId?: string|null, maxChars?: number}} [options]
 * @returns {string}
 */
export function renderBriefDelta(state, previous, options = {}) {
    if (!(previous instanceof Map) || previous.size === 0) return renderBrief(state, options);
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : null;
    const maxChars = briefMaxCharsOf(options.maxChars);
    const goal = briefGoalOf(state, sessionId);
    const current = snapshotBriefState(state);
    const added = [];
    const completed = [];
    const abandoned = [];
    const updated = [];
    const removed = [];

    for (const node of current.values()) {
        const before = previous.get(node.id);
        if (before === undefined) {
            if (BRIEF_DELTA_KINDS.has(node.kind)) added.push(node);
            continue;
        }
        if (node.status !== before.status) {
            if (!BRIEF_DELTA_KINDS.has(node.kind)) continue;
            if (node.status === 'done') completed.push(node);
            else if (node.status === 'abandoned' && !isAutoCuratedNode(node)) abandoned.push(node);
        } else if (BRIEF_DELTA_KINDS.has(node.kind)
            && (node.title !== before.title || node.parentId !== before.parentId)) {
            updated.push(node);
        }
    }
    for (const [id, before] of previous) {
        if (!current.has(id) && BRIEF_DELTA_KINDS.has(before.kind)) removed.push(before);
    }

    added.sort((a, b) => (BRIEF_DELTA_PRIORITY[b.kind] ?? 0) - (BRIEF_DELTA_PRIORITY[a.kind] ?? 0)
        || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    completed.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    abandoned.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    updated.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    const digest = statusDigest(state, { sessionId });
    const digestScope = digest.scope === 'session' ? '（本会话）' : '';
    const counts = `待办 ${digest.todo.visible}${digestScope}（强 ${digest.todo.strong}）· 进行中 ${digest.doing} · 死路 ${digest.deadEnd}`;
    const lines = [goal !== null
        ? `【研究轨迹增量】${counts} · 目标：${clampText(goal.title, 80)}`
        : `【研究轨迹增量】${counts}`];
    if (added.length > 0) {
        const text = added.slice(0, 6)
            .map((node, index) => {
                const title = clampText(node.title, 50);
                const full = state.nodes.get(node.id);
                const summary = index < 3 ? clampText(String(full?.summary ?? ''), 60) : '';
                return `${BRIEF_DELTA_LABELS[node.kind] ?? node.kind}「${title}」${summary !== '' ? `：${summary}` : ''}`;
            })
            .join('；');
        lines.push(`新增：${text}${added.length > 6 ? ` 等 ${added.length} 项` : ''}`);
    }
    if (completed.length > 0) lines.push(`完成：${briefDeltaChangedTitles(completed)}`);
    if (abandoned.length > 0) lines.push(`放弃：${briefDeltaChangedTitles(abandoned)}`);
    if (updated.length > 0) lines.push(`更新：${briefDeltaChangedTitles(updated)}`);
    if (removed.length > 0) lines.push(`合并/移除：${briefDeltaChangedTitles(removed)}`);
    if (lines.length === 1) return '';
    const frontier = computeFrontier(state, { sessionId, limit: 2 });
    const next = (frontier.suggestions ?? []).slice(0, 2).map((item) => {
        const target = item.targetId !== null && item.targetId !== undefined ? ` ${item.targetId}` : '';
        return `[${item.type}]${target} ${clampText(item.reason, 80)}`;
    });
    if (next.length > 0) lines.push(`下一步：${next.join('；')}`);
    return fitBriefText(lines, maxChars);
}

/**
 * P5.4 交接包：topic 当前摘要 + 未决叶根 + 最近关键节点。
 * 与 renderBrief 不同，它面向「接手者」而不是轮首注入，可以稍长（≤1000 字）。
 *
 * @param {object} state
 * @param {string} topicId
 * @param {{from?: string|null, to?: string|null}} [options]
 */
export function renderHandoff(state, topicId, options = {}) {
    const topic = state.nodes.get(topicId);
    if (topic === undefined || !isTopic(topic)) return '';
    const leaves = leafRootsOf(state, topicId);
    const open = leaves.filter((node) => node.status !== 'done' && node.status !== 'abandoned');
    const recent = childrenOf(state, topicId)
        .filter((node) => (node.kind === 'decision' || node.kind === 'conclusion' || node.kind === 'dead_end')
            && !(Array.isArray(node.tags) && node.tags.includes('handoff')))
        .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
        .slice(0, 3);
    const digest = typeof topic.digest === 'string' && topic.digest !== '' ? topic.digest : topicDigest(state, topic);
    const lines = [
        `交接：${topic.title}（${topic.id}）`,
        `摘要：${digest}`,
        `叶根：${leaves.length} 个（未决 ${open.length}，完成 ${leaves.length - open.length}）`,
    ];
    if (open.length > 0) {
        lines.push(`未决：${open.slice(0, 5).map((node) => `${node.id} ${node.title}`).join('；')}`);
    }
    if (topicConflicts(state, topicId).length > 0) {
        lines.push(`冲突：${topicConflicts(state, topicId).map((edge) => `${edge.from}↔${edge.to}`).join('；')}`);
    }
    if (recent.length > 0) {
        lines.push(`关键节点：${recent.map((node) => `${node.id} ${node.title}`).join('；')}`);
    }
    const from = typeof options.from === 'string' && options.from !== '' ? options.from : null;
    const to = typeof options.to === 'string' && options.to !== '' ? options.to : null;
    if (from !== null || to !== null) lines.push(`交接：${from ?? '?'} → ${to ?? '?'}`);
    return clampText(lines.join('\n'), 1000);
}
