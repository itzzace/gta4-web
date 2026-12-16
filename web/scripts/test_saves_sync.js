#!/usr/bin/env node
// saves-sync.js against two real serve.py's on different ports sharing one
// saves folder (two addresses of the same computer), each "browser" with its
// own storage: an in-memory stand-in for OPFS's directory and file handles.
// Run: node --test web/scripts/test_saves_sync.js
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const S = require('./saves-sync.js');

// --- OPFS stand-in ---

class FakeFile {
  constructor() { this.kind = 'file'; this.bytes = new Uint8Array(0); this.locked = false; }
  async getFile() {
    if (this.locked) throw new Error('NoModificationAllowedError');
    const bytes = this.bytes.slice();
    return { size: bytes.length, arrayBuffer: async () => bytes.buffer };
  }
  async createWritable() {
    if (this.locked) throw new Error('NoModificationAllowedError');
    const parts = [];
    return {
      write: async data => parts.push(new Uint8Array(data)),
      close: async () => { this.bytes = new Uint8Array(Buffer.concat(parts)); },
    };
  }
}

class FakeDir {
  constructor() { this.kind = 'directory'; this.children = new Map(); }
  async getDirectoryHandle(name, { create } = {}) { return this.child(name, create, FakeDir); }
  async getFileHandle(name, { create } = {}) { return this.child(name, create, FakeFile); }
  child(name, create, Kind) {
    let found = this.children.get(name);
    if (!found && create) this.children.set(name, found = new Kind());
    if (!found) throw new Error('NotFoundError: ' + name);
    if (!(found instanceof Kind)) throw new Error('TypeMismatchError: ' + name);
    return found;
  }
  async removeEntry(name) {
    if (!this.children.delete(name)) throw new Error('NotFoundError: ' + name);
  }
  async *entries() { yield* [...this.children]; }
}

// A browser's storage, and its saves as path -> text.
async function put(root, file, text) {
  const parts = ['saves', ...file.split('/')];
  const name = parts.pop();
  let dir = root;
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
  (await dir.getFileHandle(name, { create: true })).bytes = new TextEncoder().encode(text);
}

async function saves(root) {
  const out = {};
  const walk = (dir, prefix) => {
    for (const [name, handle] of dir.children) {
      if (handle.kind === 'directory') walk(handle, prefix + name + '/');
      else out[prefix + name] = new TextDecoder().decode(handle.bytes);
    }
  };
  if (root.children.has('saves')) walk(root.children.get('saves'), '');
  return out;
}

async function handle(root, file) {
  let dir = root.children.get('saves');
  const parts = file.split('/');
  const name = parts.pop();
  for (const part of parts) dir = dir.children.get(part);
  return dir.children.get(name);
}

// --- two servers, one folder ---

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'saves-sync-'));
const files = path.join(temp, 'files');
const disk = () => {
  const out = {};
  const walk = (dir, prefix) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).sort()) {
      if (name.startsWith('.')) continue;  // (as the server's listing: backups and partial writes)
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full, prefix + name + '/');
      else out[prefix + name] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(path.join(files, 'saves'), '');
  return out;
};
const servers = [];
let A, B;  // the two addresses

const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function serve() {
  const port = await freePort();
  const site = path.join(temp, 'site');
  fs.mkdirSync(site, { recursive: true });
  for (const name of ['disc.iso', 'tu8', 'key']) fs.writeFileSync(path.join(temp, name), '');
  const env = { ...process.env, GTA4_WEB_FILES: files, GTA4_PS5_DIR: path.join(temp, 'ps5') };
  delete env.GTA4_WEB_LAN;
  const child = spawn(process.env.PYTHON || 'python3',
                      ['-I', path.join(__dirname, 'serve.py'), site, path.join(temp, 'disc.iso'),
                       path.join(temp, 'tu8'), path.join(temp, 'key'), String(port)],
                      { env, stdio: 'ignore' });
  servers.push(child);
  for (let i = 0; i < 100; i++) {
    const up = await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(true); });
      socket.on('error', () => resolve(false));
    });
    if (up) return `http://127.0.0.1:${port}`;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('serve.py did not start');
}

before(async () => { [A, B] = await Promise.all([serve(), serve()]); });
after(() => {
  for (const child of servers) child.kill();
  fs.rmSync(temp, { recursive: true, force: true });
});

function clearDisk() { fs.rmSync(path.join(files, 'saves'), { recursive: true, force: true }); }

// The server's backups of browser copies (saves/.from-browser/<time>/<path>), oldest first.
function backups() {
  const top = path.join(files, 'saves', '.from-browser');
  if (!fs.existsSync(top)) return [];
  const out = [];
  for (const when of fs.readdirSync(top).sort()) {
    const walk = dir => { for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full); else out.push(fs.readFileSync(full, 'utf8'));
    } };
    walk(path.join(top, when));
  }
  return out;
}

// --- what goes which way ---

test('plan: the server\'s looked at, this browser\'s go out, deleted elsewhere goes here too', () => {
  const f = { size: 1, hash: 1 }, g = { size: 1, hash: 2 };
  const local = new Map([['A/1', f], ['A/2', f], ['A/3', f], ['A/5', g], ['A/.tmp', f]]);
  const remote = new Map([['A/1', 5], ['A/4', 5]]);
  const synced = new Map([['A/1', f], ['A/3', f], ['A/5', f]]);
  // (A/5 changed here since the last sync: it goes out again rather than being deleted)
  assert.deepEqual(S.planStart(local, remote, synced),
                   { pull: ['A/1', 'A/4'], push: ['A/2', 'A/5'], removeLocal: ['A/3'] });
  // (an older state file: paths only)
  assert.deepEqual(S.planStart(local, remote, new Map([['A/3', null]])).removeLocal, ['A/3']);
});

test('plan: an empty folder is a new one, so nothing is deleted here', () => {
  const f = { size: 1, hash: 1 };
  const local = new Map([['A/1', f], ['A/2', f]]);
  assert.deepEqual(S.planStart(local, new Map(), new Map([['A/1', f], ['A/2', f]])),
                   { pull: [], push: ['A/1', 'A/2'], removeLocal: [] });
});

test('diff: new, changed and gone', () => {
  const before = new Map([['same', { size: 1, hash: 1 }], ['changed', { size: 1, hash: 1 }],
                          ['resized', { size: 1, hash: 1 }], ['gone', { size: 1, hash: 1 }]]);
  const now = new Map([['same', { size: 1, hash: 1 }], ['changed', { size: 1, hash: 2 }],
                       ['resized', { size: 2, hash: 1 }], ['new', { size: 1, hash: 1 }]]);
  assert.deepEqual(S.diff(before, now), { put: ['changed', 'new', 'resized'], remove: ['gone'] });
});

test('paths: only ones below the saves folder; URLs escaped', () => {
  for (const ok of ['A/profile/SGTA401', '545407F2/profile/E0000123/SGTA4 01']) assert.ok(S.safePath(ok), ok);
  for (const bad of ['', '/etc/passwd', '../x', 'A/../../x', 'A/./B', 'A//B', 'A/', 'A\\B', '.from-browser/A',
                     'A/.hidden', S.backupPath('A')]) assert.ok(!S.safePath(bad), bad);
  assert.equal(S.url('A/SGTA4 01'), '/host/file/saves/A/SGTA4%2001');
  assert.equal(S.url('a%b?c#d'), '/host/file/saves/a%25b%3Fc%23d');
  assert.deepEqual([...S.parseListing('2\tA/1\n3\tA/2\n9\t../x\nnonsense\n')], [['A/1', 2], ['A/2', 3]]);
});

// --- across two addresses ---

test('a save made at one address is there at the other', async () => {
  clearDisk();
  const one = new FakeDir(), two = new FakeDir();
  const stateOne = await S.start({ root: one, origin: A });
  await put(one, '545407F2/profile/E01/SGTA401', 'slot 1');
  // (sent once it reads the same two looks in a row)
  assert.deepEqual(await S.look(stateOne), { put: [], remove: [] });
  assert.deepEqual(disk(), {});
  assert.deepEqual(await S.look(stateOne), { put: ['545407F2/profile/E01/SGTA401'], remove: [] });
  assert.deepEqual(disk(), { '545407F2/profile/E01/SGTA401': 'slot 1' });
  await S.start({ root: two, origin: B });
  assert.deepEqual(await saves(two), { '545407F2/profile/E01/SGTA401': 'slot 1' });
});

test('saves only this browser had go out the first time', async () => {
  clearDisk();
  const old = new FakeDir();
  await put(old, 'P/SGTA401', 'made before the folder');
  await S.start({ root: old, origin: A });
  assert.deepEqual(disk(), { 'P/SGTA401': 'made before the folder' });
});

test('a different copy here is backed up on the server, then the folder\'s comes in', async () => {
  clearDisk();
  const first = new FakeDir(), second = new FakeDir();
  await put(first, 'P/SGTA401', 'mission 20');
  await S.start({ root: first, origin: A });
  await put(second, 'P/SGTA401', 'mission 3');
  await S.start({ root: second, origin: B });
  assert.deepEqual(await saves(second), { 'P/SGTA401': 'mission 20' });
  assert.deepEqual(backups(), ['mission 3']);
  assert.deepEqual(disk(), { 'P/SGTA401': 'mission 20' });  // (the backup isn't listed: hidden)
});

test('a save deleted at one address is deleted at the other', async () => {
  clearDisk();
  const one = new FakeDir(), two = new FakeDir();
  await put(one, 'P/SGTA401', 'keep');
  await put(one, 'P/SGTA402', 'delete me');
  const stateOne = await S.start({ root: one, origin: A });
  await S.start({ root: two, origin: B });
  assert.deepEqual(Object.keys(await saves(two)), ['P/SGTA401', 'P/SGTA402']);
  await (await one.getDirectoryHandle('saves')).getDirectoryHandle('P').then(p => p.removeEntry('SGTA402'));
  assert.deepEqual(await S.look(stateOne), { put: [], remove: ['P/SGTA402'] });
  await S.start({ root: two, origin: B });
  assert.deepEqual(await saves(two), { 'P/SGTA401': 'keep' });
});

test('a save the engine has open is sent once it\'s closed', async () => {
  clearDisk();
  const root = new FakeDir();
  const state = await S.start({ root, origin: A });
  await put(root, 'P/SGTA401', 'writing');
  const file = await handle(root, 'P/SGTA401');
  file.locked = true;
  assert.deepEqual(await S.look(state), { put: [], remove: [] });
  assert.deepEqual(disk(), {});
  file.locked = false;
  assert.deepEqual(await S.look(state), { put: [], remove: [] });
  assert.deepEqual(await S.look(state), { put: ['P/SGTA401'], remove: [] });
  assert.deepEqual(disk(), { 'P/SGTA401': 'writing' });
});

test('nothing changes when the server doesn\'t keep saves', async () => {
  const root = new FakeDir();
  await put(root, 'P/SGTA401', 'mine');
  const lines = [];
  const nowhere = `http://127.0.0.1:${await freePort()}`;
  assert.equal(await S.start({ root, origin: nowhere, log: text => lines.push(text) }), null);
  assert.deepEqual(await saves(root), { 'P/SGTA401': 'mine' });
  assert.match(lines.join('\n'), /stay in this browser only/);
});

test('a save changed only here since the last sync goes out instead of being replaced', async () => {
  clearDisk();
  const root = new FakeDir();
  await put(root, 'P/SGTA401', 'mission 3');
  await S.start({ root, origin: A });
  // (saved again, and the tab closed before a look sent it)
  await put(root, 'P/SGTA401', 'mission 4');
  await S.start({ root, origin: A });
  assert.deepEqual(await saves(root), { 'P/SGTA401': 'mission 4' });
  assert.deepEqual(disk(), { 'P/SGTA401': 'mission 4' });
  assert.deepEqual(backups(), []);
});

test('a new, empty saves folder gets this browser\'s saves instead of deleting them', async () => {
  clearDisk();
  const root = new FakeDir();
  await put(root, 'P/SGTA401', 'keep me');
  await S.start({ root, origin: A });
  clearDisk();  // (a release unzipped next to the old one)
  await S.start({ root, origin: A });
  assert.deepEqual(await saves(root), { 'P/SGTA401': 'keep me' });
  assert.deepEqual(disk(), { 'P/SGTA401': 'keep me' });
});

test('changed on both sides: each browser copy is backed up, none replaced', async () => {
  clearDisk();
  const one = new FakeDir(), two = new FakeDir();
  await put(one, 'P/SGTA401', 'base');
  const stateOne = await S.start({ root: one, origin: A });
  await S.start({ root: two, origin: B });
  await put(one, 'P/SGTA401', 'one moved on');
  await S.look(stateOne); await S.look(stateOne);
  await put(two, 'P/SGTA401', 'two moved on');
  await S.start({ root: two, origin: B });
  assert.deepEqual(await saves(two), { 'P/SGTA401': 'one moved on' });
  await put(two, 'P/SGTA401', 'two again');
  await put(one, 'P/SGTA401', 'one again');
  await S.look(stateOne); await new Promise(r => setTimeout(r, 5)); await S.look(stateOne);
  await S.start({ root: two, origin: B });
  assert.deepEqual(backups(), ['two moved on', 'two again']);
});
