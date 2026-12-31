# WardFlow — Hospital Bed Management with LOS Prediction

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

Data is stored in `instance/hospital_state.json` (not committed) (seeded on first run with the patients in
hospital on 17 Feb 2023). Delete it to start over. The app has no login, so it
listens on this computer only; do not put real patient data in it.

Code: `app.py` (web API), `wardflow/hospital.py` (flow rules), `web/` (interface).

The earlier Streamlit dashboard below still works and keeps its own data.

## Features (Streamlit dashboard)

- **LOS prediction** from 27 admission-time inputs (demographics, clinical
  status, vitals, surgery, history) with 5 models: Linear/Ridge Regression,
  Decision Tree, Random Forest, Gradient Boosting.
- **Live bed map** for 20 departments / 200 beds, colour-coded by status
  (critical, infected, post-surgery, discharging, ML-admitted).
- **Capacity check**: admission is blocked when the chosen department is full,
  and the free-bed count is shown while filling the form.
- **Discharge forecast** for the next 7 days, 14-day occupancy trend,
  department occupancy chart.
- **Patient management**: ML-admitted patients persist in `instance/patients_db.json`;
  discharge individual patients or export the list to CSV.
- **Model metrics** (MAE, RMSE, R², MAPE) computed on the held-out test set.

## Model performance (test set, 1,000 patients)

| Model | MAE (days) | RMSE | R² | MAPE |
|---|---|---|---|---|
| Linear Regression | 1.518 | 1.905 | 0.460 | 27.4% |
| Ridge Regression | 1.518 | 1.905 | 0.460 | 27.4% |
| Gradient Boosting | 1.560 | 1.958 | 0.430 | 28.2% |
| Random Forest | 1.599 | 1.992 | 0.410 | 29.3% |
| Decision Tree | 1.729 | 2.136 | 0.321 | 30.6% |

## Running the Streamlit dashboard

```bash
pip install -r requirements.txt
streamlit run dashboard/bed_management_app.py
```

Opens at http://localhost:8501. The app can be started from any directory.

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
exactly), prediction accuracy on real rows, every model, LOS categories, and an
end-to-end Streamlit run that admits a patient.

## Project structure

```
app.py          web app entry point
wardflow/       patient-flow rules and LOS prediction
web/            web interface (HTML, CSS, JavaScript)
dashboard/      earlier Streamlit dashboard
ml/             preprocessing and model training
models/         trained models and scaler
data/           synthetic records; processed/ holds the training splits
docs/           project guide and presentation
tests/          pytest suite
instance/       local patient data, created at run time, never committed
```

## Changelog

**v2**
- Fixed LOS predictions in the app. Training data was scaled in
  `preprocessing.py`, but the app re-scaled raw form inputs with a scaler fitted
  on that already-scaled data, so models received unscaled values. With Linear
  Regression the app's average error on real patients was ~14 days (many
  predictions stuck at the 30-day cap); it is now ~1.5 days. The raw-data scaler
  is now saved and reused.
- Metrics are computed on the test set at training time instead of hard-coded.
- Department capacity check, free-bed indicator, discharge and CSV export.
- Dashboard date moved to 17 Feb 2023 (inside the data range) so the bed map,
  KPIs and charts show real patients; it used to be 10 Mar 2026, after the
  data ends, which left the hospital empty.
- Admission date defaults to the dashboard date; new patient IDs never collide.
- Data files resolve relative to the script, so the app runs from any folder.
- Added `los_model.py`, pytest suite and this README.
