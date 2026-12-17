// Mic test page (/test-micro.html): one button. Records the raw microphone twice (no sound, then a
// click in the headphones), each time 3 s of silence then 8 s of singing, analyses each recording and
// sends the WAV (32-bit float) and the report to PopRecord (/api/mictest), filed under the singer.
// Kept as a separate file: the site's CSP blocks inline scripts.
"use strict";
const $ = (id) => document.getElementById(id);
const SILENCE_S = 3;
const SING_S = 8;
const STEPS = [
  { id: "1", title: "Essai 1 sur 2", click: false },
  { id: "2", title: "Essai 2 sur 2 : avec un clic dans le casque", click: true },
];
let ctx = null;
let node = null;
let stream = null;
let chunks = [];
let empties = [];
let info = {};
const run = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const reports = [];

const say = (t, sub = "") => {
  $("say").textContent = t;
  $("sub").textContent = sub;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const db = (v) => Math.round(20 * Math.log10(v + 1e-12) * 10) / 10;

function showError(msg) {
  $("err").textContent = msg;
  say("");
  $("meter").style.display = "none";
  $("go").disabled = false;
  $("go").textContent = "Recommencer";
}

async function checkLogin() {
  try {
    const r = await fetch("/api/me", { credentials: "same-origin" });
    const me = r.ok ? await r.json() : null;
    if (!me || !me.singer) {
      $("go").disabled = true;
      $("err").innerHTML =
        'Ouvre d\'abord <a href="/">PopRecord</a> et choisis ton nom, puis reviens sur cette page.';
      return false;
    }
    $("sub").textContent = `Connecté(e) : ${me.singer.name}`;
    return true;
  } catch {
    return true; // offline check failed: let the upload say it
  }
}

function micPrefs() {
  try {
    return JSON.parse(localStorage.getItem("poprecord.prefs.v1") || "{}").micId || "";
  } catch {
    return "";
  }
}

async function openMic() {
  // Same mic as in PopRecord, with no processing asked of the browser.
  const audio = {
    echoCancellation: { exact: false },
    noiseSuppression: { exact: false },
    autoGainControl: { exact: false },
    voiceIsolation: false,
    channelCount: 1,
  };
  const id = micPrefs();
  if (id) audio.deviceId = { exact: id };
  let asked = "exact";
  const tries = [
    () => audio,
    () => ({ ...audio, echoCancellation: false, noiseSuppression: false, autoGainControl: false }),
    () => {
      const a = {
        ...audio,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      };
      delete a.deviceId;
      return a;
    },
  ];
  let last = null;
  for (let i = 0; i < tries.length; i++) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: tries[i]() });
      asked = [
        "exact",
        "false (exact refusé)",
        "false, micro par défaut (micro PopRecord introuvable)",
      ][i];
      last = null;
      break;
    } catch (x) {
      last = x;
      if (x.name !== "OverconstrainedError" && x.name !== "NotFoundError") break;
    }
  }
  if (last) throw last;
  const tr = stream.getAudioTracks()[0];
  const st = tr.getSettings();
  let src;
  try {
    src = ctx.createMediaStreamSource(stream);
  } catch (x) {
    // Older Firefox: a context at another rate than the mic cannot take it; rebuild one at the
    // mic's rate (Firefox does not report it: try the usual ones).
    for (const rate of [st.sampleRate, 48000, 44100].filter((r) => r && r !== ctx.sampleRate)) {
      try {
        await ctx.close();
        ctx = new AudioContext({ sampleRate: rate });
        await Promise.race([ctx.resume(), sleep(2000)]);
        src = ctx.createMediaStreamSource(stream);
        break;
      } catch {
        /* next rate */
      }
    }
    if (!src) throw x;
  }
  await ctx.audioWorklet.addModule("/test-micro-worklet.js");
  node = new AudioWorkletNode(ctx, "raw-rec", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: "explicit",
  });
  const mute = ctx.createGain();
  mute.gain.value = 0;
  src.connect(node).connect(mute).connect(ctx.destination);
  node.port.onmessage = (e) => {
    const m = e.data;
    if (m.type === "data") chunks.push(m);
    else if (m.type === "empty") empties.push(m.frame);
    else if (m.type === "level")
      $("meter").firstElementChild.style.width =
        Math.max(0, Math.min(100, ((db(m.peak) + 60) / 60) * 100)) + "%";
  };
  let caps = {};
  try {
    caps = tr.getCapabilities ? tr.getCapabilities() : {};
  } catch {
    /* not offered */
  }
  info = {
    ua: navigator.userAgent,
    mic: tr.label,
    demande: asked,
    contexte_Hz: ctx.sampleRate,
    settings: st,
    capabilities: caps,
    constraints: tr.getConstraints(),
  };
}

function startClick() {
  let next = ctx.currentTime + 0.1;
  const t = setInterval(() => {
    while (next < ctx.currentTime + 0.3) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = 1500;
      g.gain.setValueAtTime(0.3, next);
      g.gain.exponentialRampToValueAtTime(0.001, next + 0.05);
      o.connect(g).connect(ctx.destination);
      o.start(next);
      o.stop(next + 0.06);
      next += 0.6; // 100 BPM
    }
  }, 100);
  return () => clearInterval(t);
}

async function countdown(text, sub, s) {
  for (let k = s; k > 0; k--) {
    say(`${text} ${k}`, sub);
    await sleep(1000);
  }
}

async function record(step) {
  chunks = [];
  empties = [];
  const stopClick = step.click ? startClick() : null;
  node.port.postMessage("start");
  await countdown("Silence…", `${step.title}. Ne fais aucun bruit.`, SILENCE_S);
  await countdown(
    "Chante !",
    `${step.title}. N'importe quelle phrase, à ton volume habituel.`,
    SING_S,
  );
  node.port.postMessage("stop");
  stopClick?.();
  await sleep(200);
  return analyse(step);
}

function analyse(step) {
  const rate = ctx.sampleRate;
  let jumps = 0;
  let missing = 0;
  for (let i = 1; i < chunks.length; i++) {
    const exp = chunks[i - 1].frame + chunks[i - 1].data.length;
    if (chunks[i].frame !== exp) {
      jumps++;
      missing += chunks[i].frame - exp;
    }
  }
  const n = chunks.reduce((s, c) => s + c.data.length, 0);
  const x = new Float32Array(n);
  let o = 0;
  for (const c of chunks) {
    x.set(c.data, o);
    o += c.data.length;
  }
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  const w = Math.round(rate * 0.05);
  const rms = [];
  for (let i = Math.round(rate * 0.3); i + w <= n; i += w) {
    let s = 0;
    for (let k = i; k < i + w; k++) s += x[k] * x[k];
    rms.push(Math.sqrt(s / w));
  }
  const sorted = [...rms].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.05)] || 0;
  let runLen = 0;
  let quietMs = 0;
  let cuts = 0;
  let zeros = 0;
  for (let i = Math.round(rate * 0.3); i < n; i++) {
    if (x[i] === 0) zeros++;
    if (Math.abs(x[i]) < 1e-6) runLen++;
    else {
      if (runLen >= 8) {
        quietMs += (runLen / rate) * 1000;
        if (runLen < rate * 0.02) cuts++;
      }
      runLen = 0;
    }
  }
  const res = {
    essai: step.id,
    clic_au_casque: step.click,
    duree_s: Math.round((n / rate) * 100) / 100,
    crete_dBFS: db(peak),
    souffle_micro_dBFS: db(floor),
    quasi_silence_ms: Math.round(quietMs),
    micro_coupures: cuts,
    echantillons_a_zero: zeros,
    blocs_manquants_navigateur: jumps,
    echantillons_manquants: missing,
    blocs_vides: empties.length,
    anomalie: quietMs >= 50 || cuts >= 3 || jumps > 0 || empties.length > 0 || floor < 1e-6,
  };
  return { res, wav: wavFloat(x, rate) };
}

function wavFloat(x, rate) {
  const b = new ArrayBuffer(44 + x.length * 4);
  const v = new DataView(b);
  const s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, "RIFF");
  v.setUint32(4, 36 + x.length * 4, true);
  s(8, "WAVE");
  s(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 3, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 4, true);
  v.setUint16(32, 4, true);
  v.setUint16(34, 32, true);
  s(36, "data");
  v.setUint32(40, x.length * 4, true);
  new Float32Array(b, 44).set(x);
  return new Blob([b], { type: "audio/wav" });
}

async function upload(step, kind, body) {
  const q = new URLSearchParams({ step: step.id, kind, run });
  const r = await fetch(`/api/mictest?${q}`, { method: "POST", body, credentials: "same-origin" });
  if (!r.ok) {
    let e = `HTTP ${r.status}`;
    try {
      e = (await r.json()).error || e;
    } catch {
      /* not JSON */
    }
    throw new Error(e);
  }
}

$("go").addEventListener("click", async () => {
  $("err").textContent = "";
  $("go").disabled = true;
  $("go").textContent = "Test en cours…";
  reports.length = 0;
  try {
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("Ce navigateur ne donne pas accès au micro.");
    // Create and resume the audio context inside the click (Safari keeps it suspended otherwise).
    if (!ctx || ctx.state === "closed") ctx = new AudioContext();
    const resumed = ctx.resume();
    say("Autorise le micro…", "Une fenêtre du navigateur te le demande.");
    stream?.getTracks().forEach((t) => t.stop());
    await openMic();
    // A context that will not start (sound blocked by the browser) records nothing: say so.
    await Promise.race([resumed, sleep(3000)]);
    if (ctx.state !== "running") await Promise.race([ctx.resume(), sleep(2000)]);
    if (ctx.state !== "running")
      throw new Error(
        "le navigateur bloque le son de cette page. Autorise le son (icône à gauche de l'adresse) puis recommence.",
      );
    $("meter").style.display = "block";
    for (const step of STEPS) {
      if (step.click) {
        say(
          "Mets ton casque",
          "Tu vas entendre un clic. Chante en même temps, comme sur une chanson.",
        );
        await sleep(4000);
      }
      const { res, wav } = await record(step);
      reports.push(res);
      say("Envoi…", step.title);
      const rep = JSON.stringify({ ...info, resultat: res }, null, 1);
      $("report").textContent = JSON.stringify({ ...info, resultats: reports }, null, 1);
      await upload(step, "wav", wav);
      await upload(step, "json", new Blob([rep], { type: "application/json" }));
    }
    stream.getTracks().forEach((t) => t.stop());
    $("meter").style.display = "none";
    say("Merci, c'est envoyé ✓", "Tu peux fermer cette page.");
    $("say").className = "ok";
    $("go").textContent = "Refaire le test";
    $("go").disabled = false;
  } catch (x) {
    stream?.getTracks().forEach((t) => t.stop());
    const name = x && x.name;
    if (name === "NotAllowedError")
      showError(
        "Le micro a été refusé. Autorise-le (icône à gauche de l'adresse) puis recommence.",
      );
    else if (name === "NotFoundError") showError("Aucun micro trouvé. Branche-le puis recommence.");
    else if (name === "NotReadableError")
      showError(
        "Le micro est déjà utilisé par un autre logiciel ou onglet. Ferme-le puis recommence.",
      );
    else showError(`Problème : ${(x && x.message) || x}`);
  }
});

checkLogin();
