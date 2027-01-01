'use strict';
// Scoped to the active build. Creator owns serialization and platform output.
const path = require('node:path');
const { randomUUID } = require('crypto');
const {call,readAll} = require('./worker.cjs');

const known = new Set(['effect','material','*','image','texture','sprite-frame','spine-data',
    'json','auto-atlas','sprite-atlas','animation-clip','bitmap-font','ttf-font','particle',
    'text','audio-clip','render-pipeline','physics-material']);
const special = kind => kind==='prefab' || kind==='scene';
const rel = file => path.relative(Editor.Project.path,file).replaceAll('\\','/');
const library = () => {
    const modules=Object.values(require.cache).filter(m=>/[\\/]builder[\\/]dist[\\/]worker[\\/]/i.test(m.filename));
    const matches=new Set(modules.flatMap(m=>m.children).map(m=>m.exports).filter(e=>e?.readJSON && e?.outputJSON && e?.copy));
    if(matches.size!==1) throw Error('Unrecognized builder file API');
    return [...matches][0];
};

function useReads(io,values,stats,replace) {
    const original=io.readJSON;
    return replace(io,'readJSON',function(file) {
        const value=arguments.length===1 && typeof file==='string' && values.get(rel(file));
        if(value) {
            try {
                const obj=JSON.parse(value.replace(/^\uFEFF/,''));
                stats.read++;
                return Promise.resolve(obj);
            } catch { /* let Creator handle malformed or stale cache entries */ }
        }
        return original.apply(this,arguments);
    });
}

async function planBundles(manager,lib,io,ctx,stats) {
    const {find,active,temporary,replace}=ctx;
    const groups=manager.bundleGroupInPriority;
    const tiers=groups.map(bs=>bs.map(b=>[b.name,b.rootAssets]));
    const roots=new Set(tiers.flatMap(t=>t.flatMap(([,ids])=>ids)));
    const nodes=Object.create(null);
    const parse=[];
    const reads=new Set();
    for (const asset of lib.assets) {
        if(asset.isDirectory()) continue;
        const kind=asset.meta?.importer;
        const id=asset.uuid;
        const data=asset._assetDB?.dataManager?.dataMap;
        if(!data || data instanceof Map) throw Error('Unsupported live database');
        const item=data[id];
        if(special(kind) && roots.has(id)) {
            parse.push(id);
            if(asset.meta.files.includes('.json')) reads.add(rel(asset.library+'.json'));
        }
        nodes[id]=known.has(kind) && (lib.depend[id] || item?.value) ? lib.depend[id] || item?.value?.depends?.slice() || [] : null;
    }
    const values=await readAll(reads);
    active();
    const restore=temporary(useReads(io,values,stats,replace));
    try {
        for(const id of parse) {
            active();
            nodes[id]=await lib.getDependUuids(id);
        }
    } finally { restore(); }
    const plan=await call('plan',{tiers,nodes});
    if(plan.missing.some(id=>lib.getAsset(id))) throw Error('Asset outside the current graph');
    const ccon=find('hasCCONFormatAssetInLibrary');
    const ext=find('getDesiredCCONExtensionMap')(manager.options.assetSerializeOptions);
    const bundles=groups.flat();
    const rows=plan.bundles.map(({name,assets,redirects},i)=>{
        const b=bundles[i];
        if(b.name!==name || !b.config.extensionMap || Object.keys(b.redirect).length) throw Error('Unhandled bundle shape');
        const added=assets.map(id=>lib.getAsset(id));
        if(added.some(a=>!a)) throw Error('Missing asset in plan');
        return {b,added,redirects,extension:added.filter(a=>ccon(a)).map(a=>a.uuid)};
    });
    stats.entries=rows.reduce((n,r)=>n+r.added.length,0);
    stats.links=rows.reduce((n,r)=>n+r.redirects.length,0);
    // Do not change any bundle until the full plan and all handles are valid.
    return () => {
        for(const {b,added,redirects,extension} of rows) {
            for(const asset of added) {
                b.addAsset(asset);
                lib.depend[asset.uuid] ??= nodes[asset.uuid];
            }
            for(const [id,owner] of redirects) b.addRedirect(id,owner);
            if(extension.length) (b.config.extensionMap[ext]??=[]).push(...extension);
        }
    };
}

async function output(manager,lib,io,run,stats,layout,reuse,ctx) {
    const {active,replace,temporary}=ctx;
    const prefix=rel(layout.dir)+'/assets/';
    const t=Date.now(),reads=new Set(),cache=new Map();
    const debug=manager.options.debug;
    for(const b of manager.bundles) if(b.output) {
        for(const id of b.assetsWithoutRedirect) {
            const a=lib.getAsset(id);
            if(!a?.meta?.files?.includes('.json')) continue;
            if (!debug && lib.checkUseCache(a)) {
                const file=rel(path.join(lib.getAssetTempDirByUuid(id),'release.json'));
                reads.add(file);
                cache.set(id,file);
            } else if (a.library) reads.add(rel(a.library+'.json'));
        }
    }
    const values=await readAll(reads);
    active();
    stats.readMs=Date.now()-t;
    const undo=[];
    const release=temporary(()=>{ while(undo.length) undo.pop()(); });
    const serialized=lib.getSerializedJSON;
    const getSerializedJSON=function(id,options) {
        const text=!options?.debug && values.get(cache.get(id));
        if(text) {
            try {
                const parsed=JSON.parse(text);
                stats.read++;
                return Promise.resolve(parsed);
            } catch { /* normal cache fallback */ }
        }
        return serialized.apply(this,arguments);
    };
    const write=io.outputJSON,copy=io.copy;
    const json=[],copies=[];
    // Keep engine serialization and grouping. Capture only new bundle files.
    const writeJSON=function(file,value) {
        if(arguments.length===2 && typeof file==='string') {
            const key=rel(file);
            if(key.startsWith(prefix) && /^[^/]+\/import\/[^/]+\/[^/]+\.json$/.test(key.slice(prefix.length))) {
                json.push([key,JSON.stringify(value)+'\n']);
                return Promise.resolve();
            }
        }
        return write.apply(this,arguments);
    };
    const copyFile=function(source,dest) {
        if(arguments.length===2 && typeof source==='string' && typeof dest==='string') {
            const from=rel(source),to=rel(dest);
            if(from.startsWith('library/') && to.startsWith(prefix) && /^[^/]+\/native\//.test(to.slice(prefix.length))) {
                copies.push([from,to]);
                return Promise.resolve();
            }
        }
        return copy.apply(this,arguments);
    };
    let result;
    try {
        undo.push(useReads(io,values,stats,replace));
        if (!debug) undo.push(replace(lib,'getSerializedJSON',getSerializedJSON));
        undo.push(replace(io,'outputJSON',writeJSON));
        undo.push(replace(io,'copy',copyFile));
        result=await run();
    } finally {
        release();
        values.clear();
    }
    // Await all disk writes before Creator can compress or publish anything.
    active();
    const response=await ctx.write(call(layout.native?'emit':'emit-flat',{json,copies,reuse},layout.name));
    active();
    if(response.json!==json.length || response.copied!==copies.length) throw Error('Incomplete Rust output');
    Object.assign(stats,response);
    return result;
}


// Native targets can expose a junction named "assets" pointing to the entire
// data directory. Match the previous platform before parking any old output.
function previousOutput(dir,platform) {
    try {
        const file=path.join(dir,'src','settings.json');
        const info=JSON.parse(require('fs').readFileSync(file,'utf8'));
        return info.CocosEngine===Editor.App.version && info.engine?.platform===platform;
    } catch { return false; }
}

exports.install=async function(ctx,options,result) {
    const {find,log,replace,pending,active}=ctx;
    const lib=find('buildAssetLibrary');
    const manager=find('BundleManager')?.prototype;
    const share=manager?.initBundleShareAssets;
    const emit=manager?.outputAssets;
    if(![share,lib?.getAsset].every(f=>typeof f==='function')) {
        throw Error('未识别资源库接口');
    }
    const io=library();
    pending.push(replace(manager,'initBundleShareAssets',async function(...args) {
        if(this.options.preview) return share.apply(this,args);
        const stats={read:0}, start=Date.now();
        let apply;
        try { apply=await planBundles(this,lib,io,ctx,stats); }
        catch(e) {
            active();
            log('共享依赖使用原查询。'+e.message.slice(0,180));
            return share.apply(this,args);
        }
        active();
        apply();
        log('分包 '+(Date.now()-start)+' ms，条目 '+stats.entries+'，重定向 '+stats.links);
    }));
    const name=options.outputName;
    if((options.md5Cache && !options.debug) || options.buildPath!=='project://build' || !/^[a-zA-Z0-9_-]{1,80}$/.test(name||'') ||
        result?.paths?.output!==path.join(Editor.Project.path,'build',name) ||
        ![emit,lib.getSerializedJSON,lib.checkUseCache].every(f=>typeof f==='function')) {
        return log('已启用公共分包加速，当前配置保留原资源输出');
    }
    const root=result.paths.output;
    const native=!!options.packages?.native;
    const layout={name,native,dir:native?path.join(root,'data'):root};
    let reuse;
    pending.push(replace(manager,'outputAssets',async function(...args) {
        const run=()=>emit.apply(this,args);
        if(result.paths.dir!==layout.dir || this.options.preview ||
            !this.bundles.every(b=>b.compressTask && !Object.keys(b.compressTask).length)) {
            log('当前资源选项使用原输出');
            return run();
        }
        const start=Date.now(), stats={read:0};
        const value=await output(this,lib,io,run,stats,layout,reuse,ctx);
        reuse=undefined;
        log('资源输出 '+(Date.now()-start)+' ms，预读 '+stats.readMs+' ms，读取命中 '+stats.read+'，复用 '+(stats.reused??0)+'，写入 '+(stats.written??stats.json+stats.copied)+'，移除旧文件 '+(stats.stale??0));
        return value;
    }));
    // Creator clears web/mini-game outputs before this hook. Leave that step in its original order.
    if(native && !options.debug && previousOutput(layout.dir,options.platform)) {
        const id=randomUUID();
        const parked=await ctx.write(call('park',id,name));
        active();
        if(parked.parked) {
            reuse=id;
            pending.push(()=>{
                if(reuse) log('未完成资源复用，本次暂存保留在 temp/rust-assets-'+id);
            });
        }
    }
    log('公共资源加速已启用，'+name+(reuse?'，按内容复用':'，全量写出'));
};
