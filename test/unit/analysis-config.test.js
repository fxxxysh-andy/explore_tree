import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    ANALYSIS_LIMITS,
    analysisOverridePath,
    mergeAnalysisSettings,
    resolveDshHome,
    readAnalysisOverride,
    removeAnalysisOverride,
    sanitizeAnalysisOverride,
    writeAnalysisOverride,
} from '../../src/host/analysis-config.js';

function makeHome() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'explore-tree-analysis-config-'));
}

test('sanitizeAnalysisOverride：收敛字段、截断字符串、忽略空值', () => {
    assert.equal(sanitizeAnalysisOverride(null), null);
    assert.equal(sanitizeAnalysisOverride({}), null);
    assert.equal(sanitizeAnalysisOverride({ provider: '   ', model: '' }), null);
    const clean = sanitizeAnalysisOverride({
        provider: '  deepseek  ',
        model: 'x'.repeat(260),
        maxInputChars: 999999,
        maxOutputTokens: 1,
        timeoutMs: '15000',
        cacheTtlMs: -5,
        secret: 'drop-me',
        enabled: false,
    });
    assert.equal(clean.provider, 'deepseek');
    assert.equal(clean.model.length, 240);
    assert.equal(clean.maxInputChars, ANALYSIS_LIMITS.maxInputChars[1]);
    assert.equal(clean.maxOutputTokens, ANALYSIS_LIMITS.maxOutputTokens[0]);
    assert.equal(clean.timeoutMs, 15000);
    assert.equal(clean.cacheTtlMs, 0);
    assert.equal(clean.secret, undefined);
    assert.equal(clean.enabled, undefined);
});

test('mergeAnalysisSettings：本地覆盖 > analysis > llm，并保留来源', () => {
    const config = {
        analysis: { enabled: true, provider: 'analysis-p', model: 'analysis-m', maxInputChars: 9000 },
        llm: { provider: 'llm-p', model: 'llm-m' },
    };
    const local = mergeAnalysisSettings(config, { provider: 'local-p', model: 'local-m', timeoutMs: 30000 });
    assert.equal(local.source, 'local');
    assert.equal(local.provider, 'local-p');
    assert.equal(local.model, 'local-m');
    assert.equal(local.configured, true);
    assert.equal(local.maxInputChars, 9000);
    assert.equal(local.timeoutMs, 30000);

    const own = mergeAnalysisSettings(config, null);
    assert.equal(own.source, 'analysis');
    assert.equal(own.provider, 'analysis-p');
    assert.equal(own.maxInputChars, 9000);

    const inherited = mergeAnalysisSettings({ analysis: {}, llm: { provider: 'llm-p', model: 'llm-m' } }, null);
    assert.equal(inherited.source, 'llm');
    assert.equal(inherited.provider, 'llm-p');
    assert.equal(inherited.configured, true);

    const none = mergeAnalysisSettings({ analysis: {}, llm: {} }, null);
    assert.equal(none.source, 'none');
    assert.equal(none.configured, false);
    assert.equal(none.maxInputChars, 12000);
});

test('mergeAnalysisSettings：本地路由不完整时不静默回退', () => {
    const config = { analysis: { provider: 'analysis-p', model: 'analysis-m' }, llm: {} };
    const merged = mergeAnalysisSettings(config, { provider: 'local-p' });
    assert.equal(merged.source, 'local');
    assert.equal(merged.provider, 'local-p');
    assert.equal(merged.model, undefined);
    assert.equal(merged.configured, false);
});

test('默认 home：显式 > $DSH_HOME > ~/.dsh，缺少环境变量时不再返回 null', () => {
    assert.equal(resolveDshHome('/tmp/explicit', { DSH_HOME: '/tmp/env' }), path.resolve('/tmp/explicit'));
    assert.equal(resolveDshHome('', { DSH_HOME: '/tmp/env' }), path.resolve('/tmp/env'));
    assert.equal(resolveDshHome(undefined, { DSH_HOME: '  ' }), path.join(os.homedir(), '.dsh'));
    assert.equal(resolveDshHome(undefined, {}), path.join(os.homedir(), '.dsh'));
    assert.equal(resolveDshHome('~', {}), path.resolve(os.homedir()));
    assert.equal(resolveDshHome('~/custom-home', {}), path.resolve(os.homedir(), 'custom-home'));
    assert.equal(resolveDshHome(undefined, { DSH_HOME: '~/env-home' }), path.resolve(os.homedir(), 'env-home'));

    const fallback = analysisOverridePath(undefined, {});
    assert.equal(fallback, path.join(os.homedir(), '.dsh', 'explore-tree', 'analysis.json'));
    assert.equal(path.isAbsolute(fallback), true);
    assert.equal(analysisOverridePath(undefined, { DSH_HOME: '/tmp/env' }), path.join(path.resolve('/tmp/env'), 'explore-tree', 'analysis.json'));
});

test('没有 DSH_HOME 时也能保存/读取/删除覆盖文件', async () => {
    const home = makeHome();
    const file = analysisOverridePath(undefined, { DSH_HOME: home });
    assert.equal(fs.existsSync(path.dirname(file)), false);
    await writeAnalysisOverride(file, { provider: 'deepseek-official', model: 'deepseek-flash' });
    assert.deepEqual(readAnalysisOverride(file), { provider: 'deepseek-official', model: 'deepseek-flash' });
    await removeAnalysisOverride(file);
    assert.equal(fs.existsSync(file), false);
    fs.rmSync(home, { recursive: true, force: true });
});

test('覆盖文件：写入、读取、删除与损坏回退', async () => {
    const home = makeHome();
    const file = analysisOverridePath(home);
    assert.equal(file, path.join(home, 'explore-tree', 'analysis.json'));
    assert.equal(readAnalysisOverride(file), null);

    await writeAnalysisOverride(file, { provider: 'p', model: 'm', maxInputChars: 20000 });
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.version, 1);
    assert.equal(typeof raw.updatedAt, 'string');
    assert.deepEqual(readAnalysisOverride(file), { provider: 'p', model: 'm', maxInputChars: 20000 });

    fs.writeFileSync(file, '{broken', 'utf8');
    assert.equal(readAnalysisOverride(file), null);

    await removeAnalysisOverride(file);
    assert.equal(fs.existsSync(file), false);
    await removeAnalysisOverride(file);
    fs.rmSync(home, { recursive: true, force: true });
});
