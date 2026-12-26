# LabourWave — Local Offline iOS Contraction Tracker

A 100% local, private, offline-first **iOS Progressive Web App (PWA)** to track contractions during labour, notify you when it's time to go to the hospital (default **5-1-1** rule, customizable), and produce a **staff-ready Hospital Proof Report** you can hand directly to a midwife or OB triage team.

- **Zero backend, zero accounts, zero tracking, zero external dependencies.** All data stays inside `localStorage` on your iPhone.
- **English / Spanish** instant toggle (including the hospital report — track in one language, show proof in either).
- **Works offline** (airplane mode, hospital basements) once added to your iPhone Home Screen over HTTPS.
- **Sleep-proof timer:** Uses exact device timestamps (`Date.now()`), so locking your iPhone or switching apps never breaks a running contraction timer.

## Features

1. **One-Handed Timer**
   - Large thumb-friendly Start / Stop button with gentle breathing ring animation.
   - Live readout for active contraction duration or time since the last contraction began/ended.
   - Quick post-contraction intensity prompt (`Mild / Moderate / Strong` or `Undo`).
   - Dark mode friendly for 3 AM bedrooms (follows iOS system setting or manual toggle).
   - Optional Screen Wake Lock & gentle Web Audio chime when the hospital rule is met.

2. **Hospital Rule Engine (5-1-1 default)**
   - Presets: **5-1-1**, **4-1-1**, **3-1-1**, or **Custom** frequency / duration / sustained window.
   - Measures **frequency start-to-start** (standard obstetric convention) and rest end-to-start.
   - Shows live progress tiles and records the exact timestamp (`firstRuleMetAt`) when criteria were first met.
   - Immediate **Urgent Warning** banner if you log colored amniotic fluid, vaginal bleeding, reduced fetal movement, or severe constant pain.

3. **Hospital Proof Report (Proof tab)**
   - High-contrast light clinical sheet (even if the app is in Dark Mode).
   - Optional patient header (name, EDD/GA, parity, midwife/OB, allergies).
   - At-a-glance verdict banner + last-hour metrics + full-session metrics.
   - Pure inline **SVG trend charts** (Duration in seconds + Frequency start-to-start in minutes) with dashed target threshold lines.
   - Complete chronological table of contractions and clinical events, with integrity markers (`live`, `manual`, `edited`) so staff can see unedited real-time records clearly.
   - **Full-screen for staff** mode (hides buttons/nav so a nurse can scroll safely without tapping the timer).
   - One-tap **Print / Save PDF**, **iOS Share Sheet**, **Copy text summary**, and **Export CSV**.

4. **Backup & Safe Preview**
   - JSON Backup / Restore for peace of mind.
   - **Load realistic 5-1-1 sample** button in Settings to preview the alert banner, charts, and proof report safely (marked with a clear `SAMPLE / DEMO DATA` watermark).

## Run Locally (Desktop / Testing)

```bash
cd /home/wybo/Web-projects/contraction-timer
python3 -m http.server 8080
```

Then open `http://localhost:8080`.

## Install on iPhone (Safari)

iOS Safari requires **HTTPS** (or `localhost`) to activate offline Service Worker caching:

1. Host the static folder privately on any free HTTPS static host (for example **Netlify Drop**, **Cloudflare Pages**, or **GitHub Pages**), or expose your local server via **Tailscale HTTPS**. Nothing is sent to any server — the host only serves the static HTML/CSS/JS files to your iPhone.
2. Open the HTTPS URL in **Safari** on your iPhone.
3. Tap **Share** (square with arrow pointing up) → **Add to Home Screen**.
4. Open **LabourWave** from your Home Screen. It launches full-screen and works completely offline.

> **Tip:** Before the due date, open **Settings → Load realistic 5-1-1 sample** to test the alert banner, staff view, and Print/Save PDF flow, then tap **Clear all data** so it's ready for the real day.

## Medical Notice

LabourWave is a personal tracking aid and does not provide medical advice or diagnosis. Always follow guidance from your midwife, OB-GYN, or local maternity triage, and seek immediate care for warning signs such as heavy bleeding, green/brown amniotic fluid, reduced fetal movement, severe constant pain, or fever.

