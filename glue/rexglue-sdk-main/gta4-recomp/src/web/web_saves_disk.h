// [web port] The saves kept in a folder on the computer the page is served
// from (web_saves_disk.cpp), so every address the game is opened at has the
// same ones.
#pragma once

#include <filesystem>

namespace gta4web {

// Brings the server's saves into `saves` (the browser's folder) and sends it
// the ones it doesn't have, then watches `saves` and sends every change.
// `state` remembers what the server had, between visits. Nothing happens
// (the saves stay in the browser only) when the server doesn't keep saves:
// an older serve.py, or Wi-Fi mode.
void SyncSavesWithDisk(const std::filesystem::path& saves, const std::filesystem::path& state);

}  // namespace gta4web
