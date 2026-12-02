#!/usr/bin/env node
/**
 * 旧图 topic 标题治理：把角色提示/占位标题换成 topic 下更像研究方向的标题。
 *
 *   node scripts/migrate-topic-title.mjs --workspace <dir> [--apply] [--force] [--json]
 *
 * 只处理自动生成的坏标题；带 manual 标签、已归档、或没有可用子标题/摘要的主题会跳过。
 * 默认 dry-run；--apply 会先备份 graph.json 再写回。
 * 宿主会用自己的内存覆盖 graph.json，apply 前需停掉 dsh web；脚本探测 3080，除非 --force。
 *
 * 标题迁移不刷新 updatedAt：旧主题不会因为改名重新挤进「最近活跃」排序。
 */
import fs from 'node:fs';
import path from 'node:path';

import { fromJSON, toJSON } from '../src/core/graph.js';
import { applyTopicTitleMigration, planTopicTitleMigration } from '../src/core/migrate.js';

function parseArgs(argv) {
    const options = { workspace: process.cwd(), apply: false, force: false, json: false };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--workspace' && argv[i + 1] !== undefined) {
            options.workspace = path.resolve(argv[i + 1]);
            i += 1;
        } else if (arg === '--apply') {
            options.apply = true;
        } else if (arg === '--force') {
            options.force = true;
        } else if (arg === '--json') {
            options.json = true;
        } else if (arg === '--help' || arg === '-h') {
            console.log('用法: node scripts/migrate-topic-title.mjs --workspace <dir> [--apply] [--force] [--json]');
            process.exit(0);
        }
    }
    return options;
}

async function liveHostRunning() {
    try {
        const response = await fetch('http://127.0.0.1:3080/explore-tree/health', { signal: AbortSignal.timeout(1500) });
        return response.ok;
    } catch {
        return false;
    }
}

const options = parseArgs(process.argv.slice(2));
const file = path.join(options.workspace, '.explore-tree', 'graph.json');
if (!fs.existsSync(file)) {
    console.error(`没有找到研究图：${file}`);
    process.exit(1);
}
const state = fromJSON(JSON.parse(fs.readFileSync(file, 'utf8')));
const plan = planTopicTitleMigration(state);
const summary = {
    workspace: options.workspace,
    file,
    mode: options.apply ? 'apply' : 'dry-run',
    changes: plan.changes,
    skipped: plan.skipped,
};

if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
} else {
    console.log(`工作区 ${options.workspace}`);
    console.log(`模式   ${options.apply ? 'APPLY（写回并备份）' : 'dry-run（只打印）'}`);
    if (plan.changes.length === 0) {
        console.log('没有需要治理的 topic 标题（只处理角色提示与占位标题）。');
    } else {
        for (const change of plan.changes) {
            console.log(`title ${change.id.padEnd(5)} ${String(change.before).slice(0, 32)} → ${change.after}（${change.reason}）`);
        }
        console.log(`共 ${plan.changes.length} 个 topic 标题可替换。`);
    }
    const reasons = {};
    for (const item of plan.skipped) reasons[item.reason] = (reasons[item.reason] ?? 0) + 1;
    if (Object.keys(reasons).length > 0) {
        console.log(`跳过：${Object.entries(reasons).map(([reason, count]) => `${reason}:${count}`).join(' ')}`);
    }
}

if (!options.apply) {
    console.log('未写回；确认无误后加 --apply。');
    process.exit(0);
}
if (!options.force && await liveHostRunning()) {
    console.error('检测到 dsh web 正在运行：宿主会用自己的内存状态覆盖 graph.json。请先停止宿主，或加 --force 明确风险。');
    process.exit(2);
}
if (plan.changes.length === 0) {
    console.log('没有改动，未写回。');
    process.exit(0);
}

const stamp = new Date().toISOString().replace(/[-:T]/gu, '').slice(0, 14);
const backup = path.join(options.workspace, '.explore-tree', `graph.topic-title-backup-${stamp}.json`);
fs.copyFileSync(file, backup);

const fresh = fromJSON(JSON.parse(fs.readFileSync(file, 'utf8')));
const applied = applyTopicTitleMigration(fresh, plan);
fresh.meta = {
    ...(fresh.meta ?? {}),
    lastTopicTitleMigration: {
        at: new Date().toISOString(),
        updated: applied.updated,
        backup: path.basename(backup),
    },
};
fs.writeFileSync(file, `${JSON.stringify(toJSON(fresh), null, 2)}\n`);
console.log(`已替换 ${applied.updated} 个 topic 标题；写回 ${file}（备份 ${backup}）。`);
