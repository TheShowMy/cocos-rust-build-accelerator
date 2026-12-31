'use strict';

// All workers use the exact Babel transformer shipped with this Creator.
exports.compile = async function (filename, init, expected, href, source, options, maps) {
    const { BabelTransformer } = require(filename);
    const compiler = new BabelTransformer(init);
    if (JSON.stringify(compiler._assumptions) !== JSON.stringify(expected)) throw Error('Babel options changed');
    const mod = await compiler.transform(new URL(href), source, undefined, options, false);
    const result = await mod.module();
    return maps ? result : result.code;
};

// Same registration rule as the public Creator CLI to-named-register.
// Keep Babel's printer and all nested calls. A string insertion changes output.
function addName({types:t}, {name}) {
    return { visitor:{ CallExpression({node}) {
        const c = node.callee;
        if (node.arguments.length === 2 && t.isMemberExpression(c) &&
            t.isIdentifier(c.object, { name:'System' }) && t.isIdentifier(c.property, { name:'register' })) {
            node.arguments.unshift(t.stringLiteral(name));
        }
    } } };
}

exports.nameChunk = async function (filename, code, name, maps) {
    const babel = require(filename);
    const result = await babel.transformAsync(code, {
        sourceMaps:maps, compact:false, plugins:[[addName,{ name }]],
    });
    return maps && result ? { code:result.code, map:result.map } : result?.code;
};

exports.pool = function (local, maps = false) {
    let active = 0;
    let worker, filename, helper, babelFile, closed = false, count = 0, names = 0;
    function close() {
        closed = true;
        // Jest 24 drops queued replies if end() runs during a batch.
        if (active) return;
        const child = worker;
        worker = undefined;
        return child?.end()?.catch?.(() => {});
    }
    async function exec(fn) {
        if (closed) return;
        active++;
        try {
            if (!worker) {
                filename = local.resolve('@cocos/creator-programming-mod-lo/lib/transformer/babel/babel-transformer');
                babelFile = local.resolve('@babel/core');
                helper = local('@cocos/creator-programming-rollup-plugin-mod-lo').default?.helperModule;
                if (typeof helper !== 'string') throw Error('Unknown Babel helper');
                const api = local('jest-worker');
                const Worker = api.Worker || api.default || api;
                const cpus = require('os').cpus().length;
                worker = new Worker(__filename, {
                    numWorkers:Math.min(6, Math.max(1, cpus-1)), maxRetries:0, exposedMethods:['compile','nameChunk'],
                    forkOptions:{ windowsHide:true, serialization:'advanced', execArgv:[] },
                });
                worker.getStdout()?.resume();
                worker.getStderr()?.pipe(process.stderr, { end:false });
            }
            return await fn();
        } catch (e) {
            if (!closed) console.log('[RustBuild] 并行转换使用原编译。' + String(e.message || e).slice(0,180));
            closed = true;
        } finally {
            active--;
            if (closed && !active) close();
        }
    }
    function run(babel, url, source, options) {
        return exec(async () => {
            const init = {
                targets:babel._targets, loose:babel._loose, allowDeclareFields:babel._allowDeclareFields,
                useDefineForClassFields:babel._useDefineForClassFields ?? !babel._assumptions.setPublicClassFields,
                cr:babel._cr, _internalTransform:babel._internalTransform,
                _helperModule:babel._babelPluginImportHelper ? helper : '',
                dynamicImportVars:!!babel._dynamicImportVarsOptions,
            };
            const code = await worker.compile(filename, init, babel._assumptions, url.href, source, options, maps);
            count++;
            return code;
        });
    }
    function named(source, name) {
        return exec(async () => {
            const code = await worker.nameChunk(babelFile, source, name, maps);
            names++;
            return code;
        });
    }
    return { close, run, named, get count() { return count; }, get names() { return names; } };
};
