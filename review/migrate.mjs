import { digest, list } from '../origin/catalog.mjs';
import { comparePoints, readPoint } from '../origin/text.mjs';
import { collate } from '../maps/trace.mjs';

const ticketPattern = /^[a-f0-9]{64}$/;

function readPreviousTicket(packet) {
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) {
    throw new Error('expected the previous handoff packet');
  }
  const { id, ...content } = packet;
  if (typeof id !== 'string' || !ticketPattern.test(id) || id !== digest(JSON.stringify(content))) {
    throw new Error('previous ticket fails its consistency check');
  }
  const link = packet.supersedes;
  if (link !== undefined && link !== null && (typeof link !== 'string' || !ticketPattern.test(link))) {
    throw new Error('previous ticket has a malformed succession link');
  }
  return id;
}

function previousSegments(workspace, packet) {
  const selection = packet.selection;
  if (!selection || typeof selection !== 'object') {
    throw new Error('previous ticket is missing its selection');
  }
  const excerpts = list(packet.excerpts, 'previous excerpts');
  if (!excerpts.length) {
    throw new Error('previous ticket has no excerpts');
  }
  let cursor = readPoint(selection.start, 'previous selection start');
  const limit = readPoint(selection.end, 'previous selection end');
  const segments = [];
  for (const excerpt of excerpts) {
    const source = workspace.catalog.require(excerpt.source);
    if (source.hash !== excerpt.digest) {
      throw new Error('original changed since the previous ticket: ' + excerpt.source);
    }
    const start = readPoint(excerpt.start, 'excerpt start');
    const end = readPoint(excerpt.end, 'excerpt end');
    const range = source.grid.interval(start, end);
    if (source.text.slice(range.from, range.until) !== excerpt.text) {
      throw new Error('previous excerpt does not match the registered original');
    }
    if (typeof excerpt.region !== 'string') {
      throw new Error('previous excerpt is missing its region');
    }
    const generatedStart = readPoint(excerpt.generatedStart, 'excerpt generated start');
    const generatedEnd = readPoint(excerpt.generatedEnd, 'excerpt generated end');
    if (comparePoints(cursor, generatedStart) !== 0 || comparePoints(generatedStart, generatedEnd) >= 0) {
      throw new Error('previous excerpts do not tile their selection');
    }
    cursor = generatedEnd;
    segments.push({ source: source.name, region: excerpt.region, start, end, length: range.length });
  }
  if (comparePoints(cursor, limit) !== 0) {
    throw new Error('previous excerpts do not tile their selection');
  }
  return segments;
}

function matchesSegments(spans, segments) {
  return spans.length === segments.length
    && spans.every((span, index) => span.source === segments[index].source
      && span.region === segments[index].region
      && comparePoints(span.start, segments[index].start) === 0
      && comparePoints(span.end, segments[index].end) === 0);
}

export function reanchor(workspace, packet) {
  const id = readPreviousTicket(packet);
  const segments = previousSegments(workspace, packet);
  const units = segments.reduce((total, segment) => total + segment.length, 0);
  const grid = workspace.trace.grid;
  const first = segments[0];
  const sourceGrid = workspace.catalog.require(first.source).grid;
  const anchor = sourceGrid.offset(first.start);
  const candidates = [];
  if (units <= grid.text.length) {
    const whole = workspace.trace.window(grid.position(0), grid.position(grid.text.length));
    for (const part of whole) {
      if (part.reason || part.source !== first.source) {
        continue;
      }
      const delta = anchor - sourceGrid.offset(part.originalStart);
      if (delta < 0 || delta >= part.length) {
        continue;
      }
      const from = part.from + delta;
      const until = from + units;
      if (until > grid.text.length) {
        continue;
      }
      let spans;
      try {
        spans = collate(workspace.trace.window(grid.position(from), grid.position(until)));
      } catch {
        continue;
      }
      if (matchesSegments(spans, segments)) {
        candidates.push({ start: grid.position(from), end: grid.position(until) });
      }
    }
  }
  if (!candidates.length) {
    throw new Error('this build does not reproduce the handed-off source range');
  }
  return { supersedes: id, units, candidates };
}
