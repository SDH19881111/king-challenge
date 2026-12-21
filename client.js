import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js";
import { getDatabase, ref, onValue, runTransaction } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-database.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js";
const roomId = new URLSearchParams(window.location.search).get("room") || "class-3-2";
const firebaseConfig = {
  apiKey: "AIzaSyBzKPMuRx87I-TvUZugsNSkPPVSu0Yks6g",
  authDomain: "kinggame-fe387.firebaseapp.com",
  databaseURL: "https://kinggame-fe387-default-rtdb.firebaseio.com",
  projectId: "kinggame-fe387",
  storageBucket: "kinggame-fe387.firebasestorage.app",
  messagingSenderId: "265837249346",
  appId: "1:265837249346:web:93ba4bf88792cf6f9f3edb",
  measurementId: "G-10SCNVD4DQ"
};
const storageKey = "king-challenge-host:" + roomId;

let databaseApi = null;
let databaseRef = null;
let unsubscribe = null;
let state = null; 

let currentStep = "game-select";
let matchType = "normal";
let selectedGame = null;
let selectedPlayers = [];

// 일반 대결: 이기면 +1점, 지면 0점.
const WIN_POINTS = 1;
// 결전(왕↔도전자)에서 진 사람이 만점에서 깎이는 점수. 교사가 왕/도전자 따로 정한다(최소 1점).
function lossPenalty(status, room = state){
  const value = status === "king" ? room.settings.kingLossPenalty : room.settings.challengerLossPenalty;
  return Math.max(1, Math.round(Number(value)) || 1);
}

// 재대결 제한: 교사가 정한 수(rematchGap)만큼 다른 친구와 대결해야 같은 친구와 다시 만날 수 있다.
function rematchGap(room = state){ return Math.max(0, Number(room.settings.rematchGap) || 0); }
function recentOf(student){ return Array.isArray(student && student.recentOpponents) ? student.recentOpponents : []; }
function isRematchBlocked(aId, bId, room = state){
  const gap = rematchGap(room);
  if(!gap || aId === bId) return false;
  const a = room.students[aId], b = room.students[bId];
  return recentOf(a).slice(0, gap).includes(bId) || recentOf(b).slice(0, gap).includes(aId);
}
function rememberOpponent(student, opponentId, room = state){
  const gap = rematchGap(room);
  const list = recentOf(student).filter(id => id !== opponentId);
  student.recentOpponents = gap ? [opponentId].concat(list).slice(0, gap) : [];
}

const els = {
  roomLabel: document.querySelector("#roomLabel"),
  stepTitle: document.querySelector("#stepTitle"),
  gameSelectView: document.querySelector("#gameSelectView"),
  playerSelectView: document.querySelector("#playerSelectView"),
  resultInputView: document.querySelector("#resultInputView"),
  loadingOverlay: document.querySelector("#loadingOverlay"),
  gameGrid: document.querySelector("#gameGrid"),
  normalMatchBtn: document.querySelector("#normalMatchBtn"),
  challengeMatchBtn: document.querySelector("#challengeMatchBtn"),
  playerSelectGuide: document.querySelector("#playerSelectGuide"),
  playerGrid: document.querySelector("#playerGrid"),
  backToGameBtn: document.querySelector("#backToGameBtn"),
  nextToResultBtn: document.querySelector("#nextToResultBtn"),
  resultGameName: document.querySelector("#resultGameName"),
  playerABtn: document.querySelector("#playerABtn"),
  playerBBtn: document.querySelector("#playerBBtn"),
  playerAName: document.querySelector("#playerAName"),
  playerBName: document.querySelector("#playerBName"),
  playerAStatus: document.querySelector("#playerAStatus"),
  playerBStatus: document.querySelector("#playerBStatus"),
  backToPlayerBtn: document.querySelector("#backToPlayerBtn"),
  confirmOverlay: document.querySelector("#confirmOverlay"),
  confirmWinnerName: document.querySelector("#confirmWinnerName"),
  confirmYesBtn: document.querySelector("#confirmYesBtn"),
  confirmNoBtn: document.querySelector("#confirmNoBtn"),
};

els.roomLabel.textContent = roomId;

// 소리용 AudioContext는 하나만 만들어 재사용한다(누를 때마다 새로 만들면 태블릿에서 한도에 걸려 버튼이 멈출 수 있음).
let audioContext = null;
function playSound(kind){ try {
  const AudioContext = window.AudioContext || window.webkitAudioContext; 
  if(!AudioContext) return; 
  const sounds = { click:[360,.06], win:[880,.15] }; 
  const pair = sounds[kind] || sounds.click; 
  if(!audioContext) audioContext = new AudioContext();
  if(audioContext.state === "suspended") audioContext.resume();
  const context = audioContext; 
  const oscillator = context.createOscillator(); 
  const gain = context.createGain(); 
  oscillator.type = kind === "win" ? "triangle" : "sine"; 
  oscillator.frequency.value = pair[0]; 
  gain.gain.setValueAtTime(.001, context.currentTime); 
  gain.gain.exponentialRampToValueAtTime(.18, context.currentTime + .01); 
  gain.gain.exponentialRampToValueAtTime(.001, context.currentTime + pair[1]); 
  oscillator.connect(gain); 
  gain.connect(context.destination); 
  oscillator.start(); 
  oscillator.stop(context.currentTime + pair[1]); 
} catch(e) { console.warn("효과음 재생 실패:", e); } }

function statusText(status) { 
  if(status === "king") return "왕"; 
  if(status === "challenger") return "도전자"; 
  return "일반"; 
}

function recalculateRanks(nextState){
  const perfectScore = nextState.settings.perfectScore;
  const kingLimit = Math.max(1, Number(nextState.settings.kingLimit) || 1);
  Object.values(nextState.students).forEach(function(student){
    student.status = "normal";
    student.crownOrder = null;
    student.challengerOrder = null;
    if(student.score < perfectScore || student.absent) student.reachedPerfectAt = null;
  });
  
  const perfectStudents = Object.values(nextState.students).filter(function(student){
    return !student.absent && student.score >= perfectScore && perfectScore > 0;
  }).sort(function(a,b){
    const aTime = a.reachedPerfectAt || a.updatedAt || 0;
    const bTime = b.reachedPerfectAt || b.updatedAt || 0;
    return aTime - bTime || a.name.localeCompare(b.name, "ko");
  });
  
  perfectStudents.forEach(function(student,index){
    const target = nextState.students[student.id];
    if(!target.reachedPerfectAt) target.reachedPerfectAt = Date.now();
    if(index < kingLimit){
      target.status = "king";
      target.crownOrder = index + 1;
    } else {
      target.status = "challenger";
      target.challengerOrder = index - kingLimit + 1;
    }
  });
}

// 저장: 방 전체를 덮어쓰지 않고, "가장 최신 데이터"에 이번 변경만 적용해서 저장한다(트랜잭션).
// 여러 태블릿이 동시에 저장해도 Firebase가 자동으로 다시 시도하므로 서로의 기록을 지우지 않는다.
// mutate(room)이 false를 돌려주면 저장하지 않는다. 결과: { committed, room }
async function commitChange(mutate){
  const apply = function(current){
    const room = normalizeState(JSON.parse(JSON.stringify(current)));
    if(mutate(room) === false) return undefined;
    room.settings.updatedAt = Date.now();
    recalculateRanks(room);
    return room;
  };
  if(databaseApi && databaseRef){
    const result = await databaseApi.runTransaction(databaseRef, function(current){
      // 아직 서버 값을 못 받은 첫 시도: 그대로 두면 Firebase가 서버 값으로 다시 호출한다.
      if(current === null) return null;
      return apply(current);
    });
    return { committed: result.committed, room: result.snapshot.val() };
  }
  const saved = localStorage.getItem(storageKey);
  const room = saved ? apply(JSON.parse(saved)) : undefined;
  if(room === undefined) return { committed: false, room: null };
  localStorage.setItem(storageKey, JSON.stringify(room));
  state = room;
  return { committed: true, room };
}

// 다른 태블릿에서 점수·상태가 바뀌면 고른 선수 정보를 최신으로 맞추고, 더 이상 고를 수 없는 학생은 빼낸다.
function isEligible(student, type = matchType){
  if(!student || student.absent) return false;
  if(type === "challenge") return student.status === "king" || student.status === "challenger";
  return student.status === "normal";
}
function refreshSelection(){
  const before = selectedPlayers.length;
  selectedPlayers = selectedPlayers.map(p => state.students[p.id]).filter(p => isEligible(p));
  if(selectedPlayers.length < before && currentStep === "result-input"){
    currentStep = "player-select";
    closeConfirm();
    alert("대결하던 학생의 상태가 바뀌었어요(왕관 변화·결석 등). 선수를 다시 선택해 주세요.");
  }
}

function render() {
  if(!state) return;
  els.loadingOverlay.classList.remove("active");
  if(!submitting) refreshSelection();

  els.gameSelectView.classList.toggle("active", currentStep === "game-select");
  els.playerSelectView.classList.toggle("active", currentStep === "player-select");
  els.resultInputView.classList.toggle("active", currentStep === "result-input");

  if(currentStep === "game-select") {
    els.stepTitle.textContent = "종목 선택";
    els.gameGrid.replaceChildren();
    state.settings.games.forEach(game => {
      const btn = document.createElement("button");
      btn.className = "game-btn";
      btn.textContent = game.name;
      btn.onclick = () => {
        playSound("click");
        selectedGame = game;
        selectedPlayers = [];
        matchType = "normal";
        currentStep = "player-select";
        render();
      };
      els.gameGrid.append(btn);
    });
  }
  
  if(currentStep === "player-select") {
    els.stepTitle.textContent = "선수 선택";
    els.normalMatchBtn.classList.toggle("active", matchType === "normal");
    els.challengeMatchBtn.classList.toggle("active", matchType === "challenge");
    
    let availableStudents = Object.values(state.students).filter(s => !s.absent);
    if(matchType === "normal"){
      availableStudents = availableStudents.filter(s => s.status === "normal");
    } else if(matchType === "challenge"){
      availableStudents = availableStudents.filter(s => s.status === "king" || s.status === "challenger");
    }
    availableStudents.sort((a,b) => a.name.localeCompare(b.name, "ko"));

    els.playerGrid.replaceChildren();
    availableStudents.forEach(student => {
      const btn = document.createElement("button");
      btn.className = "player-btn";
      if(student.status === "king") btn.classList.add("king-bg");
      if(student.status === "challenger") btn.classList.add("challenger-bg");
      
      const isSelected = selectedPlayers.find(p => p.id === student.id);
      if(isSelected) btn.classList.add("selected");
      const blocked = matchType === "normal" && !isSelected && selectedPlayers.length === 1 && isRematchBlocked(selectedPlayers[0].id, student.id);
      if(blocked){ btn.classList.add("blocked"); btn.disabled = true; }

      btn.innerHTML = `
        <span class="player-badge ${student.status}">${statusText(student.status)}</span>
        ${student.name}
        ${blocked ? '<span class="blocked-note">최근에 대결했어요</span>' : ''}
      `;
      
      btn.onclick = () => {
        playSound("click");
        if(isSelected) {
          selectedPlayers = selectedPlayers.filter(p => p.id !== student.id);
        } else {
          if(selectedPlayers.length < 2) {
            selectedPlayers.push(student);
          } else {
            selectedPlayers[1] = student;
          }
        }
        render();
      };
      els.playerGrid.append(btn);
    });

    els.nextToResultBtn.disabled = selectedPlayers.length !== 2;
    if(matchType === "challenge") {
      const hasAnyChallenger = availableStudents.some(s => s.status === "challenger");
      const hasAnyKing = availableStudents.some(s => s.status === "king");
      els.playerSelectGuide.textContent = (hasAnyChallenger && hasAnyKing)
        ? "도전자 1명과 왕 1명을 선택하세요."
        : "지금은 결전할 수 없어요. 왕과 도전자가 모두 있어야 해요.";
      const hasKing = selectedPlayers.some(p => p.status === "king");
      const hasChallenger = selectedPlayers.some(p => p.status === "challenger");
      els.nextToResultBtn.disabled = !(selectedPlayers.length === 2 && hasKing && hasChallenger);
    } else {
      const gap = rematchGap();
      els.playerSelectGuide.textContent = "대결할 일반 학생 2명을 선택하세요." + (gap ? ` (최근 ${gap}명과는 다시 대결할 수 없어요)` : "");
      if(selectedPlayers.length === 2 && isRematchBlocked(selectedPlayers[0].id, selectedPlayers[1].id)) els.nextToResultBtn.disabled = true;
    }
  }

  if(currentStep === "result-input") {
    els.stepTitle.textContent = "결과 입력";
    els.resultGameName.textContent = selectedGame.name;
    
    const [pA, pB] = selectedPlayers;
    els.playerAName.textContent = pA.name;
    els.playerAStatus.textContent = statusText(pA.status);
    els.playerAStatus.className = `status-badge ${pA.status}`;
    
    els.playerBName.textContent = pB.name;
    els.playerBStatus.textContent = statusText(pB.status);
    els.playerBStatus.className = `status-badge ${pB.status}`;
  }
}

let submitting = false;
async function handleMatchResult(winnerId) {
  // 저장이 끝나기 전에 다시 눌러 같은 승리가 두 번 기록되는 것을 막는다.
  if (submitting) return;
  const loserEntry = selectedPlayers.length === 2 ? selectedPlayers.find(p => p.id !== winnerId) : null;
  if (!loserEntry) return;
  submitting = true;
  try { await recordMatchResult(winnerId, loserEntry.id); } finally { submitting = false; }
}

// 대결 결과를 room(최신 데이터)에 적용한다. 규칙에 맞지 않으면 false.
function applyMatch(room, winnerId, loserId, type){
  const winner = room.students[winnerId];
  const loser = room.students[loserId];
  if (!isEligible(winner, type) || !isEligible(loser, type)) return false;
  if (type === "challenge") {
    if ([winner.status, loser.status].sort().join() !== "challenger,king") return false;
    // 결전: 진 사람은 만점에서 교사가 정한 점수만큼 깎인다(왕이 졌을 때/도전자가 졌을 때 따로).
    const perfect = room.settings.perfectScore;
    loser.score = Math.max(0, Math.min(loser.score, perfect) - lossPenalty(loser.status, room));
    loser.status = "normal";
    loser.reachedPerfectAt = null;
    loser.crownOrder = null;
    loser.challengerOrder = null;
    // 이긴 사람이 확실히 왕좌를 차지하도록: 만점 유지 + 왕좌 진입 시각을 가장 앞으로 당긴다.
    if (winner.score < perfect) winner.score = perfect;
    const times = Object.values(room.students)
      .map(function(s){ return s.reachedPerfectAt || Infinity; })
      .concat(Date.now());
    winner.reachedPerfectAt = Math.min.apply(null, times) - 1;
  } else {
    if (isRematchBlocked(winnerId, loserId, room)) return false;
    // 일반 대결: 이기면 +1, 지면 0점(진 사람 점수 변화 없음).
    winner.score += WIN_POINTS;
    rememberOpponent(winner, loserId, room);
    rememberOpponent(loser, winnerId, room);
    if (winner.score >= room.settings.perfectScore && !winner.reachedPerfectAt) {
      winner.reachedPerfectAt = Date.now();
    }
  }
  winner.updatedAt = Date.now();
  loser.updatedAt = Date.now();
  return true;
}

async function recordMatchResult(winnerId, loserId) {
  const type = matchType;
  const winnerName = (state.students[winnerId] || {}).name || "";
  let result;
  try {
    result = await commitChange(room => applyMatch(room, winnerId, loserId, type));
  } catch (error) {
    console.error("결과 저장 실패:", error);
    alert("결과를 저장하지 못했어요. 인터넷 연결을 확인하고 다시 눌러 주세요.");
    return;
  }
  if (!result.committed) {
    alert("대결한 학생의 상태가 바뀌었어요(삭제·결석·왕관 변화·최근 대결 등). 처음부터 다시 선택해 주세요.");
    currentStep = "game-select";
    selectedPlayers = [];
    render();
    return;
  }
  playSound("win");
  alert(`${winnerName} 학생의 승리가 기록되었습니다!`);
  currentStep = "game-select";
  selectedPlayers = [];
  render();
}

els.normalMatchBtn.onclick = () => { matchType = "normal"; selectedPlayers=[]; playSound("click"); render(); };
els.challengeMatchBtn.onclick = () => { matchType = "challenge"; selectedPlayers=[]; playSound("click"); render(); };
els.backToGameBtn.onclick = () => { currentStep = "game-select"; playSound("click"); render(); };
els.nextToResultBtn.onclick = () => { currentStep = "result-input"; playSound("click"); render(); };
els.backToPlayerBtn.onclick = () => { closeConfirm(); currentStep = "player-select"; playSound("click"); render(); };

// 승자 탭 → 곧바로 반영하지 않고 "OOO가 이긴 것으로 기록할까요?" 한 번 더 확인.
let pendingWinnerId = null;
function openConfirm(winnerId){
  const w = state.students[winnerId];
  if(!w) return;
  pendingWinnerId = winnerId;
  els.confirmWinnerName.textContent = w.name;
  els.confirmOverlay.classList.add("active");
  // 직전 탭이 그대로 "네"에 닿아 실수로 확정되는 것을 막기 위해 잠깐 비활성화.
  els.confirmYesBtn.disabled = true;
  setTimeout(function(){ els.confirmYesBtn.disabled = false; }, 600);
  playSound("click");
}
function closeConfirm(){
  els.confirmOverlay.classList.remove("active");
  pendingWinnerId = null;
}
els.playerABtn.onclick = () => openConfirm(selectedPlayers[0].id);
els.playerBBtn.onclick = () => openConfirm(selectedPlayers[1].id);
els.confirmYesBtn.onclick = () => { const id = pendingWinnerId; closeConfirm(); if(id) handleMatchResult(id); };
els.confirmNoBtn.onclick = () => { closeConfirm(); playSound("click"); };

function normalizeState(value){
  const source = value || {};
  return {
    settings: Object.assign(
      { roomName: "왕좌 도전", games: [], kingLimit: 3, perfectScore: 0, rematchGap: 0, kingLossPenalty: 1, challengerLossPenalty: 1, sheetUrl: "", status: "playing", updatedAt: 0 },
      source.settings || {}
    ),
    students: source.students || {}
  };
}

function isRoomReady(value){
  return !!(value && value.settings && Array.isArray(value.settings.games) && value.settings.games.length > 0);
}

function showWaitingOverlay(){
  const message = els.loadingOverlay.querySelector("p");
  if(message) message.textContent = "선생님이 방을 준비하는 중입니다...";
  els.loadingOverlay.classList.add("active");
}

async function setupFirebase(){
  if(!firebaseConfig.apiKey || !firebaseConfig.databaseURL) return false;
  const app = initializeApp(firebaseConfig);
  try { await signInAnonymously(getAuth(app)); } catch(e){ console.warn("익명 로그인 실패(규칙이 열려있으면 계속 동작):", e); }
  const database = getDatabase(app);
  databaseApi = { runTransaction };
  databaseRef = ref(database, "rooms/" + roomId);
  unsubscribe = onValue(databaseRef, snapshot => {
    const value = snapshot.val();
    state = normalizeState(value);
    if(!isRoomReady(value)){ showWaitingOverlay(); return; }
    render();
  });
  return true;
}

function loadLocalState(){
  const sync = () => {
    const saved = localStorage.getItem(storageKey);
    if(saved) {
      const parsed = JSON.parse(saved);
      if(!state || state.settings.updatedAt !== parsed.settings.updatedAt) {
        state = normalizeState(parsed);
        if(!isRoomReady(parsed)){ showWaitingOverlay(); return; }
        render();
      }
    }
  };
  sync();
  setInterval(sync, 1000); 
}

setupFirebase().then(connected => {
  if(!connected) loadLocalState();
});
