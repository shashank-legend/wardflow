"""
hospital.py
-----------
The patient journey and bed management rules, independent of any web framework.

    register + assess ──► waiting ──► admitted ──► planning ──► ready ──► discharged
                             │         (bed)      (checklist)  (all done)     │
                             └──► cancelled                        bed: cleaning ──► free

`planning` and `ready` are derived from the discharge checklist, so a patient can
never be "ready" with an item outstanding.
"""
import copy
import json
import os
import threading
from datetime import datetime, timedelta

import pandas as pd

from .los_model import load_bundle, los_category, predict_los

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE_PATH = os.path.join(ROOT, 'instance', 'hospital_state.json')
RECORDS_PATH = os.path.join(ROOT, 'data', 'synthetic_hospital_data.csv')

# The synthetic records cover Jan 2022 - Jan 2024, so the hospital's "today"
# is pinned to a busy day inside that range.
TODAY = pd.Timestamp('2023-02-17')

# name: (bed code, number of beds)
DEPARTMENTS = {
    'Cardiology': ('CAR', 18),
    'Dermatology': ('DER', 6),
    'Endocrinology': ('END', 8),
    'Gastroenterology': ('GAS', 10),
    'General Surgery': ('GSU', 20),
    'Hematology': ('HEM', 8),
    'Internal Medicine': ('MED', 14),
    'Nephrology': ('NEP', 8),
    'Neurology': ('NEU', 12),
    'Neurosurgery': ('NSU', 8),
    'Obstetrics/Gynecology': ('OBG', 14),
    'Oncology': ('ONC', 10),
    'Ophthalmology': ('OPH', 6),
    'Orthopedic Surgery': ('ORT', 16),
    'Pediatrics': ('PED', 10),
    'Psychiatry': ('PSY', 8),
    'Pulmonology': ('PUL', 10),
    'Rheumatology': ('RHE', 6),
    'Thoracic Surgery': ('THO', 8),
    'Urology': ('URO', 8),
}

# Primary diagnosis -> department suggested at admission (staff can override).
DIAGNOSES = {
    'Cardiovascular Disease': 'Cardiology',
    'Respiratory Disease': 'Pulmonology',
    'Gastrointestinal Disease': 'Gastroenterology',
    'Musculoskeletal Disease': 'Orthopedic Surgery',
    'Neurological Disease': 'Neurology',
    'Genitourinary Disease': 'Urology',
    'Endocrine Disease': 'Endocrinology',
    'Infectious Disease': 'Internal Medicine',
    'Neoplasm/Cancer': 'Oncology',
    'Trauma/Injury': 'General Surgery',
    'Mental Health': 'Psychiatry',
    'Other': 'Internal Medicine',
}

CHECKLIST = [
    ('clearance', 'Doctor has cleared the patient', 'Clinical'),
    ('vitals', 'Vitals stable for 24 hours', 'Clinical'),
    ('medication', 'Medications reconciled and prescribed', 'Clinical'),
    ('education', 'Care instructions given to patient and family', 'Handover'),
    ('followup', 'Follow-up appointment booked', 'Handover'),
    ('billing', 'Billing and insurance settled', 'Administration'),
    ('transport', 'Transport home or to next facility arranged', 'Administration'),
]

PLANNED_DISPOSITIONS = ['Home', 'Home with Support', 'Rehabilitation Facility',
                        'Another Hospital']
# These end a stay without the checklist, but require a written note.
UNPLANNED_DISPOSITIONS = ['Left against medical advice', 'Deceased']

ACTIVE_STAGES = ('admitted', 'planning', 'ready')

CHOICES = {
    'gender': ['Female', 'Male'],
    'marital': ['Single', 'Married', 'Divorced', 'Widowed'],
    'ses': ['Low', 'Middle', 'High'],
    'insurance': ['Government', 'Private', 'Uninsured'],
    'admission_type': ['Elective', 'Emergency'],
}
# field: (min, max, is_integer)
RANGES = {
    'age': (18, 90, True), 'hour': (0, 3, True), 'severity': (1, 3, True),
    'charlson': (0, 10, True), 'surg_dur': (0, 480, True),
    'n_proc': (0, 10, True), 'n_meds': (0, 20, True),
    'prev_adm': (0, 10, True), 'op_visits': (0, 15, True),
    'bmi': (15, 50, False), 'sbp': (80, 200, True), 'dbp': (50, 130, True),
    'temp': (35, 42, False), 'glucose': (60, 400, True),
}
FLAGS = ['comorbidity', 'infection', 'surgery', 'wt_loss', 'diet', 'func', 'malnut']
# Clinical values that can be revised during a stay.
REVISABLE = ['severity', 'infection', 'surgery', 'surg_dur', 'n_proc', 'n_meds',
             'sbp', 'dbp', 'temp', 'glucose']

HOUR_BANDS = {'09:00-12:00': 0, '12:00-15:00': 1, '15:00-18:00': 2, '18:00-21:00': 3}


class RuleError(ValueError):
    """An action that the patient flow does not allow."""


def bed_ids(department):
    code, count = DEPARTMENTS[department]
    return [f'{code}-{n:02d}' for n in range(1, count + 1)]


BED_DEPARTMENT = {bed: dept for dept in DEPARTMENTS for bed in bed_ids(dept)}


def iso(ts):
    return pd.Timestamp(ts).strftime('%Y-%m-%d')


def clean_inputs(raw, today=TODAY):
    """Validate the model inputs; returns a new dict or raises RuleError."""
    if not isinstance(raw, dict):
        raise RuleError('Patient details are missing.')
    out = {}
    for key, options in CHOICES.items():
        if raw.get(key) not in options:
            raise RuleError(f'Choose a value for {key.replace("_", " ")}.')
        out[key] = raw[key]
    for key, (lo, hi, is_int) in RANGES.items():
        try:
            value = float(raw.get(key))
        except (TypeError, ValueError):
            raise RuleError(f'{key} must be a number.')
        if not lo <= value <= hi:
            raise RuleError(f'{key} must be between {lo} and {hi}.')
        if is_int and value != int(value):
            raise RuleError(f'{key} must be a whole number.')
        out[key] = int(value) if is_int else value
    for key in FLAGS:
        out[key] = 1 if raw.get(key) else 0
    if not out['comorbidity']:
        out['charlson'] = 0
    if not out['surgery']:
        out['surg_dur'] = 0
    out['adm_date'] = iso(raw.get('adm_date') or today)
    return out


def _required_text(value, message, limit=500):
    text = str(value or '').strip()
    if not text:
        raise RuleError(message)
    return text[:limit]


class Hospital:
    def __init__(self, state_path=STATE_PATH, records_path=RECORDS_PATH,
                 bundle=None, today=TODAY):
        self.state_path = state_path
        self.today = pd.Timestamp(today)
        self.bundle = bundle or load_bundle()
        self.records = pd.read_csv(records_path,
                                   parse_dates=['admission_date', 'discharge_date'])
        # The lowest-error model is the default.
        metrics = self.bundle['metrics']
        self.default_model = min(metrics, key=lambda m: metrics[m]['MAE'])
        self.lock = threading.RLock()
        self.state = self._load()

    # ── storage ──────────────────────────────────────────────
    def _load(self):
        if os.path.exists(self.state_path):
            # A damaged file raises instead of being silently replaced.
            with open(self.state_path) as f:
                return json.load(f)
        state = self._seed()
        self._write(state)
        return state

    def _write(self, state):
        os.makedirs(os.path.dirname(self.state_path), exist_ok=True)
        tmp = self.state_path + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(state, f, indent=1)
        os.replace(tmp, self.state_path)

    def save(self):
        self._write(self.state)

    def _seed(self):
        """Fill the wards with the patients who are in hospital today."""
        r = self.records
        current = r[(r.admission_date <= self.today) & (r.discharge_date > self.today)]
        free = {d: bed_ids(d) for d in DEPARTMENTS}
        patients = []
        for row in current.sort_values('admission_date').itertuples():
            if not free.get(row.department):
                continue
            inputs = clean_inputs({
                'age': row.age, 'gender': row.gender, 'marital': row.marital_status,
                'ses': row.socioeconomic_status, 'insurance': row.insurance_type,
                'admission_type': row.admission_type, 'adm_date': row.admission_date,
                'hour': HOUR_BANDS[row.hour_of_admission],
                'severity': row.severity_of_illness,
                'comorbidity': row.has_comorbidity,
                'charlson': row.charlson_comorbidity_index,
                'infection': row.has_infection, 'surgery': row.surgery_performed,
                'surg_dur': row.surgery_duration_mins, 'n_proc': row.num_procedures,
                'n_meds': row.num_medications, 'wt_loss': row.weight_loss,
                'diet': row.dietary_pattern_change,
                'func': row.functional_capacity_change, 'malnut': row.malnutrition,
                'bmi': row.bmi, 'sbp': row.systolic_bp, 'dbp': row.diastolic_bp,
                'temp': row.body_temperature, 'glucose': row.blood_glucose,
                'prev_adm': row.previous_admissions,
                'op_visits': row.outpatient_visits_30d,
            }, self.today)
            los = predict_los(inputs, self.default_model, self.bundle)
            patient = self._new_patient(row.patient_id, f'Patient {row.patient_id}',
                                        row.primary_diagnosis, row.department,
                                        inputs, los, self.default_model)
            patient.update(stage='admitted', registered_on=inputs['adm_date'],
                           admitted_on=inputs['adm_date'],
                           bed=free[row.department].pop(0),
                           expected_discharge=iso(row.admission_date
                                                  + timedelta(days=los)))
            patient['events'] = [{'date': inputs['adm_date'],
                                  'text': f"Admitted to bed {patient['bed']}"}]
            patients.append(patient)
        return {'next_number': 1, 'patients': patients, 'cleaning': []}

    # ── lookups ──────────────────────────────────────────────
    def patient(self, patient_id):
        for p in self.state['patients']:
            if p['id'] == patient_id:
                return p
        raise RuleError(f'No patient with ID {patient_id}.')

    def occupied_beds(self):
        return {p['bed']: p['id'] for p in self.state['patients']
                if p['stage'] in ACTIVE_STAGES}

    def _check_bed(self, bed):
        if bed not in BED_DEPARTMENT:
            raise RuleError('Choose a bed.')
        if bed in self.occupied_beds():
            raise RuleError(f'Bed {bed} is already occupied.')
        if bed in self.state['cleaning']:
            raise RuleError(f'Bed {bed} is still being cleaned.')

    def _log(self, patient, text):
        patient['events'].append({'date': iso(self.today),
                                  'time': datetime.now().strftime('%H:%M'),
                                  'text': text})

    def _require_stage(self, patient, stages, action):
        if patient['stage'] not in stages:
            raise RuleError(f'Cannot {action}: patient is {patient["stage"]}.')

    @staticmethod
    def _new_patient(pid, name, diagnosis, department, inputs, los, model):
        return {'id': pid, 'name': name, 'diagnosis': diagnosis,
                'department': department, 'inputs': inputs, 'predicted_los': los,
                'model': model, 'stage': 'waiting', 'bed': None,
                'registered_on': None, 'admitted_on': None,
                'expected_discharge': None,
                'checklist': {key: False for key, _, _ in CHECKLIST},
                'events': [], 'discharge': None}

    # ── flow actions ─────────────────────────────────────────
    def predict(self, raw, model=None):
        model = model or self.default_model
        if model not in self.bundle['models']:
            raise RuleError('Unknown prediction model.')
        inputs = clean_inputs(raw, self.today)
        los = predict_los(inputs, model, self.bundle)
        return {'los': los, 'category': los_category(los), 'model': model,
                'discharge_date': iso(pd.Timestamp(inputs['adm_date'])
                                      + timedelta(days=los))}

    def register(self, name, diagnosis, department, inputs, bed=None, model=None):
        """Register an assessed patient; with a bed they are admitted at once."""
        with self.lock:
            name = _required_text(name, 'Enter the patient name.', 80)
            if diagnosis not in DIAGNOSES:
                raise RuleError('Choose a primary diagnosis.')
            if department not in DEPARTMENTS:
                raise RuleError('Choose a department.')
            if bed:
                self._check_bed(bed)
                if BED_DEPARTMENT[bed] != department:
                    raise RuleError(f'Bed {bed} is not in {department}.')
            result = self.predict(dict(inputs or {}, adm_date=iso(self.today)), model)
            pid = f"ADM-{self.state['next_number']:04d}"
            patient = self._new_patient(
                pid, name, diagnosis, department,
                clean_inputs(dict(inputs, adm_date=iso(self.today)), self.today),
                result['los'], result['model'])
            patient['registered_on'] = iso(self.today)
            self._log(patient, f'Registered and assessed for {department}')
            self.state['next_number'] += 1
            self.state['patients'].append(patient)
            if bed:
                self._admit(patient, bed)
            else:
                self._log(patient, 'Added to the waiting list')
            self.save()
            return patient

    def _admit(self, patient, bed):
        patient.update(
            stage='admitted', bed=bed, department=BED_DEPARTMENT[bed],
            admitted_on=iso(self.today),
            expected_discharge=iso(self.today
                                   + timedelta(days=patient['predicted_los'])))
        patient['inputs']['adm_date'] = iso(self.today)
        self._log(patient, f'Admitted to bed {bed}; expected stay '
                           f"{patient['predicted_los']} day(s)")

    def assign_bed(self, patient_id, bed):
        with self.lock:
            patient = self.patient(patient_id)
            self._require_stage(patient, ('waiting',), 'assign a bed')
            self._check_bed(bed)
            self._admit(patient, bed)
            self.save()
            return patient

    def cancel(self, patient_id, reason):
        with self.lock:
            patient = self.patient(patient_id)
            self._require_stage(patient, ('waiting',), 'cancel the admission')
            reason = _required_text(reason, 'Give a reason for cancelling.')
            patient['stage'] = 'cancelled'
            self._log(patient, f'Admission cancelled: {reason}')
            self.save()
            return patient

    def transfer(self, patient_id, bed):
        with self.lock:
            patient = self.patient(patient_id)
            self._require_stage(patient, ACTIVE_STAGES, 'transfer')
            self._check_bed(bed)
            old = patient['bed']
            self.state['cleaning'].append(old)
            patient.update(bed=bed, department=BED_DEPARTMENT[bed])
            self._log(patient, f'Transferred from bed {old} to bed {bed}')
            self.save()
            return patient

    def add_note(self, patient_id, text):
        with self.lock:
            patient = self.patient(patient_id)
            self._require_stage(patient, ACTIVE_STAGES + ('waiting',), 'add a note')
            self._log(patient, 'Note: ' + _required_text(text, 'Write a note first.'))
            self.save()
            return patient

    def reassess(self, patient_id, changes):
        """Record new clinical values and re-estimate the length of stay."""
        with self.lock:
            patient = self.patient(patient_id)
            self._require_stage(patient, ACTIVE_STAGES + ('waiting',), 'reassess')
            merged = dict(patient['inputs'])
            merged.update({k: v for k, v in (changes or {}).items() if k in REVISABLE})
            inputs = clean_inputs(merged, self.today)
            los = predict_los(inputs, patient['model'], self.bundle)
            old = patient['predicted_los']
            patient.update(inputs=inputs, predicted_los=los)
            if patient['admitted_on']:
                patient['expected_discharge'] = iso(
                    pd.Timestamp(patient['admitted_on']) + timedelta(days=los))
            change = (f'{old} to {los} day(s)' if old != los
                      else f'unchanged at {los} day(s)')
            self._log(patient, f'Reassessed; expected stay {change}')
            self.save()
            return patient

    def set_check(self, patient_id, item, done):
        with self.lock:
            patient = self.patient(patient_id)
            self._require_stage(patient, ACTIVE_STAGES, 'update discharge planning')
            labels = {key: label for key, label, _ in CHECKLIST}
            if item not in labels:
                raise RuleError('Unknown checklist item.')
            patient['checklist'][item] = bool(done)
            count = sum(patient['checklist'].values())
            patient['stage'] = ('ready' if count == len(CHECKLIST)
                                else 'planning' if count else 'admitted')
            self._log(patient, f"{'Completed' if done else 'Reopened'}: {labels[item]}")
            self.save()
            return patient

    def discharge(self, patient_id, disposition, note=''):
        with self.lock:
            patient = self.patient(patient_id)
            self._require_stage(patient, ACTIVE_STAGES, 'discharge')
            note = str(note or '').strip()[:1000]
            if disposition in PLANNED_DISPOSITIONS:
                if patient['stage'] != 'ready':
                    raise RuleError('Complete the discharge checklist first.')
            elif disposition in UNPLANNED_DISPOSITIONS:
                note = _required_text(note, 'Add a note explaining what happened.', 1000)
            else:
                raise RuleError('Choose where the patient is going.')
            actual = max(1, (self.today - pd.Timestamp(patient['admitted_on'])).days)
            self.state['cleaning'].append(patient['bed'])
            self._log(patient, f'Discharged: {disposition}. Bed {patient["bed"]} '
                               'sent for cleaning')
            patient['discharge'] = {'date': iso(self.today), 'disposition': disposition,
                                    'note': note, 'actual_los': actual}
            patient['stage'] = 'discharged'
            self.save()
            return patient

    def mark_clean(self, bed):
        with self.lock:
            if bed not in self.state['cleaning']:
                raise RuleError(f'Bed {bed} is not waiting to be cleaned.')
            self.state['cleaning'].remove(bed)
            self.save()

    # ── read models ──────────────────────────────────────────
    def trend(self, days=14):
        """Patients in hospital per day: history from records, today live."""
        r = self.records
        out = []
        for offset in range(days - 1, 0, -1):
            day = self.today - timedelta(days=offset)
            count = int(((r.admission_date <= day) & (r.discharge_date > day)).sum())
            out.append({'date': iso(day), 'patients': count})
        out.append({'date': iso(self.today), 'patients': len(self.occupied_beds())})
        return out

    def snapshot(self):
        with self.lock:
            # A copy, so another request cannot change it while it is sent.
            return {'today': iso(self.today),
                    'patients': copy.deepcopy(self.state['patients']),
                    'cleaning': list(self.state['cleaning']), 'trend': self.trend()}

    def meta(self):
        return {
            'departments': [{'name': d, 'beds': bed_ids(d)} for d in DEPARTMENTS],
            'diagnoses': DIAGNOSES, 'choices': CHOICES,
            'ranges': {k: v[:2] for k, v in RANGES.items()},
            'checklist': [{'key': k, 'label': l, 'group': g} for k, l, g in CHECKLIST],
            'planned_dispositions': PLANNED_DISPOSITIONS,
            'unplanned_dispositions': UNPLANNED_DISPOSITIONS,
            'models': self.bundle['metrics'], 'default_model': self.default_model,
        }
