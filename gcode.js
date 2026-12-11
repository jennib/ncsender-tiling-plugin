const axes = ['x', 'y', 'z'];
const epsilon = 1e-8;
const tau = 2 * Math.PI;
const arcTolerance = 0.01;
const maxSegments = 500_000;

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function wordsOf(block) {
  const words = {};
  const commands = { G: [], M: [] };
  const pattern = /([A-Z])([+-]?(?:\d+(?:\.\d*)?|\.\d+))/gy;
  let cursor = 0;
  while (cursor < block.length) {
    const match = pattern.exec(block);
    check(match, 'Invalid or unsupported G-code syntax.');
    const [, letter, number] = match;
    const value = Number(number);
    check(Number.isFinite(value) && Math.abs(value) <= 1e8, 'Number out of range.');
    if (letter in commands) {
      check(!commands[letter].includes(value), `Duplicate ${letter}${value}.`);
      commands[letter].push(value);
    } else {
      check('NXYZIJRFSTP'.includes(letter), `Unsupported ${letter} word.`);
      check(!(letter in words), `Duplicate ${letter} word.`);
      words[letter] = value;
    }
    cursor = pattern.lastIndex;
  }
  return { words, ...commands };
}

function modal(commands, values, name) {
  const matches = commands.filter(value => values.includes(value));
  check(matches.length <= 1, `Conflicting ${name} commands.`);
  return matches[0];
}

function progress(angle, start, direction) {
  return ((direction * (angle - start)) % tau + tau) % tau;
}

function makeArc(from, to, words, scale, mode) {
  const direction = mode === 2 ? -1 : 1;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const chord = Math.hypot(dx, dy);
  let cx, cy;
  if ('R' in words) {
    const r = words.R * scale;
    check(!('I' in words || 'J' in words) && chord > epsilon &&
      chord <= 2 * Math.abs(r) + epsilon, 'Invalid radius-format arc.');
    const offset = direction * Math.sign(r) * Math.sqrt(Math.max(0, r * r - chord * chord / 4)) / chord;
    cx = (from.x + to.x) / 2 - dy * offset;
    cy = (from.y + to.y) / 2 + dx * offset;
  } else {
    cx = from.x + (words.I ?? 0) * scale;
    cy = from.y + (words.J ?? 0) * scale;
  }
  const radius = Math.hypot(from.x - cx, from.y - cy);
  const endRadius = Math.hypot(to.x - cx, to.y - cy);
  check(radius > epsilon && Math.abs(radius - endRadius) <= arcTolerance,
    'Arc start and end do not match the center.');
  const start = Math.atan2(from.y - cy, from.x - cx);
  const end = Math.atan2(to.y - cy, to.x - cx);
  const sweep = chord <= epsilon ? tau : progress(end, start, direction);
  check(sweep > epsilon, 'Arc sweep is too small to resolve.');
  // Add quadrant extrema so the measured bounds cover the full XY sweep.
  const step = Math.min(Math.PI / 4, 2 * Math.acos(Math.max(0, 1 - arcTolerance / (2 * radius))));
  const segments = Math.ceil(sweep / step);
  check(segments < 20_000, 'Arc requires too many segments.');
  const fractions = new Set();
  for (let i = 1; i < segments; i++) fractions.add(i / segments);
  for (let angle = 0; angle < tau; angle += Math.PI / 2) {
    const t = progress(angle, start, direction) / sweep;
    if (t > epsilon && t < 1 - epsilon) fractions.add(t);
  }
  return [...fractions].sort((a, b) => a - b).map(t => {
    const angle = start + direction * sweep * t;
    const r = radius + (endRadius - radius) * t;
    return { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle), z: from.z + (to.z - from.z) * t };
  }).concat(to);
}

function parseProgram(text) {
  const sections = [];
  const traverses = [];
  const bounds = { min: { x: Infinity, y: Infinity, z: Infinity }, max: { x: -Infinity, y: -Infinity, z: -Infinity } };
  let position = { x: null, y: null, z: null };
  let section = [];
  let motion = null;
  let scale = null;
  let absolute = null;
  let feed = 0;
  let spindle = false;
  let rpm = 0;
  let coolant = 0;
  let workspace = 54;
  let tool = null;
  let changedTool = false;
  let ended = false;
  let feedCount = 0;
  let sourcePlungeFeed = Infinity;
  let maxRapidZ = -Infinity;
  let stockTop = 0;
  let spinUp = 0;
  let spinHasCut = false;
  let spinCycle = 0;
  const finishSection = () => {
    if (section.some(move => !move.rapid)) sections.push(section);
    section = [];
  };
  const lines = text.split(/\r\n?|\n/);
  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    try {
      check(!/^\s*;\s*\*\*\* Manual tool change/i.test(raw), 'Export one tool per program from RapidCAM.');
      const bed = raw.match(/^\s*;\s*WCS origin .*\bZ: Bed \(top at Z=([\d.]+)mm\)/i);
      if (bed && !feedCount && Number.isFinite(Number(bed[1]))) stockTop = Number(bed[1]);
      const toolHeader = raw.match(/^\s*;\s*Tools:\s+(T\d+\b.*)$/i);
      if (toolHeader && !feedCount) {
        const toolIds = [...toolHeader[1].matchAll(/\bT(\d+)\b/gi)].map(match => Number(match[1]));
        check(toolIds.length === 1 && (tool === null || tool === toolIds[0]), 'Export one tool per program.');
        tool = toolIds[0];
      }
      const block = raw.replace(/\([^()]*\)/g, '').split(';', 1)[0].replace(/\s+/g, '').toUpperCase();
      if (!block || block === '%') continue;
      check(!ended, 'Commands found after program end.');
      const { words, G, M } = wordsOf(block);
      for (const g of G) check([0, 1, 2, 3, 4, 17, 20, 21, 40, 49, 54, 55, 56, 57, 58, 59, 80, 90, 91, 91.1, 94].includes(g), `Unsupported G${g}.`);
      for (const m of M) check([2, 3, 5, 6, 7, 8, 9, 30].includes(m), `Unsupported M${m}. Use a single-tool GRBL router program.`);
      const unit = modal(G, [20, 21], 'units');
      const distance = modal(G, [90, 91], 'distance mode');
      const work = modal(G, [54, 55, 56, 57, 58, 59], 'work offset');
      const nextMotion = modal(G, [0, 1, 2, 3, 80], 'motion');
      const motor = modal(M, [3, 5], 'spindle');
      const cooling = modal(M, [7, 8, 9], 'coolant');
      const end = modal(M, [2, 30], 'program end');
      if (unit !== undefined) scale = unit === 20 ? 25.4 : 1;
      if (distance !== undefined) absolute = distance === 90;
      if (work !== undefined) {
        check(workspace === work || axes.every(axis => position[axis] === null), 'Changing work offsets mid-program is unsupported.');
        workspace = work;
      }
      if (nextMotion !== undefined) motion = nextMotion;
      if ('T' in words) {
        check(!feedCount && Number.isInteger(words.T) && words.T >= 0 && (tool === null || tool === words.T),
          'Export one tool per program.');
        tool = words.T;
      }
      if (M.includes(6)) {
        check(!feedCount && !changedTool && tool !== null, 'Only an initial tool selection is supported.');
        changedTool = true;
      }
      if ('F' in words) {
        check(scale && words.F > 0, 'Specify G20 or G21 and a positive feed rate.');
        feed = words.F * scale;
      }
      if ('S' in words) {
        check(words.S >= 0, 'Spindle speed must be nonnegative.');
        rpm = words.S;
      }
      if (motor === 3) {
        if (!spindle) {
          spinUp = 0;
          spinHasCut = false;
          spinCycle++;
        }
        spindle = true;
      }
      if (motor === 5) spindle = false;
      if (cooling === 9) coolant = 0;
      if (cooling === 7) coolant |= 1;
      if (cooling === 8) coolant |= 2;
      const hasAxes = axes.some(axis => axis.toUpperCase() in words);
      const hasArc = ['I', 'J', 'R'].some(word => word in words);
      if (G.includes(4)) {
        check(!hasAxes && !hasArc && nextMotion === undefined && spindle && !spinHasCut &&
          Number.isFinite(words.P) && words.P >= 0, 'Only spindle startup dwells are supported.');
        spinUp += words.P;
        continue;
      }
      check(!('P' in words), 'Unexpected P word.');
      if (end !== undefined) {
        check(!hasAxes && !hasArc, 'Motion on the program end line is unsupported.');
        ended = true;
      }
      if (!hasAxes && !hasArc) continue;
      check(scale && absolute !== null && motion !== null && motion !== 80, 'Set units, distance mode and motion before moving.');
      const from = position;
      const to = { ...from };
      for (const axis of axes) {
        const value = words[axis.toUpperCase()];
        if (value === undefined) continue;
        check(absolute || from[axis] !== null, 'Incremental move starts at an unknown position.');
        to[axis] = value * scale + (absolute ? 0 : from[axis]);
      }
      position = to;
      if (motion === 0) {
        check(!hasArc, 'Arc words on a rapid move.');
        const xyMove = from.x !== to.x || from.y !== to.y;
        if ('Z' in words) maxRapidZ = Math.max(maxRapidZ, to.z);
        if (xyMove) {
          finishSection();
          check(from.z !== null && to.z === from.z, 'XY rapids need a separate Z clearance move first.');
          traverses.push({ z: from.z, line });
        } else if (from.x !== null && from.y !== null && from.z !== null && from.z !== to.z) {
          section.push({ from, to, rapid: true, line });
        }
        continue;
      }
      check(axes.every(axis => from[axis] !== null && to[axis] !== null), 'Set a known starting XYZ position with G0.');
      check(spindle && rpm > 0 && feed > 0, 'Feed moves require M3, a positive spindle speed and a positive feed.');
      check((motion === 2 || motion === 3) === hasArc, 'Arc motion requires I/J or R. Linear motion cannot use arc words.');
      if (motion === 1 && from.x === to.x && from.y === to.y && to.z < from.z) {
        sourcePlungeFeed = Math.min(sourcePlungeFeed, feed);
      }
      const points = hasArc ? makeArc(from, to, words, scale, motion) : [to];
      let start = from;
      for (const point of points) {
        if (axes.every(axis => Math.abs(start[axis] - point[axis]) < epsilon)) continue;
        for (const axis of axes) {
          bounds.min[axis] = Math.min(bounds.min[axis], start[axis], point[axis]);
          bounds.max[axis] = Math.max(bounds.max[axis], start[axis], point[axis]);
        }
        section.push({ from: start, to: point, feed, rpm, coolant, spinUp, spinCycle, line });
        start = point;
        check(++feedCount <= maxSegments, 'Program has too many feed segments.');
      }
      spinHasCut = true;
    } catch (error) {
      throw new Error(`Line ${line}. ${error.message}`);
    }
  }
  finishSection();
  check(feedCount > 0, 'No supported cutting moves found.');
  return {
    bounds, sections, traverses, maxRapidZ, stockTop, workspace, tool,
    sourcePlungeFeed: Number.isFinite(sourcePlungeFeed) ? sourcePlungeFeed : null
  };
}

function pointAt(from, to, t) {
  if (t === 0) return from;
  if (t === 1) return to;
  return {
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    z: from.z + (to.z - from.z) * t
  };
}

function planTiles(program, { axis, xMm, yMm, overlap, stockTop, registration }) {
  const cross = axis === 'x' ? 'y' : 'x';
  const widths = { x: xMm, y: yMm };
  const { min, max } = program.bounds;
  const span = max[axis] - min[axis];
  const capacity = widths[axis];
  check(['x', 'y'].includes(axis) && [xMm, yMm].every(v => Number.isFinite(v) && v > 0), 'Enter a positive usable travel limit for X and Y.');
  check(Number.isFinite(overlap) && overlap >= 0 && overlap < capacity, 'Overlap must be less than the tiling-axis travel.');
  check(Number.isFinite(stockTop), 'Enter the stock surface in the source program’s Z coordinates.');
  check(max[cross] - min[cross] <= widths[cross] + epsilon, `The toolpath also exceeds ${cross.toUpperCase()} travel. Choose an axis that leaves the other dimension within its limit.`);
  const lowRapid = program.traverses.find(move => move.z <= stockTop);
  check(!lowRapid, `Line ${lowRapid?.line}. XY rapid is at or below the stock surface. Check stock Z or regenerate the program with clearance.`);
  const stride = capacity - overlap;
  const count = Math.max(1, 1 + Math.ceil((span - capacity - epsilon) / stride));
  check(count <= 100, 'This setup requires over 100 tiles. Increase travel or reduce overlap.');
  const tiles = Array.from({ length: count }, (_, index) => {
    const origin = { x: min.x, y: min.y };
    origin[axis] += index * stride;
    return { index, origin, runs: [], feedCount: 0, seamEntries: 0, deepestEntry: Infinity };
  });
  const seams = tiles.slice(1).map(tile => tile.origin[axis] + overlap / 2);
  const tileAt = value => Math.min(count - 1, Math.max(0, Math.floor((value - min[axis] - overlap / 2) / stride)));
  let pieceCount = 0;
  for (const section of program.sections) {
    let tileIndex = null;
    let run;
    for (const move of section) {
      const a = move.from[axis];
      const b = move.to[axis];
      const split = [0, 1];
      if (Math.abs(a - b) > epsilon) {
        for (const seam of seams) {
          const t = (seam - a) / (b - a);
          if (t > 0 && t < 1) split.push(t);
        }
        split.sort((left, right) => left - right);
      }
      for (let i = 1; i < split.length; i++) {
        const midpoint = a + (b - a) * (split[i - 1] + split[i]) / 2;
        const from = pointAt(move.from, move.to, split[i - 1]);
        const to = pointAt(move.from, move.to, split[i]);
        const atSeam = Math.abs(a - b) <= epsilon && seams.some(seam => Math.abs(midpoint - seam) <= epsilon);
        const index = atSeam && tileIndex !== null ? tileIndex : tileAt(midpoint);
        check(++pieceCount <= 2 * maxSegments, 'This plan produces too many path segments. Use a smaller program.');
        const tile = tiles[index];
        if (tileIndex !== index) {
          run = { entry: from, seamEntry: tileIndex !== null && from.z <= stockTop, moves: [] };
          tileIndex = index;
          tile.runs.push(run);
        }
        run.moves.push({ ...move, from, to });
      }
    }
  }
  for (const tile of tiles) {
    tile.runs = tile.runs.filter(run => run.moves.some(move => !move.rapid));
    for (const run of tile.runs) {
      if (run.seamEntry) {
        tile.seamEntries++;
        tile.deepestEntry = Math.min(tile.deepestEntry, run.entry.z);
      }
      for (const move of run.moves) if (!move.rapid) tile.feedCount++;
    }
  }
  const index = registration && count > 1
    ? planRegistration(registration, { axis, cross, widths, overlap, stockTop, tiles })
    : null;
  return { axis, widths, stockTop, tiles, seams, stride, program, registration: index };
}

function registrationLimits(axis, widths, overlap, radius) {
  return Object.fromEntries(['x', 'y'].map(key => [key, [radius, (key === axis ? overlap : widths[key]) - radius]]));
}

function planRegistration({ x, y, cutter, diameter, depth, feed }, { axis, cross, widths, overlap, stockTop, tiles }) {
  check([x, y].every(value => Number.isFinite(value) && Math.abs(value) <= 1e8),
    'Enter the first registration hole’s X and Y from the original CAM zero.');
  check(Number.isFinite(cutter) && cutter > 0 && Number.isFinite(diameter) && diameter > cutter,
    'Enter a positive cutter diameter and a slightly larger hole diameter for a slip fit.');
  const radius = Number(numberWord((diameter - cutter) / 2));
  check(radius > 0, 'The hole clearance is smaller than the G-code coordinate resolution.');
  check(Number.isFinite(depth) && depth > 0 && Number.isFinite(stockTop - depth) &&
    Number(numberWord(stockTop - depth)) < Number(numberWord(stockTop)), 'Enter a positive registration depth below the stock surface.');
  check(Number.isFinite(feed) && feed <= 1e8 && Number(numberWord(feed)) > 0, 'Enter a positive registration cutting feed.');
  const first = { x, y };
  const offset = Object.fromEntries(['x', 'y'].map(key => [key, Number(numberWord(first[key] - tiles[0].origin[key]))]));
  const limits = registrationLimits(axis, widths, overlap, radius);
  const fits = key => offset[key] >= limits[key][0] && offset[key] <= limits[key][1];
  check(fits(axis),
    `The registration cutter path must fit within the shared ${axis.toUpperCase()} travel. Move the first hole inward or increase travel overlap.`);
  check(fits(cross),
    `The registration cutter path exceeds the usable ${cross.toUpperCase()} travel.`);
  const centers = tiles.map(({ origin }) => ({ x: origin.x + offset.x, y: origin.y + offset.y }));
  return { centers, offset, radius, z: stockTop - depth, feed };
}

function numberWord(value) {
  return Number(value.toFixed(6)).toString();
}

function exportTile(plan, index, { clearance, seamFeed }) {
  const { tiles, axis, widths, stockTop, program, registration } = plan;
  const tile = tiles[index];
  const nextHole = registration?.centers[index + 1];
  check(tile && (tile.feedCount || nextHole), 'This tile has no cutting moves.');
  check(Number.isFinite(clearance) && clearance > stockTop && clearance >= program.bounds.max.z &&
    clearance >= program.maxRapidZ, 'Clearance Z must be above the stock and at least the highest Z used by the source toolpath.');
  check(!tile.seamEntries || Number.isFinite(seamFeed) && seamFeed > 0, 'Enter a positive seam plunge feed for this tile.');
  const n = numberWord;
  const zero = registration?.centers[index] ?? tile.origin;
  const shift = registration?.offset ?? { x: 0, y: 0 };
  const xy = point => {
    const x = point.x - zero.x;
    const y = point.y - zero.y;
    for (const [key, coordinate] of [['x', x], ['y', y]]) {
      const local = coordinate + shift[key];
      const rounded = Number(n(coordinate)) + shift[key];
      check(local >= -epsilon && local <= widths[key] + epsilon &&
        rounded >= -0.0000005 - epsilon && rounded <= widths[key] + epsilon,
        'A generated move exceeds the tile travel.');
    }
    return `X${n(x)} Y${n(y)}`;
  };
  const lines = [
    `(Long Stock Tiling - tile ${index + 1} of ${tiles.length} along ${axis.toUpperCase()})`,
    registration
      ? `(End mill registration - keep the same G${program.workspace} XY zero for every tile)`
      : `(Set G${program.workspace} XY zero at source X${n(zero.x)} Y${n(zero.y)} mm)`,
    ...(registration && index === 0 ? [`(Set initial XY zero at source X${n(zero.x)} Y${n(zero.y)} mm)`] : []),
    '(Keep the source program Z datum and verify clearance and clamping)',
    ...(program.tool === null ? [] : [`(Install source tool T${program.tool} before running)`]),
    `G21 G90 G17 G94 G40 G49 G80 G${program.workspace}`,
    'M5', 'M9'
  ];
  let rpm = 0;
  let spinCycle = null;
  let coolant = 0;
  let feed = 0;
  const setAccessories = move => {
    if (spinCycle !== move.spinCycle) {
      if (spinCycle !== null) lines.push('M5');
      lines.push(`M3 S${n(move.rpm)}`);
      if (move.spinUp > 0) lines.push(`G4 P${n(move.spinUp)}`);
      spinCycle = move.spinCycle;
    } else if (rpm !== move.rpm) {
      lines.push(`S${n(move.rpm)}`);
    }
    rpm = move.rpm;
    if (coolant === move.coolant) return;
    if (coolant & ~move.coolant) {
      lines.push('M9');
      coolant = 0;
    }
    if ((move.coolant & 1) && !(coolant & 1)) lines.push('M7');
    if ((move.coolant & 2) && !(coolant & 2)) lines.push('M8');
    coolant = move.coolant;
  };
  const holes = registration ? [index === 0 ? zero : null, nextHole].filter(Boolean) : [];
  if (holes.length) {
    const cuttingMove = tile.runs[0]?.moves.find(move => !move.rapid) ?? program.sections[0].find(move => !move.rapid);
    const radius = registration.radius;
    feed = registration.feed;
    for (const hole of holes) {
      const east = { x: hole.x + radius, y: hole.y };
      const west = { x: hole.x - radius, y: hole.y };
      xy({ x: hole.x, y: hole.y + radius });
      xy({ x: hole.x, y: hole.y - radius });
      lines.push('(Mill registration hole)', `G0 Z${n(clearance)}`, `G0 ${xy(hole)}`);
      setAccessories(cuttingMove);
      const eastX = Number(n(east.x - zero.x));
      const westX = Number(n(west.x - zero.x));
      const arcRadius = n((eastX - westX) / 2);
      lines.push(`G1 Z${n(registration.z)} F${n(feed)}`, `G1 ${xy(east)}`, 'G91.1',
        `G2 ${xy(west)} I-${arcRadius} J0`, `G2 ${xy(east)} I${arcRadius} J0`);
    }
  }
  for (const run of tile.runs) {
    lines.push(`G0 Z${n(clearance)}`, `G0 ${xy(run.entry)}`);
    setAccessories(run.moves.find(move => !move.rapid));
    if (run.seamEntry) {
      lines.push('(Seam re-entry)', `G1 Z${n(run.entry.z)} F${n(seamFeed)}`);
      feed = seamFeed;
    } else if (run.entry.z !== clearance) {
      lines.push(`G0 Z${n(run.entry.z)}`);
    }
    for (const move of run.moves) {
      if (move.rapid) {
        lines.push(`G0 Z${n(move.to.z)}`);
        continue;
      }
      setAccessories(move);
      const feedWord = move.feed === feed ? '' : ` F${n(move.feed)}`;
      lines.push(`G1 ${xy(move.to)} Z${n(move.to.z)}${feedWord}`);
      feed = move.feed;
    }
  }
  lines.push(`G0 Z${n(clearance)}`, 'M5', 'M9');
  if (nextHole) lines.push('(Park over XY zero for manual stock registration)', 'G0 X0 Y0');
  lines.push('M30', '');
  return lines.join('\n');
}

export { parseProgram, planTiles, exportTile };
