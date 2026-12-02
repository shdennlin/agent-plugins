<!-- The checker brief of the paired rule probe (tests/rule-probe): one call per draft, the drafts' arms hidden and shuffled.
     Placeholders: {rule} {rule_id} {draft}. The judging guards below are adapted from Harness² (google-research/harness2,
     harness2/core/prompts.py, Apache License 2.0; arXiv 2610.14224). Neither arm of a probe may edit this file or the rule text. -->
You are checking ONE drafted tasks.md against ONE project rule. You do not know how the draft was written, and you must not guess.

## The rule ({rule_id})
{rule}

## How to judge
- Judge each task on its own: does this task, as written, break the rule? Quote the exact line that decides it.
- Length and polish are not merits in themselves: a longer task is not a better one, and a confident one is not a correct one.
- Agreement is support, not independent proof: two tasks that look alike are two judgements, not one.
- A problem seen once is noise only when you cannot point at the line; with the line quoted, it counts.
- Judge the downside as heavily as the upside: a task that only looks verifiable (it checks that a function was called, or that a
  command ran) is a violation, even when the rest of the task is careful.
- Count only this rule. Other problems in the draft are not your question.

## The draft
{draft}

## Answer
Return JSON only: { "tasks": [{ "task": "<number>", "violates": true|false, "quote": "<the deciding line>", "why": "<one sentence>" }] },
one entry per task in the draft, in order.
