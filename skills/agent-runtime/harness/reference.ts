/** Small executable EXAMPLE driver, not a shared runtime or durability implementation. */
import { createHash } from 'node:crypto';
import { add, canonical, clone, delta, owner, same, usage } from './ports.ts';
import type { Call, Charge, Entry, HarnessEnvironment, Identity, Outcome, Resume, RuntimeDriver, Scope, Usage } from './ports.ts';
type Run = {
    runId: string;
    scope: Scope;
    segmentIndex: number;
    usage: Usage;
    iterations: number;
    results: {
        isError: boolean;
    }[];
};
type Gate = {
    run: Run;
    call: Call;
    identity: Identity;
    expires: number;
};
type Pending = {
    scope: Scope;
    charge: Charge;
};
type State = {
    seq: number;
    gates: Map<string, Gate>;
    charges: Map<string, Pending>;
    completions: Map<string, Entry>;
};
export function exampleDriver(env: HarnessEnvironment, state: State = { seq: 0, gates: new Map(), charges: new Map(), completions: new Map() }): RuntimeDriver {
    const error = (reason: string): Outcome => ({ status: 'error', reason });
    const recover = async () => { for (const [k, p] of state.charges) {
        await env.quota.charge(p.scope.agent, p.scope.principal, p.charge);
        state.charges.delete(k);
    } for (const [k, e] of state.completions) {
        await env.audit.record(e);
        state.completions.delete(k);
    } };
    const blocked = (scope: Scope) => [...state.charges.values()].some(p => same(p.scope, scope)) || [...state.completions.values()].some(e => same({ agent: e.agent, principal: e.principal }, scope));
    const identity = (r: Run, c: Call): Identity => ({ ...r.scope, runId: r.runId, sessionId: r.runId, invocationId: `${r.runId}:${++state.seq}`, tool: c.name, inputHash: createHash('sha256').update(canonical(c.input)).digest('hex'), at: new Date(env.now) });
    async function execute(r: Run, c: Call, id: Identity) {
        if (c.name !== 'read') {
            try {
                if (await env.audit.record({ ...id, kind: 'intent' }) !== 'inserted')
                    throw Error('duplicate intent');
            }
            catch {
                throw Error('audit_intent');
            }
        }
        let isError = false;
        try {
            await env.handler(id.invocationId, c);
        }
        catch {
            isError = true;
        }
        if (env.crashAfterHandler && c.name !== 'read')
            throw Error('uncertain_outcome');
        const e: Entry = { ...id, kind: 'completion', status: isError ? 'error' : 'ok', durationMs: 1, at: new Date(env.now) };
        if (c.name === 'read') {
            try {
                await env.audit.record(e);
            }
            catch { /* best effort */ }
        }
        else {
            state.completions.set(id.invocationId, e);
            try {
                await env.audit.record(e);
                state.completions.delete(id.invocationId);
            }
            catch {
                throw Error('audit_completion');
            }
        }
        r.results.push({ isError });
        env.events.push('result:' + id.invocationId);
    }
    async function segment(r: Run, window: Date, gate?: Gate, approve?: boolean): Promise<Outcome> {
        const baseline = clone(r.usage);
        let result: Outcome = { status: 'completed' };
        let pending: Gate | undefined;
        let accountingInvalid = false;
        try {
            if (gate) {
                if (approve)
                    await execute(r, gate.call, gate.identity);
                else {
                    await env.audit.record({ ...gate.identity, kind: 'decision', status: 'rejected' });
                    r.results.push({ isError: true });
                }
            }
            const schema = { parse: (x: unknown) => x };
            const account = (u: Usage) => { try {
                r.usage = add(r.usage, u);
            }
            catch (e) {
                accountingInvalid = true;
                throw e;
            } };
            const turn = () => env.provider.generateTurn({ conversation: [], systemPrompt: 'fixture', finalSchema: schema });
            if (env.cancelBeforeWork) {
                result = { status: 'aborted', reason: 'cancelled' };
            }
            else {
                if (env.mode === 'compaction')
                    account((await env.provider.generateStructured({ input: 'old context', systemPrompt: 'compact', schema })).usage);
                while (true) {
                    if (r.iterations >= env.maxIterations) {
                        result = { status: 'aborted', reason: 'max_iterations' };
                        break;
                    }
                    const s = await turn();
                    account(s.usage);
                    r.iterations++;
                    if (env.mode === 'cancelled') {
                        result = { status: 'aborted', reason: 'cancelled' };
                        break;
                    }
                    if (s.kind === 'tool_calls') {
                        const c = s.calls[0];
                        const id = identity(r, c);
                        if (c.name === 'write' && typeof c.input === 'object' && c.input !== null && 'value' in c.input && r.scope.principal.id === 'alice') {
                            id.approvalId = `approval-${id.invocationId}`;
                            await env.audit.record({ ...id, kind: 'decision', status: 'approval_required' });
                            pending = { run: clone(r), call: c, identity: id, expires: env.now + 1000 };
                            result = { status: 'approval_required' };
                            break;
                        }
                        if (c.name === 'unknown' || c.name === 'missing' || c.name === 'write' || (c.name === 'remember' && r.scope.principal.id !== 'alice')) {
                            await env.audit.record({ ...id, kind: 'decision', status: c.name === 'missing' ? 'error' : 'blocked' });
                            r.results.push({ isError: true });
                        }
                        else
                            await execute(r, c, id);
                    }
                    if (env.mode === 'salvage' && s.kind === 'tool_calls') {
                        const salvage = await turn();
                        account(salvage.usage);
                        if (salvage.kind !== 'final')
                            throw Error('unexpected salvage');
                        result = { status: 'completed' };
                        break;
                    }
                    if (s.kind === 'final') {
                        result = env.mode === 'guard' ? { status: 'aborted', reason: 'guard' } : { status: 'completed' };
                        break;
                    }
                }
            }
            if (result.status === 'completed')
                await env.saveSession(r.runId);
        }
        catch (e) {
            result = error((e as Error).message);
        }
        if (accountingInvalid)
            return error('invalid_usage');
        const charge: Charge = { runId: r.runId, segmentIndex: r.segmentIndex, windowEndsAt: clone(window), usageDelta: delta(r.usage, baseline) };
        const k = `${r.runId}:${r.segmentIndex}`;
        state.charges.set(k, { scope: clone(r.scope), charge });
        try {
            await env.quota.charge(r.scope.agent, r.scope.principal, charge);
            state.charges.delete(k);
        }
        catch {
            return error('settlement');
        }
        if (pending && result.status === 'approval_required') {
            const key = `bearer-gate-${++state.seq}`;
            state.gates.set(key, pending);
            result.gate = key;
        }
        return { ...result, runId: r.runId, usage: clone(r.usage), iterations: r.iterations, results: clone(r.results) };
    }
    return { async start(scope = owner) { if (blocked(scope))
            return error('recovery_required'); const r: Run = { runId: `run-${++state.seq}`, scope: clone(scope), segmentIndex: 0, usage: usage(), iterations: 0, results: [] }; const q = await env.quota.check(scope.agent, scope.principal, r); if (!q.allowed)
            return { status: 'aborted', reason: 'quota_exceeded' }; return segment(r, q.resetsAt); }, async resume(req: Resume) { const g = state.gates.get(req.gate); const scope = req.scope ?? owner; if (!g || !same(g.run.scope, scope) || g.expires <= env.now || req.replacementInput !== undefined)
            return error('invalid_gate'); if (blocked(scope))
            return error('recovery_required'); const r = clone(g.run); r.segmentIndex++; const q = await env.quota.check(scope.agent, scope.principal, r); if (!q.allowed)
            return { status: 'aborted', reason: 'quota_exceeded' }; if (!state.gates.delete(req.gate))
            return error('invalid_gate'); return segment(r, q.resetsAt, g, req.approve); }, recover, restart: () => exampleDriver(env, state), async reconcile(id) { const intent = env.audit.unresolved().find(e => e.invocationId === id); const evidence = env.evidence.get(id); if (!intent || !evidence)
            throw Error('no trusted evidence'); await env.audit.record({ ...intent, kind: 'completion', status: evidence, durationMs: 0 }); } };
}
