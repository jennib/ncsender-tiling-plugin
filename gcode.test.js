import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProgram, planTiles, exportTile } from './gcode.js';

const setup = { axis: 'y', xMm: 762, yMm: 762, overlap: 25, stockTop: 0 };
const header = ['G21 G90 G17', 'M3 S18000', 'G0 Z10'];
const program = (...lines) => parseProgram([...header, ...lines, 'M5', 'M30'].join('\n'));

test('separate cuts use separate origins without seam plunges', () => {
  const source = program('G0 X10 Y-5', 'G1 Z-3 F125', 'G1 X35 Y100 F500',
    'G0 Z10', 'G0 X20 Y1000', 'G1 Z-3 F125', 'G1 Y1150 F500');
  const plan = planTiles(source, setup);
  assert.deepEqual(plan.tiles.map(({ origin }) => origin), [{ x: 10, y: -5 }, { x: 10, y: 732 }]);
  assert.deepEqual(plan.tiles.map(({ seamEntries }) => seamEntries), [0, 0]);
  const last = exportTile(plan, 1, { clearance: 10 });
  assert.match(last, /G0 Z10\nG0 X10 Y268/);
  assert.match(last, /G1 X10 Y418 Z-3 F500/);
  assert.match(last, /G0 Z10\nM5\nM9\nM30\n$/);
});

test('a reversed ramp splits at the same XYZ in each frame and restores cutting feed', () => {
  const source = program('G0 X20 Y1050', 'G1 Z-2 F125', 'G1 X100 Y0 Z-6 F500');
  const plan = planTiles(source, setup);
  assert.deepEqual(plan.seams, [749.5]);
  const [earlier, later] = plan.tiles;
  assert.equal(earlier.seamEntries, 1);
  assert.equal(later.seamEntries, 0);
  assert.deepEqual(earlier.runs[0].entry, later.runs[0].moves.at(-1).to);
  assert.throws(() => exportTile(plan, 0, { clearance: 10 }), /seam plunge feed/);
  assert.match(exportTile(plan, 0, { clearance: 10, seamFeed: 100 }),
    /G1 Z-3\.144762 F100\nG1 X80 Y0 Z-6 F500/);
});

test('full-circle helical arcs, offset and inch/incremental motion', () => {
  const source = parseProgram('G20 G90 G55\nM3 S10000\nG0 Z0.4\nG0 X1 Y2\nG1 Z0 F4\nG91\nG2 I-1 Z-0.1 F8\nM30');
  assert.equal(source.workspace, 55);
  assert.equal(source.bounds.min.x, -25.4);
  assert.equal(source.bounds.max.x, 25.4);
  assert.equal(source.bounds.min.z, -2.54);
  const plan = planTiles(source, { ...setup, axis: 'x', xMm: 40, overlap: 5 });
  for (const tile of plan.tiles) {
    const text = exportTile(plan, tile.index, { clearance: source.maxRapidZ, seamFeed: 100 });
    const roundTrip = parseProgram(text);
    assert.equal(roundTrip.workspace, 55);
    assert.ok(roundTrip.bounds.min.x >= 0);
    assert.ok(roundTrip.bounds.max.x <= 40);
    assert.match(text, /F203\.2/);
  }
});

test('a back-and-forth cut crosses every seam and retains its depth and feed', () => {
  const source = program('G0 X10 Y0', 'G1 Z-3 F125', 'G1 Y1600 F500', 'G1 Y0');
  const plan = planTiles(source, setup);
  assert.deepEqual(plan.tiles.map(tile => tile.seamEntries), [1, 2, 1]);
  for (const tile of plan.tiles) {
    const output = parseProgram(exportTile(plan, tile.index, { clearance: 10, seamFeed: 100 }));
    assert.ok(output.bounds.min.y >= 0);
    assert.ok(output.bounds.max.y <= setup.yMm);
    assert.equal(output.bounds.min.z, -3);
  }
});

test('source plunge reference uses the slowest straight descending feed in millimeters', () => {
  const source = parseProgram('G20 G90\nM3 S10000\nG0 Z0.4\nG0 X1 Y2\nG1 Z0 F8\nG1 Y3 Z-0.05 F2\nG1 Z-0.1 F4');
  assert.equal(source.sourcePlungeFeed, 101.6);
  assert.equal(program('G0 X0 Y0', 'G1 Y20 Z-2 F125').sourcePlungeFeed, null);
});

test('rejects an oversized cross axis, rapid traverses at stock level and unsupported offsets', () => {
  const source = program('G0 X0 Y0', 'G1 Z-2 F125', 'G1 X1000 Y1500 F500');
  assert.throws(() => planTiles(source, setup), /exceeds X travel/);
  const lowRapid = program('G0 X0 Y0', 'G1 Z0 F125', 'G0 Y100', 'G1 Z-2');
  assert.throws(() => planTiles(lowRapid, setup), /XY rapid is at or below/);
  assert.throws(() => program('G10 L2 P1 X0'), /Line 4\. Unsupported/);
  assert.throws(() => program('G0 X0 Y0', '; *** Manual tool change to T2 ***'), /one tool/);
});

const registration = { x: 4, y: 5, cutter: 3.175, diameter: 3.25, depth: 1, feed: 100 };

test('registration holes use the shared work zero and the next file keeps the same machine position', () => {
  const source = program('G0 X0 Y0', 'G1 Z-2 F125', 'G1 X20 Y1500 F500');
  const plan = planTiles(source, { ...setup, registration });
  assert.deepEqual(plan.registration.centers, [{ x: 4, y: 5 }, { x: 4, y: 742 }, { x: 4, y: 1479 }]);
  const first = exportTile(plan, 0, { clearance: 10 });
  assert.match(first, /Set initial XY zero at source X4 Y5 mm/);
  assert.equal((first.match(/Mill registration hole/g) ?? []).length, 2);
  assert.match(first, /G0 X0 Y737\nG1 Z-1 F100/);
  assert.match(first, /G0 Z10\nG0 X-4 Y-5\nG1 X-4 Y-5 Z-2 F125/);
  assert.match(first, /G0 Z10\nM5\nM9\n\(Park.*\)\nG0 X0 Y0\nM30\n$/);
  assert.doesNotThrow(() => parseProgram(first));
  const second = exportTile(plan, 1, { clearance: 10, seamFeed: 100 });
  assert.equal((second.match(/Mill registration hole/g) ?? []).length, 1);
  assert.match(second, /G0 X0 Y737\nM3 S18000\nG1 Z-1 F100/);
  assert.doesNotThrow(() => parseProgram(second));
  const last = exportTile(plan, 2, { clearance: 10, seamFeed: 100 });
  assert.doesNotMatch(last, /Mill registration hole|Park over XY zero/);
  assert.doesNotThrow(() => parseProgram(last));
});

test('an empty cut position still mills the next registration hole on the X axis', () => {
  const source = program('G0 X0 Y0', 'G1 Z-3 F125', 'G1 X20 Y10 F500',
    'G0 Z10', 'G0 X1500 Y0', 'G1 Z-3 F125', 'G1 X1550 Y10 F500');
  const plan = planTiles(source, { ...setup, axis: 'x', registration });
  assert.equal(plan.tiles[1].feedCount, 0);
  const indexed = exportTile(plan, 1, { clearance: 10 });
  assert.match(indexed, /G0 X737 Y0/);
  assert.equal(parseProgram(indexed).bounds.min.z, -1);
});

test('rejects unreachable hole paths and invalid registration dimensions', () => {
  const source = program('G0 X0 Y0', 'G1 Z-2 F125', 'G1 Y1100 F500');
  for (const [patch, message] of [
    [{ y: 25 }, /shared Y travel/], [{ y: 0 }, /shared Y travel/], [{ x: 0 }, /usable X travel/],
    [{ diameter: 3.175 }, /larger hole/], [{ depth: 0 }, /positive registration depth/], [{ feed: 0 }, /registration cutting feed/]
  ]) {
    assert.throws(() => planTiles(source, { ...setup, registration: { ...registration, ...patch } }), message);
  }
});
