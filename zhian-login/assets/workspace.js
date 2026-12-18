/* =========================================================
   知安 · 任务工作区
   ---------------------------------------------------------
   交流与工作区的衔接规则（严格按需求文档）：
     1. 交流中先给计划卡，用户点「开始练习」才展开工作区 —— 意图不自动推界面
     2. 工作区里对话不消失，缩到右侧助手栏；可「收起」成悬浮球、可「固定」
     3. 作答结果回注同一任务（task / attempt），回到对话后仍可查
     4. 答案与解析由服务端在提交后下发，前端拿不到未开放的答案
   ========================================================= */
(function () {
  'use strict';

  var Z = window.ZA;
  var $ = Z.$;

  var state = {
    open: false,
    taskId: 0,
    title: '',
    kind: 'answer',       // answer / read / lesson / question / assign / portfolio
    questions: [],
    answers: {},
    supports: {},       // {qid: independent|hint_general|hint_key|answer_shown}
    hints: {},          // {qid: {level, content, label}}
    results: null,
    submitted: false,
    pinned: false
  };

  function el(id) { return document.getElementById(id); }

  /* ---------------------------------------------------------- 外壳 */

  function openShell(opts) {
    if (!state.open) {
      window.ZAHome.pushLayer('workspace');
      document.body.style.overflow = 'hidden';
      el('wsSideBody').innerHTML = '';   // 新一次展开：助手栏从空白开始
    }
    state.open = true;
    el('wsView').hidden = false;
    el('wsView').classList.remove('side-off');
    el('wsBall').hidden = true;

    if (opts.agent) el('wsAgent').textContent = opts.agent;
    if (opts.sideRole) el('wsSideRole').textContent = opts.sideRole;
    if (opts.taskName) el('wsTaskName').textContent = opts.taskName;
    if (opts.tag) el('wsTag').textContent = opts.tag;
    if (opts.title) el('wsTitle').textContent = opts.title;
    el('wsStatus').innerHTML = opts.status
      ? '<button class="ws-status-btn" type="button">' + esc(opts.status) + '</button>' : '';
  }

  function close() {
    el('wsView').hidden = true;
    el('wsBall').hidden = true;
    document.body.style.overflow = '';
    state.open = false;
    window.ZAHome.forgetLayer('workspace');
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /* ---------------------------------------------------------- 练习 */

  async function openPractice(data) {
    data = data || {};
    state.kind = 'answer';
    openShell({
      agent: '学习辅导', sideRole: '学习辅导',
      taskName: '作答工作区', tag: '自主练习',
      title: '正在准备练习…'
    });
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在按你的要求选题…</p></div>';
    el('wsSideBody').innerHTML = '';

    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await window.Backend.post('/practice/start', {
        count: data.count || 3,
        kw: data.kw || '',
        qtype: data.qtype || '',
        chapter: data.chapter || '',
        difficulty: data.difficulty || '',
        goal: data.goal || '',
        user_id: user.id || 0
      });
      state.taskId = res.task_id;
      state.title = res.title;
      state.questions = res.questions || [];
      state.answers = {};
      state.supports = {};
      state.hints = {};
      state.results = null;
      state.submitted = false;
      el('wsTitle').textContent = res.title;
      renderPractice();
      // 选题范围被放宽时，说清楚为什么，别让学生以为没按自己的要求出题
      var head = '已按「' + (data.kw || data.qtype || '全课程') + '」为你选了 ' +
        state.questions.length + ' 道题。';
      var tail = '做完点提交，我会逐题给你判定与解析。';
      sideSay(res.note ? (res.note + tail) : (head + tail));
      loadMyTasks();
    } catch (e) {
      el('wsTitle').textContent = '练习';
      el('wsContent').innerHTML =
        '<div class="ws-q"><p class="ws-q-stem">选题失败：' + esc(e.message || '未知错误') + '</p></div>';
    }
  }

  function renderPractice() {
    var html = '';
    if (state.submitted) html += feedbackCard();
    state.questions.forEach(function (q, i) { html += questionCard(q, i); });

    html += '<div class="ws-actions">';
    if (state.submitted) {
      html += '<button class="ws-btn" type="button" data-act="again">再练一组</button>' +
              '<button class="ws-btn ghost" type="button" data-act="back">回到对话</button>';
    } else {
      html += '<button class="ws-btn" type="button" data-act="submit">提交作答</button>' +
              '<span class="plan-hint">共 ' + state.questions.length + ' 题 · 可先自测再提交</span>';
    }
    html += '</div>';
    el('wsContent').innerHTML = html;
    // 提交后回到顶部，让「X/Y 题正确」的反馈卡先被看到（对应图9的阅读顺序）
    if (state.submitted) el('wsContent').scrollTop = 0;
  }

  function feedbackCard() {
    var s = state.summary || { total: 0, right: 0, rate: null };
    if (!s.total) {
      return '<div class="ws-fb"><div class="ws-fb-hd"><strong>本轮已完成</strong>' +
        '<em>主观题</em></div><p>本轮为主观题，已记录作答。' +
        '参考要点与评价建议已保存到学习记录，可在对话里继续追问。</p></div>';
    }
    var wrong = s.total - s.right;
    return '<div class="ws-fb"><div class="ws-fb-hd"><strong>本轮练习结果</strong>' +
      '<em>' + s.right + '/' + s.total + ' 题正确</em></div>' +
      '<p>' + (wrong === 0
        ? '全部答对。可以用「再练一组」换成另一批题，检查是否真的记住了判断依据。'
        : '有 ' + wrong + ' 题未答对，建议对照下方解析看清判断依据，再用「再练一组」验证一次。') +
      '</p></div>';
  }

  function questionCard(q, idx) {
    var r = null;
    if (state.results) {
      state.results.forEach(function (x) { if (x.id === q.id) r = x; });
    }
    var picked = state.answers[q.id] || '';
    var opts = (q.options || []).map(function (o) {
      var cls = 'ws-opt';
      if (r && r.objective) {
        if (String(o.key).toUpperCase() === String(r.correct).toUpperCase()) cls += ' ok';
        else if (picked && String(o.key).toUpperCase() === String(picked).toUpperCase()) cls += ' bad';
      } else if (picked && String(o.key).toUpperCase() === String(picked).toUpperCase()) {
        cls += ' sel';
      }
      return '<div class="' + cls + '" data-q="' + q.id + '" data-k="' + esc(o.key) + '">' +
        '<span class="k">' + esc(o.key) + '</span><span>' + esc(o.text) + '</span></div>';
    }).join('');

    var foot = '';
    if (r) {
      var cls = r.objective ? (r.is_right ? 'right' : 'wrong') : '';
      var txt = r.objective
        ? (r.is_right ? '作答正确' : '作答有误') + ' · ' + (r.supportLabel || '')
        : '主观题·已记录';
      if (r.support && r.support !== 'independent') txt = r.supportLabel;
      foot = '<div class="ws-q-foot">' +
        '<span>你的选择 <b>' + esc(r.your || '未作答') + '</b></span>' +
        (r.objective ? '<span>正确答案 <b>' + esc(r.correct) + '</b></span>' : '') +
        '<span class="' + cls + '">' + txt + '</span></div>';
      if (r.analysis) {
        foot += '<div class="ws-ana"><em>解析</em>' + esc(r.analysis) + '</div>';
      } else if (!r.objective) {
        foot += '<div class="ws-ana"><em>参考要点</em>本题为主观题，评价建议由教师复核后发布。</div>';
      }
      if (r.support === 'answer_shown') {
        foot += '<div class="ws-ana"><em>提醒</em>本题已展示过解法，这个结果记为「辅导后的进展」；' +
          '要判断是否真的会独立运用，需要一道没看过解法的变式题再观察一次。</div>';
      }
    }

    // 提示区（未提交时可用）：三档，逐档放宽，且都会留下记录
    var hintHtml = '';
    var h = state.hints[q.id];
    if (!state.submitted) {
      hintHtml = '<div class="ws-hint"><span class="ws-hint-t">需要提示？</span>' +
        [1, 2, 3].map(function (lv) {
          var name = ['思路提示', '关键步骤', '看答案'][lv - 1];
          var used = h && h.level >= lv;
          return '<button class="ws-hint-btn' + (used ? ' used' : '') + '" type="button" ' +
            'data-hint="' + lv + '" data-q="' + q.id + '"' + (used ? ' disabled' : '') + '>' + name + '</button>';
        }).join('') + '</div>';
      if (h) hintHtml += '<div class="ws-hint-body"><em>' + esc(h.label) + '</em>' + esc(h.content) + '</div>';
    }

    return '<div class="ws-q" data-qid="' + q.id + '">' +
      '<p class="ws-q-stem">第 ' + (idx + 1) + ' 题：' + esc(q.stem) + '</p>' +
      '<div class="ws-opts">' + opts + '</div>' + hintHtml + foot + '</div>';
  }

  /* 要提示：三档递进，服务端落库留痕；用过哪一档会决定这题的结论口径 */
  async function requestHint(qid, level) {
    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await window.Backend.post('/practice/hint', {
        question_id: qid, level: level, task_id: state.taskId, user_id: user.id || 0
      });
      var prev = state.hints[qid];
      if (!prev || prev.level < level) {
        state.hints[qid] = { level: level, content: res.content, label: res.label };
        state.supports[qid] = res.support;
      }
      renderPractice();
      if (level === 3) Z.toast('已显示答案，本题记为「已看答案，需变式验证」');
    } catch (e) {
      Z.toast('获取提示失败：' + (e.message || '未知错误'));
    }
  }

  async function submitPractice() {    if (state.submitted) return;
    var answers = state.answers;
    var keys = Object.keys(answers);
    if (!keys.length) { Z.toast('先选一个答案再提交'); return; }
    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await window.Backend.post('/practice/submit', {
        task_id: state.taskId, answers: answers, supports: state.supports,
        user_id: user.id || 0
      });
      state.results = res.results;
      state.summary = res.summary;
      state.submitted = true;
      renderPractice();
      var s = res.summary;
      sideSay(s.total
        ? '本轮 ' + s.right + '/' + s.total + ' 正确。想让我就某一题再展开讲讲，告诉我题号就行。'
        : '本轮是主观题，我已记录你的作答。要不要我帮你对照评价要点过一遍？');
      loadMyTasks();
    } catch (e) {
      Z.toast('提交失败：' + (e.message || '未知错误'));
    }
  }

  /* ---------------------------------------------------------- 右侧助手 */

  function sideSay(text, opts) {
    opts = opts || {};
    var body = el('wsSideBody');
    var d = document.createElement('div');
    d.className = 'ws-msg ' + (opts.me ? 'me' : 'ai');
    if (!opts.me) {
      d.innerHTML = '<div class="who">知安 · ' + esc(el('wsSideRole').textContent) + '</div>';
    }
    d.appendChild(document.createTextNode(text));
    body.appendChild(d);
    body.scrollTop = body.scrollHeight;
    return d;
  }

  async function sideAsk() {
    var box = el('wsInput');
    var text = box.value.trim();
    if (!text) return;
    box.value = '';
    growSideInput();
    el('wsSend').disabled = true;
    sideSay(text, { me: true });

    // 命题编审：侧边输入作为补充出题指令（解析题型与数量）
    if (state.kind === 'question') {
      var qt = /判断/.test(text) ? '判断题' : (/简答/.test(text) ? '简答题'
        : (/情境|案例|分析/.test(text) ? '情境分析题' : '单选题'));
      var mm = text.match(/(\d+)\s*道/);
      var n = mm ? Math.min(parseInt(mm[1], 10), 8) : 2;
      var p2 = Object.assign({}, qb.params, { qtype: qt, count: n });
      sideSay('按「' + qt + ' · ' + n + " 题」再出一组…");
      await genQuestions(p2, true);
      return;
    }

    // 资料库：侧边输入作为资料筛选词
    if (state.kind === 'assets') {
      am.kw = text.trim();
      renderAssets();
      sideSay('已按「' + am.kw + '」筛选资料。点「阅读」可直接打开，上传的资料也能在这里重建索引或删除。');
      return;
    }

    // 成果库：侧边输入作为检索词
    if (state.kind === 'portfolio') {
      pf.kw = text.trim();
      await loadPortfolio();
      sideSay('已按「' + pf.kw + '」检索，共 ' + pf.items.length +
        ' 份成果。点卡片上的「复用」可把它载入新工作区。');
      return;
    }

    // 备课编辑：侧边输入就是修改意见
    if (state.kind === 'lesson' && ls.lesson) {
      await lessonRevise(text, ls.reviseSection);
      box.placeholder = '有问题，随时问知安…';
      return;
    }

    var node = sideSay('…');
    var acc = '';
    try {
      var currentUser = window.ZAHome.currentUser() || {};
      var workspaceAgent = {
        read: 'learn', answer: 'practice', lesson: 'teacher', question: 'teacher',
        doassign: 'test', grading: 'evaluate', myasks: 'qa', myassign: 'test'
      }[state.kind] || 'manager';
      await window.LLMProvider.streamChat(
        { messages: [{ role: 'user', content: text }], role: currentUser.role || 'student',
          userId: currentUser.id, chatId: 'workspace-' + (state.kind || 'general') + '-' + (state.taskId || 0),
          agent: workspaceAgent },
        function (delta) {
          acc += delta;
          node.textContent = '';
          node.appendChild(document.createTextNode(acc));
          el('wsSideBody').scrollTop = el('wsSideBody').scrollHeight;
        });
    } catch (e) {
      node.textContent = '暂时没能连上课程服务：' + (e.message || '未知错误');
    }
  }

  async function loadMyTasks() {
    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await window.Backend.get('/tasks?user_id=' + (user.id || 0));
      if (!res.items || !res.items.length) return;
      var body = el('wsSideBody');
      // 同一份列表只留最新一张，避免每次提交都堆一张
      Array.prototype.forEach.call(body.querySelectorAll('.ws-art[data-list="tasks"]'),
        function (n) { n.remove(); });
      var wrap = document.createElement('div');
      wrap.className = 'ws-art';
      wrap.setAttribute('data-list', 'tasks');
      wrap.innerHTML =
        '<div class="ws-art-hd"><span class="dot2"></span>我的任务 ' + res.items.length + ' 个</div>' +
        res.items.slice(0, 4).map(function (t) {
          return '<div class="ws-art-t" style="font-weight:400;font-size:12.5px">· ' +
            esc(t.title) + '</div>';
        }).join('');
      body.appendChild(wrap);
      body.scrollTop = body.scrollHeight;
    } catch (e) { /* 侧栏任务卡失败不打扰用户 */ }
  }

  /* ---------------------------------------------------------- 阅读工作区 */

  var rd = { assetId: 0, page: 1, total: 0, scale: 1, toc: [], title: '',
             kind: '', mode: 'original', pptToken: 0, pptViewer: null, location: '\u9875', noPhysicalPosition: false };

  async function openReader(assetId, page) {
    if (!assetId) { Z.toast('未指定资料'); return; }
    state.kind = 'read';
    rd.assetId = assetId;
    rd.page = page || 1;
    rd.scale = 1;
    openShell({
      agent: '学习辅导', sideRole: '学习辅导',
      taskName: '阅读工作区', tag: '课程资料', title: '正在打开…'
    });
    el('wsContent').innerHTML = '<div class="rd-empty">正在载入资料…</div>';
    try {
      var tocRes = await window.Backend.get('/assets/' + assetId + '/toc');
      rd.toc = tocRes.toc || [];
      rd.title = (tocRes.asset && tocRes.asset.title) || '课程资料';
      rd.kind = (tocRes.asset && tocRes.asset.kind) || '';
      rd.indexStatus = (tocRes.asset && tocRes.asset.index_status) || '';
      rd.location = (rd.kind === 'ppt' || rd.kind === 'pptx') ? '\u5f20\u5e7b\u706f\u7247'
        : (/docx|xlsx|xls|txt|image/i.test(rd.kind) ? '\u6587\u672c\u7247\u6bb5' : '\u9875');
      rd.noPhysicalPosition = false;
      // PDF / PPT 先看原文件版式；TXT/MD 和离线演示版没有原文件可读，走文字版
      rd.offline = !!(window.Backend && window.Backend.online === false);
      rd.mode = (!rd.offline && (rd.kind === 'pdf' || rd.kind === 'ppt')) ? 'original' : 'text';
      rd.pptToken++;
      rd.pptViewer = null;
      el('wsTitle').textContent = rd.title;
      await loadReaderPage(rd.page);
      sideSay('已打开《' + rd.title + '》。可以在左边翻页、搜索，或选中一段文字让我讲解 —— 我引用的页码都来自这里。');
    } catch (e) {
      el('wsContent').innerHTML = '<div class="rd-empty">打开失败：' + esc(e.message || '未知错误') + '</div>';
    }
  }

  async function loadReaderPage(page, skipRender) {
    var res = await window.Backend.get('/assets/' + rd.assetId + '/pages?page=' + page);
    rd.page = page;
    rd.total = res.total || 0;
    rd.text = res.text || '';
    rd.heading = res.heading || '';
    rd.noPhysicalPosition = /^Dify\s+\u77e5\\u8bc6\\u7247\\u6bb5/.test(rd.heading);
    if (rd.noPhysicalPosition) { rd.location = '\u77e5\u8bc6\u7247\u6bb5'; rd.mode = 'text'; }
    rd.hasText = res.has_text;
    if (!skipRender) renderReader();
  }

  /* 源文多是「按版面断行」（一行十几个字），直接换行读起来很碎。
     这里按句末标点重新并段，并去掉与页标题重复的首行。 */
  function formatBody(text, heading) {
    var lines = String(text || '').split('\n').map(function (s) { return s.trim(); })
      .filter(function (s) { return s; });
    if (lines.length && heading && lines[0].indexOf(heading.slice(0, 12)) === 0) lines.shift();

    var paras = [], cur = '';
    lines.forEach(function (l) {
      cur = cur ? cur + ' ' + l : l;
      if (/[。！？；：!?;:]$/.test(l) || cur.length > 90) { paras.push(cur); cur = ''; }
    });
    if (cur) paras.push(cur);
    return paras.map(function (p) {
      // PDF 抽出来的中文之间常夹着排版空格，去掉更接近原文阅读感
      p = p.replace(/([\u4e00-\u9fa5，。！？；：、）】])\s+(?=[\u4e00-\u9fa5（【])/g, '$1');
      return '<p>' + esc(p) + '</p>';
    }).join('');
  }

  /* 原版预览：PDF 交给浏览器内置阅读器，PPT 由前端引擎直接打开原始 pptx（不转格式）。
     预览引擎按需加载，只有真正打开 PPT 时才下载，不影响首页和其他工作区。 */
  function ensurePPTXLib() {
    if (window.PPTXPreview) return Promise.resolve();
    if (window.__zaPptxLib) return window.__zaPptxLib;
    window.__zaPptxLib = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'assets/vendor/pptx-preview.js';
      s.onload = function () {
        if (window.PPTXPreview) resolve();
        else { window.__zaPptxLib = null; reject(new Error('预览引擎未就绪')); }
      };
      s.onerror = function () { window.__zaPptxLib = null; reject(new Error('预览引擎加载失败')); };
      document.head.appendChild(s);
    });
    return window.__zaPptxLib;
  }

  async function loadPPTX() {
    if (rd.kind !== 'ppt' || rd.mode !== 'original') return;
    var host = el('rdPpt');
    if (!host) return;
    var token = ++rd.pptToken;
    host.innerHTML = '<div class="rd-ppt-tip">正在加载幻灯片…</div>';
    try {
      await ensurePPTXLib();
      var res = await fetch('/api/assets/' + rd.assetId + '/file', { credentials: 'same-origin' });
      if (!res.ok) throw new Error('读取课件失败（' + res.status + '）');
      var buf = await res.arrayBuffer();
      if (token !== rd.pptToken || !el('rdPpt')) return;
      host.innerHTML = '';
      var viewer = window.PPTXPreview.init(host, { width: 960, height: 540 });
      await viewer.preview(buf);
      if (token !== rd.pptToken) return;
      rd.pptViewer = viewer;
      var n = host.querySelectorAll('.pptx-preview-slide-wrapper').length;
      if (n) {
        rd.total = n;
        var inp = el('rdPage'); if (inp) inp.max = n;
        var tot = el('rdTotal'); if (tot) tot.textContent = n;
        if (rd.page > 1) gotoPPTPage(rd.page);
      }
    } catch (e) {
      if (token !== rd.pptToken) return;
      host.innerHTML = '<div class="rd-empty">幻灯片加载失败：' + esc(e.message || '未知错误') +
        '<br>也可以点右上角「下载原文件」，用 PowerPoint 打开。</div>';
    }
  }

  function gotoPPTPage(p) {
    var host = el('rdPpt'); if (!host) return;
    var slides = host.querySelectorAll('.pptx-preview-slide-wrapper');
    if (!slides.length) return;
    var i = Math.max(0, Math.min(slides.length - 1, (parseInt(p, 10) || 1) - 1));
    rd.page = i + 1;
    slides[i].scrollIntoView({ block: 'start', behavior: 'smooth' });
    var inp = el('rdPage'); if (inp) inp.value = rd.page;
  }

  function gotoPDFPage(p) {
    var f = el('rdFrame'); if (!f) return;
    try { f.contentWindow.location.hash = 'page=' + p; }
    catch (e) { f.src = '/api/assets/' + rd.assetId + '/file#page=' + p; }
  }

  function jumpToPage(p) {
    p = Math.max(1, Math.min(rd.total || 1, parseInt(p, 10) || 1));
    // 原版模式下不重建阅读器：PDF 换 hash 跳页，PPT 滚动到对应幻灯片
    if (rd.mode === 'original' && (rd.kind === 'pdf' || rd.kind === 'ppt')) {
      loadReaderPage(p, true);
      if (rd.kind === 'pdf') gotoPDFPage(p); else gotoPPTPage(p);
      var inp = el('rdPage'); if (inp) inp.value = p;
    } else loadReaderPage(p);
  }

  function readerPosition(page) {
    var n = Number(page || rd.page || 1);
    return rd.location === '\u9875' ? '\u7b2c ' + n + ' \u9875' : n + ' ' + rd.location;
  }

  function renderReader() {
    var chapter = (rd.heading || '').split('\\n')[0];
    var tocHtml = rd.toc.map(function (t) {
      var on = t.heading === rd.heading ? ' on' : '';
      return '<button class="rd-toc-i' + (on ? ' on' : '') + '" type="button" data-page="' + t.page +
        '" title="' + esc(readerPosition(t.page)) + '">' + esc(t.heading) + '</button>';
    }).join('');

    var original = !rd.noPhysicalPosition && !rd.offline && rd.mode === 'original' && (rd.kind === 'pdf' || rd.kind === 'ppt');
    var modeHtml = rd.offline ? '' : (rd.noPhysicalPosition
      ? '<span class="rd-mode on" title="\u77e5\u8bc6\u7247\u6bb5\u5e8f\u53f7\u65e0\u6cd5\u5bf9\u5e94\u539f\u4ef6\u9875\u7801">\u6587\u5b57\u63d0\u53d6\u7248\uff0c\u65e0\u539f\u4ef6\u9875\u7801</span><span class="rd-sep"></span>'
      : '<button class="rd-mode' + (original ? ' on' : '') + '" type="button" data-rd="mode-original">\u539f\u7248\u9884\u89c8</button>' +
        '<button class="rd-mode' + (original ? '' : ' on') + '" type="button" data-rd="mode-text">\u6587\u5b57\u7248</button>' +
        '<span class="rd-sep"></span>');
    var bodyHtml, pageCls = '';
    if (original && rd.kind === 'pdf') {
      pageCls = ' orig';
      bodyHtml = '<iframe class="rd-frame" id="rdFrame" title="' + esc(rd.title) +
        '" src="/api/assets/' + rd.assetId + '/file#page=' + rd.page + '"></iframe>';
    } else if (original && rd.kind === 'ppt') {
      pageCls = ' orig';
      bodyHtml = '<div class="rd-ppt" id="rdPpt"><div class="rd-ppt-tip">正在加载幻灯片…</div></div>';
    } else if (rd.hasText) {
      bodyHtml = '<div class="rd-text" id="rdText" style="font-size:' + (14 * rd.scale).toFixed(1) + 'px">' +
          formatBody(rd.text, rd.heading) + '</div>';
    } else {
      bodyHtml = '<div class="rd-empty">' +
          (rd.indexStatus === 'image_only' || rd.indexStatus === 'partial_image'
            ? '这一页是图片页。<br>切到「原版预览」即可按原版式阅读，或让我按需识别这一页的内容。'
            : '这一页没有可提取的文字，可以切到「原版预览」。') + '</div>';
    }

    var zoomHtml = original ? '' :
      '<button class="rd-btn" type="button" data-rd="zoom-out">A-</button>' +
      '<button class="rd-btn" type="button" data-rd="zoom-in">A+</button><span class="rd-sep"></span>';
    var openLabel = rd.kind === 'pdf' && !rd.noPhysicalPosition ? '新标签打开 ↗' : '下载原文件 ↗';
    var pageAnchor = rd.noPhysicalPosition ? '' : '#page=' + rd.page;
    var openHtml = rd.offline ? '' : '<a class="rd-btn" href="/api/assets/' + rd.assetId +
      '/file' + pageAnchor + '" target="_blank" rel="noopener">' + openLabel + '</a>';

    el('wsContent').innerHTML =
      '<div class="rd">' +
        '<aside class="rd-toc"><div class="rd-toc-hd">目录</div>' + (tocHtml || '<div class="rd-toc-i">暂无目录</div>') + '</aside>' +
        '<div class="rd-main">' +
          '<div class="rd-tools">' +
            modeHtml +
            '<button class="rd-btn" type="button" data-rd="prev"' + (rd.page <= 1 ? ' disabled' : '') + '>‹ 上一页</button>' +
            '<span class="rd-pager"><input id="rdPage" type="number" min="1" max="' + (rd.total || 1) + '" value="' + rd.page + '"> / <span id="rdTotal">' + (rd.total || 1) + '</span> ' + rd.location + '</span>' +
            '<button class="rd-btn" type="button" data-rd="next"' + (rd.page >= rd.total ? ' disabled' : '') + '>下一页 ›</button>' +
            '<span class="rd-sep"></span>' + zoomHtml +
            '<input id="rdSearch" class="rd-search" type="search" placeholder="在本书中搜索…">' +
            openHtml +
          '</div>' +
          '<div class="rd-page' + pageCls + '">' +
            (original ? '' : '<div class="rd-page-hd">' + esc(chapter) + '<span>' + readerPosition() + '</span></div>') +
            bodyHtml +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="rd-selbar" id="rdSelBar" hidden><button type="button" id="rdAskSel">就这段提问</button></div>';
    if (original && rd.kind === 'ppt') loadPPTX();
  }

  function bindReaderOnce() {
    if (bindReaderOnce.done) return;
    bindReaderOnce.done = true;

    el('wsContent').addEventListener('click', function (e) {
      var b = e.target.closest('[data-rd]');
      if (b) {
        var a = b.getAttribute('data-rd');
        if (a === 'mode-original' || a === 'mode-text') {
          rd.mode = (a === 'mode-original') ? 'original' : 'text';
          renderReader();
        }
        else if (a === 'prev' && rd.page > 1) jumpToPage(rd.page - 1);
        else if (a === 'next' && rd.page < rd.total) jumpToPage(rd.page + 1);
        else if (a === 'zoom-in') { rd.scale = Math.min(1.6, rd.scale + 0.1); renderReader(); }
        else if (a === 'zoom-out') { rd.scale = Math.max(0.8, rd.scale - 0.1); renderReader(); }
        return;
      }
      var t = e.target.closest('.rd-toc-i[data-page]');
      if (t) { jumpToPage(parseInt(t.getAttribute('data-page'), 10)); return; }

      if (e.target.id === 'rdAskSel') { askSelection(); return; }
    });

    el('wsContent').addEventListener('change', function (e) {
      if (e.target.id !== 'rdPage') return;
      jumpToPage(e.target.value);
    });

    el('wsContent').addEventListener('keydown', function (e) {
      if (e.target.id !== 'rdSearch' || e.key !== 'Enter') return;
      var q = e.target.value.trim();
      if (!q) return;
      window.Backend.get('/search?q=' + encodeURIComponent(q) + '&asset_id=' + rd.assetId + '&limit=1')
        .then(function (res) {
          if (res.items && res.items.length) jumpToPage(res.items[0].page);
          else Z.toast('这本书里没有搜到「' + q + '」');
        }).catch(function () { Z.toast('搜索失败'); });
    });

    // 选中文字 → 浮出「就这段提问」
    el('wsContent').addEventListener('mouseup', function () {
      var bar = el('rdSelBar');
      if (!bar) return;
      var sel = window.getSelection();
      var txt = sel ? String(sel).trim() : '';
      var doc = el('rdText') || el('rdPpt');
      if (!txt || txt.length < 4 || !doc || !sel.anchorNode || !doc.contains(sel.anchorNode)) {
        bar.hidden = true;
        return;
      }
      var rect = sel.getRangeAt(0).getBoundingClientRect();
      var host = el('wsContent').getBoundingClientRect();
      bar.hidden = false;
      bar.style.top = (rect.bottom - host.top + el('wsContent').scrollTop - 36) + 'px';
      bar.style.left = Math.max(12, Math.min(rect.left - host.left, host.width - 150)) + 'px';
    });
  }

  function askSelection() {
    var sel = window.getSelection();
    var txt = sel ? String(sel).trim() : '';
    el('rdSelBar').hidden = true;
    if (!txt) return;
    var box = el('wsInput');
    box.value = '《' + rd.title + '》第 ' + rd.page + ' 页这段：「' + txt.slice(0, 120) +
      '」请结合原文解释它的含义和适用条件。';
    growSideInput();
    el('wsSend').disabled = false;
    box.focus();
  }

  /* 侧栏输入框随内容长高，长引用才不会被压成一行 */
  function growSideInput() {
    var box = el('wsInput');
    box.style.height = 'auto';
    box.style.height = Math.min(box.scrollHeight, 150) + 'px';
  }

  /* ---------------------------------------------------------- 备课编辑区（图13） */

  var ls = { lesson: null, sources: [], taskId: 0, tab: 'edit', version: 0, dirty: false, reviseSection: '' };

  async function openLesson(params) {
    params = params || {};
    state.kind = 'lesson';
    ls = { lesson: null, sources: [], taskId: 0, tab: 'edit', version: 0, dirty: false, reviseSection: '', reuseFrom: '' };
    openShell({
      agent: '教师教学辅助', sideRole: '教师教学辅助',
      taskName: '备课编辑', tag: '教师教学辅助 · 备课编辑',
      title: '备课与课程思政'
    });
    el('wsStatus').innerHTML =
      '<button class="ws-btn" type="button" id="lsSave" disabled>确认并保存</button>';
    el('lsSave').addEventListener('click', lessonSave);   // 按钮在内容区之外，单独绑定
    // 来自成果库的复用草稿：直接载入，不重新生成，确认保存后才形成新版本
    if (params.lesson) {
      ls.lesson = params.lesson;
      ls.sources = params.sources || [];
      ls.reuseFrom = params.reuseFrom || '';
      window.ZAOnSources(ls.sources);
      renderLesson();
      el('lsSave').disabled = false;
      sideSay('已从成果库载入「' + (ls.lesson.title || '') + '」作为新草稿，内容仍是原稿。' +
        '可以直接在左边改，或告诉我怎么调整；点右上「确认并保存」才会形成新版本并记录复用来源。');
      sideArtifact('复用草稿 · 等待教师确认', ls.lesson.title || '教学稿',
        '来源 ' + (ls.reuseFrom || '成果库') + ' · 尚未保存', '');
      return;
    }

    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在按课程资料组织教学稿…（约 15 秒）</p></div>';
    sideSay('正在生成教学稿：' + (params.chapter || '') + ' · ' + (params.topic || '') +
      '，' + (params.minutes || 45) + ' 分钟。生成后可以在左边直接改，也可以告诉我怎么调整。');

    try {
      var res = await window.Backend.post('/lesson/generate', {
        chapter: params.chapter || '', topic: params.topic || '',
        minutes: params.minutes || 45, audience: params.audience || '', goal: params.goal || ''
      });
      ls.lesson = res.lesson;
      ls.sources = res.sources || [];
      window.ZAOnSources(ls.sources);
      renderLesson();
      el('lsSave').disabled = false;
      sideSay('教学稿已生成，还没保存 —— 你可以先在左侧「编辑内容」里改，或告诉我需要怎么调整（例如「压缩为 40 分钟」「思政案例换成国内标准」）。确认后再点右上角保存。');
      sideArtifact('修改稿 · 等待教师确认', res.lesson.title,
        '共 ' + (res.lesson.sections || []).length + ' 节，尚未保存为版本', '查看修改稿');
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">生成失败：' +
        esc(e.message || '未知错误') + '</p></div>';
    }
  }

  function renderLesson() {
    if (!ls.lesson) return;
    var L = ls.lesson;
    var map = {};
    (ls.sources || []).forEach(function (s) { map[s.cid] = s; });

    function cite(text) {
      return esc(text).replace(/\[\[c:(\d+)\]\]/g, function (m, id) {
        var s = map[id];
        if (!s) return '';
        return '<span class="cite" data-aid="' + s.asset_id + '" data-page="' + s.page +
          '" title="' + esc(s.title + ' 第' + s.page + '页') + '">' +
          esc((s.title || '').slice(0, 10)) + ' · P' + s.page + '</span>';
      });
    }

    var secs = (L.sections || []).map(function (s, si) {
      var blocks = (s.blocks || []).map(function (b, bi) {
        return '<div class="ls-block">' +
          '<div class="ls-label">' + cite(b.label || '') + '</div>' +
          '<div class="ls-text"' + (ls.tab === 'edit'
            ? ' contenteditable="true" data-sec="' + si + '" data-blk="' + bi + '"' : '') + '>' +
          cite(b.text || '') + '</div></div>';
      }).join('');
      return '<section class="ls-sec">' +
        '<div class="ls-sec-hd"><h3>' + cite(s.title || '') + '</h3>' +
        (ls.tab === 'edit' ? '<button class="ls-re" type="button" data-sec-key="' +
          esc(s.key || '') + '">重写本节</button>' : '') +
        '</div>' + blocks + '</section>';
    }).join('');

    el('wsContent').innerHTML =
      '<div class="ls-bar">' +
        '<div class="ls-tabs">' +
          '<button class="ls-tab' + (ls.tab === 'edit' ? ' on' : '') + '" type="button" data-tab="edit">编辑内容</button>' +
          '<button class="ls-tab' + (ls.tab === 'read' ? ' on' : '') + '" type="button" data-tab="read">阅读预览</button>' +
        '</div>' +
        '<span class="ls-hint">' + (ls.tab === 'edit'
          ? '可直接修改正文，也可告知需要怎么调整' : '只读预览，检查课堂呈现效果') + '</span>' +
        (ls.version ? '<span class="ls-ver">已保存 · 第 ' + ls.version + ' 版</span>' : '') +
      '</div>' +
      '<article class="ls-doc' + (ls.tab === 'read' ? ' read' : '') + '">' +
        '<h1 class="ls-title">' + cite(L.title || '教学稿') + '</h1>' +
        '<p class="ls-sub">' + cite(L.subtitle || '') + '</p>' +
        secs +
      '</article>';
  }

  async function lessonRevise(note, sectionKey) {
    if (!ls.lesson) return;
    var node = sideSay('正在按意见修改…');
    try {
      var res = await window.Backend.post('/lesson/revise', {
        lesson: ls.lesson, note: note, section: sectionKey || ''
      });
      ls.lesson = res.lesson;
      ls.dirty = true;
      ls.reviseSection = '';
      renderLesson();
      if (el('lsSave')) {
        el('lsSave').textContent = '确认并保存';
        el('lsSave').disabled = false;
      }
      node.remove();
      sideSay('已按你的要求调整了工作区里的草稿，确认后再保存。');
      sideArtifact('修改稿 · 等待教师确认', res.lesson.title,
        sectionKey ? '仅重写了指定小节' : '已按本轮意见整体调整', '查看修改稿');
    } catch (e) {
      node.remove();
      sideSay('修改失败：' + (e.message || '未知错误'));
    }
  }

  async function lessonSave() {
    if (!ls.lesson) return;
    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await window.Backend.post('/lesson/save', {
        task_id: ls.taskId, teacher_id: user.id || 0,
        lesson: ls.lesson, sources: ls.sources,
        reuse_from: ls.reuseFrom || ''
      });
      ls.taskId = res.task_id;
      ls.version = res.version;
      ls.dirty = false;
      renderLesson();
      if (el('lsSave')) {
        el('lsSave').textContent = '已保存 · 第 ' + res.version + ' 版';
        el('lsSave').disabled = true;                 // 再改内容才恢复可保存
      }
      sideSay('已保存这份教学稿（第 ' + res.version + ' 版）。以后说「打开上次的教学稿」就能接着改。');
      sideArtifact('本次已保存 1 份', ls.lesson.title,
        '教学稿 · 第 ' + res.version + ' 版', '');
      Z.toast('已保存 · 第 ' + res.version + ' 版', 'ok');
    } catch (e) {
      Z.toast('保存失败：' + (e.message || '未知错误'));
    }
  }

  /* 右侧助手里的成果卡 */
  function sideArtifact(head, title, desc, btnText) {
    var body = el('wsSideBody');
    var d = document.createElement('div');
    d.className = 'ws-art';
    d.innerHTML = '<div class="ws-art-hd"><span class="dot2"></span>' + esc(head) + '</div>' +
      '<div class="ws-art-t">' + esc(title) + '</div>' +
      '<div class="ws-art-d">' + esc(desc) + '</div>' +
      (btnText ? '<button class="ws-art-btn" type="button" data-art="view">' + esc(btnText) + '</button>' : '');
    body.appendChild(d);
    body.scrollTop = body.scrollHeight;
  }

  function bindLessonOnce() {
    if (bindLessonOnce.done) return;
    bindLessonOnce.done = true;

    el('wsContent').addEventListener('click', function (e) {
      var tab = e.target.closest('[data-tab]');
      if (tab) { ls.tab = tab.getAttribute('data-tab'); renderLesson(); return; }

      var re = e.target.closest('.ls-re');
      if (re) {
        ls.reviseSection = re.getAttribute('data-sec-key') || '';
        el('wsInput').placeholder = '说说这一节要怎么改，例如「压缩到 8 分钟，加入一个反例」';
        growSideInput();
        el('wsInput').focus();
        Z.toast('已锁定「重写本节」，在右侧输入修改意见');
        return;
      }
      if (e.target.closest('#lsSave')) { lessonSave(); return; }
      if (e.target.classList && e.target.classList.contains('cite')) {
        var aid = e.target.getAttribute('data-aid');
        var pg = e.target.getAttribute('data-page');
        if (aid) { close(); setTimeout(function () { openReader(parseInt(aid, 10), parseInt(pg, 10)); }, 120); }
      }
    });

    // 直接编辑正文
    el('wsContent').addEventListener('input', function (e) {
      var t = e.target;
      if (!t.classList || !t.classList.contains('ls-text')) return;
      var si = parseInt(t.getAttribute('data-sec'), 10);
      var bi = parseInt(t.getAttribute('data-blk'), 10);
      if (!ls.lesson || !ls.lesson.sections[si]) return;
      ls.lesson.sections[si].blocks[bi].text = t.innerText;
      ls.dirty = true;
      if (el('lsSave')) {
        el('lsSave').textContent = '确认并保存';
        el('lsSave').disabled = false;
      }
    });

    el('wsSideBody').addEventListener('click', function (e) {
      if (e.target.closest('[data-art="view"]')) {
        ls.tab = 'edit';
        renderLesson();
        el('wsScroll') && el('wsScroll').scrollTo(0, 0);
      }
    });
  }

  /* ---------------------------------------------------------- 作业：教师发布与批阅 */

  var as = { phase: 'preview', items: [], summary: {}, aid: 0, students: [], cur: null, params: {} };

  async function openAssignmentBoard(params) {
    params = params || {};
    state.kind = 'assign';
    as = { phase: 'preview', items: [], summary: {}, aid: 0, students: [], cur: null, params: params, reuseFrom: params.reuseFrom || '' };
    openShell({
      agent: '教师教学辅助', sideRole: '教师教学辅助',
      taskName: '作业与批阅', tag: '教师教学辅助 · 作业批阅',
      title: '作业组织与批阅'
    });
    el('wsStatus').innerHTML = '';
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在按作业目标选题…</p></div>';
    if (params.seedItems && params.seedItems.length) {
      as.items = params.seedItems.slice();
      as.reuseFrom = params.reuseFrom || '';
      var dist2 = {};
      as.items.forEach(function (q) { var k = q.qtype || '题目'; dist2[k] = (dist2[k] || 0) + 1; });
      as.summary = { count: as.items.length, dist: dist2, note: '题目来自成果库复用，发布时重新冻结为快照' };
      renderAssignPreview();
      sideSay('已从成果库载入 ' + as.items.length + ' 题作为新作业草稿。确认规则无误再发布，' +
        '发布后题目重新冻结成快照，并记录复用来源。');
      return;
    }
    try {
      var res = await window.Backend.post('/assignment/prepare', params);
      as.items = res.items || [];
      as.summary = { count: res.count, dist: res.dist || {}, note: res.note || '' };
      renderAssignPreview();
      sideSay('按「' + (params.chapter || '不限章节') + ' · ' + (params.knowledge || '不限知识点') +
        '」选了 ' + res.count + ' 题，下面是发布摘要。确认规则无误后再发布，发布后题目会冻结成快照，' +
        '之后改题库不影响学生正在做的这份作业。');
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">选题失败：' +
        esc(e.message || '未知错误') + '</p></div>';
    }
  }

  function renderAssignPreview() {
    var p = as.params;
    var dist = Object.keys(as.summary.dist || {}).map(function (k) {
      return k + ' ' + as.summary.dist[k] + ' 题';
    }).join(' · ') || '—';
    var rows = as.items.map(function (q, i) {
      return '<div class="as-row"><span class="as-n">' + (i + 1) + '</span>' +
        '<span class="qb-tag">' + esc(q.qtype) + '</span>' +
        '<span class="qb-tag dim">' + esc(q.difficulty || '') + '</span>' +
        '<span class="as-stem">' + esc((q.stem || '').slice(0, 46)) + '</span></div>';
    }).join('');

    el('wsContent').innerHTML =
      (as.summary.note ? '<div class="qb-note">' + esc(as.summary.note) + '</div>' : '') +
      '<div class="as-sum">' +
        '<div class="as-sum-hd"><strong>发布摘要</strong><span>共 ' + as.summary.count + ' 题</span></div>' +
        '<div class="as-kv"><span>面向班级</span><b>' + esc(p.className || '网络空间安全 2301 班') + '</b></div>' +
        '<div class="as-kv"><span>难度分布</span><b>' + esc(dist) + '</b></div>' +
        '<div class="as-kv"><span>作答时限</span><b>' + (p.dueDays || 7) + ' 天</b></div>' +
        '<div class="as-kv"><span>提示规则</span><b>' + (p.hintRule === 'none' ? '不提供提示' : '可申请思路提示') + '</b></div>' +
        '<div class="as-kv"><span>答案开放</span><b>' + (p.openAnswer ? '提交后即开放解析' : '由教师发布反馈后开放') + '</b></div>' +
        '<div class="as-kv"><span>独立完成</span><b>答案开放前只给思路，不代写最终答案</b></div>' +
      '</div>' +
      '<div class="as-list">' + rows + '</div>' +
      '<div class="ws-actions"><button class="ws-btn" type="button" data-as="publish">确认发布</button>' +
        '<span class="plan-hint">发布后题目冻结为快照</span></div>';
  }

  async function publishAssignment() {
    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await window.Backend.post('/assignment/publish', {
        title: as.params.title || ((as.params.chapter || '课程') + ' · 作业（' + as.items.length + ' 题）'),
        items: as.items, teacher_id: user.id || 0,
        reuse_from: as.reuseFrom || '',
        due_days: as.params.dueDays || 7,
        hint_rule: as.params.hintRule || 'idea',
        open_answer: as.params.openAnswer ? 1 : 0
      });
      as.aid = res.assignment_id;
      as.phase = 'published';
      await loadSubmissions();
      sideSay('已发布给「' + (as.params.className || '2301 班') + '」，' + as.items.length +
        ' 题，' + (as.params.dueDays || 7) + ' 天后截止。学生提交后，这里会显示提交情况，你可以逐份批阅。');
      sideArtifact('本次已发布 1 份', '作业 · ' + as.items.length + ' 题',
        '题目快照已冻结，改题库不影响这份作业', '');
      Z.toast('已发布', 'ok');
    } catch (e) {
      Z.toast('发布失败：' + (e.message || '未知错误'));
    }
  }

  async function loadSubmissions() {
    try {
      var res = await window.Backend.get('/assignment/' + as.aid + '/submissions');
      as.students = res.students || [];
      if (state.kind === 'grading') renderGradingStudents(res.assignment);
      else renderAssignPublished(res.assignment);
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">读取提交失败：' +
        esc(e.message || '') + '</p></div>';
    }
  }

  function renderAssignPublished(a) {
    a = a || {};
    var rows = as.students.length ? as.students.map(function (s, i) {
      var n = s.items.length;
      var right = s.items.filter(function (x) { return x.correct === 1; }).length;
      return '<div class="as-row sub"><span class="as-n">' + (i + 1) + '</span>' +
        '<span class="as-who">' + esc(s.name) + '</span>' +
        '<span class="as-stat">作答 ' + n + ' 题 · 正确 ' + right + ' 题</span>' +
        '<span class="as-state ' + (s.published ? 'ok' : '') + '">' +
          (s.published ? '反馈已发布' : '待批阅') + '</span>' +
        '<button class="ws-btn ghost sm" type="button" data-grade="' + i + '">批阅</button>' +
        '</div>';
    }).join('') : '<div class="rec-empty">还没有学生提交</div>';

    el('wsContent').innerHTML =
      '<div class="as-sum"><div class="as-sum-hd"><strong>' + esc(a.title || '作业') + '</strong>' +
        '<span>' + (a.open_answer ? '解析已开放' : '解析未开放') + '</span></div>' +
        '<div class="as-kv"><span>题目</span><b>' + as.items.length + ' 题（快照）</b></div>' +
        '<div class="as-kv"><span>提交情况</span><b>' + as.students.length + ' 人已提交</b></div>' +
      '</div>' +
      '<div class="as-sec">提交与批阅</div>' + rows;
  }

  /* 批阅时把选项摊开：正确项、学生所选、学生选错项一眼能对上，不用回头翻题库 */
  function gradeOptions(it) {
    var opts = it.options || [];
    if (!opts.length) return '';
    var mine = String(it.my_answer || '').toUpperCase();
    // 判断题的标准答案是「对/错」，选项键是 A/B —— 用后端归一后的 std_key 对比
    var std = String(it.std_key || it.std_answer || '').toUpperCase();
    var rows = opts.map(function (o) {
      var k = String(o.key || '').toUpperCase();
      var cls = 'gd-opt';
      if (k === std) cls += ' key';
      if (k === mine) cls += (k === std ? ' mine-key' : ' mine-bad');
      return '<div class="' + cls + '">' +
        '<span class="k">' + esc(o.key) + '</span>' +
        '<span class="t">' + esc(o.text) + '</span>' +
        (k === std ? '<em class="gd-tag key">正确答案</em>' : '') +
        (k === mine ? '<em class="gd-tag mine">' + (k === std ? '学生所选' : '学生选错') + '</em>' : '') +
        '</div>';
    }).join('');
    return '<div class="gd-opts">' + rows + '</div>';
  }

  function renderGrade(idx) {
    var s = as.students[idx];
    as.cur = s;
    var cards = s.items.map(function (it, i) {
      var mine = it.my_answer || '未作答';
      var stdTxt = it.std_answer || '';
      if (stdTxt && it.std_key && String(it.std_key).toUpperCase() !== String(stdTxt).toUpperCase()) {
        stdTxt += '（' + it.std_key + '）';      // 判断题：对（A）
      }
      return '<div class="gd-card" data-fid="' + it.feedback_id + '">' +
        '<div class="qb-hd"><span class="qb-tag">' + esc(it.qtype || '') + '</span>' +
          (it.knowledge ? '<span class="qb-kp">' + esc(it.knowledge) + '</span>' : '') +
          '<span class="as-state ' + (it.published ? 'ok' : '') + '">' +
            (it.published ? '已发布' : '待发布') + '</span></div>' +
        '<div class="gd-stem">' + esc(it.stem) + '</div>' +
        '<div class="gd-line"><span>学生作答 <b class="' +
          (it.correct === 1 ? 'right' : (it.correct === 0 ? 'wrong' : '')) + '">' + esc(mine) + '</b></span>' +
          (stdTxt ? '<span>标准答案 <b>' + esc(stdTxt) + '</b></span>' : '') +
          (it.correct === 1 ? '<em class="right">判定正确</em>' :
           it.correct === 0 ? '<em class="wrong">判定有误</em>' : '<em>主观题待复核</em>') + '</div>' +
        gradeOptions(it) +
        '<div class="gd-ai"><span>AI 草稿</span>' + esc(it.ai_draft || '') + '</div>' +
        '<textarea class="gd-comment" data-fid="' + it.feedback_id + '" rows="2" ' +
          'placeholder="写给学生的反馈（可修改 AI 草稿后发布）">' + esc(it.comment || '') + '</textarea>' +
        '</div>';
    }).join('');

    el('wsContent').innerHTML =
      '<div class="as-sec">批阅 · ' + esc(s.name) + '</div>' + cards +
      '<div class="ws-actions">' +
        '<button class="ws-btn" type="button" data-as="publishFb">发布反馈</button>' +
        '<button class="ws-btn ghost" type="button" data-as="backList">返回提交列表</button>' +
        '<span class="plan-hint">AI 意见仅作草稿，以你确认的反馈为准</span>' +
      '</div>';
  }

  async function publishFeedback() {
    if (!as.cur) return;
    var items = [];
    Array.prototype.forEach.call(el('wsContent').querySelectorAll('.gd-card'), function (card) {
      var fid = +card.getAttribute('data-fid');
      var ta = card.querySelector('.gd-comment');
      var src = as.cur.items.filter(function (x) { return x.feedback_id === fid; })[0] || {};
      items.push({ feedback_id: fid, comment: ta ? ta.value : '', correct: src.correct });
    });
    try {
      await window.Backend.post('/assignment/feedback/publish', {
        assignment_id: as.aid, student_id: as.cur.student_id, items: items
      });
      sideSay('已发布给 ' + as.cur.name + ' 的反馈，学生回看时会看到你的评语与判定。');
      await loadSubmissions();
      Z.toast('反馈已发布', 'ok');
    } catch (e) {
      Z.toast('发布失败：' + (e.message || '未知错误'));
    }
  }

  /* ---------------------------------------------------------- 作业：学生端 */

  async function openMyAssignments() {
    state.kind = 'myassign';
    openShell({
      agent: '学习辅导', sideRole: '学习辅导',
      taskName: '我的作业', tag: '教师布置的练习', title: '我的作业'
    });
    el('wsStatus').innerHTML = '';
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在读取作业…</p></div>';
    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await window.Backend.get('/assignment/for-me?user_id=' + (user.id || 0));
      as.list = res.items || [];
      if (!as.list.length) {
        el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">老师还没有布置作业。</p></div>';
        return;
      }
      renderMyAssignments();
      sideSay('这是老师布置的作业。答案开放前我只给思路提示，不会替你写答案；提交后等老师发布反馈。');
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">读取失败：' +
        esc(e.message || '') + '</p></div>';
    }
  }

  function renderMyAssignments() {
    // 未提交的排前面（和首页「N 份待完成」口径一致），其余按最近发布
    var list = (as.list || []).slice().sort(function (a, b) {
      return (a.submitted ? 1 : 0) - (b.submitted ? 1 : 0) || (b.id - a.id);
    });
    var rows = list.map(function (a, i) {
      var st = a.feedback_published ? '反馈已发布' : (a.submitted ? '已提交 · 待批阅' : '未提交');
      var cls = a.feedback_published ? 'ok' : '';
      return '<div class="as-row sub"><span class="as-n">' + (i + 1) + '</span>' +
        '<span class="as-who" style="flex:0 0 260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" ' +
          'title="' + esc(a.title) + '">' + esc(a.title) + '</span>' +
        '<span class="as-stat">' + a.questions + ' 题 · ' + (a.class_name || '') + '</span>' +
        '<span class="as-state ' + cls + '">' + st + '</span>' +
        '<button class="ws-btn ghost sm" type="button" data-do="' + a.id + '">' +
          (a.submitted ? '查看' : '开始作答') + '</button></div>';
    }).join('');
    el('wsContent').innerHTML = '<div class="as-sec">待完成与已提交</div>' + rows;
  }

  async function openAssignmentDo(aid) {
    var user = window.ZAHome.currentUser() || {};
    state.kind = 'doassign';
    try {
      var res = await window.Backend.get('/assignment/' + aid + '?user_id=' + (user.id || 0));
      as.cur = { aid: aid, a: res.assignment, items: res.items };
      el('wsTaskName').textContent = '作业作答';
      el('wsTitle').textContent = res.assignment.title;
      el('wsTag').textContent = '教师布置的练习';
      el('wsStatus').innerHTML = res.assignment.open_answer
        ? '<button class="ws-status-btn" type="button">解析已开放</button>'
        : '<button class="ws-status-btn" type="button">答案未开放</button>';
      renderDoAssign();
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">打开失败：' +
        esc(e.message || '') + '</p></div>';
    }
  }

  function renderDoAssign() {
    var items = as.cur.items;
    var done = items.some(function (q) { return q.my_answer; });
    var cards = items.map(function (q, i) {
      var picked = as.answers && as.answers[q.id] || q.my_answer || '';
      var opts = (q.options || []).map(function (o) {
        var cls = 'ws-opt';
        var akey = String(q.answer_key || q.answer || '').toUpperCase();
        if (q.answer) {
          if (String(o.key).toUpperCase() === akey) cls += ' ok';
          else if (picked && String(o.key).toUpperCase() === String(picked).toUpperCase()) cls += ' bad';
        } else if (picked && String(o.key).toUpperCase() === String(picked).toUpperCase()) cls += ' sel';
        return '<div class="' + cls + '" data-q="' + q.id + '" data-k="' + esc(o.key) + '">' +
          '<span class="k">' + esc(o.key) + '</span><span>' + esc(o.text) + '</span></div>';
      }).join('');
      var foot = '';
      if (q.answer) {
        foot += '<div class="ws-q-foot"><span>你的选择 <b>' + esc(picked || '未作答') + '</b></span>' +
          '<span>正确答案 <b>' + esc(q.answer) + '</b></span></div>';
        if (q.analysis) foot += '<div class="ws-ana"><em>解析</em>' + esc(q.analysis) + '</div>';
      }
      if (q.comment) {
        foot += '<div class="ws-fb" style="margin:12px 0 0"><div class="ws-fb-hd"><strong>教师反馈</strong></div>' +
          '<p>' + esc(q.comment) + '</p></div>';
      }
      return '<div class="ws-q" data-qid="' + q.id + '">' +
        '<p class="ws-q-stem">第 ' + (i + 1) + ' 题：' + esc(q.stem) + '</p>' +
        '<div class="ws-opts">' + opts + '</div>' + foot + '</div>';
    }).join('');

    el('wsContent').innerHTML = cards +
      '<div class="ws-actions">' +
        (done ? '<button class="ws-btn ghost" type="button" data-as="backMine">返回作业列表</button>'
              : '<button class="ws-btn" type="button" data-as="submitAssign">提交作业</button>' +
                '<span class="plan-hint">提交后等待老师发布反馈</span>') +
      '</div>';
  }

  async function submitAssignment() {
    var ans = as.answers || {};
    if (!Object.keys(ans).length) { Z.toast('先作答再提交'); return; }
    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await window.Backend.post('/assignment/submit', {
        assignment_id: as.cur.aid, user_id: user.id || 0,
        answers: ans, supports: as.supports || {}
      });
      sideSay('已提交。' + (res.open_answer
        ? '解析已开放，可以对照看看；'
        : '解析暂未开放，等老师发布反馈后就能看到评语。') +
        '本次 ' + (res.summary.right || 0) + '/' + (res.summary.total || 0) + ' 题正确。');
      await openAssignmentDo(as.cur.aid);
    } catch (e) {
      Z.toast('提交失败：' + (e.message || '未知错误'));
    }
  }

  /* ---------------------------------------------------------- 命题编审（图14） */

  var qb = { questions: [], sources: [], params: {}, note: '', saved: 0 };

  async function openQuestionBank(params) {
    params = params || {};
    state.kind = 'question';
    qb = { questions: [], sources: [], params: params, note: '', saved: 0, reuseFrom: params.reuseFrom || '' };
    openShell({
      agent: '教师教学辅助', sideRole: '教师教学辅助',
      taskName: '命题编审', tag: '教师教学辅助 · 命题编审',
      title: '命题与编审'
    });
    el('wsStatus').innerHTML =
      '<span class="qb-prog" id="qbProg">已核对 0/0</span>' +
      '<button class="ws-btn" type="button" id="qbSave" disabled>确认入库</button>';
    el('qbSave').addEventListener('click', questionSave);
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在按命题条件组织题目…（约 15 秒）</p></div>';
    sideSay('正在按「' + (params.chapter || '不限章节') + ' · ' + (params.knowledge || '不限知识点') +
      ' · ' + (params.qtype || '单选题') + ' · ' + (params.difficulty || '中') + '」出 ' +
      (params.count || 3) + ' 题。生成后可在左侧逐题修改。');
    if (params.seedQuestions && params.seedQuestions.length) {
      qb.questions = params.seedQuestions.map(function (q) {
        var o = Object.assign({}, q);
        o.reuse = true;         // 成果库复用：不是本次 AI 新生成
        o.checked = true;       // 之前入库时已核对过
        return o;
      });
      qb.reuseFrom = params.reuseFrom || '';
      renderQuestions();
      sideSay('已从成果库载入 ' + qb.questions.length + ' 题作为新草稿。这批是你之前核对过的题，' +
        '仍可逐题改；点右上「确认入库」会记为版本 1，并记录复用来源。');
      return;
    }
    await genQuestions(params, false);
  }

  async function genQuestions(params, append) {
    try {
      var res = await window.Backend.post('/question/generate', params);
      // AI 只负责起草：新生成的题一律打 AI 标记，且默认「未核对」，必须教师确认答案后才能入库
      var fresh = (res.questions || []).map(function (q) {
        var o = Object.assign({}, q);
        o.ai = true;
        o.checked = false;
        return o;
      });
      if (append) qb.questions = qb.questions.concat(fresh);
      else qb.questions = fresh;
      qb.sources = res.sources || [];
      qb.note = res.note || '';
      window.ZAOnSources(qb.sources);
      renderQuestions();
      if (append) sideSay('已补充 ' + fresh.length + ' 题。新题都带「AI 生成」标记，逐题核对答案后再入库。');
      else {
        sideSay('这 ' + fresh.length + ' 题是 AI 起草的，已标上「AI 生成」。请你逐题核对答案与解析 —— ' +
          '核对完 ' + fresh.length + ' 题才能入库，改动任何题干/选项/答案都会退回待核对。');
        sideArtifact('题目草稿 · 待核对', '共 ' + fresh.length + ' 题',
          qb.note || 'AI 生成内容需教师逐题核对答案', '');
      }
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">出题失败：' +
        esc(e.message || '未知错误') + '</p></div>';
    }
  }

  /* 核对进度：n 题里已核对多少；未全部核对不允许入库 */
  function qbStats() {
    var n = qb.questions.length;
    var done = qb.questions.filter(function (q) { return q.checked; }).length;
    return { n: n, done: done };
  }
  function updateQb() {
    var s = qbStats();
    var prog = el('qbProg'), btn = el('qbSave');
    if (prog) prog.textContent = '已核对 ' + s.done + '/' + s.n;
    if (!btn) return;
    btn.disabled = !s.n || s.done < s.n;
    btn.textContent = '确认入库（' + s.n + ' 题）';
    btn.title = s.done < s.n ? '还有 ' + (s.n - s.done) + ' 题待你核对答案' : '全部题目已核对，可入库';
  }
  function syncCheckRow(card, q) {
    var row = card.querySelector('.qb-check');
    if (!row) return;
    row.classList.toggle('ok', !!q.checked);
    var st = row.querySelector('.qb-chk');
    if (st) st.textContent = q.checked ? '已核对：题干、选项与答案一致' : '请核对该题答案与解析';
    var b = row.querySelector('.qb-okbtn');
    if (b) b.textContent = q.checked ? '核对无误 ✓' : '核对无误';
    updateQb();
  }

  function renderQuestions() {
    var map = {};
    (qb.sources || []).forEach(function (s) { map[s.cid] = s; });
    function cite(text) {
      return esc(text).replace(/\[\[c:(\d+)\]\]/g, function (m, id) {
        var s = map[id];
        if (!s) return '';
        return '<span class="cite" data-aid="' + s.asset_id + '" data-page="' + s.page +
          '" title="' + esc(s.title + ' 第' + s.page + '页') + '">' +
          esc((s.title || '').slice(0, 10)) + ' · P' + s.page + '</span>';
      });
    }

    var head = qb.note ? '<div class="qb-note">' + esc(qb.note) + '</div>' : '';
    var cards = qb.questions.map(function (q, i) {
      var opts = (q.options || []).map(function (o, oi) {
        var isAns = String(o.key).toUpperCase() === String(q.answer || '').toUpperCase();
        return '<div class="qb-opt' + (isAns ? ' ans' : '') + '">' +
          '<span class="qb-key">' + esc(o.key) + '</span>' +
          '<input class="qb-opt-in" data-q="' + i + '" data-o="' + oi + '" value="' +
            esc(o.text || '') + '">' +
          '<button class="qb-pick" type="button" data-q="' + i + '" data-k="' + esc(o.key) + '">' +
            (isAns ? '答案' : '设为答案') + '</button></div>';
      }).join('');

      var issues = (q.issues || []).map(function (x) {
        return '<span class="qb-issue">' + esc(x) + '</span>';
      }).join('');
      var sims = (q.similar || []).map(function (s) {
        return '<div class="qb-sim">与题库第 ' + s.id + ' 题相似度 ' + Math.round(s.ratio * 100) +
          '%：' + esc(s.stem) + '</div>';
      }).join('');

      return '<div class="qb-card" data-i="' + i + '">' +
        '<div class="qb-hd">' +
          '<span class="qb-tag">' + esc(q.qtype) + '</span>' +
          (q.ai ? '<span class="qb-ai">AI 生成</span>' : (q.reuse ? '<span class="qb-reuse">成果复用</span>' : '')) +
          '<span class="qb-tag dim">' + esc(q.difficulty) + '</span>' +
          '<span class="qb-tag dim">' + esc(q.cognitive || '理解') + '</span>' +
          '<span class="qb-kp">' + esc(q.knowledge || '') + '</span>' +
          '<button class="qb-del" type="button" data-del="' + i + '">删除</button>' +
        '</div>' +
        '<textarea class="qb-stem" data-stem="' + i + '" rows="2">' + esc(q.stem) + '</textarea>' +
        (opts ? '<div class="qb-opts">' + opts + '</div>' : '') +
        '<div class="qb-row"><label>解析</label>' +
          '<textarea class="qb-ana" data-ana="' + i + '" rows="2">' + esc(q.analysis) + '</textarea></div>' +
        (q.hint ? '<div class="qb-row"><label>提示</label><div class="qb-hint">' + cite(q.hint) + '</div></div>' : '') +
        (issues ? '<div class="qb-issues">' + issues + '</div>' : '') +
        (sims ? '<div class="qb-sims">' + sims + '</div>' : '') +
        '<div class="qb-check' + (q.checked ? ' ok' : '') + '">' +
          '<span class="qb-ans">答案 <b>' + esc(q.answer || '未设') + '</b></span>' +
          '<span class="qb-chk">' + (q.checked ? '已核对：题干、选项与答案一致' : '请核对该题答案与解析') + '</span>' +
          '<button class="qb-okbtn" type="button" data-ok="' + i + '">' +
            (q.checked ? '核对无误 ✓' : '核对无误') + '</button>' +
        '</div>' +
        '</div>';
    }).join('');

    el('wsContent').innerHTML = head + cards ||
      '<div class="ws-q"><p class="ws-q-stem">暂无题目</p></div>';
    updateQb();
  }

  async function questionSave() {
    if (!qb.questions.length) return;
    var st = qbStats();
    if (st.done < st.n) {
      Z.toast('还有 ' + (st.n - st.done) + ' 题没核对答案，核对后才能入库');
      var firstUn = el('wsContent').querySelector('.qb-check:not(.ok)');
      if (firstUn) firstUn.scrollIntoView({ block: 'center' });
      return;
    }
    var user = window.ZAHome.currentUser() || {};
    var aiCount = qb.questions.filter(function (q) { return q.ai; }).length;
    try {
      var res = await window.Backend.post('/question/save', {
        questions: qb.questions, teacher_id: user.id || 0,
        audience: qb.params.audience || '',
        reuse_from: qb.reuseFrom || ''
      });
      qb.saved = res.count;
      qb.questions = [];
      renderQuestions();
      el('qbSave').disabled = true;
      el('qbSave').textContent = '已入库 ' + res.count + ' 题';
      sideSay('已入库 ' + res.count + ' 题' + (aiCount ? '（其中 ' + aiCount + ' 题为 AI 生成、经你核对）' : '') +
        '，状态「已发布」，来源记为「生成」，审核人是你。以后修改题库不会影响已布置作业。');
      sideArtifact('本次已入库 ' + res.count + ' 题', '题库 · 已发布',
        '版本 1 · 来源：生成 · 审核人已记录', '');
      Z.toast('已入库 ' + res.count + ' 题', 'ok');
    } catch (e) {
      Z.toast('入库失败：' + (e.message || '未知错误'));
    }
  }

  function bindQuestionOnce() {
    if (bindQuestionOnce.done) return;
    bindQuestionOnce.done = true;

    el('wsContent').addEventListener('input', function (e) {
      var t = e.target;
      var qi = -1;
      if (t.classList.contains('qb-stem')) {
        qi = +t.getAttribute('data-stem');
        qb.questions[qi].stem = t.value;
      } else if (t.classList.contains('qb-ana')) {
        qi = +t.getAttribute('data-ana');
        qb.questions[qi].analysis = t.value;
      } else if (t.classList.contains('qb-opt-in')) {
        qi = +t.getAttribute('data-q');
        var oi = +t.getAttribute('data-o');
        qb.questions[qi].options[oi].text = t.value;
      }
      // 改了题干 / 选项 / 解析，就等于这道题的核对作废，必须重新确认
      if (qi > -1 && qb.questions[qi].checked) {
        qb.questions[qi].checked = false;
        var card = t.closest('.qb-card');
        if (card) syncCheckRow(card, qb.questions[qi]);
      }
    });

    el('wsContent').addEventListener('click', function (e) {
      var del = e.target.closest('[data-del]');
      if (del) {
        qb.questions.splice(+del.getAttribute('data-del'), 1);
        renderQuestions();
        return;
      }
      var ok = e.target.closest('[data-ok]');
      if (ok) {
        var qi2 = +ok.getAttribute('data-ok');
        qb.questions[qi2].checked = !qb.questions[qi2].checked;
        renderQuestions();
        return;
      }
      var pick = e.target.closest('.qb-pick');
      if (pick) {
        var qi3 = +pick.getAttribute('data-q');
        qb.questions[qi3].answer = pick.getAttribute('data-k');
        qb.questions[qi3].checked = false;   // 改答案必须重新核对
        renderQuestions();
        return;
      }
      if (e.target.classList.contains('cite')) {
        var aid = e.target.getAttribute('data-aid');
        var pg = e.target.getAttribute('data-page');
        if (aid) { close(); setTimeout(function () { openReader(parseInt(aid, 10), parseInt(pg, 10)); }, 120); }
      }
    });
  }

  /* ---------------------------------------------------------- 事件 */

  var bound = false;
  function bind() {
    if (bound) return;
    bound = true;

    bindReaderOnce();
    bindLessonOnce();
    bindQuestionOnce();
    bindAssignOnce();
    bindPortfolioOnce();
    bindAssetOnce();

    el('wsBack').addEventListener('click', function () { close(); });
    el('wsNew').addEventListener('click', function () {
      close();
      if (window.ZAHome.newChat) window.ZAHome.newChat();
      Z.toast('已回到对话，说出新的任务即可', 'ok');
    });

    // 选项点击
    el('wsContent').addEventListener('click', function (e) {
      var opt = e.target.closest('.ws-opt');
      if (opt && !state.submitted) {
        var qid = parseInt(opt.getAttribute('data-q'), 10);
        state.answers[qid] = opt.getAttribute('data-k');
        var box = opt.parentNode;
        Array.prototype.forEach.call(box.children, function (c) { c.classList.remove('sel'); });
        opt.classList.add('sel');
        return;
      }
      // 要提示：三档，落库留痕，并把该题的支持条件降级
      var hb = e.target.closest('[data-hint]');
      if (hb && !state.submitted) {
        var lv = parseInt(hb.getAttribute('data-hint'), 10);
        var qid = parseInt(hb.getAttribute('data-q'), 10);
        requestHint(qid, lv);
        return;
      }

      var act = e.target.closest('[data-act]');
      if (!act) return;
      var a = act.getAttribute('data-act');
      if (a === 'submit') submitPractice();
      else if (a === 'again') openPractice({ count: state.questions.length || 3, kw: '' });
      else if (a === 'back') close();
    });

    // 收起 / 固定 / 悬浮球
    el('wsCollapse').addEventListener('click', function () {
      el('wsView').classList.add('side-off');
      el('wsBall').hidden = false;
    });
    el('wsBall').addEventListener('click', function () {
      el('wsView').classList.remove('side-off');
      el('wsBall').hidden = true;
    });
    el('wsPin').addEventListener('click', function () {
      state.pinned = !state.pinned;
      el('wsPin').classList.toggle('on', state.pinned);
      Z.toast(state.pinned ? '已固定助手，切到别处也保持展开' : '已取消固定', 'ok');
    });

    el('wsInput').addEventListener('input', function () {
      growSideInput();
      el('wsSend').disabled = !el('wsInput').value.trim();
    });
    el('wsInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sideAsk(); }
    });
    el('wsSend').addEventListener('click', sideAsk);

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && state.open) close();
    });
  }

  /* ---------------------------------------------------------- 教学成果复用（2.4） */

  var pf = { items: [], counts: {}, type: 'all', kw: '', reuseTotal: 0, teacherId: 0 };

  function pfUser() { return (window.ZAHome && window.ZAHome.currentUser()) || {}; }

  function fmtTime(ts) {
    if (!ts) return '—';
    var d = new Date(ts * 1000);
    function p(n) { return n < 10 ? '0' + n : '' + n; }
    return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  async function openPortfolio() {
    state.kind = 'portfolio';
    pf = { items: [], counts: {}, type: 'all', kw: '', reuseTotal: 0, teacherId: (pfUser().id || 0) };
    openShell({
      agent: '教师教学辅助', sideRole: '教师教学辅助',
      taskName: '教学成果库', tag: '教师教学辅助 · 成果复用',
      title: '教学成果与复用'
    });
    el('wsStatus').innerHTML = '<span class="pf-total">已确认成果 <b id="pfTotal">0</b> 份</span>';
    await loadPortfolio();
    sideSay('这里汇总了你确认过的教学稿、入库题目和已发布作业。可以按类型筛选、搜索，点「查看」看全文；' +
      '点「复用」把某份成果载入新工作区继续改 —— 只有再次确认保存，才会形成新成果并记下复用来源。');
  }

  async function loadPortfolio() {
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在汇总教学成果…</p></div>';
    try {
      var res = await window.Backend.get('/portfolio/list?teacher_id=' + pf.teacherId +
        '&type=' + pf.type + '&kw=' + encodeURIComponent(pf.kw));
      pf.items = res.items || [];
      pf.counts = res.counts || {};
      pf.reuseTotal = res.reuse_total || 0;
      if (el('pfTotal')) el('pfTotal').textContent = res.total || 0;
      renderPortfolio();
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">读取失败：' +
        esc(e.message || '未知错误') + '</p></div>';
    }
  }

  function pfBtn(key, target, label) {
    return '<button class="pf-btn primary" type="button" data-pf="reuse" data-key="' + key +
      '" data-target="' + target + '">' + label + '</button>';
  }

  function renderPortfolio() {
    var c = pf.counts || {};
    var tabs = [['all', '全部'], ['lesson', '教学稿'], ['question', '题目'], ['assignment', '作业']]
      .map(function (t) {
        var n = t[0] === 'all' ? (c.lesson || 0) + (c.question || 0) + (c.assignment || 0) : (c[t[0]] || 0);
        return '<button class="pf-tab' + (pf.type === t[0] ? ' on' : '') +
          '" type="button" data-pf-type="' + t[0] + '">' + t[1] + ' <i>' + n + '</i></button>';
      }).join('');
    var cards = pf.items.map(function (it) {
      var acts = '';
      if (it.type === 'lesson') acts = pfBtn(it.key, 'lesson', '复用为新教学稿');
      else if (it.type === 'question') acts = pfBtn(it.key, 'question', '加入命题草稿') +
        pfBtn(it.key, 'assignment', '复用为作业');
      else acts = pfBtn(it.key, 'assignment', '复用为作业') + pfBtn(it.key, 'question', '加入命题草稿');
      return '<div class="pf-card">' +
        '<div class="pf-hd"><span class="pf-type t-' + it.type + '">' + esc(it.type_label) + '</span>' +
          '<span class="pf-title">' + esc(it.title) + '</span>' +
          '<span class="pf-state' + (it.status_label === '草稿' ? '' : ' ok') + '">' + esc(it.status_label) + '</span></div>' +
        '<div class="pf-sub">' + esc(it.subtitle || it.chapter || '') + '</div>' +
        '<div class="pf-meta"><span>版本 v' + it.version + '</span>' +
          (it.brief ? '<span>' + esc(it.brief) + '</span>' : '') +
          (it.sources ? '<span>引用 ' + it.sources + ' 处</span>' : '') +
          '<span>' + fmtTime(it.saved_at) + '</span>' +
          (it.reused_from ? '<span class="pf-link">复用自 ' + esc(it.reused_from) + '</span>' : '') +
          (it.reuse_count ? '<span class="pf-link">被复用 ' + it.reuse_count + ' 次</span>' : '') +
        '</div>' +
        '<div class="pf-acts"><button class="pf-btn" type="button" data-pf="view" data-key="' + it.key +
          '">查看</button>' + acts + '</div></div>';
    }).join('');
    el('wsContent').innerHTML =
      '<div class="pf-bar"><div class="pf-tabs">' + tabs + '</div>' +
        '<input id="pfSearch" class="pf-search" type="search" placeholder="按标题 / 知识点搜索成果…" value="' + esc(pf.kw) + '">' +
        '<span class="pf-hint">复用链 ' + pf.reuseTotal + ' 条</span></div>' +
      '<div class="pf-note">只有「确认保存 / 入库 / 发布」过的成果才会出现在这里；从成果库复用出来的是草稿，改完再确认才会形成新版本。</div>' +
      (cards || '<div class="ws-q"><p class="ws-q-stem">还没有' + (pf.kw ? '匹配的' : '') +
        '成果。先去备课、命题或布置作业，确认后就会沉淀到这里。</p></div>') +
      '<div id="pfDetail"></div>';
  }

  async function viewPortfolio(key) {
    var parts = key.split(':'), st = parts[0], id = +parts[1];
    try {
      var res = await window.Backend.get('/portfolio/detail?type=' + st + '&id=' + id);
      var h = '';
      if (st === 'lesson') {
        (res.data.sections || []).forEach(function (sec) {
          h += '<div class="pf-d-sec"><h4>' + esc(sec.title) + '</h4>' +
            (sec.blocks || []).map(function (b) {
              return '<div class="pf-d-row"><span>' + esc(b.label) + '</span><p>' + esc(b.text) + '</p></div>';
            }).join('') + '</div>';
        });
        h = '<h3 class="pf-d-t">' + esc(res.data.title) + '</h3><p class="pf-d-sub">' +
          esc(res.data.subtitle || '') + '</p>' + h;
      } else if (st === 'question') {
        var q = res.question;
        h = '<h3 class="pf-d-t">' + esc(q.qtype) + ' · ' + esc(q.knowledge || '') + '</h3>' +
          '<div class="pf-d-sec"><div class="pf-d-row"><span>题干</span><p>' + esc(q.stem) + '</p></div>' +
          (q.options || []).map(function (o) {
            return '<div class="pf-d-row"><span>' + esc(o.key) + '</span><p>' + esc(o.text) + '</p></div>';
          }).join('') +
          '<div class="pf-d-row"><span>答案</span><p>' + esc(q.answer) + '</p></div>' +
          '<div class="pf-d-row"><span>解析</span><p>' + esc(q.analysis) + '</p></div></div>';
      } else {
        h = '<h3 class="pf-d-t">作业 · ' + esc(res.class_name || '') + '</h3>' +
          '<p class="pf-d-sub">提交 ' + res.submissions + ' 人 · 已发布反馈 ' + res.feedbacks + ' 条 · 题目快照 ' +
          (res.items || []).length + ' 题</p><div class="pf-d-sec">' +
          (res.items || []).map(function (q, i) {
            return '<div class="pf-d-row"><span>' + (i + 1) + '</span><p>' +
              esc((q.stem || '').slice(0, 90)) + '</p></div>';
          }).join('') + '</div>';
      }
      var box = el('pfDetail');
      if (!box) return;
      box.innerHTML = '<div class="pf-detail"><div class="pf-d-hd">' +
        '<button class="pf-btn" type="button" data-pf="closeDetail">收起详情</button>' +
        '<span>版本 v' + (res.version || 1) + ' · ' + fmtTime(res.saved_at) + '</span></div>' + h + '</div>';
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) { Z.toast('查看失败：' + (e.message || '未知错误')); }
  }

  async function reusePortfolio(key, target) {
    try {
      var res = await window.Backend.post('/portfolio/reuse', {
        source: key, target_type: target, teacher_id: pfUser().id || 0
      });
      var pl = res.payload || {};
      sideArtifact('复用草稿 · 等待教师确认', res.title,
        (res.hint || '') + '（来源 ' + key + '）', '');
      if (target === 'lesson') {
        await openLesson({ lesson: pl.lesson, sources: pl.sources, topic: pl.topic,
          chapter: pl.chapter, reuseFrom: res.source });
      } else if (target === 'question') {
        await openQuestionBank({ seedQuestions: pl.questions || [], reuseFrom: res.source });
      } else {
        await openAssignmentBoard({ seedItems: pl.items || [], reuseFrom: res.source,
          title: pl.title, chapter: '', knowledge: '', dueDays: 7,
          hintRule: 'idea', openAnswer: false, className: '网络空间安全 2301 班' });
      }
    } catch (e) { Z.toast('复用失败：' + (e.message || '未知错误')); }
  }

  function bindPortfolioOnce() {
    if (bindPortfolioOnce.done) return;
    bindPortfolioOnce.done = true;
    el('wsContent').addEventListener('click', function (e) {
      var t = e.target.closest('[data-pf-type]');
      if (t) { pf.type = t.getAttribute('data-pf-type'); loadPortfolio(); return; }
      var b = e.target.closest('[data-pf]');
      if (!b) return;
      var a = b.getAttribute('data-pf'), key = b.getAttribute('data-key') || '';
      if (a === 'view') viewPortfolio(key);
      else if (a === 'reuse') reusePortfolio(key, b.getAttribute('data-target'));
      else if (a === 'closeDetail') { var box = el('pfDetail'); if (box) box.innerHTML = ''; }
    });
    el('wsContent').addEventListener('keydown', function (e) {
      if (e.target.id !== 'pfSearch' || e.key !== 'Enter') return;
      e.preventDefault();
      pf.kw = (e.target.value || '').trim();
      loadPortfolio();
    });
  }

  /* ---------------------------------------------------------- 资料库管理（教师手动增删） */

  var am = { items: [], teacherId: 0, kw: '', msg: '', msgKind: 'ok', sync: null };

  async function openAssetManage() {
    state.kind = 'assets';
    am = { items: [], teacherId: (pfUser().id || 0), kw: '', msg: '', msgKind: 'ok',
           edit: false, sel: {} };
    openShell({
      agent: '教师教学辅助', sideRole: '教师教学辅助',
      taskName: '资料库管理', tag: '教师教学辅助 · 课程资料',
      title: '课程资料与索引'
    });
    el('wsStatus').innerHTML = '<span class="pf-total">共 <b id="amTotal">0</b> 份</span>';
    await loadAssets();
    sideSay('课程预置资料只读，你自己上传的可以删除或重建索引。上传后会立刻切成页级切片并建倒排，' +
      '备课、出题、阅读里的引用页码都来自这里。也可以点「阅读」直接打开某份资料。');
  }

  async function loadAssets() {
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在读取课程资料…</p></div>';
    try {
      var res = await window.Backend.get('/asset/manage?teacher_id=' + (am.teacherId || 0));
      am.items = res.items || [];
      if (el('amTotal')) el('amTotal').textContent = res.total || 0;
      try { am.sync = await window.Backend.get('/knowledge/status'); } catch (_) { am.sync = null; }
      renderAssets();
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">读取失败：' +
        esc(e.message || '未知错误') + '</p></div>';
    }
  }

  function amSize(n) {
    n = n || 0;
    if (n > 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  function amIndexLabel(st) {
    return { ok: '索引正常', pending: '待建索引', image_only: '图片型 · 需 OCR',
             partial_image: '部分图片页', failed: '解析失败', skipped: '不入全文索引' }[st] || st;
  }

  function renderAssets() {
    var k = (am.kw || '').toLowerCase();
    var statusEl = el('wsStatus');
    if (statusEl) {
      var poll = am.sync && am.sync.last_poll || {};
      var state = String(poll.status || 'idle');
      var remoteCount = Number(poll.remote_documents || 0);
      var stateText = !am.sync || !am.sync.configured ? 'Dify 知识库未配置'
        : state === 'ok' ? 'Dify 已连接 · ' + remoteCount + ' 份 · 写入' + (am.sync.writes_enabled ? '开启' : '关闭')
        : state === 'partial' ? 'Dify 部分资料需检查'
        : state === 'error' ? 'Dify 同步遇到连接问题'
        : state === 'running' ? 'Dify 同步进行中'
        : state === 'disabled' ? 'Dify 知识库未配置'
        : 'Dify 同步待启动';
      statusEl.innerHTML = '<span class="pf-total">共 <b id="amTotal">' + am.items.length +
        '</b> 份</span><span class="pf-total">' + esc(stateText) + '</span>';
    }
    var list = am.items.filter(function (it) {
      return !k || (it.title + ' ' + it.chapter + ' ' + it.summary).toLowerCase().indexOf(k) > -1;
    });
    var mineList = list.filter(function (it) { return it.mine; });
    var pickedIds = Object.keys(am.sel).filter(function (k) { return am.sel[k]; });
    var cards = list.map(function (it) {
      var acts = '<button class="pf-btn" type="button" data-am="read" data-id="' + it.id + '">阅读</button>';
      if (it.mine) {
        acts += '<button class="pf-btn" type="button" data-am="reindex" data-id="' + it.id + '">重建索引</button>' +
          '<button class="pf-btn am-del" type="button" data-am="del" data-id="' + it.id + '">删除</button>';
      }
      var chk = '';
      if (am.edit) {
        chk = it.mine
          ? '<label class="am-chk"><input type="checkbox" data-pick="' + it.id + '"' +
              (am.sel[it.id] ? ' checked' : '') + ' /></label>'
          : '<span class="am-chk off" title="课程预置资料不可删除">预置</span>';
      }
      return '<div class="am-card' + (am.edit ? ' editing' : '') + (am.sel[it.id] ? ' picked' : '') + '">' + chk +
        '<div class="am-hd"><span class="am-kind k-' + esc(it.kind) + '">' + esc((it.kind || '').toUpperCase()) + '</span>' +
          '<span class="am-title">' + esc(it.title) + '</span>' +
          '<span class="am-src ' + (it.mine ? 'mine' : 'preset') + '">' + (it.mine ? '我上传的' : '课程预置') + '</span></div>' +
        '<div class="am-sub">' + esc(it.chapter || '') + (it.summary ? ' · ' + esc(it.summary) : '') + '</div>' +
        '<div class="am-meta"><span>' + amSize(it.size) + '</span>' +
          '<span>' + (it.page_count || 0) + ' 页/片</span>' +
          '<span class="am-idx ' + (it.index_status === 'ok' ? 'ok' : 'warn') + '">' + esc(amIndexLabel(it.index_status)) + '</span>' +
          (it.author ? '<span>' + esc(it.author) + '</span>' : '') + '</div>' +
        '<div class="pf-acts">' + acts + '</div></div>';
    }).join('');
    el('wsContent').innerHTML =
      amBooksHtml(list) +
      '<div class="am-upload"><div class="am-up-hd">上传课程资料' +
        '<span>支持 PDF / PPTX / TXT / MD，单份 ≤ 20MB；上传即建页级索引</span></div>' +
        '<div class="am-form">' +
          '<input id="amTitle" class="am-in" placeholder="资料标题（留空则用文件名）">' +
          '<input id="amChapter" class="am-in" placeholder="所属章节，如 第3章 网络安全基础">' +
          '<input id="amSummary" class="am-in" placeholder="一句话简介（可选）">' +
          '<input id="amFile" class="am-file" type="file" accept=".pdf,.pptx,.ppt,.txt,.md">' +
          '<button class="ws-btn" type="button" data-am="upload">上传并建索引</button>' +
        '</div></div>' +
      (am.msg ? '<div class="am-msg ' + am.msgKind + '">' + esc(am.msg) + '</div>' : '') +
      '<div class="am-note">课程预置资料不可删除（它们支撑全课程的检索与引用）；只有你自己上传的能删。删除会同时清理切片与倒排。</div>' +
      '<div class="am-sec am-sec-row"><span>资料清单 · ' + list.length + ' 份' +
        (k ? '（按「' + esc(am.kw) + '」筛选）' : '') + '</span>' +
        '<button class="am-edit' + (am.edit ? ' on' : '') + '" type="button" data-am2="edit">' +
          (am.edit ? '完成' : '管理') + '</button></div>' +
      (am.edit ? '<div class="am-bulk">' +
        '<label class="am-all"><input type="checkbox" data-am2="all"' +
          (pickedIds.length && pickedIds.length === mineList.length ? ' checked' : '') +
          (mineList.length ? '' : ' disabled') + ' /><span>全选我上传的（' + mineList.length + ' 份）</span></label>' +
        '<span class="am-selinfo">已选 ' + pickedIds.length + ' 份</span>' +
        '<button class="am-delbtn" type="button" data-am2="delSel"' +
          (pickedIds.length ? '' : ' disabled') + '>删除' +
          (pickedIds.length ? ' ' + pickedIds.length + ' 份' : '') + '</button>' +
        '</div>' : '') +
      (cards || '<div class="ws-q"><p class="ws-q-stem">没有匹配的资料。</p></div>');
  }

  /* 课程书籍与实验指导：教材 + 实验指导书 + 拓展读物，从资料清单按章节归类。
     整本 PDF/PPTX 与单篇 docx 实验指导都收；整本在前，单篇在后。
     书名与阅读入口都指向 asset 表原始条目，点击沿用 am=read 打开阅读工作区。 */
  function amBooksHtml(items) {
    var BOOK_CH = ['教材', '实验指导书', '拓展资料'];
    function isWhole(it) { return /^(pdf|pptx?)$/i.test(it.kind || ''); }
    var books = items.filter(function (it) {
      return BOOK_CH.indexOf(it.chapter) > -1;
    });
    if (!books.length) return '';
    books.sort(function (a, b) {
      var ka = isWhole(a) ? 0 : 1, kb = isWhole(b) ? 0 : 1;
      if (ka !== kb) return ka - kb;
      var oa = BOOK_CH.indexOf(a.chapter), ob = BOOK_CH.indexOf(b.chapter);
      if (oa !== ob) return oa - ob;
      return (a.id || 0) - (b.id || 0);
    });
    var wholeCount = books.filter(isWhole).length;
    var cards = books.map(function (it) {
      var whole = isWhole(it);
      var sub = !whole ? '单篇实验指导'
        : (it.chapter === '教材' ? '课程教材'
          : (it.chapter === '实验指导书' ? '实验指导书' : '拓展读物'));
      return '<div class="bk-card' + (whole ? '' : ' bk-sheet') + '" data-id="' + it.id + '">' +
        '<div class="bk-hd"><span class="bk-tag">' + esc(sub) + '</span>' +
          '<span class="bk-kind">' + esc((it.kind || '').toUpperCase()) + '</span></div>' +
        '<div class="bk-title">' + esc(it.title) + '</div>' +
        '<div class="bk-meta">' + (it.page_count || 0) + ' 页 · ' + amSize(it.size) + '</div>' +
        '<button class="pf-btn" type="button" data-am="read" data-id="' + it.id + '">阅读</button>' +
      '</div>';
    }).join('');
    return '<div class="am-books">' +
      '<div class="am-books-hd">课程书籍与实验指导 <span>· ' + books.length +
        ' 份 · 整本 ' + wholeCount + ' / 单篇 ' + (books.length - wholeCount) + '</span></div>' +
      '<div class="am-books-grid">' + cards + '</div></div>';
  }

  async function uploadAsset() {
    var fi = el('amFile');
    if (!fi || !fi.files || !fi.files.length) { Z.toast('请先选择文件'); return; }
    var fd = new FormData();
    fd.append('file', fi.files[0]);
    fd.append('teacher_id', am.teacherId || 0);
    ['amTitle', 'amChapter', 'amSummary'].forEach(function (id) {
      var x = el(id); fd.append(id === 'amTitle' ? 'title' : (id === 'amChapter' ? 'chapter' : 'summary'),
        x ? (x.value || '') : '');
    });
    var btn = el('wsContent').querySelector('[data-am="upload"]');
    if (btn) { btn.disabled = true; btn.textContent = '上传并解析中…'; }
    try {
      var res = await fetch('/api/asset/upload', { method: 'POST', body: fd });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || data.ok === false) throw new Error(data.error || data.message || '上传失败');
      am.msg = '已上传「' + data.title + '」· 建立 ' + data.pages + ' 片索引 · ' + (data.note || '');
      am.msgKind = 'ok';
      sideArtifact('资料已入库', data.title,
        '已建 ' + data.pages + ' 片页级索引，检索与引用可立即命中', '');
      sideSay('「' + data.title + '」已上传并建立 ' + data.pages + ' 片索引。' +
        (data.index_status === 'ok' ? '现在备课、出题都能检索到它。' : '索引状态：' + data.index_status));
      await loadAssets();
      Z.toast('资料已上传', 'ok');
    } catch (e) {
      am.msg = '上传失败：' + (e.message || '未知错误');
      am.msgKind = 'bad';
      renderAssets();
      Z.toast(am.msg);
    }
  }

  async function deleteSelectedAssets(btn) {
    var ids = Object.keys(am.sel).filter(function (k) { return am.sel[k]; });
    if (!ids.length) return;
    if (btn && btn.getAttribute('data-sure') !== '1') {   // 两步确认
      btn.setAttribute('data-sure', '1');
      btn.classList.add('sure');
      btn.textContent = '再点一次确认删除';
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '删除中…'; }
    var done = 0, failed = 0;
    for (var i = 0; i < ids.length; i++) {
      try {
        var res = await fetch('/api/asset/' + ids[i] + '?teacher_id=' + (am.teacherId || 0),
          { method: 'DELETE' });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || data.ok === false) throw new Error(data.error || '删除失败');
        done++;
      } catch (e) { failed++; }
    }
    am.sel = {};
    am.msg = '已删除 ' + done + ' 份资料' + (failed ? '，' + failed + ' 份失败（可能不是你的资料）' : '') +
      ' · 切片与倒排已同步清理';
    am.msgKind = failed ? 'bad' : 'ok';
    sideSay('已删除 ' + done + ' 份你上传的资料。课程预置资料不受影响，检索与引用会立即不再命中它们。');
    await loadAssets();
    Z.toast('已删除 ' + done + ' 份', 'ok');
  }

  async function reindexAsset(id) {
    Z.toast('正在重建索引…');
    try {
      var data = await window.Backend.post('/asset/' + id + '/reindex', {});
      am.msg = '重建完成：' + data.pages + ' 片 · ' + (data.note || '');
      am.msgKind = 'ok';
      sideSay('已重建该资料的页级索引，共 ' + data.pages + ' 片。');
      await loadAssets();
    } catch (e) { Z.toast('重建失败：' + (e.message || '')); }
  }

  async function deleteAsset(id, btn) {
    if (btn.getAttribute('data-confirm') !== '1') {   // 两步确认，避免误删
      btn.setAttribute('data-confirm', '1');
      btn.textContent = '再点一次确认删除';
      btn.classList.add('sure');
      Z.toast('再点一次才会真正删除', 'ok');
      return;
    }
    try {
      var res = await fetch('/api/asset/' + id + '?teacher_id=' + (am.teacherId || 0),
        { method: 'DELETE' });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || data.ok === false) throw new Error(data.error || data.message || '删除失败');
      am.msg = '已删除「' + data.title + '」，切片与倒排已同步清理。';
      am.msgKind = 'ok';
      sideSay('已删除你上传的「' + data.title + '」。课程预置资料不受影响。');
      await loadAssets();
      Z.toast('已删除', 'ok');
    } catch (e) { Z.toast('删除失败：' + (e.message || '')); }
  }

  function bindAssetOnce() {
    if (bindAssetOnce.done) return;
    bindAssetOnce.done = true;
    el('wsContent').addEventListener('click', function (e) {
      var b = e.target.closest('[data-am]');
      if (!b) return;
      var a = b.getAttribute('data-am'), id = +b.getAttribute('data-id') || 0;
      if (a === 'upload') uploadAsset();
      else if (a === 'read') openReader(id, 1);
      else if (a === 'reindex') reindexAsset(id);
      else if (a === 'del') deleteAsset(id, b);
    });

    el('wsContent').addEventListener('click', function (e) {
      var act = e.target.closest('[data-am2]');
      if (act) {
        var kind = act.getAttribute('data-am2');
        if (kind === 'edit') {
          am.edit = !am.edit;
          am.sel = {};
          renderAssets();
        } else if (kind === 'all') {
          am.sel = {};
          if (act.checked) {
            am.items.forEach(function (it) { if (it.mine) am.sel[it.id] = true; });
          }
          renderAssets();
        } else if (kind === 'delSel') {
          deleteSelectedAssets(act);
        }
        return;
      }
      var pick = e.target.closest('[data-pick]');
      if (pick) {
        var pid = pick.getAttribute('data-pick');
        am.sel[pid] = pick.checked;
        var card = pick.closest('.am-card');
        if (card) card.classList.toggle('picked', pick.checked);
        renderAssets();
      }
    });
  }

  function bindAssignOnce() {
    if (bindAssignOnce.done) return;
    bindAssignOnce.done = true;

    el('wsContent').addEventListener('click', function (e) {
      var act = e.target.closest('[data-as]');
      if (act) {
        var a = act.getAttribute('data-as');
        if (a === 'publish') publishAssignment();
        else if (a === 'publishFb') publishFeedback();
        else if (a === 'backList') { as.cur = null; loadSubmissions(); }
        else if (a === 'submitAssign') submitAssignment();
        else if (a === 'backMine') openMyAssignments();
        else if (a === 'backGrade') { as.cur = null; renderGradingList(); }
        else if (a === 'toGrading') openGrading();
        return;
      }
      var gv = e.target.closest('[data-gdiv]');
      if (gv) { openGradingAssignment(+gv.getAttribute('data-gdiv')); return; }
      var cls = e.target.closest('[data-cls]');
      if (cls) { openAnalytics(+cls.getAttribute('data-cls')); return; }
      var akb = e.target.closest('[data-ak-send]');
      if (akb) { sendAskReply(+akb.getAttribute('data-ak-send'), akb); return; }
      var apv = e.target.closest('[data-approve]');
      if (apv) { approveTeacher(+apv.getAttribute('data-approve'), apv); return; }
      var apr = e.target.closest('[data-reject]');
      if (apr) { rejectTeacher(+apr.getAttribute('data-reject'), apr); return; }
      var akd = e.target.closest('[data-ask-del]');
      if (akd) { withdrawAsk(+akd.getAttribute('data-ask-del'), akd); return; }
      var g = e.target.closest('[data-grade]');
      if (g) { renderGrade(+g.getAttribute('data-grade')); return; }
      var d = e.target.closest('[data-do]');
      if (d) { openAssignmentDo(+d.getAttribute('data-do')); return; }

      // 作业作答：选项与提示
      var opt = e.target.closest('.ws-opt');
      if (opt && state.kind === 'doassign') {
        as.answers = as.answers || {};
        as.answers[+opt.getAttribute('data-q')] = opt.getAttribute('data-k');
        var box = opt.parentNode;
        Array.prototype.forEach.call(box.children, function (c) { c.classList.remove('sel'); });
        opt.classList.add('sel');
      }
    });
  }

  document.addEventListener('DOMContentLoaded', bind);
  if (document.readyState !== 'loading') bind();

  /* =========================================================
     教师端 · 作业批阅（先选作业 → 再逐份批阅）
     —— 首页「批阅学生作业」卡片与「N 份作业待批阅」都落到这里
     ========================================================= */
  var gd = { list: [], aid: 0, assignment: null };

  async function openGrading() {
    state.kind = 'grading';
    openShell({
      agent: '教师教学辅助', sideRole: '教师教学辅助',
      taskName: '作业与批阅', tag: '教师教学辅助 · 作业批阅', title: '批阅作业'
    });
    el('wsStatus').innerHTML = '';
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在读取作业与提交情况…</p></div>';
    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await window.Backend.get('/assignment/teacher?teacher_id=' + (user.id || 0));
      gd.list = res.items || [];
      renderGradingList();
      var pending = 0, subs = 0;
      gd.list.forEach(function (a) { pending += a.pending || 0; subs += a.submitted || 0; });
      sideSay('这是你发布过的 ' + gd.list.length + ' 份作业，共收到 ' + subs + ' 人次的提交，' +
        (pending ? '其中 ' + pending + ' 人次还没发布反馈。' : '反馈都已发布完。') +
        '点「批阅」进去逐份看学生的作答与 AI 草稿，改完再发布 —— 学生看到的以你确认的版本为准。');
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">读取失败：' +
        esc(e.message || '未知错误') + '</p></div>';
    }
  }

  function renderGradingList() {
    // 待批阅多的排前面，其次最近的作业 —— 打开就能接着上次没批完的地方
    var list = gd.list.slice().sort(function (a, b) {
      return (b.pending || 0) - (a.pending || 0) || (b.id - a.id);
    });
    var rows = list.length ? list.map(function (a, i) {
      var p = a.pending || 0;
      return '<div class="as-row sub"><span class="as-n">' + (i + 1) + '</span>' +
        '<span class="as-who" style="flex:0 0 200px">' + esc(a.title) + '</span>' +
        '<span class="as-stat">' + esc(a.class_name || '—') + ' · ' + a.questions + ' 题</span>' +
        '<span class="as-stat">提交 ' + (a.submitted || 0) + '/' + (a.assigned || 0) + '</span>' +
        '<span class="as-state ' + (p ? '' : 'ok') + '">' + (p ? p + ' 人待批阅' : '已批完') + '</span>' +
        '<button class="ws-btn ghost sm" type="button" data-gdiv="' + a.id + '">批阅</button></div>';
    }).join('') : '<div class="rec-empty">还没有发布过作业，可以先在对话里让我出一套题并发布。</div>';

    el('wsContent').innerHTML =
      '<div class="as-sec">已发布的作业</div>' + rows +
      '<div class="plan-hint" style="margin-top:12px">批阅只改你确认的意见与判定；AI 草稿仅作参考，不会直接发给学生。</div>';
  }

  async function openGradingAssignment(aid) {
    gd.aid = aid;
    as = { phase: 'grade', items: [], summary: {}, aid: aid, students: [], cur: null, params: {} };
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在读取提交…</p></div>';
    await loadSubmissions();
  }

  function renderGradingStudents(a) {
    a = a || {};
    gd.assignment = a;
    var pending = as.students.filter(function (s) { return !s.published; }).length;
    var rows = as.students.length ? as.students.map(function (s, i) {
      var n = s.items.length;
      var right = s.items.filter(function (x) { return x.correct === 1; }).length;
      return '<div class="as-row sub"><span class="as-n">' + (i + 1) + '</span>' +
        '<span class="as-who">' + esc(s.name) + '</span>' +
        '<span class="as-stat">作答 ' + n + ' 题 · 正确 ' + right + ' 题</span>' +
        '<span class="as-state ' + (s.published ? 'ok' : '') + '">' +
          (s.published ? '反馈已发布' : '待批阅') + '</span>' +
        '<button class="ws-btn ghost sm" type="button" data-grade="' + i + '">' +
          (s.published ? '查看 / 修改' : '批阅') + '</button></div>';
    }).join('') : '<div class="rec-empty">这份作业还没有学生提交</div>';

    el('wsContent').innerHTML =
      '<div class="as-sum"><div class="as-sum-hd"><strong>' + esc(a.title || '作业') + '</strong>' +
        '<span>' + (a.open_answer ? '解析已开放' : '解析未开放') + '</span></div>' +
        '<div class="as-kv"><span>提交情况</span><b>' + as.students.length + ' 人已提交</b></div>' +
        '<div class="as-kv"><span>待批阅</span><b>' + pending + ' 人</b></div>' +
      '</div>' +
      '<div class="as-sec">提交与批阅</div>' + rows +
      '<div class="ws-actions"><button class="ws-btn ghost" type="button" data-as="backGrade">返回作业列表</button>' +
        '<span class="plan-hint">批阅后点「发布反馈」，学生才能看到你的评语</span></div>';
  }

  /* =========================================================
     教师端 · 班级学情
     —— 数字全部来自 /api/class/analytics，口径写在页面底部
     ========================================================= */
  var an = { data: null };

  async function openAnalytics(cid) {
    state.kind = 'analytics';
    openShell({
      agent: '教师教学辅助', sideRole: '教师教学辅助',
      taskName: '学情分析', tag: '教师教学辅助 · 学情分析', title: '班级学情'
    });
    el('wsStatus').innerHTML = '';
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在统计班级学情…</p></div>';
    try {
      var res = await window.Backend.get('/class/analytics' + (cid ? '?class_id=' + cid : ''));
      an.data = res;
      renderAnalytics();
      if (!res.class) {
        el('wsContent').innerHTML = '<div class="rec-empty">还没有班级数据</div>';
        return;
      }
      var k = res.kpi;
      sideSay('「' + res.class.name + '」共 ' + k.students + ' 人、' + k.assignments + ' 份作业；' +
        (k.avg_rate === null ? '还没有可统计的作答。' : '平均正确率 ' + k.avg_rate + '%，提交率 ' + k.submit_rate + '%。') +
        (k.need ? '有 ' + k.need + ' 人需要关注' : '暂时没有人触发预警') +
        (res.weak.length ? '，薄弱点集中在「' + res.weak[0].name + '」（错 ' + res.weak[0].error_rate + '%）。' : '。') +
        '建议先讲评错得最多的知识点，再点「去批阅」把反馈补上。');
      sideArtifact('学情已统计', res.class.name + ' · ' + k.students + ' 人',
        '正确率 / 提交率 / 提示依赖 / 薄弱知识点，均有口径说明', '');
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">读取失败：' +
        esc(e.message || '未知错误') + '</p></div>';
    }
  }

  function anPct(v) { return v === null || v === undefined ? '—' : v + '%'; }

  function renderAnalytics() {
    var d = an.data, k = d.kpi, c = d.class;
    var tabs = (d.classes || []).map(function (x) {
      return '<button class="an-tab' + (x.id === c.id ? ' on' : '') + '" type="button" data-cls="' + x.id + '">' +
        esc(x.name) + '<i>' + x.n + ' 人</i></button>';
    }).join('');

    var kpis = '<div class="an-kpi">' +
      '<div><b>' + k.students + '</b><span>班级人数</span></div>' +
      '<div><b>' + anPct(k.avg_rate) + '</b><span>平均正确率</span></div>' +
      '<div><b>' + anPct(k.submit_rate) + '</b><span>作业提交率</span></div>' +
      '<div class="' + (k.need ? 'warn' : '') + '"><b>' + k.need + '</b><span>需关注学生</span></div>' +
      '</div>';

    var max = Math.max.apply(null, d.bands.map(function (b) { return b.n; }).concat([1]));
    var bands = '<div class="an-sec">正确率分布</div><div class="an-bands">' +
      d.bands.map(function (b, i) {
        return '<div class="an-band b' + i + '"><div class="an-band-hd"><span>' + b.name + '</span>' +
          '<em>' + b.hint + '</em></div>' +
          '<div class="an-bar"><i style="width:' + Math.round(b.n * 100 / max) + '%"></i></div>' +
          '<b>' + b.n + ' 人</b></div>';
      }).join('') + '</div>';

    var weak = d.weak.length ? d.weak.map(function (w) {
      return '<div class="an-kp"><span class="an-kp-n">' + esc(w.name) + '</span>' +
        '<div class="an-bar"><i class="bad" style="width:' + w.error_rate + '%"></i></div>' +
        '<b>' + w.error_rate + '%</b><em>错 ' + w.wrong + '/' + w.answered + '</em></div>';
    }).join('') : '<div class="rec-empty">作答样本还不够，暂时看不出薄弱知识点</div>';

    var rows = d.students.length ? d.students.map(function (s, i) {
      var flags = s.flags.length
        ? s.flags.map(function (f) { return '<i class="an-flag">' + esc(f) + '</i>'; }).join('')
        : '<i class="an-flag ok">正常</i>';
      return '<div class="as-row sub"><span class="as-n">' + (i + 1) + '</span>' +
        '<span class="as-who">' + esc(s.name) + '</span>' +
        '<span class="as-stat">作答 ' + s.answered + ' 题</span>' +
        '<span class="as-stat">正确率 ' + anPct(s.rate) + '</span>' +
        '<span class="as-stat">提交 ' + s.submit_rate + '%</span>' +
        '<span class="as-stat">提示依赖 ' + s.hint_rate + '%</span>' +
        '<span class="an-flags">' + flags + '</span></div>';
    }).join('') : '<div class="rec-empty">还没有学生作答</div>';

    el('wsContent').innerHTML =
      '<div class="an-tabs">' + tabs + '</div>' + kpis +
      '<div class="an-sec">正确率分布</div>' + bands.replace('<div class="an-sec">正确率分布</div>', '') +
      '<div class="an-sec">薄弱知识点（按错误率）</div><div class="an-kps">' + weak + '</div>' +
      '<div class="an-sec">学生明细<span class="an-sec-hint">需关注的排在前面</span></div>' +
      rows +
      '<div class="ws-actions"><button class="ws-btn" type="button" data-as="toGrading">去批阅这几份作业</button>' +
        '<span class="plan-hint">' + esc(d.note || '') + '</span></div>';
  }

  /* =========================================================
     课程管理员 · 教师注册审核
     —— 入口在用户菜单「教师注册审核」，只对 is_admin 的教师显示
     ========================================================= */
  var ap = { pending: [], active: [], adminId: 0 };

  async function openTeacherApproval() {
    state.kind = 'approve';
    openShell({
      agent: '教师教学辅助', sideRole: '课程管理员',
      taskName: '教师审核', tag: '课程管理员 · 教师注册审核', title: '教师注册审核'
    });
    el('wsStatus').innerHTML = '';
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在读取待审核申请…</p></div>';
    var user = window.ZAHome.currentUser() || {};
    ap.adminId = user.id || 0;
    try {
      var res = await window.Backend.get('/admin/teachers?admin_id=' + ap.adminId);
      ap.pending = res.pending || [];
      ap.active = res.active || [];
      renderApproval();
      sideSay(ap.pending.length
        ? '有 ' + ap.pending.length + ' 位老师提交了注册申请。核对姓名与任教班级后点「通过」，对方就能登录教师端；' +
          '信息对不上就点「驳回」，申请会被删掉，他需要重新注册。'
        : '没有待审核的教师申请。老师在注册页提交后，会自动出现在这里。');
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">读取失败：' +
        esc(e.message || '未知错误') + '</p></div>';
    }
  }

  function fmtDate(ts) {
    if (!ts) return '';
    var d = new Date(ts * 1000);
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' +
      ('0' + d.getDate()).slice(-2) + ' ' + ('0' + d.getHours()).slice(-2) + ':' +
      ('0' + d.getMinutes()).slice(-2);
  }

  function renderApproval() {
    var rows = ap.pending.length ? ap.pending.map(function (u) {
      var cls = (u.classes || []).map(function (c) { return c.name; }).join('、') || '未填写';
      return '<div class="ap-card">' +
        '<div class="ap-hd"><strong>' + esc(u.name) + '</strong>' +
          '<span class="ap-mail">' + esc(u.email || u.phone || '') + '</span>' +
          '<span class="ap-time">' + fmtDate(u.created_at) + '</span></div>' +
        '<div class="ap-kv"><span>任教班级</span><b>' + esc(cls) + '</b></div>' +
        '<div class="ap-acts">' +
          '<button class="ws-btn sm" type="button" data-approve="' + u.id + '">通过并开通</button>' +
          '<button class="ws-btn ghost sm ap-rej" type="button" data-reject="' + u.id + '">驳回</button>' +
        '</div></div>';
    }).join('') : '<div class="rec-empty">暂无待审核申请</div>';

    var actives = ap.active.length ? ap.active.map(function (u) {
      return '<div class="as-row sub"><span class="as-who">' + esc(u.name) + '</span>' +
        '<span class="as-stat">' + esc(u.email || '') + '</span>' +
        '<span class="as-state ok">已通过</span></div>';
    }).join('') : '<div class="rec-empty">还没有已通过的教师</div>';

    el('wsContent').innerHTML =
      '<div class="as-sec">待审核 · ' + ap.pending.length + ' 人</div>' + rows +
      '<div class="as-sec">已通过的教师（最近 10 位）</div>' + actives +
      '<div class="plan-hint" style="margin-top:14px">审核人：课程管理员（当前账号：' +
        esc((window.ZAHome.currentUser() || {}).name || '') + '）。' +
        '教师账号在通过前无法登录，登录会提示「待课程管理员审核」。</div>';
  }

  async function approveTeacher(id, btn) {
    if (btn) { btn.disabled = true; btn.textContent = '处理中…'; }
    try {
      await window.Backend.post('/admin/teachers/' + id + '/approve', { admin_id: ap.adminId });
      Z.toast('已通过，该教师现在可以登录', 'ok');
      await reloadApproval();
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = '通过并开通'; }
      Z.toast('操作失败：' + (e.message || '未知错误'));
    }
  }

  async function rejectTeacher(id, btn) {
    if (btn && btn.getAttribute('data-sure') !== '1') {   // 两步确认
      btn.setAttribute('data-sure', '1');
      btn.textContent = '再点一次确认驳回';
      btn.classList.add('sure');
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '处理中…'; }
    try {
      var res = await window.Backend.post('/admin/teachers/' + id + '/reject', { admin_id: ap.adminId });
      Z.toast('已驳回' + (res.name ? '「' + res.name + '」' : '') + '的申请', 'ok');
      await reloadApproval();
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = '驳回'; }
      Z.toast('操作失败：' + (e.message || '未知错误'));
    }
  }

  async function reloadApproval() {
    try {
      var res = await window.Backend.get('/admin/teachers?admin_id=' + ap.adminId);
      ap.pending = res.pending || [];
      ap.active = res.active || [];
      renderApproval();
    } catch (e) {
      Z.toast('刷新失败：' + (e.message || '未知错误'));
    }
  }

  /* =========================================================
     学生提问 → 教师答疑（两侧共用一张表）
     ========================================================= */
  var ak = { items: [], pending: 0 };

  function fmtTime(ts) {
    if (!ts) return '';
    var d = new Date(ts * 1000);
    return ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) +
      ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  async function openAskInbox() {
    state.kind = 'askinbox';
    openShell({
      agent: '教师教学辅助', sideRole: '教师教学辅助',
      taskName: '学生提问', tag: '教师教学辅助 · 答疑', title: '学生提问'
    });
    el('wsStatus').innerHTML = '';
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在读取学生提问…</p></div>';
    await reloadAskInbox();
    if (!ak.items.length) return;
    sideSay(ak.pending
      ? '有 ' + ak.pending + ' 个学生问题还没回复。回复后会出现在学生的「我的提问」里，学生也能接着在对话里追问。'
      : '学生提问都回复过了。学生从对话里点「转给老师答疑」提交的问题会出现在这里。');
  }

  // 只刷新内容，不重复追加侧边说明（回复后回到列表时用）
  async function reloadAskInbox() {
    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await window.Backend.get('/ask/inbox?teacher_id=' + (user.id || 0));
      ak.items = res.items || [];
      ak.pending = res.pending || 0;
      renderAskInbox();
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">读取失败：' +
        esc(e.message || '未知错误') + '</p></div>';
    }
  }

  function renderAskInbox() {
    var rows = ak.items.length ? ak.items.map(function (q) {
      var done = !!q.replied_at;
      return '<div class="ak-card' + (done ? ' replied' : '') + '">' +
        '<div class="ak-hd"><span class="ak-who">' + esc(q.student) + '</span>' +
          '<span class="ak-cls">' + esc(q.class_name || '') + '</span>' +
          '<span class="ak-time">' + fmtTime(q.created_at) + '</span>' +
          '<span class="as-state ' + (done ? 'ok' : '') + '">' + (done ? '已回复' : '待回复') + '</span></div>' +
        '<div class="ak-q">' + esc(q.question) + '</div>' +
        (done
          ? '<div class="ak-a"><em>我的回复</em>' + esc(q.reply) + '</div>'
          : '<textarea class="ak-ta" rows="2" data-ak-ta="' + q.id + '" placeholder="写给学生的回复（会出现在学生的「我的提问」里）"></textarea>' +
            '<div class="ak-acts"><button class="ws-btn sm" type="button" data-ak-send="' + q.id + '">发送回复</button></div>') +
        '</div>';
    }).join('') : '<div class="rec-empty">还没有学生提问。学生可以在对话里点「转给老师答疑」把没解决的问题发过来。</div>';

    el('wsContent').innerHTML =
      '<div class="as-sec">学生提问 · ' + ak.items.length + ' 条（待回复 ' + ak.pending + ' 条）</div>' + rows;
  }

  async function sendAskReply(id, btn) {
    var ta = el('wsContent').querySelector('[data-ak-ta="' + id + '"]');
    var text = ta ? ta.value.trim() : '';
    if (!text) { Z.toast('先写回复内容'); return; }
    var user = window.ZAHome.currentUser() || {};
    if (btn) { btn.disabled = true; btn.textContent = '发送中…'; }
    try {
      await window.Backend.post('/ask/reply', { id: id, teacher_id: user.id || 0, reply: text });
      Z.toast('已回复，学生可见', 'ok');
      await reloadAskInbox();
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = '发送回复'; }
      Z.toast('回复失败：' + (e.message || '未知错误'));
    }
  }

  async function withdrawAsk(id, btn) {
    if (btn && btn.getAttribute('data-sure') !== '1') {   // 两步确认
      btn.setAttribute('data-sure', '1');
      btn.textContent = '再点一次撤回';
      btn.classList.add('sure');
      return;
    }
    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await fetch('/api/ask/' + id + '?user_id=' + (user.id || 0), { method: 'DELETE' });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || data.ok === false) throw new Error(data.error || '撤回失败');
      Z.toast('已撤回提问', 'ok');
      await openMyAsks();
    } catch (e) {
      Z.toast('撤回失败：' + (e.message || '未知错误'));
    }
  }

  async function openMyAsks() {
    state.kind = 'myasks';
    openShell({
      agent: '学习辅导', sideRole: '学习辅导',
      taskName: '我的提问', tag: '谁来讲这道题', title: '我的提问'
    });
    el('wsStatus').innerHTML = '';
    el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">正在读取老师的回复…</p></div>';
    var user = window.ZAHome.currentUser() || {};
    try {
      var res = await window.Backend.get('/ask/mine?user_id=' + (user.id || 0));
      var items = res.items || [];
      var rows = items.length ? items.map(function (q) {
        var done = !!q.replied_at;
        return '<div class="ak-card">' +
          '<div class="ak-hd"><span class="ak-who">我</span>' +
            '<span class="ak-time">' + fmtTime(q.created_at) + '</span>' +
            '<span class="as-state ' + (done ? 'ok' : '') + '">' + (done ? '老师已回复' : '等待老师回复') + '</span></div>' +
          '<div class="ak-q">' + esc(q.question) + '</div>' +
          (done ? '<div class="ak-a"><em>' + esc(q.teacher || '老师') + '的回复</em>' + esc(q.reply) + '</div>'
                : '<div class="ak-acts"><button class="ak-withdraw" type="button" data-ask-del="' + q.id +
                  '">撤回提问</button></div>') +
          '</div>';
      }).join('') : '<div class="rec-empty">还没有提过问题。在对话里点回答下方的「没解决？转给老师答疑」就可以提交。</div>';
      el('wsContent').innerHTML = '<div class="as-sec">我提过的问题 · ' + items.length + ' 条</div>' + rows;
      var unread = items.filter(function (q) { return q.replied_at; }).length;
      sideSay(unread
        ? '老师回复了 ' + unread + ' 个问题，可以看看回复后继续追问；没解决的话可以在对话里再问一次。'
        : '还没有新的老师回复。提交的问题会连同当时的对话一起给老师，不用重复描述背景。');
    } catch (e) {
      el('wsContent').innerHTML = '<div class="ws-q"><p class="ws-q-stem">读取失败：' +
        esc(e.message || '未知错误') + '</p></div>';
    }
  }

  /* ---------------------------------------------------------- 对外 */
  window.ZAWs = {
    openPractice: openPractice,
    openReader: openReader,
    openLesson: openLesson,
    openQuestionBank: openQuestionBank,
    openAssignmentBoard: openAssignmentBoard,
    openPortfolio: openPortfolio,
    openGrading: openGrading,
    openAnalytics: openAnalytics,
    openAskInbox: openAskInbox,
    openMyAsks: openMyAsks,
    openTeacherApproval: openTeacherApproval,
    openAssetManage: openAssetManage,
    openMyAssignments: openMyAssignments,
    close: close,
    isOpen: function () { return state.open; }
  };
})();
