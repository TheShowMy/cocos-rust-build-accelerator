'use strict';

// Creator 3.5.2 runs the project compiler and the atlas tasks in the builder process.
const path = require('path');
const frames = require('./frames.cjs');
const { call } = require('./worker.cjs');
const io = require('./classic-io.cjs');

// 3.5.2 can report asset-db ready while dependent Spine files are still being
// reimported. Check before Builder takes its one snapshot of the asset list.
exports.waitForSpine = async function ({active, log}) {
    const fs = require('fs');
    const start = Date.now(), seen = new Set();
    function available(file) {
        try {
            const stat = fs.statSync(file);
            return stat.isFile() && stat.size > 0;
        } catch (e) {
            if (e.code === 'ENOENT') return false;
            throw e;
        }
    }
    let waiting = false, confirm = false;
    for (;;) {
        active();
        const rows = await Editor.Message.request('asset-db','query-assets',{
            importer:'spine-data', pattern:'db://assets/**/*',
        });
        active();
        for (const row of rows) seen.add(row.uuid);
        const missing = rows.find(row => !row.imported || row.invalid || !row.library?.['.json'] ||
            (row.url.endsWith('.skel') && !row.library['.bin']) ||
            !Object.values(row.library).every(available));
        const ready = !missing && rows.length === seen.size;
        if (ready && (!waiting || confirm)) {
            if (seen.size) log('Spine 导入已确认 ' + seen.size + '，耗时 ' + (Date.now()-start) + ' ms');
            return;
        }
        if (Date.now()-start >= 60000) throw Error('Spine 导入未完成，已停止构建。' + (missing?.url || '资源列表有变化'));
        if (!waiting) log('等待 Spine 导入完成');
        waiting = true;
        confirm = ready;
        await new Promise(resolve => setTimeout(resolve, 250));
    }
};

function request(pattern) {
    return { name:'builder', method:'queryAssetsByOptions', args:[{ pattern, importer:'sprite-frame', deep:true }] };
}

async function plan(pacs, lib, native) {
    const dirs = pacs.map(p => p.url.slice(0, p.url.lastIndexOf('/') + 1));
    if (dirs.some(d => !/^db:\/\/assets\/(?:[\w.-]+\/)*$/.test(d))) throw Error('图集路径包含特殊字符');
    const owners = new Set(dirs);
    const assets = Object.values(lib.asset);
    for (const a of assets) {
        if (a.importer !== 'auto-atlas') continue;
        let parent = path.posix.dirname(a.url);
        while (parent !== 'db://assets' && parent.startsWith('db://assets/')) {
            parent = path.posix.dirname(parent);
            if (owners.has(parent + '/')) throw Error('包含嵌套图集');
        }
    }
    // Match Creator's live query, including its mtime and userData. The engine
    // still owns packable/filterUnused and the final ordering of sprite frames.
    const all = await Editor.Message.request('asset-db', 'execute-script', request('db://assets/**/*'));
    const ids = new Set(all.map(a => a.uuid));
    if (ids.size !== all.length || assets.some(a => a.importer === 'sprite-frame' &&
        a.url.startsWith('db://assets/') && !ids.has(a.uuid))) throw Error('图集资源库不完整');
    const result = JSON.parse(native.planAtlas(JSON.stringify({
        pacs:pacs.map(p => [p.url, false]), frames:all.map(a => [a.uuid, a.url, true]),
    })));
    const groups = new Map(), nested = new Set(), paths = new Set(), expected = new Map();
    for (let i = 0; i < dirs.length; i++) {
        const items = result[i].map(index => all[index]);
        groups.set(dirs[i] + '**/*', items);
        expected.set(pacs[i].uuid, items.filter(a => a.userData?.packable));
        nested.add(dirs[i] + '+(**)/*.pac');
        for (const index of result[i]) {
            const frame = lib.asset[all[index].uuid];
            const image = frame?.fatherInfo;
            for (const a of [frame, image, ...Object.values(image?.subAssets || {})]) {
                const file = a?.library?.['.json'];
                if (!file) continue;
                const relative = path.relative(Editor.Project.path, file).split(path.sep).join('/');
                if (relative.startsWith('library/')) paths.add(relative);
            }
        }
    }
    return { groups, nested, paths, expected };
}

// Each packer works on consecutive independent PACs. Preserve their result
// order and drain the other packers even when one of them fails.
async function packGroups(ctx, pack, owner, args) {
    const { pacInfos, spriteFrames, assetsUuids, unpackedUuids } = owner;
    const limit = Math.min(4, require('os').cpus().length);
    if (limit < 2 || !Array.isArray(pacInfos) || pacInfos.length < limit ||
        args.length !== 1 || !Array.isArray(args[0]) || !Array.isArray(spriteFrames) ||
        !Array.isArray(assetsUuids) || !Array.isArray(unpackedUuids) || unpackedUuids.length ||
        Object.keys(owner).some(k => !['pacInfos','assetsUuids','spriteFrames','unpackedUuids'].includes(k))) {
        return pack.apply(owner, args);
    }
    const seen = new Set();
    const groups = [];
    const size = Math.ceil((pacInfos.length + spriteFrames.length) / limit);
    for (const info of pacInfos) {
        if (!Array.isArray(info.spriteFrames)) return pack.apply(owner, args);
        const index = Math.floor(seen.size / size);
        if (!groups[index]) groups[index] = [];
        groups[index].push(info);
        for (const uuid of [info.asset?.uuid, ...info.spriteFrames.map(f => f?._uuid)]) {
            if (!uuid || seen.has(uuid)) return pack.apply(owner, args);
            seen.add(uuid);
        }
    }
    if (seen.size !== pacInfos.length + spriteFrames.length) return pack.apply(owner, args);
    const results = await Promise.allSettled(groups.filter(Boolean).map(async batch => {
        const state = Object.assign(Object.create(Object.getPrototypeOf(owner)), {
            pacInfos:batch.slice(), spriteFrames:batch.flatMap(p=>p.spriteFrames), assetsUuids:assetsUuids.slice(), unpackedUuids:[],
        });
        const rows = await pack.call(state, args[0].slice());
        if (rows.length !== batch.length || rows.some((row,i)=>row.pacInfo !== batch[i])) throw Error('Unexpected PAC result order');
        return { rows, unpacked:state.unpackedUuids };
    }));
    const failed = results.find(r=>r.status === 'rejected');
    if (failed) throw failed.reason;
    ctx.active();
    for (const result of results) unpackedUuids.push(...result.value.unpacked);
    ctx.log('图集并行 ' + results.length + '，独立图集 ' + pacInfos.length);
    return results.flatMap(r=>r.value.rows);
}

// Use only the previous order of the same UUIDs. Creator must still check its
// own cache key, pack settings and all file changes, including edited images.
function orderMetadata(p) {
    const assets = p.spriteAssets;
    const id = p.asset.uuid;
    if (typeof id === 'string' && /^[\da-f-]{36}$/i.test(id) && assets.length > 1) {
        const fs = require('fs');
        const file = path.join(Editor.Project.path, 'temp/builder/TexturePacker1.0.1/build', id, 'pac-info.json');
        try {
            const stat = fs.lstatSync(file, {throwIfNoEntry:false});
            if (stat?.isFile() && stat.size <= 1024*1024 && fs.realpathSync(file) === file) {
                const info = JSON.parse(fs.readFileSync(file, 'utf8'));
                const keys = Object.keys(info.cacheFiles);
                if (keys.length === assets.length+1 && keys.shift() === id) {
                    const live = new Map(assets.map(a => [a.uuid, a]));
                    if (live.size === keys.length && keys.every(uuid => live.has(uuid))) {
                        for (let i = 0; i < keys.length; i++) assets[i] = live.get(keys[i]);
                        return true;
                    }
                }
            }
        } catch { /* No usable order. Creator will check the fresh order below. */ }
    }
    assets.sort((a,b) => a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0);
    return false;
}

function installAtlas(ctx, pack) {
    const verified = new WeakSet();
    const { find, pending, replace, log, active, temporary, native } = ctx;
    const lib = find('buildAssetLibrary');
    const init = pack?.init;
    if (!lib || typeof init !== 'function' || typeof native.planAtlas !== 'function') {
        return log('未识别图集接口，保留原查询');
    }
    pending.push(replace(pack, 'init', async function (pacs) {
        verified.delete(this);
        if (!pacs?.length) return init.apply(this, arguments);
        const start = Date.now();
        let data;
        try { data = await plan(pacs, lib, native); }
        catch (e) {
            active();
            log('图集目录回退到原查询。' + e.message);
            return init.apply(this, arguments);
        }
        active();
        const { groups, nested, paths, expected } = data;
        const restore = [];
        const release = temporary(() => { while (restore.length) restore.pop()(); });
        let queries = 0;
        try {
            try { restore.push(await frames.preload(paths, log, active, Date.now(), ctx.library)); }
            catch (e) { log('图集使用原读取。' + e.message); }
            active();
            const original = Editor.Message.request;
            restore.push(replace(Editor.Message, 'request', function (channel, name, payload) {
                if (channel === 'asset-db' && arguments.length === 3) {
                    if (name === 'execute-script' && payload?.name === 'builder' && payload.method === 'queryAssetsByOptions') {
                        const opts = payload.args?.[0];
                        if (opts?.importer === 'sprite-frame' && opts.deep && Object.keys(opts).length === 3 && groups.has(opts.pattern)) {
                            queries++;
                            return Promise.resolve(groups.get(opts.pattern).slice());
                        }
                    }
                    if (name === 'query-assets' && nested.has(payload?.pattern) && Object.keys(payload).length === 1) {
                        return Promise.resolve([]);
                    }
                }
                return original.apply(this, arguments);
            }));
            const result = await init.apply(this, arguments);
            active();
            const actual = this.pacInfos.map(p => ({
                uuid:p.asset.uuid, spriteFrameInfos:p.spriteFrames.map(f => ({ uuid:f._uuid })),
            }));
            frames.check(expected, actual);
            verified.add(this);
            let count = 0, reused = 0;
            for (const p of this.pacInfos) {
                // 3.5.2 includes asynchronous load order in its atlas cache key.
                // Stabilize only the metadata list. Creator sorts the frames itself.
                if (orderMetadata(p)) reused++;
                count += p.spriteFrames.length;
            }
            log('图集初始化 ' + (Date.now()-start) + ' ms，目录命中 ' + queries + '/' + pacs.length + '，帧 ' + count + '，复用顺序 ' + reused);
            return result;
        } finally {
            release();
        }
    }));
    const packAll = pack.pack;
    if (typeof packAll !== 'function') return;
    pending.push(replace(pack, 'pack', async function () {
        const start = Date.now();
        const original = Editor.Message.request;
        const v8 = require('v8');
        let bundles, count = 0;
        // The asset database is fixed during this pack task. Each PAC asks the
        // same question and must receive its own independent copy of the answer.
        const release = temporary(replace(Editor.Message, 'request', function (channel, name, opts) {
            if (channel === 'asset-db' && name === 'query-assets' && arguments.length === 3 &&
                opts?.isBundle === true && Object.keys(opts).length === 1) {
                count++;
                if (!bundles) bundles = original.apply(this, arguments).then(v => v8.serialize(v));
                return bundles.then(bytes => v8.deserialize(bytes));
            }
            return original.apply(this, arguments);
        }));
        try {
            const rows = verified.has(this) ?
                await ctx.write(packGroups(ctx, packAll, this, arguments)) : await packAll.apply(this, arguments);
            active();
            if (Array.isArray(rows)) {
                const dirty = rows.filter(r => r.dirty).length;
                log('合图 ' + (Date.now()-start) + ' ms，重打 ' + dirty + '/' + rows.length +
                    '，复用分包查询 ' + Math.max(0, count-1));
            }
            return rows;
        } finally {
            release();
        }
    }));
}

function installSuffix(ctx, task) {
    const original = task?.handle;
    if (typeof original !== 'function') return;
    const { log, active, write, replace, temporary, pending } = ctx;
    pending.push(replace(task, 'handle', async function (options, result) {
        const name = io.output(options);
        const dest = result.paths?.dir;
        if (!options.md5Cache || !name || dest !== path.join(Editor.Project.path, 'build', name) ||
            !Array.isArray(result.bundles) || !Object.getOwnPropertyDescriptor(result, 'bundles')?.writable) {
            return original.apply(this, arguments);
        }
        const dirs = [];
        for (const b of result.bundles) {
            const dir = path.relative(dest, b.dest).split(path.sep);
            if (b.isZip || b.importBase !== 'import' || b.nativeBase !== 'native' || !b.assetVer ||
                dir.length !== 2 || !/^(assets|subpackages|remote)$/.test(dir[0]) || !/^[\w-]+$/.test(dir[1])) {
                return original.apply(this, arguments);
            }
            dirs.push(dir);
        }
        const start = Date.now();
        const versions = await write(call('suffix', dirs, name));
        active();
        if (!versions) return original.apply(this, arguments);
        let count = 0;
        for (const [i, bundle] of result.bundles.entries()) {
            bundle.assetVer.import = versions[i].import;
            bundle.assetVer.native = Object.assign(versions[i].native, versions[i].fonts);
            count += Object.keys(versions[i].import).length + Object.keys(versions[i].native).length;
        }
        log('资源 MD5 后缀 ' + (Date.now()-start) + ' ms，条目 ' + count);
        // Keep all non-resource work in the original task, including script paths.
        const release = temporary(replace(result, 'bundles', []));
        try { return await original.apply(this, arguments); }
        finally { release(); }
    }));
}

exports.install = function (ctx, modules, options) {
    const file = re => modules.find(m => re.test(m.filename));
    const pack = file(/[\\/]texture-packer[\\/]index\./)?.exports.default?.prototype;
    require('./script-worker.cjs').installClassic(ctx, file(/[\\/]script[\\/]project-scripts\./), options.platform,
        file(/[\\/]build-task[\\/]script[\\/]index\./)?.exports);
    if (options.packAutoAtlas) {
        installAtlas(ctx, pack);
        const task = file(/[\\/]build-task[\\/]pac\./)?.exports;
        const run = task?.handle;
        if (typeof run === 'function') ctx.pending.push(ctx.replace(task, 'handle', async function () {
            const release = require('./bundles.cjs').install(ctx);
            try { return await run.apply(this, arguments); }
            finally { release?.(); }
        }));
    }
    if ((options.debug || options.md5Cache) && io.output(options)) {
        io.install(ctx, modules, file, options);
        if (!options.debug) installSuffix(ctx, file(/[\\/]build-task[\\/]suffix\./)?.exports);
    }
    ctx.log('已启用 Creator 3.5.2 构建加速 ' + options.platform);
};
