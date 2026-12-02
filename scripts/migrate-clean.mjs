#!/usr/bin/env node
/**
 * 清理历史研究图：合并重复、把语义节点从 step 迁到 topic、删除噪声/归档节点、截断标题。
 *
 * 默认 dry-run，只打印计划；--apply 才写图，并在写之前把 graph.json/journal.jsonl
 * 备份到 .explore-tree-backup-<时间戳>/。
 *
 * 用法：
 *   node scripts/migrate-clean.mjs
 *   node scripts/migrate-clean.mjs --apply
 *   node scripts/migrate-clean.mjs --apply --keep-archived
 */
import fsp from 'node:fs/promises';
import path from 'node:path';

import { WorkspaceGraphStore } from '../src/core/store.js';
import { planGraphCleanup } from '../src/core/migrate-clean.js';
import { graphStats } from '../src/core/graph.js';

function parseArgs(argv) {
    const options = { apply: false, keepArchived: false, dropTrace: false, dropDeadEnds: false, maxTitle: 60, similarityThreshold: 0.08, root: process.cwd() };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--apply') options.apply = true;
        else if (arg === '--keep-archived') options.keepArchived = true;
        else if (arg === '--drop-trace') options.dropTrace = true;
        else if (arg === '--drop-dead-ends') options.dropDeadEnds = true;
        else if (arg === '--max-title') options.maxTitle = Number(argv[++index]);
        else if (arg === '--threshold') options.similarityThreshold = Number(argv[++index]);
        else if (arg === '--root' || arg === '--workspace') options.root = path.resolve(argv[++index]);
        else if (arg === '--help' || arg === '-h') options.help = true;
        else throw new Error(`未知参数：${arg}`);
    }
    if (!Number.isInteger(options.maxTitle) || options.maxTitle < 20) throw new Error('--max-title 需要 >= 20 的整数');
    if (!Number.isFinite(options.similarityThreshold) || options.similarityThreshold < 0 || options.similarityThreshold > 1) {
        throw new Error('--threshold 需要在 0–1 之间');
    }
    return options;
}

function stamp() {
    return new Date().toISOString().replace(/[:.]/gu, '-');
}

async function backup(dir, stampText) {
    const target = path.join(path.dirname(dir), `.explore-tree-backup-${stampText}`);
    await fsp.mkdir(target, { recursive: true });
    for (const name of ['graph.json', 'journal.jsonl', 'archive.jsonl']) {
        const source = path.join(dir, name);
        try {
            await fsp.copyFile(source, path.join(target, name));
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
    return target;
}

function printPlan(plan) {
    const { summary, samples } = plan;
    console.log('计划：');
    console.log(`  节点 ${summary.total} → ${summary.remaining}（删除 ${summary.removed}，合并去重 ${summary.merged}）`);
    console.log(`  合并组 ${summary.mergeGroups} 组；step→topic 迁移 ${summary.moved} 个；标题截断 ${summary.titled} 个；空 step ${summary.emptySteps} 个；会话游标回填 ${summary.sessions} 个`);
    if (summary.trace > 0 || summary.deadEnds > 0) console.log(`  激进模式：删除 trace ${summary.trace} 个、dead_end ${summary.deadEnds} 个`);
    if (samples.merges.length > 0) {
        console.log('  合并示例：');
        for (const group of samples.merges) console.log(`    ${group.keepId} ← ${group.dropIds.join(', ')}  ${group.title.slice(0, 60)}`);
    }
    if (samples.moves.topic.length > 0) {
        console.log('  迁移示例：');
        for (const item of samples.moves.topic) console.log(`    ${item.id} → ${item.topicId}  ${item.reason}`);
    }
    if (samples.moves.skipped.length > 0) {
        const counts = {};
        for (const item of samples.moves.skipped) counts[item.reason] = (counts[item.reason] ?? 0) + 1;
        console.log(`  跳过迁移：${Object.entries(counts).map(([key, value]) => `${key} ${value}`).join('，')}`);
    }
    if (samples.removes.noise.length > 0) console.log(`  噪声叶示例：${samples.removes.noise.join(', ')}`);
    if (samples.removes.archived.length > 0) console.log(`  归档节点示例：${samples.removes.archived.join(', ')}`);
    if (samples.titles.length > 0) {
        console.log('  标题截断示例：');
        for (const item of samples.titles) console.log(`    ${item.id}  ${item.before.slice(0, 80)} → ${item.after}`);
    }
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
        console.log('用法：node scripts/migrate-clean.mjs [--apply] [--keep-archived] [--drop-trace] [--drop-dead-ends] [--max-title 60] [--threshold 0.08] [--root DIR]');
        return;
    }
    const store = new WorkspaceGraphStore({ root: options.root });
    await store.open();
    const before = graphStats(store.state);
    console.log(`图：${options.root}`);
    console.log(`  当前 ${before.nodes} 节点 / ${before.edges} 边 / ${before.roots} 根`);

    const plan = planGraphCleanup(store.state, {
        maxTitle: options.maxTitle,
        similarityThreshold: options.similarityThreshold,
        removeArchived: options.keepArchived !== true,
        dropTrace: options.dropTrace,
        dropDeadEnds: options.dropDeadEnds,
    });
    printPlan(plan);

    if (!options.apply) {
        console.log('\n这是 dry-run；加 --apply 才会写入。');
        await store.close();
        return;
    }

    const backupDir = await backup(store.dir, stamp());
    console.log(`\n已备份到 ${backupDir}`);
    let applied = 0;
    const failures = [];
    try {
        applied = await store.applyMany(plan.operations);
    } catch (error) {
        failures.push({ message: error instanceof Error ? error.message : String(error) });
        console.error(`批量操作失败（已应用 ${applied} 条）：${failures[0].message}`);
    }
    await store.flush();
    const after = graphStats(store.state);
    await store.close();
    console.log(`\n已应用 ${applied}/${plan.operations.length} 条操作，失败 ${failures.length} 条`);
    console.log(`  结果：${after.nodes} 节点 / ${after.edges} 边 / ${after.roots} 根`);
    console.log(`  删除 ${plan.summary.removed}，迁移 ${plan.summary.moved}，合并 ${plan.summary.merged}，截断 ${plan.summary.titled}`);
    if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
