const g = id => document.getElementById(id);
const aiStatus = g('ai-status'), overallScoreEl = g('overall-score'), video = g('video'), canvas = g('output_canvas'), ctx = canvas.getContext('2d');
const scrubber = g('scrubber'), trimBar = g('trim-bar'), loopHighlight = g('loop-highlight'), timelineMarkers = g('timeline-markers'), timeDisplay = g('time-display');
const scanOverlay = g('scan-overlay'), scanProgress = g('scan-progress'), scanStatusText = g('scan-status-text');
const findingsList = g('findings-list'), scanMeta = g('scan-meta'), seqBar = g('seq-bar'), selSetup = g('sel-setup'), selView = g('sel-view');
const aiCanvas = document.createElement('canvas'), aiCtx = aiCanvas.getContext('2d', { willReadFrequently: true });

let poseLandmarker = null, speeds = [0.15, 0.25, 0.5, 1.0], speedIndex = 1;
let showTrail = true, showAxis = true, isDrawingMode = false, isDrawing = false, customLines = [], currentLine = null;
let isScanning = false, isProcessingAI = false, pendingSeekAnalyze = false, desiredSeekTime = null;
let poseCache = new Map(), trackedFrames = [], activePhaseMarkers = [];
let trimStart = 0, trimEnd = 0, cuts = [], moduleTypes = ['auto'], activeModIdx = 0;
let loopMode = 'phase', loopStart = 0, loopEnd = 0, selectedPhaseIdx = -1;

const TRICK_OPTIONS = [
    { val: 'auto', label: 'Auto' },
    { val: 'up_lin', label: 'Aufgang: Linear / Einstieg' },
    { val: 'up_twist', label: 'Aufgang: Full-Up / Twist' },
    { val: 'up_inv', label: 'Aufgang: Handstand / Rewind' },
    { val: 'tr_tictoc', label: 'Transition: Tic-Toc / Wechsel' },
    { val: 'tr_twist', label: 'Transition: Twist / Release' },
    { val: 'tr_inv', label: 'Transition: Inversion' },
    { val: 'hold', label: 'Position / Hold' },
    { val: 'basket', label: 'Basket Toss (5 Phasen)' },
    { val: 'down_twist', label: 'Abgang: Straight / Twist-Cradle' },
    { val: 'down_inv', label: 'Abgang: Flip / Inversion' }
];

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const addEl = (p, t, c, txt) => { const e = document.createElement(t); if (c) e.className = c; if (txt !== undefined) e.textContent = txt; p.appendChild(e); return e; };
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const ang = (a, b, c) => {
    const v1x = a.x - b.x, v1y = a.y - b.y, v2x = c.x - b.x, v2y = c.y - b.y;
    const m1 = Math.hypot(v1x, v1y), m2 = Math.hypot(v2x, v2y);
    return (!m1 || !m2) ? 180 : Math.acos(clamp((v1x * v2x + v1y * v2y) / (m1 * m2), -1, 1)) * (180 / Math.PI);
};

(async () => {
    try {
        aiStatus.textContent = "⏳ Lade KI...";
        const { PoseLandmarker, FilesetResolver } = await import("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/+esm");
        const v = await FilesetResolver.forVisionTasks("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm");
        poseLandmarker = await PoseLandmarker.createFromOptions(v, {
            baseOptions: {
                modelAssetPath: "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task",
                delegate: isIOS ? "CPU" : "GPU"
            },
            runningMode: "IMAGE", numPoses: 5,
            minPoseDetectionConfidence: 0.28, minPosePresenceConfidence: 0.28, minTrackingConfidence: 0.28
        });
        aiStatus.textContent = "✅ KI Bereit";
        aiStatus.classList.add('ready');
        if (video.src && video.readyState >= 2) renderCurrentFrame();
    } catch (_) {
        aiStatus.textContent = "❌ KI Fehler";
        aiStatus.classList.add('error');
    }
})();

function initVideoDims() {
    const w = video.videoWidth || 720, h = video.videoHeight || 1280;
    if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w; canvas.height = h;
        const s = Math.min(1, 560 / w);
        aiCanvas.width = Math.round(w * s); aiCanvas.height = Math.round(h * s);
    }
}

g('video-upload').addEventListener('change', e => {
    const f = e.target.files[0]; if (!f) return;
    poseCache.clear(); trackedFrames = []; customLines = []; activePhaseMarkers = [];
    cuts = []; moduleTypes = ['auto']; activeModIdx = 0; selectedPhaseIdx = -1;
    overallScoreEl.style.display = "none"; scanMeta.textContent = "Bereit";
    video.src = URL.createObjectURL(f);
    video.load();
});

video.addEventListener('loadedmetadata', () => {
    initVideoDims();
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 10;
    scrubber.min = 0; scrubber.max = dur; scrubber.step = 0.01; scrubber.value = 0;
    trimStart = 0; trimEnd = dur;
    renderSeqBar(); updateRangeUI(); renderMarkers();
    video.playbackRate = speeds[speedIndex];
    try { video.currentTime = 0.05; } catch (_) {}
});

video.addEventListener('loadeddata', () => { initVideoDims(); renderCurrentFrame(); });
video.addEventListener('canplay', () => { initVideoDims(); if (!isScanning && video.paused) renderCurrentFrame(); });

function getSegments() {
    const pts = [trimStart, ...cuts.filter(c => c > trimStart + 0.12 && c < trimEnd - 0.12).sort((a, b) => a - b), trimEnd];
    const segs = [];
    for (let i = 0; i < pts.length - 1; i++) {
        segs.push({ idx: i, start: pts[i], end: pts[i + 1], type: moduleTypes[i] || 'auto' });
    }
    return segs;
}

function renderSeqBar() {
    seqBar.textContent = "";
    const segs = getSegments();
    while (moduleTypes.length < segs.length) moduleTypes.push('auto');
    segs.forEach(seg => {
        const chip = addEl(seqBar, 'div', 'seq-chip' + (seg.idx === activeModIdx ? ' active' : ''));
        addEl(chip, 'span', '', `T${seg.idx + 1} (${seg.start.toFixed(1)}-${seg.end.toFixed(1)}s)`);
        const sel = addEl(chip, 'select');
        TRICK_OPTIONS.forEach(o => {
            const opt = addEl(sel, 'option', '', o.label);
            opt.value = o.val;
            if (o.val === seg.type) opt.selected = true;
        });
        sel.addEventListener('click', e => e.stopPropagation());
        sel.addEventListener('change', e => {
            moduleTypes[seg.idx] = e.target.value;
            activeModIdx = seg.idx;
            if (trackedFrames.length >= 6) renderModule(activeModIdx);
        });
        chip.addEventListener('click', () => {
            activeModIdx = seg.idx; selectedPhaseIdx = -1; renderSeqBar();
            if (trackedFrames.length >= 6) renderModule(activeModIdx);
            else jumpLoop(seg.start, seg.end, false);
        });
    });
}

function renderMarkers() {
    timelineMarkers.textContent = "";
    const dur = video.duration || 1;
    if (trimStart > 0.05) {
        const sm = addEl(timelineMarkers, "div", "marker-dot cut");
        sm.style.left = ((trimStart / dur) * 100) + "%";
        sm.style.background = "#38bdf8";
    }
    if (trimEnd < dur - 0.05) {
        const em = addEl(timelineMarkers, "div", "marker-dot cut");
        em.style.left = ((trimEnd / dur) * 100) + "%";
        em.style.background = "#38bdf8";
    }
    cuts.filter(c => c > trimStart + 0.12 && c < trimEnd - 0.12).forEach(c => {
        const cm = addEl(timelineMarkers, "div", "marker-dot cut");
        cm.style.left = ((c / dur) * 100) + "%";
    });
    activePhaseMarkers.forEach(pm => {
        const dot = addEl(timelineMarkers, "div", "marker-dot " + (pm.focus ? "focus" : "good"));
        dot.style.left = ((pm.t / dur) * 100) + "%";
    });
}

g('btn-set-start').addEventListener('click', () => {
    if (!video.src) return;
    trimStart = Math.min(video.currentTime, trimEnd - 0.25);
    cuts = cuts.filter(c => c > trimStart + 0.12 && c < trimEnd - 0.12);
    renderSeqBar(); updateRangeUI(); renderMarkers();
});
g('btn-add-cut').addEventListener('click', () => {
    if (!video.src) return;
    const t = video.currentTime;
    if (t > trimStart + 0.15 && t < trimEnd - 0.15 && !cuts.some(c => Math.abs(c - t) < 0.15)) {
        cuts.push(t); cuts.sort((a, b) => a - b);
        renderSeqBar(); updateRangeUI(); renderMarkers();
    }
});
g('btn-set-end').addEventListener('click', () => {
    if (!video.src) return;
    trimEnd = Math.max(video.currentTime, trimStart + 0.25);
    cuts = cuts.filter(c => c > trimStart + 0.12 && c < trimEnd - 0.12);
    renderSeqBar(); updateRangeUI(); renderMarkers();
});

function updateRangeUI() {
    const dur = video.duration || 1;
    trimBar.style.left = ((trimStart / dur) * 100) + "%";
    trimBar.style.width = Math.max(1, ((trimEnd - trimStart) / dur) * 100) + "%";
    if (loopMode !== 'off' && loopEnd > loopStart) {
        loopHighlight.style.left = ((loopStart / dur) * 100) + "%";
        loopHighlight.style.width = Math.max(1, ((loopEnd - loopStart) / dur) * 100) + "%";
        loopHighlight.style.display = "block";
    } else loopHighlight.style.display = "none";
}

const seekP = t => new Promise(r => {
    let d = false;
    const f = () => { if (!d) { d = true; video.removeEventListener('seeked', f); requestAnimationFrame(() => r()); } };
    video.addEventListener('seeked', f); video.currentTime = t; setTimeout(f, 180);
});

g('btn-scan').addEventListener('click', async () => {
    if (!video.src) return alert("Bitte zuerst ein Video laden.");
    if (!poseLandmarker) return alert("KI lädt noch...");
    if (isScanning) return;
    initVideoDims();
    isScanning = true; video.pause(); g('btn-play').textContent = "⏯ Play";
    scanOverlay.style.display = "flex"; scanProgress.style.width = "0%"; trackedFrames = []; activePhaseMarkers = [];
    const span = Math.max(0.4, trimEnd - trimStart), step = Math.max(0.032, span / 120), raw = [];
    let t = trimStart;
    while (t <= trimEnd + 0.01) {
        await seekP(clamp(t, 0.02, video.duration - 0.02));
        if (video.readyState >= 2) {
            const pct = Math.min(100, Math.round(((t - trimStart) / span) * 100));
            scanProgress.style.width = pct + "%";
            scanStatusText.textContent = `Analysiere: ${t.toFixed(2)}s (${pct}%)`;
            aiCtx.drawImage(video, 0, 0, aiCanvas.width, aiCanvas.height);
            const poses = poseLandmarker.detect(aiCanvas).landmarks || [];
            poseCache.set(Math.round(t * 20), poses);
            const ps = extractPersons(poses);
            if (ps.length) raw.push({ t, persons: ps });
        }
        t += step;
    }
    isScanning = false; scanOverlay.style.display = "none";
    buildChain(raw);
    if (trackedFrames.length < 6) {
        findingsList.textContent = "";
        const c = addEl(findingsList, "div", "phase-card focus-card");
        addEl(c, "div", "phase-title", "Zu wenig verwertbare Frames (" + raw.length + ")");
        addEl(addEl(c, "div", "cue-row"), "span", "", "Setze Start (📍) und Ende (🏁) enger um den Trick und prüfe die Beleuchtung.");
        return;
    }
    activeModIdx = 0; selectedPhaseIdx = -1; renderSeqBar(); renderModule(0);
});

function extractPersons(poses) {
    return poses.map(lm => {
        const nose = lm[0], wrist = mid(lm[15], lm[16]), sh = mid(lm[11], lm[12]), hip = mid(lm[23], lm[24]);
        const knee = mid(lm[25], lm[26]), ank = mid(lm[27], lm[28]);
        const span = Math.abs(lm[11].x - lm[12].x), tLen = Math.hypot(sh.x - hip.x, sh.y - hip.y);
        const inv = hip.y < sh.y - 0.012 || ank.y < nose.y - 0.02;
        const comX = (sh.x + hip.x) / 2, comY = (sh.y + hip.y) / 2;
        const hiY = Math.min(nose.y, sh.y, hip.y, ank.y), loY = Math.max(sh.y, hip.y, ank.y);
        const tuck = Math.hypot(knee.x - sh.x, knee.y - sh.y) / Math.max(0.04, tLen);
        const bend = Math.abs(180 - ang(sh, hip, ank));
        const kneeExt = Math.max(ang(lm[23], lm[25], lm[27]), ang(lm[24], lm[26], lm[28]));
        const spread = Math.hypot(lm[27].x - lm[28].x, lm[27].y - lm[28].y) / Math.max(0.04, tLen);
        const legLift = Math.max(hip.y - lm[27].y, hip.y - lm[28].y) / Math.max(0.04, tLen);
        const footY = Math.max(lm[27].y, lm[28].y), footX = (lm[27].x + lm[28].x) / 2;
        const dx = Math.abs(sh.x - ank.x), dy = Math.abs(sh.y - ank.y);
        const tiltDeg = dy === 0 ? 90 : Math.atan(dx / dy) * (180 / Math.PI);
        return { wrist, sh, hip, knee, ank, comX, comY, hiY, loY, tLen, aspect: tLen > 0.01 ? span / tLen : 0, inv, tuck, bend, kneeExt, spread, legLift, footY, footX, tiltDeg };
    }).filter(p => p.tLen > 0.025 && p.tLen < 0.65);
}

function buildChain(raw) {
    if (raw.length < 6) { trackedFrames = []; return; }
    let pk = 0, best = -999;
    raw.forEach((f, i) => {
        if (f.persons.length >= 2) {
            const s = [...f.persons].sort((a, b) => a.hiY - b.hiY), top = s[0];
            const bY = s.slice(1).reduce((a, b) => a + b.comY, 0) / (s.length - 1);
            const sc = (bY - top.comY) + (1 - top.hiY) * 0.4;
            if (sc > best) { best = sc; pk = i; }
        } else {
            const sc = (1 - f.persons[0].hiY) * 0.5;
            if (sc > best) { best = sc; pk = i; }
        }
    });
    const pick = (ps, ref) => !ref ? [...ps].sort((a, b) => (a.hiY + a.comY) - (b.hiY + b.comY))[0]
        : ps.reduce((b, p) => Math.hypot(p.comX - ref.comX, p.comY - ref.comY) < Math.hypot(b.comX - ref.comX, b.comY - ref.comY) ? p : b, ps[0]);
    const ass = new Array(raw.length).fill(null); ass[pk] = pick(raw[pk].persons, null);
    for (let i = pk - 1, r = ass[pk]; i >= 0; i--) { ass[i] = pick(raw[i].persons, r); r = ass[i]; }
    for (let i = pk + 1, r = ass[pk]; i < raw.length; i++) { ass[i] = pick(raw[i].persons, r); r = ass[i]; }
    trackedFrames = raw.map((f, i) => {
        const fl = ass[i], bs = f.persons.filter(p => p !== fl).sort((a, b) => a.hip.x - b.hip.x);
        const handY = bs.length ? bs.reduce((s, b) => s + b.wrist.y, 0) / bs.length : fl.footY;
        const handX = bs.length ? bs.reduce((s, b) => s + b.wrist.x, 0) / bs.length : fl.footX;
        return {
            t: f.t, flyer: fl, bases: bs,
            baseY: bs.length ? bs.reduce((s, b) => s + b.hip.y, 0) / bs.length : fl.loY,
            baseX: bs.length ? bs.reduce((s, b) => s + b.comX, 0) / bs.length : fl.comX,
            handY, handX, bL: bs.length >= 2 ? bs[0].sh.y : null, bR: bs.length >= 2 ? bs[bs.length - 1].sh.y : null
        };
    });
}

function detectMode(sub, nT) {
    const invF = sub.filter(f => f.flyer.inv);
    const aspR = Math.max(...sub.map(f => f.flyer.aspect)) - Math.min(...sub.map(f => f.flyer.aspect));
    const lift = (Math.max(...sub.map(f => f.flyer.comY)) - Math.min(...sub.map(f => f.flyer.comY))) / nT;
    const maxHandGap = Math.max(...sub.map(f => Math.abs(f.handY - f.flyer.footY) / nT));
    const startH = sub[0].flyer.comY, endH = sub[sub.length - 1].flyer.comY;
    if (lift > 1.75 && maxHandGap > 1.1) return 'basket';
    if (lift < 0.35 && invF.length === 0 && aspR < 0.26) return 'hold';
    if (endH - startH > 0.65 * nT) return invF.length >= 2 ? 'down_inv' : 'down_twist';
    if (startH - endH < 0.45 * nT && lift >= 0.35) {
        if (invF.length >= 2) return 'tr_inv';
        if (aspR > 0.34) return 'tr_twist';
        return 'tr_tictoc';
    }
    if (invF.length >= 2) return 'up_inv';
    if (aspR > 0.34) return 'up_twist';
    return 'up_lin';
}

function renderModule(modIdx) {
    findingsList.textContent = "";
    const segs = getSegments(), seg = segs[modIdx] || segs[0];
    let sub = trackedFrames.filter(f => f.t >= seg.start - 0.04 && f.t <= seg.end + 0.04);
    if (sub.length < 4) sub = trackedFrames;

    const tors = [...trackedFrames].map(f => f.flyer.tLen).sort((a, b) => a - b);
    const nT = Math.max(0.04, tors[Math.floor(tors.length / 2)]);
    const mode = seg.type === 'auto' ? detectMode(sub, nT) : seg.type;

    let setup = selSetup.value;
    if (setup === 'auto') {
        const cnt = Math.round(sub.reduce((s, f) => s + f.bases.length, 0) / sub.length);
        setup = cnt <= 1 ? 'partner' : (cnt === 2 ? 'double' : 'group');
    }

    const ser = sub.map((f, i) => {
        const p0 = sub[Math.max(0, i - 1)], p2 = sub[Math.min(sub.length - 1, i + 1)];
        const dt = Math.max(0.03, p2.t - p0.t);
        const vF = ((p0.flyer.comY - p2.flyer.comY) / nT) / dt;
        const vB = ((p0.baseY - p2.baseY) / nT) / dt;
        const twR = Math.abs(p2.flyer.aspect - p0.flyer.aspect) / dt;
        const tkR = (p0.flyer.tuck - p2.flyer.tuck) / dt;
        const handGap = Math.abs(f.handY - f.flyer.footY) / nT;
        const footOffset = Math.abs(f.flyer.footX - f.handX) / nT;
        const asym = (f.bL !== null && f.bR !== null) ? Math.abs(f.bL - f.bR) / nT : 0;
        const overParallel = f.flyer.inv || f.flyer.sh.y > f.flyer.hip.y - 0.005 || f.flyer.tiltDeg > 82;
        return { ...f, vF, vB, twR, tkR, handGap, footOffset, asym, overParallel };
    });

    const lift = (Math.max(...ser.map(f => f.flyer.comY)) - Math.min(...ser.map(f => f.flyer.comY))) / nT;
    let pk = 0;
    for (let i = 1; i < ser.length; i++) if (ser[i].flyer.hiY < ser[pk].flyer.hiY) pk = i;

    let phaseDefs = [];
    let pAxis = 90, pTempo = 90, pTiming = 90, pTorque = 90, pHub = 90;
    let l1 = "Achsen", l2 = "Tempo", l3 = "Timing", l4 = "Drehmoment", l5 = "Hub";
    let v1 = "Im Lot", v2 = "Flüssig", v3 = "Synchron", v4 = "Sauber", v5 = lift.toFixed(1) + "x";

    // === 1. BASKET TOSS (5 ECHTE PHASEN: UMKERHPUNKT DIP -> STEIGFLUG -> SCHEITEL -> SINKFLUG -> CATCH) ===
    if (mode === 'basket') {
        // 1. Tiefster Punkt (Umkehrpunkt Dip -> Aufwärts-Push beginnt)
        let dipBottomIdx = 0;
        let lowestFlyerY = -1;
        const dipSearchLimit = Math.max(1, Math.floor(pk * 0.65));
        for (let i = 0; i <= dipSearchLimit; i++) {
            if (ser[i].flyer.comY > lowestFlyerY) { lowestFlyerY = ser[i].flyer.comY; dipBottomIdx = i; }
        }
        // 2. Abwurf-Moment = Punkt nach dem Dip-Boden, an dem der Flyer bereits deutlich über Ausgangshöhe steigt (Hände verlassen)
        const baseStandingY = ser[0].baseY;
        let releaseIdx = Math.min(pk - 1, dipBottomIdx + Math.max(1, Math.round((pk - dipBottomIdx) * 0.45)));
        for (let i = dipBottomIdx + 1; i < pk; i++) {
            if (ser[i].flyer.footY < baseStandingY - nT * 0.35) { releaseIdx = i; break; }
        }
        releaseIdx = Math.max(dipBottomIdx + 1, Math.min(pk - 2, releaseIdx));

        // 3. Scheitelpunkt-Fenster (Trick im Peak)
        const upFlight = Math.max(2, pk - releaseIdx);
        const rideEnd = Math.min(pk - 1, releaseIdx + Math.max(1, Math.round(upFlight * 0.65)));
        const peakStart = Math.max(rideEnd, pk - 1);

        // 4. Catch-Moment = Flyer sinkt wieder auf Schulter-/Brusthöhe der Bases zurück
        let catchIdx = Math.min(ser.length - 2, pk + 2);
        for (let i = pk + 1; i < ser.length - 1; i++) {
            if (ser[i].flyer.comY >= baseStandingY - nT * 0.45) { catchIdx = i; break; }
        }
        catchIdx = Math.max(pk + 2, catchIdx);
        const peakEnd = Math.min(catchIdx - 1, pk + 1);

        const ph1 = ser.slice(0, releaseIdx + 1);
        const ph2 = ser.slice(releaseIdx, rideEnd + 1);
        const ph3 = ser.slice(peakStart, peakEnd + 1);
        const ph4 = ser.slice(peakEnd, catchIdx + 1);
        const ph5 = ser.slice(catchIdx);

        const maxSpread = Math.max(...ph3.map(f => f.flyer.spread), 0);
        const maxLegLift = Math.max(...ph3.map(f => f.flyer.legLift), 0);
        const earlyOpen = ph2.some(f => f.flyer.spread > 0.85 || f.flyer.legLift > 0.45);
        const rideTilt = Math.max(...ph2.map(f => f.flyer.tiltDeg), 0);
        const twistPeak = Math.max(...ph3.map(f => f.twR), 0);
        const isFlipBasket = ph3.some(f => f.flyer.inv);
        const isJumpBasket = maxSpread > 0.95 || maxLegLift > 0.45;

        const downOver = ph4.some(f => f.overParallel);
        const downBend = Math.max(...ph4.map(f => f.flyer.bend), 0);
        const catchBend = Math.max(...ph5.map(f => f.flyer.bend), 0);
        const catchDrift = Math.abs(ph5[ph5.length - 1].flyer.comX - ph5[ph5.length - 1].baseX) / nT;

        pHub = Math.round(clamp(65 + lift * 13, 55, 98));
        pTiming = earlyOpen ? 72 : Math.round(clamp(96 - Math.max(...ph1.map(f => f.asym), 0) * 60, 74, 98));
        pTempo = isJumpBasket ? Math.round(clamp(62 + (maxSpread + maxLegLift) * 18, 60, 97)) : Math.round(clamp(75 + twistPeak * 8, 72, 96));
        pTorque = isFlipBasket ? 92 : Math.round(clamp(95 - Math.max(0, rideTilt - 14) * 1.1, 68, 97));
        pAxis = downOver ? 54 : Math.round(clamp(96 - Math.max(0, downBend - 25) * 0.9 - catchDrift * 35, 62, 98));

        v1 = downOver ? "Überkippt!" : (pAxis >= 82 ? "Im Lot" : "Hollow-Fix");
        v2 = isJumpBasket ? (maxSpread > 1.25 ? "Top-Amplitude" : "Mehr Öffnung") : (isFlipBasket ? "Flip-Ebene" : "Spin-Speed");
        v3 = earlyOpen ? "Früh geöffnet" : "Ride-Timing";
        v4 = rideTilt > 18 ? "Schräg-Start" : "Sauber";
        v5 = lift.toFixed(1) + "x";

        phaseDefs = [
            { title: "1. Dip & Abwurf", s: ph1[0].t, e: ph1[ph1.length - 1].t, role: "BASES",
              stark: "Synchroner 4er-Dip und geschlossener Wurf-Impuls aus den Beinen.",
              cue: "Hände nach dem Abwurf sofort oben lassen – nicht nach unten fallen lassen.", focus: pTiming < 80 },
            { title: "2. Straight Ride", s: ph2[0].t, e: ph2[ph2.length - 1].t, role: "FLYER",
              stark: earlyOpen ? "Schnelle Reaktion direkt nach dem Verlassen der Hände." : "Kerzengerader Straight Ride im freien Steigflug.",
              cue: earlyOpen ? "Erst senkrecht hochsteigen, dann im Peak den Skill öffnen!" : "Ohren an den Oberarmen schließen und Hüfte komplett strecken.", focus: earlyOpen || rideTilt > 18 },
            { title: "3. Trick im Scheitelpunkt", s: ph3[0].t, e: ph3[ph3.length - 1].t, role: "FLYER",
              stark: isJumpBasket ? "Deutliche Bein-/Hüftöffnung exakt am höchsten Punkt." : "Kontrollierte Drehachse im Scheitelpunkt.",
              cue: isJumpBasket ? "Beine aktiv nach oben schnappen (Toe Touch/Pike) – Oberkörper stolz lassen." : "Schultern parallel halten, um die Rotation bis zum Peak zu beschleunigen.", focus: pTempo < 80 },
            { title: "4. Ride Down", s: ph4[0].t, e: ph4[ph4.length - 1].t, role: "FLYER",
              stark: downOver ? "Rechtzeitiges Schließen der Beine nach dem Skill." : "Kontrollierte Hollow-Schräglage ohne Überkippen.",
              cue: downOver ? "WARNUNG: Nicht über die Parallele nach hinten kippen! Schultern über Hüfte halten." : "Bauch festmachen und Beine geschlossen in die Hollow-Linie ziehen.", focus: downOver || downBend > 34 },
            { title: "5. Cradle-Catch", s: ph5[0].t, e: ph5[ph5.length - 1].t, role: "BASES",
              stark: "Sicheres Abfangen über dem Zentrum der Basegruppe.",
              cue: catchBend > 34 ? "[FLYER] Gesäß festmachen – nicht in die Cradle hineinsetzen." : "Hoch annehmen und tief in den Knien abfedern.", focus: catchBend > 34 || catchDrift > 0.42 }
        ];
    } else if (mode === 'hold') {
        const third = Math.max(1, Math.floor(ser.length / 3));
        const ph1 = ser.slice(0, third), ph2 = ser.slice(third, third * 2), ph3 = ser.slice(third * 2);
        const minKnee = Math.min(...ph2.map(f => f.flyer.kneeExt), 180);
        const handWobble = (Math.max(...ph2.map(f => f.handY)) - Math.min(...ph2.map(f => f.handY))) / nT;
        const comWobble = (Math.max(...ph2.map(f => f.flyer.comX)) - Math.min(...ph2.map(f => f.flyer.comX))) / nT;
        const lockWobble = (Math.max(...ph1.map(f => f.flyer.comX)) - Math.min(...ph1.map(f => f.flyer.comX))) / nT;

        l1 = "Achse"; l2 = "Standbein"; l3 = "Lock-In"; l4 = "Plattform"; l5 = "Ruhe";
        pAxis = Math.round(clamp(97 - comWobble * 95, 65, 99));
        pTempo = Math.round(clamp(98 - Math.max(0, 174 - minKnee) * 1.4, 62, 99));
        pTiming = Math.round(clamp(96 - lockWobble * 80, 66, 98));
        pTorque = Math.round(clamp(97 - handWobble * 110, 65, 99));
        pHub = Math.round((pAxis + pTorque) / 2);

        v1 = pAxis >= 84 ? "Ruhig" : "Wandert";
        v2 = minKnee >= 166 ? "Gestreckt" : Math.round(minKnee) + "° Knie";
        v3 = pTiming >= 82 ? "Schnell" : "Nachwackeln";
        v4 = pTorque >= 84 ? "Stabil" : "Unruhig";
        v5 = pHub + "%";

        phaseDefs = [
            { title: "1. Einrasten (Lock-In)", s: ph1[0].t, e: ph1[ph1.length - 1].t, role: "FLYER",
              stark: "Zügiger Übergang in die Zielposition.",
              cue: "Hüfte sofort über den Mittelfuß stapeln und Rippen einziehen.", focus: pTiming < 82 },
            { title: "2. Haltephase & Standbein", s: ph2[0].t, e: ph2[ph2.length - 1].t, role: "FLYER",
              stark: minKnee >= 166 ? "Standbein komplett durchgestreckt (Knie-Lockout)." : "Gute Balance trotz leichter Ausgleichsbewegung.",
              cue: minKnee < 166 ? "Standbein-Knie voll durchdrücken und Gesäß anspannen." : "Blick auf einen festen Punkt richten – Schwerpunkt ruhig halten.", focus: pTempo < 82 || pAxis < 82 },
            { title: "3. Plattform-Ruhe", s: ph3[0].t, e: ph3[ph3.length - 1].t, role: "BASES",
              stark: "Stabile Hand-Plattform ohne Absacken.",
              cue: "Schultern aktiv nach oben drücken und kleine Ausgleichsschritte vermeiden.", focus: pTorque < 82 }
        ];
    } else {
        const p1E = Math.max(1, Math.floor(pk * 0.55));
        const p2E = Math.max(p1E + 1, Math.min(ser.length - 2, pk + Math.floor((ser.length - pk) * 0.4)));
        const ph1 = ser.slice(0, p1E + 1), ph2 = ser.slice(p1E, p2E + 1), ph3 = ser.slice(p2E);

        const maxAsym = Math.max(...ph1.map(f => f.asym), 0);
        const maxGap = Math.max(...ph1.map(f => Math.abs(f.vB - f.vF)), 0);
        const maxRelease = Math.max(...ph2.map(f => f.handGap), 0);
        const footCent = ph3[ph3.length - 1].footOffset;
        const catchDrift = Math.abs(ph3[ph3.length - 1].flyer.comX - ph3[ph3.length - 1].baseX) / nT;
        const midBend = Math.max(...ph2.map(f => f.flyer.bend), 0);
        const endBend = ph3[ph3.length - 1].flyer.bend;
        const isRollInv = (mode === 'up_inv' || mode === 'tr_inv' || mode === 'down_inv') && ph2.some(f => f.flyer.tuck < 1.2 || f.tkR > 0.8);
        const isDown = mode.startsWith('down_');
        const downOver = isDown && ph3.some(f => f.overParallel);

        pTiming = Math.round(clamp(96 - maxAsym * 65 - Math.max(0, maxGap - 0.8) * 10, 68, 98));
        pHub = Math.round(clamp(68 + lift * 22, 62, 98));
        pTempo = Math.round(clamp(92 - Math.max(0, maxGap - 1.0) * 8, 70, 97));
        pTorque = isRollInv
            ? Math.round(clamp(95 - Math.max(0, endBend - 26) * 0.9, 72, 98))
            : Math.round(clamp(95 - Math.max(0, midBend - 26) * 0.75, 68, 98));
        pAxis = downOver ? 55 : Math.round(clamp(96 - Math.max(0, catchDrift - 0.18) * 45 - Math.max(0, footCent - 0.25) * 30, 66, 98));

        v1 = downOver ? "Überkippt!" : (pAxis >= 83 ? "Im Lot" : "Zentrieren");
        v2 = pTempo >= 83 ? "Flüssig" : "Rhythmus";
        v3 = pTiming >= 83 ? "Synchron" : "Koppeln";
        v4 = isRollInv ? "Einroll-Drive" : (pTorque >= 83 ? "Sauber" : "Spannung");
        v5 = lift.toFixed(1) + "x";

        const isTr = mode.startsWith('tr_');
        phaseDefs = [
            { title: "1. Dip & Impuls-Ansatz", s: ph1[0].t, e: ph1[ph1.length - 1].t, role: setup === 'partner' ? "BASE" : "BASES",
              stark: "Gemeinsamer Dip-Rhythmus und saubere Griffverbindung.",
              cue: maxAsym > 0.18 ? "Links/Rechts gleichzeitig aus den Beinen abdrücken." : "Brust stolz oben halten – nicht nach vorne kippen.", focus: pTiming < 82 },
            { title: isTr ? "2. Release & Übergang" : (isRollInv ? "2. Einrollen & Durchgang" : "2. Hauptaktion & Hub"),
              s: ph2[0].t, e: ph2[ph2.length - 1].t, role: "FLYER",
              stark: isTr && maxRelease > 0.15 ? "Sauberes kurzes Lösen (Release) für den Positionswechsel."
                   : (isRollInv ? "Aktives Einrollen erzeugt starkes Drehmoment durch die Kopfüber-Phase."
                   : `Kraftvoller vertikaler Weg (${lift.toFixed(1)}x Rumpf) durch die Mitte.`),
              cue: isRollInv ? "Hüfte kompakt über die Schulterachse rollen, dann rechtzeitig öffnen."
                 : (mode.includes('twist') ? "Erst vertikalen Push beenden, dann oben Schulter/Hüfte eindrehen."
                 : "Knie und Hüfte im höchsten Punkt voll strecken."), focus: pHub < 80 || pTorque < 80 },
            { title: isDown ? "3. Ride Down & Catch" : "3. Standfläche & Catch",
              s: ph3[0].t, e: ph3[ph3.length - 1].t, role: isDown ? "FLYER" : "BASES",
              stark: isTr ? "Hand-Plattform fängt den Mittelfuß ruhig ohne Absacken." : "Sicherer Catch über dem Schwerpunkt.",
              cue: downOver ? "WARNUNG: Nicht über die Parallele kippen! Schultern über Hüfte halten."
                 : (isTr ? "Plattform waagerecht halten – Flyer-Schwerpunkt mittig über dem Fuß einfrieren."
                 : "[FLYER] Rippen einziehen & Gesäß festmachen, um oben sofort einzurasten."), focus: pAxis < 82 }
        ];
    }

    const totalPct = Math.round((pAxis + pTempo + pTiming + pTorque + pHub) / 5);
    overallScoreEl.textContent = `T${seg.idx + 1}: ${totalPct}%`;
    overallScoreEl.style.display = "inline-block";
    overallScoreEl.className = "badge " + (totalPct >= 82 ? "ready" : "");

    const tLabel = TRICK_OPTIONS.find(o => o.val === mode)?.label || mode;
    scanMeta.textContent = `${setup.toUpperCase()} | ${tLabel}`;

    const hdr = addEl(findingsList, "div", "section-header");
    addEl(hdr, "span", "", `🎯 OPTIMUM-CHECK T${seg.idx + 1} (${totalPct}%)`);
    addEl(hdr, "span", "", "Tippen = 0,25x Phasen-Loop");

    const pillars = [
        { l: l1, pct: pAxis, v: v1, ph: phaseDefs[phaseDefs.length - 1] },
        { l: l2, pct: pTempo, v: v2, ph: phaseDefs[Math.min(1, phaseDefs.length - 1)] },
        { l: l3, pct: pTiming, v: v3, ph: phaseDefs[0] },
        { l: l4, pct: pTorque, v: v4, ph: phaseDefs[Math.min(1, phaseDefs.length - 1)] },
        { l: l5, pct: pHub, v: v5, ph: phaseDefs[Math.min(1, phaseDefs.length - 1)] }
    ];

    const grid = addEl(findingsList, "div", "pillars-grid");
    pillars.forEach(p => {
        const pill = addEl(grid, "div", "pillar-pill " + (p.pct >= 82 ? "ok" : "focus"));
        addEl(pill, "div", "pillar-label", p.l);
        addEl(pill, "div", "pillar-pct", p.pct + "%");
        addEl(pill, "div", "pillar-sub", p.v);
        pill.addEventListener("click", () => selectPhase(phaseDefs.indexOf(p.ph), phaseDefs, true));
    });

    const sortedP = [...pillars].sort((a, b) => b.pct - a.pct);
    const sumGrid = addEl(findingsList, "div", "summary-grid");
    const cGood = addEl(sumGrid, "div", "sum-card good");
    addEl(cGood, "div", "sum-title", "✅ Top-Faktoren");
    sortedP.slice(0, 2).forEach(p => addEl(cGood, "div", "sum-item", `• ${p.l}: ${p.pct}% (${p.v})`));

    const cPot = addEl(sumGrid, "div", "sum-card pot");
    addEl(cPot, "div", "sum-title", "🎯 Größtes Potenzial");
    sortedP.slice(-2).reverse().forEach(p => addEl(cPot, "div", "sum-item", `• ${p.l}: ${p.pct}% → ${p.ph.title.split(':')[0]}`));

    activePhaseMarkers = phaseDefs.map(ph => ({ t: (ph.s + ph.e) / 2, focus: ph.focus }));
    renderMarkers();

    phaseDefs.forEach((ph, idx) => {
        const card = addEl(findingsList, "div", "phase-card " + (ph.focus ? "focus-card" : "good-card") + (idx === selectedPhaseIdx ? " selected-phase" : ""));
        card.setAttribute("data-pidx", idx);
        const top = addEl(card, "div", "phase-top");
        addEl(top, "span", "phase-title", ph.title);
        addEl(top, "span", "phase-time", `${ph.s.toFixed(2)}–${ph.e.toFixed(2)}s`);

        const r1 = addEl(card, "div", "cue-row");
        addEl(r1, "span", "cue-tag stark", "Stark");
        addEl(r1, "span", "", ph.stark);

        const r2 = addEl(card, "div", "cue-row");
        addEl(r2, "span", "role-tag" + (ph.role.includes("BASE") ? " bases" : ""), ph.role);
        addEl(r2, "span", "", ph.cue);

        card.addEventListener("click", () => selectPhase(idx, phaseDefs, true));
    });

    const firstFocus = phaseDefs.findIndex(p => p.focus);
    selectPhase(firstFocus >= 0 ? firstFocus : 0, phaseDefs, false);
}

function selectPhase(idx, phaseDefs, autoPlay) {
    selectedPhaseIdx = idx;
    document.querySelectorAll('.phase-card[data-pidx]').forEach(el => {
        el.classList.toggle('selected-phase', parseInt(el.getAttribute('data-pidx')) === idx);
    });
    const ph = phaseDefs[idx] || phaseDefs[0];
    const seg = getSegments()[activeModIdx] || { start: trimStart, end: trimEnd };
    if (loopMode === 'phase') jumpLoop(ph.s, ph.e, autoPlay);
    else if (loopMode === 'trick') jumpLoop(seg.start, seg.end, autoPlay);
    else { video.currentTime = ph.s; if (autoPlay) { video.play(); renderLoop(); } }
}

function jumpLoop(s, e, autoPlay) {
    loopStart = s; loopEnd = Math.max(s + 0.14, e); updateRangeUI();
    video.currentTime = loopStart; video.playbackRate = 0.25; speedIndex = 1; g('btn-speed').textContent = "0.25x";
    if (autoPlay) { video.play(); g('btn-play').textContent = "⏸ Pause"; renderLoop(); }
}

g('btn-play').addEventListener('click', async () => {
    if (!video.src) return;
    if (video.paused) {
        if (loopMode !== 'off' && loopEnd > loopStart && (video.currentTime < loopStart || video.currentTime >= loopEnd)) video.currentTime = loopStart;
        video.playbackRate = speeds[speedIndex]; await video.play(); g('btn-play').textContent = "⏸ Pause"; renderLoop();
    } else { video.pause(); g('btn-play').textContent = "⏯ Play"; }
});
g('btn-speed').addEventListener('click', e => { speedIndex = (speedIndex + 1) % speeds.length; video.playbackRate = speeds[speedIndex]; e.target.textContent = speeds[speedIndex] + "x"; });
g('btn-prev').addEventListener('click', () => { if (video.src) { video.pause(); g('btn-play').textContent = "⏯ Play"; seekV(Math.max(0, video.currentTime - 0.033)); } });
g('btn-next').addEventListener('click', () => { if (video.src) { video.pause(); g('btn-play').textContent = "⏯ Play"; seekV(Math.min(video.duration, video.currentTime + 0.033)); } });
function seekV(t) { if (!Number.isFinite(t)) return; updTime(t); if (video.seeking) desiredSeekTime = t; else { desiredSeekTime = null; try { video.currentTime = t; } catch (_) {} } }
scrubber.addEventListener('input', () => { if (!video.src) return; if (!video.paused) { video.pause(); g('btn-play').textContent = "⏯ Play"; } seekV(parseFloat(scrubber.value)); });
video.addEventListener('seeked', () => { if (isScanning) return; if (desiredSeekTime !== null) { const n = desiredSeekTime; desiredSeekTime = null; video.currentTime = n; return; } updTime(video.currentTime); renderCurrentFrame(); });

g('btn-loop-mode').addEventListener('click', e => {
    const order = ['phase', 'trick', 'off'];
    loopMode = order[(order.indexOf(loopMode) + 1) % order.length];
    e.target.textContent = loopMode === 'phase' ? "🔁 Loop: Phase" : (loopMode === 'trick' ? "🔁 Loop: Teil" : "🔁 Loop: Aus");
    e.target.classList.toggle('active-loop', loopMode !== 'off');
    const seg = getSegments()[activeModIdx] || { start: trimStart, end: trimEnd };
    if (loopMode === 'trick') { loopStart = seg.start; loopEnd = seg.end; }
    updateRangeUI();
});

function renderLoop() {
    if (!video.paused && !video.ended) {
        if (loopMode !== 'off' && loopEnd > loopStart && video.currentTime >= loopEnd) video.currentTime = loopStart;
        updTime(video.currentTime); renderCurrentFrame(); requestAnimationFrame(renderLoop);
    } else if (video.ended) g('btn-play').textContent = "⏯ Play";
}
function updTime(t) { scrubber.value = t; timeDisplay.textContent = String(Math.floor(t / 60)).padStart(2, '0') + ":" + ((t % 60).toFixed(1)).padStart(4, '0'); }

function renderCurrentFrame() {
    if (video.readyState < 2) return;
    initVideoDims();
    const k = Math.round(video.currentTime * 20);
    if (poseCache.has(k)) { drawScene(poseCache.get(k)); return; }
    if (!poseLandmarker) { ctx.drawImage(video, 0, 0, canvas.width, canvas.height); drawLines(); return; }
    if (isProcessingAI) { pendingSeekAnalyze = true; return; }
    isProcessingAI = true; aiCtx.drawImage(video, 0, 0, aiCanvas.width, aiCanvas.height);
    setTimeout(() => {
        try { const ps = poseLandmarker.detect(aiCanvas).landmarks || []; poseCache.set(k, ps); drawScene(ps); }
        catch (_) { ctx.drawImage(video, 0, 0, canvas.width, canvas.height); }
        finally { isProcessingAI = false; if (pendingSeekAnalyze) { pendingSeekAnalyze = false; renderCurrentFrame(); } }
    }, 0);
}

function drawScene(poses) {
    ctx.save(); ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const seg = getSegments()[activeModIdx] || { start: trimStart, end: trimEnd };
    if (showTrail && trackedFrames.length > 1) {
        const vis = trackedFrames.filter(f => f.t >= seg.start && f.t <= Math.min(seg.end, video.currentTime + 0.05));
        for (let i = 1; i < vis.length; i++) {
            ctx.beginPath(); ctx.moveTo(vis[i - 1].flyer.comX * canvas.width, vis[i - 1].flyer.comY * canvas.height);
            ctx.lineTo(vis[i].flyer.comX * canvas.width, vis[i].flyer.comY * canvas.height);
            ctx.strokeStyle = vis[i].flyer.inv ? "#ec4899" : "#38bdf8"; ctx.lineWidth = 3.5; ctx.lineCap = "round"; ctx.stroke();
        }
    }
    const near = trackedFrames.reduce((b, f) => !b || Math.abs(f.t - video.currentTime) < Math.abs(b.t - video.currentTime) ? f : b, null);
    if (near && Math.abs(near.t - video.currentTime) < 0.14) {
        if (showAxis) {
            const fl = near.flyer, dx = fl.sh.x - fl.ank.x, dy = fl.sh.y - fl.ank.y;
            const over = fl.inv || fl.sh.y > fl.hip.y - 0.005 || fl.tiltDeg > 82;
            ctx.beginPath();
            ctx.moveTo((fl.ank.x - dx * 0.25) * canvas.width, (fl.ank.y - dy * 0.25) * canvas.height);
            ctx.lineTo((fl.sh.x + dx * 0.35) * canvas.width, (fl.sh.y + dy * 0.35) * canvas.height);
            ctx.strokeStyle = over ? "#ef4444" : "rgba(250,204,21,0.85)";
            ctx.setLineDash([6, 4]); ctx.lineWidth = over ? 3.5 : 2.5; ctx.stroke(); ctx.setLineDash([]);
        }
        [near.flyer, ...near.bases].forEach((b, idx) => {
            const isF = idx === 0, col = isF ? (b.bend > 28 ? "#ef4444" : (b.inv ? "#ec4899" : "#38bdf8")) : "#10b981";
            ctx.beginPath();
            ctx.moveTo(b.ank.x * canvas.width, b.ank.y * canvas.height);
            ctx.lineTo(b.hip.x * canvas.width, b.hip.y * canvas.height);
            ctx.lineTo(b.sh.x * canvas.width, b.sh.y * canvas.height);
            ctx.strokeStyle = col; ctx.lineWidth = isF ? 4.5 : 3; ctx.lineCap = "round"; ctx.stroke();
        });
    } else if (poses && poses.length) {
        extractPersons(poses).forEach(b => {
            ctx.beginPath(); ctx.moveTo(b.ank.x * canvas.width, b.ank.y * canvas.height);
            ctx.lineTo(b.hip.x * canvas.width, b.hip.y * canvas.height); ctx.lineTo(b.sh.x * canvas.width, b.sh.y * canvas.height);
            ctx.strokeStyle = "#38bdf8"; ctx.lineWidth = 3.5; ctx.stroke();
        });
    }
    drawLines(); ctx.restore();
}

g('btn-axis').addEventListener('click', () => { showAxis = !showAxis; g('btn-axis').classList.toggle('active-toggle', showAxis); renderCurrentFrame(); });
g('btn-trail').addEventListener('click', () => { showTrail = !showTrail; g('btn-trail').classList.toggle('active-toggle', showTrail); renderCurrentFrame(); });
g('btn-draw').addEventListener('click', () => { isDrawingMode = !isDrawingMode; g('btn-draw').classList.toggle('active-tool', isDrawingMode); canvas.style.touchAction = isDrawingMode ? "none" : "auto"; });
g('btn-clear').addEventListener('click', () => { customLines = []; renderCurrentFrame(); });
canvas.addEventListener('pointerdown', e => { if (!video.src || !isDrawingMode) return; isDrawing = true; const r = canvas.getBoundingClientRect(); currentLine = { s: { x: ((e.clientX - r.left) / r.width) * canvas.width, y: ((e.clientY - r.top) / r.height) * canvas.height } }; currentLine.e = { ...currentLine.s }; });
canvas.addEventListener('pointermove', e => { if (!isDrawingMode || !isDrawing) return; const r = canvas.getBoundingClientRect(); currentLine.e = { x: ((e.clientX - r.left) / r.width) * canvas.width, y: ((e.clientY - r.top) / r.height) * canvas.height }; renderCurrentFrame(); });
canvas.addEventListener('pointerup', () => { if (isDrawingMode && isDrawing) { isDrawing = false; if (currentLine) customLines.push(currentLine); currentLine = null; } });
function drawLines() { ctx.strokeStyle = '#f59e0b'; ctx.lineWidth = 4; (currentLine ? [...customLines, currentLine] : customLines).forEach(l => { ctx.beginPath(); ctx.moveTo(l.s.x, l.s.y); ctx.lineTo(l.e.x, l.e.y); ctx.stroke(); }); }

renderSeqBar();
