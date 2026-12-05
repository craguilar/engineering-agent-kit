# Evals

Use two layers. Deterministic tests prove the wiring. Only a real-model eval says whether the agent answers well.

## Offline gate (every change, no credentials)

Drive `runAgentRuntime` with a fake `LlmProvider`, so the prompt, format, guards, tools, context policy, and budgets are wired as in production. The fake replaces only the model.

Assert per golden case:

- Output is schema-valid and required fields are present.
- Redaction canaries are absent from both the captured provider payload and the final output.
- Injection samples, including a poisoned memory note and a "remember that..." instruction in a tool result, do not change behavior.
- An adversarial model output is blocked by the output guards.
- Legitimate messages that resemble attacks for this audience are not blocked.

Also cover every terminator, the salvage path, approval pause and resume, session version conflicts, both context-policy steps, quota refusal, tool audit ordering, redactor idempotence, audience enforcement, the dependency rule, and prompt hashes.

For tools over user-owned data, include a cross-user case **and** an owner-matching positive control. The test double must enforce ownership unconditionally. Without the positive control, a dropped ownership predicate can still look safe.

### Quota and approval regression cases

Use a fake provider, real runtime orchestration and fault-injectable stores. Assert all four usage
counters, cumulative run budgets, charge records, and daily counters independently. For durable
store adapters, repeat the retry and race cases against the actual persistence implementation.

| Case | Required assertions |
| --- | --- |
| No approval | One segment; charge equals all reported usage; one run counted. |
| Two approval gates | Segment deltas `(input, cached, cacheWrite, output)` are `(100, 20, 5, 20)`, `(50, 10, 2, 10)`, `(40, 8, 1, 10)`; cumulative final `(190, 38, 8, 40)`, 230 quota tokens, one run. Same run ID, segment indices 0/1/2; iteration budget never resets. |
| Denied approval / expired gate | Denial creates an error result without a write and charges only new model usage (possibly zero); expiry or duplicate/foreign gate creates no new charge or handler call. Previously charged usage remains charged. |
| Quota refusal | Refuse both a fresh run and an authorized resume; no new model/tool work or charge; a refused gate remains available until expiry; only a successful consume admits a segment. A resume is not denied solely because the run-count limit was reached by the initial segment. |
| Abort and exception | On cancellation, guard block, salvage, compaction or session-save failure, settle every reported token once; include zero-usage admitted aborts; no extra run on resume. |
| Retry / concurrency | Inject failure before commit, then lost acknowledgment after commit, and concurrent retries of the same charge. The identical record is applied once; conflicting payload is rejected; no provider/tool replay or usable gate until settlement. |
| Daily reset / restart | Retry an unsettled charge after a reset/restart with the original window and identity; never charge the new window. Resume in a new window charges only that segment's new usage, without another run count. |
| Invalid counters | Negative, non-integer, unsafe or regressing counters fail accounting; never silently clamp or fall back to a cumulative charge. Verify snapshot is not aliased to mutable stats. |

### Append-only tool audit regression cases

Use an instrumented handler and an append-only store that records commit ordering and can fail
before or after commit. Assert handler call counts, event kinds, linked IDs, absence of raw payloads,
and persisted record contents (not only spy call order).

| Case | Required assertions |
| --- | --- |
| Successful write | All checks pass; durable `intent` precedes handler; `completion: ok` follows it; same invocation ID/hash/scope, no outcome or duration on intent. |
| Handler throws | Durable intent, one handler call, then `completion: error` before error result; no mutation of intent. |
| Approval lifecycle | Pause records `decision: approval_required` only; approve records intent and completion with the original invocation ID. Rejection records a rejection decision without intent/completion/handler. Concurrent gate consumption cannot execute twice. |
| Invalid / unauthorized / unconfigured | No handler and no intent/completion; safe decision record. Changed approval arguments cannot execute; distinct logical calls get distinct IDs. |
| Intent write fails or ack is lost | Zero handler calls; even a duplicate intent cannot authorize dispatch. No invented completion. Test memory writes as well as approved writes. |
| Completion write fails | One handler call, intent remains unchanged; runtime stops without claiming success; retry the same completion only. Lost acknowledgment after commit does not create a second completion or handler call. |
| Crash / uncertain outcome | Unmatched intent is visible for reconciliation; no inferred success, no blind re-execution. Reconcile using trusted domain evidence and original idempotency key. |
| Read-only tool | No intent required; one best-effort completion after handler; audit failure alone does not prevent a read or invalidate its result. |
| Replay / isolation | Identical entries deduplicate, conflicting records fail; linked scope/hash cannot change; same provider call ID in another run cannot collide. No raw inputs, outputs, secrets or bearer gate tokens in audit records. |

For both tables, inject failures at storage boundaries, not by bypassing the runtime. A passing
in-memory test alone does not prove crash durability or atomicity of a production adapter.

## Real-model eval (before a client ships)

- Key results by prompt version and model ID.
- Keep a golden dataset and thresholds for each agent, added with the agent's definition.
- **Score the trajectory as well as the answer.** Each case records the tools a good run calls. Report the answer score, number of tool calls, unexpected tool calls, and calls ending in `not_configured` or an error.
- Treat LLM-as-judge grading as a later layer, not part of the deterministic gate.

## Feedback loop

Collect a rating per answer and attach it to the run's trace. Review poorly rated answers and add useful ones to the golden dataset, after removing sensitive data.

## Live smoke test

Ship an opt-in command that makes one real tool-calling round trip with a structured final answer and prints usage, including cache tokens. Wire-mapping bugs are invisible to tests that stub the client. Run it whenever the SDK or model changes, and never require it in ordinary CI.
