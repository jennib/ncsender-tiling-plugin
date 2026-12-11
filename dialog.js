const root = document.getElementById('long-stock-tiling');
const el = id => root.querySelector(`[data-id="${id}"]`);
const endpoint = '/api/plugins/app.rapidcam.woodworking-tiler/settings';
const machine = { name: 'Sienci LongMill Mk2.5', xMm: 762, yMm: 762 };
const newMachineValue = 'new';
const inputs = {
  x: 762, y: 762, overlap: 25, stock: 0, clearance: NaN, 'seam-feed': NaN,
  'hole-x': NaN, 'hole-y': NaN, cutter: 3.175, 'hole-clearance': 0.1, 'hole-depth': 1, 'hole-feed': NaN
};
let settings = { machines: [machine], active: machine.name, units: 'mm' };
let units = 'mm';
let canSave = false;
let saveQueue = Promise.resolve();
let program = null;
let filename = '';
let plan = null;
let selectedTile = null;
let sourceRequest = 0;
let registrationStep = null;
let pickOnCanvas = null;
let loadingTile = false;
const zoomLevels = [1, 1.5, 2, 3, 4, 6, 8];
const previewView = { level: 0, x: 0, y: 0, scale: 1 };
let previewDrag = null;
let skipPreviewClick = false;
let previewFrame = 0;
const confirmedTiles = new Set();

const isInches = () => units === 'in';
const factor = () => isInches() ? 25.4 : 1;
const display = (mm, digits = isInches() ? 4 : 3) => (mm / factor()).toLocaleString('en-US', {
  maximumFractionDigits: digits, useGrouping: false
});
const distance = mm => `${display(mm)} ${units}`;
const inBounds = value => Number.isFinite(value) && value > 0;

function status(id, message = '', ok = false) {
  const node = el(id);
  node.textContent = message;
  node.toggleAttribute('data-ok', ok);
}

function setInput(id, value) {
  inputs[id] = value;
  el(id).value = Number.isFinite(value) ? display(value, 8) : '';
}

function renderUnits() {
  for (const button of root.querySelectorAll('[data-units]')) {
    button.setAttribute('aria-pressed', button.dataset.units === units);
  }
  for (const node of root.querySelectorAll('[data-unit]')) node.textContent = units;
  root.querySelector('[data-feed-unit]').textContent = `${units}/min`;
  root.querySelector('[data-hole-feed-unit]').textContent = `${units}/min`;
  for (const [id, value] of Object.entries(inputs)) setInput(id, value);
  renderPlan();
}

function applyProfile(selection) {
  const isNew = selection === newMachineValue;
  const profile = settings.machines[Number(selection)] ?? machine;
  el('new-label').hidden = !isNew;
  el('name').value = '';
  setInput('x', isNew ? NaN : profile.xMm);
  setInput('y', isNew ? NaN : profile.yMm);
}

function renderProfiles() {
  const select = el('profiles');
  select.replaceChildren(...settings.machines.map((profile, index) => new Option(profile.name, index)));
  select.add(new Option('Add a machine…', newMachineValue));
  const current = settings.machines.findIndex(profile => profile.name === settings.active);
  select.value = String(Math.max(0, current));
  applyProfile(select.value);
}

async function readSettings() {
  const response = await fetch(endpoint, { signal: AbortSignal.timeout(6000) });
  if (!response.ok) throw new Error(`ncSender settings returned HTTP ${response.status}.`);
  return response.json();
}

function saveSettings(patch, success = '') {
  settings = { ...settings, ...patch };
  const defaults = settings;
  saveQueue = saveQueue.then(async () => {
    // ncSender replaces the entire object. Preserve fields saved by another open dialog.
    const saved = await readSettings();
    const body = JSON.stringify({ ...defaults, ...saved, ...patch });
    const response = await fetch(endpoint, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(6000)
    });
    if (!response.ok) throw new Error(`ncSender settings returned HTTP ${response.status}.`);
    status('profile-message', success, true);
    return true;
  }).catch(error => {
    status('profile-message', `Settings could not be saved. ${error.message}`);
    return false;
  });
  return saveQueue;
}

function invalidate() {
  plan = null;
  selectedTile = null;
  registrationStep = null;
  el('registration-confirm').checked = false;
  setSetupExpanded(true);
  confirmedTiles.clear();
  status('plan-message');
  status('export-message');
  status('pick-message');
  renderPlan();
}

function setSetupExpanded(expanded) {
  const button = el('setup-toggle');
  button.setAttribute('aria-expanded', String(expanded));
  button.textContent = expanded ? 'Hide job setup' : 'Edit job setup';
}

async function loadSource(reader) {
  const ticket = ++sourceRequest;
  program = null;
  filename = '';
  Object.assign(previewView, { level: 0, x: 0, y: 0 });
  invalidate();
  el('preview').disabled = true;
  el('source').textContent = 'Reading G-code…';
  status('source-message');
  try {
    const source = await reader();
    if (ticket !== sourceRequest) return;
    if (source.text.length > 20_000_000) throw new Error('Choose a G-code file under 20 MB.');
    program = parseProgram(source.text);
    filename = source.name;
    el('source').textContent = filename;
    const x = program.bounds.max.x - program.bounds.min.x;
    const y = program.bounds.max.y - program.bounds.min.y;
    const ratioX = x / (inputs.x || machine.xMm);
    const ratioY = y / (inputs.y || machine.yMm);
    el('axis').value = ratioX > ratioY ? 'x' : 'y';
    setInput('stock', program.stockTop);
    setInput('clearance', Math.max(program.maxRapidZ, program.bounds.max.z));
    setInput('seam-feed', NaN);
    setInput('hole-x', NaN);
    setInput('hole-y', NaN);
    setInput('hole-feed', program.sourcePlungeFeed ?? NaN);
    el('hole-settings').open = !inBounds(inputs['hole-feed']);
    el('preview').disabled = false;
    renderPlan();
  } catch (error) {
    if (ticket !== sourceRequest) return;
    el('source').textContent = 'Choose a single-tool G-code program.';
    status('source-message', error.message);
  }
}

function tileFile(tile) {
  const base = filename.replace(/\.[a-z0-9]+$/i, '').replace(/[^a-z0-9_-]+/gi, '-').slice(0, 90) || 'program';
  const indexed = plan.registration ? '-indexed' : '';
  return `${base}${indexed}-tile-${String(tile.index + 1).padStart(2, '0')}.nc`;
}

function renderExport() {
  const tile = selectedTile;
  if (!tile) return;
  const pending = registrationStep && (tile.index !== registrationStep.index ||
    registrationStep.phase === 'setup' || registrationStep.phase === 'complete');
  el('review').hidden = Boolean(pending);
  const seam = tile.seamEntries > 0;
  const clearance = inputs.clearance;
  const clearanceOk = Number.isFinite(clearance) && clearance > plan.stockTop &&
    clearance >= Math.max(program.maxRapidZ, program.bounds.max.z);
  const feed = inputs['seam-feed'];
  const hasFeed = inBounds(feed);
  const sourceFeed = program.sourcePlungeFeed;
  const reference = sourceFeed === null ? '' : `Lowest source plunge ${display(sourceFeed)} ${units}/min.`;
  el('seam-confirm').checked = confirmedTiles.has(tile.index);
  el('seam-review').hidden = !seam || Boolean(pending);
  el('seam-count').textContent = seam
    ? `${tile.seamEntries} re-${tile.seamEntries === 1 ? 'entry' : 'entries'} · deepest Z ${distance(tile.deepestEntry)}`
    : '';
  el('feed-reference').textContent = reference;
  const metric = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
  const faster = hasFeed && sourceFeed !== null && feed > sourceFeed + 1e-8;
  const conversion = isInches() && hasFeed ? `${metric.format(feed)} mm/min.` : '';
  const warning = faster ? 'This exceeds the lowest plunge feed in the source. Check the value and units.' : '';
  const feedMessage = el('feed-message');
  feedMessage.hidden = !conversion && !warning;
  feedMessage.textContent = [conversion, warning].filter(Boolean).join(' ');
  feedMessage.toggleAttribute('data-ok', !faster);

  let reason = '';
  if (pending) reason = 'Follow the registration guide to continue.';
  else if (!tile.feedCount && !plan.registration?.centers[tile.index + 1]) reason = 'No cuts assigned to this position.';
  else if (!clearanceOk) reason = 'Set clearance Z above the stock and at least as high as the source program.';
  else if (seam && !hasFeed) reason = 'Enter a seam plunge feed, then confirm seam re-entry.';
  else if (seam && !confirmedTiles.has(tile.index)) reason = 'Check “Confirm seam re-entry” to use this tile.';
  el('load-tile').textContent = loadingTile ? 'Loading tile…' : `Load tile ${tile.index + 1} in ncSender`;
  el('load-tile').disabled = Boolean(reason) || loadingTile;
  el('download').disabled = Boolean(reason) || loadingTile;
  el('download-info').textContent = reason || tileFile(tile);
}

function registrationArea() {
  if (!program || el('alignment').value !== 'end-mill') return null;
  const axis = el('axis').value;
  const cross = axis === 'x' ? 'y' : 'x';
  const { min, max } = program.bounds;
  const radius = Number(numberWord(inputs['hole-clearance'] / 2));
  if (![inputs.x, inputs.y, radius].every(inBounds) || inputs.overlap >= inputs[axis] ||
      !(inputs.overlap >= 2 * radius) || inputs[cross] < 2 * radius ||
      max[axis] - min[axis] <= inputs[axis] || max[cross] - min[cross] > inputs[cross]) return null;

  const limits = registrationLimits(axis, inputs, inputs.overlap, radius);
  const low = { x: min.x + limits.x[0], y: min.y + limits.y[0] };
  const high = { x: min.x + limits.x[1], y: min.y + limits.y[1] };
  const shownHigh = { ...high };
  const entered = inputs[`hole-${cross}`];
  // Show room beside the toolpath without scaling the job to fill the entire machine bed.
  shownHigh[cross] = Math.min(high[cross], Math.max(
    max[cross] + Math.max(12, (max[cross] - min[cross]) * 0.08),
    Number.isFinite(entered) ? Math.min(high[cross], entered) : low[cross]
  ));
  return { low, high, shownHigh, axis };
}

function firstHoleIn(area) {
  const point = { x: inputs['hole-x'], y: inputs['hole-y'] };
  return area && ['x', 'y'].every(key => point[key] >= area.low[key] && point[key] <= area.high[key]) ? point : null;
}

function renderRegistrationSettings() {
  const enabled = el('alignment').value === 'end-mill';
  el('registration-fields').hidden = !enabled;
  if (!enabled) return;
  const area = registrationArea();
  const selected = ['hole-x', 'hole-y'].every(key => Number.isFinite(inputs[key]));
  let instruction = program ? 'Preview the tiles to check travel and overlap.' : 'Load a program to place the first hole.';
  if (area) instruction = firstHoleIn(area) ? 'Check the hole locations above, then select Preview tiles.' : 'Click the blue strip above to place the first hole.';
  if (plan?.registration) instruction = 'Check the numbered holes in the preview.';
  el('pick-instruction').textContent = instruction;
  el('clear-hole').hidden = !selected;
  el('hole-choice').textContent = selected
    ? `First hole · CAM X ${display(inputs['hole-x'])}  Y ${distance(inputs['hole-y'])}`
    : 'No first hole selected.';
  el('registration-range').textContent = area
    ? `From the original CAM zero. X ${display(area.low.x, 6)} to ${distance(area.high.x)} · Y ${display(area.low.y, 6)} to ${distance(area.high.y)}.`
    : 'Measure from the original CAM zero.';
  const diameter = inputs.cutter + inputs['hole-clearance'];
  const feed = inputs['hole-feed'];
  const feedText = inBounds(feed)
    ? `${display(feed)} ${units}/min${feed === program?.sourcePlungeFeed ? ' from the source plunge' : ''}`
    : 'Enter a safe plunge feed for this cutter and material';
  el('hole-summary').textContent = inBounds(inputs.cutter) && inBounds(inputs['hole-clearance']) && inBounds(inputs['hole-depth'])
    ? `Hole Ø ${distance(diameter)} · ${distance(inputs['hole-depth'])} deep · ${feedText}`
    : 'Check the cutter diameter, fit, and hole depth.';
}

function renderRegistrationGuide(tile) {
  const { index, phase } = registrationStep;
  const active = tile.index === index;
  const number = tile.index + 1;
  const workspace = `G${program.workspace}`;
  const center = plan.registration.centers[tile.index];
  const next = plan.registration.centers[tile.index + 1];
  const formatPoint = point => `CAM X ${display(point.x)}  Y ${distance(point.y)}`;
  let title = `Tile ${number} of ${plan.tiles.length}`;
  let summary = '';
  let instructions = [];
  let action = '';
  let confirm = false;
  if (phase === 'complete') {
    title = 'All tiles complete';
    summary = 'You confirmed the last tile finished.';
  } else if (!active) {
    summary = `Registration hole at ${formatPoint(center)}. Continue with tile ${index + 1} to advance the guide.`;
    action = `Go to tile ${index + 1}`;
  } else if (phase === 'setup' && index === 0) {
    title += ' · Set the first XY zero';
    summary = `First hole at ${formatPoint(center)}. Next hole at ${formatPoint(next)}.`;
    instructions = [
      `Clamp the stock against a straight fence parallel to ${plan.axis.toUpperCase()}. Check that both holes are in waste stock.`,
      `Locate the original CAM zero with your fixture or touch plate. Jog to the first hole, then set ${workspace} X0/Y0 there. Match the source Z datum.`
    ];
    confirm = true;
    action = 'First XY zero set';
  } else if (phase === 'setup') {
    title += ' · Index the stock';
    summary = `Slide ${distance(plan.stride)} toward −${plan.axis.toUpperCase()}. Keep the same ${workspace} XY zero.`;
    instructions = [
      `Wait for the spindle to stop. With Z raised clear, select ${workspace} and verify the cutter is at X0 Y0.`,
      'Release the clamps and slide the stock along the fence until the next hole is beneath the cutter.',
      'Jog Z down gently until the stationary cutter slips into the hole. Clamp the stock, retract the cutter and verify the original Z datum.'
    ];
    if (next) instructions.push('Check that the next hole is in waste stock and clear of the clamps.');
    action = 'Stock indexed and tool retracted';
  } else {
    title += ' · Run the tile';
    summary = next ? `Next registration hole at ${formatPoint(next)}.` : 'This is the final tile.';
    instructions = [
      'Load the tile in ncSender, then inspect and dry-run it before cutting.',
      next ? 'The file mills the next hole, runs the tile, then parks at XY zero with Z raised and the spindle off.'
        : 'Run the file and wait for the spindle to stop.'
    ];
    if (phase === 'prepared') action = 'Tile finished';
  }
  el('registration-title').textContent = title;
  el('registration-summary').textContent = summary;
  el('registration-instructions').replaceChildren(...instructions.map(text => {
    const item = document.createElement('li');
    item.textContent = text;
    return item;
  }));
  el('registration-instructions').hidden = !instructions.length;
  el('registration-confirm-label').hidden = !confirm;
  const button = el('registration-action');
  button.textContent = action;
  button.hidden = !action;
  button.disabled = (confirm && !el('registration-confirm').checked) || loadingTile;
  button.classList.toggle('primary', active && phase === 'setup');
}

function renderPlan() {
  const tile = selectedTile;
  const bounds = program?.bounds;
  const profile = settings.machines[Number(el('profiles').value)];
  const size = inBounds(inputs.x) && inBounds(inputs.y) ? ` · ${display(inputs.x)} × ${distance(inputs.y)}` : '';
  el('profile-summary').textContent = `${profile?.name ?? 'New machine'}${size}`;
  renderRegistrationSettings();
  el('zero-legend').textContent = plan?.registration ? 'Registration hole / XY zero' : 'XY zero';
  el('measure').textContent = bounds
    ? `X ${display(bounds.max.x - bounds.min.x, 2)} × Y ${display(bounds.max.y - bounds.min.y, 2)} ${units}`
    : 'Top view';
  el('entry-legend').hidden = !selectedTile?.seamEntries;
  el('other-legend').hidden = !selectedTile || plan.tiles.length < 2;
  el('steps').hidden = !tile;
  el('setup-toggle').hidden = !tile;
  if (tile) {
    el('tiles').replaceChildren(...plan.tiles.map(next => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `Tile ${next.index + 1}`;
      button.setAttribute('aria-pressed', next === tile);
      button.addEventListener('click', () => {
        selectedTile = next;
        status('export-message');
        renderPlan();
        el('tiles').children[next.index].focus();
      });
      return button;
    }));
    el('mark-guide').hidden = Boolean(registrationStep);
    el('registration-guide').hidden = !registrationStep;
    el('jog').hidden = !customElements.get('nc-jog-control');
    el('jog-help').textContent = registrationStep
      ? 'Use the jog controls to set the initial zero and to seat the stationary cutter. Keep Z clear before any XY move.'
      : 'Use ncSender’s controls to position the tool at the marked zero point. Stop the spindle and retract before moving the stock.';
    if (registrationStep) {
      renderRegistrationGuide(tile);
      renderExport();
      drawPlan();
      return;
    }
    const { origin, index } = tile;
    const previous = plan.tiles.slice(0, index).findLast(candidate => candidate.feedCount > 0);
    const axis = plan.axis.toUpperCase();
    const step = previous ? plan.stride * (index - previous.index) : 0;
    el('step-title').textContent = previous ? `Slide stock ${distance(step)} toward −${axis}` : 'Set the first XY zero';
    el('zero').textContent = `CAM mark · X ${display(origin.x)}  Y ${display(origin.y)} ${units}`;
    el('position').textContent = previous
      ? `Keep the same edge against your fence. Re-clamp, set G${program.workspace} X0/Y0 at the mark, and verify the original Z datum.`
      : `Measure from the original CAM zero. Mark that point on the stock or fixture and set G${program.workspace} X0/Y0 there. Match the source Z datum.`;
    el('previous').hidden = !previous;
    el('direction').hidden = !previous;
    el('diagram-label').textContent = previous ? 'Slide along the fence, then reclamp.' : 'Align one straight edge against a fence.';
    renderExport();
  }
  drawPlan();
}

function drawPlan() {
  const canvas = el('canvas');
  const ctx = canvas.getContext('2d');
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  pickOnCanvas = null;
  canvas.removeAttribute('data-pick');
  el('pick-legend').hidden = true;
  const zoom = zoomLevels[previewView.level];
  const zoomed = previewView.level > 0;
  canvas.toggleAttribute('data-zoomed', zoomed);
  el('plot-controls').hidden = !program;
  el('plot-pan').hidden = !zoomed;
  el('zoom-out').disabled = !zoomed;
  el('zoom-fit').disabled = !zoomed;
  el('zoom-in').disabled = previewView.level === zoomLevels.length - 1;
  const percentage = `${zoom * 100}%`;
  if (el('zoom-level').textContent !== percentage) el('zoom-level').textContent = percentage;
  if (!w || !h) return;
  const tileAxis = plan?.axis ?? 'x';
  const tilesAlongY = tileAxis === 'y';
  const colors = getComputedStyle(root);
  const color = name => colors.getPropertyValue(`--${name}`).trim();
  const ink = color('plot-active');
  const rust = color('accent');
  const ruler = color('mute');
  const grid = color('plot-grid');
  const paper = color('plot-background');
  const bounds = program?.bounds;
  const low = bounds?.min ?? { x: 0, y: 0 };
  const high = bounds?.max ?? { x: 900, y: 290 };
  const spanX = high.x - low.x;
  const spanY = high.y - low.y;
  const area = plan?.registration ? null : registrationArea();
  const first = firstHoleIn(area);
  const next = first ? { ...first, [area.axis]: first[area.axis] + inputs[area.axis] - inputs.overlap } : null;
  const holes = plan?.registration?.centers ?? (next ? [first, next] : []);
  const extra = area ? [area.low, area.shownHigh, ...holes] : holes;
  const minX = Math.min(low.x, ...extra.map(point => point.x));
  const maxX = Math.max(high.x, ...extra.map(point => point.x));
  const minY = Math.min(low.y, ...extra.map(point => point.y));
  const maxY = Math.max(high.y, ...extra.map(point => point.y));
  const plotWidth = maxX - minX;
  const plotHeight = maxY - minY;
  const plotW = Math.max(32, w - (tilesAlongY ? 120 : 76));
  const plotH = Math.max(32, h - 73);
  const scale = Math.min(plotW / Math.max(plotWidth, 1), plotH / Math.max(plotHeight, 1)) * zoom;
  previewView.scale = scale;
  const clampPan = (pan, span, viewport) => {
    const limit = Math.max(0, (span - viewport / scale) / 2);
    return Math.max(-limit, Math.min(limit, pan));
  };
  previewView.x = zoomed ? clampPan(previewView.x, plotWidth, plotW) : 0;
  previewView.y = zoomed ? clampPan(previewView.y, plotHeight, plotH) : 0;
  const offsetX = (w - plotWidth * scale) / 2 - previewView.x * scale;
  const offsetY = (h + plotHeight * scale) / 2 - 8 + previewView.y * scale;
  const screenX = x => offsetX + (x - minX) * scale;
  const screenY = y => offsetY - (y - minY) * scale;
  const project = point => [screenX(point.x), screenY(point.y)];

  const segment = (a, b) => {
    ctx.moveTo(...a);
    ctx.lineTo(...b);
  };
  const line = (a, b, color, dash = [], weight = 1) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = weight;
    ctx.setLineDash(dash);
    ctx.beginPath();
    segment(a, b);
    ctx.stroke();
    ctx.setLineDash([]);
  };
  const target = (x, y, color, radius = 6) => {
    ctx.fillStyle = paper;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
    line([x - radius - 2, y], [x + radius + 2, y], color, [], 1.5);
    line([x, y - radius - 2], [x, y + radius + 2], color, [], 1.5);
  };
  const text = (label, x, y, color = ruler, align = 'left') => {
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(label, x, y);
  };
  ctx.font = '600 12px Consolas, monospace';
  for (let x = 10.5; x < w; x += 16) line([x, 0], [x, h], grid);
  for (let y = 9.5; y < h; y += 16) line([0, y], [w, y], grid);
  const [left, bottom] = project(low);
  const [toolpathRight, toolpathTop] = project(high);
  const right = Math.max(left + 1, toolpathRight);
  const top = Math.min(bottom - 2, toolpathTop);

  if (!bounds) {
    ctx.fillStyle = color('plot-active-fill');
    ctx.fillRect(left, top, right - left, bottom - top);
    ctx.strokeStyle = ruler;
    ctx.strokeRect(left, top, right - left, bottom - top);
    const middle = (left + right) / 2;
    line([middle, top - 9], [middle, bottom + 8], rust, [5, 4]);
    target(left, bottom, ink);
    target(middle - 11, bottom, ink);
    text('FIRST POSITION', (left + middle) / 2, top + 18, ink, 'center');
    text('NEXT POSITION', (middle + right) / 2, top + 18, ink, 'center');
    ctx.font = '13px "Segoe UI", sans-serif';
    text('Load a program to draw your toolpath.', w / 2, bottom + 27, ink, 'center');
    canvas.setAttribute('aria-label', 'Illustration showing two stock positions along one axis.');
    return;
  }

  const seams = plan?.seams ?? [];
  const edges = [low[tileAxis], ...seams, high[tileAxis]];
  for (let i = 0; i < edges.length - 1; i++) {
    const start = edges[i];
    const end = edges[i + 1];
    const active = !selectedTile || i === selectedTile.index;
    const [tileLeft, tileTop, tileRight, tileBottom] = tilesAlongY
      ? [left, screenY(end), right, screenY(start)]
      : [screenX(start), top, Math.max(screenX(start) + 1, screenX(end)), bottom];
    const tileWidth = tileRight - tileLeft;
    const tileHeight = tileBottom - tileTop;
    ctx.fillStyle = color(active ? 'plot-active-fill' : 'plot-inactive-fill');
    ctx.fillRect(tileLeft, tileTop, tileWidth, tileHeight);
    if (plan && tilesAlongY && tileHeight > 16) {
      text(`TILE ${i + 1}`, right + 10, (tileTop + tileBottom) / 2 + 4, active ? ink : ruler);
    } else if (plan && !tilesAlongY && tileWidth > 32) {
      text(`TILE ${i + 1}`, (tileLeft + tileRight) / 2, top - 11, active ? ink : ruler, 'center');
    }
  }
  ctx.strokeStyle = ruler;
  ctx.strokeRect(left, top, right - left, bottom - top);
  for (const seam of seams) {
    if (tilesAlongY) {
      const y = screenY(seam);
      line([left - 6, y], [right + 5, y], rust, [6, 4], 2);
    } else {
      const x = screenX(seam);
      line([x, top - 6], [x, bottom + 5], rust, [6, 4], 2);
    }
  }
  if (area) {
    const [bandLeft, bandBottom] = project(area.low);
    const [bandRight, bandTop] = project(area.shownHigh);
    ctx.fillStyle = color('plot-pick-fill');
    ctx.fillRect(bandLeft, bandTop, bandRight - bandLeft, bandBottom - bandTop);
    ctx.strokeStyle = color('plot-pick');
    ctx.lineWidth = 1.7;
    ctx.setLineDash([4, 2]);
    ctx.strokeRect(bandLeft, bandTop, bandRight - bandLeft, bandBottom - bandTop);
    ctx.setLineDash([]);
    canvas.setAttribute('data-pick', '');
    el('pick-legend').hidden = false;
    const paddingX = area.axis === 'x' ? 12 : 0;
    const paddingY = area.axis === 'y' ? 12 : 0;
    pickOnCanvas = (x, y) => {
      if (x < bandLeft - paddingX || x > bandRight + paddingX ||
          y < bandTop - paddingY || y > bandBottom + paddingY) return null;
      // Give a narrow band a usable hit target while retaining the true extent on the plot.
      const pickedX = x < bandLeft || x > bandRight ? (bandLeft + bandRight) / 2 : x;
      const pickedY = y < bandTop || y > bandBottom ? (bandTop + bandBottom) / 2 : y;
      return { x: minX + (pickedX - offsetX) / scale, y: minY + (offsetY - pickedY) / scale };
    };
  }
  const paths = plan ? plan.tiles.map(tile => ({
    active: tile === selectedTile || !selectedTile,
    sections: tile.runs.map(run => run.moves)
  })).sort((a, b) => Number(a.active) - Number(b.active)) : [{ active: true, sections: program.sections }];
  for (const path of paths) {
    ctx.beginPath();
    for (const section of path.sections) {
      for (const move of section) if (!move.rapid) {
        const a = project(move.from);
        const b = project(move.to);
        if (a[0] !== b[0] || a[1] !== b[1]) segment(a, b);
        else { ctx.moveTo(a[0] + 1.5, a[1]); ctx.arc(...a, 1.5, 0, 2 * Math.PI); }
      }
    }
    ctx.strokeStyle = path.active ? ink : color('plot-inactive');
    ctx.lineWidth = path.active ? 2.25 : 1.6;
    ctx.stroke();
  }
  for (const run of selectedTile?.runs ?? []) if (run.seamEntry) {
    const [x, y] = project(run.entry);
    ctx.fillStyle = rust;
    ctx.beginPath();
    ctx.arc(x, y, 3.5, 0, 2 * Math.PI);
    ctx.fill();
    ctx.strokeStyle = paper;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  const targets = holes.length ? holes : plan?.tiles.map(tile => tile.origin) ?? [];
  targets.forEach((point, index) => {
    const active = !selectedTile || index === selectedTile.index;
    const [x, y] = project(point);
    target(x, y, active ? ink : ruler);
    if (holes.length) text(`${index + 1}`, x + 9, y - 7, active ? ink : ruler);
  });

  function dimension(a, b) {
    line(a, b, ruler);
    for (const [x, y] of [a, b]) line([x - 3, y + 3], [x + 3, y - 3], ruler);
  }
  if (!zoomed) {
    dimension([left, bottom + 19], [right, bottom + 19]);
    text(`X  ${distance(spanX)}`, (left + right) / 2, bottom + 35, ruler, 'center');
    if (spanY > 0) {
      dimension([left - 17, top], [left - 17, bottom]);
      ctx.save();
      ctx.translate(left - 26, (top + bottom) / 2);
      ctx.rotate(-Math.PI / 2);
      text(`Y  ${distance(spanY)}`, 0, 0, ruler, 'center');
      ctx.restore();
    }
  }
  const registrationDescription = `${holes.length ? ` ${holes.length} numbered registration holes.` : ''}` +
    (area ? ' A blue strip indicates permissible first-hole positions. Coordinates can be entered manually below.' : '');
  canvas.setAttribute('aria-label', `Top view of a ${distance(spanX)} by ${distance(spanY)} toolpath. ${plan?.tiles.length ?? 0} planned tiles.${registrationDescription} X increases to the right. Y increases upward.`);
}

function setPreviewLevel(level) {
  previewView.level = Math.max(0, Math.min(zoomLevels.length - 1, level));
  drawPlan();
}

function canFullScreen() {
  return document.fullscreenEnabled && typeof root.requestFullscreen === 'function';
}

function renderWindowToggle() {
  const button = el('window-toggle');
  if (document.fullscreenElement === root) button.textContent = 'Exit full screen';
  else if (root.hasAttribute('data-expanded')) button.textContent = 'Restore view';
  else button.textContent = canFullScreen() ? 'Full screen' : 'Expand view';
}

function canvasPosition(event) {
  const canvas = event.currentTarget;
  const { left, top, width, height } = canvas.getBoundingClientRect();
  return { x: (event.clientX - left) * canvas.clientWidth / width,
    y: (event.clientY - top) * canvas.clientHeight / height };
}

function markTilePrepared(preparedPlan, tile) {
  if (plan !== preparedPlan || !registrationStep || registrationStep.index !== tile.index) return;
  registrationStep.phase = 'prepared';
}

el('browse').addEventListener('click', () => el('file').click());
el('file').addEventListener('change', event => {
  const [file] = event.target.files;
  if (file) loadSource(async () => {
    if (file.size > 20_000_000) throw new Error('Choose a G-code file under 20 MB.');
    return { name: file.name, text: await file.text() };
  });
  event.target.value = '';
});
el('current').addEventListener('click', () => loadSource(async () => {
  const response = await fetch('/api/gcode-files/current/download');
  if (!response.ok) throw new Error('Open a G-code program in ncSender or choose a file here.');
  const header = response.headers.get('Content-Disposition') ?? '';
  const utfName = header.match(/filename\*=UTF-8''([^;]+)/i);
  const plainName = header.match(/filename=(?:"([^"]+)"|([^;]+))/i);
  const name = utfName ? decodeURIComponent(utfName[1]) : plainName?.[1] ?? plainName?.[2] ?? 'Current program.nc';
  return { name, text: await response.text() };
}));

for (const button of root.querySelectorAll('[data-units]')) {
  button.addEventListener('click', () => {
    units = button.dataset.units;
    renderUnits();
    if (canSave) saveSettings({ units });
  });
}
for (const id of Object.keys(inputs)) {
  el(id).addEventListener('input', () => {
    inputs[id] = el(id).valueAsNumber * factor();
    if (id === 'clearance' || id === 'seam-feed') {
      confirmedTiles.clear();
      status('export-message');
      renderExport();
    } else {
      invalidate();
    }
  });
}
el('axis').addEventListener('change', invalidate);
el('setup-toggle').addEventListener('click', event => {
  setSetupExpanded(event.currentTarget.getAttribute('aria-expanded') !== 'true');
});
el('alignment').addEventListener('change', () => {
  el('registration-fields').open = el('alignment').value === 'end-mill';
  if (el('registration-fields').open) el('hole-settings').open = Boolean(program) && !inBounds(inputs['hole-feed']);
  invalidate();
});
el('zoom-in').addEventListener('click', () => setPreviewLevel(previewView.level + 1));
el('zoom-out').addEventListener('click', () => setPreviewLevel(previewView.level - 1));
el('zoom-fit').addEventListener('click', () => setPreviewLevel(0));
el('window-toggle').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    if (document.fullscreenElement === root) {
      await document.exitFullscreen().catch(() => {});
    } else if (root.hasAttribute('data-expanded')) {
      root.removeAttribute('data-expanded');
    } else if (canFullScreen()) {
      try {
        await root.requestFullscreen();
      } catch {
        if (root.isConnected) root.setAttribute('data-expanded', '');
      }
    } else {
      root.setAttribute('data-expanded', '');
    }
  } finally {
    button.disabled = false;
    renderWindowToggle();
  }
});
root.addEventListener('fullscreenchange', renderWindowToggle);
for (const button of el('plot-pan').querySelectorAll('button')) {
  button.addEventListener('click', () => {
    previewView.x += Number(button.dataset.panX) * 40 / previewView.scale;
    previewView.y += Number(button.dataset.panY) * 40 / previewView.scale;
    drawPlan();
  });
}
el('canvas').addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0) return;
  skipPreviewClick = false;
  if (previewView.level) previewDrag = { ...canvasPosition(event), id: event.pointerId, moved: false };
});
el('canvas').addEventListener('pointermove', event => {
  if (previewDrag?.id !== event.pointerId) return;
  const point = canvasPosition(event);
  const dx = point.x - previewDrag.x;
  const dy = point.y - previewDrag.y;
  if (!previewDrag.moved) {
    if (Math.hypot(dx, dy) < 5) return;
    previewDrag.moved = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.setAttribute('data-dragging', '');
  }
  previewView.x -= dx / previewView.scale;
  previewView.y += dy / previewView.scale;
  Object.assign(previewDrag, point);
  if (!previewFrame) previewFrame = requestAnimationFrame(() => {
    previewFrame = 0;
    if (root.isConnected) drawPlan();
  });
});
for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
  el('canvas').addEventListener(type, event => {
    if (previewDrag?.id !== event.pointerId || (type === 'pointerleave' && previewDrag.moved)) return;
    skipPreviewClick = previewDrag.moved;
    previewDrag = null;
    event.currentTarget.removeAttribute('data-dragging');
  });
}
el('canvas').addEventListener('click', event => {
  if (!pickOnCanvas || skipPreviewClick) return;
  const { x, y } = canvasPosition(event);
  const point = pickOnCanvas(x, y);
  if (!point) {
    status('pick-message', 'Choose a point inside the blue strip.');
    return;
  }
  setInput('hole-x', Number(numberWord(point.x)));
  setInput('hole-y', Number(numberWord(point.y)));
  el('registration-fields').open = true;
  invalidate();
});
el('clear-hole').addEventListener('click', () => {
  setInput('hole-x', NaN);
  setInput('hole-y', NaN);
  invalidate();
});
el('profiles').addEventListener('change', () => {
  const selection = el('profiles').value;
  applyProfile(selection);
  invalidate();
  if (selection !== newMachineValue && canSave) saveSettings({ active: settings.machines[Number(selection)].name });
});
el('save').addEventListener('click', async () => {
  const selection = el('profiles').value;
  const adding = selection === newMachineValue;
  const name = adding ? el('name').value.trim() : settings.machines[Number(selection)].name;
  if (!name || !inBounds(inputs.x) || !inBounds(inputs.y)) {
    status('profile-message', 'Enter a machine name and two positive travel limits.');
    return;
  }
  const updated = { name, xMm: inputs.x, yMm: inputs.y };
  if (adding && settings.machines.some(profile => profile.name.toLowerCase() === name.toLowerCase())) {
    status('profile-message', 'That machine already exists. Select it to update its dimensions.');
    return;
  }
  const machines = adding ? [...settings.machines, updated]
    : settings.machines.map(profile => profile.name === name ? updated : profile);
  settings = { ...settings, machines, active: name };
  renderProfiles();
  if (canSave) await saveSettings({ machines, active: name, units }, 'Machine profile saved.');
  else status('profile-message', 'Machine updated for this preview. ncSender settings are unavailable.');
});

el('preview').addEventListener('click', () => {
  invalidate();
  try {
    if (registrationArea() && !['hole-x', 'hole-y'].every(key => Number.isFinite(inputs[key]))) {
      throw new Error('Pick the first hole in the blue strip or enter its coordinates.');
    }
    plan = planTiles(program, {
      axis: el('axis').value, xMm: inputs.x, yMm: inputs.y,
      overlap: inputs.overlap, stockTop: inputs.stock,
      registration: el('alignment').value === 'end-mill' ? {
        x: inputs['hole-x'], y: inputs['hole-y'], cutter: inputs.cutter,
        diameter: inputs.cutter + inputs['hole-clearance'], depth: inputs['hole-depth'], feed: inputs['hole-feed']
      } : null
    });
    if (plan.tiles.length === 1) {
      status('plan-message', 'The toolpath fits this profile. Use the original file with the source origin.', true);
    } else {
      selectedTile = plan.tiles[0];
      setSetupExpanded(false);
      if (plan.registration) {
        registrationStep = { index: 0, phase: 'setup' };
        el('registration-fields').open = false;
      }
      status('plan-message', `${plan.tiles.length} tiles along ${plan.axis.toUpperCase()}. Review the setup for each tile.`, true);
    }
    renderPlan();
  } catch (error) {
    if (el('alignment').value === 'end-mill') {
      el('registration-fields').open = true;
      if (!inBounds(inputs.cutter) || !['hole-clearance', 'hole-depth', 'hole-feed'].every(key => inBounds(inputs[key]))) {
        el('hole-settings').open = true;
      }
    }
    status('plan-message', error.message);
  }
});
el('registration-confirm').addEventListener('change', () => renderRegistrationGuide(selectedTile));
el('registration-action').addEventListener('click', () => {
  if (loadingTile) return;
  const step = registrationStep;
  if (selectedTile.index !== step.index) {
    selectedTile = plan.tiles[step.index];
  } else if (step.phase === 'setup') {
    step.phase = 'ready';
  } else if (step.phase === 'prepared') {
    const next = plan.tiles[step.index + 1];
    if (next) {
      step.index = next.index;
      step.phase = 'setup';
      selectedTile = next;
    } else {
      step.phase = 'complete';
    }
  }
  status('export-message');
  renderPlan();
  el('registration-title').focus();
});
el('seam-confirm').addEventListener('change', () => {
  if (!selectedTile) return;
  if (el('seam-confirm').checked) confirmedTiles.add(selectedTile.index);
  else confirmedTiles.delete(selectedTile.index);
  status('export-message');
  renderExport();
});
el('load-tile').addEventListener('click', async () => {
  if (el('load-tile').disabled || loadingTile) return;
  const tile = selectedTile;
  const loadingPlan = plan;
  try {
    const content = exportTile(loadingPlan, tile.index, { clearance: inputs.clearance, seamFeed: inputs['seam-feed'] });
    const filename = tileFile(tile);
    loadingTile = true;
    status('export-message');
    if (registrationStep) renderRegistrationGuide(selectedTile);
    renderExport();
    const response = await fetch('/api/gcode-files/load-temp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename, content }),
      signal: AbortSignal.timeout(30000)
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.success !== true) {
      throw new Error(typeof result?.error === 'string' ? result.error : `ncSender returned HTTP ${response.status}.`);
    }
    markTilePrepared(loadingPlan, tile);
    status('export-message', `Tile ${tile.index + 1} loaded. Inspect and dry-run it in ncSender before machining.`, true);
  } catch (error) {
    status('export-message', `Could not load tile ${tile.index + 1}. ${error.message}`);
  } finally {
    loadingTile = false;
    if (registrationStep && selectedTile) renderRegistrationGuide(selectedTile);
    renderExport();
  }
});
el('download').addEventListener('click', () => {
  if (el('download').disabled) return;
  try {
    const content = exportTile(plan, selectedTile.index, { clearance: inputs.clearance, seamFeed: inputs['seam-feed'] });
    const url = URL.createObjectURL(new Blob([content], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = tileFile(selectedTile);
    root.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    markTilePrepared(plan, selectedTile);
    if (registrationStep) renderRegistrationGuide(selectedTile);
    status('export-message', 'Tile downloaded. Preview and dry-run it in ncSender before machining.', true);
  } catch (error) {
    status('export-message', error.message);
  }
});
el('jog').addEventListener('toggle', () => {
  const panel = el('jog-panel');
  if (el('jog').open && !panel.firstElementChild) panel.append(document.createElement('nc-jog-control'));
});

const observer = new ResizeObserver(drawPlan);
observer.observe(el('canvas'));
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
function syncTheme() {
  const theme = document.body.classList;
  const dark = theme.contains('theme-dark') || (!theme.contains('theme-light') && systemTheme.matches);
  if (root.hasAttribute('data-dark') === dark) return;
  root.toggleAttribute('data-dark', dark);
  drawPlan();
}
const themeObserver = new MutationObserver(syncTheme);
themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
systemTheme.addEventListener('change', syncTheme);
const cleanup = new MutationObserver(() => {
  if (root.isConnected) return;
  observer.disconnect();
  themeObserver.disconnect();
  systemTheme.removeEventListener('change', syncTheme);
  cleanup.disconnect();
});
cleanup.observe(document.body, { childList: true, subtree: true });
syncTheme();
renderProfiles();
renderUnits();
renderWindowToggle();
// Settings load before profile editing so a slow response cannot overwrite the form.
for (const id of ['profiles', 'save', 'name', 'x', 'y']) el(id).disabled = true;
for (const button of root.querySelectorAll('[data-units]')) button.disabled = true;
readSettings().then(data => {
  if (Array.isArray(data.machines)) {
    const machines = data.machines.filter(profile => typeof profile?.name === 'string' && inBounds(profile.xMm) && inBounds(profile.yMm));
    if (machines.length) settings.machines = machines;
    if (typeof data.active === 'string') settings.active = data.active;
  }
  if (data.units === 'in') units = 'in';
  canSave = true;
  renderProfiles();
  renderUnits();
}).catch(() => {
  status('profile-message', 'ncSender settings unavailable. Profile changes apply to this session.');
}).finally(() => {
  for (const id of ['profiles', 'save', 'name', 'x', 'y']) el(id).disabled = false;
  for (const button of root.querySelectorAll('[data-units]')) button.disabled = false;
});
