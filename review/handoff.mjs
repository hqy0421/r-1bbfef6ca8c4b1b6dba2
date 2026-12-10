import { digest } from '../origin/catalog.mjs';
import { comparePoints, readPoint } from '../origin/text.mjs';
import { collate } from '../maps/trace.mjs';
import { assess } from './decision.mjs';
import { reanchor } from './migrate.mjs';
import { checkReceipt } from './receipt-check.mjs';

function makePacket(workspace, decision, run, supersedes) {
  const { start, end } = decision.selection;
  const parts = workspace.trace.window(start, end);
  const spans = collate(parts);
  const excerpts = spans.map(span => {
    const source = workspace.catalog.excerpt(span.source, span.start, span.end);
    const emitted = workspace.trace.grid.slice(span.generatedStart, span.generatedEnd);
    if (emitted !== source.text) {
      throw new Error('receipt text cannot be explained by its origin');
    }
    return {
      ...source,
      region: span.region,
      generatedStart: span.generatedStart,
      generatedEnd: span.generatedEnd,
    };
  });
  const ids = new Set(decision.assignments.flatMap(item => item.evidence));
  const witnesses = run.events.filter(event => ids.has(event.id)).map(event => ({
    id: event.id,
    label: event.label,
    region: event.primary.region,
    generated: event.primary.position,
    original: event.primary.original,
  }));
  return {
    build: workspace.id,
    file: workspace.manifest.file,
    run: run.id,
    supersedes,
    selection: decision.selection,
    assignments: decision.assignments,
    excerpts,
    witnesses,
  };
}

export class HandoffDesk {
  constructor(workspace, observations) {
    this.workspace = workspace;
    this.observations = observations;
    this.packets = new Map();
  }

  evaluate(selection, runId) {
    const run = runId ? this.observations.get(runId) : null;
    return assess(this.workspace, selection, run);
  }

  record(packet) {
    const id = digest(JSON.stringify(packet));
    if (!this.packets.has(id)) {
      if (this.packets.size >= 512) {
        throw new Error('handoff notebook full');
      }
      const receipt = { id, ...packet };
      if (!checkReceipt(this.workspace, receipt).valid) {
        throw new Error('handoff packet failed consistency check');
      }
      this.packets.set(id, receipt);
    }
    return this.pickup(id);
  }

  issue(selection, runId) {
    const run = runId ? this.observations.get(runId) : null;
    const decision = assess(this.workspace, selection, run);
    if (!decision.allowed) {
      return { decision, receipt: null };
    }
    return {
      decision,
      receipt: this.record(makePacket(this.workspace, decision, run, null)),
    };
  }

  migrate(packet, runId, at = null) {
    if (!runId) {
      throw new Error('migration requires a current browser capture');
    }
    const run = this.observations.get(runId);
    const plan = reanchor(this.workspace, packet);
    let target = null;
    if (at) {
      const wanted = readPoint(at, 'candidate');
      target = plan.candidates.find(candidate => comparePoints(candidate.start, wanted) === 0) ?? null;
      if (!target) {
        throw new Error('chosen position is not a candidate for the handed-off range');
      }
    } else if (plan.candidates.length === 1) {
      target = plan.candidates[0];
    } else {
      return { decision: null, receipt: null, supersedes: plan.supersedes, candidates: plan.candidates };
    }
    const decision = assess(this.workspace, { build: this.workspace.id, ...target }, run);
    if (!decision.allowed) {
      return { decision, receipt: null, supersedes: plan.supersedes, candidates: null };
    }
    return {
      decision,
      receipt: this.record(makePacket(this.workspace, decision, run, plan.supersedes)),
      supersedes: plan.supersedes,
      candidates: null,
    };
  }

  pickup(id) {
    const packet = this.packets.get(id);
    if (!packet) {
      throw new Error('handoff was not issued');
    }
    return structuredClone(packet);
  }

  inventory() {
    return [...this.packets.values()].map(packet => ({
      id: packet.id,
      run: packet.run,
      supersedes: packet.supersedes,
      start: packet.selection.start,
      end: packet.selection.end,
      owners: [...new Set(packet.assignments.map(item => item.owner))],
      excerpts: packet.excerpts.length,
    }));
  }
}
