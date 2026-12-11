// [web port] What keeping the saves on disk does (web_saves_disk.cpp), apart
// from the browser and the server so it can be tested natively: which files
// come in from the server's saves folder at start, which go out, and what
// changed in the browser since the last look.
//
// The server's folder is the one every address shares (browser storage is
// per origin: localhost:8765 and localhost:8766 each have their own), so it
// wins at start. A file only the browser has goes out, unless the server had
// it at the last sync and doesn't now: then it was deleted from another
// address, and goes here too.
#pragma once

#include <cctype>
#include <cstdint>
#include <map>
#include <set>
#include <string>
#include <vector>

namespace gta4web::saves_disk {

// A file in the browser's saves folder, by its path below it.
struct Local {
  uint64_t size = 0;
  uint32_t crc = 0;
  bool operator==(const Local& other) const { return size == other.size && crc == other.crc; }
};
using LocalFiles = std::map<std::string, Local>;
// The server's listing: path -> size.
using RemoteFiles = std::map<std::string, uint64_t>;

struct StartPlan {
  std::vector<std::string> pull;          // the server's: written into the browser
  std::vector<std::string> push;          // only the browser's: written to the server
  std::vector<std::string> remove_local;  // deleted from another address since the last sync
};

inline StartPlan PlanStart(const LocalFiles& local, const RemoteFiles& remote, const std::set<std::string>& synced) {
  StartPlan plan;
  for (const auto& [path, size] : remote) plan.pull.push_back(path);
  for (const auto& [path, file] : local) {
    if (remote.count(path)) continue;
    (synced.count(path) ? plan.remove_local : plan.push).push_back(path);
  }
  return plan;
}

struct Changes {
  std::vector<std::string> put;     // new or changed
  std::vector<std::string> remove;  // gone
};

inline Changes Diff(const LocalFiles& before, const LocalFiles& now) {
  Changes changes;
  for (const auto& [path, file] : now) {
    auto it = before.find(path);
    if (it == before.end() || !(it->second == file)) changes.put.push_back(path);
  }
  for (const auto& [path, file] : before)
    if (!now.count(path)) changes.remove.push_back(path);
  return changes;
}

// A path from the server that stays below the saves folder: relative, no
// "." or ".." parts, no backslashes, no hidden files (the server keeps its
// backups in hidden folders).
inline bool SafePath(const std::string& path) {
  if (path.empty() || path.front() == '/' || path.find('\\') != std::string::npos) return false;
  size_t at = 0;
  while (at <= path.size()) {
    size_t end = path.find('/', at);
    if (end == std::string::npos) end = path.size();
    if (end == at || path[at] == '.') return false;
    at = end + 1;
  }
  return true;
}

// Where a browser's copy goes on the server when the server's replaced it at
// start (hidden: not listed, so never synced back).
inline std::string BackupPath(const std::string& path) { return ".from-browser/" + path; }

// A path's characters as a URL's (the server unquotes them).
inline std::string Escape(const std::string& path) {
  static const char kHex[] = "0123456789ABCDEF";
  std::string out;
  for (unsigned char c : path) {
    if (std::isalnum(c) || c == '/' || c == '-' || c == '_' || c == '.' || c == '~') {
      out += char(c);
    } else {
      out += '%';
      out += kHex[c >> 4];
      out += kHex[c & 15];
    }
  }
  return out;
}

}  // namespace gta4web::saves_disk
