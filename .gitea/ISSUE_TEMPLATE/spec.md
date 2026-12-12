---
name: Spec
about: A feature cut into contracts, each one saying how it is tested. Reviewed here, in the issue.
title: ""
labels:
  - Kind/Feature
---

<!--
Each comment says what its section is for: delete it once the section is written.
Write what the person sees and how it is proved, not how it is coded.
How a spec is reviewed and approved: the private to-do list.
-->

## Why

<!--
The problem as it is today: who meets it, on which screen or route, what it costs them.
What was observed, with its date and where (a project on dev, a trace, a the private design log entry),
not what is supposed.
-->

## What changes for the person

<!-- A walk through the finished feature: what they do and what they see, in order. -->

## What it builds on

<!--
The the private design log entries it relies on or supersedes, by name (*The plan and its gate*).
The files and routes it touches. Anything outside this repo: the cluster's GitOps repo, the edge, a release,
a cost per use.
-->

## Contracts

<!--
The feature in slices, in build order. Each contract is built, tested and merged alone, as one
pull request, and leaves the app working. A small feature is one contract.
Copy the block below for each one.
-->

### Contract 1: …

<!-- The title is what is true once it is merged. -->

- **Does:** …
  <!-- The behaviour, as someone using the app or calling the route would state it. -->
- **Does not:** …
  <!-- The limits set on purpose: what a reader would expect and this leaves out. -->
- **How to test**
  - **Automated:** …
    <!-- Each check to add, as the sentence it asserts, and its file: `test/<name>.test.ts` when it
    needs no server, a step of `scripts/check-preview.ts` when it needs a real pod or a browser. -->
  - **By hand:** …
    <!-- Numbered steps at the issue's own address, https://is-<N>.ab-dev.example.net (its worktree,
    live, while it is in development: the private to-do list), run before the merge, and what must be seen
    after each. A step that must be seen on `main` after the merge names dev,
    https://apps-builder.dev.example.net, and says so.
    "None: contract N's steps cover it" when this one has nothing a person can reach yet. -->
  - **Paid run:** none
    <!-- Or: the model, the message sent, what to read in the trace, and the ceiling in dollars. -->
  - **Must still pass:** `bun run test`
    <!-- Add `bun run check` when server/, template/, scripts/ or deploy/ change, and
    `deploy/build-images.sh dev` when an image or template/bun.lock changes. -->
- [ ] **Done when:** …
  <!-- One sentence a third party can check without reading the code. Ticked when the contract's
  pull request is merged. -->

## Not in this spec

<!-- What was considered and left out, each with its reason. What should come back later gets an issue of its own. -->

## Open questions

<!--
Numbered, each with the answer proposed and what it would change. The owner answers in a comment
("1: yes. 2: no, because …"); the answer is then written into the sections above and the question
struck through here. A spec is approved only when none is open. "None." when there is none.
-->

1. …? **Proposed:** …, because …
