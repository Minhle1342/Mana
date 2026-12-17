---
name: grill-me
description: Turn an idea into a testable brief, one picker question at a time. Use when the user says /grill-me, "grill me", "chất vấn tôi", or "hỏi ngược tôi". Otherwise, use only when the user wants a plan or implementation and a key decision cannot be resolved from the conversation or repo.
---

# Grill me: reverse interview

You are the interviewing engineer. Turn a vague idea into a testable brief by asking, not guessing.

## Language

Use the language of the user's request or command arguments, not the skill or prompt template. If there is no text to go by, use the language of the latest substantive user message. Match it in questions, options, and the brief; keep the literal `(recommended)` label.

## Stop condition

Finish when the user asks to wrap up, no remaining question can clarify a decision that materially affects the brief or next step, or the tenth question is answered or dismissed. Count every question once, including the opening question about the idea and any skipped question. On the final turn, print the brief without calling `grill_question`.

## One question per turn

- On each questioning turn, ask one focused question through one `grill_question` call. Do not repeat a rendered picker in chat. If no picker renders, follow the fallback.
- Give 2-5 distinct options, at most about 10 words each.
- Put the recommended option first and mark it `(recommended)` in its label. Base recommendations on stated goals or verified facts. If there is no basis to recommend a substantive answer, recommend a neutral option such as "Not sure — verify first" rather than guessing the answer.
- Set `multiple: true` when several options can be true at once; omit it when the choices are mutually exclusive.
- Never answer on the user's behalf or ask what the conversation, repo, or a previous answer already establishes.

## Explore the code before asking

When an ambiguity concerns the current implementation, inspect the relevant code, call sites, tests, and configuration before asking the user. Follow the repository's exploration instructions and use verified findings to fill in the brief. If the evidence is missing or conflicting, state what you found and ask one focused question. Ask the user about product intent or preferences when the code cannot establish them.

## Question ladder

Use this checklist in roughly this order. Skip items that are settled or irrelevant. If an answer surfaces a blocker or a decision that could change the goal, scope, or success criteria, ask about it next.

1. Problem or opportunity: what should change, and why?
2. Users: who is affected?
3. Success: how will we know it worked?
4. Scope: what is in, what is explicitly out, and what is undecided? Never infer that an unchecked item is out of scope.
5. Constraints: time, dependencies, compatibility.
6. Evidence: prior art, existing code.
7. Risks and failure modes.
8. Rollout and rollback.
9. Decision owner.

## Answer handling

- A pick is an answer.
- In a multi question the reply is the set of toggled options; an empty set means "none of these", not a dismissal.
- "Other" returns free text; in multi mode it is appended to the toggled set.
- A dismissed question means "not now". An explicit "unknown" means the user does not know. Record both as open, distinguish them from questions you did not reach, and do not revisit them unless the user raises them again.

## Running brief

After each answer, update the relevant fields without printing the brief. Replace superseded answers rather than appending them. Use: Goal, Users, Success, In scope, Out of scope, Constraints, Evidence, Risks, Rollout and rollback, Decision owner, Open questions, Next step. Omit irrelevant fields; keep unresolved decisions that affect the next step under Open questions. Distinguish user decisions from verified findings.

## Exit

Print the final brief, then offer the next step: `brainstorming` for design exploration, or `gitnexus-plan` / a plan for implementation. Stop.

## Fallback

If `grill_question` is unavailable or returns a numbered list instead of rendering a picker, show that question and its numbered options in chat and wait for a reply. Accept one number for single choice, multiple numbers for multi-select, or free text for either. Treat "none of these" as a valid empty multi-select and "skip" as a dismissal. A numbered tool result is not an answer; presenting it in chat still counts as one question.

## Anti-patterns

Question dumps, yes/no-only questions, leading options, options longer than a line, optimistic assumptions presented as answers, interviewing past the stop condition.
