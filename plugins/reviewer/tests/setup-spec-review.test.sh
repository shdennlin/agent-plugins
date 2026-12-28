#!/usr/bin/env bash
# Test for scripts/setup-spec-review.sh: spec file discovery, manifest, run dir root, error codes.
#   bash plugins/reviewer/tests/setup-spec-review.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../scripts/setup-spec-review.sh"
command -v jq >/dev/null 2>&1 || { echo "skip: jq not installed"; exit 0; }
fail() { echo "ASSERT FAIL: $*" >&2; exit 1; }
[[ -f "$SCRIPT" ]] || fail "script not found: $SCRIPT"
# A caller's own records folder must never be written to or pruned by this test.
unset AGENTIC_REVIEWER_DIR

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
git -C "$TMP" init -q -b main; TMP="$(git -C "$TMP" rev-parse --show-toplevel)"
mkdir -p "$TMP/openspec/changes/add-x/specs/b" "$TMP/openspec/changes/add-x/specs/a" "$TMP/openspec/changes/add-x/mockups"
printf '# p\n' >"$TMP/openspec/changes/add-x/proposal.md"
printf '# d\n' >"$TMP/openspec/changes/add-x/design.md"
printf '# a\n' >"$TMP/openspec/changes/add-x/specs/a/spec.md"
printf '# b\n' >"$TMP/openspec/changes/add-x/specs/b/spec.md"
printf '<html>' >"$TMP/openspec/changes/add-x/mockups/x.html"

# 1. a directory: every .md under it, nested, sorted; non-md files ignored
out="$("$SCRIPT" --working-dir "$TMP" openspec/changes/add-x)" || fail "dir run failed"
files="$(jq -r '.files|join(",")' <<<"$out")"
[[ "$files" == "openspec/changes/add-x/design.md,openspec/changes/add-x/proposal.md,openspec/changes/add-x/specs/a/spec.md,openspec/changes/add-x/specs/b/spec.md" ]] || fail "files (got $files)"
[[ "$(jq -r .mode <<<"$out")" == "spec" ]] || fail "mode spec"
[[ "$(jq -r .file_count <<<"$out")" == "4" ]] || fail "file_count 4"
run="$(jq -r .run_dir <<<"$out")"
[[ "$run" == "$TMP/.agentic-reviewer/runs/"* ]] || fail "run dir under .agentic-reviewer/runs (got $run)"
[[ -f "$run/manifest.json" ]] || fail "manifest written"
[[ ! -e "$run/diff.patch" ]] || fail "no diff.patch in spec mode"
[[ "$(jq -r .mode "$run/manifest.json")" == "spec" ]] || fail "manifest.mode"
[[ "$(jq -r .working_directory "$run/manifest.json")" == "$TMP" ]] || fail "manifest.working_directory"
[[ "$(jq -r '.spec_paths|join(",")' "$run/manifest.json")" == "openspec/changes/add-x" ]] || fail "manifest.spec_paths as given"
[[ "$(jq -r '.files|length' "$run/manifest.json")" == "4" ]] || fail "manifest.files"
[[ -n "$(jq -r .created "$run/manifest.json")" ]] || fail "manifest.created"
[[ "$(jq -r .run_id "$run/manifest.json")" == "$(basename "$run")" ]] || fail "run_id = basename"
[[ -f "$TMP/.agentic-reviewer/runs/.gitignore" ]] || fail "runs .gitignore"
head -1 "$TMP/.agentic-reviewer/README.md" | grep -qx "<!-- agentic-reviewer records -->" || fail "records folder marker written"
# 1b. a project that still has legacy records keeps its runs there
L="$(mktemp -d)"; git -C "$L" init -q -b main; L="$(git -C "$L" rev-parse --show-toplevel)"; mkdir -p "$L/openspec/reviews"; : >"$L/openspec/reviews/history.jsonl"; printf '# s\n' >"$L/spec.md"
outL="$("$SCRIPT" --working-dir "$L" spec.md)" || fail "legacy run failed"
[[ "$(jq -r .run_dir <<<"$outL")" == "$L/openspec/reviews/runs/"* ]] || fail "legacy records keep openspec/reviews/runs"
rm -rf "$L"

# 2. a single file, absolute path → one relative entry
out2="$("$SCRIPT" --working-dir "$TMP" "$TMP/openspec/changes/add-x/design.md")" || fail "file run failed"
[[ "$(jq -r '.files|join(",")' <<<"$out2")" == "openspec/changes/add-x/design.md" ]] || fail "single file (got $(jq -c .files <<<"$out2"))"

# 3. two paths, duplicates collapse
out3="$("$SCRIPT" --working-dir "$TMP" openspec/changes/add-x/design.md openspec/changes/add-x)" || fail "two paths failed"
[[ "$(jq -r '.file_count' <<<"$out3")" == "4" ]] || fail "duplicates collapse (got $(jq -c .files <<<"$out3"))"

# 4. a missing path → exit 2 naming it
set +e; err="$("$SCRIPT" --working-dir "$TMP" openspec/changes/nope 2>&1 >/dev/null)"; rc=$?; set -e
[[ "$rc" == "2" ]] || fail "missing path exit 2 (got $rc)"
[[ "$err" == *"openspec/changes/nope"* ]] || fail "missing path named (got: $err)"

# 5. no path → usage error 1; portable repo → .agentic-reviewer/runs
set +e; "$SCRIPT" --working-dir "$TMP" >/dev/null 2>&1; rc=$?; set -e
[[ "$rc" == "1" ]] || fail "no path exit 1 (got $rc)"
P="$(mktemp -d)"; git -C "$P" init -q -b main; P="$(git -C "$P" rev-parse --show-toplevel)"; printf '# s\n' >"$P/spec.md"
out5="$("$SCRIPT" --working-dir "$P" spec.md)" || fail "portable run failed"
[[ "$(jq -r .run_dir <<<"$out5")" == "$P/.agentic-reviewer/runs/"* ]] || fail "portable root"
rm -rf "$P"
# 6. `..`, `.` and the repository root itself resolve to clean repo-relative paths
out6="$("$SCRIPT" --working-dir "$TMP/openspec/changes/add-x/specs" ..)" || fail ".. run failed"
[[ "$(jq -r '.files|join(",")' <<<"$out6")" == "openspec/changes/add-x/design.md,openspec/changes/add-x/proposal.md,openspec/changes/add-x/specs/a/spec.md,openspec/changes/add-x/specs/b/spec.md" ]] || fail ".. resolves cleanly (got $(jq -c .files <<<"$out6"))"
out7="$("$SCRIPT" --working-dir "$TMP/openspec/changes/add-x" . ./proposal.md)" || fail ". run failed"
[[ "$(jq -r .file_count <<<"$out7")" == "4" ]] || fail ". and ./file dedupe against the directory (got $(jq -c .files <<<"$out7"))"
out8="$("$SCRIPT" --working-dir "$TMP" "$TMP")" || fail "repo root run failed"
[[ "$(jq -r .file_count <<<"$out8")" == "4" ]] || fail "the repository root is a valid spec path (got $(jq -c .files <<<"$out8"))"
# 9. Records outside the checkout: a linked worktree keeps its records in the main checkout
L="$(mktemp -d)"; L="$(cd "$L" && pwd -P)"; mkdir "$L/main"; git -C "$L/main" init -q -b main
printf '# s\n' >"$L/main/spec.md"; git -C "$L/main" add -A; git -C "$L/main" -c user.email=t@t -c user.name=t commit -q -m s
git -C "$L/main" worktree add -q -b feat "$L/wt"
out9="$("$SCRIPT" --working-dir "$L/wt" spec.md 2>"$L/err.txt")" || fail "linked worktree: setup failed: $(cat "$L/err.txt")"
[[ "$(jq -r .run_dir <<<"$out9")" == "$L/main/.agentic-reviewer/runs/"* ]] || fail "linked worktree: run dir in the main checkout (got $(jq -r .run_dir <<<"$out9"))"
[[ "$(jq -r '.files|join(",")' <<<"$out9")" == "spec.md" ]] || fail "linked worktree: the worktree's spec is listed"
# 10. a legacy records folder that is a symlink out of the repo: refused, never pruned
G="$L/legacy"; mkdir "$G"; git -C "$G" init -q -b main; printf '# s\n' >"$G/spec.md"
OUT3="$(mktemp -d)"; printf '{}\n' >"$OUT3/history.jsonl"; mkdir -p "$OUT3/runs/20260101T000000Z-victim"
mkdir "$G/openspec"; ln -s "$OUT3" "$G/openspec/reviews"
if REVIEWER_KEEP_RUNS=0 "$SCRIPT" --working-dir "$G" spec.md >/dev/null 2>"$L/err3.txt"; then fail "symlinked legacy records folder must be refused"; fi
grep -q "runs directory resolves outside the repository" "$L/err3.txt" || fail "symlinked legacy records folder is reported (got: $(cat "$L/err3.txt"))"
[[ -d "$OUT3/runs/20260101T000000Z-victim" ]] || fail "prune followed a symlinked legacy records folder"
rm -rf "$L" "$OUT3"
echo "ok: setup-spec-review (dir discovery, single file, dedupe, missing path, usage, portable root, linked worktree)"
