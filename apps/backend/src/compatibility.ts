import { randomUUID } from "node:crypto";
import { Device, HTTPApi, P2PConnectionType, Station } from "eufy-security-client";
import { generateSerialnumber, generateUDID } from "eufy-security-client/build/utils.js";

type Identity = { device_type:number; station_sn:string; device_sn:string };
type Ownership = { member:{admin_user_id:string;member_user_id?:string} };
type Camera = Identity & Ownership & { device_name:string; device_model:string; main_sw_version:string };
type Hub = Ownership & { station_sn:string; device_type:number; devices:Identity[] };
const label = (value:unknown) => typeof value === "string" ? value.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,"").trim().slice(0,80) : "";

export function inventory<T extends Hub>(devices:Camera[], stations:T[]) {
  return devices.filter(d => Number.isInteger(d.device_type) && Device.isCamera(d.device_type)).map(d => {
    const id = d.device_sn;
    const matches = stations.filter(s => s.station_sn === id);
    const station = matches[0];
    const member = station?.devices?.[0];
    const standalone = typeof id === "string" && /^[a-zA-Z0-9]+$/.test(id) && d.station_sn === id &&
      devices.filter(x => x.device_sn === id || x.station_sn === id).length === 1 &&
      matches.length === 1 && station.device_type === d.device_type &&
      !!d.member?.admin_user_id && d.member.admin_user_id === station.member?.admin_user_id &&
      d.member.member_user_id === station.member.member_user_id &&
      !stations.some(s=>s !== station && s.devices?.some(x=>x.device_sn === id)) &&
      Array.isArray(station.devices) && station.devices.length === 1 &&
      member?.device_sn === id && member.station_sn === id && member.device_type === d.device_type;
    return {
      station: standalone ? station : undefined,
      view: { choice:randomUUID(), name:label(d.device_name), model:label(d.device_model),
        firmware:label(d.main_sw_version), type:d.device_type,
        topology:standalone ? "standalone" : d.station_sn && d.station_sn !== id ? "linked" : "unknown" }
    };
  });
}

export type Outcome = "confirmed"|"ready"|"unknown"|"missing"|"offline"|"cancelled"|"blocked";
export async function discover(signal:AbortSignal) {
  const env = process.env;
  if (env.NODE_TEST_CONTEXT || !env.EUFY_EMAIL || !env.EUFY_PASSWORD || !env.EUFY_COUNTRY) {
    throw new Error("credentials");
  }
  // The full client subscribes to pushes and auto-connects stations on login.
  const api = await HTTPApi.initialize(env.EUFY_COUNTRY,env.EUFY_EMAIL,env.EUFY_PASSWORD);
  signal.throwIfAborted();
  // 3.7.2 otherwise schedules a new login long after this short-lived check ends.
  Object.defineProperty(api,"scheduleRenewAuthToken",{value:()=>{}});
  api.setLanguage(env.EUFY_LANGUAGE || "en");
  api.setPhoneModel(env.EUFY_TRUSTED_DEVICE_NAME || "Eufymea");
  api.setOpenUDID(generateUDID());
  api.setSerialNumber(generateSerialnumber(12));
  await api.login();
  signal.throwIfAborted();
  if (!api.isConnected()) throw new Error("auth");
  return accountCameras(api,signal);
}

export async function accountCameras(api:HTTPApi, signal:AbortSignal) {
  const list = async (abort:AbortSignal) => {
    abort.throwIfAborted();
    const devices = await api.getDeviceList();
    abort.throwIfAborted();
    const stations = await api.getStationList();
    abort.throwIfAborted();
    return inventory(devices,stations);
  };
  const cameras = await list(signal);
  return {
    cameras:cameras.map(c=>c.view),
    async check(choice:string,abort:AbortSignal):Promise<Outcome> {
      const chosen = cameras.find(c=>c.view.choice === choice)?.station;
      if (!chosen) return "blocked";
      const refreshed = (await list(abort)).find(c=>c.station?.station_sn === chosen.station_sn)?.station;
      if (!refreshed || refreshed.device_type !== chosen.device_type ||
          refreshed.station_id !== chosen.station_id || refreshed.member?.admin_user_id !== chosen.member?.admin_user_id ||
          refreshed.member?.member_user_id !== chosen.member?.member_user_id ||
          !refreshed.member?.admin_user_id || !api.isConnected()) return "blocked";
      abort.throwIfAborted();
      const station = await Station.getInstance(api,refreshed,undefined,undefined,true);
      station.initialize();
      return probe(station,chosen.station_sn,abort);
    }
  };
}

export function probe(station:Station, target:string, signal:AbortSignal):Promise<Outcome> {
  return new Promise(resolve => {
    // Pinned SDK 3.7.2 still looks up relay addresses in ONLY_LOCAL mode.
    // Scope these overrides to the wizard's disposable station, never the runtime.
    const transport = (station as unknown as {p2pSession?:{
      cloudLookup:()=>void; cloudLookup2:()=>void; lookup:()=>void;
      close:()=>Promise<void>; socket:{close:()=>void}; lookup2Timeout?:NodeJS.Timeout;
    }}).p2pSession;
    if (transport) {
      transport.cloudLookup = transport.cloudLookup2 = () => {};
    }
    let phase:"connect"|"sd"|"index"|"done" = "connect";
    const finish = (result:Outcome) => {
      if (phase === "done") return;
      phase = "done";
      clearTimeout(timer);
      signal.removeEventListener("abort",stop);
      station.off("connect",connected);
      station.off("connection error",failed);
      station.off("close",failed);
      station.off("sd info ex",storage);
      station.off("database query latest",index);
      if (!transport) { station.close(); resolve(result); return; }
      // Station.close skips sessions still connecting and keeps UDP open for reuse.
      // Cancel pending lookup even if SDK authentication finishes after Stop.
      transport.lookup = () => {};
      clearTimeout(transport.lookup2Timeout);
      const shutdown = transport.close.bind(transport);
      transport.close = async () => {};
      station.close();
      const release = () => {
        try { transport.socket.close(); } catch { /* not bound or already closed */ }
        resolve(result);
      };
      void shutdown().then(release,release);
    };
    const stop = () => finish("cancelled");
    const failed = () => finish(phase === "index" ? "ready" : phase === "sd" ? "unknown" : "offline");
    let timer = setTimeout(failed, 20000);
    const connected = (source:Station) => {
      if (source !== station || phase !== "connect" || signal.aborted) return;
      phase = "sd";
      clearTimeout(timer);
      timer = setTimeout(failed, 15000);
      station.once("sd info ex",storage);
      try { station.getStorageInfoEx(); } catch { failed(); }
    };
    const storage = (source:Station,status:number,total:number,free:number) => {
      if (source !== station || phase !== "sd" || signal.aborted) return;
      if (status === 4) return finish("missing");
      if (status !== 0 || !Number.isSafeInteger(total) || total <= 0 ||
          !Number.isSafeInteger(free) || free < 0 || free > total) return finish("unknown");
      phase = "index";
      clearTimeout(timer);
      timer = setTimeout(failed, 48000);
      station.once("database query latest",index);
      try { query(failed); } catch { failed(); }
    };
    const index = (source:Station,code:number,rows:unknown) => {
      if (source !== station || phase !== "index" || signal.aborted) return;
      // The pinned parser returns [] for a missing payload. A zero-count row is evidence.
      const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
      finish(code === 0 && row?.device_sn === target && Number.isSafeInteger(row.event_count)
        && row.event_count >= 0 ? "confirmed" : "ready");
    };
    if (signal.aborted) return stop();
    if (!target || station.getSerial() !== target || !station.isIntegratedDevice()) return finish("blocked");
    // Station.onConnect normally scans before emitting connect. Only the explicit
    // storage callback is allowed to invoke the original method on this owned station.
    const query = station.databaseQueryLatestInfo.bind(station);
    station.databaseQueryLatestInfo = () => {};
    signal.addEventListener("abort",stop,{once:true});
    station.once("connect",connected);
    station.once("connection error",failed);
    station.once("close",failed);
    station.setConnectionType(P2PConnectionType.ONLY_LOCAL);
    try { void station.connect().catch(failed); } catch { failed(); }
  });
}
