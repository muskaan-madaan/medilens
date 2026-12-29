# MediLens — Prescription Photo to Medication Schedule

MediLens is a lightweight web app that sends a doctor's prescription photograph directly to the Gemini Vision API and turns the structured response into a clean, three-screen medication schedule.

## Features

- **3-Screen Workflow**:
  1. **Upload Prescription**: Drag-and-drop, choose a photo, paste from clipboard (`Ctrl+V`), or capture live with your device camera (`js/cameraCapture.js`).
  2. **Review & Edit**: Inspect the original prescription photo side-by-side (zoom, rotate, high-contrast ink filter) and edit prescription details and extracted medicines.
  3. **Medication Schedule**: Clean **Daily Timeline** (color-coded by time of day), **Day-by-Day Plan**, **Fridge Chart**, customizable **Meal Times**, daily check-offs, **Copy Text**, **Calendar (.ics)** export, and **Print / PDF**.
- **Accessibility**: One-click **High Contrast** toggle in the header persisted across all screens.
- **Locked Server-Side API Key & Multi-Step Verification**: Your `GEMINI_API_KEY` stays strictly in `backend/.env` (or root `.env`) on the Node.js server (blocked from browser access). Photos go to `POST /api/prescriptions/analyze`, which validates magic bytes/size, extracts medicines + clinical context via Gemini Vision, cross-checks guesses against NIH RxNorm & OpenFDA, confirms matches against symptoms, flags `needs_human_review` (< 80% or unverified), and checks for duplicate active ingredients / obvious interactions.

## Run Tests

```powershell
npm test
```

Open `tests/test_runner.html` via the running server to run the browser unit tests.

## Quick Start (Node.js)

No `npm install` or build step required — uses Node.js built-in modules only:

```powershell
node server.mjs
```

or:

```powershell
npm start
```

Then open **http://127.0.0.1:8080** in your browser.

## Safety Note

MediLens is an organizational aid. Vision AI can occasionally misread handwriting or decimal dosages — always verify every medicine name, strength, and timing against your original prescription or pharmacist.
