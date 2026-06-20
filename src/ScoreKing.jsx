import { useState, useEffect, useRef, useCallback } from "react";
import { supabase } from "./supabaseClient.js";

/* ─── CONSTANTS ─── */
const GAME_ROW_ID     = "main";   // single shared game; change this (or make it dynamic) to support multiple rooms
const PROFILES_ROW_ID = "main";
const POLL_MS = 3000; // fallback poll interval; realtime push handles most updates instantly

const DEFAULT_PROFILES = [
  { id:"admin", name:"Admin",    avatar:"👑", role:"admin",  pin:"0000" },
  { id:"p1",    name:"Player 1", avatar:"🎮", role:"viewer", pin:"1111" },
  { id:"p2",    name:"Player 2", avatar:"🃏", role:"viewer", pin:"2222" },
];

const DEFAULT_GAME = {
  numPlayers: 4,
  maxScore: 200,
  round: 1,
  players: Array.from({length:4},(_,i)=>({name:`Player ${i+1}`,total:0,lastAdded:0,eliminated:false})),
  history: [],
  updatedAt: 0,
};

const PLAYER_COLORS = [
  "#a48cff","#22c97a","#ff5c5c","#f5c842",
  "#60b4fa","#ff8c42","#c064fa","#2ddcc8",
  "#f064a0","#64c850","#fab450","#50a0f0",
];

const EMOJIS = ["🎮","🃏","🎲","🏆","🎯","🦁","🐯","🦊","🐺","🦅",
                "🔥","⚡","🌟","💎","🚀","😎","🤴","👸","🧙","🧝"];

/* ─── SUPABASE STORAGE HELPERS ───
   Both tables share the shape: { id text primary key, data jsonb, updated_at timestamptz }
   "table" is "games" or "profiles"; rowId is GAME_ROW_ID or PROFILES_ROW_ID. */
async function dbGet(table, rowId) {
  try {
    const { data, error } = await supabase.from(table).select("data").eq("id", rowId).maybeSingle();
    if (error) { console.error(error); return null; }
    return data ? data.data : null;
  } catch (e) { console.error(e); return null; }
}
async function dbSet(table, rowId, val) {
  try {
    const { error } = await supabase.from(table).upsert({ id: rowId, data: val, updated_at: new Date().toISOString() });
    if (error) console.error(error);
  } catch (e) { console.error(e); }
}

/* ─── HELPERS ─── */
function esc(s){ return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;"); }

function buildGameCSV(game) {
  const lines = [];
  lines.push("ScoreKing Export");
  lines.push(`Round,${game.round}`);
  lines.push(`Max Score,${game.maxScore}`);
  lines.push("");
  lines.push("Player,Total,Status");
  game.players.forEach(p => {
    lines.push(`${p.name},${p.total},${p.eliminated ? "OUT" : "ACTIVE"}`);
  });
  lines.push("");
  lines.push("Round,Player,Added,Total,Status");
  game.history.forEach(h => {
    lines.push(`${h.round},${h.player},${h.added},${h.total},${h.status}`);
  });
  return lines.join("\n");
}

function downloadCSV(csv) {
  try {
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const ts = new Date();
    a.href = url;
    a.download = `ScoreKing_${ts.getDate()}-${ts.getMonth()+1}-${ts.getFullYear()}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 1000);
    return true;
  } catch {
    return false;
  }
}

/* ════════════════════════════════════════ */
export default function ScoreKing() {
  /* ── auth state ── */
  const [profiles, setProfiles]   = useState(null);  // null = loading
  const [currentUser, setCurrentUser] = useState(null);
  const [view, setView]           = useState("profile"); // profile | pin | app
  const [selId, setSelId]         = useState(null);
  const [pinBuf, setPinBuf]       = useState("");
  const [pinErr, setPinErr]       = useState(false);

  /* ── game state ── */
  const [game, setGame]           = useState(null);
  const [roundInputs, setRoundInputs] = useState({});
  const [syncing, setSyncing]     = useState(false);
  const [lastSync, setLastSync]   = useState(null);
  const [showHistory, setShowHistory] = useState(false);
  const [tableView, setTableView] = useState(false);
  const [winnerName, setWinnerName] = useState(null);
  const [toast, setToast]         = useState("");
  const [csvText, setCsvText]     = useState(null); // fallback popup if download blocked
  const [confirmDlg, setConfirmDlg] = useState(null); // {msg, onYes}
  const toastTimer                = useRef(null);
  const askConfirm = (msg, onYes) => setConfirmDlg({ msg, onYes });

  /* ── admin state ── */
  const [adminOpen, setAdminOpen] = useState(false);
  const [newName, setNewName]     = useState("");
  const [newPin, setNewPin]       = useState("");
  const [newRole, setNewRole]     = useState("viewer");
  const [newAvatar, setNewAvatar] = useState("🎮");
  const [editPinId, setEditPinId] = useState(null);
  const [editPinVal, setEditPinVal] = useState("");
  const [editNameId, setEditNameId] = useState(null);
  const [editNameVal, setEditNameVal] = useState("");

  /* ── setup state ── */
  const [setupPlayers, setSetupPlayers] = useState(4);
  const [setupMax, setSetupMax]         = useState(200);

  const pollRef = useRef(null);
  const channelRef = useRef(null);

  /* ── boot: load profiles ── */
  useEffect(() => {
    (async () => {
      let p = await dbGet("profiles", PROFILES_ROW_ID);
      if (!p || !p.length) { p = DEFAULT_PROFILES; await dbSet("profiles", PROFILES_ROW_ID, p); }
      if (!p.find(x => x.role === "admin")) { p = [DEFAULT_PROFILES[0], ...p]; await dbSet("profiles", PROFILES_ROW_ID, p); }
      setProfiles(p);
    })();
  }, []);

  /* ── fetch game (used on entry + as a polling fallback) ── */
  const fetchGame = useCallback(async () => {
    const g = await dbGet("games", GAME_ROW_ID);
    if (g) {
      setGame(prev => {
        if (!prev || g.updatedAt > (prev.updatedAt || 0)) return g;
        return prev;
      });
      setLastSync(new Date());
    }
  }, []);

  /* ── realtime: push updates the instant another device saves (falls back to polling if it ever drops) ── */
  useEffect(() => {
    if (view !== "app") return;
    fetchGame();
    pollRef.current = setInterval(fetchGame, POLL_MS);

    const channel = supabase
      .channel("games-changes")
      .on("postgres_changes", { event: "*", schema: "public", table: "games", filter: `id=eq.${GAME_ROW_ID}` },
        (payload) => {
          const g = payload.new?.data;
          if (g) {
            setGame(prev => (!prev || g.updatedAt > (prev.updatedAt || 0)) ? g : prev);
            setLastSync(new Date());
          }
        })
      .subscribe();
    channelRef.current = channel;

    return () => {
      clearInterval(pollRef.current);
      supabase.removeChannel(channel);
    };
  }, [view, fetchGame]);

  /* ── toast ── */
  const showToast = (msg) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 2600);
  };

  /* ── push game to storage ── */
  const pushGame = async (newG) => {
    const g = { ...newG, updatedAt: Date.now() };
    setSyncing(true);
    await dbSet("games", GAME_ROW_ID, g);
    setGame(g);
    setLastSync(new Date());
    setSyncing(false);
  };

  /* ─── PIN LOGIC ─── */
  const handlePinPress = (d) => {
    if (pinBuf.length >= 4) return;
    const next = pinBuf + d;
    setPinBuf(next);
    setPinErr(false);
    if (next.length === 4) setTimeout(() => checkPin(next), 120);
  };
  const handlePinDel = () => { setPinBuf(p => p.slice(0,-1)); setPinErr(false); };
  const checkPin = async (buf) => {
    const prof = profiles.find(x => x.id === selId);
    if (prof && buf === prof.pin) {
      setCurrentUser(prof);
      setView("app");
      setPinBuf("");
      // init game if none
      const g = await dbGet("games", GAME_ROW_ID);
      if (g) { setGame(g); setSetupPlayers(g.numPlayers); setSetupMax(g.maxScore); }
      else {
        const fresh = { ...DEFAULT_GAME };
        await dbSet("games", GAME_ROW_ID, { ...fresh, updatedAt: Date.now() });
        setGame(fresh);
      }
    } else {
      setPinErr(true);
      setPinBuf("");
    }
  };

  /* ─── GAME ACTIONS (admin only) ─── */
  const applySetup = async () => {
    const n = setupPlayers;
    const old = game.players || [];
    const players = Array.from({length:n}, (_,i) => old[i] || {name:`Player ${i+1}`,total:0,lastAdded:0,eliminated:false});
    await pushGame({ ...game, numPlayers:n, maxScore:setupMax, players });
    setRoundInputs({});
    showToast("✓ Settings applied");
  };

  const addRound = async () => {
    const scores = roundInputs;
    let any = false;
    const players = game.players.map((p, i) => {
      if (p.eliminated) return p;
      const pts = parseInt(scores[i] || 0);
      if (pts <= 0) return p;
      any = true;
      const total = p.total + pts;
      return { ...p, total, lastAdded: pts, eliminated: total >= game.maxScore };
    });
    if (!any) { showToast("⚠️ No scores entered!"); return; }
    const newRound = game.round + 1;
    const history = [...game.history];
    game.players.forEach((p, i) => {
      const pts = parseInt(scores[i] || 0);
      if (!p.eliminated && pts > 0) {
        history.push({ round: game.round, player: p.name, added: pts, total: players[i].total,
          status: players[i].eliminated ? "ELIMINATED" : "ACTIVE",
          time: new Date().toLocaleTimeString() });
      }
    });
    const newG = { ...game, players, round: newRound, history };
    await pushGame(newG);
    setRoundInputs({});
    showToast(`✅ Round ${game.round} saved!`);
    // check winner
    const active = players.filter(p => !p.eliminated);
    if (active.length === 1) setWinnerName(active[0].name);
    else if (active.length === 0) showToast("All players eliminated!");
  };

  const resetGame = async () => {
    const players = game.players.map(p => ({...p, total:0, lastAdded:0, eliminated:false}));
    await pushGame({ ...game, round:1, history:[], players });
    setRoundInputs({});
    setWinnerName(null);
    showToast("Game reset!");
  };

  const updatePlayerName = async (i, name) => {
    const players = game.players.map((p,j) => j===i ? {...p,name:name||`Player ${i+1}`} : p);
    await pushGame({ ...game, players });
  };

  /* ─── EXPORT (ported from the single-device HTML build) ─── */
  const handleExport = () => {
    const csv = buildGameCSV(game);
    const ok = downloadCSV(csv);
    if (ok) showToast("📥 CSV downloaded!");
    else setCsvText(csv); // fallback: show a copyable popup
  };

  /* ─── ADMIN: profiles ─── */
  const saveProfiles = async (p) => { setProfiles(p); await dbSet("profiles", PROFILES_ROW_ID, p); };
  const addProfile = async () => {
    if (!newName.trim()) { showToast("Enter a name"); return; }
    if (!/^\d{4}$/.test(newPin)) { showToast("PIN must be 4 digits"); return; }
    const p = { id:"p_"+Date.now(), name:newName.trim(), avatar:newAvatar, role:newRole, pin:newPin };
    await saveProfiles([...profiles, p]);
    setNewName(""); setNewPin(""); setNewAvatar("🎮"); setNewRole("viewer");
    showToast(`✅ ${p.name} added!`);
  };
  const adminCount = () => profiles.filter(x=>x.role==="admin").length;
  const deleteProfile = async (id) => {
    const target = profiles.find(x=>x.id===id);
    if (target?.role==="admin" && adminCount()<=1) { showToast("⚠️ Can't delete the last admin"); return; }
    askConfirm(`Delete ${target?.name}?`, async () => {
      await saveProfiles(profiles.filter(x=>x.id!==id));
      if (currentUser?.id===id) { setCurrentUser(null); setView("profile"); setAdminOpen(false); }
      showToast("Deleted");
    });
  };
  const confirmEditPin = async () => {
    if (!/^\d{4}$/.test(editPinVal)) { showToast("PIN must be 4 digits"); return; }
    await saveProfiles(profiles.map(p => p.id===editPinId ? {...p,pin:editPinVal} : p));
    setEditPinId(null); setEditPinVal(""); showToast("PIN updated");
  };
  const confirmEditName = async () => {
    if (!editNameVal.trim()) { showToast("Enter a name"); return; }
    await saveProfiles(profiles.map(p => p.id===editNameId ? {...p,name:editNameVal.trim()} : p));
    if (currentUser?.id===editNameId) setCurrentUser(prev=>({...prev,name:editNameVal.trim()}));
    setEditNameId(null); setEditNameVal(""); showToast("Name updated");
  };
  const promoteToAdmin = async (id) => {
    await saveProfiles(profiles.map(p => p.id===id ? {...p,role:"admin"} : p));
    showToast("Promoted to Admin");
  };
  const demoteAdmin = async (id) => {
    if (adminCount()<=1) { showToast("⚠️ Can't remove the last admin"); return; }
    await saveProfiles(profiles.map(p => p.id===id ? {...p,role:"viewer"} : p));
    if (currentUser?.id===id) setCurrentUser(prev=>({...prev,role:"viewer"}));
    showToast("Admin removed");
  };

  /* ─── RENDER: game helpers ─── */
  const getRank = (idx) => {
    if (!game) return 0;
    const active = game.players.filter(p=>!p.eliminated);
    const sorted = [...active].sort((a,b)=>a.total-b.total);
    const p = game.players[idx];
    if (p.eliminated) return 0;
    return sorted.indexOf(p)+1;
  };
  const getActive = () => game ? game.players.filter(p=>!p.eliminated).length : 0;

  const isAdmin = currentUser?.role === "admin";

  /* ════ RENDER ════ */

  /* ── Loading ── */
  if (!profiles) return (
    <div style={S.screen}>
      <div style={S.loginBox}>
        <div style={S.logo}>ScoreKing 🃏</div>
        <div style={{color:"#9999bb",fontSize:14,marginTop:16}}>Loading...</div>
      </div>
    </div>
  );

  /* ── Profile picker ── */
  if (view === "profile") return (
    <div style={S.screen}>
      <div style={S.loginBox}>
        <div style={S.logo}>ScoreKing 🃏</div>
        <div style={S.logoSub}>Select your profile</div>
        <div style={S.profileGrid}>
          {profiles.map(p => (
            <button key={p.id} style={S.profileBtn} onClick={() => { setSelId(p.id); setPinBuf(""); setPinErr(false); setView("pin"); }}>
              <span style={{fontSize:32}}>{p.avatar}</span>
              <span style={{fontWeight:700,fontSize:14,color:"#f0f0ff"}}>{p.name}</span>
              <span style={{fontSize:11,color:"#6b6b8a"}}>{p.role==="admin"?"Admin":p.role==="viewer"?"Viewer":"Player"}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );

  /* ── PIN entry ── */
  if (view === "pin") {
    const prof = profiles.find(x=>x.id===selId);
    return (
      <div style={S.screen}>
        <div style={{...S.loginBox, animation: pinErr?"shake .35s ease":"none"}}>
          <div style={S.logo}>ScoreKing 🃏</div>
          <div style={{...S.flex("column","center"),gap:6,marginBottom:20}}>
            <span style={{fontSize:40}}>{prof?.avatar}</span>
            <span style={{fontWeight:700,fontSize:16,color:"#f0f0ff"}}>{prof?.name}</span>
            <span style={{fontSize:11,color:"#6b6b8a"}}>{prof?.role==="admin"?"Admin":prof?.role==="viewer"?"Viewer":"Player"}</span>
          </div>
          <div style={{fontSize:12,color:"#9999bb",marginBottom:10}}>Enter your PIN</div>
          <div style={{...S.flex("row","center"),gap:10,marginBottom:16}}>
            {[0,1,2,3].map(i=>(
              <div key={i} style={{...S.pinDot, background: i<pinBuf.length?"#a48cff":"rgba(255,255,255,.12)", boxShadow: i<pinBuf.length?"0 0 8px rgba(164,140,255,.5)":"none"}} />
            ))}
          </div>
          {pinErr && <div style={{color:"#ff5c5c",fontSize:13,marginBottom:8}}>Incorrect PIN. Try again.</div>}
          <div style={S.pinPad}>
            {[1,2,3,4,5,6,7,8,9].map(d=>(
              <button key={d} style={S.pinKey} onClick={()=>handlePinPress(String(d))}>{d}</button>
            ))}
            <button style={S.pinKey} onClick={handlePinDel}>⌫</button>
            <button style={S.pinKey} onClick={()=>handlePinPress("0")}>0</button>
            <div/>
          </div>
          <button style={{background:"none",border:"none",color:"#6b6b8a",fontSize:13,cursor:"pointer",marginTop:12,padding:6}} onClick={()=>{setView("profile");setPinBuf("");setPinErr(false);}}>← Back</button>
        </div>
        <style>{`@keyframes shake{0%,100%{transform:translateX(0)}20%,60%{transform:translateX(-8px)}40%,80%{transform:translateX(8px)}}`}</style>
      </div>
    );
  }

  /* ── Main App ── */
  if (!game) return (
    <div style={S.appWrap}>
      <div style={{textAlign:"center",padding:40,color:"#9999bb"}}>Loading game data...</div>
    </div>
  );

  const maxS = game.maxScore;

  return (
    <div style={S.appWrap}>
      {/* TOP BAR */}
      <div style={S.topBar}>
        <div style={S.flex("row","center",8)}>
          <span style={{fontSize:20}}>{currentUser.avatar}</span>
          <div>
            <div style={{fontWeight:700,fontSize:14,color:"#f0f0ff"}}>{currentUser.name}</div>
            <div style={{fontSize:11,color:"#6b6b8a"}}>{currentUser.role==="admin"?"Administrator":"Viewer"}</div>
          </div>
        </div>
        <div style={S.flex("row","center",8)}>
          {/* sync indicator */}
          <div style={{fontSize:11,color:syncing?"#f5c842":"#22c97a",display:"flex",alignItems:"center",gap:4}}>
            <span style={{width:6,height:6,borderRadius:"50%",background:syncing?"#f5c842":"#22c97a",display:"inline-block"}}/>
            {syncing?"Syncing…":lastSync?"Live":"—"}
          </div>
          {isAdmin && <button style={S.btnGhost} onClick={()=>setAdminOpen(true)}>⚙️ Admin</button>}
          <button style={S.btnGhost} onClick={()=>{setCurrentUser(null);setView("profile");setGame(null);}}>↩ Logout</button>
        </div>
      </div>

      {/* HEADER */}
      <div style={{textAlign:"center",padding:"20px 0 16px"}}>
        <div style={S.logo}>ScoreKing 🃏</div>
        <div style={S.logoSub}>Card Game Scoreboard</div>
      </div>

      {/* SETUP (admin only) */}
      {isAdmin && (
        <div style={S.glass}>
          <div style={S.sectionLabel}>Game Setup</div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
            <div>
              <label style={S.fieldLabel}>Players</label>
              <select style={S.select} value={setupPlayers} onChange={e=>setSetupPlayers(+e.target.value)}>
                {Array.from({length:11},(_,i)=>i+2).map(n=><option key={n} value={n}>{n} Players</option>)}
              </select>
            </div>
            <div>
              <label style={S.fieldLabel}>Out at score</label>
              <input style={S.input} type="number" value={setupMax} onChange={e=>setSetupMax(+e.target.value||200)} min={10} inputMode="numeric"/>
            </div>
          </div>
          <button style={{...S.btn,...S.btnAccent,width:"100%"}} onClick={applySetup}>✓ Apply Settings</button>
        </div>
      )}

      {/* INFO STRIP */}
      <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:8,margin:"14px 0"}}>
        {[["Players",game.numPlayers,"#a48cff"],["Max",maxS,"#60b4fa"],["Round",game.round,"#f5c842"],["Active",getActive(),"#22c97a"]].map(([l,v,c])=>(
          <div key={l} style={S.statBox}>
            <div style={{fontFamily:"monospace",fontSize:22,fontWeight:700,color:c,lineHeight:1}}>{v}</div>
            <div style={{fontSize:10,color:"#6b6b8a",marginTop:4,textTransform:"uppercase",letterSpacing:".06em"}}>{l}</div>
          </div>
        ))}
      </div>

      {/* ROUND LABEL + VIEW TOGGLE */}
      <div style={{display:"flex",alignItems:"center",gap:10,margin:"12px 0",padding:"0 2px"}}>
        <div style={{flex:1,height:1,background:"rgba(255,255,255,.07)"}}/>
        <span style={{fontSize:11,color:"#6b6b8a",textTransform:"uppercase",letterSpacing:".12em",whiteSpace:"nowrap"}}>
          Round {game.round} — {isAdmin?"Enter scores below":"Viewing live scores"}
        </span>
        <div style={{flex:1,height:1,background:"rgba(255,255,255,.07)"}}/>
      </div>
      <div style={{display:"flex",justifyContent:"center",marginBottom:10}}>
        <div style={{display:"flex",background:"rgba(255,255,255,.04)",border:"1px solid rgba(255,255,255,.07)",borderRadius:10,padding:3,gap:2}}>
          <button onClick={()=>setTableView(false)} style={{...S.btn,padding:"6px 14px",minHeight:30,fontSize:12,background:!tableView?"rgba(124,109,250,.25)":"transparent",color:!tableView?"#a48cff":"#9999bb"}}>🗂 Cards</button>
          <button onClick={()=>setTableView(true)} style={{...S.btn,padding:"6px 14px",minHeight:30,fontSize:12,background:tableView?"rgba(124,109,250,.25)":"transparent",color:tableView?"#a48cff":"#9999bb"}}>📋 Table</button>
        </div>
      </div>

      {/* PLAYER CARDS */}
      {!tableView && (
        <div style={{display:"flex",flexDirection:"column",gap:10,marginBottom:14}}>
          {game.players.map((p,i)=>{
            const elim = p.eliminated;
            const pct  = Math.min(100,Math.round(p.total/maxS*100));
            const needs= maxS-p.total;
            const col  = PLAYER_COLORS[i%PLAYER_COLORS.length];
            const rank = getRank(i);
            const rankColors = [null,"#f5c842","#c0c0d0","#d48050"];
            return (
              <div key={i} style={{...S.pcard,opacity:elim?.45:1,position:"relative"}}>
                {elim && <div style={S.outBadge}>OUT</div>}
                <div style={{...S.flex("row","center",12),marginBottom:14}}>
                  {/* rank bubble */}
                  <div style={{...S.rankBubble, background:`${col}22`, color:rank<=3?rankColors[rank]:"#9999bb"}}>
                    {rank||"—"}
                  </div>
                  {/* name */}
                  {isAdmin && !elim
                    ? <input style={{...S.nameInput,color:col}} defaultValue={p.name}
                        onBlur={e=>updatePlayerName(i,e.target.value.trim())} disabled={elim}/>
                    : <div style={{flex:1,fontWeight:700,fontSize:16,color:col}}>{p.name}</div>
                  }
                  {/* score */}
                  <div style={{fontFamily:"monospace",fontSize:28,fontWeight:700,color:pct>=90&&!elim?"#ff5c5c":pct>=70&&!elim?"#ff8c42":"#f0f0ff"}}>{p.total}</div>
                </div>
                {/* progress */}
                <div style={{height:5,background:"rgba(255,255,255,.07)",borderRadius:3,overflow:"hidden",marginBottom:12}}>
                  <div style={{height:"100%",width:`${pct}%`,background:pct>=90?"#ff5c5c":pct>=70?"#ff8c42":"#22c97a",borderRadius:3,transition:"width .5s"}}/>
                </div>
                <div style={{...S.flex("row","center"),justifyContent:"space-between"}}>
                  <div style={S.flex("row","center",16)}>
                    <div><div style={S.metaLbl}>Needs</div><div style={{...S.metaVal,color:elim?"#6b6b8a":"#ff5c5c"}}>{elim?"—":needs}</div></div>
                    <div><div style={S.metaLbl}>Last +</div><div style={{...S.metaVal,color:p.lastAdded>0?"#22c97a":"#6b6b8a"}}>{p.lastAdded>0?`+${p.lastAdded}`:"—"}</div></div>
                    <div>
                      <div style={S.metaLbl}>Status</div>
                      <div style={{fontSize:11,fontWeight:700,color:elim?"#6b6b8a":pct>=90?"#ff5c5c":pct>=70?"#ff8c42":"#22c97a"}}>
                        {elim?"OUT":pct>=90?"DANGER":pct>=70?"WARN":"SAFE"}
                      </div>
                    </div>
                  </div>
                  {/* score input — admin only */}
                  {isAdmin && !elim && (
                    <div style={{position:"relative"}}>
                      <span style={{position:"absolute",left:10,top:"50%",transform:"translateY(-50%)",color:col,fontWeight:700}}>+</span>
                      <input type="number" inputMode="numeric" min="0" placeholder="0"
                        style={S.scoreInput}
                        value={roundInputs[i]||""}
                        onChange={e=>setRoundInputs(r=>({...r,[i]:e.target.value}))}/>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* TABLE VIEW (ported from single-device HTML build) */}
      {tableView && (
        <div style={{...S.glass,overflowX:"auto",marginBottom:14,padding:12}}>
          <table style={{width:"100%",borderCollapse:"collapse",fontSize:13}}>
            <thead>
              <tr>
                <th style={S.th}>#</th>
                <th style={{...S.th,textAlign:"left"}}>Player</th>
                <th style={S.th}>Total</th>
                <th style={S.th}>Needs</th>
                <th style={S.th}>Status</th>
                {isAdmin && <th style={S.th}>Add</th>}
              </tr>
            </thead>
            <tbody>
              {game.players.map((p,i)=>{
                const elim = p.eliminated;
                const pct  = Math.min(100,Math.round(p.total/maxS*100));
                const needs= maxS-p.total;
                const col  = PLAYER_COLORS[i%PLAYER_COLORS.length];
                const rank = getRank(i);
                return (
                  <tr key={i} style={{opacity:elim?.45:1,borderBottom:"1px solid rgba(255,255,255,.06)"}}>
                    <td style={S.td}>{rank||"—"}</td>
                    <td style={{...S.td,textAlign:"left",fontWeight:700,color:col}}>{p.name}</td>
                    <td style={{...S.td,fontFamily:"monospace",fontWeight:700}}>{p.total}</td>
                    <td style={{...S.td,color:elim?"#6b6b8a":"#ff5c5c"}}>{elim?"—":needs}</td>
                    <td style={{...S.td,fontWeight:700,fontSize:11,color:elim?"#6b6b8a":pct>=90?"#ff5c5c":pct>=70?"#ff8c42":"#22c97a"}}>
                      {elim?"OUT":pct>=90?"DANGER":pct>=70?"WARN":"SAFE"}
                    </td>
                    {isAdmin && (
                      <td style={S.td}>
                        {!elim && (
                          <input type="number" inputMode="numeric" min="0" placeholder="0"
                            style={{...S.scoreInput,width:64,padding:"6px 6px 6px 18px",fontSize:13,minHeight:34}}
                            value={roundInputs[i]||""}
                            onChange={e=>setRoundInputs(r=>({...r,[i]:e.target.value}))}/>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ACTION BAR (admin only) */}
      {isAdmin && (
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:14}}>
          <button style={{...S.btn,...S.btnGreen,gridColumn:"span 2"}} onClick={addRound}>▶ Add Round</button>
          <button style={{...S.btn,...S.btnRed}}  onClick={()=>askConfirm("Reset game?",resetGame)}>↺ Reset</button>
          <button style={{...S.btn,...S.btnGhost}} onClick={()=>setShowHistory(v=>!v)}>📊 History</button>
          <button style={{...S.btn,...S.btnGhost,gridColumn:"span 2"}} onClick={handleExport}>⬇ Export CSV</button>
        </div>
      )}

      {/* Non-admin info */}
      {!isAdmin && (
        <div style={{textAlign:"center",color:"#6b6b8a",fontSize:13,marginBottom:14,padding:"10px 0"}}>
          🔴 Live · Auto-refreshes every {POLL_MS/1000}s
        </div>
      )}

      {/* HISTORY */}
      {showHistory && (
        <div style={{...S.glass,marginBottom:14}}>
          <div style={{...S.flex("row","center"),justifyContent:"space-between",marginBottom:12}}>
            <div style={S.sectionLabel}>Round History</div>
            {isAdmin && <button style={{...S.btn,...S.btnGhost,padding:"4px 10px",minHeight:28,fontSize:12}}
              onClick={()=>askConfirm("Clear history?",()=>pushGame({...game,history:[]}))}>Clear</button>}
          </div>
          <div style={{maxHeight:260,overflowY:"auto"}}>
            {!game.history.length && <div style={{textAlign:"center",color:"#6b6b8a",padding:20,fontSize:13}}>No rounds played yet</div>}
            {[...game.history].reverse().map((h,i)=>(
              <div key={i} style={{display:"grid",gridTemplateColumns:"36px 1fr 56px 56px 70px",padding:"8px 4px",borderBottom:"1px solid rgba(255,255,255,.04)",fontSize:13,alignItems:"center",gap:4}}>
                <div style={{color:"#6b6b8a",fontWeight:600,fontSize:11}}>{h.round}</div>
                <div style={{color:"#9999bb",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{h.player}</div>
                <div style={{color:"#f5c842",fontWeight:600}}>+{h.added}</div>
                <div style={{fontWeight:700}}>{h.total}</div>
                <div style={{fontSize:11,fontWeight:700,color:h.status==="ELIMINATED"?"#ff5c5c":"#22c97a"}}>{h.status}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* WINNER OVERLAY */}
      {winnerName && (
        <div style={S.overlayWrap}>
          <div style={S.winBox}>
            <div style={{fontSize:56,marginBottom:12}}>🏆</div>
            <div style={{fontSize:24,fontWeight:700,color:"#a48cff",marginBottom:4}}>Game Over!</div>
            <div style={{fontSize:22,fontWeight:800,color:"#f5c842",marginBottom:6}}>{winnerName}</div>
            <div style={{color:"#6b6b8a",fontSize:14,marginBottom:24}}>wins with the lowest score!</div>
            {isAdmin && <button style={{...S.btn,...S.btnAccent,width:"100%"}} onClick={()=>{resetGame();setWinnerName(null);}}>🎮 Play Again</button>}
            {!isAdmin && <button style={{...S.btn,...S.btnGhost,width:"100%"}} onClick={()=>setWinnerName(null)}>Close</button>}
          </div>
        </div>
      )}

      {/* TOAST */}
      {toast && <div style={S.toast}>{toast}</div>}

      {/* CONFIRM DIALOG (in-app, since native confirm() can be blocked in sandboxed views) */}
      {confirmDlg && (
        <div style={S.overlayWrap}>
          <div style={{...S.winBox,maxWidth:320,padding:28}}>
            <div style={{fontSize:15,color:"#f0f0ff",marginBottom:22}}>{confirmDlg.msg}</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
              <button style={{...S.btn,...S.btnGhost}} onClick={()=>setConfirmDlg(null)}>Cancel</button>
              <button style={{...S.btn,...S.btnRed}} onClick={()=>{confirmDlg.onYes();setConfirmDlg(null);}}>Confirm</button>
            </div>
          </div>
        </div>
      )}

      {/* CSV FALLBACK POPUP (shown only if direct download is blocked by the browser) */}
      {csvText && (
        <div style={S.overlayWrap}>
          <div style={{...S.winBox,maxWidth:420,textAlign:"left",padding:20}}>
            <div style={{...S.flex("row","center"),justifyContent:"space-between",marginBottom:12}}>
              <div style={{fontWeight:700,color:"#a48cff"}}>📋 Copy your game data</div>
              <button style={{...S.btn,...S.btnGhost,padding:"5px 12px",minHeight:30,fontSize:13}} onClick={()=>setCsvText(null)}>✕ Close</button>
            </div>
            <textarea readOnly value={csvText} style={{width:"100%",height:240,background:"#0d0d1a",border:"1px solid rgba(255,255,255,.1)",borderRadius:10,color:"#9999bb",fontSize:11,padding:10,fontFamily:"monospace",resize:"none",outline:"none"}}/>
          </div>
        </div>
      )}

      {/* ADMIN PANEL */}
      {adminOpen && (
        <div style={S.overlayWrap}>
          <div style={{...S.winBox,maxWidth:440,maxHeight:"90vh",overflowY:"auto",textAlign:"left",padding:24}}>
            <div style={{...S.flex("row","center"),justifyContent:"space-between",marginBottom:20}}>
              <div style={{fontWeight:700,fontSize:18,color:"#a48cff"}}>⚙️ Admin Panel</div>
              <button style={{...S.btn,...S.btnGhost,padding:"5px 12px",minHeight:30,fontSize:13}} onClick={()=>{setAdminOpen(false);setEditPinId(null);setEditNameId(null);}}>✕ Close</button>
            </div>

            {/* PROFILES LIST */}
            <div style={S.sectionLabel}>Profiles</div>
            {profiles.map(p=>(
              <div key={p.id} style={{...S.flex("row","center",10),padding:"10px 12px",background:"rgba(255,255,255,.04)",border:"1px solid rgba(255,255,255,.07)",borderRadius:10,marginBottom:8}}>
                <span style={{fontSize:22}}>{p.avatar}</span>
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontWeight:600,fontSize:14,color:"#f0f0ff",display:"flex",alignItems:"center",gap:6}}>
                    {p.name}
                    {p.role==="admin"&&<span style={{fontSize:10,background:"rgba(124,109,250,.2)",color:"#a48cff",padding:"2px 7px",borderRadius:10}}>ADMIN</span>}
                  </div>
                  <div style={{fontSize:11,color:"#6b6b8a"}}>{p.role} · PIN: {"●".repeat(p.pin.length)}</div>
                </div>
                <div style={S.flex("row","center",6)}>
                  {p.role!=="admin" && (
                    <button style={{...S.btn,...S.btnGhost,padding:"4px 8px",minHeight:28,fontSize:11}} onClick={()=>promoteToAdmin(p.id)}>⬆ Admin</button>
                  )}
                  {p.role==="admin" && (
                    <button style={{...S.btn,...S.btnGhost,padding:"4px 8px",minHeight:28,fontSize:11}} onClick={()=>demoteAdmin(p.id)}>⬇ Demote</button>
                  )}
                  <button style={{...S.btn,...S.btnGhost,padding:"4px 8px",minHeight:28,fontSize:11}} onClick={()=>{setEditNameId(p.id);setEditNameVal(p.name);setEditPinId(null);}}>✏️ Name</button>
                  <button style={{...S.btn,...S.btnGhost,padding:"4px 8px",minHeight:28,fontSize:11}} onClick={()=>{setEditPinId(p.id);setEditPinVal("");setEditNameId(null);}}>🔑 PIN</button>
                  {(p.role!=="admin" || adminCount()>1) && (
                    <button style={{...S.btn,...S.btnRed,padding:"4px 8px",minHeight:28,fontSize:11}} onClick={()=>deleteProfile(p.id)}>✕</button>
                  )}
                </div>
              </div>
            ))}

            {/* EDIT NAME inline */}
            {editNameId && (
              <div style={{padding:12,background:"rgba(124,109,250,.1)",border:"1px solid rgba(124,109,250,.3)",borderRadius:10,marginBottom:14}}>
                <div style={{fontSize:12,color:"#9999bb",marginBottom:8}}>New name for: {profiles.find(x=>x.id===editNameId)?.name}</div>
                <div style={S.flex("row","center",8)}>
                  <input style={{...S.adminInput,flex:1}} maxLength={20} placeholder="Name" value={editNameVal} onChange={e=>setEditNameVal(e.target.value)}/>
                  <button style={{...S.btn,...S.btnAccent,padding:"8px 14px",minHeight:36}} onClick={confirmEditName}>Save</button>
                  <button style={{...S.btn,...S.btnGhost,padding:"8px 10px",minHeight:36}} onClick={()=>setEditNameId(null)}>✕</button>
                </div>
              </div>
            )}

            {/* EDIT PIN inline */}
            {editPinId && (
              <div style={{padding:12,background:"rgba(124,109,250,.1)",border:"1px solid rgba(124,109,250,.3)",borderRadius:10,marginBottom:14}}>
                <div style={{fontSize:12,color:"#9999bb",marginBottom:8}}>New PIN for: {profiles.find(x=>x.id===editPinId)?.name}</div>
                <div style={S.flex("row","center",8)}>
                  <input style={{...S.adminInput,flex:1}} type="password" maxLength={4} inputMode="numeric" placeholder="4 digits" value={editPinVal} onChange={e=>setEditPinVal(e.target.value)}/>
                  <button style={{...S.btn,...S.btnAccent,padding:"8px 14px",minHeight:36}} onClick={confirmEditPin}>Save</button>
                  <button style={{...S.btn,...S.btnGhost,padding:"8px 10px",minHeight:36}} onClick={()=>setEditPinId(null)}>✕</button>
                </div>
              </div>
            )}

            {/* ADD PROFILE */}
            <div style={{...S.sectionLabel,marginTop:8}}>Add New Profile</div>
            <div style={{display:"flex",flexDirection:"column",gap:10,padding:14,background:"rgba(255,255,255,.03)",border:"1px solid rgba(255,255,255,.07)",borderRadius:12}}>
              <div>
                <label style={S.fieldLabel}>Name</label>
                <input style={S.adminInput} placeholder="e.g. Rajesh" maxLength={20} value={newName} onChange={e=>setNewName(e.target.value)}/>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
                <div>
                  <label style={S.fieldLabel}>Role</label>
                  <select style={S.adminInput} value={newRole} onChange={e=>setNewRole(e.target.value)}>
                    <option value="viewer">Viewer</option>
                  </select>
                </div>
                <div>
                  <label style={S.fieldLabel}>4-digit PIN</label>
                  <input style={S.adminInput} type="password" maxLength={4} inputMode="numeric" placeholder="e.g. 1234" value={newPin} onChange={e=>setNewPin(e.target.value)}/>
                </div>
              </div>
              <div>
                <label style={S.fieldLabel}>Avatar</label>
                <div style={{display:"flex",flexWrap:"wrap",gap:6,marginTop:4}}>
                  {EMOJIS.map(e=>(
                    <span key={e} onClick={()=>setNewAvatar(e)}
                      style={{fontSize:20,cursor:"pointer",padding:4,borderRadius:6,border:`2px solid ${e===newAvatar?"#7c6dfa":"transparent"}`,background:e===newAvatar?"rgba(124,109,250,.15)":"rgba(255,255,255,.04)"}}>
                      {e}
                    </span>
                  ))}
                </div>
              </div>
              <button style={{...S.btn,...S.btnAccent}} onClick={addProfile}>+ Add Profile</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ─── STYLES ─── */
const S = {
  screen:      { position:"fixed",inset:0,background:"#0d0d1a",display:"flex",alignItems:"center",justifyContent:"center",padding:20,zIndex:100 },
  loginBox:    { width:"100%",maxWidth:360,background:"rgba(255,255,255,.04)",backdropFilter:"blur(16px)",border:"1px solid rgba(255,255,255,.13)",borderRadius:24,padding:"32px 28px",textAlign:"center" },
  logo:        { fontFamily:"monospace",fontSize:28,fontWeight:700,background:"linear-gradient(135deg,#a48cff,#f5c842)",WebkitBackgroundClip:"text",WebkitTextFillColor:"transparent",backgroundClip:"text" },
  logoSub:     { fontSize:11,letterSpacing:".15em",textTransform:"uppercase",color:"#6b6b8a",marginTop:2,marginBottom:24 },
  profileGrid: { display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:8 },
  profileBtn:  { background:"rgba(255,255,255,.05)",border:"1.5px solid rgba(255,255,255,.13)",borderRadius:14,padding:"16px 10px",cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",gap:8,transition:"all .18s" },
  pinDot:      { width:14,height:14,borderRadius:"50%",border:"2px solid rgba(255,255,255,.13)",transition:"all .15s" },
  pinPad:      { display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:8 },
  pinKey:      { background:"rgba(255,255,255,.06)",border:"1px solid rgba(255,255,255,.07)",borderRadius:12,color:"#f0f0ff",fontSize:20,fontWeight:600,minHeight:52,cursor:"pointer" },

  appWrap:     { background:"#0d0d1a",minHeight:"100vh",padding:"16px 14px",maxWidth:480,margin:"0 auto",position:"relative" },
  topBar:      { display:"flex",alignItems:"center",justifyContent:"space-between",background:"rgba(255,255,255,.03)",border:"1px solid rgba(255,255,255,.07)",borderRadius:10,padding:"10px 14px",marginBottom:14 },
  glass:       { background:"rgba(255,255,255,.04)",backdropFilter:"blur(12px)",border:"1px solid rgba(255,255,255,.07)",borderRadius:16,padding:18,marginBottom:14 },
  statBox:     { padding:"12px 8px",textAlign:"center",borderRadius:10,background:"rgba(255,255,255,.04)",border:"1px solid rgba(255,255,255,.07)" },
  pcard:       { background:"rgba(255,255,255,.04)",backdropFilter:"blur(12px)",border:"1px solid rgba(255,255,255,.07)",borderRadius:16,padding:16 },
  outBadge:    { position:"absolute",top:14,right:14,fontSize:10,fontWeight:800,letterSpacing:".12em",color:"#6b6b8a",background:"rgba(255,255,255,.06)",padding:"3px 9px",borderRadius:20 },
  rankBubble:  { width:30,height:30,borderRadius:"50%",display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,fontWeight:800,flexShrink:0 },
  nameInput:   { background:"transparent",border:"none",fontWeight:700,fontSize:16,flex:1,outline:"none",fontFamily:"inherit" },
  scoreInput:  { width:88,background:"rgba(124,109,250,.12)",border:"1.5px solid rgba(124,109,250,.35)",color:"#f5c842",borderRadius:10,padding:"10px 10px 10px 26px",fontSize:16,fontWeight:700,outline:"none",fontFamily:"inherit",minHeight:46 },
  metaLbl:     { fontSize:10,color:"#6b6b8a",textTransform:"uppercase",letterSpacing:".06em" },
  metaVal:     { fontSize:13,fontWeight:600,color:"#9999bb" },
  sectionLabel:{ fontSize:10,letterSpacing:".12em",textTransform:"uppercase",color:"#6b6b8a",fontWeight:600,marginBottom:10 },
  fieldLabel:  { fontSize:11,color:"#9999bb",marginBottom:6,display:"block" },
  select:      { background:"#1e1e32",border:"1px solid rgba(255,255,255,.13)",color:"#f0f0ff",borderRadius:10,padding:"10px 12px",fontSize:15,fontFamily:"inherit",outline:"none",width:"100%",appearance:"none" },
  input:       { background:"#1e1e32",border:"1px solid rgba(255,255,255,.13)",color:"#f0f0ff",borderRadius:10,padding:"10px 12px",fontSize:15,fontFamily:"inherit",outline:"none",width:"100%" },
  adminInput:  { background:"#1e1e32",border:"1px solid rgba(255,255,255,.13)",color:"#f0f0ff",borderRadius:8,padding:"9px 12px",fontSize:14,fontFamily:"inherit",outline:"none",width:"100%" },
  btn:         { border:"none",borderRadius:10,fontFamily:"inherit",fontWeight:600,cursor:"pointer",transition:"all .18s",minHeight:44,display:"inline-flex",alignItems:"center",justifyContent:"center",gap:7,fontSize:14,padding:"10px 18px" },
  btnAccent:   { background:"linear-gradient(135deg,#7c6dfa,#9b60f5)",color:"#fff" },
  btnGreen:    { background:"linear-gradient(135deg,#16a860,#22c97a)",color:"#fff" },
  btnRed:      { background:"linear-gradient(135deg,#c93030,#ff5c5c)",color:"#fff" },
  btnGhost:    { background:"rgba(255,255,255,.06)",border:"1px solid rgba(255,255,255,.13)",color:"#9999bb" },
  overlayWrap: { position:"fixed",inset:0,background:"rgba(0,0,0,.88)",zIndex:999,display:"flex",alignItems:"center",justifyContent:"center",padding:20,backdropFilter:"blur(6px)" },
  winBox:      { background:"#1a1a2e",border:"1px solid rgba(124,109,250,.4)",borderRadius:24,padding:"36px 28px",textAlign:"center",maxWidth:320,width:"100%" },
  toast:       { position:"fixed",bottom:24,left:"50%",transform:"translateX(-50%)",background:"rgba(30,30,50,.96)",border:"1px solid rgba(255,255,255,.13)",color:"#f0f0ff",padding:"12px 22px",borderRadius:40,fontSize:14,fontWeight:500,zIndex:9999,whiteSpace:"nowrap",backdropFilter:"blur(10px)" },
  th:          { padding:"8px 6px",textAlign:"center",color:"#6b6b8a",fontSize:11,textTransform:"uppercase",letterSpacing:".05em",borderBottom:"1px solid rgba(255,255,255,.1)" },
  td:          { padding:"8px 6px",textAlign:"center" },
  flex:        (dir="row",align="center",gap=0) => ({ display:"flex",flexDirection:dir,alignItems:align,gap }),
};
