'use strict';
const path=require('path');
const {fileURLToPath}=require('url');
const {readAll}=require('./worker.cjs');

function key(url) {
    const raw=url.split(/[?#]/,1)[0];
    if(raw.startsWith('import://')) return raw;
    return path.normalize(raw.startsWith('file:') ? fileURLToPath(raw) : raw);
}

exports.install=async function(groups,log,active) {
    const started=Date.now();
    const paths=new Set();
    for(const frames of groups.values()) for(const frame of frames) {
        const parent=frame.parent;
        for(const asset of [frame,parent,...Object.values(parent?.subAssets||{})]) {
            if(!asset?.library || !asset.meta?.files?.includes('.json')) continue;
            const name=path.relative(Editor.Project.path,asset.library+'.json').split(path.sep).join('/');
            if(name.startsWith('library/')) paths.add(name);
        }
    }
    return exports.preload(paths,log,active,started);
};

exports.preload=async function(paths,log,active,started=Date.now(),library) {
    const loader=globalThis.cc?.assetManager?.downloader;
    const handlers=loader?.handlers||loader?._downloaders;
    const original=handlers?.['.json'];
    if(typeof original!=='function' || !loader.register) throw Error('Unsupported asset manager');
    const values=library?new Map(Array.from(paths,n=>[n,library.get(n)]).filter(([,v])=>v)):await readAll(paths);
    active();
    const classic=Editor.App.version==='3.5.2';
    const files=new Map(Array.from(values,([name,text])=>[
        classic?'import://'+name.slice('library/'.length):path.join(Editor.Project.path,name),text
    ]));
    let hits=0,misses=0;
    const read_ms=Math.round(Date.now()-started);
    const handler=function(url,options,done) {
        const text=typeof url==='string' && files.get(key(url));
        if(text) {
            try {
                const parsed=JSON.parse(text.replace(/^\uFEFF/,''));
                hits++;
                queueMicrotask(()=>done(null,parsed));
                return;
            } catch { /* preserve the standard loader's error handling */ }
        }
        misses++;
        return original.apply(this,arguments);
    };
    loader.register('.json',handler);
    return ()=>{
        if(handlers['.json']===handler) loader.register('.json',original);
        log('图集资源预读 '+read_ms+' ms，读取 '+files.size+'/'+paths.size+'，命中 '+hits+'，原读取 '+misses);
        files.clear();
    };
};

// Creator can report success after filtering out frames whose local XHR failed.
// A partial group would create a spurious hot patch even on a script-only build.
exports.check=function(groups,pacs) {
    const received=new Map();
    for(const {uuid,spriteFrameInfos} of pacs) {
        if(received.has(uuid) || (!groups.has(uuid) && spriteFrameInfos.length)) {
            throw Error('Atlas input mismatch unexpected group '+uuid);
        }
        received.set(uuid,spriteFrameInfos.map(f=>f.uuid).sort());
    }
    for(const [id,expected] of groups) {
        const planned=expected.map(f=>f.uuid).sort();
        const got=received.get(id)||[];
        if(got.length!==planned.length || planned.some((s,i)=>s!==got[i])) {
            throw Error('Atlas input mismatch '+id+' planned='+planned.length+' loaded='+got.length);
        }
    }
};
