import assert from "node:assert/strict";
import test from "node:test";
import { EufyRuntime } from "./eufy-runtime.js";
import { selectedDeleteIds } from "./recording-delete.js";
import { bus } from "./events.js";

test("community default refuses both deletion paths and leaves interrupted cleanup alone", async () => {
  const runtime = new EufyRuntime();
  const x = runtime as any;
  x.loadCache = async () => {};
  const day = "2024-01-02";
  x.cache.pending_delete = {day,record_ids:[1]};
  x.markCameraRecordsDeleted = () => assert.fail("cleanup ran without consent");
  await assert.rejects(runtime.startDeleteDay(day, "test"), /Deletion disabled/);
  await assert.rejects(runtime.startDeleteSelection(new Set([1]), "test"), /Deletion disabled/);
  await x.reconcilePendingDeletion(day, new Set());
  assert.deepEqual(x.cache.pending_delete.record_ids, [1]);
});

test("an interrupted multi-date job reconciles only its active date without replaying later dates", async () => {
  const runtime=new EufyRuntime(true), x=runtime as any, day="2026-11-28";
  x.loadCache=x.saveCache=async()=>{};
  const cleaned:number[]=[];
  x.markCameraRecordsDeleted=async(ids:number[])=>{cleaned.push(...ids);};
  x.cache.pending_delete={day,record_ids:[2],started_at:"2026-12-01T10:01:00Z",confirmation:"day-token",
    selection:{total:3,completed:1,confirmation:"selection-token",started_at:"2026-12-01T10:00:00Z",days:3,index:2,day,token:"day-token"}};
  x.restorePendingDeletion();
  assert.equal(runtime.isDeleteDayRunning(),false);
  assert.equal(runtime.getDeleteDayState().confirmation,"selection-token");
  assert.equal(runtime.getDeleteDayState().deleted,1);
  await x.reconcilePendingDeletion("2026-11-29",new Set());
  assert.deepEqual(cleaned,[]);
  await x.reconcilePendingDeletion(day,new Set());
  assert.deepEqual(cleaned,[2]);
  const s=runtime.getDeleteDayState();
  assert.deepEqual([s.phase,s.deleted,s.remaining,s.total],["partial",2,1,3]);
});

for (const stopOnSecond of [false,true]) test(`cross-date approval, aggregate progress and second-date stop=${stopOnSecond}`, async () => {
  const runtime=new EufyRuntime(true), x=runtime as any, sent:number[]=[], totals:number[]=[];
  const dates=["2026-11-27","2026-11-28","2026-11-29"];
  const onCard=new Set([1,2,3,4,5]);
  x.loadCache=x.saveCache=x.ensureConnected=async()=>{};
  x.writeDeleteDiagnostic=()=>{};
  x.markCameraRecordsDeleted=async()=>{};
  x.deleteDatabaseRecordsOnce=async ([id]:number[])=>{
    sent.push(id); if (!(stopOnSecond && id===2)) onCard.delete(id);
    return {returnCode:0, failedIds:[]};
  };
  x.checkDeleteInventory=async()=>new Set(onCard);
  for (const day of dates) x.cache.days[day]={complete:true,synced_at:"test"};
  for (const id of onCard) x.cache.recordings[id]={record_id:id,day:dates[(id-1)%3],camera_available:true,starred:id===4};
  const ids=new Set([4,3,1,2]), p=await runtime.getSelectionPreview(ids);
  assert.deepEqual(p.days.map(d=>d.count),[1,1,1]);
  assert.equal(p.starred_preserved,1);
  await assert.rejects(runtime.startDeleteSelection(new Set([1,2,5]),p.confirmation),/changed/);
  x.cache.days[dates[2]].complete=false;
  await assert.rejects(runtime.startDeleteSelection(ids,p.confirmation),/sync/i);
  assert.deepEqual(sent,[]);
  x.cache.days[dates[2]].complete=true;
  const event=(e:any)=>{if(e.event.startsWith("delete_day."))totals.push(e.payload.total);};
  bus.on("event",event);
  try {
    const accepted=await runtime.startDeleteSelection(ids,p.confirmation);
    assert.equal(accepted.confirmation,p.confirmation);
    for(let i=0;i<100 && runtime.isDeleteDayRunning();i++) await new Promise(resolve=>setImmediate(resolve));
    const s=runtime.getDeleteDayState();
    assert.equal(s.running,false); assert.equal(s.confirmation,p.confirmation);
    assert.deepEqual(sent,stopOnSecond?[1,2]:[1,2,3]);
    assert.deepEqual([s.phase,s.total,s.deleted,s.remaining],stopOnSecond?["partial",3,1,2]:["done",3,3,0]);
    assert.ok(totals.length>1 && totals.every(n=>n===3));
    assert.ok(onCard.has(4)&&onCard.has(5));
  } finally {bus.off("event",event);}
});

test("selection approval cannot widen to another day, the full day, or a protected clip", async () => {
  const day = "2026-12-01", runtime = new EufyRuntime(true), x = runtime as any;
  const sent:number[] = [];
  x.loadCache = x.saveCache = x.ensureConnected = async () => {};
  x.writeDeleteDiagnostic = () => {};
  x.checkDeleteInventory = async () => new Set([2,3]);
  x.markCameraRecordsDeleted = async () => {};
  x.deleteDatabaseRecordsOnce = async (ids:number[]) => { sent.push(...ids); return {returnCode:0,failedIds:[]}; };
  x.cache.days[day] = {complete:true,synced_at:"test"};
  for (const id of [1,2,3,4,5]) x.cache.recordings[id] = {record_id:id,day:id===5?"2026-12-02":day,
    starred:id===2,camera_available:id!==4,downloaded_path:id===4?"app-only.mp4":null};
  for (const bad of [null,undefined,[],["1"],[1,1],[-1]]) assert.throws(()=>selectedDeleteIds(bad));
  await assert.rejects(runtime.getDeleteDayPreview(day,selectedDeleteIds([1,5])),/another day/);
  const ids = selectedDeleteIds([1,2,4]), review = await runtime.getDeleteDayPreview(day,ids);
  assert.deepEqual([review.count,review.starred_preserved,review.app_only_kept],[1,1,1]);
  await assert.rejects(runtime.startDeleteDay(day,review.confirmation),/changed/);
  await assert.rejects(runtime.startDeleteDay(day,review.confirmation,undefined,selectedDeleteIds([1,3])),/changed/);
  assert.deepEqual(sent,[]);
  await runtime.startDeleteDay(day,review.confirmation,undefined,ids);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(sent,[1]);
  assert.equal(runtime.getDeleteDayState().phase,"done");
});
