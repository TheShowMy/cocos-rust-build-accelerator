'use strict';

// Exercise the same project-relative helper and native APIs that Creator uses.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const pkg = require(path.join(root, 'package.json'));
const exe = process.platform === 'win32' ? 'resources.exe' : 'resources';

async function smoke(project) {
    const scripts = fs.readdirSync(root).filter(file => /\.c?js$/.test(file));
    for (const file of scripts) {
        execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'inherit' });
    }
    const native = require(path.join(root, 'worker.cjs')).native();
    const plan = native.planAtlas(JSON.stringify({
        pacs: [['db://assets/images/auto.pac', false]],
        frames: [['a', 'db://assets/images/a.png', true]],
    }));
    assert.deepEqual(JSON.parse(plan), [[0]]);
    assert.deepEqual(JSON.parse(native.atlasUsers(JSON.stringify({
        dependencies: [['a', ['b']]], frames: [], pacs: ['b'],
    }))), { b: ['a'] });

    const ext = path.join(project, 'extensions', pkg.name);
    for (const dir of [ext, ...['assets', 'library', 'temp'].map(d => path.join(project, d))]) {
        fs.mkdirSync(dir, { recursive: true });
    }
    for (const name of ['package.json', ...scripts, exe]) {
        fs.copyFileSync(path.join(root, name), path.join(ext, name));
    }
    const worker = require(path.join(ext, 'worker.cjs'));
    worker.native = () => native; // Keep the loaded addon outside the disposable project on Windows.
    const cachePath = path.join(project, 'temp', 'test.bin');
    const cache = new native.StageCache(cachePath, 'test');
    const key = cache.key('test.ts', 'const a: number = 1');
    cache.put(key, 'const a = 1');
    cache.commit();
    assert.equal(new native.StageCache(cachePath, 'test').get(key), 'const a = 1');

    const source = 'library/test.json';
    const contents = '{"test":"图集"}';
    fs.writeFileSync(path.join(project, source), contents);
    for (const version of ['3.5.2', '3.8.8']) {
        const classic = version === '3.5.2';
        global.Editor = { App: { version }, Project: { path: project } };
        fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ creator: { version } }));
        const builder = require.resolve(path.join(ext, 'builder.js'));
        delete require.cache[builder];
        const config = require(builder).configs[classic ? 'web-mobile' : '*'];
        assert.equal(config.options.enabled.default, !classic);
        worker.check(version);
        const values = await worker.readAll([source, 'library/missing.json']);
        assert.deepEqual([...values], [[source, contents]]);
        const task = classic ? 'web-mobile' : 'android';
        const base = 'build/' + task + (classic ? '/assets/' : '/data/assets/') + 'main/';
        const json = base + 'import/aa/test.json';
        const copy = base + 'native/aa/test.bin';
        const result = await worker.call(classic ? 'classic' : 'emit', {
            json: [[json, contents]], copies: [[source, copy]],
        }, task);
        assert.equal(result.json, 1);
        assert.equal(result.copied, 1);
        for (const file of [json, copy]) assert.equal(fs.readFileSync(path.join(project, file), 'utf8'), contents);
        await require('./debug.cjs')(project, ext, classic);
        console.log(pkg.name, pkg.version, process.platform, process.arch, 'Creator fixture', version, 'OK');
    }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-build-test-'));
// Match Node's resolved module paths when the runner's temporary directory is a symlink.
smoke(fs.realpathSync(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
