const http = require('http');
// ゲストの採点の回数（回線ごと。サーバーのメモリに持つので、再起動で空になる）
let _guestAnalyzeLog = {};
// ── パスワードの安全な保存 ──
// 'scrypt$<塩>$<ハッシュ>' の形で保存する。元のパスワードには戻せない。
// これまで平文で保存されていたパスワードは、その先生が次にログインしたときに自動で安全な形に置きかえる。
const _crypto = require('crypto');
function hashPassword(pw) {
  const salt = _crypto.randomBytes(16).toString('hex');
  const h = _crypto.scryptSync(String(pw), salt, 32).toString('hex');
  return 'scrypt$' + salt + '$' + h;
}
function isHashed(stored) { return typeof stored === 'string' && stored.indexOf('scrypt$') === 0; }
function verifyPassword(stored, input) {
  if (stored == null || input == null) return false;
  if (!isHashed(stored)) return String(stored) === String(input);   // まだ平文のもの
  const parts = stored.split('$');
  if (parts.length !== 3) return false;
  const h = _crypto.scryptSync(String(input), parts[1], 32);
  const want = Buffer.from(parts[2], 'hex');
  return want.length === h.length && _crypto.timingSafeEqual(want, h);
}
// 先生の情報を画面に返すときは、パスワードを含めない
function stripPw(t) {
  if (!t || typeof t !== 'object') return t;
  const o = Object.assign({}, t); delete o.password; return o;
}
// 採点基準の中身を確かめて整える（重みの合計が100%でなければ null）
function cleanCriteria(c) {
        if (!c || typeof c !== 'object') return null;
        const num = v => Math.round(Number(v) * 10) / 10;
        const t = c.weights && c.weights.total || {}, sb = c.weights && c.weights.subject || {};
        const total = { depth: num(t.depth), knowledge: num(t.knowledge), thinking: num(t.thinking), attitude: num(t.attitude) };
        const subject = { depth: num(sb.depth), obs: num(sb.obs), goal: num(sb.goal) };
        const okSum = (o) => Object.values(o).every(v => !isNaN(v) && v >= 0 && v <= 100) && Math.abs(Object.values(o).reduce((a, b) => a + b, 0) - 100) <= 0.6;
        if (!okSum(total) || !okSum(subject)) return null;
        const txt = v => String(v || '').replace(/<[^>]+>/g, '').slice(0, 1200);
        const g = c.guide || {};
        return { name: String(c.name || '').replace(/<[^>]+>/g, '').trim().slice(0, 40) || '名前のない基準', note: txt(c.note).slice(0, 300),
          weights: { total, subject }, guide: { observation: txt(g.observation), depth_hints: txt(g.depth_hints), feedback: txt(g.feedback) } };
      }
// 児童用のパスワード：6文字（0とo、1とlなど、まぎらわしい字は使わない）
function genKidPassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let p = ''; const b = _crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) p += chars[b[i] % chars.length];
  return p;
}
// QRログインカード用の鍵（推測できない長い文字列）
function genLoginKey() { return _crypto.randomBytes(18).toString('hex'); }
function sameSecret(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && _crypto.timingSafeEqual(x, y);
}
function genPassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let p = ''; const b = _crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) p += chars[b[i] % chars.length];
  return p;
}
const https = require('https');
const fs = require('fs');
const path = require('path');

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const SCHOOL_CODE = process.env.SCHOOL_CODE || 'school2025'; // 学校管理者用コード
const PORT = process.env.PORT || 3000;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

// 8桁アカウントIDを生成
// 学年変換（数字→日本語）
function convertGrade(gradeStr) {
  if (!gradeStr) return '';
  const g = String(gradeStr).trim();
  const map = {
    '1':'小1','2':'小2','3':'小3','4':'小4','5':'小5','6':'小6',
    '7':'中1','8':'中2','9':'中3','10':'高1','11':'高2','12':'高3',
    '小1':'小1','小2':'小2','小3':'小3','小4':'小4','小5':'小5','小6':'小6',
    '中1':'中1','中2':'中2','中3':'中3','高1':'高1','高2':'高2','高3':'高3',
  };
  return map[g] || g;
}

// ── 年度ユーティリティ（4月1日始まり）──────────────
function currentYear(d) {
  const t = d ? new Date(d) : new Date();
  const m = t.getMonth() + 1; // 1-12
  return m >= 4 ? t.getFullYear() : t.getFullYear() - 1;
}
function parseYear(v) {
  const n = parseInt(v, 10);
  return (!isNaN(n) && n >= 2000 && n <= 2100) ? n : currentYear();
}

// ── 無料AIモデルの選び方 ──────────────────────────
// openrouter/free は毎回ランダムにモデルを選ぶため、遅いモデルや
// 「答える前に長く考える」モデルに当たると待ち時間が大幅に伸びる。
// そこで、無料モデルの一覧を取得して長く考えるタイプを外し、
// 実際にかかった時間を記録して速いモデルを優先して使う。
const freeModels = { text: [], vision: [], fetchedAt: 0 };
const modelStats = {};   // model -> { ms: 平均時間, ok: 成功数, fail: 失敗数 }

function refreshFreeModels(cb) {
  https.get({ hostname: 'openrouter.ai', path: '/api/v1/models' }, (r) => {
    const ch = [];
    r.on('data', d => ch.push(d));
    r.on('end', () => {
      try {
        const list = JSON.parse(Buffer.concat(ch).toString('utf8')).data || [];
        // 無料かどうかは :free の印で判断する。
        // 料金0の表示だけを見ると、音楽や画像を作るモデル（例：Lyria）まで拾ってしまう。
        const isFree = m => /:free$/.test(m.id);
        const arch = m => m.architecture || {};
        const inputs  = m => arch(m).input_modalities  || [];
        const outputs = m => arch(m).output_modalities || [];
        // 文章を返すモデルだけを使う（音声・画像・音楽を出すモデルは外す）
        const textOut = m => {
          const o = outputs(m);
          if (o.length) return o.indexOf('text') >= 0 && !o.some(x => /audio|image|video|music/.test(x));
          return /->\s*text\s*$/.test(arch(m).modality || '');
        };
        // 考える機能を「持っている」だけでは外さない（最近の無料モデルはほとんど持っているため）。
        // 実際に遅いかどうかは、使ったときの時間の記録で判断する。
        // 安全判定・埋め込み・プログラム専用など、採点に向かない専用モデルを外す
        const special = m => /safety|guard|moderat|embed|rerank|coder|code-|laguna|tts|whisper/i.test(m.id);
        const usable = list.filter(m => isFree(m) && textOut(m) && !special(m) && m.id.indexOf('openrouter/') !== 0);
        freeModels.text   = usable.map(m => m.id);
        freeModels.vision = usable.filter(m => inputs(m).indexOf('image') >= 0).map(m => m.id);
        freeModels.fetchedAt = Date.now();
        console.log('[AI] 無料の文章モデル: ' + freeModels.text.length + ' / 画像も読めるもの: ' + freeModels.vision.length);
      } catch (e) { console.error('[AI] モデル一覧の取得に失敗:', e.message); }
      if (cb) cb();
    });
  }).on('error', e => { console.error('[AI] モデル一覧の取得に失敗:', e.message); if (cb) cb(); });
}
refreshFreeModels();
setInterval(refreshFreeModels, 6 * 60 * 60 * 1000);   // 6時間ごとに更新（無料モデルは入れ替わるため）

function recordModel(model, ms, ok, reason) {
  const s = modelStats[model] || (modelStats[model] = { ms: 0, ok: 0, fail: 0, reasons: {} });
  if (ok) {
    s.ms = s.ok ? Math.round(s.ms * 0.7 + ms * 0.3) : ms;   // 直近を重めにした平均
    s.ok++;
  } else {
    s.fail++;
    s.reasons = s.reasons || {};
    const r = reason || 'その他';
    s.reasons[r] = (s.reasons[r] || 0) + 1;
    s.lastFailMs = ms;
  }
}

// 次に試すモデルの順番を決める
function pickModels(needImage, count) {
  // 2回以上試して一度も成功していないモデルは、もう使わない
  const pool = (needImage ? freeModels.vision : freeModels.text).filter(id => {
    const s = modelStats[id];
    return !(s && s.ok === 0 && s.fail >= 2);
  });
  const score = (id) => {
    const s = modelStats[id];
    if (!s) return 20000;                            // まだ試していない
    const failRate = s.fail / (s.ok + s.fail);
    if (s.ok === 0) return 999999;                   // 失敗しかしていない
    return s.ms * (1 + failRate * 3);
  };
  pool.sort((a, b) => score(a) - score(b));
  // 速いモデルを中心に、たまに未試行のモデルも混ぜて新しい候補を見つける
  const picked = pool.slice(0, count);
  const untried = pool.filter(id => !modelStats[id]);
  if (untried.length && Math.random() < 0.15 && picked.indexOf(untried[0]) < 0) {
    picked.splice(Math.max(0, picked.length - 1), 1, untried[0]);
  }
  return picked;
}

// ── お知らせ ────────────────────────────────────
function createNotification(n, cb) {
  const rec = {
    id: 'n' + Date.now() + Math.random().toString(36).slice(2, 6),
    kind: n.kind || 'system',
    title: n.title || '',
    body: n.body || '',
    audience: n.audience || 'admin',
    audience_key: n.audience_key || '',
    school_code: SCHOOL_CODE,
    actor_name: n.actor_name || '',
    target_name: n.target_name || '',
    before_value: n.before_value || '',
    after_value: n.after_value || '',
    link_type: n.link_type || '',
    link_id: n.link_id || '',
    created_at: new Date().toISOString()
  };
  supabase('POST', 'notifications', rec, (e, d) => { if (cb) cb(e, d); });
}

// 設定値の取得
function getSetting(key, fallback, cb) {
  supabase('GET', 'school_settings?key=eq.' + encodeURIComponent(key), null, (e, rows) => {
    if (Array.isArray(rows) && rows.length && rows[0].value) cb(rows[0].value);
    else cb(fallback);
  });
}

// 名簿の「種別」の表記ゆれを吸収する
function normType(t) {
  const s = String(t || '').trim();
  if (/^(class|クラス|学級)$/i.test(s)) return 'class';
  if (/^(teacher|先生|教職員|教員|職員|教師|スタッフ)$/i.test(s)) return 'teacher';
  if (/^(student|児童|生徒)$/i.test(s)) return 'student';
  return s;
}
// 「-」などはクラス指定なしとして扱う
function normClassCode(v) {
  const s = String(v || '').trim();
  if (/^[-－ー‐–—]$|^なし$|^無$/.test(s)) return '';
  return s;
}

function genAccountId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 紛らわしい文字を除外
  let id = '';
  for (let i = 0; i < 8; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

function supabase(method, path, body, callback) {
  const data = body ? JSON.stringify(body) : null;
  const options = {
    hostname: SUPABASE_URL.replace('https://', ''),
    path: '/rest/v1/' + path,
    method: method,
    headers: {
      'apikey': SUPABASE_SECRET_KEY,
      'Authorization': 'Bearer ' + SUPABASE_SECRET_KEY,
      'Content-Type': 'application/json',
    }
  };
  if (method === 'POST' || method === 'PATCH') options.headers['Prefer'] = 'return=representation';
  if (data) options.headers['Content-Length'] = Buffer.byteLength(data);
  const req = https.request(options, (res) => {
    // バイト列のまま貯め、受信完了後に一度だけ UTF-8 へ変換する。
    // チャンクの境目で日本語や絵文字が分断されるのを防ぐため。
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk));
    res.on('end', () => {
      const d = Buffer.concat(chunks).toString('utf8');
      try { callback(null, JSON.parse(d || '[]'), res.statusCode); }
      catch(e) { callback(null, d, res.statusCode); }
    });
  });
  req.on('error', callback);
  if (data) req.write(data);
  req.end();
}

// 返事に、保存してあるパスワードのハッシュ（scrypt$…）とQRログインの鍵（login_key）が出ないようにする。
// 代わりに has_password（発行済みか）だけを残す。発行したその場で見せるパスワード（ハッシュでないもの）はそのまま。
function _scrubSecrets(k, v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const hashed = typeof v.password === 'string' && v.password.indexOf('scrypt$') === 0;
    if (hashed || Object.prototype.hasOwnProperty.call(v, 'login_key')) {
      const o = Object.assign({}, v);
      if (hashed) { delete o.password; o.has_password = true; }
      delete o.login_key;
      return o;
    }
  }
  return v;
}
function sendJSON(res, data, status) {
  // charset を明示しないとブラウザ側の推測で化けることがある
  res.writeHead(status || 200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data, _scrubSecrets));
}

function readBody(req, callback) {
  // chunk.toString() を逐次呼ぶと、マルチバイト文字が
  // チャンク境界で壊れる。Buffer のまま連結してから変換する。
  const chunks = [];
  req.on('data', chunk => { chunks.push(chunk); });
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    try { callback(null, JSON.parse(body)); }
    catch(e) { callback(e); }
  });
}

// そのクラスを扱えるか：学校コードの管理者、管理者権限のある先生、そのクラスの担当の先生
function canManageClass(body, classCode, cb) {
  if (body.school_code && body.school_code === SCHOOL_CODE) { cb(true); return; }
  if (!body.actor_id) { cb(false, 'unauthorized'); return; }
  supabase('GET', 'teachers?id=eq.' + encodeURIComponent(body.actor_id), null, (e, trs) => {
    const me = (Array.isArray(trs) && trs.length) ? trs[0] : null;
    if (!me) { cb(false, 'unauthorized'); return; }
    if (me.is_admin === true || /校長|教頭|副校長|管理者/.test(String(me.role || ''))) { cb(true); return; }
    supabase('GET', 'teacher_classes?teacher_id=eq.' + encodeURIComponent(me.id) + '&class_code=eq.' + encodeURIComponent(classCode), null, (e2, tc) => {
      cb(!!((Array.isArray(tc) && tc.length) || me.class_code === classCode));
    });
  });
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // index.html
  if (req.method === 'GET' && req.url === '/') {
    fs.readFile(path.join(__dirname, 'index.html'), 'utf8', (err, data) => {
      if (err) { res.writeHead(500); res.end('Error'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }

  // ── クラス管理 ──────────────────────────────

  // クラス一覧取得（学校コードで認証）
  if (req.method === 'GET' && req.url.startsWith('/api/classes')) {
    const params = new URL(req.url, 'http://x').searchParams;
    const schoolCode = params.get('school_code');
    const classCode = params.get('class_code');
    if (classCode) {
      // 特定クラスを取得（class_codeで）
      supabase('GET', 'classes?class_code=eq.'+encodeURIComponent(classCode), null, (err, data) => {
        sendJSON(res, Array.isArray(data) && data.length ? data[0] : null);
      });
    } else if (schoolCode && schoolCode === SCHOOL_CODE) {
      // 学校全体のクラス一覧
      supabase('GET', 'classes?school_code=eq.'+encodeURIComponent(schoolCode)+'&order=created_at.asc', null, (err, data) => {
        sendJSON(res, data || []);
      });
    } else {
      sendJSON(res, { error: 'unauthorized' }, 403);
    }
    return;
  }

  // クラス作成（学校管理者用）
  if (req.method === 'POST' && req.url === '/api/classes') {
    readBody(req, (err, body) => {
      if (err || body.school_code !== SCHOOL_CODE) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      const cls = {
        id: 'cls' + Date.now(),
        account_id: body.account_id || genAccountId(),
        name: body.name || 'クラス',
        school_code: SCHOOL_CODE,
        class_code: body.class_code,
        teacher_password: body.teacher_password,
      };
      supabase('POST', 'classes', cls, (err, data) => {
        sendJSON(res, { ok: true, class: Array.isArray(data) ? data[0] : data });
      });
    });
    return;
  }

  // クラスの中身を数える（削除前の確認に使う）
  if (req.method === 'GET' && req.url.startsWith('/api/classes/summary/')) {
    const code = decodeURIComponent(req.url.split('/')[4].split('?')[0]);
    supabase('GET', 'students?class_code=eq.'+encodeURIComponent(code), null, (e1, studs) => {
      const students = Array.isArray(studs) ? studs : [];
      supabase('GET', 'reports?select=id&class_code=eq.'+encodeURIComponent(code), null, (e2, reps) => {
        const reports = Array.isArray(reps) ? reps : [];
        supabase('GET', 'teacher_classes?class_code=eq.'+encodeURIComponent(code), null, (e3, tchs) => {
          sendJSON(res, {
            students: students.length,
            reports: reports.length,
            teachers: Array.isArray(tchs) ? tchs.length : 0,
            student_names: students.slice(0, 30).map(s => s.name)
          });
        });
      });
    });
    return;
  }

  // クラス削除
  // mode: 'class_only'（既定）… クラスの枠だけ消す。児童とレポートは残す。
  //       'with_students' … 児童・在籍・レポートもまとめて消す。
  if (req.method === 'DELETE' && req.url.startsWith('/api/classes/')) {
    const code = decodeURIComponent(req.url.split('/')[3].split('?')[0]);
    const params = new URL(req.url, 'http://x').searchParams;
    const schoolCode = params.get('school_code');
    const mode = params.get('mode') || 'class_only';
    const confirmName = params.get('confirm') || '';

    if (schoolCode !== SCHOOL_CODE) { sendJSON(res, { error: 'unauthorized' }, 403); return; }

    supabase('GET', 'classes?class_code=eq.'+encodeURIComponent(code), null, (e0, rows) => {
      const cls = (Array.isArray(rows) && rows.length) ? rows[0] : null;
      if (!cls) { sendJSON(res, { error: 'クラスが見つかりません' }, 404); return; }

      // まとめて消す場合はクラス名の一致を確認する（誤操作を防ぐ）
      if (mode === 'with_students' && confirmName !== cls.name) {
        sendJSON(res, { error: 'クラス名が一致しません' }, 400); return;
      }

      const finish = (detail) => {
        createNotification({
          kind: 'system',
          title: 'クラス「' + cls.name + '」を削除しました',
          body: detail,
          audience: 'admin',
          actor_name: '管理者'
        }, () => sendJSON(res, { ok: true, mode: mode, detail: detail }));
      };

      if (mode === 'with_students') {
        // 児童・在籍・レポート・先生・クラスの順に消す
        supabase('GET', 'students?select=id&class_code=eq.'+encodeURIComponent(code), null, (e1, studs) => {
          const ids = (Array.isArray(studs) ? studs : []).map(s => s.id);
          const delEnroll = (cb) => {
            if (!ids.length) { cb(); return; }
            let done = 0;
            ids.forEach(sid => {
              supabase('DELETE', 'enrollments?student_id=eq.'+encodeURIComponent(sid), null, () => {
                done++; if (done === ids.length) cb();
              });
            });
          };
          delEnroll(() => {
            supabase('DELETE', 'reports?class_code=eq.'+encodeURIComponent(code), null, () => {
              supabase('DELETE', 'students?class_code=eq.'+encodeURIComponent(code), null, () => {
                supabase('DELETE', 'teacher_classes?class_code=eq.'+encodeURIComponent(code), null, () => {
                  supabase('DELETE', 'classes?class_code=eq.'+encodeURIComponent(code), null, () => {
                    finish('児童' + ids.length + '人とそのレポートもあわせて削除しました');
                  });
                });
              });
            });
          });
        });
      } else {
        // クラスの枠だけ消す。児童とレポートは残し、所属だけ外す。
        supabase('PATCH', 'students?class_code=eq.'+encodeURIComponent(code),
          { class_code: '', class_id: null }, () => {
          supabase('DELETE', 'teacher_classes?class_code=eq.'+encodeURIComponent(code), null, () => {
            supabase('DELETE', 'classes?class_code=eq.'+encodeURIComponent(code), null, () => {
              finish('児童とレポートは残し、クラスの所属のみ外しました');
            });
          });
        });
      }
    });
    return;
  }

  // 児童のクラスをまとめて変更する（既存児童の割り振り）
  if (req.method === 'POST' && req.url === '/api/students/assign') {
    readBody(req, (err, body) => {
      if (err || body.school_code !== SCHOOL_CODE) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      const ids = Array.isArray(body.student_ids) ? body.student_ids : [];
      const code = body.class_code || '';          // 空文字なら所属を外す
      const year = parseYear(body.year);
      if (!ids.length) { sendJSON(res, { ok: true, moved: 0 }); return; }

      const apply = (classId, className) => {
        let done = 0;
        ids.forEach(sid => {
          supabase('PATCH', 'students?id=eq.'+encodeURIComponent(sid),
            { class_code: code, class_id: classId }, () => {
            // その年度の在籍も合わせる
            supabase('GET', 'enrollments?student_id=eq.'+encodeURIComponent(sid)+'&year=eq.'+year, null, (e, rows) => {
              const after = () => {
                done++;
                if (done === ids.length) {
                  createNotification({
                    kind: 'system',
                    title: '児童' + ids.length + '人のクラスを変更しました',
                    body: code ? ('移動先：' + (className || code)) : 'クラスの所属を外しました',
                    audience: 'admin',
                    actor_name: body.actor_name || '管理者'
                  }, () => sendJSON(res, { ok: true, moved: ids.length }));
                }
              };
              if (Array.isArray(rows) && rows.length) {
                supabase('PATCH', 'enrollments?id=eq.'+encodeURIComponent(rows[0].id),
                  { class_code: code, class_id: classId }, after);
              } else if (code) {
                supabase('POST', 'enrollments', {
                  id: 'e' + sid + '_' + year, student_id: sid, year: year,
                  class_code: code, class_id: classId, grade: '', seq: null, role: ''
                }, after);
              } else { after(); }
            });
          });
        });
      };

      if (!code) { apply(null, ''); return; }
      supabase('GET', 'classes?class_code=eq.'+encodeURIComponent(code), null, (e, rows) => {
        const cls = (Array.isArray(rows) && rows.length) ? rows[0] : null;
        if (!cls) { sendJSON(res, { error: 'クラスが見つかりません' }, 404); return; }
        apply(cls.id, cls.name);
      });
    });
    return;
  }

  // クラスコード認証（児童・先生共通）
  if (req.method === 'POST' && req.url === '/api/verify') {
    readBody(req, (err, body) => {
      if (err) { res.writeHead(400); res.end(); return; }
      supabase('GET', 'classes?class_code=eq.'+encodeURIComponent(body.code), null, (err, data) => {
        const cls = Array.isArray(data) && data.length ? data[0] : null;
        sendJSON(res, { ok: !!cls, class: cls });
      });
    });
    return;
  }

  // 先生認証（teachersテーブル＋classesテーブル両対応）
  if (req.method === 'POST' && req.url === '/api/teacher-login') {
    readBody(req, (err, body) => {
      if (err) { res.writeHead(400); res.end(); return; }
      const { account_id, password } = body;
      if (!account_id) { sendJSON(res, { ok: false }); return; }
      supabase('GET', 'teachers?account_id=eq.'+encodeURIComponent(account_id), null, (err, tData) => {
        const found = Array.isArray(tData) && tData.length ? tData[0] : null;
        if (!found || !verifyPassword(found.password, password)) { sendJSON(res, { ok: false }); return; }
        // まだ平文で保存されていたら、安全な形に置きかえる
        if (!isHashed(found.password)) {
          supabase('PATCH', 'teachers?id=eq.'+encodeURIComponent(found.id), { password: hashPassword(password) }, () => {});
        }
        const teacher = stripPw(found);

        const roleAdmin = /校長|教頭|副校長|管理者/.test(String(teacher.role || ''));
        const isAdmin = teacher.is_admin === true || roleAdmin;

        // 担当クラス（複数）を teacher_classes から取る
        supabase('GET', 'teacher_classes?teacher_id=eq.'+encodeURIComponent(teacher.id), null, (e, tcRows) => {
          let codes = (Array.isArray(tcRows) ? tcRows : []).map(r => r.class_code);
          // 移行前の保険：teacher_classes が空でも class_code があれば使う
          if (!codes.length && teacher.class_code) codes = [teacher.class_code];

          if (!codes.length) {
            sendJSON(res, { ok: true, classes: [], teacher, is_admin: isAdmin, school_code: SCHOOL_CODE });
            return;
          }
          // クラス情報をまとめて取得
          supabase('GET', 'classes', null, (e2, allCls) => {
            const map = {};
            (Array.isArray(allCls) ? allCls : []).forEach(c => { map[c.class_code] = c; });
            const classes = codes.map(cd => map[cd] || { class_code: cd, name: cd }).filter(Boolean);
            sendJSON(res, { ok: true, classes, teacher, is_admin: isAdmin, school_code: SCHOOL_CODE });
          });
        });
      });
    });
    return;
  }

  // 先生一覧取得
  if (req.method === 'GET' && req.url.startsWith('/api/teachers')) {
    const params = new URL(req.url, 'http://x').searchParams;
    const classCode = params.get('class_code');
    const schoolCode = params.get('school_code');
    if (schoolCode && schoolCode === SCHOOL_CODE) {
      supabase('GET', 'teachers?school_code=eq.'+encodeURIComponent(schoolCode)+'&order=created_at.asc', null, (err, data) => {
        sendJSON(res, (Array.isArray(data) ? data : []).map(stripPw));
      });
    } else if (classCode) {
      supabase('GET', 'teachers?class_code=eq.'+encodeURIComponent(classCode)+'&order=created_at.asc', null, (err, data) => {
        sendJSON(res, (Array.isArray(data) ? data : []).map(stripPw));
      });
    } else {
      sendJSON(res, { error: 'unauthorized' }, 403);
    }
    return;
  }

  // 先生登録
  if (req.method === 'POST' && req.url === '/api/teachers') {
    readBody(req, (err, body) => {
      if (err || body.school_code !== SCHOOL_CODE) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      const teacher = {
        id: 't' + Date.now(),
        account_id: body.account_id || genAccountId(),
        name: body.name,
        yomi: body.yomi || '',
        role: body.role || '',
        class_code: body.class_code,
        school_code: SCHOOL_CODE,
        password: '',
      };
      const initialPw = body.password || genPassword();
      teacher.password = hashPassword(initialPw);
      supabase('POST', 'teachers', teacher, (err, data) => {
        data = Array.isArray(data) ? data.map(stripPw) : stripPw(data);
        // 担当クラスにも紐づける
        if (teacher.class_code) {
          supabase('POST', 'teacher_classes', {
            id: 'tc_' + teacher.id + '_' + teacher.class_code,
            teacher_id: teacher.id, class_code: teacher.class_code
          }, () => sendJSON(res, { ok: true, teacher: Array.isArray(data) ? data[0] : data, initial_password: initialPw }));
        } else {
          sendJSON(res, { ok: true, teacher: Array.isArray(data) ? data[0] : data, initial_password: initialPw });
        }
      });
    });
    return;
  }

  // 先生が自分のパスワードを変える。今のパスワードが合っているときだけ変える
  if (req.method === 'POST' && req.url === '/api/teachers/password') {
    readBody(req, (err, body) => {
      if (err || !body.teacher_id || !body.current || !body.next) { sendJSON(res, { ok: false, error: '入力が足りません' }, 400); return; }
      const next = String(body.next);
      if (next.length < 8) { sendJSON(res, { ok: false, error: 'パスワードは8文字以上にしてください' }, 400); return; }
      supabase('GET', 'teachers?id=eq.'+encodeURIComponent(body.teacher_id), null, (e, rows) => {
        const t = Array.isArray(rows) && rows.length ? rows[0] : null;
        if (!t || !verifyPassword(t.password, body.current)) { sendJSON(res, { ok: false, error: '今のパスワードが違います' }, 403); return; }
        supabase('PATCH', 'teachers?id=eq.'+encodeURIComponent(t.id), { password: hashPassword(next) }, (e2, d2, st) => {
          if (e2 || (st && st >= 400)) { sendJSON(res, { ok: false, error: '保存できませんでした' }, 500); return; }
          sendJSON(res, { ok: true });
        });
      });
    });
    return;
  }

  // 先生削除
  // あるクラスの担当先生一覧（teacher_classes 経由）
  if (req.method === 'GET' && req.url.startsWith('/api/class-teachers/')) {
    const code = decodeURIComponent(req.url.split('/')[3].split('?')[0]);
    supabase('GET', 'teacher_classes?class_code=eq.'+encodeURIComponent(code), null, (e, tc) => {
      const ids = (Array.isArray(tc) ? tc : []).map(r => r.teacher_id);
      if (!ids.length) { sendJSON(res, []); return; }
      supabase('GET', 'teachers?id=in.('+ids.map(encodeURIComponent).join(',')+')', null, (e2, tchs) => {
        sendJSON(res, (Array.isArray(tchs) ? tchs : []).map(stripPw));
      });
    });
    return;
  }

  // 先生の担当クラスを追加／削除する
  // action: 'add' | 'remove'
  if (req.method === 'POST' && req.url === '/api/teacher-classes') {
    readBody(req, (err, body) => {
      if (err || body.school_code !== SCHOOL_CODE) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      const tid = body.teacher_id, code = body.class_code, action = body.action || 'add';
      if (!tid || !code) { sendJSON(res, { error: 'bad request' }, 400); return; }
      if (action === 'remove') {
        supabase('DELETE', 'teacher_classes?teacher_id=eq.'+encodeURIComponent(tid)+'&class_code=eq.'+encodeURIComponent(code), null, () => {
          sendJSON(res, { ok: true });
        });
      } else {
        // 既にあるか確認してから追加
        supabase('GET', 'teacher_classes?teacher_id=eq.'+encodeURIComponent(tid)+'&class_code=eq.'+encodeURIComponent(code), null, (e, rows) => {
          if (Array.isArray(rows) && rows.length) { sendJSON(res, { ok: true, already: true }); return; }
          supabase('POST', 'teacher_classes', {
            id: 'tc_' + tid + '_' + code + '_' + Date.now().toString(36),
            teacher_id: tid, class_code: code
          }, () => {
            // 主たるクラスが未設定なら、この機会に埋めておく
            supabase('GET', 'teachers?id=eq.'+encodeURIComponent(tid), null, (e2, tr) => {
              const t = (Array.isArray(tr) && tr.length) ? tr[0] : null;
              if (t && !t.class_code) {
                supabase('PATCH', 'teachers?id=eq.'+encodeURIComponent(tid), { class_code: code }, () => sendJSON(res, { ok: true }));
              } else {
                sendJSON(res, { ok: true });
              }
            });
          });
        });
      }
    });
    return;
  }

  // 管理者権限の付け外し
  // 実行できるのは、学校コードを知っている管理者か、
  // すでに管理者権限を持っている先生のみ。
  if (req.method === 'POST' && req.url === '/api/teachers/admin') {
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const targetId = body.teacher_id;
      const value = !!body.is_admin;
      if (!targetId) { sendJSON(res, { error: 'bad request' }, 400); return; }

      const apply = (actorName) => {
        supabase('GET', 'teachers?id=eq.'+encodeURIComponent(targetId), null, (e, rows) => {
          const t = (Array.isArray(rows) && rows.length) ? rows[0] : null;
          if (!t) { sendJSON(res, { error: '先生が見つかりません' }, 404); return; }
          supabase('PATCH', 'teachers?id=eq.'+encodeURIComponent(targetId), { is_admin: value }, () => {
            createNotification({
              kind: 'system',
              title: t.name + '先生の管理者権限を' + (value ? '付与' : '解除') + 'しました',
              body: value ? '管理者画面を使えるようになりました' : '管理者画面を使えなくなりました',
              audience: 'admin',
              actor_name: actorName || '管理者',
              target_name: t.name
            }, () => sendJSON(res, { ok: true, is_admin: value }));
          });
        });
      };

      // 学校コードを持っているなら管理者とみなす
      if (body.school_code === SCHOOL_CODE) { apply(body.actor_name || '管理者'); return; }

      // そうでなければ、操作者自身が管理者権限を持っているか確かめる
      if (!body.actor_id) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      supabase('GET', 'teachers?id=eq.'+encodeURIComponent(body.actor_id), null, (e, rows) => {
        const me = (Array.isArray(rows) && rows.length) ? rows[0] : null;
        const roleAdmin = me && /校長|教頭|副校長|管理者/.test(String(me.role || ''));
        if (!me || !(me.is_admin === true || roleAdmin)) {
          sendJSON(res, { error: '権限がありません' }, 403); return;
        }
        apply(me.name);
      });
    });
    return;
  }

  // 先生の情報更新（所属クラスの割り当てなど）
  if (req.method === 'PUT' && req.url.startsWith('/api/teachers/')) {
    const id = req.url.split('/')[3].split('?')[0];
    readBody(req, (err, body) => {
      if (err || body.school_code !== SCHOOL_CODE) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      const upd = {};
      if (body.class_code !== undefined) upd.class_code = body.class_code;
      if (body.name !== undefined) upd.name = body.name;
      if (body.yomi !== undefined) upd.yomi = body.yomi;
      if (body.role !== undefined) upd.role = body.role;
      // パスワードの再設定：body.reset_password が true なら新しく発行、body.password があればそれを使う
      let newPw = null;
      if (body.reset_password === true) newPw = genPassword();
      else if (body.password) newPw = String(body.password);
      if (newPw) upd.password = hashPassword(newPw);
      if (!Object.keys(upd).length) { sendJSON(res, { ok: true, changed: 0 }); return; }
      supabase('PATCH', 'teachers?id=eq.'+encodeURIComponent(id), upd, (e, d, st) => {
        if (e || (st && st >= 400)) { sendJSON(res, { ok: false, error: '保存できませんでした' }, 500); return; }
        sendJSON(res, newPw ? { ok: true, new_password: newPw } : { ok: true });
      });
    });
    return;
  }

  if (req.method === 'DELETE' && req.url.startsWith('/api/teachers/')) {
    const id = req.url.split('/')[3];
    readBody(req, (err, body) => {
      if (err || !body || body.school_code !== SCHOOL_CODE) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      supabase('DELETE', 'teachers?id=eq.'+id, null, (err, data) => {
        sendJSON(res, { ok: true });
      });
    });
    return;
  }

  // 学校管理者認証
  if (req.method === 'POST' && req.url === '/api/admin-login') {
    readBody(req, (err, body) => {
      if (err) { res.writeHead(400); res.end(); return; }
      sendJSON(res, { ok: body.school_code === SCHOOL_CODE });
    });
    return;
  }

  // ── 児童管理 ──────────────────────────────

  // 児童登録・取得
  if (req.method === 'POST' && req.url === '/api/students') {
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      const classCode = body.code;
      // クラスを確認
      supabase('GET', 'classes?class_code=eq.'+encodeURIComponent(classCode), null, (err, clsData) => {
        const cls = Array.isArray(clsData) && clsData.length ? clsData[0] : null;
        if (!cls) { sendJSON(res, { error: 'invalid class' }, 403); return; }
        // 既存チェック（名前またはふりがなで検索）
        supabase('GET', 'students?class_code=eq.'+encodeURIComponent(classCode)+'&name=eq.'+encodeURIComponent(body.name), null, (err, rows) => {
          if (rows && rows.length > 0) {
            sendJSON(res, { student: rows[0] }); return;
          }
          // ふりがなでも検索
          supabase('GET', 'students?class_code=eq.'+encodeURIComponent(classCode)+'&yomi=eq.'+encodeURIComponent(body.name), null, (err, rows2) => {
            if (rows2 && rows2.length > 0) {
              sendJSON(res, { student: rows2[0] }); return;
            }
            {
            const id = 's' + Date.now();
            supabase('POST', 'students', {
              id,
              account_id: body.account_id || genAccountId(),
              name: body.name,
              yomi: body.yomi || '',
              role: body.role || '',
              seq: body.seq || null,
              class_code: classCode,
              class_id: cls.id
            }, (err, data) => {
              sendJSON(res, { student: Array.isArray(data) ? data[0] : data });
            });
            }
          });
        });
      });
    });
    return;
  }

  // 児童のパスワードを発行する（先生・管理者）。
  // body: { class_code, mode: 'missing'（まだない児童だけ）| 'all'（全員を新しく）| 'one'（student_id の1人）, student_id, actor_id, school_code }
  // 新しく発行した児童は、QRログインカードの鍵も新しくなる（前のパスワードとカードは使えなくなる）。
  // パスワードは元に戻せない形（scrypt）で保存し、返すのはこの1回だけ。
  if (req.method === 'POST' && req.url === '/api/students/password') {
    readBody(req, (err, body) => {
      if (err || !body.class_code) { sendJSON(res, { error: 'bad request' }, 400); return; }
      canManageClass(body, body.class_code, (ok, why) => {
        if (!ok) { sendJSON(res, { error: why || 'このクラスの児童は変えられません' }, 403); return; }
        supabase('GET', 'students?select=id,name,account_id,password,class_code&class_code=eq.' + encodeURIComponent(body.class_code), null, (e, sts) => {
          let list = Array.isArray(sts) ? sts : [];
          if (body.mode === 'one') list = list.filter(s => s.id === body.student_id);
          else if (body.mode !== 'all') list = list.filter(s => !s.password);
          if (!list.length) { sendJSON(res, { ok: true, issued: [] }); return; }
          const issued = []; let left = list.length, failed = 0;
          list.forEach(s => {
            const pw = genKidPassword();
            supabase('PATCH', 'students?id=eq.' + encodeURIComponent(s.id), { password: hashPassword(pw), login_key: genLoginKey() }, (e2, d2, st) => {
              if (e2 || (st && st >= 400)) failed++;
              else issued.push({ id: s.id, name: s.name, account_id: s.account_id, password: pw });
              if (--left === 0) sendJSON(res, failed && !issued.length ? { error: '保存できませんでした。SQL（列の追加）を実行したか確かめてください' } : { ok: true, issued, failed });
            });
          });
        });
      });
    });
    return;
  }
  // QRログインカードの鍵（先生・管理者がカードを印刷するとき）。鍵がない児童には作る
  if (req.method === 'POST' && req.url === '/api/students/card-keys') {
    readBody(req, (err, body) => {
      if (err || !body.class_code) { sendJSON(res, { error: 'bad request' }, 400); return; }
      canManageClass(body, body.class_code, (ok, why) => {
        if (!ok) { sendJSON(res, { error: why || 'このクラスのカードは作れません' }, 403); return; }
        supabase('GET', 'students?select=id,login_key&class_code=eq.' + encodeURIComponent(body.class_code), null, (e, sts) => {
          if (!Array.isArray(sts)) { sendJSON(res, { error: '読み込めませんでした。SQL（列の追加）を実行したか確かめてください' }, 500); return; }
          const keys = {}; const need = [];
          sts.forEach(s => { if (s.login_key) keys[s.id] = s.login_key; else need.push(s.id); });
          if (!need.length) { sendJSON(res, { ok: true, keys }); return; }
          let left = need.length;
          need.forEach(id => {
            const k = genLoginKey();
            supabase('PATCH', 'students?id=eq.' + encodeURIComponent(id), { login_key: k }, (e2, d2, st) => {
              if (!(e2 || (st && st >= 400))) keys[id] = k;
              if (--left === 0) sendJSON(res, { ok: true, keys });
            });
          });
        });
      });
    });
    return;
  }

  // 児童ログイン（クラスコード＋アカウントID＋名前の3つで認証）
  if (req.method === 'POST' && req.url === '/api/students/login') {
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const { account_id, name, code } = body;
      const qrKey = body.key ? String(body.key) : '';
      if (!account_id || !code || (!name && !qrKey)) {
        sendJSON(res, { error: 'missing fields' }, 400); return;
      }
      // クラスコード＋アカウントIDで検索
      supabase('GET',
        'students?account_id=eq.'+encodeURIComponent(account_id)+'&class_code=eq.'+encodeURIComponent(code),
        null, (err, data) => {
          const student = Array.isArray(data) && data.length ? data[0] : null;
          if (!student) { sendJSON(res, { student: null }); return; }
          // QRログインカード：クラスコード＋アカウントID＋カードの鍵
          if (qrKey) {
            sendJSON(res, (student.login_key && sameSecret(student.login_key, qrKey)) ? { student } : { student: null, card_expired: true });
            return;
          }
          // 名前照合（空白の全角/半角/なしを吸収）
          function normalizeName(s) {
            if (!s) return '';
            return s
              .replace(/　/g, '') // 全角スペース除去
              .replace(/\s+/g, '')    // 半角スペース・空白除去
              .toLowerCase();
          }
          const inputNorm = normalizeName(name);
          const nameMatch = normalizeName(student.name) === inputNorm
                         || normalizeName(student.yomi) === inputNorm;
          if (nameMatch) {
            // パスワードを発行済みの児童は、パスワードも確かめる（まだ発行していない児童は、今までどおり3つで入れる）
            if (student.password) {
              if (!body.password) { sendJSON(res, { student: null, need_password: true }); return; }
              if (!verifyPassword(student.password, String(body.password).trim().toLowerCase())) { sendJSON(res, { student: null, wrong_password: true }); return; }
            }
            sendJSON(res, { student });
          } else {
            sendJSON(res, { student: null });
          }
        }
      );
    });
    return;
  }

  // 個別児童取得
  if (req.method === 'GET' && req.url.match(/^\/api\/students\/[^?]+(\?.*)?$/)) {
    const id = req.url.split('/')[3].split('?')[0];
    const code = new URL(req.url, 'http://x').searchParams.get('code');
    supabase('GET', 'students?id=eq.'+id, null, (err, data) => {
      sendJSON(res, Array.isArray(data) && data.length ? data[0] : {});
    });
    return;
  }

  // 全児童取得（先生・クラス別）※年度の在籍で絞る
  if (req.method === 'GET' && req.url.startsWith('/api/students')) {
    const params = new URL(req.url, 'http://x').searchParams;
    const code = params.get('code');
    const schoolCode = params.get('school_code');
    const year = parseYear(params.get('year'));

    // 在籍（enrollments）と児童（students）を結合して返す
    function withEnrollments(enrollPath, fallback) {
      supabase('GET', enrollPath, null, (err, enrolls) => {
        if (!Array.isArray(enrolls) || !enrolls.length) {
          // 在籍データがない年度は空（ただし移行前の互換として fallback）
          if (fallback) { fallback(); return; }
          sendJSON(res, []); return;
        }
        supabase('GET', 'students?order=created_at.asc', null, (err2, studs) => {
          const byId = {};
          (studs || []).forEach(s => { byId[s.id] = s; });
          const merged = enrolls.map(e => {
            const s = byId[e.student_id];
            if (!s) return null;
            return Object.assign({}, s, {
              class_code: e.class_code,
              class_id:   e.class_id,
              grade:      e.grade || s.grade || '',
              seq:        (e.seq !== null && e.seq !== undefined) ? e.seq : s.seq,
              role:       e.role || s.role || '',
              year:       e.year
            });
          }).filter(Boolean);
          sendJSON(res, merged);
        });
      });
    }

    if (schoolCode && schoolCode === SCHOOL_CODE) {
      withEnrollments('enrollments?year=eq.'+year+'&order=seq.asc',
        () => supabase('GET', 'students?order=created_at.asc', null, (e, d) => sendJSON(res, d || [])));
    } else if (code) {
      withEnrollments('enrollments?year=eq.'+year+'&class_code=eq.'+encodeURIComponent(code)+'&order=seq.asc',
        () => supabase('GET', 'students?class_code=eq.'+encodeURIComponent(code)+'&order=created_at.asc', null, (e, d) => sendJSON(res, d || [])));
    } else {
      sendJSON(res, { error: 'unauthorized' }, 403);
    }
    return;
  }

  // ── 在籍・年度管理 ──────────────────────────────

  // 利用可能な年度一覧
  if (req.method === 'GET' && req.url.startsWith('/api/years')) {
    supabase('GET', 'enrollments?select=year', null, (err, data) => {
      const set = {};
      (data || []).forEach(r => { if (r.year) set[r.year] = true; });
      const years = Object.keys(set).map(Number).sort((a,b) => b - a);
      if (!years.length) years.push(currentYear());
      sendJSON(res, { years, current: currentYear() });
    });
    return;
  }

  // 進級処理（次年度の在籍を作る）
  if (req.method === 'POST' && req.url === '/api/enrollments/promote') {
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      if (body.school_code !== SCHOOL_CODE) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      const fromYear = parseYear(body.from_year);
      const toYear   = parseYear(body.to_year);
      // 学年を1つ進める
      const nextGrade = (g) => {
        const m = String(g || '').match(/^(小|中)(\d)$/);
        if (!m) return g || '';
        const kind = m[1], n = parseInt(m[2], 10);
        if (kind === '小') return n < 6 ? '小' + (n + 1) : '中1';
        return n < 3 ? '中' + (n + 1) : '';  // 中3は卒業
      };
      supabase('GET', 'enrollments?year=eq.'+fromYear, null, (err2, rows) => {
        if (!Array.isArray(rows) || !rows.length) { sendJSON(res, { ok: true, created: 0 }); return; }
        const targets = rows.map(r => ({ r, g: nextGrade(r.grade) })).filter(x => x.g); // 卒業者は除外
        let done = 0, created = 0;
        if (!targets.length) { sendJSON(res, { ok: true, created: 0, graduated: rows.length }); return; }
        targets.forEach(({ r, g }) => {
          const rec = {
            id: 'e' + r.student_id + '_' + toYear,
            student_id: r.student_id,
            year: toYear,
            class_code: r.class_code,   // クラスは名簿読み込みで上書きする前提
            class_id: r.class_id,
            grade: g,
            seq: r.seq,
            role: r.role || ''
          };
          supabase('POST', 'enrollments', rec, () => {
            created++; done++;
            if (done === targets.length) {
              sendJSON(res, { ok: true, created, graduated: rows.length - targets.length });
            }
          });
        });
      });
    });
    return;
  }

  // 在籍の個別登録・更新（非常用の手入力）
  if (req.method === 'POST' && req.url === '/api/enrollments') {
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const year = parseYear(body.year);
      const rec = {
        id: 'e' + body.student_id + '_' + year,
        student_id: body.student_id,
        year: year,
        class_code: body.class_code || '',
        class_id: body.class_id || null,
        grade: body.grade || '',
        seq: body.seq || null,
        role: body.role || ''
      };
      // 既存があれば更新、なければ作成
      supabase('GET', 'enrollments?student_id=eq.'+encodeURIComponent(body.student_id)+'&year=eq.'+year, null, (e, rows) => {
        if (Array.isArray(rows) && rows.length) {
          supabase('PATCH', 'enrollments?id=eq.'+encodeURIComponent(rows[0].id), {
            class_code: rec.class_code, class_id: rec.class_id,
            grade: rec.grade, seq: rec.seq, role: rec.role
          }, (e2, d) => sendJSON(res, { ok: true, updated: true }));
        } else {
          supabase('POST', 'enrollments', rec, (e2, d) => sendJSON(res, { ok: true, created: true }));
        }
      });
    });
    return;
  }

  // 児童情報更新
  if (req.method === 'PUT' && req.url.startsWith('/api/students/')) {
    const id = req.url.split('/')[3].split('?')[0];
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const byAdmin = body.school_code === SCHOOL_CODE;

      // 変更前の値を取っておく（通知の履歴に使う）
      supabase('GET', 'students?id=eq.'+id, null, (e0, before) => {
        const prev = (Array.isArray(before) && before.length) ? before[0] : {};
        const updates = {};
        const changes = [];   // {label, from, to}

        // 先生が変更できる項目
        if (body.name !== undefined && body.name !== prev.name) {
          updates.name = body.name;
          changes.push({ label: '氏名', from: prev.name || '', to: body.name });
        }
        if (body.yomi !== undefined && body.yomi !== prev.yomi) {
          updates.yomi = body.yomi;
          changes.push({ label: 'ふりがな', from: prev.yomi || '', to: body.yomi });
        }
        if (body.seq !== undefined && String(body.seq) !== String(prev.seq)) {
          updates.seq = body.seq;
          changes.push({ label: '出席番号', from: String(prev.seq || ''), to: String(body.seq || '') });
        }

        // 管理者のみ変更できる項目
        if (byAdmin) {
          if (body.account_id !== undefined && body.account_id !== prev.account_id) {
            updates.account_id = body.account_id;
            changes.push({ label: 'アカウントID', from: prev.account_id || '', to: body.account_id });
          }
          if (body.class_code !== undefined && body.class_code !== prev.class_code) {
            updates.class_code = body.class_code;
            changes.push({ label: 'クラス', from: prev.class_code || '', to: body.class_code });
          }
          if (body.grade !== undefined && body.grade !== prev.grade) {
            updates.grade = body.grade;
            changes.push({ label: '学年', from: prev.grade || '', to: body.grade });
          }
          if (body.grade_lock !== undefined) updates.grade_lock = body.grade_lock;
        } else {
          // 先生からの grade 変更は従来どおり許可（学年設定機能のため）
          if (body.grade !== undefined && body.grade !== prev.grade) {
            updates.grade = body.grade;
            changes.push({ label: '学年', from: prev.grade || '', to: body.grade });
          }
          if (body.grade_lock !== undefined) updates.grade_lock = body.grade_lock;
          // account_id / class_code は無視する
        }

        if (!Object.keys(updates).length) { sendJSON(res, { ok: true, changed: 0 }); return; }

        supabase('PATCH', 'students?id=eq.'+id, updates, (err2) => {
          // 在籍側にも出席番号・学年を反映
          if (updates.seq !== undefined || updates.grade !== undefined) {
            const y = parseYear(body.year);
            supabase('GET', 'enrollments?student_id=eq.'+encodeURIComponent(id)+'&year=eq.'+y, null, (e3, rows) => {
              if (Array.isArray(rows) && rows.length) {
                const u2 = {};
                if (updates.seq !== undefined) u2.seq = updates.seq;
                if (updates.grade !== undefined) u2.grade = updates.grade;
                supabase('PATCH', 'enrollments?id=eq.'+encodeURIComponent(rows[0].id), u2, () => {});
              }
            });
          }

          // 氏名・ふりがな・出席番号が変わったら管理者へ通知
          const notable = changes.filter(x => ['氏名','ふりがな','出席番号','アカウントID','クラス'].indexOf(x.label) >= 0);
          if (!notable.length) { sendJSON(res, { ok: true, changed: changes.length }); return; }

          getSetting('student_edit_audience', 'admin', (aud) => {
            const name = updates.name || prev.name || '児童';
            const detail = notable.map(x => x.label + '「' + (x.from || '（空）') + '」→「' + (x.to || '（空）') + '」').join('\n');
            const base = {
              kind: 'student_edit',
              title: name + 'さんの情報が変更されました',
              body: detail,
              actor_name: body.actor_name || '先生',
              target_name: name,
              before_value: notable.map(x => x.label + ':' + (x.from || '')).join(' / '),
              after_value:  notable.map(x => x.label + ':' + (x.to   || '')).join(' / '),
              link_type: 'student',
              link_id: id
            };
            // 管理者には必ず届ける
            createNotification(Object.assign({}, base, { audience: 'admin' }), () => {});
            if (aud === 'grade' && (updates.grade || prev.grade)) {
              createNotification(Object.assign({}, base, { audience: 'grade', audience_key: updates.grade || prev.grade }), () => {});
            } else if (aud === 'teachers') {
              createNotification(Object.assign({}, base, { audience: 'teachers' }), () => {});
            }
            sendJSON(res, { ok: true, changed: changes.length });
          });
        });
      });
    });
    return;
  }

  // Claude への接続確認（キーが正しく登録されているか）
  if (req.method === 'GET' && req.url.startsWith('/api/claude-check')) {
    if (!process.env.ANTHROPIC_API_KEY) {
      sendJSON(res, { ok: false, message: 'ANTHROPIC_API_KEY が登録されていません。いまは無料モデルで採点しています。' });
      return;
    }
    const model = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
    const post = JSON.stringify({ model, max_tokens: 50,
      messages: [{ role: 'user', content: '「つながりました」とだけ返してください。' }] });
    const t0 = Date.now();
    const r = https.request({
      hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY,
                 'anthropic-version': '2023-06-01', 'Content-Length': Buffer.byteLength(post) }
    }, (ar) => {
      const ch = []; ar.on('data', d => ch.push(d));
      ar.on('end', () => {
        const data = Buffer.concat(ch).toString('utf8');
        let p = null; try { p = JSON.parse(data); } catch (e) {}
        const ok = ar.statusCode < 400 && p && p.type !== 'error';
        sendJSON(res, {
          ok,
          model,
          seconds: ((Date.now() - t0) / 1000).toFixed(1),
          message: ok ? 'Claudeにつながりました。これから採点はClaudeで行います。'
                      : ('つながりませんでした：' + ((p && p.error && p.error.message) || ('HTTP ' + ar.statusCode))),
          reply: ok ? (p.content || []).filter(b => b.type === 'text').map(b => b.text).join('') : ''
        });
      });
    });
    r.on('error', e => sendJSON(res, { ok: false, message: 'つながりませんでした：' + e.message }));
    r.write(post); r.end();
    return;
  }

  // AIモデルの選ばれ方を確認する（速さの実績）
  if (req.method === 'GET' && req.url.startsWith('/api/ai-status')) {
    const rows = Object.keys(modelStats).map(id => Object.assign({ model: id }, modelStats[id]))
      .sort((a, b) => (a.ok ? a.ms : 1e9) - (b.ok ? b.ms : 1e9));
    sendJSON(res, {
      text_models: freeModels.text.length,
      vision_models: freeModels.vision.length,
      next_text: pickModels(false, 2),
      next_vision: pickModels(true, 2),
      stats: rows,
      fixed_model: process.env.AI_MODEL || null
    });
    return;
  }

  // 動作確認用：AI への疎通を1回だけ試す
  if (req.method === 'GET' && req.url.startsWith('/api/ai-check')) {
    const post = JSON.stringify({
      model: process.env.AI_MODEL || 'openrouter/free',
      messages: [{ role: 'user', content: '「OK」とだけ返してください。' }],
      max_tokens: 20
    });
    const r = https.request({
      hostname: 'openrouter.ai', path: '/api/v1/chat/completions', method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + OPENROUTER_API_KEY,
        'HTTP-Referer': 'https://manabimap.onrender.com',
        'X-Title': 'ManabiMap',
        'Content-Length': Buffer.byteLength(post)
      }
    }, (ar) => {
      const ch = [];
      ar.on('data', c2 => ch.push(c2));
      ar.on('end', () => {
        const body = Buffer.concat(ch).toString('utf8');
        sendJSON(res, {
          http_status: ar.statusCode,
          model: process.env.AI_MODEL || 'openrouter/free',
          api_key_set: !!OPENROUTER_API_KEY,
          api_key_head: OPENROUTER_API_KEY ? OPENROUTER_API_KEY.slice(0, 8) + '…' : '(未設定)',
          response: body.slice(0, 600)
        });
      });
    });
    r.on('error', e => sendJSON(res, { error: e.message, api_key_set: !!OPENROUTER_API_KEY }, 500));
    r.write(post); r.end();
    return;
  }

  // ── お知らせ API ───────────────────────────────

  // 自分あてのお知らせ一覧
  if (req.method === 'GET' && req.url.startsWith('/api/notifications')) {
    const p = new URL(req.url, 'http://x').searchParams;
    const role      = p.get('role') || 'student';   // admin / teacher / student
    const readerId  = p.get('reader_id') || '';
    const grade     = p.get('grade') || '';
    const classCode = p.get('code') || '';

    supabase('GET', 'notifications?order=created_at.desc&limit=100', null, (e, rows) => {
      const all = Array.isArray(rows) ? rows : [];
      const mine = all.filter(n => {
        if (role === 'admin')   return n.audience === 'admin' || n.audience === 'teachers';
        if (role === 'teacher') {
          if (n.audience === 'teachers') return true;
          if (n.audience === 'grade')    return n.audience_key === grade;
          if (n.audience === 'class')    return n.audience_key === classCode;
          return false;
        }
        // 児童
        if (n.audience === 'student') return n.audience_key === readerId;
        if (n.audience === 'class')   return n.audience_key === classCode;
        return false;
      });
      if (!mine.length) { sendJSON(res, { items: [], unread: 0 }); return; }
      supabase('GET', 'notification_reads?reader_id=eq.'+encodeURIComponent(readerId), null, (e2, reads) => {
        const readSet = {};
        (Array.isArray(reads) ? reads : []).forEach(r => { readSet[r.notif_id] = true; });
        const items = mine.map(n => Object.assign({}, n, { is_read: !!readSet[n.id] }));
        sendJSON(res, { items, unread: items.filter(x => !x.is_read).length });
      });
    });
    return;
  }

  // 既読にする
  if (req.method === 'POST' && req.url === '/api/notifications/read') {
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const readerId = body.reader_id || '';
      const ids = Array.isArray(body.notif_ids) ? body.notif_ids : (body.notif_id ? [body.notif_id] : []);
      if (!readerId || !ids.length) { sendJSON(res, { ok: true, marked: 0 }); return; }
      let done = 0;
      ids.forEach(nid => {
        supabase('POST', 'notification_reads', {
          id: nid + '__' + readerId, notif_id: nid, reader_id: readerId,
          read_at: new Date().toISOString()
        }, () => { done++; if (done === ids.length) sendJSON(res, { ok: true, marked: ids.length }); });
      });
    });
    return;
  }

  // お知らせを作る（コメント・課題配信などから呼ぶ）
  if (req.method === 'POST' && req.url === '/api/notifications') {
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      createNotification(body, () => sendJSON(res, { ok: true }));
    });
    return;
  }

  // 先生ごとの設定（今はコメントの定型文だけ）。school_settings に 'teacher_pref:<名前>:<先生のID>' で保存
  if (req.method === 'POST' && req.url === '/api/settings/teacher-pref') {
    readBody(req, (err, body) => {
      const allowed = ['comment_templates'];
      if (err || !body.teacher_id || allowed.indexOf(body.name) < 0) { sendJSON(res, { ok: false, error: 'bad request' }, 400); return; }
      const value = String(body.value || '');
      if (value.length > 20000) { sendJSON(res, { ok: false, error: '長すぎます' }, 400); return; }
      supabase('GET', 'teachers?select=id&id=eq.'+encodeURIComponent(body.teacher_id), null, (e, ts) => {
        if (!(Array.isArray(ts) && ts.length)) { sendJSON(res, { ok: false, error: 'unauthorized' }, 403); return; }
        const key = 'teacher_pref:' + body.name + ':' + body.teacher_id;
        supabase('GET', 'school_settings?select=key&key=eq.'+encodeURIComponent(key), null, (e2, rows) => {
          const done = (e3, d3, st) => {
            if (e3 || (st && st >= 400)) { sendJSON(res, { ok: false, error: '保存できませんでした' }, 500); return; }
            sendJSON(res, { ok: true });
          };
          if (Array.isArray(rows) && rows.length) supabase('PATCH', 'school_settings?key=eq.'+encodeURIComponent(key), { value, updated_at: new Date().toISOString() }, done);
          else supabase('POST', 'school_settings', { key, value }, done);
        });
      });
    });
    return;
  }

  // 先生自身の画面の表示（今の表示／冒険の地図）を設定する。子どもの画面には影響しない。
  // value: 'classic' | 'adventure' | ''（空ならクラス・学校の設定に従う）
  if (req.method === 'POST' && req.url === '/api/settings/teacher-display') {
    readBody(req, (err, body) => {
      if (err || !body.teacher_id) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const value = ['classic', 'adventure'].indexOf(body.value) >= 0 ? body.value : '';
      supabase('GET', 'teachers?select=id&id=eq.'+encodeURIComponent(body.teacher_id), null, (e, trs) => {
        if (!(Array.isArray(trs) && trs.length)) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
        const key = 'display_mode:teacher:' + body.teacher_id;
        supabase('GET', 'school_settings?key=eq.'+encodeURIComponent(key), null, (e2, rows) => {
          const done = (e3, d3, st) => {
            if (e3 || (st && st >= 400)) { sendJSON(res, { error: '保存できませんでした' }, 500); return; }
            sendJSON(res, { ok: true, value });
          };
          if (Array.isArray(rows) && rows.length) {
            supabase('PATCH', 'school_settings?key=eq.'+encodeURIComponent(key), { value, updated_at: new Date().toISOString() }, done);
          } else {
            supabase('POST', 'school_settings', { key, value }, done);
          }
        });
      });
    });
    return;
  }

  // クラスごとの表示（今の表示／冒険の地図）を設定する。
  // 管理者（学校コード）か、そのクラスを担当している先生・管理者権限のある先生だけが変えられる。
  // value: 'classic' | 'adventure' | ''（空なら学校の初期設定に従う）
  if (req.method === 'POST' && req.url === '/api/settings/class-display') {
    readBody(req, (err, body) => {
      if (err || !body.class_code) { sendJSON(res, { error: 'bad request' }, 400); return; }
      // field 'choice'：子どもが自分で表示を選べるか（'open' ＝ロックを外す／'' ＝クラスの表示に従う）
      const isChoice = body.field === 'choice';
      const value = isChoice ? (body.value === 'open' ? 'open' : '') : (['classic', 'adventure'].indexOf(body.value) >= 0 ? body.value : '');
      const key = (isChoice ? 'display_choice:class:' : 'display_mode:class:') + body.class_code;
      const save = () => {
        supabase('GET', 'school_settings?key=eq.'+encodeURIComponent(key), null, (e, rows) => {
          const done = (e2, d2, st) => {
            if (e2 || (st && st >= 400)) { sendJSON(res, { error: '保存できませんでした' }, 500); return; }
            sendJSON(res, { ok: true, value });
          };
          if (Array.isArray(rows) && rows.length) {
            supabase('PATCH', 'school_settings?key=eq.'+encodeURIComponent(key),
              { value, updated_at: new Date().toISOString() }, done);
          } else {
            supabase('POST', 'school_settings', { key, value }, done);
          }
        });
      };
      if (body.school_code === SCHOOL_CODE) { save(); return; }
      if (!body.actor_id) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      supabase('GET', 'teachers?id=eq.'+encodeURIComponent(body.actor_id), null, (e, trs) => {
        const me = (Array.isArray(trs) && trs.length) ? trs[0] : null;
        if (!me) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
        const roleAdmin = /校長|教頭|副校長|管理者/.test(String(me.role || ''));
        if (me.is_admin === true || roleAdmin) { save(); return; }
        supabase('GET', 'teacher_classes?teacher_id=eq.'+encodeURIComponent(me.id)+'&class_code=eq.'+encodeURIComponent(body.class_code), null, (e3, tc) => {
          const assigned = (Array.isArray(tc) && tc.length) || me.class_code === body.class_code;
          if (!assigned) { sendJSON(res, { error: 'このクラスの設定は変えられません' }, 403); return; }
          save();
        });
      });
    });
    return;
  }

  // ── 採点基準（学校・クラス）────────────────────────────
  // school_settings に次の形で保存する（値はJSONか文字列）
  //   criteria:lib:school / criteria:lib:class:<コード>   … 保存した基準の一覧（一度保存した基準は書き換えない）
  //   criteria:active:school                              … 学校で使う基準（id か 'standard'）
  //   criteria:active:class:<コード>                      … クラスで使う基準（id か 'school'＝学校に従う か 'standard'）
  //   criteria:lock:class:<コード>                        … '1' なら標準に固定（研究用。管理者だけが変えられる）
  //   criteria:log:school / criteria:log:class:<コード>   … 切り替え・保存・削除の記録
  // action: save | activate | delete | lock
  if (req.method === 'POST' && req.url === '/api/criteria') {
    readBody(req, (err, body) => {
      if (err || !body || ['save', 'activate', 'delete', 'lock'].indexOf(body.action) < 0) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const scope = body.scope === 'class' ? 'class' : 'school';
      const code = String(body.class_code || '');
      if (scope === 'class' && !code) { sendJSON(res, { error: 'クラスが分かりません' }, 400); return; }
      const sfx = scope === 'school' ? 'school' : 'class:' + code;
      const getSetting = (key, cb) => supabase('GET', 'school_settings?key=eq.' + encodeURIComponent(key), null, (e, rows) => cb(Array.isArray(rows) && rows.length ? rows[0].value : null));
      const putSetting = (key, value, cb) => supabase('GET', 'school_settings?select=key&key=eq.' + encodeURIComponent(key), null, (e, rows) => {
        const done = (e2, d2, st) => cb(!(e2 || (st && st >= 400)));
        if (Array.isArray(rows) && rows.length) supabase('PATCH', 'school_settings?key=eq.' + encodeURIComponent(key), { value, updated_at: new Date().toISOString() }, done);
        else supabase('POST', 'school_settings', { key, value }, done);
      });
      const parse = (v, d) => { try { const x = JSON.parse(v); return x == null ? d : x; } catch (e) { return d; } };
      const addLog = (entry, cb) => getSetting('criteria:log:' + sfx, v => {
        const list = parse(v, []); list.push(Object.assign({ at: new Date().toISOString(), by: String(body.actor_name || '') }, entry));
        putSetting('criteria:log:' + sfx, JSON.stringify(list.slice(-100)), () => cb());
      });
      const clean = cleanCriteria;
      const run = (isAdminActor) => {
        if ((scope === 'school' || body.action === 'lock') && !isAdminActor) { sendJSON(res, { error: '学校の採点基準は管理者だけが変えられます' }, 403); return; }
        getSetting('criteria:lock:class:' + code, lockV => {
          const locked = scope === 'class' && lockV === '1';
          if (body.action === 'lock') {
            const v = body.value ? '1' : '';
            putSetting('criteria:lock:' + sfx, v, ok => ok ? addLog({ action: v ? 'lock' : 'unlock' }, () => sendJSON(res, { ok: true, locked: !!v })) : sendJSON(res, { error: '保存できませんでした' }, 500));
            return;
          }
          if (locked && !isAdminActor && body.action !== 'save') { sendJSON(res, { error: 'このクラスは研究のため標準の基準に固定されています' }, 403); return; }
          getSetting('criteria:lib:' + sfx, libV => {
            const lib = parse(libV, []);
            if (body.action === 'save') {
              const c = clean(body.criteria);
              if (!c) { sendJSON(res, { error: '重みの合計を100%にしてください' }, 400); return; }
              const item = Object.assign({ id: 'crit_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), scope, created_at: new Date().toISOString(), created_by: String(body.actor_name || '') }, c);
              lib.push(item);
              putSetting('criteria:lib:' + sfx, JSON.stringify(lib), ok => {
                if (!ok) { sendJSON(res, { error: '保存できませんでした' }, 500); return; }
                const after = () => addLog({ action: 'save', id: item.id, name: item.name }, () => sendJSON(res, { ok: true, item }));
                if (body.activate && !locked) putSetting('criteria:active:' + sfx, item.id, () => addLog({ action: 'activate', id: item.id, name: item.name }, after));
                else after();
              });
              return;
            }
            if (body.action === 'activate') {
              const id = String(body.id || '');
              const okId = id === 'standard' || (scope === 'class' && id === 'school') || lib.some(x => x.id === id);
              if (!okId) { sendJSON(res, { error: 'その基準が見つかりません' }, 404); return; }
              const nm = id === 'standard' ? '標準' : id === 'school' ? '学校の基準に従う' : (lib.find(x => x.id === id) || {}).name;
              putSetting('criteria:active:' + sfx, id, ok => ok ? addLog({ action: 'activate', id, name: nm }, () => sendJSON(res, { ok: true, active: id })) : sendJSON(res, { error: '保存できませんでした' }, 500));
              return;
            }
            if (body.action === 'delete') {
              const id = String(body.id || '');
              getSetting('criteria:active:' + sfx, act => {
                if (act === id) { sendJSON(res, { error: '使っている基準は削除できません。先に別の基準に切り替えてください' }, 400); return; }
                const it = lib.find(x => x.id === id);
                if (!it) { sendJSON(res, { error: 'その基準が見つかりません' }, 404); return; }
                // 一覧から外すだけ。その基準で採点したレポートには、基準の中身が記録されているので点数は変わらない
                putSetting('criteria:lib:' + sfx, JSON.stringify(lib.filter(x => x.id !== id)), ok => ok ? addLog({ action: 'delete', id, name: it.name }, () => sendJSON(res, { ok: true })) : sendJSON(res, { error: '保存できませんでした' }, 500));
              });
            }
          });
        });
      };
      if (body.school_code === SCHOOL_CODE) { run(true); return; }
      if (!body.actor_id) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      supabase('GET', 'teachers?id=eq.' + encodeURIComponent(body.actor_id), null, (e, trs) => {
        const me = (Array.isArray(trs) && trs.length) ? trs[0] : null;
        if (!me) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
        const adminT = me.is_admin === true || /校長|教頭|副校長|管理者/.test(String(me.role || ''));
        if (adminT) { run(true); return; }
        if (scope === 'school' || body.action === 'lock') { run(false); return; }
        supabase('GET', 'teacher_classes?teacher_id=eq.' + encodeURIComponent(me.id) + '&class_code=eq.' + encodeURIComponent(code), null, (e3, tc) => {
          const assigned = (Array.isArray(tc) && tc.length) || me.class_code === code;
          if (!assigned) { sendJSON(res, { error: 'このクラスの採点基準は変えられません' }, 403); return; }
          run(false);
        });
      });
    });
    return;
  }

  // 子どもが自分で選ぶ画面の表示。先生がクラスのロックを外している（display_choice:class:<クラス> が 'open'）ときだけ保存できる
  // value: 'classic' | 'adventure' | ''（空ならクラスの表示に従う）。school_settings に 'display_mode:student:<id>' で保存
  if (req.method === 'POST' && req.url === '/api/settings/student-display') {
    readBody(req, (err, body) => {
      if (err || !body.student_id) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const value = ['classic', 'adventure'].indexOf(body.value) >= 0 ? body.value : '';
      supabase('GET', 'students?select=id,class_code&id=eq.' + encodeURIComponent(body.student_id), null, (e, sts) => {
        const st = (Array.isArray(sts) && sts.length) ? sts[0] : null;
        if (!st) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
        const lockKey = 'display_choice:class:' + (st.class_code || '');
        supabase('GET', 'school_settings?select=value&key=eq.' + encodeURIComponent(lockKey), null, (e1, lk) => {
          const open = Array.isArray(lk) && lk.length && lk[0].value === 'open';
          if (!open) { sendJSON(res, { error: '先生が まだ えらべるように していません' }, 403); return; }
          const key = 'display_mode:student:' + st.id;
          supabase('GET', 'school_settings?select=key&key=eq.' + encodeURIComponent(key), null, (e2, rows) => {
            const done = (e3, d3, code) => {
              if (e3 || (code && code >= 400)) { sendJSON(res, { error: '保存できませんでした' }, 500); return; }
              sendJSON(res, { ok: true, value });
            };
            if (Array.isArray(rows) && rows.length) supabase('PATCH', 'school_settings?key=eq.' + encodeURIComponent(key), { value, updated_at: new Date().toISOString() }, done);
            else supabase('POST', 'school_settings', { key, value }, done);
          });
        });
      });
    });
    return;
  }

  // アカウントのアイコン（児童・先生が自分で選ぶ）。school_settings に 'avatar:student:<id>' / 'avatar:teacher:<id>' で保存
  // value: ''（もとに戻す） | 'preset:<名前>'（用意した絵） | 'data:image/jpeg;base64,...'（写真。小さく縮めたもの）
  if (req.method === 'GET' && req.url === '/api/avatars') {
    supabase('GET', 'school_settings?select=key,value&key=like.avatar:*', null, (e, rows) => {
      const out = {};
      (Array.isArray(rows) ? rows : []).forEach(r => { if (r.value) out[r.key] = r.value; });
      sendJSON(res, out);
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/api/avatar') {
    readBody(req, (err, body) => {
      if (err || !body.id || ['student', 'teacher'].indexOf(body.kind) < 0) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const v = String(body.value || '');
      const ok = v === '' || /^preset:[a-z0-9_-]{1,30}$/.test(v) || (/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= 90000);
      if (!ok) { sendJSON(res, { error: 'この画像は使えません' }, 400); return; }
      const table = body.kind === 'student' ? 'students' : 'teachers';
      supabase('GET', table + '?select=id&id=eq.' + encodeURIComponent(body.id), null, (e, found) => {
        if (!(Array.isArray(found) && found.length)) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
        const key = 'avatar:' + body.kind + ':' + body.id;
        supabase('GET', 'school_settings?select=key&key=eq.' + encodeURIComponent(key), null, (e2, rows) => {
          const done = (e3, d3, st) => {
            if (e3 || (st && st >= 400)) { sendJSON(res, { error: '保存できませんでした' }, 500); return; }
            sendJSON(res, { ok: true, value: v });
          };
          if (Array.isArray(rows) && rows.length) {
            supabase('PATCH', 'school_settings?key=eq.' + encodeURIComponent(key), { value: v, updated_at: new Date().toISOString() }, done);
          } else {
            supabase('POST', 'school_settings', { key, value: v }, done);
          }
        });
      });
    });
    return;
  }

  // 学校設定の取得・更新
  if (req.method === 'GET' && req.url.startsWith('/api/settings')) {
    supabase('GET', 'school_settings', null, (e, rows) => {
      const out = {};
      (Array.isArray(rows) ? rows : []).forEach(r => { if (String(r.key).indexOf('avatar:') !== 0) out[r.key] = r.value; });
      sendJSON(res, out);
    });
    return;
  }
  if (req.method === 'PUT' && req.url.startsWith('/api/settings')) {
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      if (body.school_code !== SCHOOL_CODE) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      const key = body.key, value = body.value || '';
      if (!key) { sendJSON(res, { error: 'bad request' }, 400); return; }
      supabase('GET', 'school_settings?key=eq.'+encodeURIComponent(key), null, (e, rows) => {
        if (Array.isArray(rows) && rows.length) {
          supabase('PATCH', 'school_settings?key=eq.'+encodeURIComponent(key),
            { value: value, updated_at: new Date().toISOString() }, () => sendJSON(res, { ok: true }));
        } else {
          supabase('POST', 'school_settings', { key: key, value: value }, () => sendJSON(res, { ok: true }));
        }
      });
    });
    return;
  }

  // ── レポート管理 ──────────────────────────────

  // レポート保存
  if (req.method === 'POST' && req.url === '/api/reports') {
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const report = {
        id: body.id || ('r' + Date.now()),
        student_id: body.student_id,
        class_code: body.code,
        class_id: body.class_id || null,
        title: body.title || '',
        text: body.text || '',
        photo: body.photo || null,
        grade: body.grade || '',
        grade_auto: body.grade_auto !== false,
        result: body.result,
        unlocked: body.unlocked || {},
        is_homework: body.is_homework || false,
        assignment_id: body.assignment_id || '',
        date: body.date || new Date().toISOString(),
        year: body.year || currentYear(body.date)
      };
      supabase('POST', 'reports', report, (err, data, status) => {
        // 保存に失敗したときは、失敗したと返す（以前は失敗しても成功と返していた）
        if (err || (status && status >= 400)) {
          // 同じIDのレポートがすでに保存されている（送り直し）なら成功として扱う
          if (status === 409) { sendJSON(res, { ok: true, already: true }); return; }
          // data は届かなかったときに undefined になるので、文字列化を安全に行う
          let detail = '';
          try { detail = err ? String(err.message || err) : String(JSON.stringify(data) || ''); } catch (e) {}
          console.error('[report save] 失敗 status=' + status + ' ' + detail.slice(0, 300));
          sendJSON(res, { ok: false, error: 'レポートを保存できませんでした' }, 500);
          return;
        }
        sendJSON(res, { ok: true, report: Array.isArray(data) ? data[0] : data });
      });
    });
    return;
  }

  // レポート取得（児童別）
  if (req.method === 'GET' && req.url.startsWith('/api/reports/student/')) {
    const studentId = req.url.split('/')[4].split('?')[0];
    const yParam = new URL(req.url, 'http://x').searchParams.get('year');
    // year=all なら全年度（累積）、未指定も全年度を返しフロントで絞る
    let path = 'reports?student_id=eq.'+studentId;
    if (yParam && yParam !== 'all') path += '&year=eq.'+parseYear(yParam);
    path += '&order=date.desc';
    supabase('GET', path, null, (err, data) => {
      sendJSON(res, data || []);
    });
    return;
  }

  // レポート1件の写真だけを取る（詳細を開いたときに使う）
  if (req.method === 'GET' && req.url.startsWith('/api/reports/photo/')) {
    const rid = req.url.split('/')[4].split('?')[0];
    supabase('GET', 'reports?select=photo&id=eq.'+encodeURIComponent(rid), null, (err, rows) => {
      const photo = (Array.isArray(rows) && rows.length) ? rows[0].photo : null;
      sendJSON(res, { photo: photo || null });
    });
    return;
  }

  // レポート取得（クラス別・先生用）
  if (req.method === 'GET' && req.url.startsWith('/api/reports/all')) {
    const params = new URL(req.url, 'http://x').searchParams;
    const code = params.get('code');
    const schoolCode = params.get('school_code');
    const yParam = params.get('year');
    const yFilter = (yParam && yParam !== 'all') ? '&year=eq.'+parseYear(yParam) : '';
    // 一覧では写真（base64）を返さない。転送量が大きく表示が遅くなるため。
    const cols = 'select=id,student_id,class_code,class_id,title,text,grade,grade_auto,result,unlocked,is_homework,assignment_id,teacher_comment,teacher_score,read_by_teacher,teacher_adjustment,date,year';
    if (schoolCode && schoolCode === SCHOOL_CODE) {
      supabase('GET', 'reports?'+cols+'&order=date.desc'+yFilter, null, (err, data) => {
        sendJSON(res, data || []);
      });
    } else if (code) {
      supabase('GET', 'reports?'+cols+'&class_code=eq.'+encodeURIComponent(code)+yFilter+'&order=date.desc', null, (err, data) => {
        sendJSON(res, data || []);
      });
    } else {
      sendJSON(res, { error: 'unauthorized' }, 403);
    }
    return;
  }

  // 課題一覧取得
  if (req.method === 'GET' && req.url.startsWith('/api/assignments')) {
    const params = new URL(req.url, 'http://x').searchParams;
    const classCode = params.get('class_code');
    const schoolCode = params.get('school_code');
    const studentId = params.get('student_id');
    if (studentId) {
      // 児童向け：学校全体・学年・クラス・個人の課題を全取得
      supabase('GET', 'students?id=eq.'+studentId, null, (err, stuData) => {
        const stu = Array.isArray(stuData)&&stuData.length?stuData[0]:null;
        if (!stu) { sendJSON(res, []); return; }
        // school_codeはSCHOOL_CODEを使う（studentsテーブルにはない）
        supabase('GET', 'assignments?school_code=eq.'+encodeURIComponent(SCHOOL_CODE)+'&order=created_at.desc', null, (err, data) => {
          const all = Array.isArray(data)?data:[];
          // target_typeで絞り込み
          const filtered = all.filter(a => {
            if (a.target_type === 'school') return true;
            if (a.target_type === 'grade') {
              // 学年一致チェック（「小4」=「小4」）
              return stu.grade && stu.grade === a.target_value;
            }
            if (a.target_type === 'class') {
              // クラスコード一致チェック
              return stu.class_code === a.target_value;
            }
            if (a.target_type === 'group' || a.target_type === 'individual') {
              try {
                const ids = JSON.parse(a.target_value||'[]');
                return ids.includes(studentId);
              } catch(e){ return false; }
            }
            return false;
          });
          sendJSON(res, filtered);
        });
      });
    } else if (schoolCode && schoolCode === SCHOOL_CODE) {
      supabase('GET', 'assignments?school_code=eq.'+encodeURIComponent(schoolCode)+'&order=created_at.desc', null, (err, data) => {
        sendJSON(res, data||[]);
      });
    } else if (classCode) {
      supabase('GET', 'assignments?class_code=eq.'+encodeURIComponent(classCode)+'&order=created_at.desc', null, (err, data) => {
        sendJSON(res, data||[]);
      });
    } else {
      sendJSON(res, { error: 'unauthorized' }, 403);
    }
    return;
  }

  // 課題作成
  if (req.method === 'POST' && req.url === '/api/assignments') {
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const assignment = {
        id: 'a' + Date.now(),
        title: body.title || '課題',
        content: body.content || '',
        goal: body.goal || '',
        rubric: body.rubric || '',
        teacher_id: body.teacher_id || '',
        class_code: body.class_code || '',
        school_code: SCHOOL_CODE,
        target_type: body.target_type || 'class',
        target_value: body.target_value || '',
        due_date: body.due_date || null,
      };
      // この課題で使う採点基準（選んだときだけ）。'standard' か、基準の中身の控え
      let critValue = null;
      if (body.criteria && body.criteria.id === 'standard') critValue = JSON.stringify({ id: 'standard', name: '標準' });
      else if (body.criteria) {
        const cc = cleanCriteria(body.criteria);
        if (cc) critValue = JSON.stringify(Object.assign({ id: String(body.criteria.id || '').slice(0, 40), scope: String(body.criteria.scope || '').slice(0, 10) }, cc));
      }
      if (critValue) supabase('POST', 'school_settings', { key: 'criteria:assignment:' + assignment.id, value: critValue }, () => {});
      supabase('POST', 'assignments', assignment, (err, data) => {
        // 配信先の児童へお知らせ
        const notif = {
          kind: 'assignment',
          title: '新しい課題がとどきました',
          body: assignment.title,
          actor_name: body.actor_name || '先生',
          link_type: 'assignment',
          link_id: assignment.id
        };
        const tt = assignment.target_type, tv = assignment.target_value;
        // 個人・グループ指定は、指定された児童だけに届ける
        // （画面からは児童IDの一覧がJSONで送られてくる）
        let pickedIds = null;
        if (tt === 'individual' || tt === 'group' || tt === 'student') {
          try { const arr = JSON.parse(tv || '[]'); if (Array.isArray(arr)) pickedIds = arr; } catch (e) {}
          if (!pickedIds) pickedIds = String(tv || '').split(',').map(s => s.trim()).filter(Boolean);
        }
        if (pickedIds) {
          pickedIds.forEach(sid => {
            createNotification(Object.assign({}, notif, { audience: 'student', audience_key: sid }), () => {});
          });
          sendJSON(res, { ok: true, assignment: Array.isArray(data)?data[0]:data });
        } else if (tt === 'class' || !tt) {
          createNotification(Object.assign({}, notif, {
            audience: 'class', audience_key: assignment.class_code
          }), () => sendJSON(res, { ok: true, assignment: Array.isArray(data)?data[0]:data }));
        } else {
          // 学年・グループ・学校全体は該当児童へ個別に配る
          let path = 'enrollments?year=eq.' + currentYear();
          if (tt === 'grade' && tv) path += '&grade=eq.' + encodeURIComponent(tv);
          supabase('GET', path, null, (e2, enrolls) => {
            const list = Array.isArray(enrolls) ? enrolls : [];
            list.forEach(en => {
              createNotification(Object.assign({}, notif, {
                audience: 'student', audience_key: en.student_id
              }), () => {});
            });
            sendJSON(res, { ok: true, assignment: Array.isArray(data)?data[0]:data });
          });
        }
      });
    });
    return;
  }

  // 課題削除
  if (req.method === 'DELETE' && req.url.startsWith('/api/assignments/')) {
    const id = req.url.split('/')[3];
    supabase('DELETE', 'assignments?id=eq.'+id, null, (err, data) => {
      sendJSON(res, { ok: true });
    });
    return;
  }

  // グループ一覧取得
  if (req.method === 'GET' && req.url.startsWith('/api/groups')) {
    const params = new URL(req.url, 'http://x').searchParams;
    const classCode = params.get('class_code');
    supabase('GET', 'groups?class_code=eq.'+encodeURIComponent(classCode||'')+'&order=created_at.asc', null, (err, data) => {
      sendJSON(res, data||[]);
    });
    return;
  }

  // グループ作成
  if (req.method === 'POST' && req.url === '/api/groups') {
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const group = {
        id: 'g' + Date.now(),
        name: body.name || 'グループ',
        class_code: body.class_code || '',
        school_code: SCHOOL_CODE,
        student_ids: body.student_ids || [],
      };
      supabase('POST', 'groups', group, (err, data) => {
        sendJSON(res, { ok: true, group: Array.isArray(data)?data[0]:data });
      });
    });
    return;
  }

  // グループ更新
  if (req.method === 'PUT' && req.url.startsWith('/api/groups/')) {
    const id = req.url.split('/')[3];
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      supabase('PATCH', 'groups?id=eq.'+id, { name: body.name, student_ids: body.student_ids }, (err, data) => {
        sendJSON(res, { ok: true });
      });
    });
    return;
  }

  // グループ削除
  if (req.method === 'DELETE' && req.url.startsWith('/api/groups/')) {
    const id = req.url.split('/')[3];
    supabase('DELETE', 'groups?id=eq.'+id, null, (err, data) => {
      sendJSON(res, { ok: true });
    });
    return;
  }

  // 課題別提出レポート取得
  if (req.method === 'GET' && req.url.startsWith('/api/reports/assignment/')) {
    const aid = req.url.split('/')[4].split('?')[0];
    supabase('GET', 'reports?assignment_id=eq.'+encodeURIComponent(aid)+'&order=date.desc', null, (err, data) => {
      sendJSON(res, data || []);
    });
    return;
  }

  // 過去のレポートに、レポート全体の評価（思考深度と3観点）を書き込む。
  // 教科ごとの点数・フィードバック・総合コメントは書き換えない。
  // items: [{report_id, report_eval:{depth,knowledge,thinking,attitude}}]
  if (req.method === 'POST' && req.url === '/api/reports/report-eval') {
    readBody(req, (err, body) => {
      if (err || !Array.isArray(body.items)) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const keys = ['depth', 'knowledge', 'thinking', 'attitude'];
      const items = body.items.filter(it => it && it.report_id && it.report_eval &&
        keys.every(k => !isNaN(Number(it.report_eval[k]))));
      if (!items.length) { sendJSON(res, { ok: true, updated: 0 }); return; }
      let done = 0, updated = 0;
      items.forEach(it => {
        supabase('GET', 'reports?select=id,result&id=eq.'+encodeURIComponent(it.report_id), null, (e, rows) => {
          const rep = (Array.isArray(rows) && rows.length) ? rows[0] : null;
          const finish = () => { done++; if (done === items.length) sendJSON(res, { ok: true, updated }); };
          if (!rep || !rep.result || typeof rep.result !== 'object') { finish(); return; }
          const result = rep.result;
          const ev = {};
          keys.forEach(k => { ev[k] = Math.max(0, Math.min(100, Math.round(Number(it.report_eval[k])))); });
          result.report_eval = ev;
          updated++;
          supabase('PATCH', 'reports?id=eq.'+encodeURIComponent(it.report_id), { result }, finish);
        });
      });
    });
    return;
  }

  // レポートの題名を変える。本人（student_id が一致）か先生（teacher_id が存在）だけ。題名のほかには触れない
  if (req.method === 'POST' && req.url === '/api/reports/title') {
    readBody(req, (err, body) => {
      if (err || !body.report_id) { sendJSON(res, { ok: false, error: 'bad request' }, 400); return; }
      const title = String(body.title || '').replace(/<[^>]+>/g, '').trim().slice(0, 100);
      supabase('GET', 'reports?select=id,student_id&id=eq.'+encodeURIComponent(body.report_id), null, (e, rows) => {
        const rep = Array.isArray(rows) && rows.length ? rows[0] : null;
        if (!rep) { sendJSON(res, { ok: false, error: 'not found' }, 404); return; }
        const write = () => supabase('PATCH', 'reports?id=eq.'+encodeURIComponent(rep.id), { title }, (e2, d2, st) => {
          if (e2 || (st && st >= 400)) { sendJSON(res, { ok: false, error: '保存できませんでした' }, 500); return; }
          sendJSON(res, { ok: true, title });
        });
        if (body.student_id && body.student_id === rep.student_id) { write(); return; }
        if (!body.teacher_id) { sendJSON(res, { ok: false, error: 'unauthorized' }, 403); return; }
        supabase('GET', 'teachers?select=id&id=eq.'+encodeURIComponent(body.teacher_id), null, (e3, ts) => {
          if (Array.isArray(ts) && ts.length) write(); else sendJSON(res, { ok: false, error: 'unauthorized' }, 403);
        });
      });
    });
    return;
  }

  // 過去のレポートに、考えの深さの理由とアドバイス（depth_note）だけを書き込む。
  // 点数・レベル・フィードバック・総合コメントなど、ほかの項目には一切触れない。
  // items: [{report_id, reason, advice}]
  if (req.method === 'POST' && req.url === '/api/reports/depth-note') {
    readBody(req, (err, body) => {
      if (err || !Array.isArray(body.items)) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const clip = v => String(v || '').replace(/<[^>]+>/g, '').trim().slice(0, 240);
      const items = body.items.filter(it => it && it.report_id && (clip(it.reason) || clip(it.advice)));
      if (!items.length) { sendJSON(res, { ok: true, updated: 0 }); return; }
      let done = 0, updated = 0;
      items.forEach(it => {
        supabase('GET', 'reports?select=id,result&id=eq.'+encodeURIComponent(it.report_id), null, (e, rows) => {
          const rep = (Array.isArray(rows) && rows.length) ? rows[0] : null;
          const finish = () => { done++; if (done === items.length) sendJSON(res, { ok: true, updated }); };
          if (!rep || !rep.result || typeof rep.result !== 'object') { finish(); return; }
          const result = rep.result;
          result.depth_note = { reason: clip(it.reason), advice: clip(it.advice) };
          supabase('PATCH', 'reports?id=eq.'+encodeURIComponent(it.report_id), { result }, (e2, d2, st) => {
            if (!e2 && !(st && st >= 400)) updated++;
            finish();
          });
        });
      });
    });
    return;
  }

  // 過去のレポートに、公式の項目（学習指導要領の内容のまとまり）への対応づけを書き込む。
  // items: [{report_id, idx, official_unit}]
  if (req.method === 'POST' && req.url === '/api/reports/official') {
    readBody(req, (err, body) => {
      if (err || !Array.isArray(body.items)) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const byRep = {};
      body.items.forEach(it => {
        if (!it || !it.report_id || typeof it.idx !== 'number') return;
        (byRep[it.report_id] = byRep[it.report_id] || []).push(it);
      });
      const ids = Object.keys(byRep);
      if (!ids.length) { sendJSON(res, { ok: true, updated: 0 }); return; }
      let done = 0, updated = 0;
      ids.forEach(rid => {
        supabase('GET', 'reports?select=id,result&id=eq.'+encodeURIComponent(rid), null, (e, rows) => {
          const rep = (Array.isArray(rows) && rows.length) ? rows[0] : null;
          const finish = () => { done++; if (done === ids.length) sendJSON(res, { ok: true, updated }); };
          if (!rep || !rep.result || !Array.isArray(rep.result.mappings)) { finish(); return; }
          const result = rep.result;
          byRep[rid].forEach(it => {
            const m = result.mappings[it.idx];
            if (m) { m.official_unit = String(it.official_unit || '').slice(0, 100); updated++; }
          });
          supabase('PATCH', 'reports?id=eq.'+encodeURIComponent(rid), { result }, finish);
        });
      });
    });
    return;
  }

  // レポート同士のつながりの説明を保存する（一度作った説明を使い回すため）。
  // 説明は新しいほうのレポートの result.connections に入れる。
  if (req.method === 'POST' && req.url === '/api/reports/connection') {
    readBody(req, (err, body) => {
      if (err || !body.report_id || !body.other_id || !body.reason) { sendJSON(res, { error: 'bad request' }, 400); return; }
      supabase('GET', 'reports?select=id,result&id=eq.'+encodeURIComponent(body.report_id), null, (e, rows) => {
        const rep = (Array.isArray(rows) && rows.length) ? rows[0] : null;
        if (!rep) { sendJSON(res, { error: 'not found' }, 404); return; }
        const result = (rep.result && typeof rep.result === 'object') ? rep.result : {};
        const list = Array.isArray(result.connections) ? result.connections : [];
        const i = list.findIndex(x => x && x.id === body.other_id);
        const item = { id: body.other_id, reason: String(body.reason).slice(0, 600) };
        if (i >= 0) list[i] = item; else list.push(item);
        result.connections = list;
        supabase('PATCH', 'reports?id=eq.'+encodeURIComponent(body.report_id), { result }, () => {
          sendJSON(res, { ok: true });
        });
      });
    });
    return;
  }

  // 先生コメント・点数・既読更新
  if (req.method === 'PUT' && req.url.startsWith('/api/reports/comment/')) {
    const rid = req.url.split('/')[4].split('?')[0];
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      const updates = {};
      if (body.comment !== undefined) updates.teacher_comment = body.comment || '';
      if (body.teacher_score !== undefined) updates.teacher_score = body.teacher_score;
      if (body.read_by_teacher !== undefined) updates.read_by_teacher = body.read_by_teacher;
      if (body.teacher_adjustment !== undefined) updates.teacher_adjustment = body.teacher_adjustment;
      supabase('PATCH', 'reports?id=eq.'+rid, updates, (err, data) => {
        // コメントや点数がついたら児童本人へお知らせ
        const hasFeedback = (body.comment !== undefined && body.comment) || body.teacher_score !== undefined;
        if (!hasFeedback) { sendJSON(res, { ok: true }); return; }
        supabase('GET', 'reports?id=eq.'+rid, null, (e2, rows) => {
          const rep = (Array.isArray(rows) && rows.length) ? rows[0] : null;
          if (!rep || !rep.student_id) { sendJSON(res, { ok: true }); return; }
          const bits = [];
          if (body.teacher_score !== undefined && body.teacher_score !== null) bits.push('点数: ' + body.teacher_score + '点');
          if (body.comment) bits.push(body.comment);
          createNotification({
            kind: 'comment',
            title: '先生からコメントがとどきました',
            body: bits.join('\n'),
            audience: 'student',
            audience_key: rep.student_id,
            actor_name: body.actor_name || '先生',
            link_type: 'report',
            link_id: rid
          }, () => sendJSON(res, { ok: true }));
        });
      });
    });
    return;
  }

  // CSVインポート（一括登録）
  if (req.method === 'POST' && req.url === '/api/import') {
    readBody(req, (err, body) => {
      if (err || body.school_code !== SCHOOL_CODE) { sendJSON(res, { error: 'unauthorized' }, 403); return; }
      const records = body.records || [];
      const importYear = parseYear(body.year);
      const autoCreateClass = body.auto_create_class !== false;   // 既定で自動作成する
      let created = { classes: 0, students: 0, teachers: 0, enrollments: 0, auto_classes: [] };
      const issued = [];   // 新しく発行した先生の最初のパスワード（取り込みの結果に1回だけ返す）
      if (!records.length) { sendJSON(res, { ok: true, created }); return; }

      // ── 手順1：クラスを先にすべて揃える ─────────────
      // 児童・先生の行が参照しているクラスも、未登録なら作る。
      // 並列に作ると同じクラスが重複するため、ここだけ順番に処理する。
      // 受け取った段階で種別とクラスコードを整える
      records.forEach(r => {
        r.type = normType(r.type);
        r.class_code = normClassCode(r.class_code);
      });

      const classRows = records.filter(r => r.type === 'class');
      const referenced = {};
      records.forEach(r => {
        if (r.type === 'class') return;
        if (r.class_code) referenced[r.class_code] = r.class_name || r.class || '';
      });

      // class_code → id の対応表
      const classMap = {};

      const ensureClasses = (cb) => {
        supabase('GET', 'classes', null, (e, existing) => {
          (Array.isArray(existing) ? existing : []).forEach(c => { classMap[c.class_code] = c.id; });

          // 作るべきクラスを並べる（CSVのclass行が優先、次に参照されているコード）
          const todo = [];
          classRows.forEach(r => {
            const code = r.class_code || genAccountId().toLowerCase();
            if (classMap[code]) return;
            if (todo.some(t => t.class_code === code)) return;
            todo.push({
              id: 'cls' + Date.now() + Math.random().toString(36).slice(2,5),
              account_id: r.account_id || genAccountId(),
              name: r.name || code,
              school_code: SCHOOL_CODE,
              class_code: code,
              teacher_password: r.teacher_password || genAccountId().toLowerCase()
            });
          });
          if (autoCreateClass) {
            Object.keys(referenced).forEach(code => {
              if (classMap[code]) return;
              if (todo.some(t => t.class_code === code)) return;
              todo.push({
                id: 'cls' + Date.now() + Math.random().toString(36).slice(2,5),
                account_id: genAccountId(),
                name: referenced[code] || code,   // 名前の指定がなければコードを名前にする
                school_code: SCHOOL_CODE,
                class_code: code,
                teacher_password: genAccountId().toLowerCase(),
                _auto: true
              });
            });
          }

          if (!todo.length) { cb(); return; }
          let i = 0;
          const next = () => {
            if (i >= todo.length) { cb(); return; }
            const cls = todo[i++];
            const isAuto = !!cls._auto;
            delete cls._auto;
            supabase('POST', 'classes', cls, () => {
              classMap[cls.class_code] = cls.id;
              created.classes++;
              if (isAuto) created.auto_classes.push({ class_code: cls.class_code, name: cls.name });
              next();
            });
          };
          next();
        });
      };

      // ── 手順2：児童と先生を登録する ─────────────────
      const importRows = () => {
        const rows = records.filter(r => r.type !== 'class');
        let pending = rows.length;
        if (!pending) { sendJSON(res, { ok: true, created, issued }); return; }
        const done = () => { if (--pending === 0) sendJSON(res, { ok: true, created, issued }); };

        rows.forEach(r => {
          if (r.type === 'student') {
            const grade = convertGrade(r.grade);
            const seqVal = r.seq ? parseInt(r.seq) : null;
            const classId = r.class_code ? (classMap[r.class_code] || null) : null;

            const upsertEnrollment = (studentId, isNew) => {
              const rec = {
                id: 'e' + studentId + '_' + importYear,
                student_id: studentId,
                year: importYear,
                class_code: r.class_code || '',
                class_id: classId,
                grade: grade,
                seq: seqVal,
                role: r.role || ''
              };
              supabase('GET', 'enrollments?student_id=eq.'+encodeURIComponent(studentId)+'&year=eq.'+importYear, null, (e, erows) => {
                if (Array.isArray(erows) && erows.length) {
                  supabase('PATCH', 'enrollments?id=eq.'+encodeURIComponent(erows[0].id), {
                    class_code: rec.class_code, class_id: rec.class_id,
                    grade: rec.grade, seq: rec.seq, role: rec.role
                  }, () => { if (isNew) created.students++; else created.enrollments++; done(); });
                } else {
                  supabase('POST', 'enrollments', rec, () => { if (isNew) created.students++; else created.enrollments++; done(); });
                }
              });
            };

            // 既存児童は account_id（なければ氏名）で照合する
            const findPath = r.account_id
              ? 'students?account_id=eq.'+encodeURIComponent(r.account_id)
              : 'students?name=eq.'+encodeURIComponent(r.name);
            supabase('GET', findPath, null, (e, found) => {
              if (Array.isArray(found) && found.length) {
                const sid = found[0].id;
                supabase('PATCH', 'students?id=eq.'+sid, {
                  grade: grade, grade_lock: grade ? true : false,
                  class_code: r.class_code || '', class_id: classId,
                  seq: seqVal, role: r.role || ''
                }, () => upsertEnrollment(sid, false));
              } else {
                const sid = 's' + Date.now() + Math.random().toString(36).slice(2,5);
                supabase('POST', 'students', {
                  id: sid,
                  account_id: r.account_id || genAccountId(),
                  name: r.name,
                  yomi: r.yomi || '',
                  role: r.role || '',
                  seq: seqVal,
                  grade: grade,
                  grade_lock: grade ? true : false,
                  class_code: r.class_code || '',
                  class_id: classId
                }, () => upsertEnrollment(sid, true));
              }
            });

          } else if (r.type === 'teacher') {
            // 既存の先生は account_id（なければ氏名）で照合し、重複登録を避ける。
            // 2回目以降のインポートでは所属クラスだけが更新される。
            const tFind = r.account_id
              ? 'teachers?account_id=eq.'+encodeURIComponent(r.account_id)
              : 'teachers?name=eq.'+encodeURIComponent(r.name);
            supabase('GET', tFind, null, (e, found) => {
              const upd = {
                name: r.name,
                yomi: r.yomi || '',
                role: r.role || '',
                class_code: r.class_code || '',
                school_code: SCHOOL_CODE
              };
              // 役割に校長・教頭などが入っていれば管理者にする
              if (/校長|教頭|副校長|管理者/.test(String(r.role || ''))) upd.is_admin = true;
              if (r.password) upd.password = hashPassword(r.password);
              // 担当クラスを teacher_classes に紐づける
              const linkClass = (tid, cb) => {
                if (!r.class_code) { cb(); return; }
                supabase('GET', 'teacher_classes?teacher_id=eq.'+encodeURIComponent(tid)+'&class_code=eq.'+encodeURIComponent(r.class_code), null, (e, rows) => {
                  if (Array.isArray(rows) && rows.length) { cb(); return; }
                  supabase('POST', 'teacher_classes', {
                    id: 'tc_' + tid + '_' + r.class_code + '_' + Date.now().toString(36),
                    teacher_id: tid, class_code: r.class_code
                  }, cb);
                });
              };
              if (Array.isArray(found) && found.length) {
                const tid = found[0].id;
                supabase('PATCH', 'teachers?id=eq.'+encodeURIComponent(tid), upd,
                  () => linkClass(tid, () => { created.teachers++; done(); }));
              } else {
                const tid = 't' + Date.now() + Math.random().toString(36).slice(2,5);
                const accId = r.account_id || genAccountId();
                const pw0 = r.password || genPassword();
                if (!r.password) issued.push({ name: r.name, account_id: accId, password: pw0 });
                supabase('POST', 'teachers', Object.assign({}, upd, {
                  id: tid,
                  account_id: accId,
                  password: hashPassword(pw0)
                }), () => linkClass(tid, () => { created.teachers++; done(); }));
              }
            });
          } else {
            done();
          }
        });
      };

      ensureClasses(importRows);
    });
    return;
  }

  // AI分析
  if (req.method === 'POST' && req.url === '/api/analyze') {
    const tReq = Date.now();   // 研究用：サーバーが依頼を受けてから返すまでの時間を測る
    readBody(req, (err, body) => {
      if (err) { sendJSON(res, { error: 'bad request' }, 400); return; }
      // ゲスト（ログインせずに試す人）からの採点は、同じ回線ごとに回数の上限を設ける
      if (body && body.code === '__guest__') {
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        const now = Date.now();
        const hist = (_guestAnalyzeLog[ip] || []).filter(t => now - t < 24 * 3600 * 1000);
        const recent = hist.filter(t => now - t < 10 * 60 * 1000).length;
        if (recent >= 15 || hist.length >= 50) {
          sendJSON(res, { error: 'ゲストで ためせる かいすうを こえました。しばらく まってから、もう いちど ためしてね。', code: 'guest_limit' }, 429);
          return;
        }
        hist.push(now); _guestAnalyzeLog[ip] = hist;
      }
      const { prompt, raw, json, image, mediaType } = body;
      // json:true … 短いJSONを求めるとき（ふりがな辞書など）
      // raw:true  … 普通の文章で答えてほしいとき
      const systemPrompt = json
        ? 'あなたは日本語の専門家です。必ずJSONのみを返してください。前置き・説明・コードブロックは不要です。'
        : (raw
          ? 'あなたは教育の専門家です。指示された内容を日本語で答えてください。JSONは不要です。'
          : 'あなたは日本の学習指導要領の専門家です。必ずJSONのみを返してください。前置き・説明・コードブロック不要。curriculum_referenceは簡潔な1文のみ。');
      const userContent = image
        ? [{ type: 'image_url', image_url: { url: `data:${mediaType||'image/jpeg'};base64,${image}` } }, { type: 'text', text: prompt }]
        : prompt;
      // 分析は教科ごとに2〜3文×3見出しを書くので、上限に余裕を持たせる
      const baseTokens = json ? 1000 : (raw ? 600 : 5500);

      // 試す順番。自動選択では「答える前に長く考える」モデルに当たることがあり、
      // 考えるだけで上限を使い切って本文が空になる。そのときはやり直す。
      // 費用をかけないため、既定は無料モデルの自動選択（openrouter/free）。
      // やり直しも無料モデル同士で行う（選ばれるモデルが毎回変わるので、
      // 1回目がうまくいかなくても次で別のモデルに当たる）。
      // 有料モデルを使いたいときだけ、Render の環境変数で指定する。
      // 試すモデルの順番を決める。
      // AI_MODEL が設定されていればそれを最優先。なければ、これまでの
      // 実績で速かった無料モデルから順に試し、最後の保険に openrouter/free。
      const picked = pickModels(!!image, 3);
      const order = [];
      if (process.env.AI_MODEL) order.push(process.env.AI_MODEL);
      picked.forEach(m => { if (order.indexOf(m) < 0) order.push(m); });
      const fb = process.env.AI_FALLBACK_MODEL || 'openrouter/free';
      // 実績のあるモデルを3つまで試し、最後の保険に自動選択を残す
      const head = order.filter(m => m !== fb).slice(0, 3);
      head.push(fb);
      let attempts = head.map((m, i, arr) => ({
        model: m,
        maxTokens: i === 0 ? baseTokens : Math.round(baseTokens * 1.5),
        last: i === arr.length - 1
      }));
      // Claude のキーがあれば、Claude を最優先で使う（毎回同じモデルが採点する）。
      // 失敗したときだけ、念のため2回目の Claude、その後に無料モデルへ回す。
      if (process.env.ANTHROPIC_API_KEY) {
        const cm = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
        attempts = [
          { provider: 'anthropic', model: cm, maxTokens: Math.round(baseTokens * 1.5) },
          { provider: 'anthropic', model: cm, maxTokens: baseTokens * 2 }
        ].concat(attempts);
      }

      // 返ってきた本文が「使える」か判定する
      // 返答の「中身」まで確かめる。届いただけでは成功にしない。
      // 小さな無料モデルは指示を守れず、形だけの返答をすることがあるため。
      const isUsable = (content, finish) => {
        if (!content || !content.trim()) return false;
        if (raw) return content.trim().length >= 5;   // 文章は空でなければよい

        // JSON を取り出す（前後に説明文やコードブロックが付いていても読む）
        const t = content.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
        const a = t.indexOf('{'), b = t.lastIndexOf('}');
        if (a < 0 || b < 0) return false;
        let obj;
        try { obj = JSON.parse(t.slice(a, b + 1)); } catch (e) { return false; }
        if (!obj || typeof obj !== 'object') return false;

        // ふりがな辞書など短い JSON は、中身が1つ以上あればよい
        if (json) return Object.keys(obj).length > 0;

        // レポートの分析は、教科と内容がそろった判定が1つ以上必要
        const ms = Array.isArray(obj.mappings) ? obj.mappings : [];
        const good = ms.filter(m => m && typeof m === 'object' && m.subject && m.unit);
        if (!good.length) return false;
        // 見本の0をそのまま写しただけの返答は採点されていないので使わない。
        // 総合点はシステムが計算するので、思考深度と3観点の点数で判断する
        const scored = good.some(m => {
          const sd = (m.score_detail && typeof m.score_detail === 'object') ? m.score_detail : {};
          return ['depth', 'knowledge', 'thinking', 'attitude'].some(k => Number(sd[k]) > 0) || Number(m.score) > 0;
        });
        return scored;
      };

      // Claude API（Anthropic）を直接呼ぶ。返り値の形は無料モデルのときとそろえる。
      const callClaude = (att, cb) => {
        const content = image
          ? [{ type: 'image', source: { type: 'base64', media_type: mediaType || 'image/jpeg', data: image } },
             { type: 'text', text: prompt }]
          : prompt;
        // 温度などのサンプリング設定は送らない（新しい Haiku ではエラーになるため）
        const post = JSON.stringify({
          model: att.model,
          max_tokens: att.maxTokens,
          system: systemPrompt,
          messages: [{ role: 'user', content: content }]
        });
        const r = https.request({
          hostname: 'api.anthropic.com',
          path: '/v1/messages',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': process.env.ANTHROPIC_API_KEY,
            'anthropic-version': '2023-06-01',
            'Content-Length': Buffer.byteLength(post)
          }
        }, (apiRes) => {
          const ch = [];
          apiRes.on('data', d => ch.push(d));
          apiRes.on('end', () => {
            const data = Buffer.concat(ch).toString('utf8');
            let p = null;
            try { p = JSON.parse(data); } catch (e) {}
            if (apiRes.statusCode >= 400 || !p || p.type === 'error') {
              const em = (p && p.error && p.error.message) || ('HTTP ' + apiRes.statusCode);
              let friendly = 'Claudeに接続できませんでした';
              if (/credit|balance|billing/i.test(em)) friendly = '今月のClaudeの利用枠を使い切りました';
              else if (apiRes.statusCode === 401) friendly = 'ClaudeのAPIキーが正しくありません';
              else if (apiRes.statusCode === 429) friendly = 'Claudeが混み合っています';
              cb({ ok: false, retry: true, error: friendly, log: 'HTTP ' + apiRes.statusCode + ' ' + em.slice(0, 300) });
              return;
            }
            // 考えた過程などは除き、本文（text）だけをつなぐ
            const text = (p.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
            cb({ ok: true, content: text, finish: p.stop_reason === 'max_tokens' ? 'length' : 'stop', model: p.model || att.model });
          });
        });
        r.setTimeout(60000, () => { r.destroy(new Error('timeout')); });
        r.on('error', e => cb({ ok: false, retry: true,
          error: e.message === 'timeout' ? 'AIの応答が時間内に返りませんでした' : e.message, log: 'net ' + e.message }));
        r.write(post);
        r.end();
      };

      const callOnce = (att, cb0) => {
        if (att.provider === 'anthropic') {
          const t0c = Date.now();
          callClaude(att, (result) => { result.ms = Date.now() - t0c; cb0(result); });
          return;
        }
        const t0 = Date.now();
        // 結果と一緒にかかった時間を記録する（速いモデルを覚えるため）
        const cb = (result) => {
          const ms = Date.now() - t0;
          const good = result.ok && isUsable(result.content, result.finish);
          let reason = '';
          if (!good) {
            const lg = String(result.log || '');
            if (!result.ok && /timeout/.test(lg))        reason = '時間切れ';
            else if (!result.ok && /HTTP 429/.test(lg)) reason = '回数制限';
            else if (!result.ok && /HTTP \d+/.test(lg)) reason = '接続エラー(' + (lg.match(/HTTP (\d+)/) || [])[1] + ')';
            else if (!result.ok)                         reason = '提供元エラー';
            else if (!result.content)                    reason = result.finish === 'length' ? '考えすぎて空' : '空の返答';
            else if (result.finish === 'length')         reason = '途中で切れた';
            else                                         reason = '形が不十分';
          }
          if (att.model !== 'openrouter/free') recordModel(att.model, ms, good, reason);
          result.ms = ms;
          cb0(result);
        };
        const payload = {
          model: att.model,
          messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }],
          temperature: 0.3,
          max_tokens: att.maxTokens,
          // 考える量を抑え、考えた中身は返さない（対応していないモデルでは無視される）
          reasoning: { effort: 'low', exclude: true },
          stream: false
        };
        const postData = JSON.stringify(payload);
        const r = https.request({
          hostname: 'openrouter.ai',
          path: '/api/v1/chat/completions',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + OPENROUTER_API_KEY,
            'HTTP-Referer': 'https://manabimap.onrender.com',
            'X-Title': 'ManabiMap',
            'Content-Length': Buffer.byteLength(postData)
          }
        }, (apiRes) => {
          // 絵文字などの4バイト文字がチャンク境界で割れないよう Buffer で受ける
          const chunks = [];
          apiRes.on('data', ch => chunks.push(ch));
          apiRes.on('end', () => {
            const data = Buffer.concat(chunks).toString('utf8');
            if (apiRes.statusCode === 429) {
              // 無料の利用回数の上限。続けて試すとかえって制限が延びるので止める
              const daily = /per.?day|daily|requests per day/i.test(data);
              cb({ ok: false, retry: false,
                   error: daily
                     ? '今日のAIの利用回数の上限に達しました。明日もう一度お試しください'
                     : 'AIが混み合っています。1分ほど待ってからもう一度お試しください',
                   log: 'HTTP 429 ' + data.slice(0, 300) });
              return;
            }
            if (apiRes.statusCode >= 400) {
              let m = 'AI接続エラー (HTTP ' + apiRes.statusCode + ')';
              try { const p = JSON.parse(data); if (p.error && p.error.message) m = p.error.message; } catch (e2) {}
              cb({ ok: false, retry: true, error: m, log: 'HTTP ' + apiRes.statusCode + ' ' + data.slice(0, 300) });
              return;
            }
            let parsed;
            try { parsed = JSON.parse(data); }
            catch (e) { cb({ ok: false, retry: true, error: 'AI応答の解析に失敗しました', log: 'parse ' + data.slice(0, 300) }); return; }
            if (parsed.error) {
              const em = (typeof parsed.error === 'string') ? parsed.error
                       : (parsed.error.message || JSON.stringify(parsed.error).slice(0, 200));
              cb({ ok: false, retry: true, error: em, log: 'provider ' + JSON.stringify(parsed.error).slice(0, 300) });
              return;
            }
            const content = parsed.choices?.[0]?.message?.content || '';
            const finish  = parsed.choices?.[0]?.finish_reason || '';
            cb({ ok: true, content, finish, model: parsed.model || att.model });
          });
        });
        // 1回あたりの待ち時間に上限を設ける（固まったまま待ち続けないように）
        // 遅いモデルは早めに見切って次へ（最後の保険だけは少し長く待つ）
        r.setTimeout(att.last ? 45000 : 25000, () => { r.destroy(new Error('timeout')); });
        r.on('error', e => cb({ ok: false, retry: true, error: e.message === 'timeout' ? 'AIの応答が時間内に返りませんでした' : e.message, log: 'net ' + e.message }));
        r.write(postData);
        r.end();
      };

      let lastError = 'AIから応答が得られませんでした';
      // 研究用：試したAIごとの結果（モデル名・成否・かかった時間・失敗の理由）を残す
      const tried = [];
      const triedOf = (att, result, ok, why) => tried.push({ model: result.model || att.model, ok: ok, ms: result.ms || 0, why: why || '' });
      const tryAt = (i) => {
        if (i >= attempts.length) {
          sendJSON(res, { error: lastError + '。もう一度お試しください。', content: '' }, 502);
          return;
        }
        const att = attempts[i];
        callOnce(att, (result) => {
          if (!result.ok) {
            triedOf(att, result, false, /timeout/.test(String(result.log || '')) ? '時間切れ' : 'エラー');
            console.error('[AI] try' + (i + 1) + ' model=' + att.model + ' failed: ' + result.log);
            lastError = result.error;
            if (result.retry === false) {
              sendJSON(res, { error: result.error, content: '' }, 429);
              return;
            }
            tryAt(i + 1);
            return;
          }
          if (!isUsable(result.content, result.finish)) {
            triedOf(att, result, false, result.finish === 'length' ? '途中で切れた' : '形が不十分');
            console.warn('[AI] try' + (i + 1) + ' model=' + result.model + ' unusable (finish=' + result.finish
                         + ', len=' + result.content.length + ') → やり直します');
            lastError = result.finish === 'length'
              ? '応答が長すぎて途中で切れました'
              : (result.content ? 'AIがうまく分析できませんでした' : 'AIから空の応答が返りました');
            tryAt(i + 1);
            return;
          }
          console.log('[AI] 成功 try' + (i + 1) + ' model=' + result.model + ' ' + result.ms + 'ms');
          let content = result.content;
          if (!raw) content = content.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
          // 壊れた文字だけを除去する（正しい絵文字は残す）
          content = content
            .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
            .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
            .replace(/\uFFFD/g, '');
          triedOf(att, result, true, '');
          // timing は研究用の記録（採点の結果には影響しない）
          sendJSON(res, { content, model: result.model, attempts: i + 1,
                          timing: { ai_ms: result.ms || 0, server_ms: Date.now() - tReq, attempt: i + 1, tried: tried } });
        });
      };
      tryAt(0);
    });
    return;
  }

  res.writeHead(404); res.end('Not found');
});

server.listen(PORT, () => console.log('manabimap server started on port ' + PORT));
