import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const script = new URL("../../frontend/compatibility.js", import.meta.url);
test("compatibility reports are a closed vocabulary, even for hostile inputs", () => {
  assert.ok(existsSync(script), "missing compatibility report builder");
  const report = vm.runInNewContext(readFileSync(script, "utf8") + "\ncompatibilityReport");
  const junk = ["<svg onload=alert(1)>", "a@example.invalid\nsecret", "10.1.2.3", "10008", "__proto__",
    "T000private\u202e", "/home/example/.env", "constructor", null, undefined, {}, ["ready"], new Error("private")];
  const families = new Map([[10008,"Indoor Cam C220"],[10010,"Indoor Cam C220"],[10009,"Indoor Cam C210"],
    [104,"Indoor Cam S350"],[105,"Indoor Cam E30"]]);
  const outcomes = new Map([
    ["confirmed","microSD: ready | Index read: confirmed"],
    ["ready","microSD: ready | Index read: unconfirmed"],
    ["unknown","microSD: unconfirmed | Index read: not run"]
  ]);
  const defaults = new Set();
  for (const [status, suffix] of outcomes) {
    for (const type of [...junk, ...families.keys(), -1, 10011]) {
      const expected = "Eufymea | Standalone Eufy | " + suffix;
      for (const consent of [false, ...junk, 1]) {
        const value = report(status, type, consent);
        assert.equal(value, expected);
        defaults.add(value);
      }
      const family = families.get(type as number);
      assert.equal(report(status,type,true), family ? "Eufymea | " + family + " | " + suffix : expected);
    }
  }
  assert.equal(defaults.size, 3);
  for (const status of [...junk, "cancelled", "timeout", "blocked", "offline"]) {
    assert.equal(report(status,10008,true),null);
  }
});

import { EventEmitter, once } from "node:events";
import { CommandType, Station, type HTTPApi } from "eufy-security-client";
import { inventory, probe, accountCameras } from "./compatibility.js";

const device = {device_type:10008,device_sn:"private01",station_sn:"private01",device_name:"Home",main_sw_version:"1.2",device_model:"model",member:{admin_user_id:"one"}};
const hub = {...device, devices:[device]};
test("only unambiguous single-camera stations can be probed; private IDs stay internal", () => {
  const valid = inventory([device],[hub]);
  assert.equal(valid[0].view.topology,"standalone");
  assert.ok(!JSON.stringify(valid[0].view).includes("private01"));
  assert.equal(inventory([{...device,device_type:0}],[hub]).length,0);
  for (const entry of [
    inventory([device,device],[hub]),inventory([device],[hub,hub]),inventory([device],[]),
    inventory([device],[{...hub,devices:[device,device]}]),
    inventory([device],[{...hub,member:{admin_user_id:"different"}}]),
    inventory([device],[hub,{...hub,station_sn:"other"}]),
    inventory([{...device,station_sn:"base"}],[hub]),
    inventory([device],[{...hub,device_type:0}]),
    inventory([device],[{...hub,devices:[{...device,device_sn:"other"}]}])
  ]) assert.equal(entry[0].station, undefined);
});

const row = {device_sn:device.device_sn,event_count:0};
function fixture(status:number, rows:unknown, code=0) {
  const calls:string[] = [];
  const station = Object.assign(new EventEmitter(),{
    getSerial:()=>device.device_sn, isIntegratedDevice:()=>true,
    setConnectionType:(route:number)=>calls.push("route:"+route),
    connect: async () => { calls.push("connect"); station.databaseQueryLatestInfo(); station.emit("connect",station); },
    getStorageInfoEx:()=>{ calls.push("sd"); if(status!==-9) station.emit("sd info ex",station,status,100,10); },
    databaseQueryLatestInfo:()=>{calls.push("index");station.emit("database query latest",station,code,rows);},
    close:()=>{ calls.push("close"); }
  });
  return {calls,station:station as unknown as Station};
}
test("a fresh normal card permits one explicit index request; only a target reply confirms", async () => {
  for (const [status, rows,code,want] of [
    [0,[row],0,"confirmed"],[0,[{...row,event_count:456}],0,"confirmed"],
    [0,[],0,"ready"], [0,[{...row,device_sn:"other"}],0,"ready"], [0,[row],1,"ready"],
    [0,[{...row,event_count:"0"}],0,"ready"], [0,[row,row],0,"ready"],
    [4,[],0,"missing"],[6,[],0,"unknown"],[-1,[],0,"unknown"]
  ] as const) {
    const {station,calls} = fixture(status,rows,code);
    assert.equal(await probe(station,device.device_sn,new AbortController().signal),want);
    assert.deepEqual(calls,["route:1","connect","sd",...(status===0 ? ["index"] : []),"close"]);
  }
});
test("late SD events cannot query after Stop", async () => {
  const {station,calls} = fixture(-9,[]);
  const controller = new AbortController();
  const result = probe(station,device.device_sn,controller.signal);
  controller.abort();
  station.emit("sd info ex",station,0,100,10);
  assert.equal(await result,"cancelled");
  assert.deepEqual(calls,["route:1","connect","sd","close"]);
});

test("timeout closes an unfinished station and removes late listeners", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const {station,calls} = fixture(-9,[]);
  const task = probe(station,device.device_sn,new AbortController().signal);
  t.mock.timers.tick(15001);
  assert.equal(await task,"unknown");
  assert.equal(station.listenerCount("sd info ex"),0);
  assert.deepEqual(calls,["route:1","connect","sd","close"]);
});

test("desktop wizard is isolated from shared phone routes and conflicting work", async t => {
  const { compatibilityRoutes } = await import("./compatibility-routes.js");
  const { default:express } = await import("express");
  const desktop = express(), shared = express();
  const gate = compatibilityRoutes(()=>true);
  desktop.use("/api/compatibility", gate.router);
  shared.use(gate.guard);
  for (const [app,expected] of [[desktop,409],[shared,404]] as const) {
    const server = app.listen(0,"127.0.0.1");
    t.after(()=>{server.close();server.closeAllConnections();});
    await once(server,"listening");
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const origin = "http://127.0.0.1:"+addr.port;
    const r = await fetch(origin+"/api/compatibility",{method:"POST",headers:{origin,"content-type":"application/json"},body:'{"action":"discover"}'});
    assert.equal(r.status,expected);
  }
});

test("a stale choice or a changed account cannot start a camera connection", async () => {
  let owner = "one";
  const api = {
    getDeviceList:async()=>[device],
    getStationList:async()=>[{...hub,member:{admin_user_id:owner}}],
    isConnected:()=>true
  } as unknown as HTTPApi;
  const signal = new AbortController().signal;
  const list = await accountCameras(api,signal);
  assert.equal(await list.check("fake",signal),"blocked");
  owner = "two";
  assert.equal(await list.check(list.cameras[0].choice,signal),"blocked");
});

test("wizard requests never enter normal SDK recording diagnostics", async () => {
  const { EufyRuntime } = await import("./eufy-runtime.js");
  const runtime = new EufyRuntime(false,()=>true);
  const calls:string[] = [];
  const internal = runtime as unknown as {
    writeSyncDiagnostic:(message:string)=>void;
    createProtocolLogger:()=>{debug:(message:string,data:object)=>void};
  };
  internal.writeSyncDiagnostic = message=>calls.push(message);
  internal.createProtocolLogger().debug("Handle DATA CONTROL - CMD_DATABASE :",{
    payload:JSON.stringify({cmd:10013,data:[]})
  });
  assert.deepEqual(calls,[]);
});

test("discovery is single-use, rejects extraneous data and never forwards SDK errors", async t => {
  const { compatibilityRoutes } = await import("./compatibility-routes.js");
  const { default:express } = await import("express");
  let called = 0;
  const gate = compatibilityRoutes(()=>false,async ()=>{
    if (called++) throw new Error("private@example.invalid");
    const cameras = inventory([device],[hub]).map(c=>c.view);
    return {cameras,check:async()=>"confirmed" as const};
  });
  const app = express();
  app.use("/api/compatibility",gate.router);
  const server = app.listen(0,"127.0.0.1");
  t.after(()=>{server.close();server.closeAllConnections();});
  await once(server,"listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = "http://127.0.0.1:"+addr.port;
  const post = async (data:object) => (await fetch(origin+"/api/compatibility",{method:"POST",
    headers:{origin,"content-type":"application/json"},body:JSON.stringify(data)})).json();
  const found = await post({action:"discover"});
  const choice = found.cameras[0].choice;
  assert.deepEqual(await post({action:"check",choice,command:"unexpected"}),{error:"invalid"});
  assert.deepEqual(await post({action:"check",choice}),{outcome:"confirmed"});
  assert.deepEqual(await post({action:"check",choice}),{error:"expired"});
  assert.deepEqual(await post({action:"discover"}),{error:"auth"});
});

test("desktop has two explicit wizard entries, a native dialog and no form submission", () => {
  const html = readFileSync(new URL("../../frontend/index.html",import.meta.url),"utf8");
  assert.equal(html.match(/data-check-camera/g)?.length,2);
  const dialog = html.match(/<dialog id="compatibility"[\s\S]*?<\/dialog>/)?.[0];
  assert.ok(dialog);
  assert.doesNotMatch(dialog,/<form|<a |<input type="text"/);
  assert.match(html,/src="\/compatibility.js"/);
});

test("Stop during connection closes the owned socket and suppresses late SDK lookup", async () => {
  const {station,calls} = fixture(-9,[]);
  const transport = {
    socket:{close:()=>calls.push("socket closed")},
    isConnected:()=>false, close:async()=>{calls.push("cancel connect");},
    lookup:()=>calls.push("late lookup"), cloudLookup:()=>calls.push("relay"),
    cloudLookup2:()=>calls.push("relay2")
  };
  Object.assign(station,{p2pSession:transport,connect:async()=>{
    transport.cloudLookup();
    transport.cloudLookup2();
  }});
  const controller = new AbortController();
  const task = probe(station,device.device_sn,controller.signal);
  controller.abort();
  assert.equal(await task,"cancelled");
  transport.lookup();
  assert.deepEqual(calls,["route:1","close","cancel connect","socket closed"]);
});

test("pinned C220 station callback issues SD info before its only index read", async () => {
  // Keep the installed SDK methods, but never construct a network client or socket.
  const station = Object.create(Station.prototype);
  const calls:number[] = [];
  station.rawStation = {...hub,member:{admin_user_id:"synthetic"}};
  station.p2pSession = {
    socket:{close(){}}, close:async()=>{}, isConnected:()=>false, isConnecting:()=>false,
    setConnectionType:(route:number)=>calls.push(route),
    connect:async()=>station.onConnect({host:"127.0.0.1",port:1}),
    sendCommandWithIntString:({commandType}:{commandType:number})=>{
      calls.push(commandType);
      station.onSdInfoEx(0,100,10);
    },
    sendCommandWithStringPayload:({value}:{value:string})=>{
      calls.push(JSON.parse(value).payload.cmd);
      station.onDatabaseQueryLatest(0,[row]);
    }
  };
  assert.equal(await probe(station,device.device_sn,new AbortController().signal),"confirmed");
  assert.deepEqual(calls,[1,CommandType.CMD_SDINFO_EX,CommandType.CMD_DATABASE_QUERY_LATEST_INFO]);
});
