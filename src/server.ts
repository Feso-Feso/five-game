import express from "express";
import cors from "cors";
import { createServer } from "node:http";
import { randomInt } from "node:crypto";
import { Server, Socket } from "socket.io";

type Mode = "LIGHT" | "STRONG" | "HARD" | "INFINITY";
type Settings = { mode: Mode; hiddenTarget: boolean; placement: "MANUAL" | "AUTO"; durationSeconds: number };
type Point = { x: number; y: number };
type Player = { id: string; name: string; ready: boolean; layoutSubmitted: boolean; layout: Record<string, Point>; found: number[]; errors: number; elapsedMs: number; side: "PALM" | "BACK" };
type Room = { code: string; settings: Settings; players: Map<string, Player>; phase: "LOBBY" | "COUNTDOWN" | "PLAYING" | "FINISHED"; startedAt: number | null; countdown?: ReturnType<typeof setTimeout>; timer?: ReturnType<typeof setTimeout> };

const app = express();
app.use(cors({ origin: process.env.CLIENT_ORIGIN?.split(",") ?? "*" }));
app.use(express.json({ limit: "32kb" }));
app.get("/", (_req, res) => res.json({ name: "FIVE", tagline: "Two minds. One connection.", status: "online" }));
app.get("/health", (_req, res) => res.json({ ok: true }));
const server = createServer(app);
const io = new Server(server, { cors: { origin: process.env.CLIENT_ORIGIN?.split(",") ?? "*", methods: ["GET", "POST"] } });
const rooms = new Map<string, Room>();
const socketRooms = new Map<string, string>();
const caps: Record<Mode, number | null> = { LIGHT: 30, STRONG: 50, HARD: 100, INFINITY: null };
const defaults: Settings = { mode: "LIGHT", hiddenTarget: false, placement: "MANUAL", durationSeconds: 300 };

function fail(s: Socket, message: string) { s.emit("game_error", { message }); }
function roomOf(s: Socket) { const code = socketRooms.get(s.id); return code ? rooms.get(code) : undefined; }
function makeCode() { const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; return Array.from({length:6},()=>chars[randomInt(chars.length)]).join(""); }
function parseSettings(v: unknown): Settings | null {
  if (!v || typeof v !== "object") return null;
  const x = v as Partial<Settings>;
  if (!x.mode || !(x.mode in caps)) return null;
  const durationSeconds = Number(x.durationSeconds ?? 300);
  if (!Number.isInteger(durationSeconds) || durationSeconds < 60 || durationSeconds > 3600) return null;
  return { mode:x.mode, hiddenTarget:Boolean(x.hiddenTarget), placement:x.mode === "HARD" && x.placement === "AUTO" ? "AUTO" : "MANUAL", durationSeconds };
}
function state(r: Room) {
  const ps = [...r.players.values()];
  for (const id of r.players.keys()) io.to(id).emit("room_state", {
    code:r.code, phase:r.phase, settings:r.settings,
    players:ps.map(p=>({id:p.id,name:p.name,ready:p.ready,layoutSubmitted:p.layoutSubmitted,isYou:p.id===id})),
    canStart:ps.length===2 && ps.every(p=>p.ready && p.layoutSubmitted)
  });
}
function clean(r: Room) {
  if (r.countdown) clearTimeout(r.countdown);
  if (r.timer) clearTimeout(r.timer);
  for (const id of r.players.keys()) socketRooms.delete(id);
  rooms.delete(r.code);
}
function target(p: Player, r: Room) { return caps[r.settings.mode] === null ? p.found.length % 100 + 1 : p.found.length + 1; }
function finish(r: Room, reason: string) {
  if (r.phase === "FINISHED") return;
  r.phase = "FINISHED"; if (r.timer) clearTimeout(r.timer);
  const results = [...r.players.values()].map(p=>({id:p.id,name:p.name,found:p.found.length,errors:p.errors,elapsedMs:p.elapsedMs,cycles:Math.floor(p.found.length/100)}));
  results.sort((a,b)=>r.settings.mode==="INFINITY" ? b.found-a.found || a.elapsedMs-b.elapsedMs : a.elapsedMs-b.elapsedMs);
  io.to(r.code).emit("match_finished",{reason,results,winnerId:results[0]?.id ?? null});
  state(r);
}
function start(r: Room) {
  const ps=[...r.players.values()];
  if(r.phase!=="LOBBY" || ps.length!==2 || !ps.every(p=>p.ready&&p.layoutSubmitted)) return;
  r.phase="COUNTDOWN"; state(r); io.to(r.code).emit("countdown",{seconds:3});
  r.countdown=setTimeout(()=>{
    r.phase="PLAYING"; r.startedAt=Date.now();
    io.to(r.code).emit("match_started",{startedAt:r.startedAt,endsAt:r.settings.mode==="INFINITY"?r.startedAt+r.settings.durationSeconds*1000:null,target:r.settings.hiddenTarget?null:1});
    if(r.settings.mode==="INFINITY") r.timer=setTimeout(()=>finish(r,"TIME_LIMIT"),r.settings.durationSeconds*1000);
  },3000);
}
function layoutValid(v: unknown, n: number): v is Record<string,Point> {
  if(!v || typeof v!=="object" || Array.isArray(v)) return false;
  const es=Object.entries(v as Record<string,unknown>);
  return es.length===n && es.every(([k,val])=>{
    const i=Number(k), p=val as Point;
    return Number.isInteger(i)&&i>=1&&i<=n&&p&&Number.isFinite(p.x)&&Number.isFinite(p.y)&&p.x>=0&&p.x<=1&&p.y>=0&&p.y<=1;
  });
}
io.on("connection",s=>{
  s.emit("connected",{id:s.id});
  s.on("create_room",(v:{name?:string;settings?:unknown}={})=>{
    if(rooms.size>=5000) return fail(s,"Слишком много активных комнат.");
    const settings=parseSettings(v.settings??defaults); if(!settings) return fail(s,"Некорректные настройки.");
    let code=makeCode(); while(rooms.has(code)) code=makeCode();
    const p:Player={id:s.id,name:String(v.name||"Игрок 1").slice(0,20),ready:false,layoutSubmitted:false,layout:{},found:[],errors:0,elapsedMs:0,side:"PALM"};
    const r:Room={code,settings,players:new Map([[s.id,p]]),phase:"LOBBY",startedAt:null};
    rooms.set(code,r); socketRooms.set(s.id,code); s.join(code); s.emit("room_created",{code}); state(r);
  });
  s.on("join_room",(v:{code?:string;name?:string}={})=>{
    const code=String(v.code||"").trim().toUpperCase(), r=rooms.get(code);
    if(!r) return fail(s,"Комната не найдена.");
    if(r.players.size!==1||r.phase!=="LOBBY") return fail(s,"Комната уже заполнена или матч начался.");
    const p:Player={id:s.id,name:String(v.name||"Игрок 2").slice(0,20),ready:false,layoutSubmitted:false,layout:{},found:[],errors:0,elapsedMs:0,side:"PALM"};
    r.players.set(s.id,p); socketRooms.set(s.id,code); s.join(code); s.emit("room_joined",{code}); state(r);
  });
  s.on("update_settings",(v:{settings?:unknown}={})=>{
    const r=roomOf(s); if(!r||r.phase!=="LOBBY") return fail(s,"Сейчас настройки менять нельзя.");
    if([...r.players.keys()][0]!==s.id) return fail(s,"Настройки меняет создатель комнаты.");
    const settings=parseSettings(v.settings); if(!settings) return fail(s,"Некорректные настройки.");
    r.settings=settings; for(const p of r.players.values()){p.ready=false;p.layoutSubmitted=false;p.layout={};}
    io.to(r.code).emit("settings_updated",{settings}); state(r);
  });
  s.on("submit_layout",(v:{layout?:unknown}={})=>{
    const r=roomOf(s); if(!r||r.phase!=="LOBBY") return fail(s,"Расстановка закрыта.");
    const p=r.players.get(s.id); if(!p) return;
    const n=caps[r.settings.mode]??100;
    if(!layoutValid(v.layout,n)) return fail(s,`Нужны координаты всех чисел от 1 до ${n}.`);
    p.layout=v.layout;p.layoutSubmitted=true;p.ready=false;state(r);
  });
  s.on("ready",()=>{
    const r=roomOf(s); if(!r||r.phase!=="LOBBY") return fail(s,"Сейчас нельзя подтвердить готовность.");
    const p=r.players.get(s.id); if(!p) return;
    if(!p.layoutSubmitted) return fail(s,"Сначала сохраните расстановку.");
    p.ready=true;state(r);start(r);
  });
  s.on("search_number",(v:{number?:number}={})=>{
    const r=roomOf(s); if(!r||r.phase!=="PLAYING") return;
    const p=r.players.get(s.id); if(!p) return;
    const expected=target(p,r);
    if(v.number!==expected){p.errors++;s.emit("wrong_number",{expected:r.settings.hiddenTarget?null:expected});return;}
    p.found.push(expected);p.elapsedMs=Date.now()-(r.startedAt??Date.now());
    s.emit("number_found",{number:expected,nextTarget:r.settings.hiddenTarget?null:target(p,r),found:p.found.length});
    const cap=caps[r.settings.mode];
    if(cap!==null&&p.found.length>=cap) finish(r,"COMPLETED");
    else s.emit("progress",{found:p.found.length,nextTarget:r.settings.hiddenTarget?null:target(p,r)});
  });
  s.on("toggle_side",()=>{
    const r=roomOf(s),p=r?.players.get(s.id);if(!r||!p||r.phase!=="PLAYING")return;
    p.side=p.side==="PALM"?"BACK":"PALM";s.emit("side_changed",{side:p.side});
  });
  s.on("leave_room",()=>{
    const r=roomOf(s);if(!r)return;
    r.players.delete(s.id);socketRooms.delete(s.id);s.leave(r.code);io.to(r.code).emit("opponent_left");
    if(r.players.size===0)clean(r);else state(r);
  });
  s.on("disconnect",()=>{
    const r=roomOf(s);if(!r)return;
    r.players.delete(s.id);socketRooms.delete(s.id);io.to(r.code).emit("opponent_left");
    if(r.players.size===0)clean(r);else state(r);
  });
});
const port=Number(process.env.PORT||10000);
server.listen(port,"0.0.0.0",()=>console.log(`FIVE server listening on ${port}`));
