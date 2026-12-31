"""Patient-flow rules and the web API."""
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from app import create_app  # noqa: E402
from wardflow.hospital import CHECKLIST, DEPARTMENTS, Hospital, RuleError, bed_ids  # noqa: E402
from test_los_model import default_inp  # noqa: E402


def inputs(**changes):
    values = default_inp()
    values.pop('adm_date')
    return dict(values, **changes)


@pytest.fixture
def hospital(tmp_path):
    return Hospital(state_path=str(tmp_path / 'state.json'))


def free_bed(hospital, department='Cardiology'):
    taken = set(hospital.occupied_beds()) | set(hospital.state['cleaning'])
    return next(b for b in bed_ids(department) if b not in taken)


def admit(hospital, bed=None):
    return hospital.register('Test Person', 'Cardiovascular Disease', 'Cardiology',
                             inputs(), bed or free_bed(hospital))


def complete_checklist(hospital, patient_id):
    for key, _, _ in CHECKLIST:
        hospital.set_check(patient_id, key, True)


def test_seeded_wards_never_double_book(hospital):
    beds = [p['bed'] for p in hospital.state['patients']]
    assert beds and len(beds) == len(set(beds))
    for name, (_, size) in DEPARTMENTS.items():
        assert sum(p['department'] == name for p in hospital.state['patients']) <= size


def test_full_journey_admission_to_free_bed(hospital):
    patient = admit(hospital)
    pid, bed = patient['id'], patient['bed']
    assert patient['stage'] == 'admitted' and patient['expected_discharge']

    with pytest.raises(RuleError, match='checklist'):
        hospital.discharge(pid, 'Home')

    hospital.set_check(pid, 'clearance', True)
    assert hospital.patient(pid)['stage'] == 'planning'
    complete_checklist(hospital, pid)
    assert hospital.patient(pid)['stage'] == 'ready'

    hospital.discharge(pid, 'Home')
    assert hospital.patient(pid)['stage'] == 'discharged'
    with pytest.raises(RuleError, match='cleaned'):
        admit(hospital, bed)

    hospital.mark_clean(bed)
    assert admit(hospital, bed)['bed'] == bed


def test_waiting_list_then_bed(hospital):
    patient = hospital.register('Queued', 'Cardiovascular Disease', 'Cardiology', inputs())
    assert patient['stage'] == 'waiting' and patient['bed'] is None
    with pytest.raises(RuleError):
        hospital.set_check(patient['id'], 'clearance', True)
    assert hospital.assign_bed(patient['id'], free_bed(hospital))['stage'] == 'admitted'


def test_occupied_bed_is_rejected(hospital):
    bed = admit(hospital)['bed']
    with pytest.raises(RuleError, match='occupied'):
        admit(hospital, bed)


def test_unplanned_exit_needs_a_note_only(hospital):
    pid = admit(hospital)['id']
    with pytest.raises(RuleError, match='note'):
        hospital.discharge(pid, 'Left against medical advice')
    hospital.discharge(pid, 'Left against medical advice', 'Signed the waiver')
    assert hospital.patient(pid)['stage'] == 'discharged'


def test_transfer_sends_old_bed_to_cleaning(hospital):
    patient = admit(hospital)
    old, new = patient['bed'], free_bed(hospital, 'Neurology')
    moved = hospital.transfer(patient['id'], new)
    assert moved['department'] == 'Neurology' and old in hospital.state['cleaning']


def test_reassessment_moves_expected_date(hospital):
    patient = admit(hospital)
    before = (patient['predicted_los'], patient['expected_discharge'])
    after = hospital.reassess(patient['id'], {'severity': 3, 'infection': 1,
                                              'surgery': 1, 'surg_dur': 240})
    assert after['predicted_los'] > before[0]
    assert after['expected_discharge'] > before[1]


def test_bad_input_is_rejected(hospital):
    with pytest.raises(RuleError):
        hospital.predict(inputs(age=200))
    with pytest.raises(RuleError):
        hospital.register('  ', 'Other', 'Cardiology', inputs())


def test_state_survives_restart(hospital):
    pid = admit(hospital)['id']
    again = Hospital(state_path=hospital.state_path, bundle=hospital.bundle)
    assert again.patient(pid)['name'] == 'Test Person'


def test_api(hospital):
    client = create_app(hospital).test_client()
    assert client.get('/').status_code == 200
    assert client.get('/api/state').get_json()['patients']
    response = client.post('/api/patients', json={
        'name': 'Api Person', 'diagnosis': 'Other', 'department': 'Cardiology',
        'inputs': inputs(), 'bed': free_bed(hospital)})
    assert response.status_code == 201
    pid = response.get_json()['id']
    refused = client.post(f'/api/patients/{pid}/discharge', json={'disposition': 'Home'})
    assert refused.status_code == 400 and 'checklist' in refused.get_json()['error']
    # A cross-site HTML form cannot change anything.
    assert client.post(f'/api/patients/{pid}/note', data={'text': 'x'}).status_code == 400
