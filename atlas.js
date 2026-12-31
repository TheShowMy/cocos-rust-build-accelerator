'use strict';

function planFrames(assetLib, pacs, included, defaults, native) {
    const frames = assetLib.assets.filter(a => a.meta?.importer === 'sprite-frame');
    if (!frames.length || !pacs.length) return;
    const active = pacs.filter(p => !p.url.startsWith('db://internal/default_file_content'));
    const request = {
        pacs: active.map(p => [p.url, p.meta.userData?.filterUnused ?? defaults.filterUnused]),
        frames: frames.map(f => [f.uuid, f.parent?.url || f.url, !!f.meta.userData?.packable]),
        included,
    };
    const groups = JSON.parse(native.planAtlas(JSON.stringify(request)));
    return new Map(groups.map((g,i) => [active[i].uuid, g.map(j => frames[j])]));
}

function indexUsers(lib, packs, native) {
    // Read the live databases after import. A previous library snapshot can be stale.
    const databases = new Set(lib.assets.map(asset => asset._assetDB));
    const dependencies = [];
    for (const db of databases) {
        const rows = db?.dataManager?.dataMap;
        if (!rows || rows instanceof Map) throw Error('Unsupported asset database');
        for (const owner in rows) {
            const deps = rows[owner].value?.depends;
            if (deps?.length) dependencies.push([owner, deps]);
        }
    }
    const frames = [];
    const pacs = [];
    for (const pack of packs) {
        const pac = lib.getAsset(pack.uuid);
        if (pac?.meta.importer === 'auto-atlas' && !Object.keys(pac.subAssets).length) pacs.push(pack.uuid);
        for (const f of pack.spriteFrameInfos) {
            const image = lib.getAsset(f.imageUuid);
            const ids = Object.values(image?.subAssets || {}).map(x => x.uuid);
            if (ids.length === 2 && ids.includes(f.uuid) && ids.includes(f.textureUuid)) {
                frames.push([f.uuid, f.textureUuid, f.imageUuid]);
            }
        }
    }
    if (!frames.length || !dependencies.length) throw Error('No standard atlas assets in the live database');
    const index = JSON.parse(native.atlasUsers(JSON.stringify({ dependencies, frames, pacs })));
    const missing = frames.filter(([f,t,id]) => !index[id] && index[t]?.includes(f) && index[f]);
    if (!missing.length) return index;
    // Use the direct lookup for the parent as well as its two children. A
    // single external owner can appear more than once in Creator's answer.
    const raw = JSON.parse(native.atlasUsers(JSON.stringify({
        dependencies, frames:[], pacs:missing.map(row => row[2]),
    })));
    for (const [frame,texture,image] of missing) {
        if (!raw[image]?.includes(texture)) continue;
        const users = raw[image].filter(id => id !== texture)
            .concat(index[texture].filter(id => id !== frame), index[frame]);
        if (users.length && ![frame,texture,image].includes(users[0]) && users.every(id => id === users[0])) {
            index[image] = users;
        }
    }
    return index;
}

exports.install = function (ctx) {
    const { native, find, log, replace, pending, frames, temporary, active } = ctx;
    const lib = find('buildAssetLibrary');
    const pack = find('TexturePacker')?.prototype;
    const pac = find('PacInfo')?.prototype;
    const manager = find('BundleManager')?.prototype;
    const query = pac?.queryInvalidSpriteAssets;
    const init = pack?.init;
    const packAll = pack?.pack;
    const packImage = manager?.packImage;
    const lookup = lib?.queryAssetUsers;
    if (![query, init, packAll, packImage, lookup, native.planAtlas, native.atlasUsers].every(f => typeof f === 'function')) {
        return log('未识别图集接口，使用原图集流程');
    }
    pending.push(replace(manager, 'packImage', async function (...args) {
        const start = Date.now();
        const undo = [];
        const release = temporary(() => { while (undo.length) undo.pop()(); });
        let index, groupsUsed = 0, hits = 0, count = 0;
        try {
            const releaseViews = require('./bundles.cjs').install(ctx);
            if (releaseViews) undo.push(releaseViews);
            undo.push(replace(pack, 'init', async function (pacs, included) {
                let groups;
                try {
                    groups = planFrames(lib, pacs, included, find('DefaultPackOption'), native);
                } catch (e) {
                    log('图集目录回退到原查询。' + e.message);
                }
                if (!groups) return init.apply(this, arguments);
                const restore = temporary(replace(pac, 'queryInvalidSpriteAssets', async function (...params) {
                    if (!groups.has(this.uuid)) return query.apply(this, params);
                    groupsUsed++;
                    return groups.get(this.uuid);
                }));
                let restoreLoader;
                try {
                    if (frames) {
                        try { restoreLoader = temporary(await frames.install(groups, log, active)); }
                        catch (e) { log('图集使用原读取，仍核对帧。' + e.message); }
                    }
                    active();
                    const value = await init.apply(this, arguments);
                    active();
                    if (frames) frames.check(groups, this.pacInfos);
                    return value;
                } finally {
                    restore();
                    restoreLoader?.();
                }
            }));
            undo.push(replace(pack, 'pack', async function (...params) {
                const result = await packAll.apply(this, params);
                if (result?.length) {
                    try { index = indexUsers(lib, result, native); }
                    catch (e) { log('图集引用回退到原查询。' + e.message); }
                }
                return result;
            }));
            undo.push(replace(lib, 'queryAssetUsers', async function (uuid) {
                count++;
                if (index && Object.hasOwn(index, uuid)) {
                    hits++;
                    return index[uuid];
                }
                return lookup.apply(this, arguments);
            }));
            const result = await packImage.apply(this, args);
            log('图集 ' + (Date.now()-start) + ' ms，分组 ' + groupsUsed + '，引用索引命中 ' + hits + '/' + count);
            return result;
        } finally {
            release();
        }
    }));
};
