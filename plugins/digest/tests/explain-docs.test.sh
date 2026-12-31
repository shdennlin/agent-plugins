#!/usr/bin/env bash
# Consistency checks for the explain command, skill, agents and README: the few statements that
# must agree across files and that a prompt edit can silently break. Text checks only; they do
# not run any model.
#
#   bash plugins/digest/tests/explain-docs.test.sh
set -euo pipefail

D="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CMD="$D/commands/explain.md"
SKILL="$D/skills/explain/SKILL.md"
AGENT="$D/agents/explain-agent.md"
CODEX="$D/skills/explain/explain-agent.md"
README="$D/README.md"
SCRIPT="$D/scripts/classify-target.sh"

fail() { echo "ASSERT FAIL: $*" >&2; exit 1; }

# 1. The heredoc that feeds the script uses a terminator no user text will contain: a bare ARGS
#    line in a multi-line argument would otherwise end it early and run the rest in the shell.
grep -n "^ARGS$\|<<'ARGS'" "$CMD" "$SCRIPT" && fail "bare ARGS heredoc terminator still present"
grep -q "<<'DIGEST_EXPLAIN_ARGS_9f3a'" "$CMD" || fail "command must use the unique heredoc terminator"

# 3. The PR number handed to gh has no '#': in a shell, '#42' starts a comment and gh would show the
#    current branch's PR instead.
for f in "$AGENT" "$CODEX"; do
  grep -q 'without the `#`' "$f" || fail "$f must say the gh PR number has no #"
done

# 4. Card mode writes no file, so the Claude agent's Behavior must not write the HTML unconditionally.
grep -q 'When Output mode is `html`, write to' "$AGENT" || fail "agent Behavior must scope the file write to html mode"

# 4b. The file goes to the script's output_dir (--out > $EXPLAIN_DIGEST_DIR > .digest/explain), never
#     to the project root: every writer names the directory the script resolved.
grep -q '`<output_dir>/explain-' "$CMD" || fail "conversation mode must write into output_dir"
[[ "$(grep -c '    Output directory: <output_dir' "$CMD")" == "2" ]] || fail "both dispatch prompts must pass Output directory"
for f in "$AGENT" "$CODEX"; do
  grep -q '<Output directory>/explain-' "$f" || fail "$f must write into the Output directory"
done
grep -n 'PROJECT_ROOT/explain-\|<project-root>/explain-' "$CMD" "$AGENT" "$CODEX" "$SKILL" "$README" \
  && fail "an explainer path still points at the project root"
grep -q 'EXPLAIN_DIGEST_DIR' "$README" && grep -q 'EXPLAIN_DIGEST_DIR' "$SKILL" || fail "README and SKILL must name EXPLAIN_DIGEST_DIR"

# 5. The command stops, with a message, when a branch target has nothing to compare.
grep -q 'has no changes against' "$CMD" || fail "command needs the no-changes stop for a branch target"
grep -q 'No base branch' "$CMD" || fail "command needs the no-base stop for a branch target"

# 6. The migration note admits that tags, short hashes and HEAD~n are no longer branches.
grep -q -- '--as branch' "$README" || fail "README migration note must mention --as branch"
grep -q -- '-e` / `--export' "$README" || grep -q -- '`-e`' "$README" || fail "README must mention the -e error"

# 7. HTML is the default for every target and --print is the way to get the answer in chat: the
#    old card-default wording must be gone and every file must know --print.
for f in "$CMD" "$SKILL" "$README" "$SCRIPT"; do
  grep -q -- '--print' "$f" || fail "$f must document --print"
done
grep -n -i -E 'card in chat|chat card|unless `html`' "$CMD" "$SKILL" "$README" "$SCRIPT" "$AGENT" "$CODEX" \
  && fail "a file still says change targets default to a chat card"
grep -n 'card | html' "$CMD" "$SKILL" "$AGENT" "$CODEX" && fail "Output mode must be html | print, not card | html"
for f in "$CMD" "$SKILL" "$AGENT" "$CODEX"; do
  grep -q 'html | print\|html` or `print\|`print`' "$f" || fail "$f must name the print output mode"
done

# 8. Every flag's short form is documented where the flags are listed.
for s in '-t, --teach' '-p, --print' '-a, --as'; do
  grep -q -- "$s" "$SCRIPT" || fail "$SCRIPT must list '$s'"
done
for s in '-t|--teach' '-p|--print' '-a|--as'; do
  for f in "$CMD" "$README"; do
    grep -q -F -- "$s" "$f" || fail "$f must list '$s' in the usage line"
  done
done

# 9. --html / -H were removed: no file may list or praise them, and the README migration says why.
grep -n -F -e '-H, --html' -e '-H|--html' "$CMD" "$SKILL" "$README" && fail "a file still lists the removed --html / -H flag"
grep -n -i -E 'html. is accepted|--html. also works|accepted so 2\.x|means the same' "$CMD" "$SKILL" "$README" "$SCRIPT" \
  && fail "a file still says --html is accepted"
grep -q 'HTML is already the default' "$README" || fail "README migration must say HTML is already the default"

# 10. The HTML template is the C3 spec: constraints, content floor, a concrete avoid list, free form,
#     and it says the result is checked by the script.
TEMPLATE="$D/templates/html-explainer.md"
for needle in 'Expand all' 'Where to focus' 'a risk level' 'check-explainer.sh' 'Yours (suggestions'; do
  grep -q -F -- "$needle" "$TEMPLATE" || fail "template must contain '$needle'"
done
# The avoid list gives a concrete example of a card inside a card, not just the rule.
grep -q -i 'a box per item inside a `<details>`' "$TEMPLATE" || fail "template must name a box inside a <details> as a card inside a card"
# The old prescriptions it replaces must be gone: the accent-stripe diffstat strip, the fixed skeleton, the footer label.
grep -n -i -E 'left border|generated by digest|class="hero"|filerow' "$TEMPLATE" && fail "template still prescribes the old skeleton or accent stripe"
[[ "$(wc -l <"$TEMPLATE" | tr -d ' ')" -lt 80 ]] || fail "template should stay short (under 80 lines)"

# 11. Whoever writes an HTML file must run the checker and fix what it reports.
for f in "$AGENT" "$CODEX" "$CMD" "$SKILL"; do
  grep -q 'check-explainer.sh' "$f" || fail "$f must tell the writer to run check-explainer.sh"
done
for f in "$AGENT" "$CODEX"; do
  grep -q -i 'fix' "$f" && grep -q -- '--numstat' "$f" || fail "$f must say to fix what the checker reports and pass --numstat for change targets"
done

# 12. Version 3.4.0 in both manifests, and the README admits the python3 dependency.
[[ "$(jq -r .version "$D/.claude-plugin/plugin.json")" == "3.4.0" ]] || fail "plugin.json must be 3.4.0"
[[ "$(jq -r '.plugins[] | select(.name=="digest") | .version' "$D/../../.claude-plugin/marketplace.json")" == "3.4.0" ]] \
  || fail "marketplace.json digest entry must be 3.4.0"
grep -q 'python3' "$README" || fail "README must name python3 as a requirement of the checker"
grep -q 'check-explainer' "$README" || fail "README must mention the explainer checker"

# 13. SKILL.md stays a slim Codex entry point: the flags have one list (the script's --help), the
#     always-loaded description is short, and what only Codex needs (Process, Teach mode) is still there.
[[ "$(wc -c <"$SKILL" | tr -d ' ')" -lt 4800 ]] || fail "SKILL.md should stay under 4800 bytes, it is $(wc -c <"$SKILL" | tr -d ' ')"
desc_len="$(sed -n '/^description:/p' "$SKILL" | head -1 | wc -c | tr -d ' ')"
[[ "$desc_len" -lt 330 ]] || fail "SKILL.md description should stay under 330 characters, it is $desc_len"
[[ "$(grep -c '^| `-' "$SKILL" || true)" == "0" ]] || fail "SKILL.md must not carry its own flag table"
grep -q 'classify-target.sh --help' "$SKILL" || fail "SKILL.md must point to classify-target.sh --help as the list of flags"
grep -q '^## Teach mode' "$SKILL" && grep -q '^## Process' "$SKILL" || fail "SKILL.md must keep its Process and Teach mode sections"
sed -n '/^description:/p' "$SKILL" | head -1 | grep -q -i 'branch' && sed -n '/^description:/p' "$SKILL" | head -1 | grep -q -i 'PR' \
  || fail "the description must still name branch and PR so the skill triggers on them"

# 14. The narrow-window rule says how to fit (own scrolling container, no hidden overflow on the page, whole
#     words in table cells) and the template covers diagram labels, which the checker cannot verify.
grep -q 'overflow-x: auto' "$TEMPLATE" || fail "template must say wide content sits in an overflow-x: auto container"
grep -q -i 'never put `overflow: hidden`' "$TEMPLATE" || fail "template must forbid overflow hidden on html and body"
grep -q -i 'keep their words whole' "$TEMPLATE" || fail "template must say table cells keep their words whole"
grep -q -i 'clear of lines' "$TEMPLATE" || fail "template must say diagram labels stay clear of lines"

# 15. A forked explain must follow the whole agent prompt, including the checking step. A hand-written list
#     of sections goes stale the moment a section is added, so the fork prompt says "everything below".
grep -n -E 'follow its Input, Behavior' "$CMD" && fail "the fork prompt lists agent sections by name; it must say everything below the frontmatter"
grep -q 'everything below its frontmatter' "$CMD" || fail "the fork prompt must tell the fork to follow everything below the agent's frontmatter"

# 16. Prompt wording that came out of review of generated pages: risk only for a change, a diagram must earn
#     its place, and inline code has to be allowed to wrap on a phone.
grep -q -i 'for a change how risky' "$TEMPLATE" || fail "the conclusion must ask for risk only for a change"
grep -q -i 'show something the text cannot' "$TEMPLATE" || fail "template must say diagrams and tables have to show something the text cannot"
grep -q -i 'inline `code`' "$TEMPLATE" && grep -q -i 'may wrap' "$TEMPLATE" || fail "template must say long paths and inline code may wrap"

# 17. The template says what color, highlight and evidence grades mean, what every page must contain, and
#     that the language defaults to English; the checker and the render check are named where they are used.
for needle in '`--ok`' '<mark>' 'weakest link' 'What I did not verify' 'How to verify' 'jump links' ':focus-visible' \
              'color-scheme' 'English unless' 'check-render.sh' '`measured`' '`inferred`'; do
  grep -q -F -- "$needle" "$TEMPLATE" || fail "template must contain '$needle'"
done
[[ "$(wc -l <"$TEMPLATE" | tr -d ' ')" -lt 80 ]] || fail "template should stay under 80 lines, it has $(wc -l <"$TEMPLATE" | tr -d ' ')"
for f in "$AGENT" "$CODEX"; do
  grep -q 'check-render.sh' "$f" || fail "$f must mention the optional render check"
  grep -q 'English unless' "$f" || fail "$f must say pages are in English unless the user asked otherwise"
  grep -q '`measured`' "$f" || fail "$f must ask for evidence grades"
done
grep -q 'check-render.sh' "$CMD" || fail "the command must pass on and mention the render checker"
grep -q 'check-render.sh' "$SKILL" || fail "SKILL.md must mention the render checker"
grep -q 'check-render.sh' "$README" && grep -q -i 'chrome' "$README" || fail "README must mention the render check and that Chrome is optional"

# 18. The narrow-window rule for tables: every table in its own scroll container and whole paths in cells.
grep -q -F 'Every table sits in its own container' "$TEMPLATE" || fail "template must say every table sits in its own overflow-x container"
grep -q -F 'white-space: nowrap' "$TEMPLATE" || fail "template must say code inside table cells uses white-space: nowrap"

# 19. A change explainer is checked against the TARGET branch, so the writer passes --ref.
for f in "$AGENT" "$CODEX" "$TEMPLATE"; do
  grep -q -- '--ref' "$f" || fail "$f must tell the writer to pass --ref <target> to the checker"
done

# 20. What the review of the whole branch found in the prompts and the template.
for f in "$AGENT" "$CODEX"; do
  grep -q -F -- 'gh api --paginate' "$f" || fail "$f: the PR file list must be paginated (gh pr view --json files stops at 100 files)"
  grep -q -F -- 'core.quotepath=off' "$f" || fail "$f: git diff --numstat must run with core.quotepath=off so non-ASCII paths are not quoted"
  grep -q -i 'exit code 5' "$f" || fail "$f: the writer must know exit code 5 means the checker itself failed"
  grep -c -i 'at most two' "$f" | grep -q -E '^[2-9]' || fail "$f: both the checker and the render loop must be capped at two rounds"
done
for needle in 'another language'; do
  grep -q -F -- "$needle" "$TEMPLATE" || fail "template must contain '$needle'"
done

# 21. The template carries the readability rules and the content a reader needs in one pass: the palette
#     floor the checker enforces, focus style as a must-hold, and the content the checker
#     only warns about (topics for a change, the state evidence floor).
for needle in '97%' 'about 16% to 20%' '`:focus-visible`' 'downstream consumers' \
              'breaking changes' 'questions for the author' '<pre>' 'short hash' 'How to verify'; do
  grep -q -F -- "$needle" "$TEMPLATE" || fail "template must contain '$needle'"
done
grep -q -F '## Must hold' "$TEMPLATE" && grep -q -F '## The page must say' "$TEMPLATE" && grep -q -F '## Yours' "$TEMPLATE" \
  || fail "template must keep the three sections: Must hold, The page must say, Yours"

# 21b. Every writer (page or --print) knows the three things a reader asks for: the difference as a before/after,
#      a bug told through to its fix, and repo-relative paths. The page spec has the detail.
for f in "$AGENT" "$CODEX" "$TEMPLATE"; do
  grep -q -i 'before/after' "$f" || fail "$f must ask for a before/after"
  grep -q -i 'repo-relative' "$f" || fail "$f must ask for repo-relative paths"
  grep -q -i 'root cause → fix' "$f" || fail "$f must carry a bug through to its fix"
  grep -q -i 'proposed' "$f" || fail "$f must say an unimplemented fix is labelled proposed"
done
grep -q 'before-after.html' "$TEMPLATE" || fail "template must list the before-after component"
[[ "$(grep -c '    Display directory: <output_label' "$CMD")" == "2" ]] || fail "both dispatch prompts must pass Display directory"

# 22. The reference stylesheet the template points to exists, and every text color in it reaches 7:1 against the
#     surface it sits on, in both modes (the template promises this, and the checker pins pages to these tokens).
STYLE="$D/templates/html-explainer-style.css"
[[ -f "$STYLE" ]] || fail "the reference stylesheet html-explainer-style.css must sit next to the template"
grep -q -F 'html-explainer-style.css' "$TEMPLATE" || fail "the template must point to html-explainer-style.css"
python3 -I - "$STYLE" <<'PY' || fail "a text color in html-explainer-style.css is below 7:1"
import re, sys
css = open(sys.argv[1], encoding="utf-8").read()
light_css, dark_css = css.split("@media", 1)
def tokens(b): return dict(re.findall(r"--([\w-]+)\s*:\s*(#[0-9a-fA-F]{6})", b))
def lum(h):
    f = lambda c: c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (int(h[i:i + 2], 16) / 255 for i in (1, 3, 5))
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
def ratio(a, b):
    x, y = sorted((lum(a), lum(b)), reverse=True)
    return (x + 0.05) / (y + 0.05)
pairs = [("ink", "bg"), ("muted", "bg"), ("accent", "bg"), ("ok", "bg"), ("warn", "bg"), ("bad", "bg"), ("ink", "panel"),
         ("muted", "panel"), ("accent", "panel"), ("ink", "hl"),
         # evidence labels are outline pills: their text sits on the page and on panels
         ("m-ink", "bg"), ("r-ink", "bg"), ("i-ink", "bg"), ("m-ink", "panel"), ("r-ink", "panel"), ("i-ink", "panel"),
         # code blocks are a deep inset on --code
         ("kw", "code"), ("str", "code"), ("com", "code"), ("num", "code"), ("ink", "code")]
# diff lines and highlighted lines (components) carry code tokens and the +/- markers on their own backgrounds
pairs += [(f, b) for b in ("add-bg", "del-bg", "hl-line") for f in ("ink", "kw", "str", "com", "num", "ok", "bad")]
bad = []
for mode, block in (("light", light_css), ("dark", dark_css)):
    t = tokens(block)
    bad += ["%s %s/%s %.2f" % (mode, a, b, ratio(t[a], t[b])) for a, b in pairs if ratio(t[a], t[b]) < 7]
if bad:
    print("below 7:1: " + "; ".join(bad), file=sys.stderr)
    sys.exit(1)
PY

# 23. Components: each file in templates/components is listed in the template's index, says when to use it and how
#     it reads with scripts off, and the template forbids scripts that are not a component's.
COMPDIR="$D/templates/components"
[[ -d "$COMPDIR" ]] || fail "templates/components must exist"
n=0
for f in "$COMPDIR"/*.html; do
  n=$((n + 1)); b="$(basename "$f")"
  grep -q -F -- "\`$b\`" "$TEMPLATE" || fail "the template's component index must list $b"
  grep -q 'use when:' "$f" && grep -q 'without JS:' "$f" || fail "$b must say when to use it and how it reads without JS"
done
[[ "$n" -ge 9 ]] || fail "expected at least 9 components, found $n"
grep -q -F 'Scripts only from the components' "$TEMPLATE" || fail "the template must say scripts come only from the components"
grep -q 'verbatim:' "$COMPDIR/code-diff.html" && grep -q -F 'copied verbatim from the diff' "$TEMPLATE" \
  || fail "code-diff.html and the template must say diff lines are copied verbatim"

echo "ok: explain-docs"
