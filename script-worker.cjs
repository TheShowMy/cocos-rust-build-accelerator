'use strict';
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const v8 = require('v8');

function setup(ctx, options) {
    if (options.moduleFormat !== 'system' ||
        options.bundleCommonChunk || options.modulePreservation !== 'facade' || options.hotModuleReload) return;
    const local = createRequire(ctx.original + '.js');
    const rollup = local('rollup');
    // Rollup builds the module graph and resolves imports from scratch. Source
    // bytes, URL, UUID annotation and all per-module settings enter the key below.
    const { bundles, uuidCompressMap, commonDir, ...compiler } = options;
    const inputs = bundles.map(b => [b.id, path.relative(commonDir, b.outFile)]);
    const identity = JSON.stringify([ctx.version, process.versions.node, rollup.VERSION, compiler, inputs]);
    return setupCache(local, ctx.dir, identity, false, !!options.sourceMaps, !!options.debug);
}

// Rollup 2.37 allocates Foo.ts / Foo2.ts by the completion order of resolveId.
// Only tie the results of same-named entry points. The loader still resolves
// every module, including relative imports, with its original context.
function orderEntries(input, resolve) {
    if (!Array.isArray(input) || !input.every(s => typeof s === 'string')) return;
    const stem = id => path.posix.basename(id, '.ts').toLowerCase();
    const seen = new Set(), repeated = new Set();
    for (const id of input) {
        if (!id.startsWith('file:') || !id.endsWith('.ts')) continue;
        const key = stem(id);
        if (seen.has(key)) repeated.add(key);
        seen.add(key);
    }
    if (!repeated.size) return;
    const previous = new Map();
    return function (id, importer) {
        const result = resolve.apply(this, arguments);
        if (typeof id !== 'string') return result;
        const key = stem(id);
        if (!repeated.has(key)) return result;
        const prior = previous.get(key);
        const ordered = prior ? Promise.all([prior, result]).then(values => values[1]) : result;
        // A third module can import either file before its entry resolves.
        if (importer == null) previous.set(key, ordered);
        return ordered;
    };
}

// The same source is often probed twice per import, including the bare
// path before .ts. Keep the original return type (3.5.2 is asynchronous).
// This table belongs to one loader for one script task, never to the editor.
function cacheStats(local, stats) {
    let proto;
    try { proto = local('@cocos/creator-programming-mod-lo/lib/mod-lo').ModLo.prototype; }
    catch { return; }
    const probe = proto._tryStat;
    if (typeof probe !== 'function' || !Object.getOwnPropertyDescriptor(proto, '_tryStat')?.writable) return;
    const tables = new WeakMap();
    function lookup(file) {
        if (arguments.length !== 1 || typeof file !== 'string' ||
            !/[\\/]assets[\\/]/.test(file) || !['', '.ts'].includes(path.extname(file))) {
            return probe.apply(this, arguments);
        }
        let paths = tables.get(this);
        if (!paths) tables.set(this, paths = new Map());
        if (paths.has(file)) {
            stats.probes[0]++;
            return paths.get(file);
        }
        stats.probes[1]++;
        const value = probe.apply(this, arguments);
        paths.set(file, value);
        if (value?.then) value.then(undefined, () => paths.delete(file));
        return value;
    }
    proto._tryStat = lookup;
    return () => { if (proto._tryStat === lookup) proto._tryStat = probe; };
}

function setupCache(local, dir, identity, classic, maps, debug) {
    const { StageCache } = require('./worker.cjs').native();
    const lib = local('@cocos/creator-programming-mod-lo/lib/transformer/babel/babel-transformer');
    const rollup = local('rollup');
    const babel = lib.BabelTransformer.prototype;
    const transform = babel.transform;
    const build = rollup.rollup;
    if (typeof transform !== 'function' || typeof build !== 'function' ||
        !Object.getOwnPropertyDescriptor(rollup, 'rollup')?.writable ||
        !Object.getOwnPropertyDescriptor(babel, 'transform')?.writable ||
        rollup.VERSION !== '2.37.0') throw Error('Unknown Creator script modules');
    // Keep the existing Release files intact when alternating build modes.
    if (debug) dir = path.join(dir, 'debug');
    const file = path.join(dir, maps ? 'transforms-map.bin' : 'transforms.bin');
    fs.mkdirSync(dir, { recursive:true });
    const cache = new StageCache(file, identity);
    const stats = { probes:[0,0], modules: [0,0], common:[0,0], named: [0,0], terser: [0,0] };
    const pool = require('./babel.cjs').pool(local, maps);
    let loading;
    const releaseStats = cacheStats(local, stats);
    // Source maps include undefined fields. Preserve the actual compiler result,
    // scoped to this editor and Node version, in a separate cache.
    const lookup = key => {
        const hit = cache.get(key);
        if (hit == null) return;
        return maps ? v8.deserialize(Buffer.from(hit, 'base64')) : { code:hit, map:null };
    };
    const remember = (key, value) => {
        if (value && typeof value.code === 'string') cache.put(key, maps ? v8.serialize(value).toString('base64') : value.code);
        return value;
    };
    // The Creator loader still resolves dependencies, sets UUIDs and generates virtual modules.
    function wrap(transform, common) {
        return function(url, source, map, opts, disabled) {
            const mod = transform.apply(this, arguments);
            // Dynamic imports can be expanded from the filesystem by Creator.
            if (url.protocol !== 'file:' || !url.pathname.endsWith(common ? '.js' : '.ts') || map || typeof source !== 'string' ||
                /\bimport\s*(?:\(|\/[*/])/.test(source)) return mod;
            const compiler = this;
            const params = [common ? 'js' : 'ts', url.href, opts, disabled, this._targets, this._assumptions, this._loose,
                this._allowDeclareFields, this._cr, this._internalTransform, this._useDefineForClassFields,
                !!this._babelPluginImportHelper, !!this._dynamicImportVarsOptions];
            const key = cache.key(JSON.stringify(params), source);
            const hit = lookup(key);
            (common ? stats.common : stats.modules)[hit == null ? 1 : 0]++;
            if (classic) return mod.then(value => {
                const compile = value.module;

                value.module = hit != null ? async () => hit :
                    async function (...args) {
                        if (!common && !disabled && !args.length && stats.modules[1] > 96) {
                            const code = await pool.run(compiler,url,source,opts);
                            if (maps && typeof code?.code === 'string') return remember(key, code);
                            if (!maps && typeof code === 'string') return remember(key, { code, map:null });
                        }
                        return remember(key, await compile.apply(this, args));
                    };
                return value;
            });
            const compile = mod.module;

            mod.module = hit != null ? () => hit :
                function (...args) {
                    if (!common && loading?.id === url.href && !loading.work && !disabled && !args.length && stats.modules[1] > 96) {
                        // The synchronous 3.8.8 loader passes this field straight
                        // to its async Rollup hook. Only that hook sees the promise.
                        const work = pool.run(compiler,url,source,opts).then(code => {
                            if (maps) return typeof code?.code === 'string' ? code : compile.apply(this,args);
                            if (typeof code !== 'string') return compile.apply(this,args);
                            return { code, map:null };
                        });
                        loading.key = key;
                        loading.work = work;
                        return { code:work, map:null };
                    }
                    return remember(key, compile.apply(this, args));
                };
            return mod;
        };
    }
    babel.transform = wrap(transform, false);
    const common = babel.transformCommonJs;
    const wrapCommon = typeof common === 'function' && Object.getOwnPropertyDescriptor(babel, 'transformCommonJs')?.writable;
    if (wrapCommon) babel.transformCommonJs = wrap(common, true);
    const patched = new Map();
    rollup.rollup = function (input) {
        if (classic && !input.plugins?.some(p => p?.name === 'rollup-plugin-mod-lo')) {
            return build.apply(this, arguments);
        }
        for (const plugin of input.plugins || []) {
            if (!plugin || patched.has(plugin)) continue;
            if (!classic && plugin.name === 'rollup-plugin-mod-lo' && typeof plugin.load === 'function') {
                const load = plugin.load;
                patched.set(plugin, ['load', load]);
                plugin.load = function (id) {
                    const scope = { id };
                    const previous = loading;
                    loading = scope;
                    let result;
                    try { result = load.apply(this,arguments); }
                    finally { loading = previous; }
                    if (!scope.work) return result;
                    return Promise.all([result,scope.work]).then(([row,source]) => {
                        if (row?.code !== scope.work) return load.apply(this, arguments);
                        return remember(scope.key, { ...row, ...source });
                    });
                };
                continue;
            }
            if (classic && plugin.name === 'rollup-plugin-mod-lo' && typeof plugin.resolveId === 'function') {
                const ordered = orderEntries(input.input, plugin.resolveId);
                if (ordered) {
                    patched.set(plugin, ['resolveId', plugin.resolveId]);
                    plugin.resolveId = ordered;
                }
                continue;
            }
            if (!['named-chunk','terser'].includes(plugin.name) || typeof plugin.renderChunk !== 'function') continue;
            const render = plugin.renderChunk;
            const name = plugin.name === 'named-chunk' ? 'named' : 'terser';
            const next = input.plugins.indexOf(plugin) + 1;
            const following = input.plugins[next];
            const parallel = name === 'named' && (following?.name === 'terser' ||
                (maps && following?.name === 'sourcemaps' && !following.renderChunk && input.plugins[next+1]?.name === 'terser'));
            patched.set(plugin, ['renderChunk', render]);
            plugin.renderChunk = async function (code, chunk, output) {
                if (!!output.sourcemap !== maps || output.format !== 'system') return render.apply(this, arguments);
                if (name === 'terser') pool.close();
                const key = cache.key(JSON.stringify([name, chunk.fileName, output.format]), code);
                const hit = lookup(key);
                stats[name][hit == null ? 1 : 0]++;
                if (hit != null) return hit;
                if (parallel && stats.named[1] > 96 && /^_virtual\/[\w.&=@+$-]+$/.test(chunk.fileName) &&
                    code.startsWith('System.register([')) {
                    const named = await pool.named(code, 'chunks:///' + chunk.fileName);
                    if (maps && typeof named?.code === 'string') return remember(key, named);
                    if (!maps && typeof named === 'string') return remember(key, { code:named, map:null });
                }
                return remember(key, await render.apply(this, arguments));
            };
        }
        return build.apply(this, arguments).finally(() => {
            if (!input.plugins?.some(p=>p?.name === 'named-chunk')) return pool.close();
        });
    };
    return {
        restore() {
            releaseStats?.();
            pool.close();
            babel.transform = transform;
            if (wrapCommon) babel.transformCommonJs = common;
            rollup.rollup = build;
            for (const [plugin, [key, original]] of patched) plugin[key] = original;
        },
        commit() {
            cache.commit();
            const ratio = pair => pair[0] + '/' + (pair[0] + pair[1]);
            return 'TS 命中 ' + ratio(stats.modules) + '，命名 ' + ratio(stats.named) + '，压缩 ' + ratio(stats.terser) +
                (pool.count ? '，并行转换 ' + pool.count : '') + '，路径命中 ' + ratio(stats.probes) + '，并行命名 ' + pool.names +
                '，CommonJS 命中 ' + ratio(stats.common);
        }
    };
}

// Scope this to the Creator script task. Its runtime bundles emit a single
// chunk each, and the project compiler can otherwise start a worker per core.
function limitTerser(isProject) {
    const undo = [];
    const limit = Math.min(6, require('os').cpus().length || 1);
    for (const m of Object.values(require.cache)) {
        if (!/[\\/]rollup-plugin-terser[\\/](?:index|rollup-plugin-terser)\.js$/.test(m.filename)) continue;
        const make = m.exports?.terser;
        if (typeof make !== 'function' || !Object.getOwnPropertyDescriptor(m.exports,'terser')?.writable) continue;
        function bounded(options) {
            if (arguments.length > 1 || options?.numWorkers != null) return make.apply(this, arguments);
            return make.call(this, { ...options, numWorkers:isProject() ? limit : 1 });
        }
        m.exports.terser = bounded;
        undo.push(() => { if (m.exports.terser === bounded) m.exports.terser = make; });
    }
    return () => { while (undo.length) undo.pop()(); };
}

exports.installClassic = function ({ log, replace, pending, temporary, active }, script, platform, task) {
    const original = script?.exports?.buildProjectScriptsX;
    if (typeof original !== 'function') return log('未识别项目脚本接口，保留原编译');
    const run = task?.handle;
    let project = false;
    if (typeof run === 'function') pending.push(replace(task, 'handle', async function () {
        const release = temporary(limitTerser(() => project));
        try { return await run.apply(this, arguments); }
        finally { release(); }
    }));
    pending.push(replace(script.exports, 'buildProjectScriptsX', async function (options, result) {
        const start = Date.now();
        let cache;
        try {
            const stat = require('original-fs').statSync(path.join(process.resourcesPath, 'app.asar'));
            const dir = path.join(Editor.Project.path, 'temp', require('./package.json').name, platform);
            // The output directory is a task setting, not part of the bundle layout.
            const root = result.paths?.dir;
            const prefix = root && root + path.sep;
            const inputs = result.bundles.map(b => [b.name,
                prefix && b.scriptDest?.startsWith(prefix) ? b.scriptDest.slice(prefix.length) : b.scriptDest]);
            const scope = JSON.stringify([Editor.App.version, process.versions.node, stat.size, stat.mtimeMs,
                platform, options.md5Cache, result.compileOptions, inputs, arguments[3], arguments[4]]);
            cache = setupCache(createRequire(script.filename), dir, scope, true, !!options.sourceMaps, !!options.debug);
        } catch (e) {
            log('脚本缓存不可用，保留原编译。' + e.message);
            return original.apply(this, arguments);
        }
        project = true;
        const release = temporary(() => { project = false; cache.restore(); });
        try {
            const output = await original.apply(this, arguments);
            active();
            try { log('项目脚本 ' + (Date.now()-start) + ' ms，' + cache.commit()); }
            catch (e) { log('缓存未写入。' + e.message); }
            return output;
        } finally {
            release();
        }
    }));
};

exports.buildScriptCommand = async function (...args) {
    const ctx = args.pop();
    const cli = require(ctx.original);
    const release = limitTerser(() => true);
    let cache;
    let summary = '使用原脚本编译';
    try { cache = setup(ctx, args[0]); }
    catch (e) { summary += '，缓存不可用。' + e.message; }
    try {
        const result = await cli.buildScriptCommand(...args);
        if (result?.scriptPackages && cache) {
            try { summary = cache.commit(); }
            catch (e) { summary = '缓存未写入。' + e.message; }
        }
        return { result, summary };
    } finally {
        release();
        cache?.restore();
    }
};
