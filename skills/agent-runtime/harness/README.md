# Agent runtime regression harness

Offline executable companion to [evals.md](../references/evals.md) and [contracts.md](../references/contracts.md), based on PR #8 (`9668773eb024ef029e56249aa3d94b224631b096`). Covers the eight quota/approval and nine audit rows; it is not a complete agent quality, security or provider conformance suite.

## Run

From the kit root on Node 22.6+ (Node 22 LTS recommended):

```sh
npm run test:runtime
```

No credentials, network, package install or additional dependencies are needed. The existing Node 20+ installer and `npm test` remain unchanged; the separate CI step runs the TypeScript tests using Node 22's type stripping. Type stripping is not type checking. Projects should include these files in their ordinary TypeScript checking (`strict`, NodeNext, `allowImportingTsExtensions`, Node types).

## Use in another runtime

Copy this folder (including `ports.ts` and `suite.ts`) into the application's tests. The suite and ports are reusable; `reference.ts` is an illustrative test driver, not a production implementation. Create a project-specific driver that calls the application's **real** `runAgentRuntime`, approval service, recovery and reconciliation entry points. Do not copy its orchestration or use the example driver as evidence of application compliance.

```ts
import { registerRuntimeRegressions } from './harness/suite.ts';
import { createApplicationDriver } from './application-driver.ts';

registerRuntimeRegressions(createApplicationDriver);
```

The adapter implements `DriverFactory` / `RuntimeDriver` in `ports.ts`:

- `start` and `resume`: use the supplied principal and gate, call the real runtime, and normalize its outcomes (including typed infrastructure errors) to `Outcome`. Preserve cumulative stats and the original run ID. Map invalid/foreign/expired gates to `error`. Do not invent counters or results in the adapter.
- Inject `env.provider` into the actual LLM port (or translate its `generateTurn` / `generateStructured` responses). The script provides model responses only. Map the fixture schema to an answer object with an `answer` field and the compaction schema to `summary`. `calls` records consumed responses; `captured` records model inputs for extension tests. Use `env.mode` to configure **real** runtime conditions: cancellation on reported usage, output guard rejection, salvage after a read with the iteration budget exhausted, compaction with an oversized seeded session, and a session save failure. `cancelBeforeWork` means admitted cancellation before the first model call. Set the real runtime's clock and limits from `env.now` and `env.maxIterations`. The example simulates these branches, not a complete loop.
- Register `write` (approval required), `remember` (non-interactive write), `read` (read-only), and `missing` (unconfigured); `unknown` must not be registered. Configure the owner and foreign principal, validate `write` inputs with a required `value`, and deny foreign `remember` access in this fixture. Route actual handlers through `env.handler` with the runtime's invocation ID. It records calls and trusted evidence for reconciliation. Use `env.handlerFailure` to throw from the handler; `env.crashAfterHandler` simulates loss of observed outcome after a side effect and before completion persistence. Record `result:<invocationId>` when the ordinary result is returned to the loop, not before audit completion.
- Inject `env.quota` and `env.audit` as real port implementations. `env.faults` provides one-shot pre-commit, post-commit (lost acknowledgment), and duplicate-intent faults at storage boundaries; `env.saveSession` provides a session-save boundary. Never catch or translate faults into success in the adapter. Persist pending settlement and completion records in the application's actual recovery mechanism. `recover()` retries records only; `restart()` constructs a new runtime over the same stores/journal; `reconcile(id)` must require trusted domain evidence and retain the original invocation/idempotency key.
- `registerRuntimeRegressions(factory, makeEnvironment)` accepts a custom environment factory. `HarnessEnvironment` accepts a `StoreFactory` yielding `QuotaProbe` and `AuditProbe`; wrappers over actual storage adapters can implement the same probes, exposing persisted records, counters, reset window and fault hooks. Keep probes read-only except for explicit test setup, and instrument commit ordering rather than spy-call ordering. The direct duplicate/conflict tests then exercise that adapter instead of the default doubles.

If the target runtime uses different names, types or error codes, map them at the boundary. Do not loosen the assertions to make a broken runtime pass. Run the suite with the project's real persistence adapters in an isolated database and repeat crash/restart using separate processes; the default doubles use in-memory maps and cannot prove durable atomic commits or cross-process races.

## Coverage map

| ID | Evals row | Primary checks |
| --- | --- | --- |
| Q01 | No approval | Four reported counters, one segment, one run |
| Q02 | Two approval gates | 120 + 60 + 50 tokens, cumulative 190/38/8/40, segment indices, iterations |
| Q03 | Denied approval / expired gate | Error result, foreign/duplicate/expired refusal, zero new handler work |
| Q04 | Quota refusal | Fresh and resumed refusal; gate retained; run count limit permits resume |
| Q05 | Abort and exception | Cancellation, guard, salvage, compaction, session fault, zero usage and resumed abort |
| Q06 | Retry / concurrency | Pre-commit failure, lost acknowledgment, concurrent recovery, conflicting payload, no replay |
| Q07 | Daily reset / restart | Original admission window; new-window resume does not count another run |
| Q08 | Invalid counters | Negative/fractional/unsafe/NaN, regression and immutable baseline |
| A01 | Successful write | Durable intent before handler and completion after, matching identity |
| A02 | Handler throws | Error completion before result; no mutation |
| A03 | Approval lifecycle | Decision only, stable ID, rejection and concurrent consumption |
| A04 | Invalid / unauthorized / unconfigured | Decision-only, distinct IDs, changed input refusal |
| A05 | Intent failure / lost acknowledgment | Before/after/duplicate faults on memory and approved writes, no dispatch |
| A06 | Completion write fails | One handler, frozen original intent, completion-only retry, usage settled |
| A07 | Crash / uncertain outcome | Unmatched intent and evidence-based reconciliation; no replay |
| A08 | Read-only tool | No intent, best-effort completion, read result survives audit failure |
| A09 | Replay / isolation | Same provider call ID across runs, duplicate/conflict checks and safe payloads |

## Limits

The reference driver deliberately does not implement a complete runtime, durable journal, actual provider SDK, session concurrency, canonicalization for arbitrary non-JSON input, or crash-safe external side effects. Its recovery state survives a new object only, not process termination. Admission and storage concurrency in the default doubles are single-process JavaScript tests. Run the broader offline gate from `evals.md` (guards, ownership positive controls, prompt hashes, all loop terminators, context policy and dependency rules) and opt-in real-provider smoke tests independently. No passing result from the example implies production readiness.
