'use strict';
const { execFile, execFileSync } = require('child_process');
const path = require('path');
const exe = path.join(__dirname, process.platform === 'win32' ? 'resources.exe' : 'resources');
exports.native = () => process.platform === 'darwin' ? require('./stage-darwin.node') : require('./stage.node');
const options = { windowsHide:true, maxBuffer:512*1024*1024, encoding:'buffer' };
const args = (...task) => [Editor.Project.path, ...task];

// Prove the helper actually runs before installing hooks or moving previous output.
exports.check = version => {
    const result = execFileSync(exe, args('check'), {
        cwd:Editor.Project.path, windowsHide:true, input:'', encoding:'utf8', timeout:15000,
    });
    if (result.trim() !== 'rust-build-' + require('./package.json').version + ' ' + version) {
        throw Error('项目或资源程序版本不匹配');
    }
};

exports.stageVersioned = (name, id) => Number(execFileSync(exe, args('stage-classic', name, id), {
    cwd:Editor.Project.path, windowsHide:true, input:'', encoding:'utf8',
}));

exports.call = (action, data, name) => new Promise((resolve, reject) => {
    const child = execFile(exe, name ? args(action, name) : args(action), { ...options, cwd: Editor.Project.path }, (error, out) => {
        if (error) return reject(error);
        try { resolve(action === 'read' ? out : JSON.parse(out)); } catch(e) { reject(e); }
    });
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify(data));
});
// Always request this build's files. No cross-run reuse of source text.
exports.readAll=async names=>{
    const list=[...names];
    const data=await exports.call('read',list);
    let pos=0;
    const values=new Map();
    for(const name of list) {
        const n=data.readUInt32LE(pos);
        pos+=4;
        if(n) values.set(name,data.toString('utf8',pos,pos+n));
        pos+=n;
    }
    if(pos!==data.length) throw Error('Invalid read response');
    return values;
};
