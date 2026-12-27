---
name: plans
description: Use when writing a plan in a project's docs/plans/, changing one, or building a phase of one. Read it before starting, not after.
---

# Plans

**A new plan starts from [`template.md`](template.md)**, keeping its order and
its standing lines word for word. A plan written before it keeps its own
shape when changed.

**A plan lives in the project it was asked for in**, whichever projects it
covers. It is `docs/plans/{name}.md` until it cannot be read whole in one go,
then a directory of that name: its decisions and parameters move to
`decisions.md` first, then each phase to `phase-{number}-{title}.md`, and the
rest stays in `README.md`, whose Status table links to each phase's file. Its
Ran, Read and Sources go to `evidence.md`, opened only for the entries a phase
cites.

**The opening tells no history.** Progress is the Status table's, and what
changed on the way sits under the decision or the phase it changed.

**A fully built plan is a record**: a later change leaves its lines alone, even
where they name what it replaced.

**A project shown as an example is not in the plan's scope**: it sets the scale
and the cases the design has to hold.

**A decision keeps its number**: one reopened is amended where it stands, with
the date, and a new one takes the next. Once one is chosen, every line that
follows from it is rewritten.

**Writing or changing a plan asks nothing**: an open choice, and every
alternative found, goes in its Decisions as scored options, asked when the
phase it governs is built.

**A phase is whole**: what it touches, its tests, its doc lines and its check
sit under it, so whoever builds it reads all of the plan but the other phases.

**Every claim says how it is known**: the file or source it names, or `(Ran)`
or `(Read)` with an entry in that section, or `⚠ verify` until it has one. A
`⚠ verify` tried since is struck through where it stands, followed by what it
showed, so its number still points at it.

**A plan that says a built phase is committed is the caller asking for it**:
commit the phase when it is finished, unless they hold it.

**Before building the first phase, ask once**: whether to commit each phase
as it is finished, and whether to go on to the next phase alone or wait. The
answers go in How to work through it.

**An item needing the caller's decision while they are away is skipped**: leave
its change out whole, report it under the phase, and go on with what does not
depend on it.

**Name the phase when starting it, or asking to**: its number, its title, and a
very short brief of what it delivers.

**End a finished phase's report with how many are built** out of the plan's
total, as "6 of 19 phases built". The count is read off the Status table,
leaving out a phase not taken.

**Compact between phases.** Where the caller chose to be asked before the next
phase, stop and ask them to compact. Where the next is begun alone, go on and
leave it to automatic compaction.
