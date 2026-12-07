const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const esbuild = require('../my98/node_modules/esbuild');

// Preserve my98's module/Worker URLs and the exact emulator bytes used by states.
const assets = JSON.parse(fs.readFileSync('my98/my98/scripts/site-assets.json'));
const names = [
    'build/libv86.mjs', 'build/v86.wasm', 'bios/seabios.bin', 'bios/bochs-vgabios.bin',
    'build/disk/web/client.js', 'build/disk/web/worker.js',
    'build/torrent/webtorrent.min.js', 'build/torrent/webtorrent.min.js.LEGAL.txt',
    'licenses/webtorrent.txt', 'licenses/events.txt', 'licenses/path-browserify.txt',
    'licenses/process.txt', 'licenses/buffer.txt',
    'build/disk/pkg/slop86_disk.js', 'build/disk/pkg/slop86_disk_bg.wasm',
    'src/browser/machine-state.js', 'src/browser/machine-config.js', 'src/browser/direct-pointer.js',
    'LICENSE', 'bios/COPYING.LESSER', 'slop86/LICENSE', 'slop86/LICENSE.MIT',
];
const lock = JSON.parse(fs.readFileSync('my98/runtime/emulator/lock.json'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const revision = directory => execFileSync('git', ['-C', directory, 'rev-parse', 'HEAD'], {encoding:'utf8'}).trim();
if(revision('my98/my98') !== lock.my98 || revision('my98/my98/vendor/slop86') !== lock.slop86)
    throw new Error('Update the published-state runtime lock for this my98 revision');
const runtime = 'build/my98-runtime';
fs.rmSync(runtime, {recursive:true, force:true});
for(const name of names) {
    const destination = path.join(runtime, name);
    fs.mkdirSync(path.dirname(destination), {recursive:true});
    // The published state authenticates exact bytes, including the C toolchain output.
    const source = name === 'build/v86.wasm' ? 'my98/runtime/emulator/v86.wasm'
        : name === 'build/libv86.mjs' ? 'my98/runtime/emulator/libv86.mjs'
        : path.join('my98/my98', assets[name]);
    const bytes = fs.readFileSync(source);
    if(lock.assets[name] && sha256(bytes) !== lock.assets[name])
        throw new Error(`Incompatible published-state runtime: ${name}`);
    fs.writeFileSync(destination, bytes);
}
// Relative Worker -> bindings -> WASM imports stay within this runtime version.
const runtimeHashes = Object.fromEntries(names.map(name => [name, sha256(fs.readFileSync(path.join(runtime, name)))]));
const runtimeVersion = sha256(Buffer.from(JSON.stringify(runtimeHashes)));
const runtimeRoot = `../my98-runtime/releases/${runtimeVersion}/`;
for(const name of names) {
    const destination = path.join(runtime, 'releases', runtimeVersion, name);
    fs.mkdirSync(path.dirname(destination), {recursive:true});
    fs.copyFileSync(path.join(runtime, name), destination);
}
fs.mkdirSync('build/future', {recursive:true});
const config = JSON.parse(fs.readFileSync('my98/runtime/config.json'));
if(Object.keys(config).some(key=>!['readKey','sources'].includes(key)) || !/^my98-ro-v2\.[A-Za-z0-9_-]{85}[AQgw]$/.test(config.readKey))
    throw new Error('Expected a public read-only credential and optional torrent sources');
fs.writeFileSync('build/future/config.json', JSON.stringify(config) + '\n');
esbuild.buildSync({entryPoints:['my98/runtime/app.js'], outfile:'build/future/app.js',
    bundle:true, format:'esm', target:'es2020', minify:true, legalComments:'linked',
    nodePaths:[path.resolve('my98/my98/node_modules')],
    define:{__MY98_RUNTIME_ROOT__:JSON.stringify(runtimeRoot)}});
const appVersion = sha256(fs.readFileSync('build/future/app.js'));
const entry = fs.readFileSync('my98/index.html', 'utf8');
if(!entry.includes("import('./build/future/app.js')"))throw new Error('Missing site application entry');
fs.writeFileSync('build/future/index.html', entry.replace("import('./build/future/app.js')", `import('./build/future/app.js?v=${appVersion}')`));
fs.writeFileSync('build/release-manifest.json', JSON.stringify({runtimeVersion, appVersion, runtimeRoot}, null, 2)+'\n');
const hashes = Object.fromEntries(names.map(name => [name,
    createHash('sha256').update(fs.readFileSync(path.join(runtime, name))).digest('hex')]));
fs.writeFileSync('build/runtime-manifest.json', JSON.stringify(hashes, null, 2) + '\n');
console.log(`Packaged my98 runtime (${names.length} files) and index.html application`);
