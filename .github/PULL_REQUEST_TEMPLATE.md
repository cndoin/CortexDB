## What changed

<!-- One paragraph. What was wrong, or what was added, and why it matters. -->

## How it was verified

<!--
This is the section a reviewer reads first. "Tests pass" is not verification -- say which test, and what it
would have caught.
-->

- [ ] `npm run typecheck` clean
- [ ] `npm test` passes (state the count)
- [ ] A test exists that would have failed before this change

If this touches retrieval:

- [ ] `npm run benchmark` run, tier-A table pasted below
- [ ] Any movement explained, and every baseline checked for the same movement

```
paste tier-A table here
```

## Does it fake anything?

- [ ] No number in this change is estimated, assumed, or carried over from another commit
- [ ] Any measurement I could not take is marked `BLOCKED` or `EXPERIMENTAL` rather than filled in

## Does it lower a bar?

- [ ] No test was deleted or weakened; if one was corrected, the commit message says why it was wrong
- [ ] No acceptance criterion was relaxed

## Notes for the reviewer

<!-- Anything that looks wrong but is deliberate. Point it out rather than leaving it to be rediscovered. -->
