# Conditional steer: deliver only while the run waits on background work

Date: 2026-12-02. Work item W1104. Client: Paseo fork PR 5 (WesleyMFrederick/paseo#5), review finding 2.
Design method: codebase-design `SKILL.md` and `DESIGN-IT-TWICE.md` (cc-workflows-plugin `.agents/skills/codebase-design/`).

## Baseline

- Paseo releases a queued user message as an RPC `steer` while omp reports `agent_end {isTerminal:false, awaitingAsyncWork:true}` (run paused, only background jobs or child agents can wake it).
- Paseo decides from its cached state. If a job finishes while the `steer` is in transit, omp has already resumed the model, and the steer interrupts that live run (it fires the steering-arrival signal that ends a `wait`, and joins the next model call). Paseo cannot take it back.
- omp `steer` takes no condition: `packages/coding-agent/src/modes/rpc/rpc-types.ts` (`{type:"steer"; message; images?}`), and `dispatchOrderedUserInput` in `rpc-mode.ts` calls `session.steer` unconditionally.

## Ideal

A client can ask omp to queue a steer only if the run is still paused on background work at the moment of queueing; otherwise omp refuses with a typed result and nothing changes.

## Designs

### A (chosen): a condition flag on `steer`

`{type:"steer", message, images?, onlyWhileAwaitingBackgroundWork: true}`. omp checks the paused-awaiting predicate synchronously right before it pushes the message onto the steering queue (after image normalization and the vision-description await), so no job completion can slip between check and enqueue. `ready` advertises `supportsConditionalSteer: true`; clients send the flag only then, because older omp ignores unknown fields and would steer unconditionally.

Response with the flag: `data:{queued:true}` or `data:{queued:false, reason:"not_awaiting_background_work"|"handled_locally"|"cancelled"}`. Without the flag the response is unchanged.

- Depth: one boolean on an existing command; the predicate lives in `AgentSession` next to the run-pause logic that already computes it (`#checkRun`, `#wakeSources`).
- Locality: session enqueue point, RPC dispatch, wire tables.

### B: compare-and-set on a run epoch

`agent_end`/`agent_pause` would carry a run/loop epoch; `steer` would carry `ifEpoch`. omp refuses if the epoch moved.

- Catches A-B-A (job ends, model runs, pauses again) — but that case is harmless: the run is again only waiting, so delivery is what the client wants.
- Wider: a new field on events, epoch tracking in Paseo, and the epoch still has to be checked at the same enqueue point. More surface for no extra correctness.

### C: send `follow_up` instead of `steer`

A follow-up queued while the run is paused also schedules the idle drain at once, so it resumes the run the same way and races the same way. Rejected.

## Recommendation

A. Same atomic check point as B, a smaller interface, and it matches the state omp already announces.

Falsify-by (set before the run): a session test that pauses on a gated job, completes the job (result queued, or resume started), then sends a conditional steer, must see it refused with nothing queued; the same with the job completing while the steer's image is being prepared. If either queues the message, the design fails. Baseline: on the base commit the plain steer queues in both cases.

## Contract agreed with the client

Recorded on 2026-12-02 with the Paseo owner; its design doc section "omp conditional steer contract" mirrors this. Paseo maps `queued:true` to accepted, `not_awaiting_background_work` and `cancelled` (and any unknown reason) to keep-queued, `handled_locally` to delivered.
