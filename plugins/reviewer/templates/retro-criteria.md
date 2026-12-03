<!-- Read by the retro-analyst agent (agents/retro-analyst.md). Generic on purpose: no spec tool or project names. -->
# Retro criteria

## Question classes (facet `instructions`)

Classify each question the spec review asked by what answering it needed. Read the question, its options and the
findings it settled; do not use which option was picked to decide the class.

- **A — scope or design decision.** The answer depends on what the owner wants: scope, risk appetite, whether another
  component may change, which of two valid designs to keep. The author could not have known it without asking.
- **B — defect a careful author could find alone.** The answer needed no owner input: a premise that contradicts the
  code or a measurement, a self-contradiction, an acceptance check that cannot pass, an omission. Design bugs count,
  not only wording.
- **C — process question or reviewer error.** A question about the review itself, or a finding that was not real.

**Premise** is a subset of A: which components or services the change may modify, its Non-goals, which change owns a
piece shared with another open change (a script, a resolver, a config key), or a risk the owner chose to accept.
A premise asked at spec review means it was not asked before the spec was written.

**Edge rule.** When one question bundles A and B findings, classify it by the finding the chosen answer turned on. When
you cannot tell, give the class you lean to and set `edge: true`.

**Re-asked.** A question is re-asked when an earlier question or an earlier run already settled the same decision
(an accepted risk reported again, a premise fixed earlier in the run asked again). Name the earlier one.

## Attribution

Every finding you report goes to exactly one target:

| What you see | Target |
|---|---|
| A real defect a careful author could have found alone | `project-instructions` |
| A decision that depends on the owner, asked only at spec review | `project-instructions` (it should be asked before the spec is written) |
| A decided thing reported again, the same issue reported twice, or a finding the user called not real | `reviewer` |
| One entry point (a slash command or prompt) whose sessions are often corrected or redone | `entry-point` |
| Only the owner could decide it, and it could not have been asked earlier | `none` (nothing to fix) |

A suggestion names the file it would change when one is known (`target_path`), for example the project's agent
instructions file, the spec review rules file, or the reviewer's own prompt. It proposes; it never edits.
