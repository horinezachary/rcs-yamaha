# Yamaha Console module

A Rack Control Surface module for Yamaha digital mixers (CL/QL, TF, DM3, DM7, Rivage PM); see README.md.
Built like the other module repos (rcs-led-processor-module, rcs-EventMaster): SDK linked from a
rack-control-surface checkout, signed releases on every merge to master (the default branch).

## Working agreement

Features go on a branch and a pull request. Zac reviews, then merges. Title PRs `feat: ...` for features and
`fix: ...` for fixes; the title decides the version bump.

## Real consoles

Yamaha consoles are live show equipment and belong to the audio engineer. Reading from them is fine. **Ask
Zac before sending any command to a real desk** (any RCP `set`, `ssrecall_ex`/`ssrecallt_ex`, or anything
else that changes the desk). Develop against the simulator (`src/sim`, `npm run sim`).

The desk is the source of truth: config and state hold only the module's own settings; start, restore and
reconnect only read; commands go out only on an operator action with Allow controls on.
