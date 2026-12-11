const root = document.getElementById('long-stock-tiling');
const el = id => root.querySelector(`[data-id="${id}"]`);
const endpoint = '/api/plugins/app.rapidcam.woodworking-tiler/settings';
const machine = { name: 'Sienci LongMill Mk2.5', xMm: 762, yMm: 762 };
const newMachineValue = 'new';
const inputs = {
  x: 762, y: 762, overlap: 25, stock: 0, clearance: NaN, 'seam-feed': NaN,
  'hole-x': NaN, 'hole-y': NaN, cutter: 3.175, 'hole-diameter': NaN, 'hole-depth': NaN, 'hole-feed': NaN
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
  else if (seam && !hasFeed) reason = 'Enter a seam plunge feed, then confirm seam re-entry to download.';
  else if (seam && !confirmedTiles.has(tile.index)) reason = 'Check “Confirm seam re-entry” to enable download.';
  el('download').textContent = `Download tile ${tile.index + 1}`;
  el('download').disabled = Boolean(reason);
  el('download-info').textContent = reason || tileFile(tile);
}

function renderRegistrationRange() {
  const enabled = el('alignment').value === 'end-mill';
  el('registration-fields').hidden = !enabled;
  if (!enabled) return;
  const axis = el('axis').value;
  const cross = axis === 'x' ? 'y' : 'x';
  const radius = Math.max(0, (inputs['hole-diameter'] - inputs.cutter) / 2) || 0;
  let message = 'Load a program to see the allowed first-hole range.';
  if (program) {
    const range = (key, span) => {
      const start = program.bounds.min[key];
      return `${key.toUpperCase()} ${display(start + radius, 6)} to ${display(start + span - radius, 6)} ${units}`;
    };
    message = inputs.overlap > 0 && inputs.overlap >= 2 * radius && inputs[cross] >= 2 * radius
      ? `First hole range: ${range(axis, inputs.overlap)} and ${range(cross, inputs[cross])}.`
      : 'Set travel and overlap wide enough for the cutter’s circular path.';
  }
  el('registration-range').textContent = message;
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
      'Download the file, load it in ncSender, and inspect and dry-run it before cutting.',
      next ? 'The file mills the next hole, runs the tile, then parks at XY zero with Z raised and the spindle off.'
        : 'Run the file and wait for the spindle to stop.'
    ];
    if (phase === 'downloaded') action = 'Tile finished';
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
  button.disabled = confirm && !el('registration-confirm').checked;
  button.classList.toggle('primary', active && phase === 'setup');
}

function renderPlan() {
  const tile = selectedTile;
  const bounds = program?.bounds;
  const profile = settings.machines[Number(el('profiles').value)];
  const size = inBounds(inputs.x) && inBounds(inputs.y) ? ` · ${display(inputs.x)} × ${distance(inputs.y)}` : '';
  el('profile-summary').textContent = `${profile?.name ?? 'New machine'}${size}`;
  renderRegistrationRange();
  el('zero-legend').textContent = plan?.registration ? 'Registration hole / XY zero' : 'XY zero';
  el('measure').textContent = bounds
    ? `X ${display(bounds.max.x - bounds.min.x, 2)} × Y ${display(bounds.max.y - bounds.min.y, 2)} ${units}`
    : 'Top view';
  el('entry-legend').hidden = !selectedTile?.seamEntries;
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
  if (!w || !h) return;
  const horizontal = plan?.axis ?? el('axis').value;
  const vertical = horizontal === 'x' ? 'y' : 'x';
  const ink = '#1b5045';
  const rust = '#963c28';
  const ruler = '#5c6c62';
  const grid = '#e0ddcf';
  const paper = '#f3f0e3';
  const bounds = program?.bounds;
  const low = bounds?.min ?? { x: 0, y: 0 };
  const high = bounds?.max ?? { [horizontal]: 900, [vertical]: 290 };
  const length = high[horizontal] - low[horizontal];
  const width = high[vertical] - low[vertical];
  const holes = plan?.registration?.centers ?? [];
  const minX = Math.min(low[horizontal], ...holes.map(hole => hole[horizontal]));
  const maxX = Math.max(high[horizontal], ...holes.map(hole => hole[horizontal]));
  const minY = Math.min(low[vertical], ...holes.map(hole => hole[vertical]));
  const maxY = Math.max(high[vertical], ...holes.map(hole => hole[vertical]));
  const plotLength = maxX - minX;
  const plotWidth = maxY - minY;
  const plotW = Math.max(32, w - 76);
  const plotH = Math.max(32, h - 73);
  const scale = Math.min(plotW / Math.max(plotLength, 1), plotH / Math.max(plotWidth, 1));
  const offsetX = (w - plotLength * scale) / 2;
  const offsetY = (h + plotWidth * scale) / 2 - 8;
  const project = point => [offsetX + (point[horizontal] - minX) * scale,
    offsetY - (point[vertical] - minY) * scale];

  const segment = (a, b) => {
    ctx.moveTo(...a);
    ctx.lineTo(...b);
  };
  const line = (a, b, color, dash = []) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.setLineDash(dash);
    ctx.beginPath();
    segment(a, b);
    ctx.stroke();
    ctx.setLineDash([]);
  };
  const target = (x, y, color, radius = 5) => {
    ctx.fillStyle = paper;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
    line([x - radius - 2, y], [x + radius + 2, y], color);
    line([x, y - radius - 2], [x, y + radius + 2], color);
  };
  const text = (label, x, y, color = ruler, align = 'left') => {
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(label, x, y);
  };
  ctx.font = '11px Consolas, monospace';
  for (let x = 10.5; x < w; x += 16) line([x, 0], [x, h], grid);
  for (let y = 9.5; y < h; y += 16) line([0, y], [w, y], grid);
  const [left, bottom] = project(low);
  const [right, toolpathTop] = project(high);
  const top = Math.min(bottom - 2, toolpathTop);

  if (!bounds) {
    ctx.fillStyle = '#e6e7d7';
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

  const seams = [low[horizontal], ...(plan?.seams ?? []), high[horizontal]];
  for (let i = 0; i < seams.length - 1; i++) {
    const a = left + (seams[i] - low[horizontal]) * scale;
    const b = left + (seams[i + 1] - low[horizontal]) * scale;
    const active = !selectedTile || i === selectedTile.index;
    ctx.fillStyle = active ? '#dce7d9' : '#ece8da';
    ctx.fillRect(a, top, b - a, bottom - top);
    if (plan && b - a > 32) text(`TILE ${i + 1}`, (a + b) / 2, top - 11, active ? ink : ruler, 'center');
  }
  ctx.strokeStyle = ruler;
  ctx.strokeRect(left, top, Math.max(right - left, 1), bottom - top);
  for (const seam of plan?.seams ?? []) {
    const x = left + (seam - low[horizontal]) * scale;
    line([x, top - 6], [x, bottom + 5], rust, [4, 4]);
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
    ctx.strokeStyle = path.active ? ink : '#8e9a8f';
    ctx.lineWidth = path.active ? 1.25 : 1;
    ctx.stroke();
  }
  for (const run of selectedTile?.runs ?? []) if (run.seamEntry) {
    const [x, y] = project(run.entry);
    ctx.fillStyle = rust;
    ctx.beginPath();
    ctx.arc(x, y, 2.7, 0, 2 * Math.PI);
    ctx.fill();
  }
  for (const tile of plan?.tiles ?? []) {
    const hole = holes[tile.index];
    const active = tile === selectedTile;
    const [x, y] = project(hole ?? tile.origin);
    target(x, y, active ? ink : ruler);
    if (hole) text(`${tile.index + 1}`, x + 9, y - 7, active ? ink : ruler);
  }

  function dimension(a, b) {
    line(a, b, ruler);
    for (const [x, y] of [a, b]) line([x - 3, y + 3], [x + 3, y - 3], ruler);
  }
  dimension([left, bottom + 19], [right, bottom + 19]);
  text(`${horizontal.toUpperCase()}  ${distance(length)}`, (left + right) / 2, bottom + 35, ruler, 'center');
  if (width > 0) {
    dimension([left - 17, top], [left - 17, bottom]);
    ctx.save();
    ctx.translate(left - 26, (top + bottom) / 2);
    ctx.rotate(-Math.PI / 2);
    text(`${vertical.toUpperCase()}  ${distance(width)}`, 0, 0, ruler, 'center');
    ctx.restore();
  }
  const registrationDescription = holes.length ? ` ${holes.length} numbered registration holes.` : '';
  canvas.setAttribute('aria-label', `Top view of a ${distance(length)} by ${distance(width)} toolpath. ${plan?.tiles.length ?? 0} planned tiles.${registrationDescription} ${horizontal.toUpperCase()} increases across the view.`);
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
    plan = planTiles(program, {
      axis: el('axis').value, xMm: inputs.x, yMm: inputs.y,
      overlap: inputs.overlap, stockTop: inputs.stock,
      registration: el('alignment').value === 'end-mill' ? {
        x: inputs['hole-x'], y: inputs['hole-y'], cutter: inputs.cutter,
        diameter: inputs['hole-diameter'], depth: inputs['hole-depth'], feed: inputs['hole-feed']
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
    if (el('alignment').value === 'end-mill') el('registration-fields').open = true;
    status('plan-message', error.message);
  }
});
el('registration-confirm').addEventListener('change', () => renderRegistrationGuide(selectedTile));
el('registration-action').addEventListener('click', () => {
  const step = registrationStep;
  if (selectedTile.index !== step.index) {
    selectedTile = plan.tiles[step.index];
  } else if (step.phase === 'setup') {
    step.phase = 'ready';
  } else if (step.phase === 'downloaded') {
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
    if (registrationStep) {
      registrationStep.phase = 'downloaded';
      renderRegistrationGuide(selectedTile);
    }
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
const cleanup = new MutationObserver(() => {
  if (root.isConnected) return;
  observer.disconnect();
  cleanup.disconnect();
});
cleanup.observe(document.body, { childList: true, subtree: true });
renderProfiles();
renderUnits();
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
