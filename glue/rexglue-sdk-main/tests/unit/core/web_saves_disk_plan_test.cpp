/**
 * Unit tests for the web port's saves-on-disk plan (web/web_saves_disk_plan.h):
 * what comes in from the server's saves folder, what goes out, and what a
 * later look finds changed.
 */

#include <set>
#include <string>
#include <vector>

#include <catch2/catch_test_macros.hpp>

#include "web/web_saves_disk_plan.h"

using namespace gta4web::saves_disk;
using Paths = std::vector<std::string>;

TEST_CASE("Web saves plan: the server's files come in", "[web][saves]") {
  const LocalFiles local{{"A/profile/SGTA401", {10, 1}}};
  const RemoteFiles remote{{"A/profile/SGTA401", 12}, {"A/profile/SGTA402", 8}};
  const StartPlan plan = PlanStart(local, remote, {});
  CHECK(plan.pull == Paths{"A/profile/SGTA401", "A/profile/SGTA402"});
  CHECK(plan.push.empty());
  CHECK(plan.remove_local.empty());
}

TEST_CASE("Web saves plan: the browser's own go out the first time", "[web][saves]") {
  // (saves made before the server kept them, or with an older serve.py)
  const LocalFiles local{{"A/profile/SGTA401", {10, 1}}, {"A/profile/63E83FFF", {4, 2}}};
  const StartPlan plan = PlanStart(local, {}, {});
  CHECK(plan.pull.empty());
  CHECK(plan.push == Paths{"A/profile/63E83FFF", "A/profile/SGTA401"});
  CHECK(plan.remove_local.empty());
}

TEST_CASE("Web saves plan: deleted at another address, deleted here", "[web][saves]") {
  const LocalFiles local{{"A/profile/SGTA401", {10, 1}}, {"A/profile/SGTA403", {10, 3}}};
  const RemoteFiles remote{{"A/profile/SGTA401", 10}};
  const std::set<std::string> synced{"A/profile/SGTA401", "A/profile/SGTA403"};
  const StartPlan plan = PlanStart(local, remote, synced);
  CHECK(plan.pull == Paths{"A/profile/SGTA401"});
  CHECK(plan.push.empty());
  CHECK(plan.remove_local == Paths{"A/profile/SGTA403"});
}

TEST_CASE("Web saves diff: new, changed and gone files", "[web][saves]") {
  const LocalFiles before{{"same", {1, 1}}, {"changed", {2, 2}}, {"resized", {3, 3}}, {"gone", {4, 4}}};
  const LocalFiles now{{"same", {1, 1}}, {"changed", {2, 9}}, {"resized", {5, 3}}, {"new", {6, 6}}};
  const Changes changes = Diff(before, now);
  CHECK(changes.put == Paths{"changed", "new", "resized"});
  CHECK(changes.remove == Paths{"gone"});
  CHECK(Diff(now, now).put.empty());
  CHECK(Diff(now, now).remove.empty());
}

TEST_CASE("Web saves paths: only ones below the saves folder", "[web][saves]") {
  CHECK(SafePath("A/profile/SGTA401"));
  CHECK(SafePath("545407F2/profile/E0000123/SGTA4 01"));
  CHECK_FALSE(SafePath(""));
  CHECK_FALSE(SafePath("/etc/passwd"));
  CHECK_FALSE(SafePath("../outside"));
  CHECK_FALSE(SafePath("A/../../outside"));
  CHECK_FALSE(SafePath("A/./B"));
  CHECK_FALSE(SafePath("A//B"));
  CHECK_FALSE(SafePath("A/"));
  CHECK_FALSE(SafePath("A\\B"));
  CHECK_FALSE(SafePath(".from-browser/A"));
  CHECK_FALSE(SafePath("A/.hidden"));
}

TEST_CASE("Web saves URLs and backups", "[web][saves]") {
  CHECK(Escape("A/profile/SGTA4 01") == "A/profile/SGTA4%2001");
  CHECK(Escape("a%b?c#d") == "a%25b%3Fc%23d");
  CHECK(BackupPath("A/profile/SGTA401") == ".from-browser/A/profile/SGTA401");
  CHECK_FALSE(SafePath(BackupPath("A")));  // (never synced back)
}
