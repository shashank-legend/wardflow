<p align="center"><img src="web/logo.svg" width="96" alt="WardFlow logo"></p>

# WardFlow — Hospital Bed Management with LOS Prediction

**Live demo: https://wardflow-m4ni.onrender.com**

A public demo with made-up data, so do not enter real patient information. It
runs on a free plan and can take about a minute to wake up.

WardFlow takes a patient from admission to discharge and predicts their
**Length of Stay (LOS)** with machine-learning models. All patient data in this
repository is synthetic.

## Web app (recommended)

```bash
pip install -r requirements.txt
python app.py
```

Opens at http://127.0.0.1:8600. It follows one patient journey:

1. **Register and assess**: patient details, then vitals and condition.
2. **Estimate and place**: predicted length of stay, department suggested from
   the diagnosis, pick a free bed, or join the waiting list if none suits.
3. **In care**: notes, reassessment (re-estimates the stay), bed transfer.
4. **Discharge planning**: a seven-item checklist. The patient is "ready" only
   when every item is done.
5. **Discharge**: destination and note. Leaving against medical advice or death
   skips the checklist but needs a note.
6. **Bed turnaround**: the bed is cleaned, marked clean, and is free again.

Data is stored in `instance/hospital_state.json` (not committed), seeded on first run with the patients in
hospital on 17 Feb 2023). Delete it to start over. The app has no login, so it
listens on this computer only; do not put real patient data in it.

Code: `app.py` (web API), `wardflow/hospital.py` (flow rules), `web/` (interface).

## Hosting on Render (free)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/shashank-legend/wardflow)

`render.yaml` holds the settings. On the free plan the app sleeps after 15
minutes without visitors, takes about a minute to wake, and its saved data
resets. The app has no login, so treat a hosted copy as a public demo.

## Prediction

Length of stay is predicted from 27 admission-time inputs (demographics,
clinical status, vitals, surgery, history) with 5 models: Linear and Ridge
Regression, Decision Tree, Random Forest and Gradient Boosting. Error figures
are computed on the held-out test set.

## Model performance (test set, 1,000 patients)

| Model | MAE (days) | RMSE | R² | MAPE |
|---|---|---|---|---|
| Linear Regression | 1.518 | 1.905 | 0.460 | 27.4% |
| Ridge Regression | 1.518 | 1.905 | 0.460 | 27.4% |
| Gradient Boosting | 1.560 | 1.958 | 0.430 | 28.2% |
| Random Forest | 1.599 | 1.992 | 0.410 | 29.3% |
| Decision Tree | 1.729 | 2.136 | 0.321 | 30.6% |

## Retraining

```bash
python ml/preprocessing.py   # encode, scale, select features, split → data/processed/, models/scaler.pkl
python ml/save_models.py     # train 5 models, evaluate, write models/model_bundle.pkl
```

`model_bundle.pkl` is tied to the pinned scikit-learn version in
`requirements.txt`; retrain if you upgrade scikit-learn.

## Tests

```bash
python -m pytest -v
```

Covers feature construction (app inputs must match the training features
exactly), prediction accuracy on real rows, every model, LOS categories, the
admission-to-discharge rules and the web API.

## Project structure

```
app.py          web app entry point
wardflow/       patient-flow rules and LOS prediction
web/            web interface (HTML, CSS, JavaScript)
ml/             preprocessing and model training
models/         trained models and scaler
data/           synthetic records; processed/ holds the training splits
docs/           project guide and presentation
tests/          pytest suite
instance/       local patient data, created at run time, never committed
```

## Changelog

**v3**
- WardFlow web app replaces the earlier Streamlit dashboard.

**v2**
- Fixed LOS predictions: the app now scales inputs with the same scaler used in
  training, which cut the average error from about 14 days to about 1.5.
- Test-set metrics are computed at training time.
