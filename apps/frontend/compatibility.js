"use strict";

// Nothing supplied by the device is ever formatted, escaped or copied into a report.
function compatibilityFamily(type) {
  switch (type) {
    case 10008: case 10010: return "Indoor Cam C220";
    case 10009: return "Indoor Cam C210";
    case 104: return "Indoor Cam S350";
    case 105: return "Indoor Cam E30";
    default: return null;
  }
}

function compatibilityReport(outcome, type, includeModel) {
  const family = includeModel === true ? compatibilityFamily(type) : null;
  const prefix = "Eufymea | " + (family || "Standalone Eufy") + " | ";
  switch (outcome) {
    case "confirmed": return prefix + "microSD: ready | Index read: confirmed";
    case "ready": return prefix + "microSD: ready | Index read: unconfirmed";
    case "unknown": return prefix + "microSD: unconfirmed | Index read: not run";
    default: return null;
  }
}

if (typeof document !== "undefined" && location.protocol === "http:" &&
    ["localhost","127.0.0.1"].includes(location.hostname) && !document.body.dataset.demo) {
  const dialog = document.getElementById("compatibility");
  const field = id => document.getElementById("check-"+id);
  let pending, cameras = [], selected, outcome, text;
  const messages = new Map([
    ["credentials","Add the Eufy email, password and country in .env, restart Eufymea and try again. No camera ID is needed."],
    ["auth","Couldn’t load your Eufy account. Check the country, login and any verification requests in Eufy."],
    ["busy","The camera is busy. Finish the current operation, then try again."],
    ["expired","The camera list expired or changed. Find cameras again."],
    ["timeout","The check timed out. Check the camera’s Wi-Fi and try again."],
    ["offline","Couldn’t reach the camera. Check its power and local Wi-Fi, then try again."]
  ]);
  const post = (body,signal) => fetch("/api/compatibility",{
    method:"POST", headers:{"Content-Type":"application/json"},body:JSON.stringify(body),signal,cache:"no-store"
  });
  function screen(step, message = "") {
    for (const id of ["intro","list","result","share","find","run","stop","preview","copy","again"]) {
      field(id).hidden = !step.includes(id);
    }
    field("status").textContent = message;
    if (dialog.open) {
      field(step.includes("share") ? "heading" : message ? "status" : "find").focus();
      dialog.scrollTop = 0;
    }
  }
  function reset(message) {
    pending?.abort();
    pending = null;
    if (cameras.length) post({action:"close",choice:cameras[0].choice}).catch(()=>{});
    cameras = [];
    selected = outcome = text = null;
    field("list").replaceChildren();
    field("model").checked = false;
    for (const id of ["copied","text","label","connection","sd","index"]) field(id).textContent = "";
    screen(["intro","find"],message);
  }
  function choose(list) {
    if (!list.length) return reset("No cameras found. Check account access and try again.");
    cameras = list;
    field("run").disabled = true;
    const eligible = cameras.some(c => c.topology === "standalone");
    cameras.forEach((camera,i) => {
      const row = document.createElement("label");
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "check-choice";
      radio.autocomplete = "off";
      radio.disabled = camera.topology !== "standalone";
      radio.onchange = () => { selected = camera; field("run").disabled = false; };
      const details = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = (i+1)+". "+(camera.name || "Camera");
      const model = compatibilityFamily(camera.type) || camera.model || "Model unknown";
      const topology = camera.topology === "linked" ? "Linked station or HomeBase · not checked" :
        radio.disabled ? "Unclear storage setup · not checked" : "Standalone · microSD not checked yet";
      details.append(title,model+" · Firmware "+(camera.firmware || "unknown"),document.createElement("br"),topology);
      row.append(radio,details);
      field("list").append(row);
    });
    screen(eligible ? ["list","run","again"] : ["list","again"],eligible ?
      "Choose one camera. Names and firmware stay on this computer." : "No standalone camera could be verified.");
  }
  function results(value) {
    if (value === "blocked") return reset(messages.get("expired"));
    if (value === "offline") return reset(messages.get("offline"));
    const missing = value === "missing";
    outcome = missing ? "unknown" : value;
    if (!compatibilityReport(outcome)) return reset("No valid result. Try again.");
    const read = value === "confirmed", ready = read || value === "ready";
    field("connection").textContent = "Connected";
    field("sd").textContent = ready ? "Ready" : missing ? "Not detected" : "Unconfirmed";
    field("index").textContent = read ? "Confirmed" : ready ? "Unconfirmed" : "Not run";
    screen(["result","preview","again"],selected.name+" · "+(read ? "Recording index read successfully." :
      ready ? "Check the recording list in Eufy, then try again." :
      "Check the microSD card in the Eufy app, then try again."));
  }
  async function run(check) {
    if (pending || (check && !selected)) return;
    const controller = new AbortController();
    pending = controller;
    screen(["stop"],check ? "Checking connection, microSD and recording index… Up to 90 seconds." : "Finding cameras through Eufy…");
    try {
      const response = await post(check ? {action:"check",choice:selected.choice} : {action:"discover"},controller.signal);
      const data = await response.json();
      if (pending !== controller) return;
      if (!response.ok) return reset(messages.get(data.error) || "Check failed. Reopen the desktop app and try again.");
      if (check) {
        cameras = [];
        field("list").replaceChildren();
        results(data.outcome);
      } else choose(data.cameras);
    } catch {
      if (pending === controller) reset("Couldn’t reach Eufymea. Check the laptop service and try again.");
    } finally {
      if (pending === controller) pending = null;
    }
  }
  function preview() {
    text = compatibilityReport(outcome,selected.type,field("model").checked);
    field("text").textContent = text;
    field("copied").textContent = "";
  }
  field("preview").onclick = () => {
    const family = compatibilityFamily(selected.type);
    field("model").checked = false;
    field("option").hidden = !family;
    field("label").textContent = family ? "Include "+family+" (less anonymous)" : "";
    preview();
    screen(["share","copy","again"]);
  };
  field("model").onchange = preview;
  field("copy").onclick = async () => {
    const canonical = text;
    if (!canonical || field("text").textContent !== canonical) return preview();
    try {
      await navigator.clipboard.writeText(canonical);
      if (text === canonical) field("copied").textContent = "Copied. Nothing was posted.";
    } catch {
      if (text !== canonical) return;
      const range = document.createRange();
      range.selectNodeContents(field("text"));
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      field("copied").textContent = "Copy the selected report manually.";
    }
  };
  field("find").onclick = () => run(false);
  field("run").onclick = () => run(true);
  field("stop").onclick = () => reset("Stopped. No report was created.");
  field("again").onclick = () => reset();
  field("close").onclick = () => dialog.close();
  dialog.onclose = () => reset();
  for (const button of document.querySelectorAll("[data-check-camera]")) {
    button.hidden = false;
    button.onclick = () => { reset(); dialog.showModal(); field("find").focus(); };
  }
}
