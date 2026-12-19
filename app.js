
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
let roles = structuredClone(defaultRoles);
let poller = null;
let latestState = null;
let leaving = false;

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
  const players = latestState?.players?.filter(p => !p.is_host).length || 0;

  $('roleTotal').textContent = `${total} / ${players || '—'}`;
  $('startGame').disabled = !players || total !== players;

  $('startWarning').textContent =
    players && total !== players
      ? `لازم مجموع البطاقات يساوي عدد اللاعبين (${players}) بدون الحكم.`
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

async function leaveRoom() {
  if (leaving) return;

  if (!current) {
    show('homeScreen');
    return;
  }

  const message = current.isHost
    ? 'أنت المضيف. إذا غادرت راح تنغلق الغرفة على الجميع. هل أنت متأكد؟'
    : 'هل تريد مغادرة الغرفة؟';

  if (!window.confirm(message)) return;

  const session = current;
  leaving = true;

  try {
    await rpc('mafia_leave_room', {
      p_code: session.code,
      p_token: session.token
    });
  } catch (e) {
    // حتى لو فشل الاتصال، نخرج اللاعب محلياً
    console.warn('Leave room warning:', e);
  } finally {
    leaving = false;
  }

  if (current === session) {
    clearSession();
    toast('غادرت الغرفة');
  }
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

  if (!current) return;

  if (poller) clearInterval(poller);
  poller = setInterval(refresh, 2500);
}

async function refresh() {
  if (!current || !db) return;

  try {
    const state = await rpc('mafia_room_state', {
      p_code: current.code,
      p_token: current.token
    });

    latestState = state;

    if (state.status === 'lobby') {
      showIfNeeded('roomScreen');
      renderLobby(state);
    } else {
      showIfNeeded('gameScreen');
      renderGame(state);
    }

  } catch (e) {
    const msg = e.message || 'انقطع الاتصال بالغرفة';
    console.error(e);

    if (
      msg.includes('الغرفة غير موجودة') ||
      msg.includes('جلسة اللاعب غير صالحة') ||
      msg.includes('جلسة غير صالحة')
    ) {
      clearSession();
      toast('انتهت الغرفة أو تم إغلاقها');
    } else {
      toast(msg);
    }
  }
}

function showIfNeeded(id) {
  if ($(id).classList.contains('hidden')) show(id);
}

function renderLobby(s) {
  const host = s.players.find(p => p.is_host);
  const players = s.players.filter(p => !p.is_host);

  $('roomTitle').textContent = 'غرفة المافيا';
  $('roomStatus').textContent = 'WAITING ROOM';
  $('roomCodeDisplay').textContent = current.code;
  $('playerCount').textContent = players.length;

  $('playersList').innerHTML = [
    host
      ? `<div class="player-row judge-row">
           <span><b>♠</b> ${escapeHtml(host.name)}</span>
           <small>الحكم · خارج اللعبة</small>
         </div>`
      : '',
    ...players.map((p, i) => `
      <div class="player-row">
        <span><b>${i + 1}.</b> ${escapeHtml(p.name)}</span>
        <small>لاعب</small>
      </div>
    `)
  ].join('');

  if (current.isHost) updateTotal();
}

function renderGame(s) {
  const isHost = current.isHost;

  $('phaseLabel').textContent =
    s.status === 'roles'
      ? (isHost ? 'JUDGE PANEL' : 'ROLE REVEAL')
      : s.status.toUpperCase();

  $('phaseTitle').textContent =
    isHost
      ? s.status === 'roles' ? 'لوحة الحكم' :
        s.status === 'night' ? 'حلّ الظلام' :
        s.status === 'day' ? 'مرحلة النهار' : 'انتهت اللعبة'
      : s.status === 'roles' ? 'بطاقتك السرية' :
        s.status === 'night' ? 'حلّ الظلام' :
        s.status === 'day' ? 'مرحلة النهار' : 'انتهت اللعبة';

  $('publicPhase').textContent =
    isHost && s.status === 'roles'
      ? 'تم توزيع الأدوار على اللاعبين'
      : ({
          roles:'تعرّف على بطاقتك السرية',
          night:'الليل بدأ',
          day:'حلّ النهار',
          ended:'انتهت اللعبة'
        })[s.status] || '';

  $('aliveCount').textContent =
    `${s.players.filter(p => !p.is_host && p.alive).length} لاعب حي`;

  $('hostGameControls').classList.toggle('hidden', !isHost);
  $('roleArea').classList.toggle('hidden', isHost);

  const me = s.players.find(p => p.id === current.playerId);
  const role = isHost ? null : me?.role;
  const revealed = !!me?.revealed;
  const roleReady = revealed && role;

  // بطاقة الظهر تظهر لأي لاعب لسه ما كشف دوره (حتى لو الدور مخفي من السيرفر)
  $('revealCard').classList.toggle('hidden', isHost || !me || revealed);
  $('revealedRole').classList.toggle('hidden', !roleReady);
  $('hideCard').classList.toggle('hidden', !roleReady);

  if (role) renderFace(role);

  if (isHost) {
    const gamePlayers = s.players.filter(p => !p.is_host);

    $('hostRoster').innerHTML = gamePlayers.map(p => `
      <div class="host-player">
        <span>${escapeHtml(p.name)} ${p.alive ? '' : '· خارج اللعبة'}</span>
        <span>${p.role ? escapeHtml(p.role.name) : '—'}</span>
        ${p.alive ? `<button data-kick="${p.id}">إخراج</button>` : ''}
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

async function restartGame() {
  if (!current?.isHost) return;

  if (!window.confirm('إعادة بدء اللعبة؟ راح ترجع الغرفة لمرحلة الانتظار وتنلغى الأدوار الحالية.')) {
    return;
  }

  try {
    await rpc('mafia_reset_game', {
      p_code:current.code,
      p_token:current.token
    });
    await refresh();
    toast('رجعت الغرفة لمرحلة الانتظار');
  } catch (e) {
    toast(e.message || 'تعذر إعادة بدء اللعبة');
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

/* BUTTON EVENTS */

$('createBtn').onclick = () => show('setupScreen');
$('joinBtn').onclick = () => show('joinScreen');

document.querySelectorAll('[data-home]').forEach(b => {
  b.onclick = () => {
    if (current) {
      leaveRoom();
      return;
    }
    show('homeScreen');
  };
});

$('makeRoom').onclick = createRoom;
$('enterRoom').onclick = joinRoom;
$('startGame').onclick = startGame;
$('restartGame').onclick = restartGame;
$('revealCard').onclick = reveal;
$('hideCard').onclick = hide;
$('leaveRoom').onclick = leaveRoom;
$('leaveGame').onclick = leaveRoom;

$('copyCode').onclick = () => {
  navigator.clipboard.writeText(current.code)
    .then(() => toast('تم نسخ كود الغرفة'))
    .catch(() => toast('تعذر نسخ الكود'));
};

document.querySelectorAll('[data-phase]').forEach(b => {
  b.onclick = () => setPhase(b.dataset.phase);
});

$('addRole').onclick = () => $('addRoleDialog').showModal();
$('closeRoleDialog').onclick = () => $('addRoleDialog').close();

$('addRoleDialog').addEventListener('click', (e) => {
  if (e.target !== $('addRoleDialog')) return;

  const rect = $('addRoleDialog').getBoundingClientRect();

  if (
    e.clientX < rect.left ||
    e.clientX > rect.right ||
    e.clientY < rect.top ||
    e.clientY > rect.bottom
  ) {
    $('addRoleDialog').close();
  }
});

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
  if (current) {
    leaveRoom();
    return;
  }
  show('homeScreen');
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
