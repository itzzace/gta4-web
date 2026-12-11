// [web port] The saves in the browser's storage (OPFS) are per origin, so
// localhost:8765 and localhost:8766 would each have their own. They're kept
// in the server's saves folder too (serve.py's /host/file/saves): brought in
// at start, and every change sent while the game runs, looked for every few
// seconds. What goes which way is web_saves_disk_plan.h.
#include "web_saves_disk.h"

#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <fstream>
#include <set>
#include <string>
#include <thread>
#include <vector>

#include <emscripten/console.h>
#include <emscripten/em_js.h>
#include <zlib.h>

#include "web_host_files.h"
#include "web_saves_disk_plan.h"

namespace fs = std::filesystem;

// (synchronous requests, on a worker; the URL made whole from the page's
// origin, as web_host_files.cpp's)
EM_JS(int, rex_web_saves_get, (const char* url, uint8_t* out, int capacity), {
  try {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", new URL(UTF8ToString(Number(url)), self.location.origin).toString(), false);
    xhr.responseType = "arraybuffer";
    xhr.send();
    if (xhr.status < 200 || xhr.status >= 300) return -1;
    const bytes = new Uint8Array(xhr.response);
    if (bytes.length <= capacity) HEAPU8.set(bytes, Number(out));
    return bytes.length;
  } catch (e) {
    return -1;
  }
});

EM_JS(int, rex_web_saves_send, (const char* method, const char* url, const uint8_t* data, int size), {
  try {
    const xhr = new XMLHttpRequest();
    xhr.open(UTF8ToString(Number(method)), new URL(UTF8ToString(Number(url)), self.location.origin).toString(), false);
    // (a copy: the heap is shared memory, which a request can't send)
    xhr.send(size > 0 ? HEAPU8.slice(Number(data), Number(data) + size) : new Uint8Array(0));
    return xhr.status >= 200 && xhr.status < 300 ? 0 : -1;
  } catch (e) {
    return -1;
  }
});

namespace gta4web {

namespace {

using namespace saves_disk;

constexpr auto kLookEvery = std::chrono::seconds(5);

// (the console directly: this starts before the game's logging, as web_startup.cpp)
void Log(const std::string& message) { emscripten_out(("web: " + message).c_str()); }

std::string Url(const std::string& path) { return "/host/file/saves/" + Escape(path); }

bool ReadFile(const fs::path& path, std::vector<uint8_t>& out) {
  std::ifstream in(path, std::ios::binary);
  if (!in) return false;
  out.assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
  return true;
}

bool WriteFile(const fs::path& path, const std::vector<uint8_t>& data) {
  std::error_code ec;
  fs::create_directories(path.parent_path(), ec);
  std::ofstream out(path, std::ios::binary | std::ios::trunc);
  return out && out.write(reinterpret_cast<const char*>(data.data()), std::streamsize(data.size()));
}

uint32_t Crc(const std::vector<uint8_t>& data) { return uint32_t(crc32(0, data.data(), uInt(data.size()))); }

LocalFiles Scan(const fs::path& saves) {
  LocalFiles files;
  std::error_code ec;
  for (auto it = fs::recursive_directory_iterator(saves, ec); !ec && it != fs::recursive_directory_iterator();
       it.increment(ec)) {
    if (!it->is_regular_file(ec)) continue;
    std::vector<uint8_t> data;
    if (!ReadFile(it->path(), data)) continue;
    files[fs::relative(it->path(), saves, ec).generic_string()] = {data.size(), Crc(data)};
  }
  return files;
}

// The server's saves folder: false when it doesn't keep one.
bool ListRemote(RemoteFiles& remote) {
  std::string text;
  if (!Request("GET", "/host/list/saves", &text)) return false;
  size_t at = 0;
  while (at < text.size()) {
    size_t end = text.find('\n', at);
    if (end == std::string::npos) end = text.size();
    const std::string line = text.substr(at, end - at);
    if (const size_t tab = line.find('\t'); tab != std::string::npos) {
      const std::string path = line.substr(tab + 1);
      if (SafePath(path)) remote[path] = std::strtoull(line.c_str(), nullptr, 10);
    }
    at = end + 1;
  }
  return true;
}

bool Get(const std::string& path, uint64_t size, std::vector<uint8_t>& data) {
  data.resize(size_t(size));
  int n = rex_web_saves_get(Url(path).c_str(), data.data(), int(data.size()));
  if (n > int(data.size())) {  // (changed since it was listed)
    data.resize(size_t(n));
    n = rex_web_saves_get(Url(path).c_str(), data.data(), int(data.size()));
  }
  if (n < 0 || n > int(data.size())) return false;
  data.resize(size_t(n));
  return true;
}

bool Put(const std::string& path, const std::vector<uint8_t>& data) {
  return rex_web_saves_send("PUT", Url(path).c_str(), data.data(), int(data.size())) == 0;
}

bool Delete(const std::string& path) { return rex_web_saves_send("DELETE", Url(path).c_str(), nullptr, 0) == 0; }

std::set<std::string> LoadSynced(const fs::path& state) {
  std::set<std::string> synced;
  std::ifstream in(state);
  for (std::string line; std::getline(in, line);)
    if (!line.empty()) synced.insert(line);
  return synced;
}

void SaveSynced(const fs::path& state, const std::set<std::string>& synced) {
  std::ofstream out(state, std::ios::trunc);
  for (const std::string& path : synced) out << path << '\n';
}

// Every few seconds: what changed in the browser's folder goes to the server.
// (One that couldn't be sent is tried again the next time.)
void Watch(fs::path saves, fs::path state, LocalFiles last, std::set<std::string> synced) {
  for (;;) {
    std::this_thread::sleep_for(kLookEvery);
    const LocalFiles now = Scan(saves);
    const Changes changes = Diff(last, now);
    if (changes.put.empty() && changes.remove.empty()) continue;
    for (const std::string& path : changes.put) {
      std::vector<uint8_t> data;
      if (!ReadFile(saves / path, data) || !Put(path, data)) {
        Log("couldn't keep save " + path + " on disk; trying again");
        continue;
      }
      last[path] = {data.size(), Crc(data)};
      synced.insert(path);
    }
    for (const std::string& path : changes.remove) {
      if (!Delete(path)) continue;
      last.erase(path);
      synced.erase(path);
    }
    SaveSynced(state, synced);
  }
}

}  // namespace

void SyncSavesWithDisk(const fs::path& saves, const fs::path& state) {
  RemoteFiles remote;
  if (!ListRemote(remote)) {
    Log("the server doesn't keep saves; they stay in this browser only");
    return;
  }
  std::error_code ec;
  fs::create_directories(saves, ec);
  LocalFiles local = Scan(saves);
  std::set<std::string> synced = LoadSynced(state);
  const StartPlan plan = PlanStart(local, remote, synced);

  int pulled = 0, pushed = 0, removed = 0;
  for (const std::string& path : plan.pull) {
    std::vector<uint8_t> data;
    if (!Get(path, remote.at(path), data)) {
      Log("couldn't bring save " + path + " in from disk");
      continue;
    }
    auto it = local.find(path);
    const Local file{data.size(), Crc(data)};
    if (it != local.end() && it->second == file) {
      synced.insert(path);
      continue;
    }
    // (a different copy in the browser: kept on the server before it's replaced)
    std::vector<uint8_t> mine;
    if (it != local.end() && ReadFile(saves / path, mine) && !Put(BackupPath(path), mine)) {
      Log("couldn't back up this browser's " + path + "; leaving it");
      continue;
    }
    if (!WriteFile(saves / path, data)) continue;
    local[path] = file;
    synced.insert(path);
    pulled++;
  }
  for (const std::string& path : plan.push) {
    std::vector<uint8_t> data;
    if (!ReadFile(saves / path, data) || !Put(path, data)) {
      local.erase(path);  // (so the watcher sends it)
      continue;
    }
    synced.insert(path);
    pushed++;
  }
  for (const std::string& path : plan.remove_local) {
    fs::remove(saves / path, ec);
    local.erase(path);
    synced.erase(path);
    removed++;
  }
  SaveSynced(state, synced);
  Log("saves kept on disk too (" + std::to_string(pulled) + " in, " + std::to_string(pushed) + " out, " +
      std::to_string(removed) + " deleted elsewhere)");

  // (from what was there after this, so changes made from here on - the
  // display settings seeding next, the game's saves - are sent)
  std::thread(Watch, saves, state, std::move(local), std::move(synced)).detach();
}

}  // namespace gta4web
