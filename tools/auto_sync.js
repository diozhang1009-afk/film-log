/* =========================================================
   film-log 每周自动同步（Node ≥18，零依赖）
   用法: node tools/auto_sync.js [repoRoot]
   repoRoot 默认为本脚本上级目录（即仓库根，含 app.js / check.js）。

   流程:
     1. 取数: config.apiUrl 有值则 fetch（并把快照写回 data/）；
        否则读本地快照 data/nbquiet_movies_all.json（UTF-8 带 BOM）。
     2. 解析 status=done、场次日期(UTC+8) ≤ 今天的记录，与 app.js 内 seed() 对账
        （键 = 日期|片名，片名先过 FIX 错字映射）。
     3. 全部新增场次可确定（影片已在库 且 参与者昵称全部已知）
           → 追加场次 + 升版本号 + node check.js + commit + push = 自动发布。
        存在不确定（新片名 / 新昵称 / 0 人场）
           → 不改任何文件，写 PENDING_REVIEW.md + data/auto_sync_pending.json，
             等用户确认后人工（或新窗口）执行 data/auto_sync_pending.json 的补丁。
     4. 任何异常（网络/解析/git）→ exit 1，
        由 auto_sync_run.ps1 链式安排 retryHours 小时后重试，直到成功。

   确定性判定（用户 2026-11-10 口径）:
     - 优先按网站（接口）显示为准：同日同片名单不同 → 用接口名单回写站内；
       接口无该场（缺失）= 手动录入 → 保留站内不动；接口 0 人 → 保留站内待确认；
     - 片名错别字直接归入正确片名（FIX 表）；
     - 同片异名按豆瓣口径（已并入 FIX / seed 现名）；
     - 新昵称若命中 ALIASES 键或「已知名 + 的朋友」模式则视为已知；
     - 同日同片多场且名单不同 → 各自成场（合法）；完全相同名单 → 视为重复跳过。
   ========================================================= */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'auto_sync.config.json'), 'utf8'));

/* 接口片名 → 站内片名（错别字/旧译名；豆瓣口径改名后站内已是正确名） */
const FIX = {
  '碟影重重': '谍影重重',
  '惠子 凝视': '惠子，凝视',
  'EVA终': '新·福音战士剧场版：终',
  'EVA剧场版终': '新·福音战士剧场版：终',
  '土拨鼠日记': '土拨鼠之日',
  '勾魂游戏【15:00开始】': '勾魂游戏',
  '南國再見，南國': '南国再见，南国'
};

function die(msg) { console.error('[auto_sync] FAIL: ' + msg); process.exit(1); }
function log(msg) { console.log('[auto_sync] ' + msg); }

function localDateStr(d, offH) {
  return new Date(d.getTime() + offH * 3600e3).toISOString().slice(0, 10);
}

/* ---------- 1. 取数 ---------- */
/* 接口: GET {apiUrl}，apiUrl 含 {month} 占位符 → 按 YYYY-MM 逐月拉取；
   返回 {movies:[...], serverTime}，整月数据（可能含上月末尾几天补日历，按 id 去重）。 */
async function fetchMonth(month) {
  const url = CFG.apiUrl.replace('{month}', month);
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 60000);
  let res;
  try {
    res = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': 'film-log-auto-sync' } });
  } finally { clearTimeout(t); }
  if (!res.ok) throw new Error('HTTP ' + res.status + ' @ ' + url);
  const j = JSON.parse((await res.text()).replace(/^\uFEFF/, ''));
  const arr = Array.isArray(j) ? j : (j.movies || []);
  log('fetch ' + month + ': ' + arr.length + ' 条 (' + url + ')');
  return arr;
}

async function fetchData() {
  const snapPath = path.join(REPO, CFG.snapshot);
  if (!CFG.apiUrl) {
    if (!fs.existsSync(snapPath)) throw new Error('未配置 apiUrl 且本地快照不存在: ' + CFG.snapshot);
    const arr = JSON.parse(fs.readFileSync(snapPath, 'utf8').replace(/^\uFEFF/, ''));
    log('使用本地快照: ' + CFG.snapshot + '（' + arr.length + ' 条，未配置 apiUrl）');
    return { fresh: arr, months: [] };
  }

  /* 需要拉取的月份：当月 及 前 (monthsBack-1) 个月 */
  const offH = CFG.timezoneOffsetHours || 8;
  const nowLocal = new Date(Date.now() + offH * 3600e3);
  const months = [];
  for (let i = 0; i < (CFG.monthsBack || 2); i++) {
    const d = new Date(Date.UTC(nowLocal.getUTCFullYear(), nowLocal.getUTCMonth() - i, 1));
    months.push(d.toISOString().slice(0, 7));
  }

  const byId = new Map();
  for (const m of months) {
    for (const r of await fetchMonth(m)) if (r && r.id) byId.set(r.id, r);
  }
  const raw = [...byId.values()];

  /* 只读取到当日为止：之后的排片仍可能改动名单，一律不采信、不入快照 */
  const today = localDateStr(new Date(), offH);
  const keep = raw.filter(r => r.startTime && localDateStr(new Date(r.startTime), offH) <= today);
  log('本次拉取去重后: ' + raw.length + ' 场（月份: ' + months.join(', ') + '），截至今日本日(' + today + ') ' + keep.length + ' 场，跳过未来 ' + (raw.length - keep.length) + ' 场');

  /* 快照按 id 累积（保留历史月份，供离线复现）；同样剔除当日之后的数据 */
  const snap = new Map();
  if (fs.existsSync(snapPath)) {
    try {
      const old = JSON.parse(fs.readFileSync(snapPath, 'utf8').replace(/^\uFEFF/, ''));
      for (const r of (Array.isArray(old) ? old : (old.movies || []))) if (r && r.id) snap.set(r.id, r);
    } catch (e) { log('旧快照解析失败，忽略: ' + e.message); }
  }
  for (const r of keep) snap.set(r.id, r);
  const snapOut = [...snap.values()].filter(r => r.startTime && localDateStr(new Date(r.startTime), offH) <= today);
  fs.mkdirSync(path.dirname(snapPath), { recursive: true });
  fs.writeFileSync(snapPath, JSON.stringify(snapOut, null, 2), 'utf8');
  log('快照已更新: ' + CFG.snapshot + '（累计 ' + snapOut.length + ' 条，均为 ≤' + today + '）');
  return { fresh: keep, months, futureSkipped: raw.length - keep.length };
}

/* ---------- 2. 解析 app.js ---------- */
function extractSeed(appJs) {
  const a = appJs.indexOf('function seed(){');
  const b = appJs.indexOf('];\n}', a);
  if (a < 0 || b < 0) throw new Error('app.js 中未找到 seed() 数组');
  return { arr: JSON.parse(appJs.slice(appJs.indexOf('[', a), b + 1)), start: a, end: b + 4 };
}
function extractAliases(appJs) {
  const m = appJs.match(/const ALIASES = \{([\s\S]*?)\};/);
  const map = new Map();
  if (m) for (const mm of m[1].matchAll(/'((?:[^'\\]|\\.)+)'\s*:\s*'((?:[^'\\]|\\.)+)'/g)) map.set(mm[1], mm[2]);
  return map;
}
function canon(name, AL) {
  const n = String(name || '').trim();
  return AL.get(n) || n;
}

/* ---------- 豆瓣补全（新片：类型 / 评分 / 片长 / 主演 / 简介 / 原名） ---------- */
const DB_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function dbJson(url, referer, tries) {
  for (let i = 0; i < (tries || 2); i++) {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 20000);
      let res;
      try {
        res = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': DB_UA, 'Referer': referer } });
      } finally { clearTimeout(t); }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return JSON.parse((await res.text()).replace(/^\uFEFF/, ''));
    } catch (e) {
      if (i === (tries || 2) - 1) throw e;
      await sleep(4000);
    }
  }
}
function toMinutes(s) {
  const m = String(s || '').match(/\d+/);
  return m ? Number(m[0]) : '';
}
async function enrichFilm(title, year) {
  try {
    const hits = await dbJson('https://movie.douban.com/j/subject_suggest?q=' + encodeURIComponent(title), 'https://movie.douban.com/');
    const movies = (hits || []).filter(x => x.type === 'movie');
    if (!movies.length) { log('豆瓣未匹配《' + title + '》，使用接口资料'); return null; }
    const pick = movies.find(x => String(x.year) === String(year)) || movies[0];
    await sleep(3000);
    const d = await dbJson('https://m.douban.com/rexxar/api/v2/movie/' + pick.id, 'https://m.douban.com/');
    return {
      year: d.year || pick.year || '',
      original: (d.original_title && d.original_title !== title) ? d.original_title : '',
      director: (d.directors || []).map(x => x.name).join(' / '),
      rating: d.rating && d.rating.value ? String(d.rating.value) : '',
      tags: (d.genres || []).join(' · '),
      cast: (d.actors || []).slice(0, 3).map(x => x.name),
      duration: toMinutes((d.durations && d.durations[0]) || ''),
      synopsis: (d.intro || '').replace(/\s+/g, ' ').slice(0, 400)
    };
  } catch (e) {
    log('豆瓣补全失败《' + title + '》: ' + e.message + '（使用接口资料）');
    return null;
  }
}

/* ---------- 3. 对账 ---------- */
function main() {
  fetchData().then(async ({ fresh: records, months, futureSkipped }) => {
    const appJsPath = path.join(REPO, 'app.js');
    const appJs = fs.readFileSync(appJsPath, 'utf8');
    const { arr: seed, start, end } = extractSeed(appJs);
    const AL = extractAliases(appJs);
    const offH = CFG.timezoneOffsetHours || 8;
    const today = localDateStr(new Date(), offH);

    /* 已有场次：按「日期|片名」分组（同日同片可能有多场，逐一匹配，不能只留最后一条） */
    const seedGroups = new Map();
    const knownPeople = new Set();
    for (const f of seed) for (const w of (f.watches || [])) {
      const k = w.date + '|' + f.title;
      if (!seedGroups.has(k)) seedGroups.set(k, []);
      seedGroups.get(k).push({ people: new Set((w.people || []).map(p => canon(p, AL))), watch: w, used: false });
      for (const p of w.people || []) knownPeople.add(canon(p, AL));
    }
    const sigOf = set => [...set].sort().join('|');

    /* 接口已完成、日期 ≤ 今天 的记录 → 候选（同时保留未开始的，仅用于统计） */
    const sessions = [];
    const apiByKey = new Map();
    let apiMin = null, apiMax = null;
    for (const r of records) {
      if (!r || !r.startTime) continue;
      const date = localDateStr(new Date(r.startTime), offH);
      if (date > today) continue;   // 双保险：当日之后一律不读取
      apiMin = (!apiMin || date < apiMin) ? date : apiMin;
      apiMax = (!apiMax || date > apiMax) ? date : apiMax;
      if (r.status !== 'done') continue;
      const people = [...new Set((r.participants || []).map(p => String(p.nickname || '').trim()).filter(Boolean))];
      const s = { date, title: FIX[(r.title || '').trim()] || (r.title || '').trim(), people, year: r.year, director: r.director || '', intro: r.intro || '', apiId: r.id };
      sessions.push(s);
      const k = s.date + '|' + s.title;
      if (!apiByKey.has(k)) apiByKey.set(k, []);
      apiByKey.get(k).push(s);
    }

    /* 与 seed 对账（用户 2026-11-10 口径）：
       - 优先按网站（接口）显示为准 → 同日同片名单不同时，以接口名单回写站内；
       - 接口里没有该场（缺失）= 手动录入，保留站内不动；
       - 接口内完全重复（同日|同片|同名单）→ 跳过。 */
    const newOnes = [];
    const seenFull = new Set();
    const conflicts = [];
    const updates = [];
    for (const s of sessions) {
      const k = s.date + '|' + s.title;
      const groups = seedGroups.get(k);
      if (groups) {
        const apiSet = new Set(s.people.map(p => canon(p, AL)));
        /* 先找名单完全一致且未被占用的场次 */
        const hit = groups.find(g => !g.used && sigOf(g.people) === sigOf(apiSet));
        if (hit) { hit.used = true; continue; }
        /* 再找一条未占用的场次做名单回写 */
        const cand = groups.find(g => !g.used);
        if (cand) {
          cand.used = true;
          const c = { date: s.date, title: s.title, seed: cand.people.size, api: apiSet.size, onlySeed: [...cand.people].filter(p => !apiSet.has(p)), onlyApi: [...apiSet].filter(p => !cand.people.has(p)) };
          conflicts.push(c);
          /* 接口 0 人 → 数据不全，保留站内待人工确认；否则按接口回写 */
          if (s.people.length) updates.push({ date: s.date, title: s.title, people: s.people, onlySeed: c.onlySeed, onlyApi: c.onlyApi, watch: cand.watch });
        } else {
          /* 站内该日该片场次已全部占用 → 接口多出来的一场算新增 */
          const fk = k + '|' + sigOf(apiSet);
          if (seenFull.has(fk)) { log('跳过接口重复记录: ' + fk); continue; }
          seenFull.add(fk);
          newOnes.push(s);
        }
        continue;
      }
      const fk = k + '|' + sigOf(new Set(s.people.map(p => canon(p, AL))));
      if (seenFull.has(fk)) { log('跳过接口重复记录: ' + fk); continue; }
      seenFull.add(fk);
      newOnes.push(s);
    }

    /* 缺失：窗口内（接口日期范围）站内有、接口无的场次 */
    const missing = [];
    if (apiMin) {
      for (const f of seed) for (const w of (f.watches || [])) {
        if (w.date < apiMin || w.date > apiMax) continue;
        if (!apiByKey.has(w.date + '|' + f.title)) missing.push({ date: w.date, title: f.title, people: (w.people || []).length });
      }
    }

    log('--- 对账 ---');
    log('接口窗口: ' + (apiMin || '-') + ' ~ ' + (apiMax || '-') + '（截至当日），已完成 ' + sessions.length + ' 场，未开始 ' + (records.length - sessions.length) + ' 场；当日之后跳过 ' + (futureSkipped || 0) + ' 场');
    log('新增(接口有站内无): ' + newOnes.length + ' | 缺失(站内有接口无,手动录入保留): ' + missing.length + ' | 冲突(同日同片名单不同): ' + conflicts.length + '（按接口回写 ' + updates.length + '）');
    for (const c of conflicts) log('  冲突 ' + c.date + '《' + c.title + '》站内' + c.seed + '人 / 接口' + c.api + '人 → ' + (c.api ? '以接口为准回写' : '接口 0 人，保留站内'));
    for (const m of missing) log('  缺失 ' + m.date + '《' + m.title + '》' + m.people + '人（手动录入，保留）');

    if (!newOnes.length && !updates.length) {
      log('无新增、无名单变更（接口已完成场次已全部在库且一致）。今天: ' + today);
      writeReport({ ranAt: new Date().toISOString(), today, apiWindow: [apiMin, apiMax], months, futureSkipped, apiDone: sessions.length, added: 0, updated: 0, missing: missing.length, conflicts: conflicts.length, published: false, note: '无变更' });
      return;
    }

    /* 新片 / 新昵称 / 0 人场：
       - 默认自动收录（CFG.autoAddFilms 不为 false）：新片自动补元数据，新昵称直接入库；
       - 仅当显式关闭 autoAddFilms 时，才写待审文件转人工。 */
    const knownTitles = new Set(seed.map(f => f.title));
    const newTitles = [...new Set(newOnes.filter(s => !knownTitles.has(s.title)).map(s => s.title))];
    const unknownPeople = [...new Set(newOnes.flatMap(s => s.people.filter(p => {
      const c = canon(p, AL);
      if (knownPeople.has(c)) return false;
      const mFriend = /^(.+)的朋友$/.exec(c);
      if (mFriend && knownPeople.has(mFriend[1])) return false;
      return true;
    }).map(p => canon(p, AL))))];
    const emptySessions = newOnes.filter(s => !s.people.length);

    if (unknownPeople.length) log('新增昵称（自动收录 ' + unknownPeople.length + '）: ' + unknownPeople.join('、'));
    if (emptySessions.length) log('0 人场次（照常录入）: ' + emptySessions.map(s => s.date + '《' + s.title + '》').join('；'));

    if (newTitles.length && CFG.autoAddFilms === false) {
      const reasons = newTitles.map(t => {
        const s = newOnes.find(x => x.title === t);
        return { date: s.date, title: t, people: s.people, reasons: ['新片名《' + t + '》不在库中（autoAddFilms 已关闭）'] };
      });
      /* 不确定 → 只写待审文件，不动数据 */
      const lines = ['# film-log 自动同步 · 待人工确认', '', '- 生成时间: ' + new Date().toLocaleString('zh-CN'),
        '- 数据源: ' + (CFG.apiUrl ? '接口 ' + CFG.apiUrl + '（月份 ' + months.join(', ') + '）' : '本地快照'),
        '- 接口窗口: ' + apiMin + ' ~ ' + apiMax + '，已完成 ' + sessions.length + ' 场',
        '- 对账: 新增 ' + newOnes.length + ' / 缺失 ' + missing.length + ' / 冲突 ' + conflicts.length,
        '', '## 本轮待确认的新场次（未录入，未发布）', ''];
      for (const r of reasons) lines.push('### ' + r.date + '《' + r.title + '》', '- 人数: ' + r.people.length + '（' + r.people.join('、') + '）', '- 原因: ' + r.reasons.join('；'), '');
      if (conflicts.length) {
        lines.push('## 冲突场次（以接口为准回写；接口 0 人则保留站内）', '');
        for (const c of conflicts) lines.push('- ' + c.date + '《' + c.title + '》站内 ' + c.seed + ' 人 / 接口 ' + c.api + ' 人；仅接口有: ' + (c.onlyApi.join('、') || '无') + '；仅站内有: ' + (c.onlySeed.join('、') || '无'));
        lines.push('');
      }
      lines.push('## 处理方式', '', '确认无误后，在任意窗口说明「按 data/auto_sync_pending.json 录入并发布」即可。');
      fs.writeFileSync(path.join(REPO, CFG.pendingReviewFile), lines.join('\n'), 'utf8');
      fs.mkdirSync(path.dirname(path.join(REPO, CFG.pendingDataFile)), { recursive: true });
      fs.writeFileSync(path.join(REPO, CFG.pendingDataFile), JSON.stringify({ ranAt: new Date().toISOString(), months, apiWindow: [apiMin, apiMax], sessions: newOnes, uncertain: reasons, conflicts, missing }, null, 2), 'utf8');
      log('存在不确定项 ' + reasons.length + ' 条 → 已写 ' + CFG.pendingReviewFile + '，未发布（无需重试）。');
      writeReport({ ranAt: new Date().toISOString(), today, apiWindow: [apiMin, apiMax], months, futureSkipped, apiDone: sessions.length, added: newOnes.length, missing: missing.length, conflicts: conflicts.length, uncertain: reasons.length, published: false, note: '待人工确认' });
      return;
    }

    /* 全部确定 → 按接口回写名单 + 补录新片 + 追加新场次 */
    for (const u of updates) {
      if (u.watch) u.watch.people = u.people;
    }

    /* 新片：先豆瓣补全元数据，失败则用接口资料兜底 */
    const created = [];
    if (newTitles.length) {
      let nextId = Math.max(0, ...seed.map(f => Number(f.id) || 0)) + 1;
      for (const t of newTitles) {
        const s = newOnes.find(x => x.title === t);
        const meta = (CFG.douban && CFG.douban.enabled === false) ? null : await enrichFilm(t, s.year);
        seed.push({
          id: nextId++,
          title: t,
          original: (meta && meta.original) ? (t + ' / ' + meta.original) : '',
          year: String((meta && meta.year) || s.year || ''),
          director: (meta && meta.director) || s.director || '',
          rating: (meta && meta.rating) || '',
          tags: (meta && meta.tags) || '',
          poster: '',
          synopsis: (meta && meta.synopsis) || s.intro || '',
          watches: [],
          cast: (meta && meta.cast) || [],
          duration: (meta && meta.duration) || ''
        });
        created.push(t + (meta ? '' : '（无豆瓣资料）'));
        if (newTitles.indexOf(t) < newTitles.length - 1) await sleep(2500);
      }
      log('自动补录新片 ' + created.length + ': ' + created.join('、'));
    }

    const byTitle = new Map();
    for (const s of newOnes) {
      if (!byTitle.has(s.title)) byTitle.set(s.title, []);
      byTitle.get(s.title).push({ date: s.date, people: s.people });
    }
    for (const f of seed) {
      const adds = byTitle.get(f.title);
      if (!adds) continue;
      f.watches = f.watches || [];
      for (const a of adds) f.watches.push(a);
    }
    const newRegion = 'function seed(){\n  return ' + JSON.stringify(seed, null, 2) + ';\n}';
    fs.writeFileSync(appJsPath, appJs.slice(0, start) + newRegion + appJs.slice(end), 'utf8');

    /* 升版本号 */
    const ts = new Date().toISOString().replace(/[-T:]/g, '').replace('Z', '').slice(0, 14);
    const localTs = ts; // UTC 时间戳足够唯一
    for (const rel of ['build.json', 'index.html']) {
      const p = path.join(REPO, rel);
      const src = fs.readFileSync(p, 'utf8');
      if (!/2026\d{10}/.test(src)) throw new Error(rel + ' 未找到旧版本号');
      fs.writeFileSync(p, src.replace(/2026\d{10}/g, localTs), 'utf8');
    }

    /* 校验 + 发布 */
    execFileSync('node', ['--check', 'app.js'], { cwd: REPO, stdio: 'inherit' });
    execFileSync('node', ['check.js'], { cwd: REPO, stdio: 'inherit' });
    const msg = ['feat: auto-sync ' + newOnes.length + ' new / ' + updates.length + ' updated sessions (' + new Date().toLocaleString('zh-CN') + ')',
      '', ...(created.length ? ['[新片] ' + created.join('、'), ''] : []),
      ...newOnes.map(s => '+ ' + s.date + '《' + s.title + '》' + s.people.length + '人'),
      ...updates.map(u => '~ ' + u.date + '《' + u.title + '》' + u.people.length + '人（移除: ' + (u.onlySeed.join('、') || '无') + '）')].join('\n');
    const mf = path.join(REPO, '.git', 'AUTO_COMMIT_MSG.txt');
    fs.writeFileSync(mf, msg, 'utf8');
    execFileSync('git', ['add', 'app.js', 'index.html', 'build.json', CFG.snapshot], { cwd: REPO, stdio: 'inherit' });
    execFileSync('git', ['commit', '-F', mf], { cwd: REPO, stdio: 'inherit' });
    fs.unlinkSync(mf);
    execFileSync('git', ['push'], { cwd: REPO, stdio: 'inherit' });
    log('已自动发布 ' + newOnes.length + ' 新增 / ' + updates.length + ' 名单更新 / 新片 ' + created.length + '，版本 ' + localTs + '。');
    writeReport({ ranAt: new Date().toISOString(), today, apiWindow: [apiMin, apiMax], months, futureSkipped, apiDone: sessions.length, added: newOnes.length, updated: updates.length, missing: missing.length, conflicts: conflicts.length, created, published: true, sessions: newOnes.map(s => s.date + '|' + s.title), updatedSessions: updates.map(u => u.date + '|' + u.title) });
  }).catch(e => die(e && e.message || String(e)));

  function writeReport(obj) {
    try {
      fs.mkdirSync(path.dirname(path.join(REPO, CFG.reportFile)), { recursive: true });
      fs.writeFileSync(path.join(REPO, CFG.reportFile), JSON.stringify(obj, null, 2), 'utf8');
    } catch (_) { /* 报告失败不影响主流程 */ }
  }
}
main();
