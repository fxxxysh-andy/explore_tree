/**
 * policy：把 shape 的「图现在什么形状」翻译成「接下来五步做什么」。
 *
 * 与 frontier 的分工：
 *  - frontier 是提醒（为什么现在该补链/换轨），面向人类，允许混合、去重；
 *  - policy 是执行顺序（先做哪一步、做到什么算数），面向模型，带 probe 判据。
 *
 * 纯函数：只读 graph state，不写图、不调 LLM。
 *
 * @module core/policy
 */
import { isClaim, isLiveNode, semanticChildren, semanticSubtree, shapeOf } from './shape.js';

/** 每种形状的动作配额；horizon 默认 5。 */
export const PLAN_QUOTAS = Object.freeze({
    chronicle: ['attach', 'attach', 'triage', 'attach', 'falsify'],
    'wide-shallow': ['triage', 'triage', 'attach', 'attach', 'falsify'],
    'deep-narrow': ['falsify', 'diversify', 'falsify', 'diversify', 'consolidate'],
    'one-sided': ['falsify', 'falsify', 'discriminate', 'consolidate'],
    stalled: ['park', 'park', 'revive', 'attach', 'falsify'],
    saturated: ['consolidate', 'consolidate'],
    balanced: ['deepen', 'falsify', 'diversify', 'attach', 'consolidate'],
});

const MOVE_TITLES = Object.freeze({
    attach: '补论据链',
    triage: '拆题或收敛',
    falsify: '设计可推翻的观察',
    discriminate: '设计判别性观察',
    diversify: '另开不重叠分支',
    consolidate: '收敛结论',
    park: '停放无进展 claim',
    revive: '重启或关闭 dust',
    deepen: '沿主轴追问一层',
    seed: '建立目标',
});

const LINK_KINDS = Object.freeze(['supports', 'contradicts', 'tests']);

/**
 * 计算当前焦点/默认目标的执行计划。
 *
 * @param {object} state graph state
 * @param {{rootId?: string, focusId?: string|null, sessionId?: string|null,
 *          now?: string|number, staleMs?: number, horizon?: number}} [options]
 * @returns {object|null} 无图/无目标时返回 null
 */
export function computePlan(state, options = {}) {
    const rootId = resolvePlanRoot(state, options);
    if (rootId === null) return null;
    const shape = shapeOf(state, rootId, options);
    return planFromShape(state, shape, options);
}

/**
 * 用已经算好的 shape 生成计划，避免调用方重复计算子树。
 *
 * @param {object} state graph state
 * @param {object} shape shapeOf 的返回值
 * @param {{horizon?: number}} [options]
 */
export function planFromShape(state, shape, options = {}) {
    if (shape === null || shape === undefined || typeof shape.rootId !== 'string') return null;
    const root = state.nodes.get(shape.rootId);
    if (root === undefined) return null;

    const nodes = semanticSubtree(state, shape.rootId);
    const claims = nodes.filter((node) => isClaim(node) && isLiveNode(node));
    const evidence = nodes.filter((node) => node.kind === 'evidence');
    const incoming = incomingLinks(state);
    const used = new Set();
    const usedEvidence = new Set();
    const steps = [];
    const quota = quotaFor(shape, options.horizon);

    const ctx = { state, shape, root, nodes, claims, evidence, incoming, used, usedEvidence };
    for (const move of quota) {
        if (steps.length >= quota.length) break;
        const step = makeStep(ctx, move, steps.length + 1);
        if (step !== null) {
            used.add(step.targetId);
            steps.push(step);
        }
    }

    // 配额用完了但还缺少最基本的补链/拆题步骤时，补一个不重复的动作。
    if (steps.length < Math.min(quota.length, 3)) {
        for (const move of ['triage', 'attach', 'falsify', 'deepen', 'consolidate']) {
            if (steps.length >= quota.length) break;
            const step = makeStep(ctx, move, steps.length + 1);
            if (step === null) continue;
            used.add(step.targetId);
            steps.push(step);
        }
    }

    return {
        rootId: shape.rootId,
        verdict: shape.verdict,
        horizon: quota.length,
        allocation: countBy(steps, (step) => step.move),
        steps,
        avoid: planAvoid(shape, steps),
        notes: planNotes(shape, steps),
    };
}

/** 找到一个适合做计划的根：优先焦点所在 goal，其次最近更新的 goal。 */
export function resolvePlanRoot(state, options = {}) {
    if (typeof options.rootId === 'string' && state.nodes.has(options.rootId)) {
        return options.rootId;
    }
    const session = options.sessionId !== null && options.sessionId !== undefined
        ? state.sessions.get(options.sessionId)
        : undefined;
    const focusId = options.focusId ?? session?.activeNodeId ?? session?.goalId ?? null;
    if (focusId !== null && focusId !== undefined) {
        const root = goalOrTopicOf(state, focusId);
        if (root !== null) return root;
    }
    const goals = [...state.nodes.values()].filter((node) => node.kind === 'goal'
        && node.status !== 'abandoned'
        && !(Array.isArray(node.tags) && node.tags.includes('archived')));
    goals.sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? ''))
        || String(right.id).localeCompare(String(left.id)));
    return goals.length > 0 ? goals[0].id : null;
}

function goalOrTopicOf(state, id) {
    let cursor = state.nodes.get(id);
    let topic = null;
    const guard = new Set();
    while (cursor !== undefined && !guard.has(cursor.id)) {
        guard.add(cursor.id);
        if (cursor.kind === 'goal') return cursor.id;
        if (cursor.kind === 'topic' && topic === null) topic = cursor.id;
        cursor = cursor.parentId ? state.nodes.get(cursor.parentId) : undefined;
    }
    return topic;
}

function quotaFor(shape, horizon) {
    const limit = Number.isInteger(horizon) && horizon > 0 ? Math.min(horizon, 8) : 5;
    const base = PLAN_QUOTAS[shape.verdict] ?? PLAN_QUOTAS.balanced;
    if (shape.verdict === 'saturated' || limit <= base.length) return base.slice(0, limit);
    return base.concat(PLAN_QUOTAS.balanced).slice(0, limit);
}

function makeStep(ctx, move, slot) {
    switch (move) {
        case 'attach': return stepOf(move, attachStep(ctx), slot);
        case 'triage': return stepOf(move, triageStep(ctx), slot);
        case 'falsify': return stepOf(move, falsifyStep(ctx), slot);
        case 'discriminate': return stepOf(move, discriminateStep(ctx), slot);
        case 'diversify': return stepOf(move, diversifyStep(ctx), slot);
        case 'consolidate': return stepOf(move, consolidateStep(ctx), slot);
        case 'park': return stepOf(move, parkStep(ctx), slot);
        case 'revive': return stepOf(move, reviveStep(ctx), slot);
        case 'deepen': return stepOf(move, deepenStep(ctx), slot);
        default: return null;
    }
}

function stepOf(move, candidate, slot) {
    if (candidate === null) return null;
    return {
        slot,
        move,
        title: MOVE_TITLES[move] ?? move,
        targetId: candidate.targetId,
        basis: candidate.basis ?? [],
        reason: candidate.reason,
        probe: candidate.probe,
    };
}

function attachStep(ctx) {
    const evidence = ctx.evidence
        .filter((node) => !isEvidenceLinked(ctx.state, node, ctx.incoming))
        .filter((node) => !ctx.usedEvidence.has(node.id));
    if (evidence.length === 0) return null;

    const claims = ctx.claims
        .filter((node) => !isLinked(ctx.incoming, node.id))
        .filter((node) => !ctx.used.has(node.id))
        .sort(newerFirst);
    if (claims.length === 0) return null;
    const claim = claims[0];
    const candidates = evidence
        .filter((node) => node.parentId !== claim.id)
        .sort((left, right) => affinity(claim, right) - affinity(claim, left) || newerFirst(left, right))
        .slice(0, 3);
    if (candidates.length === 0) return null;
    for (const node of candidates) ctx.usedEvidence.add(node.id);

    return {
        targetId: claim.id,
        basis: candidates.map((node) => node.id),
        reason: `「${clip(claim.title, 24)}」还没有论据链；子树里有 ${evidence.length} 条未连接的 evidence，先接一条再谈验证。`,
        probe: `把已有证据 ${candidates.map((node) => node.id).join(' / ')} 接到「${clip(claim.title, 24)}」上；先判断它是支持、反驳还是仅相关，证据内容不改写。`,
    };
}

function triageStep(ctx) {
    const candidates = ctx.claims
        .filter((node) => !ctx.used.has(node.id))
        .filter((node) => !isLinked(ctx.incoming, node.id))
        .map((node) => ({ node, width: semanticChildren(ctx.state, node.id).filter((child) => isClaim(child) && isLiveNode(child)).length }))
        .filter((item) => item.width >= 2)
        .sort((left, right) => right.width - left.width);
    if (candidates.length === 0) return null;
    const { node, width } = candidates[0];
    return {
        targetId: node.id,
        basis: [node.id],
        reason: `「${clip(node.title, 24)}」下已有 ${width} 个并行子 claim，但没有论据链；先拆题或收敛，避免继续堆假设。`,
        probe: `把「${clip(node.title, 24)}」拆成 2–3 个可独立判断的子问题，或关闭/合并；不要先做验证实验。`,
    };
}

function falsifyStep(ctx) {
    const candidates = ctx.claims
        .filter((node) => !ctx.used.has(node.id))
        .filter((node) => hasSupport(ctx, node.id))
        .filter((node) => !hasContradiction(ctx, node.id))
        .sort((left, right) => supportCount(ctx, right.id) - supportCount(ctx, left.id));
    if (candidates.length === 0) return null;
    const claim = candidates[0];
    return {
        targetId: claim.id,
        basis: [claim.id],
        reason: `「${clip(claim.title, 24)}」已有 ${supportCount(ctx, claim.id)} 条支持/证据，但没有反驳；当前是单侧论证。`,
        probe: `要推翻「${clip(claim.title, 24)}」，需要找到一个它预测不会发生、但实际发生的观察；写清观察量、阈值与判据。这个实验不是给它找支持。`,
    };
}

function discriminateStep(ctx) {
    const candidates = ctx.claims
        .filter((node) => !ctx.used.has(node.id))
        .filter((node) => hasSupport(ctx, node.id))
        .sort((left, right) => supportCount(ctx, right.id) - supportCount(ctx, left.id));
    if (candidates.length === 0) return null;
    const claim = candidates[0];
    const siblings = ctx.claims.filter((node) => node.parentId === claim.parentId && node.id !== claim.id);
    return {
        targetId: claim.id,
        basis: [claim.id, ...siblings.slice(0, 2).map((node) => node.id)],
        reason: `「${clip(claim.title, 24)}」与同层 claim 还没有判别性证据；继续补支持无法区分哪条成立。`,
        probe: `设计一个观察：若「${clip(claim.title, 24)}」成立则出现 A，若同层替代解释成立则出现 B；只记录能区分两者的量。`,
    };
}

function diversifyStep(ctx) {
    const target = ctx.shape.rootId;
    if (ctx.used.has(target)) return null;
    return {
        targetId: target,
        basis: [target],
        reason: `当前主轴 ${ctx.shape.spineDepth} 层、最大宽度 ${ctx.shape.maxWidth}；继续沿主轴加假设只会加深单链。`,
        probe: `从「${clip(ctx.root.title, 24)}」另开一个与当前主轴不重叠的分支，先写它为什么可能推翻主轴，再决定是否验证。`,
    };
}

function consolidateStep(ctx) {
    const candidates = [];
    for (const claim of ctx.claims) {
        if (!hasResult(ctx, claim.id)) continue;
        const openDescendants = semanticSubtree(ctx.state, claim.id)
            .filter((node) => node.id !== claim.id && isClaim(node) && isLiveNode(node));
        if (openDescendants.length === 0) candidates.push(claim);
    }
    if (candidates.length > 0) {
        const claim = candidates[0];
        return {
            targetId: claim.id,
            basis: [claim.id],
            reason: `「${clip(claim.title, 24)}」下已有结果且没有未决子 claim；可以收敛成结论。`,
            probe: `把「${clip(claim.title, 24)}」下的证据收敛成一条结论，写清适用边界与仍不确定的部分；不要新增假设。`,
        };
    }
    if (ctx.shape.verdict === 'saturated' && !ctx.used.has(ctx.shape.rootId)) {
        return {
            targetId: ctx.shape.rootId,
            basis: [ctx.shape.rootId],
            reason: `未决 claim 为 0，形状已饱和（saturation ${ctx.shape.saturation}）；继续扩张只会产生无依据节点。`,
            probe: '停止扩张：把当前结论与未覆盖的边界写清楚；若要继续，先显式记录一个新目标并说明它与既有结论的关系。',
        };
    }
    return null;
}

function parkStep(ctx) {
    const dust = (ctx.shape.dustIds ?? [])
        .map((id) => ctx.state.nodes.get(id))
        .filter((node) => node !== undefined && !ctx.used.has(node.id));
    if (dust.length === 0) return null;
    const node = dust[0];
    return {
        targetId: node.id,
        basis: [node.id],
        reason: `「${clip(node.title, 24)}」长期无更新且没有证据；它占着 open 名额，拖低 linkage。`,
        probe: `把「${clip(node.title, 24)}」标记 parked 或合并；保留原文摘要，不删除历史。`,
    };
}

function reviveStep(ctx) {
    const dust = (ctx.shape.dustIds ?? [])
        .map((id) => ctx.state.nodes.get(id))
        .filter((node) => node !== undefined && !ctx.used.has(node.id));
    if (dust.length === 0) return null;
    const node = dust[0];
    return {
        targetId: node.id,
        basis: [node.id],
        reason: `dust 占未决 claim 的 ${Math.round((ctx.shape.dustRatio ?? 0) * 100)}%；先处理最旧的一条，避免整棵树停滞。`,
        probe: `「${clip(node.title, 24)}」长期没有动作：要么补一条可核对的证据，要么关闭；不要继续留在 open 里。`,
    };
}

function deepenStep(ctx) {
    const spineClaims = ctx.shape.spine
        .map((id) => ctx.state.nodes.get(id))
        .filter((node) => node !== undefined && isClaim(node) && !ctx.used.has(node.id));
    const claim = spineClaims.length > 0 ? spineClaims[spineClaims.length - 1] : null;
    if (claim === null) return null;
    return {
        targetId: claim.id,
        basis: [claim.id],
        reason: `主轴到「${clip(claim.title, 24)}」已有 ${ctx.shape.spineDepth} 层 claim；下一层要问可证伪的问题，而不是补支持。`,
        probe: `沿「${clip(claim.title, 24)}」再问一层：什么观察会让它失败？把答案记成子问题，不要直接写结论。`,
    };
}

function incomingLinks(state) {
    const map = new Map();
    for (const edge of state.edges) {
        if (edge === null || typeof edge !== 'object') continue;
        if (!LINK_KINDS.includes(edge.kind)) continue;
        if (!map.has(edge.to)) map.set(edge.to, []);
        map.get(edge.to).push(edge);
    }
    return map;
}

function isLinked(incoming, id) {
    return (incoming.get(id) ?? []).length > 0;
}

function isEvidenceLinked(state, node, incoming) {
    if ((incoming.get(node.id) ?? []).some((edge) => isClaim(state.nodes.get(edge.from)))) return true;
    if (state.edges.some((edge) => edge !== null && typeof edge === 'object'
        && edge.from === node.id
        && LINK_KINDS.includes(edge.kind)
        && isClaim(state.nodes.get(edge.to)))) return true;
    let cursor = node.parentId ? state.nodes.get(node.parentId) : undefined;
    const guard = new Set();
    while (cursor !== undefined && !guard.has(cursor.id)) {
        guard.add(cursor.id);
        if (isClaim(cursor)) return true;
        cursor = cursor.parentId ? state.nodes.get(cursor.parentId) : undefined;
    }
    return false;
}

function hasSupport(ctx, id) {
    return supportCount(ctx, id) > 0;
}

function supportCount(ctx, id) {
    const incoming = ctx.incoming.get(id) ?? [];
    let count = incoming.filter((edge) => edge.kind === 'supports' || edge.kind === 'tests').length;
    for (const node of semanticChildren(ctx.state, id)) {
        if (node.kind === 'evidence') count += 1;
    }
    return count;
}

function hasContradiction(ctx, id) {
    return (ctx.incoming.get(id) ?? []).some((edge) => edge.kind === 'contradicts');
}

function hasResult(ctx, id) {
    return semanticSubtree(ctx.state, id)
        .some((node) => node.id !== id && (node.kind === 'evidence' || node.kind === 'conclusion'));
}

function planAvoid(shape, steps) {
    const moves = new Set(steps.map((step) => step.move));
    const avoid = [];
    if (shape.gate !== null && !moves.has('attach')) {
        avoid.push('linkage 未达标前不要跑昂贵实验；先补链。');
    }
    if (shape.verdict === 'deep-narrow') {
        avoid.push('不要再沿主轴加一个嵌套假设；先换分支或找反例。');
    }
    if (shape.verdict === 'saturated') {
        avoid.push('不要新增假设；先写结论边界或显式开新目标。');
    }
    if (shape.verdict === 'one-sided') {
        avoid.push('不要继续只补支持证据；先设计能推翻它的观察。');
    }
    return avoid;
}

function planNotes(shape, steps) {
    const counts = countBy(steps, (step) => step.move);
    const detail = Object.entries(counts).map(([move, count]) => `${MOVE_TITLES[move] ?? move} ${count}`).join('、');
    return `形状：${shape.verdict}；未决 ${shape.openClaims}、有据 ${shape.linkedClaims}（linkage ${shape.linkage}）、dust ${shape.dustCount}。计划：${detail || '无可用动作'}。`;
}

function countBy(items, keyOf) {
    const counts = {};
    for (const item of items) {
        const key = keyOf(item);
        counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
}

function affinity(claim, evidence) {
    const left = tokenSet(`${claim.title ?? ''} ${claim.summary ?? ''}`);
    const right = tokenSet(`${evidence.title ?? ''} ${evidence.summary ?? ''}`);
    let score = 0;
    for (const token of left) {
        if (right.has(token)) score += 1;
    }
    return score;
}

function tokenSet(text) {
    const value = String(text ?? '').toLowerCase();
    const tokens = new Set((value.match(/[a-z0-9_]+/g) ?? []).filter((token) => token.length >= 2));
    for (const run of value.match(/[\u4e00-\u9fff]+/g) ?? []) {
        for (let index = 0; index + 1 < run.length; index += 1) {
            const gram = run.slice(index, index + 2);
            if (!/[的了是在和与及或]/.test(gram)) tokens.add(gram);
        }
    }
    return tokens;
}

function newerFirst(left, right) {
    if (left.updatedAt !== right.updatedAt) return String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? ''));
    if (left.createdAt !== right.createdAt) return String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? ''));
    return idRank(right.id) - idRank(left.id);
}

function idRank(id) {
    const match = /(\d+)$/.exec(String(id));
    return match === null ? 0 : Number(match[1]);
}

function clip(text, max) {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (value.length <= max) return value;
    return value.slice(0, max - 1) + '…';
}
