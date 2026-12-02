/**
 * shape：研究图的「形状」度量（P0，只读纯函数）。
 *
 * 目标不是再列一遍节点，而是回答三个结构问题：
 *  - 这条研究现在有多深（spine）、多宽（live width）、多少分支点；
 *  - 未决 claim 里有多少真正带证据/反驳（linkage / falsification）；
 *  - 哪些 open claim 长期没有证据也没有子问题（dust），在悄悄占注意力。
 *
 * 只读 kind/status/parent/edges/timestamps；不读标题语义、不调 LLM。
 * 兼容旧图：step/action/note/artifact 视为 trace，语义遍历会穿透它们，
 * 所以「claim 挂在 step 下」的旧结构仍能被看见。
 *
 * @module core/shape
 */
import { childrenOf, pathToRoot } from './graph.js';
import { RESEARCH_KINDS } from './status.js';

/** 论证层节点；trace 节点（step/action/note/artifact）不参与形状。 */
export const ARGUMENT_KINDS = Object.freeze([
    'goal',
    'topic',
    ...RESEARCH_KINDS,
    'evidence',
    'conclusion',
    'dead_end',
]);

/** trace 层：过程与记录，不作为树骨架；语义遍历会穿透。 */
export const TRACE_KINDS = Object.freeze(['step', 'action', 'note', 'artifact']);

/** 能作为「证据」的结果类型；dead_end 是失败尝试，单独计。 */
export const RESULT_KINDS = Object.freeze(['evidence', 'conclusion']);

/** 默认阈值；调用方可用 options 覆盖。 */
export const SHAPE_THRESHOLDS = Object.freeze({
    linkage: 0.35,
    wideOpenClaims: 6,
    wideLinkage: 0.5,
    deepSpine: 5,
    oneSidedRatio: 0.15,
    oneSidedMinLinked: 3,
    stalledDustRatio: 0.5,
    staleMs: 7 * 24 * 60 * 60 * 1000,
});

const TRUE_VALUES = new Set(['open', 'active']);

/** 是否仍是活跃节点（open/active，且未被归档/合并）。 */
export function isLiveNode(node) {
    if (node === null || node === undefined || typeof node !== 'object') return false;
    if (!TRUE_VALUES.has(node.status)) return false;
    const tags = Array.isArray(node.tags) ? node.tags : [];
    return !tags.includes('archived') && !tags.includes('merged-into');
}

/** @param {object|null|undefined} node */
export function isClaim(node) {
    return node !== null && node !== undefined && RESEARCH_KINDS.includes(node.kind);
}

/** @param {object|null|undefined} node */
export function isResult(node) {
    return node !== null && node !== undefined && RESULT_KINDS.includes(node.kind);
}

/** 语义子节点：跳过 trace 节点，返回论证层后代（直接语义层）。 */
export function semanticChildren(state, id) {
    const ctx = createContext(state);
    return semanticChildrenWith(ctx, id);
}

/** 语义子树（含自身），前序；只含论证层节点。 */
export function semanticSubtree(state, id) {
    const ctx = createContext(state);
    const out = [];
    const stack = [id];
    const seen = new Set();
    while (stack.length > 0) {
        const current = stack.pop();
        if (current === undefined || seen.has(current)) continue;
        seen.add(current);
        const node = state.nodes.get(current);
        if (node === undefined) continue;
        out.push(node);
        const children = semanticChildrenWith(ctx, current);
        for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i].id);
    }
    return out;
}

const LINK_EDGE_KINDS = Object.freeze(['supports', 'contradicts', 'refines', 'tests']);

function createContext(state, options = {}) {
    const nowMs = parseTime(options.now) ?? Date.now();
    const staleMs = Number.isFinite(options.staleMs) && options.staleMs >= 0
        ? options.staleMs
        : SHAPE_THRESHOLDS.staleMs;
    const incoming = new Map();
    const linkedEvidence = new Set();
    for (const edge of state.edges) {
        if (edge === null || typeof edge !== 'object') continue;
        const kind = edge.kind;
        if (!LINK_EDGE_KINDS.includes(kind)) continue;
        if (!incoming.has(edge.to)) incoming.set(edge.to, []);
        incoming.get(edge.to).push(edge);
        // 证据/结论通过语义边指向 claim 时，即使没有挂在 claim 子树下也算已连接。
        const from = state.nodes.get(edge.from);
        const to = state.nodes.get(edge.to);
        if (from !== undefined && to !== undefined) {
            if (from.kind === 'evidence' && isClaim(to)) linkedEvidence.add(from.id);
            if (to.kind === 'evidence' && isClaim(from)) linkedEvidence.add(to.id);
        }
    }
    return {
        state,
        nowMs,
        staleMs,
        incoming,
        linkedEvidence,
        semanticMemo: new Map(),
        resultMemo: new Map(),
        deadMemo: new Map(),
    };
}

function parseTime(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'string' || value === '') return null;
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
}

function semanticChildrenWith(ctx, id) {
    if (ctx.semanticMemo.has(id)) return ctx.semanticMemo.get(id);
    const out = [];
    const source = childrenOf(ctx.state, id);
    for (const child of source) {
        if (ARGUMENT_KINDS.includes(child.kind)) {
            out.push(child);
        } else if (TRACE_KINDS.includes(child.kind)) {
            // 穿透 trace：旧图的 claim 可能挂在 step 下。
            for (const grand of semanticChildrenWith(ctx, child.id)) out.push(grand);
        }
    }
    ctx.semanticMemo.set(id, out);
    return out;
}

function resultCountWith(ctx, id, memo) {
    if (memo.has(id)) return memo.get(id);
    let count = 0;
    for (const child of semanticChildrenWith(ctx, id)) {
        if (isResult(child)) count += 1;
        count += resultCountWith(ctx, child.id, memo);
    }
    memo.set(id, count);
    return count;
}

function deadEndCountWith(ctx, id, memo) {
    if (memo.has(id)) return memo.get(id);
    let count = 0;
    for (const child of semanticChildrenWith(ctx, id)) {
        if (child.kind === 'dead_end') count += 1;
        count += deadEndCountWith(ctx, child.id, memo);
    }
    memo.set(id, count);
    return count;
}

function hasClaimAncestor(state, node) {
    let cursor = node.parentId ? state.nodes.get(node.parentId) : null;
    const guard = new Set();
    while (cursor !== undefined && cursor !== null) {
        if (guard.has(cursor.id)) break;
        guard.add(cursor.id);
        if (isClaim(cursor)) return true;
        if (cursor.kind === 'goal' || cursor.kind === 'topic') return false;
        cursor = cursor.parentId ? state.nodes.get(cursor.parentId) : null;
    }
    return false;
}

function isStale(ctx, node) {
    const updated = parseTime(node.updatedAt ?? node.createdAt);
    if (updated === null) return true;
    return ctx.nowMs - updated > ctx.staleMs;
}

/** open claim 是否已经「落灰」：无结果、无死路、无活跃子 claim，且长期未动。 */
function isDust(ctx, node) {
    if (resultCountWith(ctx, node.id, ctx.resultMemo) > 0) return false;
    if (deadEndCountWith(ctx, node.id, ctx.deadMemo) > 0) return false;
    if (semanticChildrenWith(ctx, node.id).some((child) => isClaim(child) && isLiveNode(child))) return false;
    return isStale(ctx, node);
}

/** evidence 是否已挂到论证层：父链有 claim，或有语义边连到 claim。 */
function isLinkedEvidence(ctx, node) {
    if (ctx.linkedEvidence.has(node.id)) return true;
    return hasClaimAncestor(ctx.state, node);
}

function hasIncoming(ctx, id, kinds) {
    const list = ctx.incoming.get(id) ?? [];
    return list.some((edge) => kinds.includes(edge.kind));
}

function focusClaimOf(ctx, root, subtree, focusId) {
    const ids = new Set(subtree.map((node) => node.id));
    let focus = focusId !== null && focusId !== undefined ? ctx.state.nodes.get(focusId) : null;
    if (focus === undefined || focus === null || !ids.has(focus.id)) {
        focus = null;
        for (const node of subtree) {
            if (!isClaim(node)) continue;
            if (!isLiveNode(node)) continue;
            if (focus === null || isNewerNode(node, focus)) {
                focus = node;
            }
        }
        if (focus === null) {
            for (const node of subtree) {
                if (isClaim(node) && (focus === null || isNewerNode(node, focus))) focus = node;
            }
        }
    }
    if (focus === null || focus === undefined) return root;
    // 证据节点不是论证步骤：沿父链上提到最近的 claim。
    let cursor = focus;
    const guard = new Set();
    while (cursor !== null && cursor !== undefined && !isClaim(cursor)) {
        if (guard.has(cursor.id)) return root;
        guard.add(cursor.id);
        if (cursor.id === root.id) return root;
        cursor = cursor.parentId ? ctx.state.nodes.get(cursor.parentId) : null;
    }
    return cursor ?? root;
}

function spineOf(ctx, root, subtree, focusClaim) {
    const ids = new Set(subtree.map((node) => node.id));
    const path = pathToRoot(ctx.state, focusClaim.id).filter((node) => ids.has(node.id));
    const start = path.findIndex((node) => node.id === root.id);
    const clipped = start >= 0 ? path.slice(start) : [root];
    return clipped.filter((node) => node.kind === 'goal' || node.kind === 'topic' || isClaim(node));
}

function linkedOf(ctx, claim) {
    if (resultCountWith(ctx, claim.id, ctx.resultMemo) > 0) return true;
    return hasIncoming(ctx, claim.id, ['supports', 'contradicts', 'tests']);
}

function falsifiedOf(ctx, claim) {
    return hasIncoming(ctx, claim.id, ['contradicts']);
}

/**
 * 计算一个 goal/topic 的形状。
 *
 * @param {object} state graph state
 * @param {string} rootId goal 或 topic id
 * @param {{focusId?: string|null, now?: string|number, staleMs?: number,
 *          linkage?: number, wideOpenClaims?: number, wideLinkage?: number,
 *          deepSpine?: number, oneSidedRatio?: number, oneSidedMinLinked?: number,
 *          stalledDustRatio?: number}} [options]
 */
export function shapeOf(state, rootId, options = {}) {
    const root = state.nodes.get(rootId);
    if (root === undefined) throw new Error('unknown shape root: ' + String(rootId));
    const ctx = createContext(state, options);
    const subtree = semanticSubtreeFrom(ctx, rootId);
    const claims = subtree.filter((node) => isClaim(node));
    const openClaims = claims.filter(isLiveNode);
    const linked = openClaims.filter((node) => linkedOf(ctx, node));
    const falsified = openClaims.filter((node) => falsifiedOf(ctx, node));
    const failedAttempts = openClaims.filter((node) => deadEndCountWith(ctx, node.id, ctx.deadMemo) > 0);
    const evidence = subtree.filter((node) => node.kind === 'evidence');
    const unlinkedEvidence = evidence.filter((node) => !isLinkedEvidence(ctx, node));

    let maxWidth = 0;
    let branchPoints = 0;
    for (const node of subtree) {
        const liveClaims = semanticChildrenWith(ctx, node.id).filter((child) => isClaim(child) && isLiveNode(child));
        maxWidth = Math.max(maxWidth, liveClaims.length);
        if (liveClaims.length >= 2) branchPoints += 1;
    }

    const focusClaim = focusClaimOf(ctx, root, subtree, options.focusId ?? null);
    const spine = spineOf(ctx, root, subtree, focusClaim);
    const spineDepth = spine.filter(isClaim).length;

    const dust = openClaims.filter((node) => isDust(ctx, node));

    let saturatedBranches = 0;
    for (const node of claims) {
        if (resultCountWith(ctx, node.id, ctx.resultMemo) === 0) continue;
        const openDescendants = semanticSubtreeFrom(ctx, node.id).filter((child) => isClaim(child) && isLiveNode(child) && child.id !== node.id);
        if (openDescendants.length === 0) saturatedBranches += 1;
    }

    const linkage = openClaims.length === 0 ? 1 : linked.length / openClaims.length;
    const falsification = linked.length === 0 ? 0 : falsified.length / linked.length;
    const dustRatio = openClaims.length === 0 ? 0 : dust.length / openClaims.length;
    const saturation = claims.length === 0 ? 0 : saturatedBranches / claims.length;
    const thresholds = resolveThresholds(options);
    const gate = openClaims.length > 0 && linkage < thresholds.linkage
        ? {
            code: 'linkage',
            ratio: round(linkage),
            threshold: thresholds.linkage,
            reason: openClaims.length + ' 条未决 claim 中只有 ' + linked.length + ' 条有证据/反驳；先补论据链，再做验证类建议。',
        }
        : null;

    const flags = [];
    if (gate !== null) flags.push('chronicle');
    if (openClaims.length === 0 && claims.length > 0) flags.push('saturated');
    if (openClaims.length >= 3 && spineDepth >= thresholds.deepSpine && maxWidth <= 1) flags.push('deep-narrow');
    if (openClaims.length >= thresholds.wideOpenClaims && linkage < thresholds.wideLinkage) flags.push('wide-shallow');
    if (linked.length >= thresholds.oneSidedMinLinked && falsification < thresholds.oneSidedRatio) flags.push('one-sided');
    if (openClaims.length >= 2 && dustRatio >= thresholds.stalledDustRatio) flags.push('stalled');

    return {
        rootId: root.id,
        kind: root.kind,
        title: root.title,
        nodeCount: subtree.length,
        claimCount: claims.length,
        openClaims: openClaims.length,
        linkedClaims: linked.length,
        falsifiedClaims: falsified.length,
        failedAttempts: failedAttempts.length,
        evidenceCount: evidence.length,
        unlinkedEvidence: unlinkedEvidence.length,
        deadEndCount: subtree.filter((node) => node.kind === 'dead_end').length,
        linkage: round(linkage),
        falsification: round(falsification),
        dustCount: dust.length,
        dustRatio: round(dustRatio),
        dustIds: dust.map((node) => node.id),
        saturation: round(saturation),
        spine: spine.map((node) => node.id),
        spineDepth,
        maxWidth,
        branchPoints,
        liveWidth: maxWidth,
        verdict: verdictOf(flags),
        flags,
        gate,
        thresholds,
    };
}

function semanticSubtreeFrom(ctx, id) {
    const out = [];
    const stack = [id];
    const seen = new Set();
    while (stack.length > 0) {
        const current = stack.pop();
        if (current === undefined || seen.has(current)) continue;
        seen.add(current);
        const node = ctx.state.nodes.get(current);
        if (node === undefined) continue;
        out.push(node);
        const kids = semanticChildrenWith(ctx, current);
        for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i].id);
    }
    return out;
}

function resolveThresholds(options) {
    return {
        linkage: numberOr(options.linkage, SHAPE_THRESHOLDS.linkage),
        wideOpenClaims: numberOr(options.wideOpenClaims, SHAPE_THRESHOLDS.wideOpenClaims),
        wideLinkage: numberOr(options.wideLinkage, SHAPE_THRESHOLDS.wideLinkage),
        deepSpine: numberOr(options.deepSpine, SHAPE_THRESHOLDS.deepSpine),
        oneSidedRatio: numberOr(options.oneSidedRatio, SHAPE_THRESHOLDS.oneSidedRatio),
        oneSidedMinLinked: numberOr(options.oneSidedMinLinked, SHAPE_THRESHOLDS.oneSidedMinLinked),
        stalledDustRatio: numberOr(options.stalledDustRatio, SHAPE_THRESHOLDS.stalledDustRatio),
    };
}

function numberOr(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function verdictOf(flags) {
    if (flags.includes('chronicle')) return 'chronicle';
    if (flags.includes('saturated')) return 'saturated';
    if (flags.includes('deep-narrow')) return 'deep-narrow';
    if (flags.includes('wide-shallow')) return 'wide-shallow';
    if (flags.includes('one-sided')) return 'one-sided';
    if (flags.includes('stalled')) return 'stalled';
    return 'balanced';
}

function isNewerNode(left, right) {
    if (left.updatedAt !== right.updatedAt) return left.updatedAt > right.updatedAt;
    if (left.createdAt !== right.createdAt) return left.createdAt > right.createdAt;
    return idRank(left.id) > idRank(right.id);
}

function idRank(id) {
    const match = /(\d+)$/.exec(String(id));
    return match === null ? 0 : Number(match[1]);
}

function round(value) {
    return Math.round(value * 1000) / 1000;
}

/**
 * 全图汇总：总指标 + 每个 goal/topic 的形状。
 * 不生成时间戳，保证同一个快照输出确定。
 *
 * @param {object} state
 * @param {{focusId?: string|null, now?: string|number, staleMs?: number}} [options]
 */
export function workspaceShape(state, options = {}) {
    const ctx = createContext(state, options);
    const all = [...state.nodes.values()];
    const claims = all.filter((node) => isClaim(node));
    const open = claims.filter(isLiveNode);
    const linked = open.filter((node) => linkedOf(ctx, node));
    const falsified = open.filter((node) => falsifiedOf(ctx, node));
    const evidence = all.filter((node) => node.kind === 'evidence');
    const unlinkedEvidence = evidence.filter((node) => !isLinkedEvidence(ctx, node));
    const topics = all.filter((node) => node.kind === 'topic');
    const goals = all.filter((node) => node.kind === 'goal');
    const linkage = open.length === 0 ? 1 : linked.length / open.length;
    const thresholds = resolveThresholds(options);
    const gate = open.length > 0 && linkage < thresholds.linkage
        ? {
            code: 'linkage',
            ratio: round(linkage),
            threshold: thresholds.linkage,
            reason: open.length + ' 条未决 claim 中只有 ' + linked.length + ' 条有证据/反驳；先补论据链，再做验证类建议。',
        }
        : null;
    const topicShapes = topics.map((topic) => shapeOf(state, topic.id, { ...options, focusId: options.focusId ?? null }));
    const goalShapes = goals.map((goal) => shapeOf(state, goal.id, { ...options, focusId: options.focusId ?? null }));
    const flags = [];
    if (gate !== null) flags.push('chronicle');
    if (open.length === 0 && claims.length > 0) flags.push('saturated');
    if (open.length >= thresholds.wideOpenClaims && linkage < thresholds.wideLinkage) flags.push('wide-shallow');
    if (linked.length >= thresholds.oneSidedMinLinked && falsified.length / Math.max(1, linked.length) < thresholds.oneSidedRatio) flags.push('one-sided');
    const dustCount = open.filter((node) => isDust(ctx, node)).length;
    const dustRatio = open.length === 0 ? 0 : dustCount / open.length;
    if (open.length >= 2 && dustRatio >= thresholds.stalledDustRatio) flags.push('stalled');
    return {
        totals: {
            nodes: all.length,
            topics: topics.length,
            goals: goals.length,
            claims: claims.length,
            openClaims: open.length,
            linkedClaims: linked.length,
            falsifiedClaims: falsified.length,
            evidence: evidence.length,
            unlinkedEvidence: unlinkedEvidence.length,
            linkage: round(linkage),
            dustCount,
            dustRatio: round(dustRatio),
        },
        topics: topicShapes,
        goals: goalShapes,
        verdict: verdictOf(flags),
        flags,
        gate,
        thresholds,
    };
}

/** 一行式形状文案（供 brief/UI 复用；不代替完整 plan）。 */
export function formatShape(shape) {
    if (shape === null || shape === undefined) return '';
    const pct = (value) => Math.round(value * 100) + '%';
    const gate = shape.gate === null || shape.gate === undefined ? '' : ' · GATE 补链';
    return shape.verdict + gate
        + ' · 未决 ' + shape.openClaims
        + ' · 有据 ' + shape.linkedClaims + '（' + pct(shape.linkage) + '）'
        + ' · 反驳 ' + shape.falsifiedClaims
        + ' · 深 ' + shape.spineDepth
        + ' · 宽 ' + shape.maxWidth
        + ' · 分支 ' + shape.branchPoints
        + ' · dust ' + shape.dustCount;
}
