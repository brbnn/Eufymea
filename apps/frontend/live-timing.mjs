// Opt-in local measurement. Compare eight patches, ignoring the timestamp and borders.
export function sceneShift(before, after, vertical) {
  const votes = [];
  for (const y of [26, 50]) for (const x of [25, 52, 79, 106]) {
    let best = Infinity, at = 0, same = 0;
    for (let d = -16; d <= 16; d++) {
      let error = 0;
      const offset = vertical ? d * 144 : d;
      for (let j = 0; j < 12; j += 2) for (let i = 0; i < 12; i += 2) {
        const k = (y + j) * 144 + x + i;
        error += Math.abs(before[k] - after[k + offset]);
      }
      if (!d) same = error;
      if (error < best) { best = error; at = d; }
    }
    if (at && same > 36 * 3 && best < same * 0.72) votes.push(at);
  }
  for (const sign of [-1, 1]) {
    const agreeing = votes.filter(x => Math.sign(x) === sign).sort((a,b) => a-b);
    if (agreeing.length >= 5) return agreeing[Math.floor(agreeing.length / 2)];
  }
  return 0;
}

export function measureLiveTiming() {
  const video = document.getElementById("live-video");
  const output = document.createElement("pre");
  output.id = "live-timing";
  output.style.whiteSpace = "pre-wrap";
  document.querySelector(".live-toolbar").after(output);
  const canvas = document.createElement("canvas");
  canvas.width = 144; canvas.height = 84;
  const ctx = canvas.getContext("2d", {willReadFrequently:true});
  const lines = ["Local timing probe ready."];
  const log = line => { lines.push(line); output.textContent = lines.slice(-14).join("\n"); };
  let start, previous, prior, trial;
  document.getElementById("live-start-btn").addEventListener("click", e => {
    start = e.timeStamp; previous = prior = trial = null;
  }, true);
  document.getElementById("ptz-pad").addEventListener("pointerdown", e => {
    const button = e.target.closest("[data-direction]");
    if (!button || button.disabled) return;
    trial = null;
    const dir = button.dataset.direction, vertical = dir === "up" || dir === "down";
    if (!previous || !prior || sceneShift(prior, previous, vertical)) {
      log(dir + ": no stationary baseline"); return;
    }
    trial = { start:e.timeStamp, base:previous, dir, vertical, first:0, sign:0 };
    log(dir + ": pressed");
  }, true);
  function frame(now, meta) {
    video.requestVideoFrameCallback(frame);
    const shown = meta.expectedDisplayTime;
    if (start != null) { log("Start to first frame: " + Math.round(shown - start) + " ms"); start = null; }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const pixels = ctx.getImageData(0,0,canvas.width,canvas.height).data;
    prior = previous;
    previous = new Uint8Array(pixels.length / 4);
    for (let i=0; i<previous.length; i++) previous[i] = pixels[4*i+1];
    if (!trial || shown <= trial.start) return;
    if (shown - trial.start > 20000) { log(trial.dir + ": no reliable scene shift within 20 s"); trial = null; return; }
    const shift = sceneShift(trial.base, previous, trial.vertical);
    if (shift && trial.first && Math.sign(shift) === trial.sign) {
      log(trial.dir + ": first visible shift " + Math.round(trial.first-trial.start) + " ms (confirmed next frame, shift " + shift + " px)");
      trial = null;
    } else {
      trial.first = shift ? shown : 0; trial.sign = Math.sign(shift);
    }
  }
  log("Frames are compared in memory; no footage is saved.");
  video.requestVideoFrameCallback(frame);
}
