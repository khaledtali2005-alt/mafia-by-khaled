
const CONFIG = {
  SUPABASE_URL: 'https://metsbmfkvbvbtjwpnsse.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_y_EwTZwm5jttoH5iRra9Rg__R_EDMQP'
};

const $ = (id) => document.getElementById(id);

const defaultRoles = [
  {key:'mafia',name:'مافيا',english:'MAFIA',team:'mafia',icon:'♠',count:2,desc:'أنت من المافيا. تعاون مع فريقك دون أن ينكشف أمرك.'},
  {key:'mafia_doctor',name:'دكتور مافيا',english:'MAFIA DOCTOR',team:'mafia',icon:'✚',count:0,desc:'أنت ضمن فريق المافيا، ولديك قدرة علاجية حسب قوانين الغرفة.'},
  {key:'detective',name:'محقق',english:'DETECTIVE',team:'town',icon:'⌕',count:1,desc:'ابحث عن الحقيقة وساعد المواطنين على كشف المافيا.'},
  {key:'sniper',name:'قناص',english:'SNIPER',team:'town',icon:'◎',count:0,desc:'أنت قناص. استخدم قدرتك وفق قوانين المضيف.'},
  {key:'citizen',name:'مواطن صالح',english:'INNOCENT CITIZEN',team:'town',icon:'♙',count:3,desc:'أنت مواطن صالح. ناقش وصوّت لكشف المافيا.'}
];

let db = null;
let current = null;
let roles = loadRoleSettings();
let poller = null;
let latestState = null;
let lastErrorToast = {msg:'', at:0};

function loadRoleSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem('mafia-role-settings') || 'null');
    if (Array.isArray(saved) && saved.length) {
      const clean = saved
        .filter(r => r && typeof r.name === 'string' && r.name.trim())
        .map(r => ({
          key: String(r.key || 'custom'),
          name: String(r.name),
          english: String(r.english || 'CUSTOM ROLE'),
          team: ['mafia','town','neutral'].includes(r.team) ? r.team : 'town',
          icon: String(r.icon || '✦'),
          count: Math.min(30, Math.max(0, Number(r.count) || 0)),
          desc: String(r.desc || r.description || 'دور مخصص. يحدد المضيف قدرته وقواعده.')
        }));
      if (clean.length) return clean;
    }
  } catch (e) { /* إعدادات محفوظة تالفة: نرجع للافتراضية */ }
  return structuredClone(defaultRoles);
}

function saveRoleSettings() {
  try { localStorage.setItem('mafia-role-settings', JSON.stringify(roles)); } catch (e) {}
}

const configured =
  !CONFIG.SUPABASE_URL.includes('PASTE_') &&
  !CONFIG.SUPABASE_ANON_KEY.includes('PASTE_');

if (configured && window.supabase) {
  db = window.supabase.createClient(
    CONFIG.SUPABASE_URL,
    CONFIG.SUPABASE_ANON_KEY
  );
}

function show(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.add('hidden'));
  $(id).classList.remove('hidden');
  window.scrollTo({top:0,behavior:'smooth'});
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2600);
}

// نفس رسالة الخطأ لا تتكرر كل تحديث؛ تظهر مرة ثم تُكتم فترة
function toastError(msg) {
  const now = Date.now();
  if (msg === lastErrorToast.msg && now - lastErrorToast.at < 15000) return;
  lastErrorToast = {msg, at: now};
  toast(msg);
}

function token() {
  return crypto.randomUUID() + crypto.randomUUID();
}

function saveSession(s) {
  current = s;
  localStorage.setItem('mafia-session', JSON.stringify(s));
}

function clearSession() {
  if (poller) clearInterval(poller);
  poller = null;
  current = null;
  latestState = null;
  lastErrorToast = {msg:'', at:0};
  localStorage.removeItem('mafia-session');
  show('homeScreen');
}

function requireBackend() {
  if (!db) {
    toast('تعذر الاتصال بـ Supabase. تحقق من إعدادات الاتصال.');
    return false;
  }
  return true;
}

function renderRoles() {
  saveRoleSettings();
  $('roleSettings').innerHTML = '';

  roles.forEach((r, i) => {
    const row = document.createElement('div');
    row.className = 'role-setting';

    row.innerHTML = `
      <div class="role-name">
        ${r.icon || '✦'} ${escapeHtml(r.name)}
        <small>${escapeHtml(r.english || 'CUSTOM ROLE')}</small>
      </div>
      <div class="role-count">
        <button data-dec="${i}">−</button>
        <b>${r.count}</b>
        <button data-inc="${i}">+</button>
      </div>
    `;

    $('roleSettings').append(row);
  });

  $('roleSettings').querySelectorAll('[data-dec]').forEach(b => {
    b.onclick = () => {
      roles[+b.dataset.dec].count =
        Math.max(0, roles[+b.dataset.dec].count - 1);
      renderRoles();
    };
  });

  $('roleSettings').querySelectorAll('[data-inc]').forEach(b => {
    b.onclick = () => {
      roles[+b.dataset.inc].count++;
      renderRoles();
    };
  });

  updateTotal();
}

function updateTotal() {
  const total = roles.reduce((a, r) => a + Number(r.count || 0), 0);
  const players = latestState?.players?.length || 0;

  $('roleTotal').textContent = `${total} / ${players || '—'}`;
  $('startGame').disabled = !players || total !== players;

  $('startWarning').textContent =
    players && total !== players
      ? `لازم مجموع البطاقات يساوي عدد اللاعبين (${players}).`
      : '';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&':'&amp;',
    '<':'&lt;',
    '>':'&gt;',
    '"':'&quot;',
    "'":'&#39;'
  }[c]));
}

async function rpc(name, args) {
  const {data, error} = await db.rpc(name, args);
  if (error) throw error;
  return data;
}

async function createRoom() {
  if (!requireBackend()) return;

  const name = $('hostName').value.trim();
  if (!name) return toast('اكتب اسم المضيف أولاً');

  const hostToken = token();

  try {
    const data = await rpc('mafia_create_room', {
      p_name: name,
      p_token: hostToken
    });

    saveSession({
      code: data.code,
      token: hostToken,
      isHost: true,
      playerId: data.player_id
    });

    await enterGameRoom();
  } catch (e) {
    toast(e.message || 'تعذر إنشاء الغرفة');
    console.error(e);
  }
}

async function joinRoom() {
  if (!requireBackend()) return;

  const code = $('roomCode').value.trim().toUpperCase();
  const name = $('playerName').value.trim();

  if (!code || !name) return toast('اكتب كود الغرفة واسمك');

  const playerToken = token();

  try {
    const data = await rpc('mafia_join_room', {
      p_code: code,
      p_name: name,
      p_token: playerToken
    });

    saveSession({
      code,
      token: playerToken,
      isHost: false,
      playerId: data.player_id
    });

    await enterGameRoom();
  } catch (e) {
    toast(e.message || 'تعذر دخول الغرفة');
    console.error(e);
  }
}

async function enterGameRoom() {
  show('roomScreen');

  $('roomCodeDisplay').textContent = current.code;
  $('miniCode').textContent = current.code;

  $('hostControls').classList.toggle('hidden', !current.isHost);
  $('playerWaiting').classList.toggle('hidden', current.isHost);

  if (current.isHost) renderRoles();

  await refresh();

  if (!current) return; // جلسة غير صالحة: refresh نظّفت وخرجت للرئيسية
  if (poller) clearInterval(poller);
  poller = setInterval(refresh, 2500);
}

async function refresh() {
  if (!current || !db) return;
  const session = current;

  try {
    const state = await rpc('mafia_room_state', {
      p_code: session.code,
      p_token: session.token
    });

    if (current !== session) return; // غادرنا أثناء الانتظار
    latestState = state;
    syncHostFromServer(state);

    if (state.status === 'lobby') {
      showIfNeeded('roomScreen');
      renderLobby(state);
    } else {
      showIfNeeded('gameScreen');
      renderGame(state);
    }

  } catch (e) {
    if (current !== session) return;
    const msg = e.message || 'انقطع الاتصال بالغرفة';
    if (/غير صالحة|غير موجودة/.test(msg)) {
      // جلسة منتهية أو غرفة محذوفة: خروج نظيف مرة واحدة بدل خطأ متكرر
      clearSession();
      toast('انتهت جلستك أو لم تعد الغرفة موجودة. رجعت للصفحة الرئيسية.');
    } else {
      toastError(msg);
    }
    console.error(e);
  }
}

// المضيفية قد تنتقل إليك إذا غادر المضيف، فزامنها من السيرفر دائمًا
function syncHostFromServer(state) {
  if (!current || typeof state.is_host !== 'boolean') return;
  if (state.my_player_id) current.playerId = state.my_player_id;
  if (current.isHost === state.is_host) return;
  current.isHost = state.is_host;
  saveSession(current);
  $('hostControls').classList.toggle('hidden', !current.isHost);
  $('playerWaiting').classList.toggle('hidden', current.isHost);
  $('hostGameControls').classList.toggle('hidden', !current.isHost);
  if (current.isHost) {
    renderRoles();
    toast('صرت أنت المضيف، لأن المضيف السابق غادر الغرفة.');
  }
}

function showIfNeeded(id) {
  if ($(id).classList.contains('hidden')) show(id);
}

function renderLobby(s) {
  $('roomTitle').textContent = 'غرفة المافيا';
  $('roomStatus').textContent = 'WAITING ROOM';
  $('roomCodeDisplay').textContent = current.code;
  $('playerCount').textContent = s.players.length;

  $('playersList').innerHTML = s.players.map((p, i) => `
    <div class="player-row">
      <span><b>${i + 1}.</b> ${escapeHtml(p.name)}</span>
      <small>${p.is_host ? 'المضيف' : 'انضم'}</small>
    </div>
  `).join('');

  $('hostControls').classList.toggle('hidden', !current.isHost);
  $('playerWaiting').classList.toggle('hidden', current.isHost);
  if (current.isHost) updateTotal();
}

function renderGame(s) {
  $('phaseLabel').textContent =
    s.status === 'roles' ? 'ROLE REVEAL' : s.status.toUpperCase();

  $('phaseTitle').textContent =
    s.status === 'roles' ? 'بطاقتك السرية' :
    s.status === 'night' ? 'حلّ الظلام' :
    s.status === 'day' ? 'مرحلة النهار' : 'انتهت اللعبة';

  $('publicPhase').textContent = ({
    roles:'تعرّف على بطاقتك السرية',
    night:'الليل بدأ',
    day:'حلّ النهار',
    ended:'انتهت اللعبة'
  })[s.status] || '';

  $('aliveCount').textContent =
    `${s.players.filter(p => p.alive).length} لاعب حي`;

  $('hostGameControls').classList.toggle('hidden', !current.isHost);

  const me = s.players.find(p => p.id === current.playerId);
  const role = me?.role;
  // السيرفر يخبرنا بوجود دور (has_role) دون إرسال الدور نفسه قبل الكشف.
  // توافق رجعي: قبل تشغيل SQL الجديد لا يصل has_role، فنظهر البطاقة
  // المقلوبة لأي لاعب داخل لعبة بدأت ولم يكشف بعد، حتى يعمل الكشف
  // مهما كان ترتيب رفع الملفات وتشغيل SQL.
  const hasRole = me
    ? (typeof me.has_role === 'boolean' ? me.has_role : true)
    : false;

  $('revealCard').classList.toggle('hidden', !hasRole || !!me?.revealed);
  $('revealedRole').classList.toggle('hidden', !role || !me?.revealed);
  $('hideCard').classList.toggle('hidden', !role || !me?.revealed);

  if (role) renderFace(role);

  if (current.isHost) {
    $('hostRoster').innerHTML = s.players.map(p => `
      <div class="host-player">
        <span>${escapeHtml(p.name)} ${p.alive ? '' : '· خارج اللعبة'}</span>
        <span>${p.role ? escapeHtml(p.role.name) : '—'}</span>
        ${p.alive && !p.is_host && p.id !== current.playerId ? `<button data-kick="${p.id}">إخراج</button>` : ''}
      </div>
    `).join('');

    $('hostRoster').querySelectorAll('[data-kick]').forEach(b => {
      b.onclick = () => eliminate(b.dataset.kick);
    });
  }
}

function renderFace(r) {
  const svg = illustration(r.key, r.team);

  $('revealedRole').innerHTML = `
    <div class="face-illustration">${svg}</div>
    <h3>${escapeHtml(r.name)}</h3>
    <div class="en">${escapeHtml(r.english || 'SPECIAL ROLE')}</div>
    <p class="role-desc">${escapeHtml(r.description || r.desc || '')}</p>
    <span class="signature">BY KHALED</span>
  `;
}

function illustration(key, team) {
  const red = team === 'mafia' ? '#9d1c2e' : '#171722';

  const heads = {
    mafia:`<path d="M70 92 Q145 35 220 92 L210 112 Q145 99 80 112Z" fill="#171722"/><path d="M89 91 L100 55 Q145 38 190 55 L201 91Z" fill="#171722"/><path d="M112 105 Q145 91 178 105 L188 180 Q145 215 102 180Z" fill="#171722"/><path d="M90 180 L145 155 L200 180 L230 285 L60 285Z" fill="#171722"/>`,
    mafia_doctor:`<path d="M105 90 Q145 42 185 90 L178 164 Q145 194 112 164Z" fill="#171722"/><path d="M90 180 L145 160 L200 180 L232 285 L58 285Z" fill="#171722"/><path d="M104 178 L145 215 L186 178 L170 285 L120 285Z" fill="#eee"/><path d="M145 205 V260 M130 232 H160" stroke="#9d1c2e" stroke-width="9"/>`,
    detective:`<path d="M104 100 Q145 55 186 100 L180 170 Q145 200 110 170Z" fill="#171722"/><path d="M80 180 L145 160 L210 180 L235 285 L55 285Z" fill="#292832"/><path d="M70 95 L145 55 L220 95 L200 110 L90 110Z" fill="#171722"/><circle cx="175" cy="143" r="28" fill="none" stroke="#9d1c2e" stroke-width="8"/><path d="M195 164 L218 188" stroke="#9d1c2e" stroke-width="9"/>`,
    sniper:`<path d="M105 100 Q145 53 185 100 L180 170 Q145 200 110 170Z" fill="#171722"/><path d="M80 180 L145 160 L210 180 L235 285 L55 285Z" fill="#171722"/><path d="M55 125 L230 125 M180 110 L180 140 M145 90 V160" stroke="#9d1c2e" stroke-width="8"/>`,
    citizen:`<path d="M105 90 Q145 45 185 90 L180 170 Q145 200 110 170Z" fill="#171722"/><path d="M80 180 L145 160 L210 180 L235 285 L55 285Z" fill="#171722"/><path d="M125 175 L145 210 L165 175 L178 285 L112 285Z" fill="#eee"/>`
  };

  return `
    <svg viewBox="0 0 290 300" xmlns="http://www.w3.org/2000/svg">
      <ellipse cx="145" cy="282" rx="105" ry="9" fill="#bbb" opacity=".35"/>
      ${heads[key] || heads.citizen}
      <path d="M145 214 L133 235 L145 255 L157 235Z" fill="${red}"/>
      <path d="M98 188 L145 215 L192 188" fill="none" stroke="#f2eee9" stroke-width="5"/>
    </svg>
  `;
}

async function reveal() {
  try {
    await rpc('mafia_reveal_role', {
      p_code:current.code,
      p_token:current.token
    });
    await refresh();
  } catch (e) {
    toast(e.message);
    console.error(e);
  }
}

async function hide() {
  try {
    await rpc('mafia_hide_role', {
      p_code:current.code,
      p_token:current.token
    });
    await refresh();
  } catch (e) {
    toast(e.message);
    console.error(e);
  }
}

async function startGame() {
  if (!current?.isHost) return;

  try {
    await rpc('mafia_start_game', {
      p_code:current.code,
      p_token:current.token,
      p_roles:roles
    });
    await refresh();
  } catch (e) {
    toast(e.message || 'تعذر بدء اللعبة');
    console.error(e);
  }
}

async function setPhase(phase) {
  try {
    await rpc('mafia_set_phase', {
      p_code:current.code,
      p_token:current.token,
      p_phase:phase
    });
    await refresh();
  } catch (e) {
    toast(e.message);
    console.error(e);
  }
}

async function eliminate(id) {
  try {
    await rpc('mafia_eliminate_player', {
      p_code:current.code,
      p_token:current.token,
      p_player_id:id
    });
    await refresh();
  } catch (e) {
    toast(e.message);
    console.error(e);
  }
}

async function leaveRoomFlow() {
  if (!current) { show('homeScreen'); return; }
  const warning = current.isHost
    ? 'متأكد بدك تغادر؟ أنت المضيف، ورح تنتقل المضيفية لأقدم لاعب باقي بالغرفة.'
    : 'متأكد بدك تغادر الغرفة؟';
  if (!confirm(warning)) return;

  const session = current;
  if (poller) clearInterval(poller);
  poller = null;
  try {
    await rpc('mafia_leave_room', {p_code: session.code, p_token: session.token});
  } catch (e) {
    // إذا لم يُشغّل supabase-fix.sql بعد، نخرج محليًا على الأقل
    console.error(e);
  }
  if (current === session) clearSession();
  toast('غادرت الغرفة.');
}

async function restartGame() {
  if (!current?.isHost) return;
  if (!confirm('إعادة بدء اللعبة؟ رح يرجع الكل لشاشة الانتظار بنفس كود الغرفة، وتتوزع أدوار جديدة بعد ما تبدأ من جديد.')) return;
  try {
    await rpc('mafia_restart_game', {p_code: current.code, p_token: current.token});
    await refresh();
    toast('رجعت الغرفة لشاشة الانتظار. عدّل الأدوار وابدأ من جديد.');
  } catch (e) {
    const msg = e.message || '';
    toast(/mafia_restart_game|function|schema cache/i.test(msg)
      ? 'إعادة البدء تحتاج تشغيل ملف supabase-fix.sql في Supabase أولًا.'
      : (msg || 'تعذرت إعادة بدء اللعبة'));
    console.error(e);
  }
}

/* BUTTON EVENTS */

$('createBtn').onclick = () => show('setupScreen');
$('joinBtn').onclick = () => show('joinScreen');

document.querySelectorAll('[data-home]').forEach(b => {
  b.onclick = () => show('homeScreen');
});

$('makeRoom').onclick = createRoom;
$('enterRoom').onclick = joinRoom;
$('startGame').onclick = startGame;
$('revealCard').onclick = reveal;
$('hideCard').onclick = hide;
$('leaveRoom').onclick = leaveRoomFlow;
$('leaveGame').onclick = leaveRoomFlow;
$('restartGame').onclick = restartGame;

$('copyCode').onclick = () => {
  navigator.clipboard.writeText(current.code)
    .then(() => toast('تم نسخ كود الغرفة'))
    .catch(() => toast('تعذر نسخ الكود'));
};

document.querySelectorAll('[data-phase]').forEach(b => {
  b.onclick = () => setPhase(b.dataset.phase);
});

$('addRole').onclick = () => $('addRoleDialog').showModal();

$('addRoleForm').onsubmit = (e) => {
  e.preventDefault();

  const name = $('customRoleName').value.trim();
  const english = $('customRoleEnglish').value.trim();
  const team = $('customRoleTeam').value;
  const icon = $('customRoleIcon').value || '✦';

  if (!name || !english) return;

  roles.splice(roles.length - 1, 0, {
    key:'custom_' + crypto.randomUUID().slice(0,8),
    name,
    english:english.toUpperCase(),
    team,
    icon,
    count:0,
    desc:'دور مخصص. يحدد المضيف قدرته وقواعده.'
  });

  renderRoles();
  $('addRoleDialog').close();
  e.target.reset();
  toast('تمت إضافة الدور');
};

$('brandHome').onclick = (e) => {
  e.preventDefault();
  if (current) leaveRoomFlow();
  else show('homeScreen');
};

/* RESTORE SESSION */

try {
  const saved = JSON.parse(
    localStorage.getItem('mafia-session') || 'null'
  );

  if (saved && db) {
    current = saved;
    enterGameRoom();
  }
} catch (e) {
  console.error('Session restore error:', e);
}

if (!db) {
  $('createBtn').title = 'يتطلب ربط Supabase لتفعيل اللعب عبر الإنترنت';
  $('joinBtn').title = 'يتطلب ربط Supabase لتفعيل اللعب عبر الإنترنت';
}

console.log('MAFIA app.js loaded successfully.');
