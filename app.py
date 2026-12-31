"""
WardFlow web app: serves the UI in web/ and a small JSON API over wardflow/hospital.py.

    python app.py            then open http://127.0.0.1:8600
"""
import os

from flask import Flask, jsonify, request, send_from_directory

from wardflow.hospital import Hospital, RuleError

WEB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'web')


def create_app(hospital=None):
    app = Flask(__name__, static_folder=None)
    app.config['MAX_CONTENT_LENGTH'] = 64 * 1024
    hospital = hospital or Hospital()

    def body():
        # Only real JSON requests are accepted, so another website cannot
        # submit a plain HTML form to this local server.
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise RuleError('Send the request as a JSON object.')
        return data

    @app.errorhandler(RuleError)
    def rule_error(error):
        return jsonify(error=str(error)), 400

    @app.get('/')
    def index():
        return send_from_directory(WEB_DIR, 'index.html')

    @app.get('/web/<path:name>')
    def asset(name):
        return send_from_directory(WEB_DIR, name)

    @app.get('/api/meta')
    def meta():
        return jsonify(dict(hospital.meta(),
                            demo=bool(os.environ.get('DEMO_NOTICE'))))

    @app.get('/api/state')
    def state():
        return jsonify(hospital.snapshot())

    @app.post('/api/predict')
    def predict():
        data = body()
        return jsonify(hospital.predict(data.get('inputs'), data.get('model')))

    @app.post('/api/patients')
    def register():
        d = body()
        return jsonify(hospital.register(
            d.get('name'), d.get('diagnosis'), d.get('department'),
            d.get('inputs'), d.get('bed'), d.get('model'))), 201

    actions = {
        'assign': lambda pid, d: hospital.assign_bed(pid, d.get('bed')),
        'cancel': lambda pid, d: hospital.cancel(pid, d.get('reason')),
        'transfer': lambda pid, d: hospital.transfer(pid, d.get('bed')),
        'note': lambda pid, d: hospital.add_note(pid, d.get('text')),
        'reassess': lambda pid, d: hospital.reassess(pid, d.get('changes')),
        'checklist': lambda pid, d: hospital.set_check(pid, d.get('item'), d.get('done')),
        'discharge': lambda pid, d: hospital.discharge(pid, d.get('disposition'),
                                                       d.get('note')),
    }

    @app.post('/api/patients/<patient_id>/<action>')
    def patient_action(patient_id, action):
        if action not in actions:
            return jsonify(error='Unknown action.'), 404
        return jsonify(actions[action](patient_id, body()))

    @app.post('/api/beds/<bed>/clean')
    def clean(bed):
        body()
        hospital.mark_clean(bed)
        return jsonify(ok=True)

    return app


if __name__ == '__main__':
    create_app().run(host='127.0.0.1', port=int(os.environ.get('PORT', 8600)))
