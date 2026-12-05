/** Test-only ports. Bind these to the real runtime; never use them as production stores. */
export type Usage = {
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
};
export const usage = (inputTokens = 0, cachedInputTokens = 0, cacheWriteTokens = 0, outputTokens = 0): Usage => ({ inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens });
const fields = Object.keys(usage()) as (keyof Usage)[];
export function delta(end: Usage, start: Usage): Usage {
    const d = usage();
    for (const k of fields) {
        if (!Number.isSafeInteger(end[k]) || !Number.isSafeInteger(start[k]) || start[k] < 0 || end[k] < start[k])
            throw new Error('invalid_usage');
        d[k] = end[k] - start[k];
    }
    return d;
}
export function add(a: Usage, b: Usage): Usage { delta(b, usage()); const c = usage(); for (const k of fields)
    c[k] = a[k] + b[k]; delta(c, a); return c; }
export type Scope = {
    agent: string;
    principal: {
        kind: string;
        id: string;
    };
};
export const owner: Scope = { agent: 'fixture', principal: { kind: 'user', id: 'alice' } };
export type Segment = {
    runId: string;
    segmentIndex: number;
};
export type Charge = Segment & {
    usageDelta: Usage;
    windowEndsAt: Date;
};
export type Identity = Scope & {
    invocationId: string;
    runId: string;
    sessionId: string;
    tool: string;
    inputHash: string | null;
    approvalId?: string;
    at: Date;
};
export type Entry = Identity & ({
    kind: 'decision';
    status: 'blocked' | 'approval_required' | 'rejected' | 'error';
} | {
    kind: 'intent';
} | {
    kind: 'completion';
    status: 'ok' | 'error';
    durationMs: number;
});
export type FaultPoint = 'quota' | 'intent' | 'completion' | 'decision' | 'session';
export type FaultPhase = 'before' | 'after' | 'duplicate';
export class Faults {
    private pending = new Map<FaultPoint, FaultPhase[]>();
    arm(point: FaultPoint, phase: FaultPhase = 'before') { const q = this.pending.get(point) ?? []; q.push(phase); this.pending.set(point, q); }
    take(point: FaultPoint, phase: FaultPhase) { const q = this.pending.get(point); if (q?.[0] !== phase)
        return false; q.shift(); return true; }
    hit(point: FaultPoint, phase: 'before' | 'after') { if (this.take(point, phase))
        throw new Error(`${point}:${phase}`); }
}
export const clone = <T>(x: T): T => structuredClone(x);
export function canonical(x: unknown): string { if (x instanceof Date)
    return JSON.stringify(x.toISOString()); if (Array.isArray(x))
    return '[' + x.map(canonical).join(',') + ']'; if (x !== null && typeof x === 'object')
    return '{' + Object.entries(x).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}'; return JSON.stringify(x); }
export const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const scopeKey = (s: Scope) => JSON.stringify([s.agent, s.principal.kind, s.principal.id]);
export class QuotaDouble {
    private records = new Map<string, {
        scope: Scope;
        charge: Charge;
    }>();
    private totals = new Map<string, {
        runs: number;
        tokens: number;
    }>();
    window = new Date('2030-01-02T00:00:00Z');
    runLimit = Infinity;
    tokenLimit = Infinity;
    constructor(publicFaults: Faults, events: string[]) { this.faults = publicFaults; this.events = events; }
    private faults: Faults;
    private events: string[];
    get charges() { return clone([...this.records.values()]); }
    daily(scope = owner, window = this.window) { return clone(this.totals.get(scopeKey(scope) + window.toISOString()) ?? { runs: 0, tokens: 0 }); }
    async check(agent: string, principal: Scope['principal'], segment: Segment) { const d = this.daily({ agent, principal }); return { allowed: d.tokens < this.tokenLimit && (segment.segmentIndex !== 0 || d.runs < this.runLimit), resetsAt: clone(this.window) }; }
    async charge(agent: string, principal: Scope['principal'], charge: Charge) { const scope = { agent, principal }; const k = JSON.stringify([scopeKey(scope), charge.runId, charge.segmentIndex]); const old = this.records.get(k); delta(charge.usageDelta, usage()); if (old) {
        if (!same(old.charge, charge))
            throw Error('charge_conflict');
        return;
    } this.faults.hit('quota', 'before'); const w = scopeKey(scope) + charge.windowEndsAt.toISOString(); const d = this.daily(scope, charge.windowEndsAt); this.records.set(k, clone({ scope, charge })); this.totals.set(w, { runs: d.runs + Number(charge.segmentIndex === 0), tokens: d.tokens + charge.usageDelta.inputTokens + charge.usageDelta.outputTokens }); this.events.push('charge:' + charge.segmentIndex); this.faults.hit('quota', 'after'); }
}
export class AuditDouble {
    private log = new Map<string, Entry>();
    private faults: Faults;
    private events: string[];
    constructor(faults: Faults, events: string[]) { this.faults = faults; this.events = events; }
    get entries() { return clone([...this.log.values()]); }
    async record(entry: Entry): Promise<'inserted' | 'duplicate'> { const key = JSON.stringify([entry.invocationId, entry.kind, entry.kind === 'decision' ? entry.status : null]); const old = this.log.get(key); if (old) {
        if (!same(old, entry))
            throw Error('audit_conflict');
        return 'duplicate';
    } for (const linked of this.log.values()) {
        if (linked.invocationId !== entry.invocationId)
            continue;
        for (const k of ['agent', 'principal', 'runId', 'sessionId', 'tool', 'inputHash'] as const)
            if (!same(linked[k], entry[k]))
                throw Error('audit_identity_conflict');
        if (linked.approvalId && entry.approvalId && linked.approvalId !== entry.approvalId)
            throw Error('audit_approval_conflict');
    } this.faults.hit(entry.kind, 'before'); this.log.set(key, clone(entry)); this.events.push(`${entry.kind}:${entry.invocationId}`); this.faults.hit(entry.kind, 'after'); return this.faults.take(entry.kind, 'duplicate') ? 'duplicate' : 'inserted'; }
    unresolved() { const all = this.entries; return all.filter(e => e.kind === 'intent' && !all.some(c => c.kind === 'completion' && c.invocationId === e.invocationId)); }
}
export type Call = {
    id: string;
    name: 'write' | 'remember' | 'read' | 'missing' | 'unknown';
    input: unknown;
};
export type Step = {
    usage: Usage;
    call?: Call;
};
export type ScenarioMode = 'normal' | 'cancelled' | 'guard' | 'salvage' | 'compaction' | 'save_failure';
export type ProviderSchema<T> = {
    parse(value: unknown): T;
};
export type ProviderTurn<T> = {
    kind: 'tool_calls';
    calls: Call[];
    model: string;
    usage: Usage;
} | {
    kind: 'final';
    output: T;
    model: string;
    usage: Usage;
};
/** Provider script and captures. Adapter translates these to generateTurn/generateStructured. */
export class FakeProvider {
    readonly name = 'offline-fake';
    readonly model = 'fixture-model';
    private steps: Step[] = [];
    readonly calls: Step[] = [];
    readonly captured: unknown[] = [];
    async generateTurn<T>(options: {
        conversation: unknown[];
        systemPrompt: string;
        finalSchema: ProviderSchema<T>;
    }): Promise<ProviderTurn<T>> { this.captured.push(clone({ conversation: options.conversation, systemPrompt: options.systemPrompt })); const s = this.next(); return s.call ? { kind: 'tool_calls', calls: [s.call], model: this.model, usage: s.usage } : { kind: 'final', output: options.finalSchema.parse({ answer: 'fixture' }), model: this.model, usage: s.usage }; }
    async generateStructured<T>(options: {
        input: string;
        systemPrompt: string;
        schema: ProviderSchema<T>;
    }) { this.captured.push(clone({ input: options.input, systemPrompt: options.systemPrompt })); const s = this.next(); if (s.call)
        throw Error('unexpected tool call in structured generation'); return { output: options.schema.parse({ answer: 'fixture', summary: 'fixture summary' }), model: this.model, usage: s.usage }; }
    enqueue(...steps: Step[]) { this.steps.push(...clone(steps)); }
    next(): Step { const s = this.steps.shift(); if (!s)
        throw Error('unexpected provider call'); this.calls.push(clone(s)); return clone(s); }
}
export interface QuotaProbe {
    window: Date;
    runLimit: number;
    tokenLimit: number;
    readonly charges: {
        scope: Scope;
        charge: Charge;
    }[];
    daily(scope?: Scope, window?: Date): {
        runs: number;
        tokens: number;
    };
    check(agent: string, principal: Scope['principal'], segment: Segment): Promise<{
        allowed: boolean;
        resetsAt: Date;
    }>;
    charge(agent: string, principal: Scope['principal'], charge: Charge): Promise<void>;
}
export interface AuditProbe {
    readonly entries: Entry[];
    record(entry: Entry): Promise<'inserted' | 'duplicate'>;
    unresolved(): Entry[];
}
export type StoreFactory = (faults: Faults, events: string[]) => {
    quota: QuotaProbe;
    audit: AuditProbe;
};
export class HarnessEnvironment {
    readonly events: string[] = [];
    readonly faults = new Faults();
    readonly quota: QuotaProbe;
    readonly audit: AuditProbe;
    readonly provider = new FakeProvider();
    readonly handlerCalls: {
        id: string;
        call: Call;
    }[] = [];
    readonly evidence = new Map<string, 'ok' | 'error'>();
    constructor(stores: StoreFactory = (f, e) => ({ quota: new QuotaDouble(f, e), audit: new AuditDouble(f, e) })) { const s = stores(this.faults, this.events); this.quota = s.quota; this.audit = s.audit; }
    now = Date.parse('2030-01-01T12:00:00Z');
    mode: ScenarioMode = 'normal';
    readonly savedSessions: string[] = [];
    async saveSession(runId: string) { this.faults.hit('session', 'before'); this.savedSessions.push(runId); this.faults.hit('session', 'after'); }
    handlerFailure = false;
    crashAfterHandler = false;
    maxIterations = 20;
    cancelBeforeWork = false;
    async handler(id: string, call: Call) { this.handlerCalls.push(clone({ id, call })); this.events.push('handler:' + id); if (this.handlerFailure) {
        this.evidence.set(id, 'error');
        throw Error('private handler secret');
    } this.evidence.set(id, 'ok'); return 'private result secret'; }
}
export type Outcome = {
    status: 'completed' | 'approval_required' | 'aborted' | 'error';
    reason?: string;
    runId?: string;
    gate?: string;
    usage?: Usage;
    iterations?: number;
    results?: {
        isError: boolean;
    }[];
};
export type Resume = {
    gate: string;
    approve: boolean;
    scope?: Scope;
    replacementInput?: unknown;
};
/** Recovery must not replay model/tools. A new adapter instance must reuse the durable test state. */
export interface RuntimeDriver {
    start(scope?: Scope): Promise<Outcome>;
    resume(request: Resume): Promise<Outcome>;
    recover(): Promise<void>;
    restart(): RuntimeDriver;
    reconcile(invocationId: string): Promise<void>;
}
export type DriverFactory = (env: HarnessEnvironment) => RuntimeDriver;
