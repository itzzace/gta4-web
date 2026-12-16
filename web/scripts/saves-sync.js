// The game's saves kept in the server's saves folder too (serve.py's
// /host/file/saves), so every address the game is opened at has the same
// ones: browser storage (OPFS, whose root is the engine's LibertyRecomp
// folder) is per origin, so localhost:8765 and localhost:8766 each had their
// own. Before the engine starts, the folder's saves come in (a different copy
// here is kept on the server first, in saves/.from-browser), this browser's
// own go out, and ones deleted at another address since the last sync are
// deleted here; then every change is sent, looked for every few seconds. Off
// when the server doesn't keep saves (Wi-Fi mode, an older serve.py).
(() => {
  const kFolder = 'saves';
  const kState = 'saves-on-disk.json';  // (path -> {size, hash} both sides had at the last sync)
  const kLookEvery = 5000;

  // --- what goes which way (no browser or server: tested on its own) ---

  const same = (a, b) => !!a && !!b && a.size === b.size && a.hash === b.hash;

  // The server's saves are all looked at (start decides each one); this
  // browser's own go out, unless the server had them at the last sync, doesn't
  // now, and they haven't changed here since: deleted elsewhere. An empty
  // folder is a new one (a release unzipped next to the old, the folder
  // cleared), not "everything deleted": then nothing is deleted here.
  // `synced`: path -> {size, hash}, or null when not known (an older state file).
  function planStart(local, remote, synced) {
    const plan = { pull: [...remote.keys()].sort(), push: [], removeLocal: [] };
    for (const path of [...local.keys()].sort()) {
      if (remote.has(path) || !safePath(path)) continue;
      const base = synced.get(path);
      const deletedElsewhere = remote.size > 0 && synced.has(path) && (base == null || same(base, local.get(path)));
      (deletedElsewhere ? plan.removeLocal : plan.push).push(path);
    }
    return plan;
  }

  // New or changed (size or hash) and gone, between two looks (path -> {size, hash}).
  function diff(before, now) {
    const changes = { put: [], remove: [] };
    for (const [path, file] of [...now].sort()) {
      const old = before.get(path);
      if (!old || old.size !== file.size || old.hash !== file.hash) changes.put.push(path);
    }
    for (const path of [...before.keys()].sort()) if (!now.has(path)) changes.remove.push(path);
    return changes;
  }

  // A path from the server that stays below the saves folder: relative, no
  // "." or ".." parts, no backslashes, no hidden files (the server's backups).
  function safePath(path) {
    return typeof path === 'string' && path !== '' && !path.startsWith('/') && !path.includes('\\') &&
           path.split('/').every(part => part !== '' && !part.startsWith('.'));
  }

  // (one folder per backup, so a later one doesn't replace an earlier one)
  const backupPath = (path, when = new Date()) =>
    '.from-browser/' + when.toISOString().replace(/[:.]/g, '-') + '/' + path;
  const url = path => '/host/file/saves/' + path.split('/').map(encodeURIComponent).join('/');

  // (FNV-1a: enough to notice a save changed, with its size)
  function hash(bytes) {
    let h = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193);
    return h >>> 0;
  }

  // "<size>\t<path>" lines -> path -> size
  function parseListing(text) {
    const files = new Map();
    for (const line of text.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const path = line.slice(tab + 1);
      if (safePath(path)) files.set(path, Number(line.slice(0, tab)));
    }
    return files;
  }

  // --- the browser's storage ---

  async function folder(root, parts, create) {
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
    return dir;
  }

  async function fileHandle(root, path, create) {
    const parts = path.split('/');
    const name = parts.pop();
    return (await folder(root, parts, create)).getFileHandle(name, { create });
  }

  async function read(root, path) {
    return new Uint8Array(await (await (await fileHandle(root, path, false)).getFile()).arrayBuffer());
  }

  async function write(root, path, bytes) {
    const writable = await (await fileHandle(root, path, true)).createWritable();
    await writable.write(bytes);
    await writable.close();
  }

  async function remove(root, path) {
    const parts = path.split('/');
    const name = parts.pop();
    await (await folder(root, parts, false)).removeEntry(name);
  }

  // Every file below `dir`: path -> {size, hash}. One that can't be read now
  // (the engine has it open) is left out of `files` and named in `busy`.
  async function scan(dir, prefix = '', files = new Map(), busy = new Set()) {
    for await (const [name, handle] of dir.entries()) {
      const path = prefix + name;
      if (handle.kind === 'directory') {
        await scan(handle, path + '/', files, busy);
        continue;
      }
      try {
        const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
        files.set(path, { size: bytes.length, hash: hash(bytes) });
      } catch (e) {
        busy.add(path);
      }
    }
    return { files, busy };
  }

  async function loadSynced(root) {
    try {
      const saved = JSON.parse(new TextDecoder().decode(await read(root, kState)));
      // (an older state file: only the paths)
      if (Array.isArray(saved)) return new Map(saved.map(path => [path, null]));
      return new Map(Object.entries(saved));
    } catch (e) {
      return new Map();
    }
  }

  const saveSynced = (root, synced) =>
    write(root, kState, new TextEncoder().encode(JSON.stringify(Object.fromEntries([...synced].sort()))));

  // --- the server ---

  function server(origin) {
    const at = path => new URL(path, origin).toString();
    return {
      async list() {
        const response = await fetch(at('/host/list/saves'), { cache: 'no-store' });
        return response.ok ? parseListing(await response.text()) : null;
      },
      async get(path) {
        const response = await fetch(at(url(path)), { cache: 'no-store' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return new Uint8Array(await response.arrayBuffer());
      },
      async put(path, bytes) {
        const response = await fetch(at(url(path)), { method: 'PUT', body: bytes });
        if (!response.ok) throw new Error('HTTP ' + response.status);
      },
      async remove(path) {
        const response = await fetch(at(url(path)), { method: 'DELETE' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
      },
    };
  }

  // --- the sync ---

  // Brings the server's saves in and sends it this browser's; resolves with
  // what's there afterwards (for watch), or null when the server doesn't keep
  // saves. `log` gets a line per thing worth saying.
  async function start({ root, origin, log = () => {} }) {
    const host = server(origin);
    let remote;
    try {
      remote = await host.list();
    } catch (e) {
      remote = null;
    }
    if (!remote) {
      log("the server doesn't keep saves; they stay in this browser only");
      return null;
    }
    const saves = await folder(root, [kFolder], true);
    const { files: local, busy } = await scan(saves);
    const synced = await loadSynced(root);
    const plan = planStart(local, remote, synced);
    let pulled = 0, pushed = 0, removed = 0;
    let backedUp = 0;
    for (const path of plan.pull) {
      try {
        const bytes = await host.get(path);
        const file = { size: bytes.length, hash: hash(bytes) };
        const mine = local.get(path), base = synced.get(path);
        if (same(mine, file)) {
          // (the same both sides)
        } else if (mine && same(file, base)) {
          // Changed only here since the last sync (saved just before the tab
          // closed, or while the folder wasn't kept): this copy goes out.
          await host.put(path, await read(saves, path));
          pushed++;
          synced.set(path, mine);
          continue;
        } else {
          // Changed only on disk, or new here: the folder's comes in. When it
          // changed on both sides, this copy is kept on the server first.
          if ((mine && !same(mine, base)) || busy.has(path)) {
            await host.put(backupPath(path), await read(saves, path));
            backedUp++;
          }
          await write(saves, path, bytes);
          pulled++;
        }
        local.set(path, file);
        busy.delete(path);
        synced.set(path, file);
      } catch (e) {
        log(`couldn't bring save ${path} in from disk: ${e.message || e}`);
      }
    }
    for (const path of plan.push) {
      try {
        await host.put(path, await read(saves, path));
        synced.set(path, local.get(path));
        pushed++;
      } catch (e) {
        local.delete(path);  // (so watch sends it)
      }
    }
    for (const path of plan.removeLocal) {
      try {
        await remove(saves, path);
        local.delete(path);
        synced.delete(path);
        removed++;
      } catch (e) {}
    }
    if (backedUp) log(`${backedUp} save(s) changed both here and on disk: this browser's copy is in saves/.from-browser`);
    try { await saveSynced(root, synced); } catch (e) {}
    log(`saves kept on disk too (${pulled} in, ${pushed} out, ${removed} deleted elsewhere)`);
    return { root, saves, host, local, synced, pending: new Map(), log };
  }

  // One look: what changed since the last goes to the server, once it reads
  // the same two looks in a row (not while the engine is still writing it).
  // (A save the engine has open, or one that couldn't be sent, is tried again
  // next time.) Resolves with what was sent and removed.
  async function look(state) {
    const { files: now, busy } = await scan(state.saves);
    for (const path of busy) if (state.local.has(path)) now.set(path, state.local.get(path));
    for (const path of [...now.keys()]) if (!safePath(path)) now.delete(path);
    const changes = diff(state.local, now);
    const pending = state.pending || (state.pending = new Map());
    for (const path of [...pending.keys()]) if (!changes.put.includes(path)) pending.delete(path);
    const settled = [];
    for (const path of changes.put) {
      if (same(pending.get(path), now.get(path))) settled.push(path);
      else pending.set(path, now.get(path));
    }
    changes.put = settled;
    if (!changes.put.length && !changes.remove.length) return changes;
    for (const path of changes.put) {
      try {
        await state.host.put(path, await read(state.saves, path));
        state.local.set(path, now.get(path));
        state.synced.set(path, now.get(path));
        pending.delete(path);
      } catch (e) {
        state.log(`couldn't keep save ${path} on disk; trying again`);
      }
    }
    for (const path of changes.remove) {
      try {
        await state.host.remove(path);
        state.local.delete(path);
        state.synced.delete(path);
      } catch (e) {}
    }
    try { await saveSynced(state.root, state.synced); } catch (e) {}
    return changes;
  }

  function watch(state, every = kLookEvery) {
    let looking = false;
    return setInterval(async () => {
      if (looking) return;
      looking = true;
      try { await look(state); } catch (e) {} finally { looking = false; }
    }, every);
  }

  const api = { planStart, diff, safePath, backupPath, url, hash, parseListing, start, look, watch };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else self.SavesSync = api;
})();
