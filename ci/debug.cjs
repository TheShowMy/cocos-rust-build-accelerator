'use strict';

// Model the two Builder interfaces. Exercise the real plugin hooks and resource helper.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async (project, ext, classic) => {
    const hooks = require(path.join(ext, 'hooks.js'));
    const name = path.basename(ext);
    const options = {
        debug: true, buildMode: 'normal', platform: 'web-mobile', packAutoAtlas: true,
        buildPath: 'project://build', outputName: classic ? 'debug-35' : 'debug-38',
        packages: { [name]: { enabled: true } },
    };
    const dir = path.join(project, 'build', options.outputName);
    const result = { paths: { dir, output: dir } };
    const input = path.join(project, 'library', 'test.json');
    const dest = path.join(dir, 'assets/main/import/aa/abcd.json');
    const original = () => {};
    const unexpected = () => assert.fail('Debug must use batched I/O without Release serialization');
    const io = { readJSON: unexpected, outputJSON: unexpected, copy: original, emptyDirSync: original };
    const lib = {
        asset: { id: { library: { '.json': input } } },
        getAsset: () => ({ meta: { files: ['.json'] }, library: input.slice(0, -5) }),
        getSerializedJSON: original, checkUseCache: unexpected, queryAssetUsers: original,
    };
    const emit = async () => {
        assert.equal(lib.getSerializedJSON, original);
        await io.outputJSON(dest, await io.readJSON(input));
    };
    const manager = { outputAssets: emit, initBundleShareAssets: original, packImage: original };
    const atlas = { init: original, pack: original };
    const worker = { registerTask: original, runTask: original, kill: original };
    const scripts = { buildProjectScriptsX: original };
    const read = { handle: original }, write = { handle: emit };
    const modules = {
        'data-task/asset': read, 'build-task/json': write, 'script/project-scripts': scripts,
        'texture-packer/index': { default: { prototype: atlas } },
        index: {
            buildAssetLibrary: lib, workerManager: worker, BundleManager: { prototype: manager },
            TexturePacker: { prototype: atlas }, PacInfo: { prototype: { queryInvalidSpriteAssets: original } },
        },
    };
    const keys = Object.entries(modules).map(([id, exports]) => {
        const filename = path.join(project, 'builder/dist/worker', id + '.js');
        require.cache[filename] = { filename, exports, children: [{ exports: io }] };
        return filename;
    });
    const installed = () => classic ? [atlas.init, scripts.buildProjectScriptsX, write.handle]
        : [manager.packImage, worker.runTask, manager.outputAssets];
    const stock = installed();
    Editor.Message = { request: async () => [] };
    try {
        await hooks.onBeforeBuild(options);
        await hooks.onBeforeInit(options, result);
        installed().forEach((fn, i) => assert.notEqual(fn, stock[i]));
        assert.equal(io.emptyDirSync, original);
        if (classic) {
            await read.handle(options, result);
            await write.handle(options, result);
        } else {
            await manager.outputAssets.call({ options, bundles: [{ output: true, assetsWithoutRedirect: ['id'], compressTask: {} }] });
        }
        assert.equal(fs.readFileSync(dest, 'utf8'), fs.readFileSync(input, 'utf8') + '\n');
        await hooks.onAfterBuild();
        assert.deepEqual(installed(), stock);
        assert.equal(io.readJSON, unexpected);
        for (const override of [{ preview: true }, { packages: { [name]: { enabled: false } } }]) {
            await hooks.onBeforeBuild({ ...options, ...override });
            assert.deepEqual(installed(), stock);
        }
    } finally {
        await hooks.unload();
        for (const key of keys) delete require.cache[key];
    }
};
