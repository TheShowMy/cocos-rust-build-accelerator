'use strict';
const path = require('path');
const { createHash, randomBytes } = require('crypto');
const { call, readAll, stageVersioned } = require('./worker.cjs');
const relative = f => path.relative(Editor.Project.path, f).split(path.sep).join('/');

function output(options) {
    const parent = /^project:\/\/build(?:\/([\w-]{1,80}))?\/?$/.exec(options.buildPath);
    const name = options.outputName || '';
    if (!parent || !/^[\w-]{1,80}$/.test(name)) return;
    return parent[1] ? parent[1] + '/' + name : name;
}
exports.output = output;

function preload(ctx, io, task, earlier, options) {
    const lib = ctx.find('buildAssetLibrary');
    const run = task?.handle;
    if (!lib || typeof run !== 'function') return;
    const { pending, replace, log, active } = ctx;
    let reading, warming;
    // getMeta caches results in this run's asset library. Queue bounded requests
    // alongside script loading, and let the normal texture task retry any miss.
    async function warm(ids) {
        const start = Date.now();
        for (let i=0; i<ids.length; i+=192) {
            active();
            await Promise.allSettled(ids.slice(i, i+192).map(id => lib.getMeta(id)));
        }
        log('纹理元数据预读 ' + (Date.now()-start) + ' ms，命中 ' + ids.filter(id=>lib.meta[id]).length + '/' + ids.length);
    }
    function begin() {
        const started = Date.now();
        const reads = new Set(), ids = [];
        const textures = options.compressTexture && !options.skipCompressTexture && lib.meta && typeof lib.getMeta === 'function';
        for (const a of Object.values(lib.asset)) {
            if (textures && (a?.importer === 'image' || a?.importer === 'auto-atlas') && a.uuid && !lib.meta[a.uuid]) ids.push(a.uuid);
            const f = a?.library?.['.json'];
            if (!f) continue;
            const name = relative(f);
            if (name.startsWith('library/')) reads.add(name);
        }
        if (ids.length) warming = ctx.write(warm(ids).catch(e => log('纹理元数据保留原查询。' + e.message)));
        if (reads.size) reading = readAll(reads).then(
            values => ({ values, total:reads.size, ms:Date.now()-started }),
            error => log('资源使用原读取。' + error.message));
    }
    const prepare = earlier?.handle;
    if (typeof prepare === 'function') pending.push(replace(earlier, 'handle', function () {
        if (lib.asset) begin();
        return prepare.apply(this, arguments);
    }));
    pending.push(replace(task, 'handle', async function () {
        if (!reading) begin();
        const wait = Date.now();
        const result = await reading;
        await warming;
        reading = warming = undefined;
        active();
        if (!result) return run.apply(this, arguments);
        const { values, total, ms } = result;
        ctx.library = values;
        const prefix = path.join(Editor.Project.path, 'library') + path.sep;
        const original = io.readJSON;
        let hits = 0;
        pending.push(() => {
            log('资源读取命中 ' + hits);
            values.clear();
        });
        pending.push(replace(io, 'readJSON', function (file) {
            if (arguments.length === 1 && typeof file === 'string' && file.startsWith(prefix)) {
                const text = values.get('library/' + file.slice(prefix.length).split(path.sep).join('/'));
                if (text) {
                    try {
                        const data = JSON.parse(text.replace(/^\uFEFF/, ''));
                        hits++;
                        return Promise.resolve(data);
                    } catch { /* let the original reader report the error */ }
                }
            }
            return original.apply(this, arguments);
        }));
        log('资源预读 ' + ms + ' ms，读取 ' + values.size + '/' + total + '，等待 ' + (Date.now()-wait) + ' ms');
        return run.apply(this, arguments);
    }));
}

// 3.5.2 removes release.json immediately before saving the same bytes again.
// Delay just that remove until its paired write. Never use a digest to skip
// serialization or to decide which assets enter the build.
async function releaseDigests(ctx, io) {
    const lib = ctx.find('buildAssetLibrary');
    if (!lib?.getAssetTempDirByUuid || typeof io.remove !== 'function' ||
        !Object.getOwnPropertyDescriptor(io, 'remove')?.writable ||
        !Object.getOwnPropertyDescriptor(io, 'outputJSON')?.writable) return;
    const files = [];
    for (const a of Object.values(lib.asset)) {
        if (!a.dirty || a.isDirectory || !a.uuid) continue;
        const dir = lib.getAssetTempDirByUuid(a.uuid);
        if (dir && path.basename(dir) === 'build1.0.1') files.push(path.join(dir, 'release.json'));
    }
    if (!files.length) return;
    const old = await call('digests', files.map(relative));
    const known = new Map();
    for (let i = 0; i < files.length; i++) if (old[i]) known.set(files[i], old[i]);
    return known;
}

function reuseRelease(ctx, io, known) {
    if (!known?.size) return;
    const remove = io.remove, save = io.outputJSON;
    const waiting = new Set();
    let kept = 0, cleanup;
    const restore = [];
    const release = ctx.temporary(() => {
        while (restore.length) restore.pop()();
        if (waiting.size) cleanup = ctx.write(Promise.all([...waiting].map(f => remove.call(io, f))));
    });
    restore.push(ctx.replace(io, 'remove', function (file) {
        if (arguments.length === 1 && known.has(file)) {
            waiting.add(file);
            return Promise.resolve();
        }
        return remove.apply(this, arguments);
    }));
    restore.push(ctx.replace(io, 'outputJSON', async function (file, value, opts) {
        if (waiting.has(file)) {
            const same = arguments.length === 3 && opts?.spaces === 4 && Object.keys(opts).length === 1 &&
                createHash('sha256').update(JSON.stringify(value, null, 4) + '\n').digest('hex') === known.get(file);
            waiting.delete(file);
            known.delete(file);
            if (same) { kept++; return; }
            await remove.call(io, file);
        }
        return save.apply(this, arguments);
    }));
    return async () => {
        release();
        await cleanup;
        ctx.log('跳过相同的序列化缓存写入 ' + kept);
    };
}

function batch(ctx, io, task, kind) {
    const run = task?.handle;
    if (typeof run !== 'function') return;
    const { active, write, temporary, replace, pending, log } = ctx;
    pending.push(replace(task, 'handle', async function (options, result) {
        const name = output(options);
        if (!name || result.paths?.dir !== path.join(Editor.Project.path, 'build', name)) {
            return run.apply(this, arguments);
        }
        const start = Date.now();
        const prefix = 'build/' + name + '/';
        const json = [], copies = [];
        let finish;
        if (!options.debug) {
            if (!ctx.digests) ctx.digests = releaseDigests(ctx, io).catch(e => log('使用原序列化缓存写入。' + e.message));
            if (kind === 'outputJSON') {
                const known = await ctx.digests;
                ctx.digests = undefined;
                active();
                finish = reuseRelease(ctx, io, known);
            }
        }
        const original = io[kind];
        const release = temporary(replace(io, kind, function (a, b) {
            const file = kind === 'copy' ? b : a;
            if (arguments.length === 2 && typeof file === 'string') {
                const dest = relative(file);
                if (dest.startsWith(prefix)) {
                    const tail = dest.slice(prefix.length);
                    if (kind === 'outputJSON' && /^(assets|subpackages|remote)\/[\w-]+\/import\/[\da-f]{2}\/[\da-f@-]+\.json$/.test(tail)) {
                        json.push([dest, JSON.stringify(b) + '\n']);
                        return Promise.resolve();
                    }
                    if (kind === 'copy' && typeof a === 'string' && /^(assets|subpackages|remote)\/[\w-]+\/native\/[\da-f]{2}\/[\da-f@-]+\.\w+$/.test(tail)) {
                        const source = relative(a);
                        if (source.startsWith('library/')) {
                            copies.push([source, dest]);
                            return Promise.resolve();
                        }
                    }
                }
            }
            return original.apply(this, arguments);
        }));
        let value;
        try { value = await run.apply(this, arguments); }
        finally { release(); await finish?.(); }
        active();
        if (json.length || copies.length) {
            const r = await write(call('classic', { json, copies }, name));
            active();
            if (r.json !== json.length || r.copied !== copies.length) throw Error('Incomplete resource output');
            log((json.length ? 'JSON 输出 ' : '原始资源输出 ') + (Date.now()-start) + ' ms，文件 ' + (json.length+copies.length));
        }
        return value;
    }));
}

function clean(ctx, io, options) {
    const clear = io.emptyDirSync, name = output(options);
    if (typeof clear !== 'function' || !name) return;
    const target = path.join(Editor.Project.path, 'build', name);
    const release = ctx.temporary(ctx.replace(io, 'emptyDirSync', function (dir) {
        if (arguments.length === 1 && dir === target && name === output(options)) {
            release();
            const t = Date.now();
            const id = randomBytes(16).toString('hex');
            try {
                const count = stageVersioned(name, id);
                if (count) {
                    ctx.log('移出上轮资源 ' + (Date.now()-t) + ' ms，文件 ' + count);
                    ctx.write(call('sweep', id).then(n => ctx.log('并行清理上轮资源 ' + (Date.now()-t) + ' ms，文件 ' + n),
                        () => ctx.log('未清理完的临时文件保留在 temp/rust-clean-' + id)));
                }
            } catch (e) { ctx.log('使用原目录清理，检查 temp/rust-clean-' + id + '。' + e.message); }
        }
        return clear.apply(this, arguments);
    }));
}

exports.install = function (ctx, modules, file, options) {
    const helpers = new Set(modules.flatMap(m => m.children).map(m => m.exports).filter(e => e?.readJSON && e?.outputJSON && e?.copy));
    if (helpers.size !== 1) return ctx.log('未识别文件接口，使用原资源处理');
    const [io] = helpers;
    if (!options.debug) clean(ctx, io, options);
    preload(ctx, io, file(/[\\/]data-task[\\/]asset\./)?.exports, file(/[\\/]data-task[\\/]load-script\./)?.exports, options);
    batch(ctx, io, file(/[\\/]build-task[\\/]assets[\\/]index\./)?.exports, 'copy');
    batch(ctx, io, file(/[\\/]build-task[\\/]json\./)?.exports, 'outputJSON');
};
