'use strict';

/* ── Safe templating: every interpolated value is escaped unless it is
      already the result of html`` . ─────────────────────────────── */
class Safe { constructor(s) { this.s = s; } toString() { return this.s; } }
const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const part = v => Array.isArray(v) ? v.map(part).join('') : v instanceof Safe ? v.s : v === null || v === undefined || v === false ? '' : esc(v);
const html = (strings, ...values) => new Safe(strings.reduce((out, s, i) => out + s + (i < values.length ? part(values[i]) : ''), ''));

const $ = (sel, root = document) => root.querySelector(sel);
const main = $('#main');
const dialog = $('#dialog');

let meta, state;
let draft = newDraft();
const filters = { stage: 'all', q: '', ward: 'all' };

/* ── Data ─────────────────────────────────────────────────────── */
async function api(path, data) {
  const res = await fetch(path, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || 'Something went wrong. Please try again.');
  return out;
}
const refresh = async () => { state = await api('/api/state'); };

const STAGES = {
  waiting: ['Waiting for bed', 'warn'], admitted: ['In care', 'info'],
  planning: ['Discharge planning', 'info'], ready: ['Ready to discharge', 'good'],
  discharged: ['Discharged', ''], cancelled: ['Cancelled', ''],
};
const active = () => state.patients.filter(p => ['admitted', 'planning', 'ready'].includes(p.stage));
const inStage = s => state.patients.filter(p => p.stage === s);
const find = id => state.patients.find(p => p.id === id);
const occupant = () => Object.fromEntries(active().map(p => [p.bed, p]));
const freeBeds = dept => {
  const taken = occupant();
  return meta.departments.find(d => d.name === dept).beds.filter(b => !taken[b] && !state.cleaning.includes(b));
};
const totalBeds = () => meta.departments.reduce((n, d) => n + d.beds.length, 0);
const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / 864e5);
const daysLeft = p => daysBetween(state.today, p.expected_discharge);
const fmt = (iso, opts = { day: 'numeric', month: 'short', year: 'numeric' }) =>
  iso ? new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', opts) : '—';
const nDays = n => `${n} day${n === 1 ? '' : 's'}`;
const err = m => m.MAE.toFixed(1);
const short = iso => fmt(iso, { day: 'numeric', month: 'short' });
/* Emergency and more severe patients are offered a bed first. */
const priority = p => (p.inputs.admission_type === 'Emergency' ? 3 : 0) + p.inputs.severity;
const waitingList = () => inStage('waiting').sort((a, b) => priority(b) - priority(a) || a.id.localeCompare(b.id));

/* ── Shared pieces ────────────────────────────────────────────── */
const badge = (text, tone = '') => html`<span class="badge ${tone}">${text}</span>`;
const stageBadge = p => badge(...STAGES[p.stage]);
function dueBadge(p) {
  if (!p.expected_discharge || ['discharged', 'cancelled'].includes(p.stage)) return '';
  const d = daysLeft(p);
  if (d < 0) return badge(`${-d} day${d === -1 ? '' : 's'} overdue`, 'warn');
  if (d === 0) return badge('Due today', 'good');
  return html`<span class="small muted num">in ${d} day${d === 1 ? '' : 's'}</span>`;
}
const severityBadge = p => p.inputs.severity === 3 ? badge('Severe', 'bad') : p.inputs.severity === 2 ? badge('Moderate', 'warn') : badge('Mild');
const patientLink = p => html`<a href="#/patients/${p.id}">${p.name}</a>`;
const head = (title, sub, actions = '') => html`<div class="head"><div><h1>${title}</h1><p>${sub}</p></div><div class="row">${actions}</div></div>`;
const empty = (text, action = '') => html`<div class="empty"><p>${text}</p>${action}</div>`;

function toast(message, fail = false) {
  const el = document.createElement('div');
  el.textContent = message;
  if (fail) el.className = 'fail';
  $('#toast').appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

/* ── Overview ─────────────────────────────────────────────────── */
function columnChart(rows, label, unit) {
  const max = Math.max(1, ...rows.map(r => r.value));
  return html`
    <div class="bars" role="img" aria-label="${label}">
      ${rows.map(r => html`<div class="col" tabindex="0" data-tip="${r.name}: ${r.value} ${unit}"><i style="height:${r.value / max * 100}%"></i></div>`)}
    </div>
    <div class="axis">${rows.map((r, i) => html`<span>${rows.length <= 8 || i % 3 === 1 ? r.tick : ''}</span>`)}</div>
    <p class="hint">Peak ${Math.max(...rows.map(r => r.value))} ${unit}</p>
    <details><summary>View as table</summary><div class="table-wrap"><table><tbody>
      ${rows.map(r => html`<tr><td>${r.name}</td><td class="num">${r.value}</td></tr>`)}
    </tbody></table></div></details>`;
}

function overview() {
  const beds = totalBeds(), inpatients = active();
  const free = beds - inpatients.length - state.cleaning.length;
  const due = inpatients.filter(p => daysLeft(p) <= 0).sort((a, b) => daysLeft(a) - daysLeft(b));
  const waiting = waitingList();
  const forecast = Array.from({ length: 7 }, (_, i) => {
    const day = new Date(state.today + 'T00:00:00Z');
    day.setUTCDate(day.getUTCDate() + i + 1);
    const iso = day.toISOString().slice(0, 10);
    return { name: short(iso), tick: short(iso), value: inpatients.filter(p => p.expected_discharge === iso).length };
  });
  const wards = meta.departments.map(d => ({ name: d.name, total: d.beds.length, used: inpatients.filter(p => p.department === d.name).length }))
    .sort((a, b) => b.used / b.total - a.used / a.total);
  const flow = [
    ['#/patients', 'waiting', waiting.length, 'Waiting for bed'],
    ['#/patients', 'admitted', inStage('admitted').length, 'In care'],
    ['#/discharges', '', inStage('planning').length, 'Discharge planning'],
    ['#/discharges', '', inStage('ready').length, 'Ready to discharge'],
    ['#/beds', '', state.cleaning.length, 'Beds to clean'],
  ];
  const row = (p, sub, extra, action) => html`<li><div class="who">${patientLink(p)}<div class="small muted">${sub}</div></div>
    <div class="row nowrap">${extra}<a class="btn sm" href="#/patients/${p.id}">${action}</a></div></li>`;
  const ward = w => html`<div class="dept-row"><span>${w.name}</span><div class="meter" data-tip="${Math.round(w.used / w.total * 100)}% occupied"><i style="width:${w.used / w.total * 100}%"></i></div><span class="num">${w.used}/${w.total}</span></div>`;

  return html`
    ${head('Overview', 'Where every patient is, and what needs doing next.')}
    <ol class="flow" aria-label="Patient flow">
      ${flow.map(([href, stage, n, label]) => html`<li><a href="${href}" data-stage="${stage}"><b class="num">${n}</b><span>${label}</span></a></li>`)}
    </ol>
    <div class="split wide">
      <div class="stack">
        <div class="grid2">
          <section class="card"><div class="card-head"><h2>Due for discharge</h2>${due.length ? badge(String(due.length), 'warn') : ''}</div>
            ${due.length ? html`<ul class="list">${due.slice(0, 5).map(p => row(p, `${p.department} · ${p.bed}`, dueBadge(p), 'Plan'))}</ul>
              ${due.length > 5 ? html`<p class="small card-foot"><a href="#/discharges">View all discharges</a></p>` : ''}`
              : empty('No discharges are due.')}
          </section>
          <section class="card"><div class="card-head"><h2>Waiting for a bed</h2>${waiting.length ? badge(String(waiting.length), 'warn') : ''}</div>
            ${waiting.length ? html`<ul class="list">${waiting.slice(0, 5).map(p => row(p, `${p.department} · ${p.inputs.admission_type}`, severityBadge(p), 'Assign'))}</ul>`
              : empty('Nobody is waiting.', html`<a class="btn sm" href="#/admit">Admit a patient</a>`)}
          </section>
        </div>
        <div class="grid2">
          <section class="card"><h2>Patients in hospital, last 14 days</h2>
            ${columnChart(state.trend.map(t => ({ name: short(t.date), tick: short(t.date), value: t.patients })), 'Patients in hospital over the last 14 days', 'patients')}
          </section>
          <section class="card"><h2>Expected discharges, next 7 days</h2>
            ${columnChart(forecast, 'Expected discharges over the next 7 days', 'discharges')}
          </section>
        </div>
      </div>
      <div class="stack">
        <section class="card"><h2>Bed capacity</h2>
          <div class="hero"><b class="num">${free}</b><span>of ${beds} beds free</span></div>
          <div class="meter" data-tip="${Math.round(inpatients.length / beds * 100)}% occupied"><i style="width:${inpatients.length / beds * 100}%"></i></div>
          <dl class="stats">
            <div><dt>Occupancy</dt><dd>${Math.round(inpatients.length / beds * 100)}%</dd></div>
            <div><dt>Severe cases</dt><dd>${inpatients.filter(p => p.inputs.severity === 3).length}</dd></div>
            <div><dt>Due or overdue</dt><dd>${due.length}</dd></div>
          </dl>
        </section>
        <section class="card"><h2>Busiest departments</h2>
          ${wards.slice(0, 7).map(ward)}
          <details><summary>Show all departments</summary>${wards.slice(7).map(ward)}</details>
        </section>
      </div>
    </div>`;
}

/* ── Admission wizard: Patient → Assessment → Bed → Confirm ───── */
function newDraft() {
  return {
    step: 0, errors: {}, estimate: null, name: '', diagnosis: '', department: '', bed: null, model: null,
    inputs: {
      age: '', gender: '', marital: '', ses: 'Middle', insurance: '', admission_type: '', hour: 0,
      severity: 1, comorbidity: 0, charlson: 0, infection: 0, surgery: 0, surg_dur: 0, n_proc: 1, n_meds: 3,
      wt_loss: 0, diet: 0, func: 0, malnut: 0, bmi: '', sbp: '', dbp: '', temp: '', glucose: '', prev_adm: 0, op_visits: 0,
    },
  };
}
const STEPS = ['Patient details', 'Clinical assessment', 'Stay estimate and bed', 'Review and admit'];
const FIELD_LABELS = {
  age: 'Age (years)', gender: 'Gender', marital: 'Marital status', ses: 'Socioeconomic status', insurance: 'Insurance',
  admission_type: 'Admission type', hour: 'Arrival time', severity: 'Severity of illness', charlson: 'Charlson index (0–10)',
  surg_dur: 'Surgery duration (minutes)', n_proc: 'Procedures', n_meds: 'Medications', prev_adm: 'Previous admissions',
  op_visits: 'Outpatient visits, last 30 days', bmi: 'BMI', sbp: 'Systolic BP (mmHg)', dbp: 'Diastolic BP (mmHg)',
  temp: 'Temperature (°C)', glucose: 'Blood glucose (mg/dL)',
};
const FLAG_LABELS = {
  comorbidity: 'Has other long-term conditions', infection: 'Has an infection', surgery: 'Surgery needed',
  wt_loss: 'Recent weight loss', diet: 'Change in diet', func: 'Change in daily function', malnut: 'Malnutrition',
};

const field = (id, label, control, error, hint) => html`<div class="field"><label for="f-${id}">${label}</label>${control}
  ${hint ? html`<span class="hint">${hint}</span>` : ''}${error ? html`<span class="error" id="e-${id}">${error}</span>` : ''}</div>`;
const invalid = id => draft.errors[id] ? html`aria-invalid="true" aria-describedby="e-${id}"` : '';
function select(id, value, options, placeholder = 'Select…', invalidAttr = '') {
  return html`<select id="f-${id}" name="${id}" ${invalidAttr}>
    ${placeholder ? html`<option value="">${placeholder}</option>` : ''}
    ${options.map(o => { const [v, l] = Array.isArray(o) ? o : [o, o]; return html`<option value="${v}" ${String(v) === String(value) ? 'selected' : ''}>${l}</option>`; })}
  </select>`;
}
function numberInput(key, value, errors = {}) {
  const [min, max] = meta.ranges[key];
  return field(key, FIELD_LABELS[key],
    html`<input id="f-${key}" name="${key}" type="number" inputmode="decimal" min="${min}" max="${max}" step="${['bmi', 'temp'].includes(key) ? '0.1' : '1'}" value="${value}" ${errors[key] ? html`aria-invalid="true"` : ''}>`,
    errors[key], `${min} to ${max}`);
}
const flag = (key, value) => html`<label class="check"><input type="checkbox" name="${key}" ${value ? 'checked' : ''}><span>${FLAG_LABELS[key]}</span></label>`;
const severitySelect = value => field('severity', FIELD_LABELS.severity, select('severity', value, [[1, '1 · Mild'], [2, '2 · Moderate'], [3, '3 · Severe']], ''));
const choice = key => field(key, FIELD_LABELS[key], select(key, draft.inputs[key], meta.choices[key], 'Select…', invalid(key)), draft.errors[key]);

function stepPatient() {
  return html`<fieldset><legend>Who is the patient?</legend><div class="fields">
      ${field('name', 'Full name', html`<input id="f-name" name="name" maxlength="80" autocomplete="off" value="${draft.name}" ${invalid('name')}>`, draft.errors.name)}
      ${numberInput('age', draft.inputs.age, draft.errors)}
      ${choice('gender')}${choice('marital')}${choice('ses')}${choice('insurance')}
    </div></fieldset>
    <fieldset><legend>Why are they here?</legend><div class="fields">
      ${choice('admission_type')}
      ${field('diagnosis', 'Primary diagnosis', select('diagnosis', draft.diagnosis, Object.keys(meta.diagnoses), 'Select…', invalid('diagnosis')), draft.errors.diagnosis)}
      ${field('hour', FIELD_LABELS.hour, select('hour', draft.inputs.hour, [[0, '09:00–12:00'], [1, '12:00–15:00'], [2, '15:00–18:00'], [3, '18:00–21:00']], ''))}
      ${numberInput('prev_adm', draft.inputs.prev_adm, draft.errors)}
      ${numberInput('op_visits', draft.inputs.op_visits, draft.errors)}
    </div></fieldset>`;
}

function stepAssessment() {
  const i = draft.inputs;
  return html`<fieldset><legend>Vital signs</legend><div class="fields">
      ${['sbp', 'dbp', 'temp', 'glucose', 'bmi'].map(k => numberInput(k, i[k], draft.errors))}
    </div></fieldset>
    <fieldset><legend>Condition</legend><div class="fields" style="margin-bottom:16px">
      ${severitySelect(i.severity)}${numberInput('n_proc', i.n_proc, draft.errors)}${numberInput('n_meds', i.n_meds, draft.errors)}
    </div>
    <div class="checks">${Object.keys(FLAG_LABELS).map(k => flag(k, i[k]))}</div></fieldset>
    <div class="fields">
      <div data-when="comorbidity" ${i.comorbidity ? '' : 'hidden'}>${numberInput('charlson', i.charlson, draft.errors)}</div>
      <div data-when="surgery" ${i.surgery ? '' : 'hidden'}>${numberInput('surg_dur', i.surg_dur, draft.errors)}</div>
    </div>`;
}

const bedButtons = (dept, selected) => freeBeds(dept).length
  ? html`<div class="beds">${freeBeds(dept).map(b => html`<button type="button" class="bed free" data-action="pick-bed" data-bed="${b}" aria-pressed="${b === selected}"><b>${b}</b><span>${b === selected ? 'Selected' : 'Free'}</span></button>`)}</div>`
  : empty(`${dept} has no free beds. Choose another department, or add the patient to the waiting list.`);

function estimateCard() {
  const e = draft.estimate, m = meta.models[e.model];
  return html`<div class="estimate" aria-live="polite">
    <div><div class="big num">${e.los}</div><div class="small">day${e.los === 1 ? '' : 's'} expected</div></div>
    <div><strong>Likely discharge ${fmt(e.discharge_date)}</strong><div class="small muted">${e.category} stay · typical error about ±${err(m)} days. This is a planning estimate, not a clinical decision.</div></div>
  </div>`;
}

function stepBed() {
  const depts = meta.departments.map(d => [d.name, `${d.name} (${freeBeds(d.name).length} free)`]);
  return html`${estimateCard()}
    <div class="fields" style="margin-bottom:16px">
      ${field('department', 'Department', select('department', draft.department, depts, ''), draft.errors.department, `Suggested for ${draft.diagnosis}: ${meta.diagnoses[draft.diagnosis]}`)}
      ${field('model', 'Prediction model', select('model', draft.estimate.model, Object.entries(meta.models).map(([n, m]) => [n, `${n} (±${err(m)} d)`]), ''), null, `${meta.default_model} has the lowest error`)}
    </div>
    ${draft.inputs.infection ? html`<p>${badge('Infection: follow isolation precautions', 'warn')}</p>` : ''}
    <h3>Choose a bed</h3>${bedButtons(draft.department, draft.bed)}
    ${draft.errors.bed ? html`<p class="error">${draft.errors.bed}</p>` : ''}`;
}

function stepReview() {
  const i = draft.inputs;
  const row = (k, v) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`;
  return html`${estimateCard()}<dl class="facts">
    ${row('Name', draft.name)}${row('Age and gender', `${i.age}, ${i.gender}`)}${row('Admission type', i.admission_type)}
    ${row('Diagnosis', draft.diagnosis)}${row('Severity', ['', 'Mild', 'Moderate', 'Severe'][i.severity])}
    ${row('Blood pressure', `${i.sbp}/${i.dbp}`)}${row('Temperature', `${i.temp} °C`)}${row('Insurance', i.insurance)}
    ${row('Department', draft.department)}${row('Bed', draft.bed || 'Waiting list')}
  </dl>`;
}

function summaryPanel() {
  const i = draft.inputs, e = draft.estimate;
  const line = (k, v) => html`<div><dt>${k}</dt><dd class="${v ? '' : 'muted'}">${v || 'Not yet'}</dd></div>`;
  return html`<h2>Admission summary</h2>
    ${e && draft.step >= 2 ? html`<div class="hero"><b class="num">${e.los}</b><span>day${e.los === 1 ? '' : 's'} expected · leaves ${short(e.discharge_date)}</span></div>` : ''}
    <dl class="lines">
      ${line('Name', draft.name.trim())}${line('Age', i.age)}${line('Gender', i.gender)}
      ${line('Admission', i.admission_type)}${line('Diagnosis', draft.diagnosis)}
      ${line('Severity', draft.step >= 1 ? ['', 'Mild', 'Moderate', 'Severe'][i.severity] : '')}
      ${line('Department', draft.department)}${line('Bed', draft.bed)}
    </dl>`;
}

function admit() {
  const s = draft.step;
  const nextLabel = ['Continue to assessment', 'Estimate stay', 'Review', draft.bed ? `Admit to bed ${draft.bed}` : 'Add to waiting list'][s];
  return html`${head('New admission', 'Register, assess, estimate the stay, then place the patient.')}
    <ol class="steps">${STEPS.map((t, i) => html`<li class="${i < s ? 'done' : ''}" ${i === s ? html`aria-current="step"` : ''}>${i + 1}. ${t}</li>`)}</ol>
    <div class="split wide"><form class="card" id="wizard" novalidate>
      ${[stepPatient, stepAssessment, stepBed, stepReview][s]()}
      <div class="form-foot">
        <div class="row">${s ? html`<button type="button" class="btn" data-action="back">Back</button>` : ''}<button type="button" class="btn ghost" data-action="reset">Clear form</button></div>
        <div class="row">
          ${s === 2 ? html`<button type="button" class="btn" data-action="wait">Use waiting list</button>` : ''}
          <button type="submit" class="btn primary">${nextLabel}</button>
        </div>
      </div>
    </form><aside class="card sticky" id="summary">${summaryPanel()}</aside></div>`;
}

function readForm(form, target) {
  for (const el of form.elements) {
    if (!el.name) continue;
    const value = el.type === 'checkbox' ? Number(el.checked) : el.value;
    if (['name', 'diagnosis', 'department', 'model'].includes(el.name)) target[el.name] = value;
    else target.inputs[el.name] = value;
  }
}

function validateStep() {
  const errors = {};
  const needNumber = keys => keys.forEach(k => {
    const [min, max] = meta.ranges[k], v = draft.inputs[k];
    if (v === '' || Number(v) < min || Number(v) > max) errors[k] = v === '' ? 'Required' : `Enter ${min} to ${max}`;
  });
  if (draft.step === 0) {
    if (!draft.name.trim()) errors.name = 'Required';
    ['gender', 'marital', 'insurance', 'admission_type'].forEach(k => { if (!draft.inputs[k]) errors[k] = 'Required'; });
    if (!draft.diagnosis) errors.diagnosis = 'Required';
    needNumber(['age', 'prev_adm', 'op_visits']);
  }
  if (draft.step === 1) {
    needNumber(['sbp', 'dbp', 'temp', 'glucose', 'bmi', 'n_proc', 'n_meds']);
    if (draft.inputs.comorbidity) needNumber(['charlson']);
    if (draft.inputs.surgery) needNumber(['surg_dur']);
  }
  draft.errors = errors;
  return !Object.keys(errors).length;
}

/* Values hidden because their checkbox is off are sent as zero. */
const payloadInputs = () => ({
  ...draft.inputs,
  charlson: draft.inputs.comorbidity ? draft.inputs.charlson : 0,
  surg_dur: draft.inputs.surgery ? draft.inputs.surg_dur : 0,
});
const estimate = async () => { draft.estimate = await api('/api/predict', { inputs: payloadInputs(), model: draft.model }); };

async function submitWizard() {
  if (draft.step < 2) {
    if (!validateStep()) { render(); $('[aria-invalid="true"]')?.focus(); return; }
    if (draft.step === 1) {
      await estimate();
      if (!draft.department) draft.department = meta.diagnoses[draft.diagnosis];
    }
  } else if (draft.step === 2) {
    if (!draft.bed) { draft.errors = { bed: 'Select a bed, or use the waiting list.' }; render(); return; }
    draft.errors = {};
  } else {
    const p = await api('/api/patients', {
      name: draft.name, diagnosis: draft.diagnosis, department: draft.department,
      bed: draft.bed, model: draft.estimate.model, inputs: payloadInputs(),
    });
    await refresh();
    draft = newDraft();
    toast(p.bed ? `${p.name} admitted to bed ${p.bed}` : `${p.name} added to the waiting list`);
    location.hash = `#/patients/${p.id}`;
    return;
  }
  draft.step++;
  render(true);
}

/* ── Patient list ─────────────────────────────────────────────── */
function patientRows() {
  const q = filters.q.trim().toLowerCase();
  return state.patients
    .filter(p => filters.stage === 'all' ? !['discharged', 'cancelled'].includes(p.stage) : p.stage === filters.stage)
    .filter(p => !q || [p.name, p.id, p.department, p.bed || ''].join(' ').toLowerCase().includes(q))
    .sort((a, b) => (a.expected_discharge || '').localeCompare(b.expected_discharge || ''));
}
function patientTable() {
  const rows = patientRows();
  if (!rows.length) return empty('No patients match.');
  return html`<div class="table-wrap"><table>
    <thead><tr><th>Patient</th><th>Stage</th><th>Department</th><th>Bed</th><th>Severity</th><th>Expected discharge</th></tr></thead>
    <tbody>${rows.map(p => html`<tr>
      <td>${patientLink(p)}<div class="small muted">${p.id} · ${p.inputs.age}y ${p.inputs.gender}</div></td>
      <td>${stageBadge(p)}</td><td>${p.department}</td><td>${p.bed || '—'}</td><td>${severityBadge(p)}</td>
      <td><div class="num">${fmt(p.expected_discharge)}</div>${dueBadge(p)}</td></tr>`)}</tbody></table></div>`;
}
function patients() {
  const tabs = [['all', 'All current'], ...Object.entries(STAGES).map(([k, v]) => [k, v[0]])];
  return html`${head('Patients', 'Open a patient to see their journey and take the next step.')}
    <div class="toolbar">
      <div class="tabs" role="group" aria-label="Filter by stage">${tabs.map(([k, l]) => html`<button type="button" data-action="filter" data-stage="${k}" aria-pressed="${filters.stage === k}">${l}</button>`)}</div>
      <input type="search" id="search" style="max-width:280px" placeholder="Search name, ID, bed…" aria-label="Search patients" value="${filters.q}">
    </div>
    <section class="card" id="results">${patientTable()}</section>`;
}

/* ── One patient ──────────────────────────────────────────────── */
const JOURNEY = ['Registered', 'Bed assigned', 'In care', 'Discharge planning', 'Discharged'];

function nextStep(p) {
  if (p.stage === 'waiting') {
    const free = freeBeds(p.department).length;
    return html`<section class="card next"><h2>Next: assign a bed</h2>
      <p>${free ? `${free} free in ${p.department}.` : `${p.department} is full. Choose a bed in another department, or wait for one to be cleaned.`}</p>
      <div class="row"><button type="button" class="btn primary" data-action="assign" data-id="${p.id}">Assign bed</button>
      <button type="button" class="btn danger" data-action="cancel" data-id="${p.id}">Cancel admission</button></div></section>`;
  }
  if (p.stage === 'discharged') {
    const d = p.discharge;
    return html`<section class="card next"><h2>Discharge summary</h2><dl class="facts">
      <div><dt>Date</dt><dd>${fmt(d.date)}</dd></div><div><dt>Went to</dt><dd>${d.disposition}</dd></div>
      <div><dt>Actual stay</dt><dd>${nDays(d.actual_los)}</dd></div><div><dt>Estimated stay</dt><dd>${nDays(p.predicted_los)}</dd></div></dl>
      ${d.note ? html`<p style="margin-top:12px">${d.note}</p>` : ''}
      <div class="row" style="margin-top:12px"><button type="button" class="btn" data-action="print">Print summary</button></div></section>`;
  }
  if (p.stage === 'cancelled') return html`<section class="card next"><h2>Admission cancelled</h2><p>No further steps.</p></section>`;

  const done = meta.checklist.filter(c => p.checklist[c.key]).length, total = meta.checklist.length;
  return html`<section class="card next">
    <h2>${p.stage === 'ready' ? 'Next: discharge the patient' : 'Discharge checklist'}</h2>
    <p class="small muted">${done} of ${total} complete${p.stage === 'ready' ? '.' : '. All items are needed before discharge.'}</p>
    <div class="meter" style="margin-bottom:12px"><i style="width:${done / total * 100}%"></i></div>
    ${[...new Set(meta.checklist.map(c => c.group))].map(group => html`<h3 class="group">${group}</h3>
      <div class="checks one">${meta.checklist.filter(c => c.group === group).map(c => html`<label class="check">
        <input type="checkbox" data-action="check" data-id="${p.id}" data-item="${c.key}" ${p.checklist[c.key] ? 'checked' : ''}>
        <span>${c.label}</span></label>`)}</div>`)}
    <div class="form-foot"><span></span><button type="button" class="btn ${p.stage === 'ready' ? 'primary' : ''}" data-action="discharge" data-id="${p.id}">Discharge…</button></div>
  </section>`;
}

function patient(id) {
  const p = find(id);
  if (!p) return empty('Patient not found.', html`<a class="btn" href="#/patients">Back to patients</a>`);
  const at = { waiting: 1, admitted: 2, planning: 3, ready: 3, discharged: 5, cancelled: 1 }[p.stage];
  const i = p.inputs, open = !['discharged', 'cancelled'].includes(p.stage);
  const fact = (k, v) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`;
  const actions = !open ? '' : html`
    <button type="button" class="btn" data-action="note" data-id="${p.id}">Add note</button>
    <button type="button" class="btn" data-action="reassess" data-id="${p.id}">Reassess</button>
    ${p.bed ? html`<button type="button" class="btn" data-action="transfer" data-id="${p.id}">Transfer bed</button>` : ''}`;
  return html`<p class="small"><a href="#/patients">← All patients</a></p>
    ${head(p.name, `${p.id} · ${i.age} years · ${i.gender} · ${p.diagnosis}`, actions)}
    <ol class="steps" aria-label="Patient journey">${JOURNEY.map((t, n) => html`<li class="${n < at && p.stage !== 'cancelled' ? 'done' : ''}" ${n === at ? html`aria-current="step"` : ''}>${t}</li>`)}</ol>
    <div class="row status">${stageBadge(p)}${severityBadge(p)}${i.infection ? badge('Infection', 'warn') : ''}${dueBadge(p)}</div>
    <div class="split even">
      <div class="stack">
        ${nextStep(p)}
        <section class="card"><h2>Timeline</h2>
          <ol class="timeline">${[...p.events].reverse().map(e => html`<li><time>${fmt(e.date)}${e.time ? ' · ' + e.time : ''}</time>${e.text}</li>`)}</ol>
        </section>
      </div>
      <div class="stack">
        <section class="card"><h2>Stay</h2><dl class="facts">
          ${fact('Department', p.department)}${fact('Bed', p.bed || 'Not assigned')}
          ${fact('Admitted', fmt(p.admitted_on))}${fact('Expected discharge', fmt(p.expected_discharge))}
          ${fact('Estimated stay', nDays(p.predicted_los))}${fact('Admission type', i.admission_type)}
        </dl></section>
        <section class="card"><h2>Clinical</h2><dl class="facts">
          ${fact('Blood pressure', `${i.sbp}/${i.dbp}`)}${fact('Temperature', `${i.temp} °C`)}
          ${fact('Glucose', `${i.glucose} mg/dL`)}${fact('BMI', i.bmi)}
          ${fact('Medications', i.n_meds)}${fact('Surgery', i.surgery ? `Yes, ${i.surg_dur} min` : 'No')}
        </dl></section>
      </div>
    </div>`;
}

/* ── Bed board ────────────────────────────────────────────────── */
function beds() {
  const who = occupant();
  const tile = bed => {
    if (state.cleaning.includes(bed)) return html`<button type="button" class="bed cleaning" data-action="clean" data-bed="${bed}" aria-label="${bed}: cleaning. Mark as clean"><b>${bed}</b><span>Mark clean</span></button>`;
    const p = who[bed];
    if (!p) return html`<div class="bed free"><b>${bed}</b><span>Free</span></div>`;
    const [cls, label] = p.stage === 'ready' ? ['ready', 'Ready'] : p.inputs.severity === 3 ? ['critical', 'Severe'] : daysLeft(p) < 0 ? ['overdue', 'Overdue'] : ['occupied', 'Occupied'];
    return html`<a class="bed ${cls}" href="#/patients/${p.id}" data-tip="${p.name} · expected ${short(p.expected_discharge)}"><b>${bed}</b><span>${label}</span></a>`;
  };
  const shown = meta.departments.filter(d => filters.ward === 'all' || d.name === filters.ward);
  return html`${head('Bed board', 'Select an occupied bed to open the patient, or a bed being cleaned to release it.',
      select('ward', filters.ward, [['all', 'All departments'], ...meta.departments.map(d => d.name)], ''))}
    <div class="row" style="margin-bottom:16px">${badge('Occupied', 'info')}${badge('Ready to leave', 'good')}${badge('Overdue', 'warn')}${badge('Severe', 'bad')}${badge('Free: dashed')}${badge('Cleaning: striped')}</div>
    <div class="wards ${shown.length === 1 ? 'single' : ''}">${shown.map(d => html`<section class="card">
      <div class="ward-head"><h2>${d.name}</h2><span class="small muted">${freeBeds(d.name).length} of ${d.beds.length} free</span></div>
      <div class="beds">${d.beds.map(tile)}</div></section>`)}</div>`;
}

/* ── Discharges ───────────────────────────────────────────────── */
function discharges() {
  const queue = active().filter(p => p.stage !== 'admitted' || daysLeft(p) <= 1)
    .sort((a, b) => (b.stage === 'ready') - (a.stage === 'ready') || daysLeft(a) - daysLeft(b));
  const past = inStage('discharged').reverse();
  const count = p => meta.checklist.filter(c => p.checklist[c.key]).length;
  return html`${head('Discharges', 'Everyone who is planning, ready, or due within a day.')}
    <div class="stack">
      <section class="card"><h2>In progress (${queue.length})</h2>${queue.length ? html`<div class="table-wrap"><table>
        <thead><tr><th>Patient</th><th>Stage</th><th>Bed</th><th>Checklist</th><th>Due</th><th><span class="muted">Action</span></th></tr></thead>
        <tbody>${queue.map(p => html`<tr><td>${patientLink(p)}<div class="small muted">${p.department}</div></td><td>${stageBadge(p)}</td><td>${p.bed}</td>
          <td class="num">${count(p)}/${meta.checklist.length}</td><td>${dueBadge(p)}</td>
          <td>${p.stage === 'ready' ? html`<button type="button" class="btn sm primary" data-action="discharge" data-id="${p.id}">Discharge</button>` : html`<a class="btn sm" href="#/patients/${p.id}">Open checklist</a>`}</td></tr>`)}</tbody></table></div>`
        : empty('No discharges in progress.')}</section>
      <section class="card"><div class="ward-head"><h2>Completed (${past.length})</h2>${past.length ? html`<button type="button" class="btn sm" data-action="export">Export CSV</button>` : ''}</div>
        ${past.length ? html`<div class="table-wrap"><table><thead><tr><th>Patient</th><th>Date</th><th>Went to</th><th>Stay (actual / estimated)</th></tr></thead>
          <tbody>${past.map(p => html`<tr><td>${patientLink(p)}</td><td>${fmt(p.discharge.date)}</td><td>${p.discharge.disposition}</td><td class="num">${p.discharge.actual_los} / ${p.predicted_los} days</td></tr>`)}</tbody></table></div>`
        : empty('Discharged patients will appear here.')}</section>
    </div>`;
}

function exportCsv() {
  /* A leading quote stops spreadsheet apps from running a cell as a formula. */
  const cell = v => '"' + String(v).replace(/^([=+\-@])/, "'$1").replace(/"/g, '""') + '"';
  const rows = [['ID', 'Name', 'Department', 'Admitted', 'Discharged', 'Disposition', 'Actual days', 'Estimated days'],
    ...inStage('discharged').map(p => [p.id, p.name, p.department, p.admitted_on, p.discharge.date, p.discharge.disposition, p.discharge.actual_los, p.predicted_los])];
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([rows.map(r => r.map(cell).join(',')).join('\n')], { type: 'text/csv' }));
  a.download = 'discharges.csv';
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ── Dialogs ──────────────────────────────────────────────────── */
function openDialog(title, body, submitLabel, onSubmit) {
  dialog.innerHTML = String(html`<form id="dialog-form" novalidate><h2 id="dialog-title">${title}</h2>${body}
    <p class="error" role="alert"></p>
    <div class="form-foot"><button type="button" class="btn" data-action="close">Cancel</button><button type="submit" class="btn primary">${submitLabel}</button></div></form>`);
  $('form', dialog).addEventListener('submit', async event => {
    event.preventDefault();
    const button = $('[type="submit"]', dialog);
    button.disabled = true;
    try {
      const message = await onSubmit(new FormData(event.target), event.target);
      dialog.close();
      await refresh();
      render();
      toast(message);
    } catch (error) {
      $('.error', dialog).textContent = error.message;
      button.disabled = false;
    }
  });
  dialog.showModal();
}

function bedDialog(p, action) {
  const depts = meta.departments.map(d => d.name).filter(d => freeBeds(d).length);
  if (!depts.length) return toast('There are no free beds in the hospital.', true);
  const start = depts.includes(p.department) ? p.department : depts[0];
  const options = dept => freeBeds(dept).map(b => [b, b]);
  openDialog(action === 'assign' ? `Assign a bed to ${p.name}` : `Transfer ${p.name}`, html`<div class="fields">
      ${field('dept', 'Department', select('dept', start, depts.map(d => [d, `${d} (${freeBeds(d).length} free)`]), ''))}
      ${field('bed', 'Bed', select('bed', '', options(start), ''))}</div>`,
    action === 'assign' ? 'Admit patient' : 'Transfer',
    async data => {
      await api(`/api/patients/${p.id}/${action}`, { bed: data.get('bed') });
      return `${p.name} is now in bed ${data.get('bed')}`;
    });
  $('[name="dept"]', dialog).addEventListener('change', e => {
    $('[name="bed"]', dialog).innerHTML = String(html`${options(e.target.value).map(([v]) => html`<option>${v}</option>`)}`);
  });
}

function dischargeDialog(p) {
  const ready = p.stage === 'ready';
  const options = [...(ready ? meta.planned_dispositions : []), ...meta.unplanned_dispositions];
  openDialog(`Discharge ${p.name}`, html`
      ${ready ? '' : html`<p>${badge('Checklist incomplete', 'warn')}</p><p class="small">A planned discharge is not possible yet. Only unplanned exits are listed, and they need a note.</p>`}
      <div class="stack">
        ${field('disposition', 'Where is the patient going?', select('disposition', '', options))}
        ${field('note', ready ? 'Discharge note (optional)' : 'Note (required)', html`<textarea id="f-note" name="note" maxlength="1000"></textarea>`)}
      </div>
      <p class="small muted">This frees bed ${p.bed} for cleaning and cannot be undone.</p>`,
    'Confirm discharge',
    async data => {
      await api(`/api/patients/${p.id}/discharge`, { disposition: data.get('disposition'), note: data.get('note') });
      return `${p.name} discharged. Bed ${p.bed} needs cleaning.`;
    });
}

function textDialog(p, action, title, label, key, submit) {
  openDialog(title, field(key, label, html`<textarea id="f-${key}" name="${key}" maxlength="500"></textarea>`), submit,
    async data => {
      await api(`/api/patients/${p.id}/${action}`, { [key]: data.get(key) });
      return action === 'note' ? 'Note added' : 'Admission cancelled';
    });
}

function reassessDialog(p) {
  const i = p.inputs;
  openDialog(`Reassess ${p.name}`, html`<p class="small muted">Update what has changed. The estimated stay is recalculated.</p>
      <div class="fields" style="margin-bottom:16px">${severitySelect(i.severity)}
        ${['sbp', 'dbp', 'temp', 'glucose', 'n_proc', 'n_meds', 'surg_dur'].map(k => numberInput(k, i[k]))}</div>
      <div class="checks">${flag('infection', i.infection)}${flag('surgery', i.surgery)}</div>`,
    'Save and recalculate',
    async (data, form) => {
      const target = { inputs: {} };
      readForm(form, target);
      const out = await api(`/api/patients/${p.id}/reassess`, { changes: target.inputs });
      return `Estimated stay is now ${nDays(out.predicted_los)}`;
    });
}

/* ── Routing and events ───────────────────────────────────────── */
const views = { overview, admit, patients, beds, discharges };
const route = () => {
  const [, name = 'overview', id] = location.hash.split('/');
  return { name: views[name] ? name : 'overview', id };
};

function render(toTop = false) {
  const { name, id } = route();
  main.innerHTML = String(name === 'patients' && id ? patient(decodeURIComponent(id)) : views[name]());
  document.querySelectorAll('[data-nav]').forEach(a => a.toggleAttribute('aria-current', a.dataset.nav === name));
  document.querySelector('[data-nav][aria-current]')?.setAttribute('aria-current', 'page');
  $('#today').textContent = fmt(state.today, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  $('#count-patients').textContent = inStage('waiting').length || '';
  $('#count-beds').textContent = state.cleaning.length || '';
  $('#count-discharges').textContent = inStage('ready').length || '';
  $('#tip').hidden = true;
  if (toTop) scrollTo(0, 0);
}

const actions = {
  theme: () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'),
  close: () => dialog.close(),
  back: () => { readForm($('#wizard'), draft); draft.step--; draft.errors = {}; render(true); },
  reset: () => { if (confirm('Clear everything entered for this admission?')) { draft = newDraft(); render(true); } },
  'pick-bed': el => { draft.bed = el.dataset.bed; draft.errors = {}; render(); $(`[data-bed="${draft.bed}"]`)?.focus(); },
  wait: () => { draft.bed = null; draft.errors = {}; draft.step = 3; render(true); },
  filter: el => { filters.stage = el.dataset.stage; render(); },
  assign: el => bedDialog(find(el.dataset.id), 'assign'),
  transfer: el => bedDialog(find(el.dataset.id), 'transfer'),
  discharge: el => dischargeDialog(find(el.dataset.id)),
  reassess: el => reassessDialog(find(el.dataset.id)),
  note: el => textDialog(find(el.dataset.id), 'note', 'Add a note', 'Note', 'text', 'Save note'),
  cancel: el => textDialog(find(el.dataset.id), 'cancel', 'Cancel this admission?', 'Reason', 'reason', 'Cancel admission'),
  print: () => print(),
  export: exportCsv,
  async check(el) {
    await api(`/api/patients/${el.dataset.id}/checklist`, { item: el.dataset.item, done: el.checked });
    await refresh();
    render();
    $(`[data-item="${el.dataset.item}"]`)?.focus();
  },
  async clean(el) {
    await api(`/api/beds/${el.dataset.bed}/clean`, {});
    await refresh();
    render();
    toast(`Bed ${el.dataset.bed} is free`);
  },
};

/* If an action fails, say why and redraw from the server's state. */
async function guard(work) {
  try { await work(); }
  catch (error) { toast(error.message, true); await refresh().catch(() => {}); render(); }
}

document.addEventListener('click', event => {
  const stageLink = event.target.closest('a[data-stage]');
  if (stageLink) filters.stage = stageLink.dataset.stage || 'all';
  const el = event.target.closest('[data-action]');
  if (el && actions[el.dataset.action]) guard(() => actions[el.dataset.action](el));
});

document.addEventListener('submit', event => {
  if (event.target.id !== 'wizard') return;
  event.preventDefault();
  readForm(event.target, draft);
  guard(submitWizard);
});

document.addEventListener('input', event => {
  if (event.target.id === 'search') {
    filters.q = event.target.value;
    $('#results').innerHTML = String(patientTable());
  } else if (event.target.closest('#wizard')) {
    readForm($('#wizard'), draft);
    $('#summary').innerHTML = String(summaryPanel());
  }
});

document.addEventListener('change', event => {
  const { name, value, checked } = event.target;
  if (name === 'ward') { filters.ward = value; render(); return; }
  if (!event.target.closest('#wizard')) return;
  const wrapper = document.querySelector(`[data-when="${name}"]`);
  if (wrapper) wrapper.hidden = !checked;
  if (name === 'diagnosis') { draft.department = ''; draft.bed = null; }
  if (name === 'department') { draft.bed = null; render(); }
  if (name === 'model') guard(async () => { await estimate(); render(); });
});

/* Tooltips for chart marks, meters and occupied beds. */
function showTip(event) {
  const el = event.target.closest?.('[data-tip]');
  const tip = $('#tip');
  tip.hidden = !el;
  if (!el) return;
  tip.textContent = el.dataset.tip;
  const box = el.getBoundingClientRect();
  tip.style.left = Math.min(innerWidth - tip.offsetWidth - 8, Math.max(8, box.left + box.width / 2 - tip.offsetWidth / 2)) + 'px';
  tip.style.top = Math.max(8, box.top - tip.offsetHeight - 6) + 'px';
}
document.addEventListener('pointerover', showTip);
document.addEventListener('focusin', showTip);
addEventListener('scroll', () => { $('#tip').hidden = true; }, { passive: true });

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('#theme').textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
  localStorage.setItem('theme', theme);
}
setTheme(localStorage.getItem('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));

addEventListener('hashchange', () => { dialog.close(); render(true); main.focus({ preventScroll: true }); });

(async () => {
  try {
    [meta, state] = await Promise.all([api('/api/meta'), api('/api/state')]);
    $('#notice').hidden = !meta.demo;
    render();
  } catch (error) {
    main.textContent = `Could not load the app: ${error.message}`;
  }
})();
