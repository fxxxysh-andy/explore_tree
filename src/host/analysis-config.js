/**
 * 研究图解析的本地配置覆盖（浏览器设置页写入）。
 *
 * 宿主 profile 里的插件配置是加载期只读的；为了让设置页能真正选择模型路由，
 * 这里维护一份独立的本地覆盖文件（只存 provider/model 与预算，不存任何密钥）：
 *
 *   $DSH_HOME/explore-tree/analysis.json
 *
 * 解析优先级：本地覆盖 > analysis.* > llm.*（analysis 只配了一半时保留原样，
 * 由 configured=false 暴露出来，不静默猜测）。
 *
 * @module host/analysis-config
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ANALYSIS_OVERRIDE_VERSION = 1;

export const ANALYSIS_LIMITS = Object.freeze({
    maxInputChars: Object.freeze([2000, 40000]),
    maxOutputTokens: Object.freeze([256, 4000]),
    timeoutMs: Object.freeze([5000, 180000]),
    cacheTtlMs: Object.freeze([0, 3600000]),
});

function nonEmptyString(value) {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function clampInt(value, range, fallback) {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(range[1], Math.max(range[0], Math.floor(n)));
}

/** 展开 `~`、`~/`、`~\\` 前缀（与宿主 dsh-home-paths 的 expandHomePath 一致）。 */
function expandHomePath(value) {
    if (value === '~') return os.homedir();
    if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2));
    return value;
}

/**
 * 解析 DSH 用户数据根目录，优先级与宿主 dsh-home-paths 保持一致：
 * 显式 homeDir > $DSH_HOME（空字符串视为未设）> ~/.dsh。
 * 宿主 web 服务进程通常没有 DSH_HOME 环境变量，缺了这个兜底会导致设置页保存 500。
 *
 * @param {string} [homeDir] 显式路径（最高优先级）
 * @param {Record<string, string|undefined>} [env]
 * @returns {string} 绝对路径
 */
export function resolveDshHome(homeDir, env = process.env) {
    const explicit = nonEmptyString(homeDir);
    if (explicit !== undefined) return path.resolve(expandHomePath(explicit));
    const fromEnv = nonEmptyString(env?.DSH_HOME);
    if (fromEnv !== undefined) return path.resolve(expandHomePath(fromEnv));
    return path.join(os.homedir(), '.dsh');
}

/** 覆盖文件的默认路径（永远返回可写路径，不再因为缺少 DSH_HOME 返回 null）。 */
export function analysisOverridePath(homeDir, env = process.env) {
    return path.join(resolveDshHome(homeDir, env), 'explore-tree', 'analysis.json');
}

/**
 * 只保留已知字段并做范围收敛；空对象返回 null。
 * 注意：provider/model 允许单独出现，merge 时按「本地路由不完整」处理。
 * @param {unknown} raw
 */
export function sanitizeAnalysisOverride(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    const provider = nonEmptyString(raw.provider);
    const model = nonEmptyString(raw.model);
    if (provider !== undefined) out.provider = provider.slice(0, 160);
    if (model !== undefined) out.model = model.slice(0, 240);
    for (const [key, range] of Object.entries(ANALYSIS_LIMITS)) {
        if (raw[key] === undefined || raw[key] === null || raw[key] === '') continue;
        const n = clampInt(raw[key], range, undefined);
        if (n !== undefined) out[key] = n;
    }
    return Object.keys(out).length > 0 ? out : null;
}

/** 同步读取；文件不存在/损坏都回退 null，绝不让覆盖文件阻断插件。 */
export function readAnalysisOverride(filePath) {
    if (typeof filePath !== 'string' || filePath === '') return null;
    try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return sanitizeAnalysisOverride(raw);
    } catch {
        return null;
    }
}

/** 原子写入（同目录临时文件 + rename），并补 version/updatedAt。 */
export async function writeAnalysisOverride(filePath, override) {
    const clean = sanitizeAnalysisOverride(override);
    if (clean === null) throw new Error('没有可保存的配置');
    const payload = {
        version: ANALYSIS_OVERRIDE_VERSION,
        ...clean,
        updatedAt: new Date().toISOString(),
    };
    const dir = path.dirname(filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    const temp = filePath + '.' + process.pid + '.tmp';
    await fs.promises.writeFile(temp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    await fs.promises.rename(temp, filePath);
    return payload;
}

/** 删除覆盖文件；不存在视为成功。 */
export async function removeAnalysisOverride(filePath) {
    try {
        await fs.promises.unlink(filePath);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
}

/**
 * 合并插件配置与本地覆盖，返回解析器实际使用的设置和来源。
 *
 * @param {object} config normalizeConfig 的结果
 * @param {object|null} override 本地覆盖
 */
export function mergeAnalysisSettings(config, override) {
    const own = config?.analysis ?? {};
    const llm = config?.llm ?? {};
    const local = override !== null && typeof override === 'object' ? override : null;

    const localRoute = local !== null && (local.provider !== undefined || local.model !== undefined)
        ? { provider: local.provider, model: local.model, source: 'local' }
        : null;
    const ownRoute = own.provider !== undefined || own.model !== undefined
        ? { provider: own.provider, model: own.model, source: 'analysis' }
        : null;
    const inheritedRoute = llm.provider !== undefined || llm.model !== undefined
        ? { provider: llm.provider, model: llm.model, source: 'llm' }
        : null;
    const route = localRoute ?? ownRoute ?? inheritedRoute ?? { provider: undefined, model: undefined, source: 'none' };

    const provider = route.provider;
    const model = route.model;
    return {
        enabled: own.enabled !== false,
        provider,
        model,
        configured: typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '',
        source: route.source,
        maxInputChars: clampInt(local?.maxInputChars, ANALYSIS_LIMITS.maxInputChars, Number.isFinite(own.maxInputChars) ? own.maxInputChars : 12000),
        maxOutputTokens: clampInt(local?.maxOutputTokens, ANALYSIS_LIMITS.maxOutputTokens, Number.isFinite(own.maxOutputTokens) ? own.maxOutputTokens : 1600),
        timeoutMs: clampInt(local?.timeoutMs, ANALYSIS_LIMITS.timeoutMs, Number.isFinite(own.timeoutMs) ? own.timeoutMs : 60000),
        cacheTtlMs: clampInt(local?.cacheTtlMs, ANALYSIS_LIMITS.cacheTtlMs, Number.isFinite(own.cacheTtlMs) ? own.cacheTtlMs : 600000),
        inherited: {
            provider: llm.provider ?? null,
            model: llm.model ?? null,
            enabled: llm.enabled === true,
        },
        plugin: {
            provider: own.provider ?? null,
            model: own.model ?? null,
        },
        override: local,
    };
}
