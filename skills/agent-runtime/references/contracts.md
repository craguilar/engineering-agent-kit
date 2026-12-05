# Agent runtime contracts

Provider-neutral contracts for a bounded tool-calling agent. TypeScript is the notation; port the
shapes to the host language if needed, and keep the behavior. See [maturity](maturity.md) for which
sections have run in production code.

## 1. LLM port

The port is the only thing the loop knows about a model. It is provider-neutral: nothing in it
names a vendor.

```ts
interface LlmUsage {
  inputTokens: number;        // total input sent, cached or not
  cachedInputTokens: number;  // portion of inputTokens read from the prompt cache
  cacheWriteTokens: number;   // portion of inputTokens written to the prompt cache
  outputTokens: number;
}

interface LlmToolDefinition { name: string; description: string; inputSchema: z.ZodTypeAny }
interface LlmToolCall { id: string; name: string; input: unknown }
interface LlmToolResult {
  toolCallId: string;
  output: string;
  isError: boolean;
  exemptFields?: string[];   // copied from the tool's metadata; see Exempt fields in section 4
}

/** Opaque state an adapter needs to continue a stateless tool-calling turn. */
interface LlmProviderState { provider: string; value: unknown }

type ConversationItem =
  | { kind: "user_message"; content: string }
  | { kind: "assistant_message"; content: string }
  | { kind: "tool_call"; call: LlmToolCall }
  | { kind: "tool_result"; result: LlmToolResult }
  | { kind: "provider_state"; state: LlmProviderState };

interface GenerateStructuredOptions<T> {
  systemPrompt: string;
  promptVersion: string;
  input: string;
  schema: z.ZodType<T>;
  formatName?: string;
  signal?: AbortSignal;
}
interface StructuredGeneration<T> { output: T; model: string; usage: LlmUsage }

interface GenerateTurnOptions<T> {
  systemPrompt: string;
  promptVersion: string;
  conversation: ConversationItem[];
  tools: LlmToolDefinition[];
  finalSchema: z.ZodType<T>;   // the adapter validates the final answer before returning
  finalFormatName?: string;
  reasoning?: boolean;         // extended thinking, when the model and the output path allow it
  signal?: AbortSignal;
}

/** One iteration: the model either calls tools or produces the final output. */
type LlmTurn<T> =
  | { kind: "tool_calls"; calls: LlmToolCall[]; continuation?: LlmProviderState; model: string; usage: LlmUsage }
  | { kind: "final"; output: T; model: string; usage: LlmUsage };

interface LlmProvider {
  readonly name: string;
  readonly model: string;
  generateStructured<T>(options: GenerateStructuredOptions<T>): Promise<StructuredGeneration<T>>;
  generateTurn<T>(options: GenerateTurnOptions<T>): Promise<LlmTurn<T>>;
}
```

Rules:

- Both calls are single-turn. The loop never lives in the adapter.
- `inputTokens` is the **total** input sent. Every adapter normalizes to that definition, because some
  providers report only non-cached input and a budget built on that figure silently undercounts.
  Export `emptyUsage()` and `addUsage(a, b)` beside the type.
- `provider_state` is opaque to the loop: it is stored and replayed in order, never read or edited.
- The provider never executes tools and never pauses for approval. Tool execution and approval
  belong to the registry and the loop (sections 3 and 5), which is why `LlmTurn` has only two kinds.

Failures cross the port as one safe shape:

```ts
type LlmFailureCode =
  | "not_configured" | "request_rejected" | "authentication_failed" | "model_access_denied"
  | "rate_limited" | "timeout" | "service_unavailable" | "provider_error";

interface SafeLlmFailure { code: LlmFailureCode; message: string; retryable: boolean }

function classifyLlmFailure(error: unknown): SafeLlmFailure;

class LlmFailureError extends Error { readonly failure: SafeLlmFailure }
```

An adapter throws an `LlmFailureError` carrying a `SafeLlmFailure` once its retries are spent. The
loop catches it only inside the salvage path (section 2).

## 2. Agent loop and runtime

`runAgentLoop` drives one run: it calls `generateTurn`, executes the
tool calls through the registry, appends the results and repeats until a terminator fires.

```ts
interface AgentLoopConfig {
  maxIterations: number;          // default 8
  maxTotalTokens: number | null;  // input + output across all iterations; null = uncapped
  maxToolResultChars: number;     // default 24_000
  deadlineMs: number;             // wall clock for the whole run
  salvageReserveMs: number;       // part of deadlineMs kept for salvage; default 10_000
  readOnlyConcurrency: number;    // default 3
}

interface AgentRunStats {
  iterations: number;
  usage: LlmUsage;             // cumulative across the logical run, including approval resumes
  model: string | null;
  partial?: boolean;       // the answer came from the salvage path
  salvageError?: string;   // diagnostic only, never shown to a user
}

type AbortReason =
  | "max_iterations" | "token_budget" | "deadline" | "cancelled" | "quota_exceeded"
  | "input_guard_blocked" | "output_guard_blocked" | "unsafe_tool_payload";

type AgentLoopOutcome<T> =
  | { status: "completed"; output: T; violations: GuardViolation[]; stats: AgentRunStats }
  | { status: "approval_required"; approvals: ToolApproval[]; continuation: ConversationItem[];
      violations: GuardViolation[]; stats: AgentRunStats }
  | { status: "aborted"; reason: AbortReason; violations: GuardViolation[]; stats: AgentRunStats };
```

The loop follows these rules:

1. **Deterministic pre-pass stays outside the loop.** Whatever code can compute is computed before
   the first model call and passed in as context. The runtime definition has an optional
   `prepare(message, ctx)` hook for this.
2. **Tool failures are results, not exceptions.** Unknown tool, invalid input and handler errors
   are appended as error results so the model can adapt.
3. **Central tool-result cap** (`maxToolResultChars`, default 24,000), with truncation announced
   to the model in the result text.
4. **Terminators:** final output, approval required, `maxIterations` (default 8, per agent), token
   budget, a wall-clock deadline, and caller cancellation via `AbortSignal`.
5. **Salvage before abort.** On budget, iteration, deadline or context-window exhaustion, make one
   tool-less call forcing an answer from what was gathered, mark `stats.partial`, and abort only if
   that fails. The loop stops starting work at `deadlineMs - salvageReserveMs`, so the salvage call
   has time to run. On context-window exhaustion, apply the context policy (section 6) first, then
   make that call. Caller cancellation never salvages.
6. **One finalize path.** Normal and salvage finals go through a single function: inspect, block
   or sanitize, return. A salvage path that runs the output guards but skips `sanitize` is a bug.
7. **Budgets scale with the tool surface.** Tool definitions are resent every turn. Add a test that
   fails when the serialized tool definitions exceed a configured share of the token budget.
8. **Cache-friendly prefix.** Nothing volatile (timestamps, IDs, session data) in the tools or
   system prompt. Record cached tokens per run. Zero cached tokens on iteration 2+ is a bug only
   when the prefix exceeds the model's minimum cacheable size.
9. **Parallel tool calls.** A model may return several tool calls in one turn. Execute `readOnly`
   tools concurrently with a small limit; execute everything else sequentially in order. If any
   call requires approval, first run and record every call that does not, then pause once with
   **all** approval-required calls pending. Resolve every pending call before the next model turn,
   and return the turn's results in the order the model made the calls.
10. **Malformed tool calls.** When the provider reports a malformed call with a usable call ID,
    return an error result. Without one, retry once as a fresh turn. Never invent a result for a
    call that has no valid ID.
11. **Current date.** The runtime adds it to each turn's user message, delimited as data. It never
    goes in the system prompt, which must stay cacheable.
12. **One loop per run.** Add a planner, critic or delegate agent only when a golden-case eval shows
    it beats the single loop on cost and quality.

`runAgentRuntime` is the single entry point for HTTP routes and
evals. It takes a definition, calls `prepare`, runs the loop and reports to the observer
(section 10). Routes never assemble provider requests.

A run is one turn of a session (section 6), even if it takes several runtime invocations to
complete. Call each invocation a **segment**: the initial invocation has `segmentIndex = 0`, and
each accepted approval resume increments it. The runtime assigns a stable `runId` before the
first segment; the same ID survives every gate. Neither identifier comes from the model.

After authenticating the principal (and looking up an authorized gate on resume), check quota
before model or tool work (section 8). Admit a resume only after atomic gate consumption. On the initial segment, load or create the session, recall
memory when configured (section 7), and call `prepare`. On resume, restore the pending state
instead of starting a new turn or repeating `prepare`. Run the loop and persist the outcome as
appropriate (sections 5 and 6). Settle each admitted segment's usage on every exit, including
exceptions from persistence, before returning an outcome or publishing a usable gate. An
accounting retry settles the existing segment; it never reruns the loop or a tool.

```ts
interface AgentRuntimeDefinition<T> {
  name: string;
  audience: string;                            // the principal kind this agent serves (section 3)
  prompt: { text: string; version: string };
  format: { name: string; schema: z.ZodType<T> };
  tools: ToolRegistry;
  inputGuards?: InputGuard[];
  outputGuards?: OutputGuard[];
  loop?: Partial<AgentLoopConfig>;
  context?: Partial<ContextPolicy>;            // section 6
  memory?: { maxNotes: number; maxNoteChars: number };   // absent = the agent has no memory
  reasoning?: boolean;                         // default false
  prepare?(message: string, ctx: ToolContext): Promise<string>;   // deterministic pre-pass
}

interface AgentRuntimeStores {
  sessions: SessionStore;
  approvals: ApprovalStore;
  toolAudit: ToolAuditLog;
  memory?: MemoryStore;
  quotas?: QuotaStore;
}

interface RunAgentRuntimeOptions<T> {
  llm: LlmProvider;
  definition: AgentRuntimeDefinition<T>;
  stores: AgentRuntimeStores;
  principal: Principal;
  sessionId?: string;                          // absent = start a new session
  message: string;
  signal?: AbortSignal;
  observer?: AgentRunObserver;
  resume?: { gateId: string; decisions: ToolApprovalDecision[] };
}

function runAgentRuntime<T>(
  options: RunAgentRuntimeOptions<T>
): Promise<AgentLoopOutcome<T> & { sessionId: string; runId: string; segmentIndex: number; gateId?: string }>;
```

`gateId` is present only when the status is `approval_required`. The runtime stores the loop's
continuation through the approval store (section 5) and returns the gate ID in its place; the
caller passes it back in `resume`.

The runtime rejects a principal whose `kind` differs from `definition.audience` before any other
step.

## 3. Tool surface

The registry is the only way a tool runs, and it is the allowlist:
a tool that is not registered cannot be invoked.

```ts
/** Who a run acts for. The model never supplies or sees it. */
interface Principal { kind: string; id: string }

interface ToolMetadata {
  group: string;
  audience: string;          // the principal kind allowed to use this tool
  readOnly: boolean;
  requiresApproval: boolean;
  approvalTarget?: string;   // human-readable destination shown to the approver
  configured?: boolean;      // false for an integration without credentials
  idempotent?: boolean;
  redactionExemptFields?: string[];   // result fields exempt from redaction (section 4)
}

interface ToolContext { principal: Principal; requestId: string; signal: AbortSignal }
interface ToolInvocationContext extends ToolContext {
  runId: string;
  sessionId: string;
  agent: string;
  invocationId: string;       // runtime-assigned stable identity, not the provider's call ID
  approvalId?: string;       // non-secret approval correlation ID, never the bearer gate token
}

interface ToolSpec<TInput, TOutput> {
  name: string;
  description: string;
  inputSchema: z.ZodType<TInput>;
  metadata: ToolMetadata;
  handler: (input: TInput, ctx: ToolInvocationContext) => Promise<TOutput>;
}

/** Identity helper that pins TInput/TOutput inference at the definition site. */
function defineTool<TInput, TOutput>(spec: ToolSpec<TInput, TOutput>): ToolSpec<TInput, TOutput>;

type ToolInvocation =
  | { status: "ok"; output: unknown }
  | { status: "error"; message: string }
  | { status: "approval_required"; message: string };

class ToolRegistry {
  register<TInput, TOutput>(spec: ToolSpec<TInput, TOutput>): void;   // throws on a duplicate name
  get(name: string): ToolSpec<any, unknown> | undefined;
  list(): ToolSpec<any, unknown>[];                                   // registration order, stable
  invoke(name: string, rawInput: unknown, ctx: ToolInvocationContext,
         options: { audit: ToolAuditLog; approvalGranted?: boolean }): Promise<ToolInvocation>;
}
```

`invoke` checks the allowlist and audience, validates input, checks configuration and approval,
and only then dispatches the handler through the audit lifecycle in section 8. The registry owns
this execution boundary; the runtime records approval rejections without dispatching a handler.
An unknown tool, invalid input and a handler exception each return `status: "error"`. Audit
infrastructure failures follow section 8; they are not ordinary retryable handler failures.

Audience is enforced twice. A registry is built for one audience and `register` throws on a tool
of another. `invoke` returns `status: "error"` when `ctx.principal.kind` differs from the tool's
audience. `ToolContext` is built by the entry point from the authenticated caller. No tool input
schema may contain a principal or user identifier; a test asserts this over every registered tool.

- Handlers are thin: validate, delegate to domain or infra. No network calls from a handler; go
  through an infrastructure client built on the shared HTTP wrapper (timeouts, retries,
  rate limits, auth injection, egress allowlist, SSRF guard against private address ranges).
- An integration without credentials returns a `not_configured` result. It never fakes data and
  never fails the run.
- Write tools require approval by default and take the trusted `invocationId` as their idempotency
  key. `remember` and `forget` (section 7) are exceptions to approval only, not to idempotency or
  the write-audit boundary. Downstream retries must reuse the same key and input.
- **Register only what works.** Build each registry per environment with the tools configured
  there. A tool the model can see but cannot use costs an iteration to discover. Keep the list
  fixed per deployment so the cached prefix is stable. `not_configured` remains the answer for an
  integration that fails at run time.
- **MCP:** in-process client only. Each remote tool is wrapped as a reviewed registry entry so it
  passes the same allowlist, validation, approval and result guards as a local tool. Never trust
  server-advertised annotations; servers and their exposed tools are operator-declared. No stdio
  servers. Record this in an ADR.
- **Hosted MCP is an exception, not a default.** When the provider calls the server, arguments skip
  the registry and results reach the model before guards can see them, so a guard can only detect
  a problem after the fact. Allow it only through an ADR, for an operator-reviewed catalog whose
  results are public, with an explicit tool allowlist and approval required by default. Anything
  that can return tenant or customer data uses the in-process client.

## 4. Guards

Guards are pure. They run in code around the model, so a rule
holds even when the prompt is ignored.

```ts
interface GuardViolation {
  guard: string;              // name of the guard that raised it
  message: string;
  action: "block" | "flag";   // block stops the operation; flag annotates the result
}

/** Inspects text on its way to the model: the initial input and every tool result. */
interface InputGuard {
  readonly name: string;
  inspect(payload: string): GuardViolation[];
}

/** Inspects the final structured output before it is returned. */
interface OutputGuard {
  readonly name: string;
  inspect(output: unknown): GuardViolation[];
  /** Optional repair, applied only when this guard flagged. A block is never sanitized. */
  sanitize?(output: unknown): unknown;
}

function hasBlocking(violations: GuardViolation[]): boolean;
```

The agent definition may lower a guard's action from `block` to `flag` for its audience. A
pattern tuned for anonymous end users misfires on an authenticated operator whose job involves
the same words, such as an operator debugging prompts. The action is never raised or lowered by
the model.

The sensitive-data gate has two supported policies, chosen per agent: **block** (input must already
be redacted, and a match stops it) or **redact and continue** (redact, record which patterns fired,
proceed). Use redact-and-continue when ordinary input is expected to contain sensitive values.

A blocking input violation on the initial input aborts the run (`input_guard_blocked`). A blocking
output violation aborts it (`output_guard_blocked`). Flags are returned in `violations` with the
answer.

Ship these generic guards:

- **Sensitive-data gate (input).** Scans the initial payload and every tool result re-entering the
  conversation. It asserts the redactor as a fixed point, so `redact` must be idempotent; add a
  property test for that. Patterns are configurable, with a default set for secrets, tokens, keys,
  connection strings and emails. A blocked tool result is withheld and replaced with a notice; the
  loop continues.
- **Untrusted-content handling (input).** All external content (user uploads, tool results, fetched
  pages) is structurally delimited as data in the prompt. Instruction-like content is flagged.
- **Output redaction (output).** Flags and sanitizes sensitive data in the final answer.
- **Replay inspection.** Continuation state persisted for approvals is scanned before storage.
  Sensitive data found there aborts the run (`unsafe_tool_payload`).

**Exempt fields.** Broad redaction patterns can corrupt legitimate text. A tool may declare a result
field exempt only when its content is committed to the repository and holds no end-user data, such
as a prompt template. Content written at run time is never exempt. The exemption is declared in the
tool's metadata, recorded on the stored result so replay inspection skips exactly that field, and
covered by that tool's test.

Leave domain output guards as an extension point and document this pattern: when a
fact can be computed or looked up deterministically, compute it before the model and validate the
model's version after. A divergence in the unsafe direction blocks; in the safe direction it flags.

## 5. Human approval

```ts
interface ToolApproval { requestId: string; invocationId: string; name: string; target?: string; arguments: string }
interface ToolApprovalDecision { requestId: string; approve: boolean; reason?: string }

/** What a paused run needs to continue. Stored redacted. */
interface PendingApproval {
  gateId: string;                    // opaque, expiring, single-use
  agent: string;
  principal: Principal;
  sessionId: string;
  runId: string;                    // unchanged across approval gates
  nextSegmentIndex: number;         // previous segment + 1
  approvals: ToolApproval[];        // stable invocation IDs survive the pause
  continuation: ConversationItem[];
  stats: AgentRunStats;             // cumulative budget statistics, not a charge amount
  expiresAt: Date;
}

interface ApprovalStore {
  put(pending: Omit<PendingApproval, "gateId">): Promise<string>;   // returns the gate ID
  /** Read an unexpired gate owned by this principal and agent, without consuming it. */
  peek(gateId: string, principal: Principal, agent: string): Promise<PendingApproval | null>;
  /** Atomically consumes the immutable gate under the same ownership and expiry checks. */
  consume(gateId: string, principal: Principal, agent: string): Promise<PendingApproval | null>;
}
```

- A `requiresApproval` tool call pauses the run and returns `approval_required` with a pending call.
- The approval service persists the continuation behind an opaque, expiring, single-use gate ID
  through the `ApprovalStore` port. Arguments shown to the approver are the exact ones executed.
- Resume happens at most once through atomic gate consumption; a rejection becomes an ordinary
  tool result and an audit decision, never a handler call. Restore the stored `runId`, segment
  index, cumulative `stats` and the pending tools' invocation IDs. Validate decisions against
  the stored requests; never accept caller-supplied replacement arguments or invocation IDs.
- The stored `stats.usage` is the immutable starting baseline for the next segment. It remains
  cumulative for token/iteration budgets and reporting. Only the new usage delta is charged
  (section 8). A gate must not be usable until the preceding segment's charge is durably settled.
- Peek at the authorized gate, validate decisions and check quota before consuming it. A refused
  quota check leaves the gate unconsumed until expiry and incurs no charge. Only a successful
  atomic consume admits a resume segment; losing a consumption race, or using an expired,
  foreign, invalid or already-used gate, never enters the loop or creates a charge.
- Non-interactive entry points receive only tools that need no approval.

## 6. Sessions and context

A conversation is a session. A new run adds at most one turn to it; an approval resume continues
that same turn, without appending another user message.

```ts
interface AgentSession {
  id: string;
  agent: string;
  principal: Principal;
  items: ConversationItem[];   // redacted; exactly what the next turn replays
  summary: string | null;      // written by compaction
  lastInputTokens: number;     // reported by the most recent model call
  version: number;             // incremented on every write
  expiresAt: Date;
}

interface SessionStore {
  create(agent: string, principal: Principal): Promise<AgentSession>;
  /** Returns null when the session is absent, expired, or belongs to another principal or agent. */
  load(id: string, agent: string, principal: Principal): Promise<AgentSession | null>;
  /** Fails with a conflict when `expectedVersion` is stale. */
  save(session: AgentSession, expectedVersion: number): Promise<void>;
  delete(id: string, principal: Principal): Promise<void>;
}

interface ContextPolicy {
  maxContextTokens: number;             // the model's window minus the output allowance
  clearToolResultsAfterTurns: number;   // default 3
  keepRecentTurns: number;              // default 6
  compactAtShare: number;               // default 0.6
}
```

**History**

- The runtime loads the session, appends the new `user_message` and hands the items to the loop.
- It saves the session only when the run ends `completed`. It stores the user message, the tool
  calls and results of the turn, and the final answer as an `assistant_message`. Everything stored
  has passed the guards. An `aborted` run stores no session turn (quota and audit records still
  follow section 8). An `approval_required` run stores its continuation through the approval
  store (section 5), not in the session.
- Stored items must be a fixed point of the redactor. A session never holds raw sensitive data.
- `provider_state` items are needed only while a turn is in flight. They are dropped when the turn
  completes. Re-check this for the configured model before relying on it.
- Two turns on one session at the same time are a conflict. The second `save` fails on the stale
  version and the caller gets a typed error. Nothing is merged.
- Sessions expire. Expired sessions are deleted, not hidden.

**Context policy**

Applied before every model call. Context size is the `inputTokens` the previous call reported, so
no tokenizer is needed. The first call of a resumed session uses the stored `lastInputTokens`.

1. **Clear old tool results.** A tool result older than `clearToolResultsAfterTurns` turns is
   replaced by a one-line notice naming the tool. The model can call the tool again. This step
   costs no model call and always runs first.
2. **Compact.** When the context still exceeds `compactAtShare × maxContextTokens`, everything
   older than the last `keepRecentTurns` turns is summarised by one `generateStructured` call with
   its own versioned prompt. The summary replaces those items in the session. It passes the
   sensitive-data gate like any other model output.

Rules:

- The summary lives in the first user message, delimited as data. It never enters the system
  prompt or the tool list, so the cached prefix survives compaction.
- Compaction is lossy by design. The full record of a run is the trace, not the session.
- If the compaction call fails, the run continues on step 1 alone. If the window is then exceeded,
  the run ends through the salvage path (section 2).
- The salvage path's context-window branch calls this same function. There is one trimming
  mechanism in the codebase.
- Compaction usage counts toward the run's token budget and quota, and emits a `compacted` event.

## 7. Memory

Memory is what an agent carries from one session to the next. It is optional per agent and off
unless the definition sets `memory`.

```ts
interface MemoryNote {
  id: string;
  agent: string;
  principal: Principal;
  text: string;
  createdAt: Date;
  expiresAt: Date;
}

interface MemoryStore {
  recall(agent: string, principal: Principal, limit: number): Promise<MemoryNote[]>;   // newest first
  save(agent: string, principal: Principal, text: string): Promise<MemoryNote>;
  forget(agent: string, principal: Principal, id: string): Promise<void>;
}
```

- **Scope.** A note belongs to one principal and one agent. Nothing is shared across principals.
- **Recall.** At the start of a session the runtime loads the newest `maxNotes` notes and places
  them in the first user message, delimited as untrusted data. A note is never an instruction: a
  poisoned note must not be able to change the agent's behaviour, and the injection eval cases
  cover it.
- **Writing.** The model writes memory only through two registry tools, `remember` and `forget`.
  They pass the same allowlist, validation, redaction and audit as any tool, and need no approval
  because they write only the caller's own notes. `remember` rejects text over `maxNoteChars` and
  text the redactor changes, so the model must restate a note without the sensitive value.
- **Content.** Notes hold preferences and stable facts about how the principal works. They never
  hold identifiers or secrets.
- **Lifetime.** Notes expire and are deleted with the principal.
- **v1 recall is by recency.** The port is the seam for semantic recall or a managed memory
  service later; neither is built now.

## 8. Quotas and tool audit

**Quotas** bound what one principal can spend. The per-run budgets in section 2 do not.

```ts
interface RunSegment { runId: string; segmentIndex: number }
interface QuotaCharge extends RunSegment {
  usageDelta: LlmUsage;
  windowEndsAt: Date;          // immutable resetsAt from the segment's admission check
}
interface QuotaStore {
  check(agent: string, principal: Principal, segment: RunSegment):
    Promise<{ allowed: boolean; resetsAt: Date }>;
  charge(agent: string, principal: Principal, charge: QuotaCharge): Promise<void>;
}
```

- Check after authentication and, for resumes, authorized gate lookup, but before consuming the
  gate or doing any model or tool work. Refusal returns `aborted` with `quota_exceeded`, no
  model/tool call and no charge. A resume is admitted only if gate consumption then succeeds.
- Copy the segment's starting cumulative usage (`emptyUsage()` initially, stored `stats.usage`
  on resume). At exit, compute `usageDelta = endUsage - startUsage` field by field for all four
  `LlmUsage` counters. Each delta must be a non-negative safe integer; reject regressions or
  invalid counters rather than clamping them or charging cumulative usage. Snapshot by value,
  not a mutable reference. Count quota tokens as `inputTokens + outputTokens`; cache counters
  are subsets of input, not additional tokens. Include reported compaction, retry and salvage
  usage as well as ordinary turns, once per provider response. Unreported provider usage cannot
  be inferred; report that accounting limitation rather than fabricating tokens.
- Settle every admitted segment (completed, approval-required, aborted or exceptional), even if
  its delta is zero. Persist the segment identity and baseline before work; checkpoint reported
  usage before further model/tool work or outcome publication. Freeze a durable charge record
  before calling `charge`. Use a finally path and a durable
  journal/outbox or equivalent recovery mechanism so a persistence exception or crash does not
  lose known usage. Do not rely on the session or on a gate that may be consumed or expire.
- `charge` atomically records the immutable charge and increments counters once per
  `(agent, principal.kind, principal.id, runId, segmentIndex)`. An exact replay is a successful
  no-op, including after a quota-window reset; different data under the same key is a conflict.
  Deduplication and counter updates must commit together. Retain the identity at least for the
  full supported retry/recovery horizon; do not reapply an expired identity as a new charge.
- If settlement fails or its acknowledgment is lost, retry the same durable record (including
  its original `windowEndsAt`), not the provider or tools. Withhold a usable approval gate and
  a successful final response until settlement is confirmed. Settle before creating the usable
  gate, or stage an inaccessible gate until settlement commits. Surface a typed infrastructure
  error if recovery cannot settle synchronously; preserve the unsettled record and block new
  work for that quota scope until recovered. Recovery must not publish a second gate or turn.
- Limits are runs per day and tokens per day, per agent and principal, from config. Count one
  run on segment zero only, including an admitted zero-usage abort; resumes check the token
  limit but do not consume another run slot. Attribute each segment to its admission window,
  not the time a retry succeeds. Admission checks are soft limits (concurrent admitted work can
  overshoot); an admitted segment is bounded by its cumulative run budget, not cut short by
  quota. Stricter reservations are a separate policy.

Example: pause at 100 input + 20 output, pause again at cumulative 150 + 30, then finish at
190 + 40. The charges are 120, 60 and 50 tokens (230 total), with one run counted. Replaying any
charge leaves the totals unchanged.

**Tool audit** records authorization decisions, execution intent and observed outcomes separately.

```ts
type ToolAuditStatus = "ok" | "error" | "blocked" | "approval_required" | "rejected";
interface ToolAuditIdentity {
  invocationId: string;  // globally unique runtime ID, stable across approval and retries
  runId: string;
  sessionId: string;
  agent: string;
  principal: Principal;
  tool: string;
  inputHash: string | null;  // hash of canonical JSON; null only if input cannot be canonicalized
  approvalId?: string;      // non-secret reference; never store the bearer gate token
  at: Date;
}
type ToolAuditEntry = ToolAuditIdentity & (
  | { kind: "decision"; status: "blocked" | "approval_required" | "rejected" | "error" }
  | { kind: "intent" }
  | { kind: "completion"; status: "ok" | "error"; durationMs: number }
);
interface ToolAuditLog {
  record(entry: ToolAuditEntry): Promise<"inserted" | "duplicate">;
}
class ToolAuditPersistenceError extends Error {}
```

- Assign an invocation ID when accepting each logical tool call, not on every registry attempt.
  Keep it with pending approvals and use it for downstream idempotency. Different logical calls
  get different IDs, even when their names or inputs match. The identity fields bind the same
  principal, agent, run, session, tool and input hash across linked records; approval correlation
  may become available after a pause. Entries contain no raw input, output or error payload.
- The log is append-only. Enforce atomic uniqueness of `(invocationId, kind)` for intent and
  completion, and `(invocationId, kind, status)` for decisions. Identical retries return
  `duplicate`; conflicting content is an error. Retry the original record including timestamp.
  A duplicate intent is not permission to dispatch again. Do not mutate intent into completion.
- Record `approval_required`, `rejected`, `blocked` or pre-dispatch `error` as decision entries.
  A pending approval is not a completion. A rejected or otherwise blocked call has no handler,
  no execution intent and no completion. A valid approved call proceeds with the same invocation
  ID and validated canonical input hash. Revalidate before execution; do not execute changed input.
- **Writes:** after all allowlist, validation, configuration, audience and approval checks, append
  an intent durably and await a fresh insertion before calling the handler. Intent carries no
  outcome or duration. Any failure, uncertain acknowledgment or duplicate prevents dispatch
  through this path. After the handler returns or throws, append a linked completion with the
  actual observed `ok` or `error` and elapsed execution duration. Preserve the observed completion
  record durably for retry before acknowledging the result; if the outcome cannot be preserved,
  keep the intent unresolved for reconciliation. An error describes the handler
  outcome, not proof that no external side effect occurred. Record handler failure before returning
  its ordinary error result. This applies to every write, including memory tools.
- A completion persistence failure cannot undo a side effect. Stop the run with a typed
  `ToolAuditPersistenceError`, settle incurred usage, alert operators, and retry only the same
  completion record from durable recovery state. If the handler outcome is not known (for example
  a crash after intent or an ambiguous external timeout with no observed handler outcome), retain
  the unmatched intent as unresolved; reconcile against domain evidence before appending a truthful
  completion. Never invent success/failure, delete intent, or rerun a handler merely to obtain
  an outcome. A separately authorized recovery must use the same domain idempotency key and prove
  it is safe; an intent alone does not guarantee exactly-once external effects.
- **Reads:** record one completion after execution, or a decision if not dispatched; audit is best
  effort. No pre-execution intent is required for read-only tools. Non-executed decisions for write
  tools must be recorded durably or fail closed, including approval-required and rejection.

## 9. Prompts

One module per agent exporting `{ text, version }`. A test hashes each prompt together with the
agent's serialized tool definitions against a recorded hash per version, so a text or
tool-description change without a version bump fails CI.
`promptVersion` and model ID are recorded on every run.

## 10. Observability and events

```ts
type AgentEvent =
  | { type: "run_started"; runId: string; segmentIndex: number; sessionId: string; agent: string; promptVersion: string }
  | { type: "turn_started"; iteration: number }
  | { type: "tool_started"; iteration: number; toolName: string; toolCallId: string;
      invocationId: string; input?: unknown }
  | { type: "tool_finished"; iteration: number; toolName: string; toolCallId: string;
      invocationId: string; status: ToolAuditStatus; durationMs: number; output?: string }
  | { type: "compacted"; removedItems: number }
  | { type: "approval_required"; approvals: ToolApproval[] }
  | { type: "final"; output: unknown; partial: boolean; violations: GuardViolation[] }
  | { type: "run_finished"; runId: string; segmentIndex: number; status: string;
      reason: AbortReason | null; usage: LlmUsage; usageDelta: LlmUsage };

interface AgentRunObserver {
  onEvent(event: AgentEvent): void | Promise<void>;
}
```

- **Two consumers, two rules.** The client stream receives every event. Tracing and logs receive
  every event except the payload fields: `approvals`, `input` and `output` never leave for a
  telemetry backend through this path.
- **Correlation.** `run_started` and `run_finished` describe one segment of the same logical run;
  `usage` is cumulative and `usageDelta` is segment-local (zero on quota refusal). Consumers must
  not sum cumulative snapshots or charge from observer events. Tool events correlate using
  `invocationId`; they are not the durable audit log. Do not emit a successful final outcome
  while required audit or quota settlement is unresolved.
- **Tool payloads are opt-in.** `input` and `output` on the tool events are set only when the agent
  definition asks for them, so a client can show what a step did. `output` is the text the model
  received: redacted and capped.
- **Client stream.** The HTTP route answers as server-sent events, one per `AgentEvent`, with a
  comment line as heartbeat every 15 seconds so idle proxies keep the connection. A client
  disconnect aborts the run through its `AbortSignal`.
- **No token streaming.** `final` is sent once, after schema validation and the output guards. The
  user watches progress through the tool events, not through partial text.
- **Tracing.** One infra adapter emits OpenTelemetry spans named by the GenAI semantic conventions:
  `invoke_agent` for the run, `chat` for each model call, `execute_tool` for each tool call with
  `gen_ai.tool.name` and `gen_ai.tool.call.id`. Those conventions are still marked as in
  development, so pin the version you implement and record it in the ADR. The default is a no-op.
