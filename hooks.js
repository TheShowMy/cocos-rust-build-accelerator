'use strict';

const path = require('path');
const pkg = require('./package.json');
const pending = [];
const writes = new Set();
let initTask;
const log = message => console.log('[RustBuild] ' + message);
exports.throwError = true;

// Creator can reuse the build worker between button clicks.
function reset() {
    initTask = undefined;
    while (pending.length) pending.pop()();
    return Promise.allSettled([...writes]);
}

// A cancellation can arrive before the normal finally block of a task.
function temporary(restore) {
    const release = () => {
        const action = restore;
        restore = undefined;
        action?.();
    };
    pending.push(release);
    return release;
}

// A worker may be reused immediately. Never start a new clean during a directory swap.
function write(promise) {
    writes.add(promise);
    const done = () => writes.delete(promise);
    promise.then(done, done);
    return promise;
}

function replace(object, key, method) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    object[key] = method;
    return () => {
        if (object[key] !== method) return;
        if (descriptor) Object.defineProperty(object, key, descriptor);
        else delete object[key];
    };
}

exports.onBeforeBuild = async function (options) {
    await reset();
    const settings = options.packages || {};
    const classic = Editor.App.version === '3.5.2';
    if (classic && !Object.prototype.hasOwnProperty.call(require('./builder').configs, options.platform)) return;
    const enabled = settings[pkg.name]?.enabled;
    if (enabled === false || (classic && enabled !== true)) return log('已关闭，使用 Creator 原流程');
    if (options.preview || options.platform === 'preview' || (classic && options.debug)) return log('当前配置使用 Creator 原流程');
    const supported = (process.platform === 'darwin' && ['arm64', 'x64'].includes(process.arch)) ||
        (process.platform === 'win32' && process.arch === 'x64');
    if (!supported || (!classic && Editor.App.version !== '3.8.8')) {
        return log('当前平台或编辑器版本未适配，使用 Creator 原流程');
    }
    try {
        const local = path.join(Editor.Project.path, 'extensions', pkg.name);
        if (path.resolve(__dirname) !== local) return log('请使用项目内的扩展目录，当前使用 Creator 原流程');
        const worker = require('./worker.cjs');
        worker.check(Editor.App.version);
        const native = worker.native();
        if (![native.StageCache, native.planAtlas, native.atlasUsers].every(f => typeof f === 'function')) {
            throw Error('原生模块版本不匹配');
        }
        log(pkg.version + ' ' + process.platform + '-' + process.arch +
            ' Creator ' + Editor.App.version + ' ' + options.platform);
        const modules = Object.values(require.cache).filter(m =>
            /[\\/]builder[\\/]dist[\\/]worker[\\/]/i.test(m.filename));
        const find = key => modules.map(m => m.exports?.[key]).find(Boolean);
        let closed = false;
        pending.push(() => { closed = true; });
        const active = () => { if (closed) throw Error('构建已取消'); };
        const ctx = { native, find, log, replace, pending, temporary, active, write };
        if (classic) {
            require('./classic.cjs').install(ctx, modules, options);
            initTask = { ctx, classic:true };
            return;
        }
        ctx.frames = require('./frames.cjs');
        require('./atlas').install(ctx);
        if (options.debug) return log('调试构建启用图集加速，保留原调试脚本与资源输出');
        installScriptCache(ctx, options.platform);
        if (options.buildMode === 'normal') initTask = { ctx, name:options.outputName, platform:options.platform };
        else log('当前构建模式保留原资源输出');
    } catch (e) {
        reset();
        log('加速模块未就绪，使用 Creator 原流程。' + e.message);
    }
};

// All onBeforeBuild hooks must succeed before moving assets.
exports.onBeforeInit = async function (options, result) {
    const task = initTask;
    initTask = undefined;
    if (task?.classic) return require('./classic.cjs').waitForSpine(task.ctx);
    if (!task || options.outputName !== task.name || options.platform !== task.platform ||
        options.preview || options.debug || options.buildMode !== 'normal') return;
    const before = pending.length;
    try { await require('./resources.cjs').install(task.ctx, options, result); }
    catch (e) {
        task.ctx.active();
        while (pending.length > before) pending.pop()();
        log('公共资源加速未就绪，保留原输出。' + e.message);
    }
};

function installScriptCache({ find, replace, pending, log, temporary, active }, platform) {
    const worker = find('workerManager');
    if (!worker || !['registerTask','runTask','kill'].every(k => typeof worker[k] === 'function')) {
        return log('未识别脚本工作进程，保留原编译');
    }
    const register = worker.registerTask;
    const run = worker.runTask;
    const cacheWorker = 'rust-build-accelerator-script';
    const base = path.join(Editor.Project.path, 'temp', pkg.name);
    // Preserve the existing Android cache. Never use a custom platform ID as an unchecked path.
    const key = /^[a-z0-9_-]{1,80}$/.test(platform) ? platform :
        require('crypto').createHash('sha256').update(String(platform)).digest('hex');
    const dir = platform === 'android' ? base : path.join(base, 'platform-' + key);
    let task;
    pending.push(replace(worker, 'registerTask', function (info) {
        if (info.name === 'build-script') task = info;
        return register.apply(this, arguments);
    }));
    // A separate task name prevents a retained worker from affecting later stock builds.
    pending.push(replace(worker, 'runTask', async function (name, method, args) {
        if (name !== 'build-script' || method !== 'buildScriptCommand' || !task || !Array.isArray(args)) {
            return run.apply(this, arguments);
        }
        let ctx, close;
        try {
            const stat = require('original-fs').statSync(path.join(process.resourcesPath, 'app.asar'));
            const entry = path.join(__dirname, 'script-worker.cjs');
            require('fs').accessSync(entry);
            ctx = { original: task.path, dir, version: [Editor.App.version, stat.size, stat.mtimeMs] };
            close = temporary(() => worker.kill(cacheWorker));
            await register.call(this, { ...task, name: cacheWorker, path: entry });
        } catch (e) {
            close?.();
            active();
            log('脚本缓存不可用，保留原编译。' + e.message);
            return run.apply(this, arguments);
        }
        try {
            active();
            const start = Date.now();
            const output = await run.call(this, cacheWorker, method, [...args, ctx]);
            active();
            log('项目脚本 ' + (Date.now() - start) + ' ms，' + output.summary);
            return output.result;
        } finally {
            close();
        }
    }));
}

exports.onAfterBuild = reset;
exports.onError = reset;
exports.unload = reset;
