---
name: reviewphin-docs
description: Create, rewrite, fact-check, or update ReviewPhin documentation, official website copy, docs navigation, examples, diagrams, setup guides, CLI/provider/storage/deployment docs, README links, and docs contribution guidance. Use whenever Codex works on docs content, public product copy, migrated Markdown docs, or documentation quality checks for ReviewPhin.
user-invocable: true
disable-model-invocation: false
---

# ReviewPhin Docs

Help operators and maintainers understand what ReviewPhin will do, what they can change and how to tell whether it worked. Use the shortest explanation that preserves those details.

## Workflow

1. Identify the reader's question and the decision they need to make. Check the answer against the repository and observed behavior.
2. Put the explanation on the page where the reader makes that decision. Link to it from other pages.
3. Answer the question in the opening sentences. Explain the visible result before the mechanism. Let readers choose their task before introducing options and exceptions.
4. Walk through a realistic example. When settings interact, keep the example fixed, change one setting at a time and show what changes and what stays the same.
5. Check the result as a first-time reader. Can they predict what happens next, recognize success and recover from a likely mistake? Revise the first point where they would have to guess.

## Voice and structure

- Use everyday verbs and short headings that name the reader's goal. Keep one idea per paragraph. Cut filler, sales language and details that don't affect the next decision.
- Use the reader's words first. Introduce a product term only when they need it to recognize a command, field or message. Explain it there in one short sentence.
- Show where to act, what to enter and what to expect. Explain placeholders before copyable commands. Make separate alternatives clear so readers don't run both.
- For a warning or error, say what happened, what was affected and what the reader can do next. Verify that the remedy works for that situation.
- Prefer "merge request or pull request" when content applies to both.
- Avoid internal type names, class names, and implementation details in beginner and task pages.
- Keep exact command names, environment variables, file paths, and API terms accurate in reference pages.
- Reserve humor for places where it fits naturally. Keep setup, reference and troubleshooting direct.

## Ordering rules

- List GitLab first in navigation, examples, and comparison tables.
- Give GitHub and custom providers equal structure and depth where they are supported.
- For storage, put SQLite first where it is the simplest or default path, then Flotiq, then custom adapters.
- Do not make ReviewPhin sound GitLab-only when a concept applies across platforms.

## Choose an aid that answers the question

Start with what the reader needs to understand. If one sentence is enough, use it. A useful visual lets the reader answer a question more easily than the surrounding prose alone.

| Reader's question                                  | Useful aid                                                                                                                                |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| What happens next? Where does the decision happen? | A short flow diagram with labeled branches and outcomes.                                                                                  |
| What changes if I choose a different setting?      | A worked before-and-after example or an interactive control that updates the result. In Markdown, show concrete cases and their outcomes. |
| Which option fits my task?                         | A compact comparison table with the differences that matter to the decision.                                                              |
| How does a quantity change over time?              | A graph with labeled units, verified data and a sentence explaining the takeaway.                                                         |
| What should I see after running this?              | A terminal walkthrough with a copyable command and the relevant output.                                                                   |
| Where do I click?                                  | An annotated screenshot. Use a short captioned recording when the sequence matters.                                                       |

For interacting settings, a list of rules alone makes the reader work out the result. Show the outcome of a change, including an unaffected case when scope matters. Trim prose that repeats the visual.

## Visual and static-site rules

- Check that the page can render the chosen format. Keep labels readable on narrow screens. Give diagrams a text equivalent and keep essential steps available without playing media.
- Provide reduced-motion behavior for animations.
- Do not depend on server APIs for docs interactions.
- Keep no-JavaScript fallbacks where practical, especially for core setup guidance.
- Label interactive controls, support keyboard use and test each outcome against the product. Make it clear when an example leaves real settings untouched.
- Use `frontend-design` alongside this skill for homepage and visual-heavy docs components.
- Keep visuals consistent with the current color palette and typography.

## Fact-checking

- Check commands, flags, example output and environment variables against `src/cli.ts`, configuration and tests. Verify file paths and links.
- Check routes against `src/app.ts` and route tests.
- Check GitLab and GitHub behavior against platform source and tests.
- Check storage docs against storage contracts, adapters, and migrations.
- Check Docker/deployment docs against `Dockerfile`, `docker-compose.yml`, chart files, and CI.
- Flag unsupported claims. Include an assumption on the page only when it changes what the reader should do.

Use the `schema-verification-skill` alongside this skill for storage contract, schema, migration, or persisted type documentation.

## Model collaboration

When the user requests multiple models for a guide, prefer GPT-6.3-Astra for a plain-language draft and Claude Fable 5.2 for an editorial pass on likely questions, mistakes and recovery. Respect the user's model choices. A single writer can perform both passes. Check the final wording against the source after editing.
