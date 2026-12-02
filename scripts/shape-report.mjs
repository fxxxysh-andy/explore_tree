#!/usr/bin/env node
/**
 * 研究图形状报告（P0，只读）：把 workspaceShape 的指标打到终端。
 *
 * 用法：
 *   node scripts/shape-report.mjs [graph.json] [--json] [--top 12]
 *
 * 默认读 .explore-tree/graph.json；--json 输出完整结构，便于后续 policy 调试。
 */
import fs from 'node:fs';
import path from 'node:path';

import { fromJSON } from '../src/core/graph.js';
import { formatShape, workspaceShape } from '../src/core/shape.js';

const args = process.argv.slice(2);
const flags = new Set(args.filter((arg) => arg.startsWith('--')));
const positional = args.filter((arg) => !arg.startsWith('--'));
const file = positional[0] ?? path.join('.explore-tree', 'graph.json');
const topIndex = args.indexOf('--top');
const top = topIndex >= 0 && Number.isInteger(Number(args[topIndex + 1]))
    ? Math.max(1, Number(args[topIndex + 1]))
    : 12;

if (!fs.existsSync(file)) {
    console.error('找不到图文件：' + file);
    process.exit(1);
}

const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const state = fromJSON(raw);
const now = typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined;
const result = workspaceShape(state, { now });

if (flags.has('--json')) {
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
}

const totals = result.totals;
console.log('图：' + file);
console.log('节点 ' + totals.nodes + ' · goal ' + totals.goals + ' · topic ' + totals.topics
    + ' · claim ' + totals.claims + '（未决 ' + totals.openClaims + '）'
    + ' · evidence ' + totals.evidence + '（未挂 claim ' + totals.unlinkedEvidence + '）');
console.log('verdict：' + result.verdict + (result.gate === null ? '' : ' · GATE ' + result.gate.reason));
console.log('linkage ' + totals.linkage + ' · dust ' + totals.dustCount + '（' + totals.dustRatio + '）');
console.log('');
console.log('按未决 claim 排序的 topic：');
const topics = [...result.topics].sort((left, right) => {
    if (right.openClaims !== left.openClaims) return right.openClaims - left.openClaims;
    return right.dustCount - left.dustCount;
});
for (const shape of topics.slice(0, top)) {
    if (shape.openClaims === 0) continue;
    console.log('  ' + formatShape(shape) + ' | ' + shape.title.slice(0, 60));
}
console.log('');
console.log('flags：' + (result.flags.length === 0 ? '（无）' : result.flags.join(', ')));
