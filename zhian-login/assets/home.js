/* =========================================================
   知安 · 主界面（对话首页 + 对话流 + 历史记录）
   ---------------------------------------------------------
   可重入模块：登录成功后由 ZAGate 调用 ZAHome.enter(user)。
   身份只来自传入的 user（即 AuthStore.session），不接受 URL 参数。

   对话链路：
     发送消息 → 进入对话视图（hero/卡片收起，输入框沉底）
     → LLMProvider.streamChat（config.js：demo 本地模拟 / live 真实接口）
     → 流式逐字渲染 → 会话持久化到 localStorage（zhian.chats.v1）
     → 历史抽屉展示真实会话，点击可回到该会话继续。
   ========================================================= */
(function () {
  'use strict';

  var Z = window.ZA;
  var $ = Z.$, $$ = Z.$$;

  /* =========================================================
     浏览器返回键接管（视图层级）
     ---------------------------------------------------------
     把「进入对话 / 打开抽屉」压成真实的浏览历史，于是浏览器左上角
     的返回键等于「回上一级」，而不是跳出站点：
       首页 (base) ← 对话态 ← 抽屉/资料
     在最底层的首页再按返回，才会真正离开网站（符合预期）。
     注意：UI 自己关掉时只从栈里移除，不动浏览历史 —— 遗留的那条记录
     会在下次返回时被当作"已关闭层"消费掉，正好前进一级，不会错乱。
     ========================================================= */
  var navStack = [];

  function navPush(name) {
    for (var i = 0; i < navStack.length; i++) if (navStack[i] === name) return;
    try {
      history.pushState({ za: name }, '');
      navStack.push(name);              // 只有真正写入历史才算一层，否则返回键会跳出页面
    } catch (e) { /* file:// 等环境可能拒绝，此时退化为页内按钮回退 */ }
  }
  function navForget(name) {
    for (var i = navStack.length - 1; i >= 0; i--) {
      if (navStack[i] === name) { navStack.splice(i, 1); return; }
    }
  }
  function navBack() {
    var top = navStack.pop();
    if (!top) return;
    if (top === 'chat') exitChatMode();
    else if (top === 'history') closeDrawer();
    else if (top === 'assets') closeAssets();
    else if (top === 'workspace' && window.ZAWs) window.ZAWs.close();
  }

  /* 从练习请求里抠出「知识点 / 题型 / 题量」。
     口语整句不能直接当关键词（「5 道密码学的判断题练练手」≠ 关键词），
     否则题库按题干 LIKE 匹配必然为空。 */
  function practiceParams(text) {
    var t = String(text || '');
    var CN = { '一': 1, '两': 2, '二': 2, '三': 3, '四': 4, '五': 5,
               '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };

    // 题量：阿拉伯数字优先，其次中文数字，「几道」按 5 道
    var count = 3;
    var ma = t.match(/(\d+)\s*[道个题]/);
    var mz = t.match(/([一二两三四五六七八九十])\s*[道个题]/);
    if (ma) count = Math.min(parseInt(ma[1], 10), 10);
    else if (mz) count = Math.min(CN[mz[1]] || 3, 10);
    else if (/几[道个题]/.test(t)) count = 5;

    // 题型
    var qtype = /判断题?|对错题?|正误题?/.test(t) ? '判断题'
      : /单选题?|选择题?|客观题?/.test(t) ? '单选题' : '';

    // 知识点：剥掉题量、题型、口语词与虚词
    var kw = t
      .replace(/(\d+|[一二两三四五六七八九十几])\s*[道个题]/g, ' ')
      .replace(/(单选题?|多选题?|判断题?|选择题?|客观题?|对错题?|正误题?|题目)/g, ' ')
      .replace(/(练练手|练练|练一练|练一下|练习一下|练习|做题|刷题|测一测|测验|测试|复习|巩固)/g, ' ')
      .replace(/(帮我|给我|我想|我要|能不能|可以|麻烦你|麻烦|请你|请|出题|命题|编题|组卷|出)/g, ' ')
      .replace(/(我|基础|一般|较差|不太好|比较差|水平|初学者|零基础|谢谢|一下|然后|再来|吧|呢|呀)/g, ' ')
      .replace(/(关于|有关|围绕|针对|学习)/g, ' ')
      .replace(/(是什么|什么是|是啥|什么|如何|怎么|为什么|有哪些|列举)/g, ' ')
      .replace(/[的了着过和与及或，。！？、；：,.!?;:\s"“”\(\)（）【】]/g, ' ')
      .trim().replace(/\s+/g, '');
    // 口语前缀残留：「来 CSRF」「做点练习」→ 去掉
    kw = kw.replace(/^(来|去|做点|做|练|测|考)+/, '').replace(/题$/, '');
    if (/^[点些下]+$/.test(kw)) kw = '';        // 只剩「点 / 些」说明没提到知识点
    if (kw.length > 10) kw = kw.slice(0, 10);

    return { kw: kw, count: count, qtype: qtype };
  }

  function buildPracticePlan(text) {
    var pp = practiceParams(text);
    var scope = [];
    if (pp.qtype) scope.push(pp.qtype);
    scope.push(pp.kw ? '题干或知识点含「' + pp.kw + '」' : '全课程已审核的客观题');
    return {
      title: '练习计划',
      rows: [
        ['练习目标', pp.kw ? '检验对「' + pp.kw + '」的掌握情况' : '检验本课程核心知识点的掌握'],
        ['题目范围', scope.join(' · ')],
        ['题量', pp.count + ' 题' + (pp.count > 3 ? '' : '（进入工作区后可调整）')]
      ],
      action: '开始练习',
      hint: '确认后展开作答工作区，答完立刻看到判定与解析',
      data: { mode: 'practice', count: pp.count, kw: pp.kw, qtype: pp.qtype }
    };
  }

  /* 教师端：命题条件抽取（章节 / 知识点 / 题型 / 难度 / 数量） */
  function questionParams(text) {
    var t = String(text || '');
    var CH = /第\s*[一二三四五六七八九十0-9]+\s*章(?:\s*[\u4e00-\u9fa5]{2,6})?/;
    var mc = t.match(CH);
    var chapter = mc ? mc[0].replace(/\s+/g, '') : '';

    var qtype = /判断/.test(t) ? '判断题'
      : /简答/.test(t) ? '简答题'
      : /情境|案例|分析/.test(t) ? '情境分析题' : '单选题';

    // 难度只看明确的说法，「网络安全基础」里的「基础」不算
    var diff = /(较难|很难|难度高|难题)/.test(t) ? '难'
      : /(简单|容易|难度低|easy)/.test(t) ? '易' : '中';

    // 数量支持阿拉伯数字与中文数字
    var CN = { '一': 1, '两': 2, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
    var count = 3;
    var ma = t.match(/(\d+)\s*[道个题]/);
    var mz = t.match(/([一二两三四五六七八九十])\s*[道个题]/);
    if (ma) count = Math.min(parseInt(ma[1], 10), 8);
    else if (mz) count = Math.min(CN[mz[1]] || 3, 8);

    var kw = t.replace(CH, '')
      .replace(/(\d+|[一二两三四五六七八九十])\s*[道个题]/g, '')
      .replace(/(帮我|给我|我想|我要|麻烦|出题|命题|编题|组卷|出|几道|道|题|一份|试卷)/g, '')
      .replace(/(根据|按照|依据|结合|围绕|针对|基于)/g, '')
      .replace(/(一套|一组|一批|一些|课堂练习|练习题?|随堂|课后|作业|带解析|含解析|附解析|解析)/g, '')
      .replace(/(单选题?|多选题?|判断题?|简答题?|情境分析题?)/g, '')
      .replace(/(较难|很难|难度高|难题|简单|容易|难度低|中等难度|难度中等|中难度|中等|难度)/g, '')
      .replace(/^[：:，,。、！？\s]+/, '')
      .replace(/[，。；、！？\s]/g, '')
      .replace(/^(的|关于)/, '')
      .replace(/(课|的内容|内容)$/, '')
      .replace(/的$/, '')
      .trim();
    if (kw.length > 14) kw = kw.slice(0, 14);
    return { chapter: chapter, knowledge: kw, qtype: qtype, difficulty: diff, count: count };
  }

  function buildAssignPlan(text) {
    var p = questionParams(text);
    return {
      title: '作业计划',
      rows: [
        ['面向班级', '网络空间安全 2301 班'],
        ['题目来源', (p.chapter || '按条件') + (p.knowledge ? ' · ' + p.knowledge : '') + ' · ' + p.count + ' 题'],
        ['作答时限', '7 天'],
        ['提示规则', '答案开放前只给思路提示，不代写答案'],
        ['答案开放', '由你发布反馈时开放']
      ],
      action: '生成发布摘要',
      hint: '确认后才发布，发布后题目冻结为快照',
      data: { mode: 'assign', chapter: p.chapter, knowledge: p.knowledge,
              count: p.count, dueDays: 7, hintRule: 'idea', openAnswer: false,
              className: '网络空间安全 2301 班' }
    };
  }

  function buildQuestionPlan(text) {
    var p = questionParams(text);
    return {
      title: '命题计划',
      rows: [
        ['章节', p.chapter || '不限章节'],
        ['知识点', p.knowledge || '按课程资料定位'],
        ['题型 / 难度', p.qtype + ' · ' + p.difficulty],
        ['数量', p.count + ' 题'],
        ['入库方式', '生成草稿 → 编审确认 → 入库（含版本与审核人）']
      ],
      action: '开始命题',
      hint: '会先检索课程依据并查重，生成后逐题改',
      data: { mode: 'question', chapter: p.chapter, knowledge: p.knowledge,
              qtype: p.qtype, difficulty: p.difficulty, count: p.count, audience: '' }
    };
  }


  function lessonParams(text) {
    var t = String(text || '');
    var CH = /第\s*[一二三四五六七八九十0-9]+\s*章(?:\s*[\u4e00-\u9fa5]{2,6})?/;
    var m = t.match(CH);
    var chapter = m ? m[0].replace(/\s+/g, '') : '';
    var mm = t.match(/(\d{2,3})\s*分钟/);
    var minutes = mm ? parseInt(mm[1], 10) : 45;
    var topic = t.replace(CH, '')
      .replace(/\d{2,3}\s*分钟/g, '')
      .replace(/(帮我|给我|我想|我要|麻烦|备一?节?课?|备课|教学设计|教案|生成|写一份|一份|课程思政|融入|讲讲?|分钟)/g, '')
      .replace(/^[：:，,。、！？\s]+/, '')
      .replace(/[，。；、！？\s]/g, '')
      .replace(/^(的|讲|关于|一节)/, '')
      .replace(/(课|的内容|内容)$/, '')
      .trim();
    if (topic.length > 14) topic = topic.slice(0, 14);
    return { chapter: chapter, topic: topic, minutes: minutes };
  }

  function buildLessonPlan(text) {
    var p = lessonParams(text);
    return {
      title: '备课计划',
      rows: [
        ['章节', p.chapter || '按课程资料自动定位'],
        ['主题', p.topic || '由课程资料梳理重点难点'],
        ['课时', p.minutes + ' 分钟'],
        ['交付物', '教学目标 / 重难点 / 活动设计 / 讨论问题 / 课后任务 / 思政融入']
      ],
      action: '开始备课',
      hint: '会先检索课程资料再组织，生成后可逐节修改',
      data: { mode: 'lesson', chapter: p.chapter, topic: p.topic,
              minutes: p.minutes, audience: '' }
    };
  }


  function reviewTopic(text) {
    var t = String(text || '')
      .replace(/^(帮我|给我|我想|我要|能不能|可以|麻烦)/, '')
      .replace(/(复习一下|复习|巩固一下|巩固|回顾一下|回顾|过一遍|梳理一下|梳理|知识点|知识|一下|吧)/g, '')
      .replace(/[，。！？,.!?、\s]/g, '')
      .trim();
    return t.length > 12 ? t.slice(0, 12) : t;
  }

  function buildReviewPlan(text) {
    var topic = reviewTopic(text);
    return {
      title: '复习计划',
      rows: [
        ['复习范围', topic ? '「' + topic + '」相关知识点' : '本课程核心知识点'],
        ['复习方式', '先回忆 → 给反馈 → 补遗漏 → 换个情境再应用'],
        ['进行方式', '在对话里分步进行，最后一步可进作答工作区']
      ],
      action: '开始复习',
      hint: '我会先让你自己说，不给现成答案',
      data: { mode: 'review', topic: topic }
    };
  }


  /* ---------------- 图标 ---------------- */
  var ICON = {
    book: '<path d="M4 4.5h6a2 2 0 0 1 2 2V20a2 2 0 0 0-2-2H4Z"/><path d="M20 4.5h-6a2 2 0 0 0-2 2V20a2 2 0 0 1 2-2h6Z"/>',
    flask: '<path d="M9 3h6"/><path d="M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4A2 2 0 0 0 19 18l-5-9V3"/><path d="M7.5 14h9"/>',
    spark: '<path d="M12 3.5 13.6 9 19 10.5 13.6 12 12 17.5 10.4 12 5 10.5 10.4 9Z"/>',
    file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/>',
    check: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8.5 12.5l2.4 2.4 4.6-5"/>',
    users: '<circle cx="9" cy="9" r="3.2"/><path d="M3.5 19c0-3 2.5-5 5.5-5s5.5 2 5.5 5"/><path d="M16 6.2a3 3 0 0 1 0 5.6"/><path d="M17.5 14.4c2 .6 3.4 2.3 3.4 4.6"/>',
    clipboard: '<rect x="5" y="4" width="14" height="17" rx="2.5"/><path d="M9 4V3h6v1"/><path d="M9 10h6M9 14h4"/>',
    chat: '<path d="M20 12.5c0 3.6-3.6 6.5-8 6.5a10 10 0 0 1-2.6-.3L5 20.5l1.2-3.4A6.3 6.3 0 0 1 4 12.5C4 8.9 7.6 6 12 6s8 2.9 8 6.5Z"/>',
    bot: '<rect x="5" y="8" width="14" height="11" rx="4"/><path d="M12 8V4.5"/><circle cx="12" cy="3.6" r="1"/><circle cx="9.4" cy="13" r="1.1" fill="currentColor" stroke="none"/><circle cx="14.6" cy="13" r="1.1" fill="currentColor" stroke="none"/><path d="M9.5 16.2h5"/>'
  };
  function icon(name, cls) {
    return '<svg class="' + (cls || '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + (ICON[name] || '') + '</svg>';
  }

  /* ---------------- 两种身份的主界面配置 ---------------- */
  var ROLE_UI = {
    student: {
      tag: '学生端',
      hello: '你好，我是知安。',
      sub: '学懂一个知识点，理清一个疑问，完成一次真实的安全实验。',
      placeholder: '想学什么，或者想做什么实验？',
      tip: '基于本课程资料，陪你一起探索',
      foot: '课程服务运行正常',
      cards: [
        { icon: 'book', title: '帮我理清一个知识点', desc: '讲解 · 辨析 · 巩固',
          ask: '请在已显示的核心速览基础上，结合课程资料核对数字签名与哈希的定义、适用条件和常见误区，再给我一个理解检查；避免重复速览，没有课程依据的部分请标明是一般原理。',
          shortcut: 'home_knowledge' },
        { icon: 'flask', title: '我想做个 Redis 实验', desc: '动手实验 · 验证原理',
          ask: '请带我完成 Redis 未授权访问的课程实验，先确认是在授权的隔离环境中，再依据实验资料一步一步引导我验证原理。',
          shortcut: 'home_lab' },
        { icon: 'spark', title: '开始一轮课程复习', desc: '按你的节奏一起学',
          shortcut: 'home_review', topic: '对称加密与非对称加密的区别' }
      ],
      chips: [
        { icon: 'clipboard', go: 'mine',  text: '{n} 份教师布置的练习待完成', zero: '我的作业 · 暂无待完成' },
        { icon: 'chat',      go: 'asks',  text: '老师回复了你的 {n} 个问题，可以继续讨论', zero: '我的提问 · 老师回复后会提醒' }
      ]
    },
    teacher: {
      tag: '教师端',
      hello: '你好，{surname}老师。',
      sub: '我是知安 · 备课、命题、批阅与学情分析，都在这里。',
      placeholder: '要备哪一节课，或者想出一套什么题？',
      tip: '基于本课程资料与班级学情，陪你一起准备',
      foot: '教师工作台 · 可在授权范围内管理班级、命题与批阅',
      cards: [
        { icon: 'book',  title: '帮我备一节课',  desc: '教学设计 · 思政融入', ask: '帮我备一节课：《SQL 注入原理与防护》，45 分钟' },
        { icon: 'file',  title: '帮我出一套题',  desc: '命题 · 编审 · 难度', ask: '帮我出一套关于 XSS 与 CSRF 的课堂练习，5 道题带解析' },
        { icon: 'check', title: '批阅学生作业',  desc: '反馈 · 薄弱点 · 讲评', go: 'grading' },
        { icon: 'users', title: '查看班级学情',  desc: '进度 · 得分 · 预警', go: 'analytics' }
      ],
      chips: [
        { icon: 'check', go: 'grading', text: '{n} 份作业待批阅', zero: '作业批阅 · 暂无待批阅' },
        { icon: 'chat',  go: 'inbox',   text: '{n} 个学生提问待回复', zero: '学生提问 · 暂无待回复' }
      ]
    }
  };

  /* ---------------- 历史示例数据（该用户还没有真实会话时展示，带「示例」标识） ---------------- */
  var HISTORY = {
    student: [
      { day: 0,  time: '10:24', title: 'Redis 未授权访问：原理、利用条件与防护', cat: '学习辅导', state: '已完成',
        snip: '从主从复制的默认配置讲起，说明 6379 端口暴露后的写入路径，并给出两条加固建议。' },
      { day: 0,  time: '09:12', title: '实验一：用 Nmap 完成主机发现与端口扫描', cat: '实验实训', state: '进行中',
        snip: '已完成主机发现，正在整理 -sV 版本探测结果，待提交实验报告。' },
      { day: 1,  time: '20:41', title: '第三章 密码学基础 · 一轮复习', cat: '复习巩固', state: '已完成',
        snip: '对称与非对称加密辨析 12 题全对，哈希与数字签名 3 题需再看。' },
      { day: 3,  time: '19:08', title: 'XSS 与 CSRF 的区别，我总记混', cat: '学习辅导', state: '已完成',
        snip: '用「谁在发起请求」一句话区分：XSS 借用户的浏览器执行脚本，CSRF 借用户的身份发出请求。' }
    ],
    teacher: [
      { day: 0,  time: '11:02', title: '第 5 章《访问控制》教学设计', cat: '教学设计', state: '进行中', who: '我',
        snip: '已完成教学目标与重难点，待补充课堂活动与思政切入点。' },
      { day: 0,  time: '09:30', title: '期中测验命题（网络攻防方向 · A/B 卷）', cat: '命题审题', state: '待审', who: '我',
        snip: '共 24 题，覆盖注入、越权、加密三类，难度分布 5:3:2，待审题。' },
      { day: 2,  time: '10:40', title: '学生提问汇总：同源策略到底限制了什么', cat: '批阅反馈', state: '待回复', who: '王雨桐',
        snip: '同一问题有 4 名学生提出，建议在下次课统一讲评。' },
      { day: 4,  time: '09:15', title: '学情分析：2301 班期中得分分布', cat: '学情分析', state: '已完成', who: '我',
        snip: '平均 76.4，低于 60 分 5 人，集中在访问控制与加密两章。' }
    ]
  };
  var CAT_ORDER = ['课程助教', '学习辅导', '复习巩固', '实验实训', '教学设计', '命题审题', '批阅反馈', '学情分析'];

  /* ---------------- 模块状态 ---------------- */
  var user = null;        // { id, name, role, email }
  var bound = false;
  var items = [];         // 历史抽屉条目
  var activeCat = '全部';
  var keyword = '';

  var drEdit = false;     // 聊天记录：批量管理模式
  var drSel = {};         // { cid: true }
  var clTimer = null;     // 选班老师姓名的输入防抖
  var chat = null;        // 当前会话 { id, title, created, updated, messages:[{role,content,ts}] }
  var streaming = false;
  var abortCtl = null;
  var CHAT_KEY = 'zhian.chats.v1';

  /* ================= 会话持久化 ================= */
  function storeRead() {
    try { return JSON.parse(localStorage.getItem(CHAT_KEY)) || {}; }
    catch (e) { return {}; }
  }
  function storeWrite(all) {
    try { localStorage.setItem(CHAT_KEY, JSON.stringify(all)); } catch (e) { /* 容量满时静默 */ }
  }
  function userKey() { return user.email || user.name || 'anon'; }
  function loadChats() {
    var all = storeRead();
    return all[userKey()] || [];
  }
  function saveChat() {
    if (!chat) return;
    var all = storeRead();
    var list = all[userKey()] || [];
    var idx = -1;
    for (var i = 0; i < list.length; i++) if (list[i].id === chat.id) { idx = i; break; }
    if (idx >= 0) list[idx] = chat; else list.unshift(chat);
    all[userKey()] = list.slice(0, 100);   // 每人最多留 100 条会话
    storeWrite(all);
  }

  /* ================= markdown-lite（先转义再渲染） ================= */
  var lastSources = [];   // 本轮回答的引用来源（服务端回填）
  var activeAgentMeta = null;
  var activeAgentName = '课程总管';

  window.ZAOnSources = function (list) { lastSources = list || []; };
  window.ZAOnAgent = function (name) {
    if (!name) return;
    activeAgentName = String(name);
    if (activeAgentMeta) activeAgentMeta.textContent = '知安 · ' + activeAgentName + ' · 正在处理请求…';
  };
  window.ZAOnProgress = function (label) {
    if (!activeAgentMeta || !label) return;
    activeAgentMeta.textContent = '知安 · ' + activeAgentName + ' · ' + String(label).slice(0, 72);
  };

  function sourceLocation(src) {
    var kind = String((src || {}).kind || '').toLowerCase();
    var n = Number((src || {}).page || 1);
    if (Number(src && src.segment) > 0) return '知识片段 ' + Number(src.segment);
    if (kind === 'ppt' || kind === 'pptx' || kind === 'slide') return '第' + n + '张幻灯片';
    if (kind === 'docx' || kind === 'xlsx' || kind === 'xls' || kind === 'txt' || kind === 'image') {
      return '文本片段 ' + n;
    }
    return '第' + n + '页';
  }

  function citeChip(map, id) {
    var src = map[id];
    if (!src) return '';          // 不认识的编号直接丢弃 —— 防止模型硬编页码
    var t = (src.title || '').slice(0, 10);
    return '<span class="cite" data-cid="' + id + '" data-aid="' + (src.asset_id || '') +
      '" data-page="' + (src.page || 1) + '" title="' + esc(src.title + ' · ' +
      (src.heading || '') + ' ' + sourceLocation(src)) + '">' +
      esc(t) + ' · ' + esc(sourceLocation(src)) + '</span>';
  }

  /* 继续学习推荐卡：与「回答引用」严格区分。
     只有模型显式写了 [[r:编号|与当前问题的关系]] 才会出现；编号不在服务端来源清单里直接丢弃。 */
  /* 注意：note 来自已转义的正文，是安全的 HTML 文本，这里不再二次 esc */
  function recoCard(map, id, note) {
    var src = map[id];
    if (!src) return '';
    var kind = String(src.kind || 'doc').toUpperCase();
    var isSlide = /PPT|SLIDE/i.test(kind);
    var loc = sourceLocation(src);
    var label = isSlide ? 'PPTX' : (/PDF/i.test(kind) ? 'PDF' : (/VIDEO|MP4/i.test(kind) ? '视频' : '资料'));
    return '<div class="reco-card" data-cid="' + id + '">' +
      '<span class="reco-ico">' + esc(label) + '</span>' +
      '<div class="reco-main">' +
        '<div class="reco-tag">继续学习推荐 · 非本次回答依据</div>' +
        '<div class="reco-title">' + esc(src.title || '') + '</div>' +
        '<div class="reco-note">' + (note || '适合结合刚才的问题进一步阅读。') + '</div>' +
        '<div class="reco-src">学校课程资料 · ' + esc(loc) +
          (src.heading ? ' · ' + esc(src.heading) : '') + '</div>' +
      '</div>' +
      '<button class="reco-open" type="button" data-aid="' + (src.asset_id || '') +
        '" data-page="' + (src.page || 1) + '">打开 ›</button>' +
    '</div>';
  }

  /* 回答依据汇总：只收集本轮真正被 [[c:编号]] 引用过的来源（去重），
     检索到但没用上的资料绝不出现在这里 —— 文档 1.2「不能把仅被推荐的材料标成已经使用的证据」。 */
  function citeSummary(raw, sources) {
    var map = {};
    (sources || []).forEach(function (s) { map[s.cid] = s; });
    var seen = {}, chips = [], m;
    var re = /\[\[c:(\d+)\]\]/g;
    while ((m = re.exec(String(raw || '')))) {
      var id = m[1];
      if (seen[id] || !map[id]) continue;   // 去重 + 丢弃编造编号
      seen[id] = 1;
      chips.push(citeChip(map, id));
    }
    if (!chips.length) return '';
    return '<div class="cite-sum"><div class="cite-sum-hd">回答依据 <span>· 点击核对原文</span></div>' +
      '<div class="cite-sum-row">' + chips.join('') + '</div></div>';
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function mdRender(src, sources) {
    var map = {};
    (sources && sources.length ? sources : lastSources).forEach(function (s) { map[s.cid] = s; });

    var s = esc(src);
    var blocks = [];
    // 回答引用 → 行内蓝色芯片（本次解释的依据）
    s = s.replace(/\[\[c:(\d+)\]\]/g, function (m, id) { return citeChip(map, id); });
    // 继续学习推荐 → 独立资源卡。块级元素不能塞进 <p>，先抠成占位符，最后回填
    s = s.replace(/\[\[r:(\d+)(?:[|｜]([^\]]*))?\]\]/g, function (m, id, note) {
      blocks.push(recoCard(map, id, note));
      return '\n\n⭐' + (blocks.length - 1) + '⭐\n\n';   // 独立成块，不与正文挤在同一段
    });
    // 代码块先抠出来占位，避免内部被段落化
    // 占位符必须与其他块级元素一致用 ⭐ 包裹，否则回填阶段匹配不到，代码块会退化成裸数字
    s = s.replace(/```[^\n]*\n?([\s\S]*?)```/g, function (m, code) {
      blocks.push('<pre><code>' + code.replace(/\n$/, '') + '</code></pre>');
      // 不加额外换行：原文里代码块已独立成行，额外换行会留下空行打断列表
      return '⭐' + (blocks.length - 1) + '⭐';
    });
    // 表格
    s = s.replace(/(?:^|\n)((?:\|[^\n]*\|(?:\n|$))+)/g, function (m, block) {
      var rows = block.trim().split('\n').map(function (r) {
        return r.replace(/^\||\|$/g, '').split('|').map(function (c) { return c.trim(); });
      });
      if (rows.length < 2) return m;
      var sep = rows[1].every(function (c) { return /^:?-{2,}:?$/.test(c); });
      if (!sep) return m;
      var html = '<table><thead><tr>' + rows[0].map(function (c) { return '<th>' + c + '</th>'; }).join('') + '</tr></thead><tbody>';
      for (var i = 2; i < rows.length; i++) {
        html += '<tr>' + rows[i].map(function (c) { return '<td>' + c + '</td>'; }).join('') + '</tr>';
      }
      blocks.push(html + '</tbody></table>');
      return '\n⭐' + (blocks.length - 1) + '⭐\n';
    });
    // 行内样式
    s = s.replace(/`([^`\n]+)`/g, '<code class="ic">$1</code>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    // 列表：逐行处理，允许列表项之间夹着块级占位符（代码块/表格/推荐卡）而不打断列表。
    // 原来的连续行正则遇到占位符会把一个列表拆成多个 <ol>，浏览器每段都从 1 重新编号。
    s = (function (src) {
      var lines = src.split('\n'), out = [], i = 0;
      var PH = /^⭐\d+⭐$/;
      function isNum(l) { return /^\d+\.\s/.test(l); }
      function isDash(l) { return /^-\s/.test(l); }
      while (i < lines.length) {
        var line = lines[i];
        if (isNum(line)) {
          var start = parseInt(line, 10), items = [];
          while (i < lines.length && (isNum(lines[i]) || PH.test(lines[i].trim()))) {
            var cur = lines[i].trim();
            items.push(PH.test(cur) ? cur : cur.replace(/^\d+\.\s*/, ''));
            i++;
          }
          out.push('<ol' + (start > 1 ? ' start="' + start + '"' : '') + '>' +
            items.map(function (x) { return '<li>' + x + '</li>'; }).join('') + '</ol>');
          continue;
        }
        if (isDash(line)) {
          var ditems = [];
          while (i < lines.length && (isDash(lines[i]) || PH.test(lines[i].trim()))) {
            var dcur = lines[i].trim();
            ditems.push(PH.test(dcur) ? dcur : dcur.replace(/^-\s*/, ''));
            i++;
          }
          out.push('<ul>' + ditems.map(function (x) { return '<li>' + x + '</li>'; }).join('') + '</ul>');
          continue;
        }
        out.push(line);
        i++;
      }
      return out.join('\n');
    })(s);
    // 段落
    s = s.split(/\n{2,}/).map(function (p) {
      p = p.trim();
      if (!p) return '';
      if (/^<(pre|table|ul|ol)/.test(p) || /^⭐\d+⭐$/.test(p)) return p;
      return '<p>' + p.replace(/\n/g, '<br>') + '</p>';
    }).join('');
    // 回填块级元素（只匹配完整占位符，避免误伤正文数字）
    s = s.replace(/⭐(\d+)⭐/g, function (m, i) { return blocks[+i]; });
    return '<div class="md">' + s + '</div>';
  }

  /* ================= 对话视图 ================= */
  function enterChatMode() {
    var main = $('#mainView');
    if (main.classList.contains('is-chat')) return;
    main.classList.add('is-chat');
    document.body.classList.add('chat-on');
    $('#chatList').hidden = false;
    if (chat && chat.messages.length) renderChat();   // 从首页返回后再发消息，需把已有内容补回来
    $('#newChatBtn').hidden = false;
    $('#backBtn').hidden = false;                     // 对话态才有上一级可回
    var foot = $('.home-foot');
    if (foot) foot.style.display = 'none';
    navPush('chat');                                   // 浏览历史 +1：返回键 = 回到首页
  }
  function exitChatMode() {
    var main = $('#mainView');
    main.classList.remove('is-chat');
    document.body.classList.remove('chat-on');
    $('#chatList').hidden = true;
    $('#chatList').innerHTML = '';
    $('#newChatBtn').hidden = true;
    $('#backBtn').hidden = true;
    var foot = $('.home-foot');
    if (foot) foot.style.display = '';
    navForget('chat');
    refreshBadges();                                   // 回到首页时刷新待办数字
  }
  function scrollBottom() {
    var list = $('#chatList');
    list.scrollTop = list.scrollHeight;
  }
  function msgEl(m) {
    var isUser = m.role === 'user';
    var el = document.createElement('div');
    el.className = 'msg ' + (isUser ? 'msg-user' : 'msg-ai');
    var time = new Date(m.ts || Date.now());
    var hh = ('0' + time.getHours()).slice(-2) + ':' + ('0' + time.getMinutes()).slice(-2);
    el.innerHTML =
      '<div class="msg-ava">' + (isUser
        ? '<span style="font-size:12px;font-weight:600">' + esc(String(user.name || '我').slice(0, 1)) + '</span>'
        : icon('bot')) + '</div>' +
      '<div class="msg-body">' +
        '<div class="msg-meta">' + (isUser ? esc(user.name) : esc(m.label || '知安 · 课程助教')) + ' · ' + hh + '</div>' +
        '<div class="bubble">' + (isUser ? esc(m.content)
          : m.type === 'plan' ? planCard(m.plan)
          : m.type === 'record' ? recordCard(m.rec)
          : m.type === 'eval' ? evalCard(m.ev)
          : mdRender(m.content, m.sources) + citeSummary(m.content, m.sources)) + '</div>' +
        (isUser || m.type === 'plan' || m.type === 'record' || m.type === 'eval'
          ? '' : askTeacherBtn(questionBefore(m))) +
      '</div>';
    return el;
  }

  /* 学生端的「转给老师答疑」：只把问题与当前场景交给任课老师，不改动对话 */
  function questionBefore(m) {
    if (!chat) return '';
    var idx = chat.messages.indexOf(m);
    for (var i = (idx < 0 ? chat.messages.length - 1 : idx - 1); i >= 0; i--) {
      if (chat.messages[i].role === 'user') return chat.messages[i].content;
    }
    return '';
  }
  function askTeacherBtn(q) {
    if (!q || !user || user.role !== 'student') return '';
    if (!(window.Backend && Backend.online)) return '';
    return '<button class="ask-t" type="button" data-askq="' + esc(q) + '" ' +
      'title="把这个问题连同当前对话一起转给任课老师">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
      'stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h11"/><path d="M11 7l5 5-5 5"/>' +
      '<path d="M16 5h3.5v14H16"/></svg>没解决？转给老师答疑</button>';
  }

  /* 学习记录卡：数字全部来自数据库查询，卡片只做展示，不做推断 */
  function recordCard(rec) {
    rec = rec || {};
    var KIND = { answer: '练习', review: '复习', edit: '备课', read: '阅读', experiment: '实验' };
    function fmt(ts) {
      if (!ts) return '';
      var d = new Date(ts * 1000);
      return ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) +
        ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    }
    var a = rec.attempts || {};
    var tasks = (rec.tasks || []).slice(0, 3);
    var wrongs = (rec.wrong || []).slice(0, 3);

    var stat = '<div class="rec-stat">' +
      '<div><b>' + (rec.tasks ? rec.tasks.length : 0) + '</b><span>任务</span></div>' +
      '<div><b>' + (a.total || 0) + '</b><span>作答</span></div>' +
      '<div><b>' + (a.right || 0) + '</b><span>本次正确</span></div>' +
      '<div><b>' + (a.wrong || 0) + '</b><span>答错</span></div>' +
      '</div>';

    var tl = tasks.length ? tasks.map(function (t) {
      return '<div class="rec-row"><span class="rec-kind">' + esc(KIND[t.kind] || t.kind) +
        '</span><span class="rec-t">' + esc(t.title) + '</span>' +
        '<span class="rec-time">' + fmt(t.updated_at) + '</span></div>';
    }).join('') : '<div class="rec-empty">还没有学习任务记录</div>';

    var wl = wrongs.length ? wrongs.map(function (w) {
      return '<div class="rec-row"><span class="rec-kind bad">易错</span>' +
        '<span class="rec-t">' + esc((w.stem || '').slice(0, 46)) + '</span>' +
        '<span class="rec-time">' + fmt(w.created_at) + '</span></div>';
    }).join('') : '<div class="rec-empty">最近没有答错的题</div>';

    var last = rec.lastReview
      ? '<div class="rec-last">上次复习：' + esc(rec.lastReview.title) +
        ' <em>' + fmt(rec.lastReview.updated_at) + '</em></div>' : '';

    return '<div class="rec">' +
      '<div class="rec-hd"><strong>学习记录</strong><span>来自真实任务与作答</span></div>' +
      stat + last +
      '<div class="rec-sec">最近任务</div>' + tl +
      '<div class="rec-sec">最近答错</div>' + wl +
      '<div class="rec-note">单次答对只记为「本次正确」，不等于已掌握</div>' +
      '</div>';
  }


  /* 学情评价卡：以「在何种条件下完成何种表现」为单位，不外推整章能力 */
  function evalCard(data) {
    data = data || {};
    var items = data.items || [];
    var LV = {
      '在变式中能够应用': 'a', '本次任务可独立完成': 'b',
      '提示下能够完成': 'c', '证据尚不足': 'd'
    };
    var rows = items.length ? items.slice(0, 6).map(function (it) {
      var kb = String(it.kp || '').split(';').pop();
      return '<div class="ev-row">' +
        '<div class="ev-top"><span class="ev-kp">' + esc(kb) + '</span>' +
        '<span class="ev-lv ' + (LV[it.level] || 'd') + '">' + esc(it.level) + '</span></div>' +
        '<div class="ev-basis">' + esc(it.basis) + '</div>' +
        (it.last ? '<div class="ev-last">最近一次：' + esc(it.last.stem) +
          '（' + esc(it.last.time) + (it.last.correct === 0 ? ' · 答错' : '') + '）</div>' : '') +
        '<button class="ev-go" type="button" data-kp="' + esc(kb) + '">再练这个知识点</button>' +
        '</div>';
    }).join('') : '<div class="rec-empty">还没有作答记录，先做一组练习再来看看</div>';

    return '<div class="ev">' +
      '<div class="rec-hd"><strong>学情评价</strong><span>依据：原始作答与提示记录</span></div>' +
      rows +
      '<div class="rec-note">' + esc(data.note || '') + '</div>' +
      '</div>';
  }


  function planCard(plan) {
    plan = plan || {};
    var rows = (plan.rows || []).map(function (r) {
      return '<div class="plan-row"><span>' + esc(r[0]) + '</span><b>' + esc(r[1]) + '</b></div>';
    }).join('');
    return '<div class="plan">' +
      '<div class="plan-hd"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="4" width="14" height="17" rx="2.5"/><path d="M9 4V3h6v1"/><path d="M9 10h6M9 14h4"/></svg>' +
        '<strong>' + esc(plan.title || '任务计划') + '</strong></div>' +
      '<div class="plan-rows">' + rows + '</div>' +
      '<div class="plan-acts">' +
        '<button class="plan-go" type="button" data-plan="' + esc(JSON.stringify(plan.data || {})) + '">' +
          esc(plan.action || '开始') + '</button>' +
        '<span class="plan-hint">' + esc(plan.hint || '确认后展开工作区，之后可随时回到对话') + '</span>' +
      '</div></div>';
  }
  function renderChat() {
    var list = $('#chatList');
    list.innerHTML = '';
    chat.messages.forEach(function (m) { list.appendChild(msgEl(m)); });
    scrollBottom();
  }
  function newChat() {
    if (streaming) stopStream();
    chat = null;
    exitChatMode();
    $('#input').value = '';
    autoGrow(); syncSend();
    $('#input').focus();
  }
  function resumeChat(id) {
    var list = loadChats();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) { chat = list[i]; break; }
    }
    if (!chat) { Z.toast('会话不存在或已被清理'); return; }
    closeDrawer();
    enterChatMode();
    renderChat();
  }

  function stopStream() {
    if (abortCtl) abortCtl.abort();
  }
  function setStreaming(on) {
    streaming = on;
    var btn = $('#sendBtn');
    btn.classList.toggle('stop', on);
    btn.disabled = on ? false : !$('#input').value.trim();
    btn.innerHTML = on
      ? '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V6"/><path d="M6 11.5 12 5.5l6 6"/></svg>';
  }

  /* 复习巩固：由前端控制推进到第几步，后端据此只给本步该给的内容 */
  var reviewState = null;   // { taskId, topic, stage }
  var reviewStarting = false;

  function sendMessage(shortcut) {
    if (reviewStarting) { Z.toast('复习任务正在启动，请稍候再提交回答'); return; }
    if (streaming) { stopStream(); return; }
    var text = $('#input').value.trim();
    if (!text) return;
    $('#input').value = '';
    autoGrow(); syncSend();

    // 学情评价：按知识点给出「在何种条件下完成何种表现」
    if (user.role === 'student' && window.Backend && Backend.online &&
        /(学情|掌握情况|掌握得|评价我|我的表现|学得怎么样|薄弱)/.test(text)) {
      Backend.get('/evaluation/me?user_id=' + (user.id || 0)).then(function (ev) {
        doSend(text, null, null, ev);
      }).catch(function () { doSend(text, null, null, null); });
      return;
    }

    // 学习记录：先查库，再把真实记录一并交给模型组织说明
    if (user.role === 'student' && window.Backend && Backend.online &&
        /(学习记录|学习进度|上次(复习|学)|我.{0,4}(哪些|哪几).{0,4}题|错题|没弄懂|没掌握)/.test(text)) {
      Backend.get('/records?user_id=' + (user.id || 0))
        .then(function (rec) { doSend(text, null, rec); })
        .catch(function () { doSend(text, null, null); });
      return;
    }

    // 复习进行中：这一句就是下一步的输入，推进到下一步
    var rv = null;
    if (reviewState && user.role === 'student') {
      if (reviewState.stage >= 4) {
        reviewState = null;                       // 四步走完，回到普通对话
        Z.toast('本轮复习完成，可以继续追问或再开一轮', 'ok');
      } else {
        reviewState.stage += 1;
        rv = { stage: reviewState.stage, topic: reviewState.topic };
        if (window.Backend && Backend.online) {
          Backend.post('/review/step', { task_id: reviewState.taskId, stage: rv.stage })
            .catch(function () {});
        }
      }
    }
    doSend(text, rv, null, null, shortcut || (rv ? 'home_review' : ''));
  }

  function startReview(data) {
    if (!(window.Backend && Backend.online)) { Z.toast('复习需要课程服务器支持'); return; }
    if (reviewStarting) return;
    var u = user || {};
    var topic = (data && data.topic) || '本课程核心知识点';
    var recallPrompt = '我想复习「' + topic + '」，先别给答案，让我自己回忆一下。';
    var recallQuestion = '先不看资料，用自己的话写下你对「' + topic + '」的理解。\n\n' +
      '可以先说核心概念，再补充一个用途、适用条件或容易混淆的地方；记得多少写多少，不确定的部分可以标出来。下一步我会依据你的回答补充与纠正。';

    // 先切入对话并显示第 1 步，再异步创建本地复习任务，避免首页按钮看起来无响应。
    reviewState = { taskId: '', topic: topic, stage: 1 };
    reviewStarting = true;
    appendLocalTurn(recallPrompt, recallQuestion, '知安 · 复习巩固 · 第 1 步');
    Backend.post('/review/start', { topic: topic, user_id: u.id || 0 })
      .then(function (res) {
        reviewState = { taskId: res.task_id, topic: res.topic || topic, stage: 1 };
        reviewStarting = false;
        if (res.last) Z.toast('上次复习过：' + res.last.title + '（本次新开一轮）', 'ok');
      })
      .catch(function (e) {
        reviewState = null;
        reviewStarting = false;
        appendLocalAssistant('这次没有成功创建复习任务，所以我还不能记录或继续推进这轮复习。请检查课程服务后再试。',
                             '知安 · 复习任务未启动');
        Z.toast('开启复习失败：' + (e.message || '未知错误'));
      });
  }

  function appendLocalAssistant(content, label) {
    if (!chat) return null;
    var m = { role: 'assistant', type: 'quick', label: label || '知安 · 快速提示',
              content: String(content || ''), ts: Date.now() };
    chat.messages.push(m);
    chat.updated = Date.now();
    $('#chatList').appendChild(msgEl(m));
    saveChat();
    refreshHistory();
    scrollBottom();
    return m;
  }

  function appendLocalTurn(userText, assistantText, label) {
    if (!chat) {
      chat = { id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
               title: userText.length > 24 ? userText.slice(0, 24) + '…' : userText,
               created: Date.now(), updated: Date.now(), messages: [] };
    }
    enterChatMode();
    var um = { role: 'user', content: userText, ts: Date.now() };
    chat.messages.push(um);
    $('#chatList').appendChild(msgEl(um));
    appendLocalAssistant(assistantText, label);
  }

  var HOME_KNOWLEDGE_PREVIEW = '先看核心区别（通用原理，后续会结合课程资料核对）。\n\n' +
    '- **普通密码散列**把输入映射为固定长度摘要，常用于完整性校验；它本身不使用密钥，也不能解密还原。\n' +
    '- **数字签名**通常由签名者用私钥生成、接收者用对应公钥验证。公钥归属已核实的前提下，验签可支持完整性与签名身份关联判断。\n\n' +
    '好记一点，哈希关注“数据摘要是否匹配”，签名还要验证“签名是否对应可信公钥”。数字签名本身不提供内容保密性。\n\n' +
    '**先想一想**：验签成功，能否证明消息内容没有被别人看到？';

  function doSend(text, review, records, ev, shortcut) {
    if (streaming) return;
    var input = $('#input');

    if (!chat) {
      chat = {
        id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        title: text.length > 24 ? text.slice(0, 24) + '…' : text,
        created: Date.now(), updated: Date.now(),
        messages: []
      };
    }
    enterChatMode();
    if (input.value) { input.value = ''; autoGrow(); syncSend(); }

    var um = { role: 'user', content: text, ts: Date.now() };
    chat.messages.push(um);
    $('#chatList').appendChild(msgEl(um));
    if (shortcut === 'home_knowledge') {
      appendLocalAssistant(HOME_KNOWLEDGE_PREVIEW, '知安 · 核心速览（通用原理）');
    }

    // 学情卡
    if (ev) {
      var em = { role: 'assistant', type: 'eval', content: '', ev: ev, ts: Date.now() };
      chat.messages.push(em);
      $('#chatList').appendChild(msgEl(em));
      saveChat();
      scrollBottom();
    }

    // 记录卡：数据来自服务端查询，插在用户提问之后、回答之前
    if (records) {
      var rm2 = { role: 'assistant', type: 'record', content: '', rec: records, ts: Date.now() };
      chat.messages.push(rm2);
      $('#chatList').appendChild(msgEl(rm2));
      saveChat();
      scrollBottom();
    }

    // 教师端：资料库管理（上传 / 删除 / 重建索引），直接展开工作区
    if (!review && !records && !ev && window.Backend && Backend.online && user.role === 'teacher' &&
        /(资料库|上传资料|管理资料|增删资料|课程资料|我的资料|补充资料)/.test(text)) {
      if (window.ZAWs) window.ZAWs.openAssetManage();
      return;
    }

    // 教师端：教学成果库（查看 / 复用），直接展开工作区
    if (!review && !records && !ev && window.Backend && Backend.online && user.role === 'teacher' &&
        /(成果库|我的成果|教学成果|成果复用|复用|已保存的|沉淀.{0,6}成果)/.test(text)) {
      if (window.ZAWs) window.ZAWs.openPortfolio();
      return;
    }

    // 教师端：备课意图 → 备课计划卡（学生端不出现）
    if (!review && !records && !ev && window.Backend && Backend.online && user.role === 'teacher' &&
        /(备课|备.{0,24}课|教学设计|教案|课程思政|教学稿)/.test(text)) {
      var lp = buildLessonPlan(text);
      var lm = { role: 'assistant', type: 'plan', content: '', plan: lp, ts: Date.now() };
      chat.messages.push(lm);
      $('#chatList').appendChild(msgEl(lm));
      saveChat();
      scrollBottom();
      return;
    }

    // 教师端：布置作业意图
    if (!review && !records && !ev && window.Backend && Backend.online && user.role === 'teacher' &&
        /(布置作业|发作业|作业发布|留作业|布置.{0,6}作业|作业)/.test(text)) {
      var ap = buildAssignPlan(text);
      var am2 = { role: 'assistant', type: 'plan', content: '', plan: ap, ts: Date.now() };
      chat.messages.push(am2);
      $('#chatList').appendChild(msgEl(am2));
      saveChat();
      scrollBottom();
      return;
    }

    // 教师端：命题意图 → 命题计划卡
    if (!review && !records && !ev && window.Backend && Backend.online && user.role === 'teacher' &&
        /(命题|出题|编题|编审|组卷|出.{0,24}题|单选题|多选题|判断题|简答题|情境分析题)/.test(text)) {
      var qp = buildQuestionPlan(text);
      var qm = { role: 'assistant', type: 'plan', content: '', plan: qp, ts: Date.now() };
      chat.messages.push(qm);
      $('#chatList').appendChild(msgEl(qm));
      saveChat();
      scrollBottom();
      return;
    }

    // 学生：查看老师布置的作业
    if (!review && !records && !ev && window.Backend && Backend.online && user.role === 'student' &&
        /(我的作业|查看.{0,3}作业|看看.{0,3}作业|老师.{0,6}作业|布置的作业|布置的练习|哪些作业)/.test(text)) {
      if (window.ZAWs) window.ZAWs.openMyAssignments();
      return;
    }

    // 练习意图：先给计划卡，用户确认才展开作答工作区（不直接推界面）
    // 只对学生开放 —— 学生端内容不在教师身份下出现
    if (!review && !records && !ev && window.Backend && Backend.online && user.role === 'student' &&
        /(练|做题|刷题|测一测|测验|几道|几题|出.{0,12}题|出\s*\d+\s*[道个])/.test(text)) {
      var plan = buildPracticePlan(text);
      var pm = { role: 'assistant', type: 'plan', content: '', plan: plan, ts: Date.now() };
      chat.messages.push(pm);
      $('#chatList').appendChild(msgEl(pm));
      saveChat();
      scrollBottom();
      return;
    }

    // 复习意图：先给复习计划卡（范围 / 方式 / 上次进度），确认后才开始分步复习
    if (!review && !records && !ev && window.Backend && Backend.online && user.role === 'student' &&
        /(复习|巩固|回顾|梳理.{0,6}知识|过一遍)/.test(text)) {
      var rplan = buildReviewPlan(text);
      var rm = { role: 'assistant', type: 'plan', content: '', plan: rplan, ts: Date.now() };
      chat.messages.push(rm);
      $('#chatList').appendChild(msgEl(rm));
      saveChat();
      scrollBottom();
      return;
    }

    // AI 占位消息（思考态）
    var am = { role: 'assistant', content: '', ts: Date.now() };
    var aiEl = document.createElement('div');
    aiEl.className = 'msg msg-ai streaming';
    aiEl.innerHTML =
      '<div class="msg-ava">' + icon('bot') + '</div>' +
      '<div class="msg-body"><div class="msg-meta">' +
        (review ? '知安 · 复习巩固 · 第 ' + review.stage + ' 步' : '知安 · 课程助教') + ' · 正在思考…</div>' +
      '<div class="bubble"><div class="md"></div></div></div>';
    $('#chatList').appendChild(aiEl);
    activeAgentMeta = aiEl.querySelector('.msg-meta');
    activeAgentName = '课程总管';
    scrollBottom();

    setStreaming(true);
    abortCtl = ('AbortController' in window) ? new AbortController() : null;
    var mdEl = aiEl.querySelector('.md');

    var apiMsgs = chat.messages.map(function (m) { return { role: m.role, content: m.content }; });
    window.LLMProvider.streamChat({ messages: apiMsgs, role: user.role, userId: user.id, chatId: chat.id,
        agent: 'manager', shortcut: shortcut || '', review: review, records: records, evalData: ev,
        signal: abortCtl && abortCtl.signal },
      function (delta) {
        am.content += delta;
        mdEl.innerHTML = mdRender(am.content, lastSources).replace(/^<div class="md">|<\/div>$/g, '');
        scrollBottom();
      }
    ).then(function (full) {
      am.content = full || am.content || '（已停止）';
      finish();
    }).catch(function (err) {
      am.content = am.content ? am.content + '\n\n（中断：' + err.message + '）' : '出错了：' + err.message;
      finish(true);
    });

    function finish(isErr) {
      am.sources = lastSources.slice();     // 引用来源随消息存下，重载后仍可点开
      aiEl.classList.remove('streaming');
      var meta = aiEl.querySelector('.msg-meta');
      if (meta) meta.textContent = review
        ? '知安 · 复习巩固 · 第 ' + review.stage + ' 步' : '知安 · ' + activeAgentName;
      if (activeAgentMeta === meta) activeAgentMeta = null;
      // 流式过程中只刷新正文；结束后补上「回答依据」汇总（只列真正被引用过的）
      var bubble = aiEl.querySelector('.bubble');
      if (bubble) {
        bubble.innerHTML = mdRender(am.content, am.sources) + citeSummary(am.content, am.sources);
        scrollBottom();
      }
      // 回答末尾给一个「转给老师答疑」的出口（学生端、非报错、非分步复习）
      var body = aiEl.querySelector('.msg-body');
      if (!isErr && !review && body && user.role === 'student') {
        var q0 = '';
        for (var qi = chat.messages.length - 1; qi >= 0; qi--) {
          if (chat.messages[qi].role === 'user') { q0 = chat.messages[qi].content; break; }
        }
        if (q0) body.insertAdjacentHTML('beforeend', askTeacherBtn(q0));
        scrollBottom();
      }
      chat.messages.push(am);
      chat.updated = Date.now();
      saveChat();
      refreshHistory();
      setStreaming(false);
      syncSend();
      abortCtl = null;
    }
  }

  /* ---------------- 渲染（每次进入都重跑） ---------------- */
  function render(u) {
    user = u;
    user.klass = u.klass || null;
    var role = user.role === 'teacher' ? 'teacher' : 'student';
    var ui = ROLE_UI[role];
    var surname = String(user.name || '').slice(0, 1) || '同';

    $('.role-tag').textContent = ui.tag;
    $('#hello').textContent = ui.hello.replace('{surname}', surname);
    $('#helloSub').textContent = ui.sub;
    $('#input').placeholder = ui.placeholder;
    $('#tipText').textContent = ui.tip;
    $('#footText').textContent = ui.foot;
    $('#userInitial').textContent = surname;
    $('#umName').textContent = user.name;
    $('#umRole').textContent = (role === 'teacher' ? '教师' : '学生') + ' · 网络空间安全技术';
    syncClassLabel();
    var umAdmin = $('#umAdmin');
    if (umAdmin) umAdmin.hidden = !(role === 'teacher' && user.is_admin);
    // 上传入口只对教师开放（学生只能读课程资料）
    var up = $('#asUpload'), mg = $('#asManage');
    if (up) up.hidden = role !== 'teacher';
    if (mg) mg.hidden = role !== 'teacher';

    var cardsEl = $('#cards');
    cardsEl.dataset.n = String(ui.cards.length);
    cardsEl.innerHTML = ui.cards.map(function (c) {
      return '<button class="qcard" type="button" data-title="' + esc(c.title) + '" data-ask="' + (c.ask ? esc(c.ask) : '') +
        '" data-shortcut="' + esc(c.shortcut || '') + '" data-topic="' + esc(c.topic || '') +
        '" data-go="' + esc(c.go || '') + '">' +
        '<span class="qcard-ico">' + icon(c.icon) + '</span>' +
        '<span class="qcard-txt"><strong>' + c.title + '</strong><em>' + c.desc + '</em></span>' +
        '<svg class="qcard-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
          'stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13"/><path d="M12.5 6l6 6-6 6"/></svg>' +
        '</button>';
    }).join('');

    $('#chips').innerHTML = ui.chips.map(function (c, i) {
      return '<button class="chip" type="button" data-go="' + (c.go || '') + '" data-ci="' + i + '">' +
        icon(c.icon) + '<span>' + c.text.replace('{n}', '…') + '</span>' +
        '<svg class="chip-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
          'stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13"/><path d="M12.5 6l6 6-6 6"/></svg>' +
        '</button>';
    }).join('');
    refreshBadges();

    // 会话与历史随身份重建
    chat = null;
    exitChatMode();
    $('#newChatBtn').hidden = true;
    refreshHistory();
    $('#drSearch').value = '';
    keyword = '';
    $('#drClear').hidden = true;

    var input = $('#input');
    input.value = '';
    autoGrow();
    syncSend();
  }

  /* ---------------- 班级归属（学生登录后补选） ---------------- */
  function syncClassLabel() {
    var umClass = $('#umClass');
    if (!umClass || !user) return;
    var isTeacher = user.role === 'teacher';
    var cn = '';
    if (isTeacher) {
      cn = (user.classes && user.classes.length)
        ? '任教 · ' + user.classes.map(function (c) { return c.name; }).join('、') : '';
    } else if (user.klass) {
      cn = '班级 · ' + user.klass.name +
        (user.klass.teacher_name ? '（' + user.klass.teacher_name + '老师）' : '');
    }
    umClass.textContent = cn;
    umClass.hidden = !cn;
  }


  // 学生必须有班级：作业、学情、班级答疑都按班级走，所以登录后缺班级就先补这一步
  function maybeClassGate() {
    if (!user) return;
    if (!(window.Backend && Backend.online)) return;
    // 老会话里没有班级信息：先问服务端，别把已有班级的人再拦一次
    if (user.role === 'teacher') {
      if (!user.classes) {
        Backend.get('/class/mine?user_id=' + (user.id || 0)).then(function (res) {
          user.classes = res.classes || [];
          syncClassLabel();
          if (window.AuthStore) AuthStore.setSession({ id: user.id, name: user.name, role: user.role, classes: user.classes });
        }).catch(function () {});
      }
      return;
    }
    if (user.klass) return;
    Backend.get('/class/mine?user_id=' + (user.id || 0)).then(function (res) {
      if (res.class) {
        user.klass = res.class;
        if (window.AuthStore && AuthStore.updateClass) AuthStore.updateClass(res.class);
        syncClassLabel();
        return;
      }
      showClassGate();
    }).catch(showClassGate);
  }

  function showClassGate() {
    var gate = $('#classGate');
    if (!gate) return;
    gate.hidden = false;
    document.body.style.overflow = 'hidden';
    $('#clMsg').hidden = true;
    $('#clTeacher').value = '';
    $('#clClass').innerHTML = '<option value="">先填写老师姓名</option>';
    setTimeout(function () { $('#clTeacher').focus(); }, 80);
  }

  function clSearch() {
    var kw = $('#clTeacher').value.trim();
    var sel = $('#clClass');
    if (!kw) { sel.innerHTML = '<option value="">先填写老师姓名</option>'; return; }
    sel.innerHTML = '<option value="">查询中…</option>';
    Backend.get('/class/search?teacher=' + encodeURIComponent(kw)).then(function (res) {
      var list = res.items || [];
      sel.innerHTML = list.length
        ? list.map(function (c) {
            return '<option value="' + c.id + '">' + esc(c.name) +
              (c.teacher_name ? ' · ' + esc(c.teacher_name) + '老师' : '') + '</option>';
          }).join('')
        : '<option value="">没有找到班级</option>';
      var hint = $('#clHint');
      if (hint && !list.length) hint.textContent = res.note || '没有找到这位老师名下的班级';
    }).catch(function () {
      sel.innerHTML = '<option value="">查询失败，请重试</option>';
    });
  }

  function joinClass() {
    var cid = $('#clClass').value;
    if (!cid) { Z.toast('请先填写老师姓名并选择班级', 'err'); return; }
    var btn = $('#clGo');
    btn.disabled = true;
    btn.textContent = '正在加入…';
    Backend.post('/class/join', { user_id: (user && user.id) || 0, class_id: Number(cid) })
      .then(function (res) {
        user.klass = res.class;
        if (window.AuthStore && AuthStore.updateClass) AuthStore.updateClass(res.class);
        $('#classGate').hidden = true;
        document.body.style.overflow = '';
        render(user);
        syncClassLabel();
        Z.toast('已加入「' + res.class.name + '」', 'ok');
        btn.disabled = false;
        btn.textContent = '加入班级，进入课程';
      })
      .catch(function (e) {
        btn.disabled = false;
        btn.textContent = '加入班级，进入课程';
        var msg = $('#clMsg');
        msg.hidden = false;
        msg.textContent = '加入失败：' + (e.message || '未知错误');
      });
  }

  /* ---------------- 待办计数与页面跳转 ---------------- */
  // 首页底部小按钮的数字不写死：统一从后端取真实待办，没有待办时给中性文案
  function refreshBadges() {
    if (!user) return;
    var role = user.role === 'teacher' ? 'teacher' : 'student';
    // 离线演示：没有服务端待办可查，用中性文案，别显示成「… 份」
    if (!(window.Backend && Backend.online)) {
      ROLE_UI[role].chips.forEach(function (c, i) {
        var span = $('#chips .chip[data-ci="' + i + '"] span');
        if (span) span.textContent = c.zero;
      });
      return;
    }
    Backend.get('/dashboard?user_id=' + (user.id || 0) + '&role=' + role).then(function (d) {
      var ui = ROLE_UI[role];
      var nums = role === 'teacher'
        ? [d.pending_review, d.pending_asks]
        : [d.todo_assignments, d.replied_asks];
      ui.chips.forEach(function (c, i) {
        var n = nums[i] || 0;
        var span = $('#chips .chip[data-ci="' + i + '"] span');
        if (span) span.textContent = n > 0 ? c.text.replace('{n}', n) : c.zero;
      });
    }).catch(function () { /* 离线时保留占位文案，不打断首页 */ });
  }

  function goWorkspace(go) {
    if (!go) return;
    if (!(window.ZAWs)) { Z.toast('该页面暂不可用'); return; }
    if (!(window.Backend && Backend.online)) {
      Z.toast('这个页面需要课程服务器：先启动后端再打开');
      return;
    }
    if (go === 'mine') window.ZAWs.openMyAssignments();
    else if (go === 'asks') window.ZAWs.openMyAsks();
    else if (go === 'grading') window.ZAWs.openGrading();
    else if (go === 'inbox') window.ZAWs.openAskInbox();
    else if (go === 'analytics') window.ZAWs.openAnalytics();
  }

  /* ---------------- 历史记录：真实会话优先，无会话时展示示例 ---------------- */
  function dayOf(ts) {
    var d = new Date(ts); d.setHours(0, 0, 0, 0);
    var n = new Date(); n.setHours(0, 0, 0, 0);
    return Math.round((n - d) / 86400000);
  }
  function refreshHistory() {
    var role = user.role === 'teacher' ? 'teacher' : 'student';
    var real = loadChats().map(function (c) {
      var lastAi = '';
      for (var i = c.messages.length - 1; i >= 0; i--) {
        if (c.messages[i].role === 'assistant') { lastAi = c.messages[i].content; break; }
      }
      var t = new Date(c.updated || c.created);
      return {
        cid: c.id,
        day: dayOf(c.updated || c.created),
        time: ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2),
        title: c.title,
        cat: '课程助教',
        state: '已完成',
        snip: (lastAi || c.messages[0].content).replace(/[#*`|>\-\n]/g, ' ').slice(0, 60),
        real: true
      };
    });
    items = real.length ? real
      : (HISTORY[role] || []).map(function (it) { it.demo = true; return it; });
    activeCat = '全部';
    buildFilters();
    renderList();
  }

  function buildFilters() {
    var cats = ['全部'];
    items.forEach(function (it) { if (cats.indexOf(it.cat) < 0) cats.push(it.cat); });
    cats = ['全部'].concat(cats.slice(1).sort(function (a, b) {
      return CAT_ORDER.indexOf(a) - CAT_ORDER.indexOf(b);
    }));
    $('#drFilters').innerHTML = cats.map(function (c) {
      return '<button class="fchip' + (c === '全部' ? ' is-active' : '') + '" type="button" data-cat="' + c + '">' + c + '</button>';
    }).join('');
  }

  function hl(text, q) {
    var safe = esc(text);
    if (!q) return safe;
    var lower = safe.toLowerCase(), ql = q.toLowerCase();
    var out = '', i = 0;
    while (true) {
      var p = lower.indexOf(ql, i);
      if (p < 0) { out += safe.slice(i); break; }
      out += safe.slice(i, p) + '<mark>' + safe.slice(p, p + ql.length) + '</mark>';
      i = p + ql.length;
    }
    return out;
  }
  function groupLabel(day) {
    if (day === 0) return '今天';
    if (day === 1) return '昨天';
    if (day <= 6) return day + ' 天前';
    if (day <= 13) return '上周';
    return '更早';
  }
  function currentList() {
    var q = keyword.trim().toLowerCase();
    return items.filter(function (it) {
      if (activeCat !== '全部' && it.cat !== activeCat) return false;
      if (!q) return true;
      return (it.title + ' ' + it.snip + ' ' + it.cat + ' ' + (it.who || '')).toLowerCase().indexOf(q) > -1;
    });
  }
  function renderList() {
    var listEl = $('#drList');
    var subEl = $('#drSub');
    var list = currentList();
    var q = keyword.trim();
    var hasReal = items.some(function (it) { return it.real; });

    if (!list.length) {
      listEl.innerHTML = '<div class="dr-empty"><strong>没有找到匹配的记录</strong>' +
        (q ? '换个关键词试试，或清空搜索查看全部' : '该分类下暂无记录') + '</div>';
      subEl.textContent = '共 ' + items.length + ' 条 · 找到 0 条';
      return;
    }

    var html = '', lastGroup = null;
    list.forEach(function (it) {
      var g = groupLabel(it.day);
      if (g !== lastGroup) {
        html += '<div class="hgroup">' + g + '</div>';
        lastGroup = g;
      }
      var stateCls = it.state === '已完成' ? '' : ' running';
      var picked = !!(it.cid && drSel[it.cid]);
      html += '<button class="hitem' + (drEdit ? ' editing' : '') + (picked ? ' picked' : '') +
        (it.cid ? '' : ' no-sel') + '" type="button" data-title="' + esc(it.title) + '"' +
        (it.cid ? ' data-cid="' + it.cid + '"' : '') + '>' +
        (drEdit ? '<span class="hcheck">' + (it.cid
          ? '<input type="checkbox" tabindex="-1"' + (picked ? ' checked' : '') + ' />'
          : '<em>示例</em>') + '</span>' : '') +
        '<div class="hitem-top">' +
          '<span class="hitem-title">' + hl(it.title, q) + '</span>' +
          '<span class="hitem-time">' + esc(it.time) + '</span>' +
        '</div>' +
        '<p class="hitem-snip">' + hl(it.snip, q) + '</p>' +
        '<div class="hitem-meta">' +
          '<span class="htag">' + esc(it.cat) + '</span>' +
          '<span class="htag state' + stateCls + '">' + esc(it.state) + '</span>' +
          (it.demo ? '<span class="htag">示例</span>' : '') +
          (it.who && it.who !== '我' ? '<span class="hwho">· 来自 ' + esc(it.who) + '</span>' : '') +
        '</div>' +
      '</button>';
    });
    listEl.innerHTML = html;

    subEl.textContent = (q
      ? '共 ' + items.length + ' 条 · 找到 ' + list.length + ' 条'
      : '共 ' + items.length + ' 条 · 按时间倒序') + (hasReal ? '' : '（示例）');
  }

  /* ---------------- 聊天记录：批量删除 ---------------- */
  function drSelected() {
    return Object.keys(drSel).filter(function (k) { return drSel[k]; });
  }
  function drSyncBulk() {
    var n = drSelected().length;
    var bulk = $('#drBulk');
    if (bulk) bulk.hidden = !drEdit;
    var info = $('#drSelInfo');
    if (info) info.textContent = '已选 ' + n + ' 条';
    var del = $('#drDel');
    if (del) {
      del.disabled = !n;
      del.textContent = n ? '删除 ' + n + ' 条' : '删除';
      del.classList.remove('sure');
      del.removeAttribute('data-sure');
    }
    var all = $('#drAll');
    if (all) {
      var real = items.filter(function (it) { return it.cid; });
      var picked = real.filter(function (it) { return drSel[it.cid]; }).length;
      all.checked = real.length > 0 && picked === real.length;
      all.indeterminate = picked > 0 && picked < real.length;
    }
    var edit = $('#drEdit');
    if (edit) edit.textContent = drEdit ? '完成' : '管理';
  }
  function drToggleEdit(on) {
    drEdit = (on === undefined) ? !drEdit : !!on;
    if (!drEdit) drSel = {};
    refreshHistory();
    drSyncBulk();
    if (drEdit) Z.toast('勾选要删除的记录，可全选', 'ok');
  }
  function drToggleItem(cid) {
    if (!cid) return;
    drSel[cid] = !drSel[cid];
    refreshHistory();
    drSyncBulk();
  }
  function drDeleteSelected() {
    var ids = drSelected();
    if (!ids.length) return;
    var btn = $('#drDel');
    if (btn && btn.getAttribute('data-sure') !== '1') {   // 两步确认，避免误删
      btn.setAttribute('data-sure', '1');
      btn.classList.add('sure');
      btn.textContent = '再点一次确认删除';
      return;
    }
    var all = storeRead();
    var list = all[userKey()] || [];
    all[userKey()] = list.filter(function (c) { return ids.indexOf(c.id) < 0; });
    storeWrite(all);
    if (chat && ids.indexOf(chat.id) >= 0) { chat = null; exitChatMode(); }
    drSel = {};
    refreshHistory();
    drSyncBulk();
    Z.toast('已删除 ' + ids.length + ' 条记录', 'ok');
  }

  /* ---------------- 输入框 ---------------- */
  function autoGrow() {
    var input = $('#input');
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 190) + 'px';
  }
  function syncSend() {
    if (streaming) return;
    $('#sendBtn').disabled = !$('#input').value.trim();
  }

  /* ---------------- 用户菜单 ---------------- */
  function closeMenu() {
    $('#userMenu').hidden = true;
    $('#userBtn').setAttribute('aria-expanded', 'false');
  }

  /* ---------------- 历史抽屉 ---------------- */
  function openDrawer(focusSearch) {
    if (!$('#loginView').hidden) return;
    var drawer = $('#historyDrawer');
    if (!drawer.classList.contains('is-open')) {
      drawer.classList.add('is-open');
      drawer.setAttribute('aria-hidden', 'false');
      document.body.style.overflow = 'hidden';
      refreshHistory();
      navPush('history');                             // 返回键 = 关闭抽屉
    }
    if (focusSearch) $('#drSearch').focus();
  }
  function closeDrawer() {
    var drawer = $('#historyDrawer');
    drawer.classList.remove('is-open');
    drawer.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    navForget('history');
    if (drEdit) { drEdit = false; drSel = {}; drSyncBulk(); }   // 关掉就退出批量模式
  }

  /* ---------------- 模型切换器 ---------------- */
  function initModelSwitch() {
    var box = $('#modelSwitch'), sel = $('#modelSelect');
    if (!box || !sel || !window.LLMProvider || !window.LLMProvider.loadModels) return;
    if (!(window.Backend && Backend.online)) { box.hidden = true; return; }
    window.LLMProvider.loadModels().then(function (models) {
      if (!models || !models.length) { box.hidden = true; return; }
      sel.innerHTML = models.map(function (m) {
        return '<option value="' + m.id + '"' + (m.configured ? '' : ' disabled') + '>' +
          esc(m.label || m.id) + '</option>';
      }).join('');
      var cur = window.LLMProvider.provider;
      var valid = models.some(function (m) { return m.id === cur && m.configured; });
      if (!valid) cur = (models[0] && models[0].id) || 'zhipu';
      sel.value = cur;
      window.LLMProvider.setProvider(cur);
      box.hidden = false;
    }).catch(function () { box.hidden = true; });
  }

  /* ---------------- 事件（只绑一次） ---------------- */
  function bind() {
    if (bound) return;
    bound = true;

    var modelSel = $('#modelSelect');
    if (modelSel) modelSel.addEventListener('change', function () {
      window.LLMProvider.setProvider(modelSel.value);
      if (window.Z && Z.toast) Z.toast('已切换模型：' + modelSel.options[modelSel.selectedIndex].text);
    });

    window.addEventListener('popstate', navBack);      // 浏览器返回键 → 站内回上一级

    // 快捷卡片：有 go 的直接进对应工作区，有 ask 的直接发问，其余提示
    $('#cards').addEventListener('click', function (e) {
      var btn = e.target.closest('.qcard');
      if (!btn) return;
      if (btn.dataset.go) { goWorkspace(btn.dataset.go); return; }
      if (btn.dataset.shortcut === 'home_review') {
        startReview({ topic: btn.dataset.topic || '' });
        return;
      }
      if (btn.dataset.ask) {
        $('#input').value = btn.dataset.ask;
        autoGrow(); syncSend();
        sendMessage(btn.dataset.shortcut || '');
      } else {
        Z.toast('「' + btn.dataset.title + '」· 对应工作区将在下一阶段展开', 'ok');
      }
    });
    // 底部待办：各自接到对应页面（数字由 /api/dashboard 实时回填）
    $('#chips').addEventListener('click', function (e) {
      var btn = e.target.closest('.chip');
      if (!btn) return;
      goWorkspace(btn.dataset.go);
    });

    // 选班遮罩
    var clT = $('#clTeacher');
    if (clT) {
      clT.addEventListener('input', function () {
        clearTimeout(clTimer);
        clTimer = setTimeout(clSearch, 350);
      });
      $('#clGo').addEventListener('click', joinClass);
      $('#clOut').addEventListener('click', function () {
        if (window.AuthStore) AuthStore.signOut();
        location.reload();
      });
    }

    var input = $('#input');
    input.addEventListener('input', function () { autoGrow(); syncSend(); });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendMessage();
      }
    });
    $('#sendBtn').addEventListener('click', sendMessage);

    // 计划卡「开始练习」→ 展开作答工作区
    $('#chatList').addEventListener('click', function (e) {
      // 「没解决？转给老师答疑」→ 登记一个问题给任课老师
      var askBtn = e.target.closest('.ask-t');
      if (askBtn) {
        if (!(window.Backend && Backend.online)) { Z.toast('需要课程服务器才能转给老师'); return; }
        var q = askBtn.getAttribute('data-askq') || '';
        var bb = askBtn.closest('.msg-body');
        var bubble0 = bb ? bb.querySelector('.bubble') : null;
        askBtn.disabled = true;
        Backend.post('/ask/create', {
          user_id: (user && user.id) || 0, question: q,
          context: bubble0 ? bubble0.innerText.slice(0, 300) : ''
        }).then(function () {
          askBtn.classList.add('ask-done');
          askBtn.textContent = '已转给老师 · 在「我的提问」查看';
          Z.toast('已转给老师，回复后会提醒你', 'ok');
          refreshBadges();
        }).catch(function (err) {
          askBtn.disabled = false;
          Z.toast('提交失败：' + (err.message || '未知错误'));
        });
        return;
      }
      // 引用芯片 → 打开阅读工作区并定位到对应页
      var cite = e.target.closest('.cite');
      if (cite && window.ZAWs) {
        window.ZAWs.openReader(parseInt(cite.getAttribute('data-aid'), 10),
                               parseInt(cite.getAttribute('data-page'), 10));
        return;
      }
      // 继续学习推荐卡「打开」→ 同样进阅读工作区并定位到该页
      var reco = e.target.closest('.reco-open');
      if (reco && window.ZAWs) {
        window.ZAWs.openReader(parseInt(reco.getAttribute('data-aid'), 10),
                               parseInt(reco.getAttribute('data-page'), 10));
        return;
      }
      var evBtn = e.target.closest('.ev-go');
      if (evBtn && window.ZAWs) {
        window.ZAWs.openPractice({ count: 3, kw: evBtn.getAttribute('data-kp') || '' });
        return;
      }
      var btn = e.target.closest('.plan-go');
      if (!btn) return;
      var data = {};
      try { data = JSON.parse(btn.getAttribute('data-plan') || '{}'); } catch (err) {}
      if (data.mode === 'review') { startReview(data); return; }
      if (data.mode === 'lesson' && window.ZAWs) { window.ZAWs.openLesson(data); return; }
      if (data.mode === 'question' && window.ZAWs) { window.ZAWs.openQuestionBank(data); return; }
      if (data.mode === 'assign' && window.ZAWs) { window.ZAWs.openAssignmentBoard(data); return; }
      if (window.ZAWs) window.ZAWs.openPractice(data);
    });
    $('#backBtn').addEventListener('click', function () {
      // 走浏览器回退，让 popstate 统一处理，保证历史记录与视图同步
      if (navStack.length) history.back();
      else exitChatMode();
    });
    $('#newChatBtn').addEventListener('click', function () {
      newChat();
      Z.toast('已开始新对话', 'ok');
    });

    var userBtn = $('#userBtn'), userMenu = $('#userMenu');
    userBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var willOpen = userMenu.hidden;
      userMenu.hidden = !willOpen;
      userBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });
    document.addEventListener('click', function (e) {
      if (!userMenu.hidden && !e.target.closest('#userWrap')) closeMenu();
    });
    userMenu.addEventListener('click', function (e) {
      var item = e.target.closest('.um-item');
      if (!item) return;
      var act = item.dataset.act;
      closeMenu();

      if (act === 'history') openDrawer(true);
      if (act === 'admin') {
        if (window.ZAWs) window.ZAWs.openTeacherApproval();
        return;
      }
      if (act === 'switch') {
        if (window.AuthStore) AuthStore.signOut();
        ZAGate.showLogin({ toast: { text: '已退出，请用另一身份重新登录（演示）' } });
      }
      if (act === 'logout') {
        if (window.AuthStore) AuthStore.signOut();
        ZAGate.showLogin({ toast: { text: '已退出登录' } });
      }
    });

    $('#drFilters').addEventListener('click', function (e) {
      var chip = e.target.closest('.fchip');
      if (!chip) return;
      activeCat = chip.dataset.cat;
      $$('.fchip', $('#drFilters')).forEach(function (b) {
        b.classList.toggle('is-active', b.dataset.cat === activeCat);
      });
      renderList();
    });

    $('#drSearch').addEventListener('input', function () {
      keyword = this.value;
      $('#drClear').hidden = !this.value;
      renderList();
    });
    $('#drClear').addEventListener('click', function () {
      $('#drSearch').value = '';
      keyword = '';
      $('#drClear').hidden = true;
      renderList();
      $('#drSearch').focus();
    });

    // 真实会话点击 → 回到该会话继续；编辑态下改为勾选；示例条目只提示
    $('#drList').addEventListener('click', function (e) {
      var item = e.target.closest('.hitem');
      if (!item) return;
      if (drEdit) {
        if (!item.dataset.cid) { Z.toast('示例记录不能删除'); return; }
        drToggleItem(item.dataset.cid);
        return;
      }
      if (item.dataset.cid) { resumeChat(item.dataset.cid); return; }
      Z.toast('「' + item.dataset.title + '」为示例记录，接入任务系统后可打开', 'ok');
    });

    // 聊天记录批量管理
    var editBtn = $('#drEdit');
    if (editBtn) editBtn.addEventListener('click', function () { drToggleEdit(); });
    var allBox = $('#drAll');
    if (allBox) allBox.addEventListener('change', function () {
      drSel = {};
      if (allBox.checked) {
        items.forEach(function (it) { if (it.cid) drSel[it.cid] = true; });
      }
      refreshHistory();
      drSyncBulk();
    });
    var delBtn = $('#drDel');
    if (delBtn) delBtn.addEventListener('click', drDeleteSelected);

    $('#historyBtn').addEventListener('click', function () { openDrawer(true); });
    $$('[data-close-drawer]').forEach(function (b) { b.addEventListener('click', closeDrawer); });

    // 资料抽屉里点「打开」→ 进阅读工作区（而不是跳到新标签）
    $('#asList').addEventListener('click', function (e) {
      var b = e.target.closest('.as-act[data-aid]');
      if (!b) return;
      closeAssets();
      if (window.ZAWs) window.ZAWs.openReader(parseInt(b.getAttribute('data-aid'), 10), 1);
    });

    /* ---- 课程资料抽屉（仅后端在线时可用） ---- */
    $('#assetsBtn').addEventListener('click', openAssets);
    $$('[data-close-assets]').forEach(function (b) { b.addEventListener('click', closeAssets); });

    // 教师：直接在资料抽屉里上传（标题先用文件名，之后可在资料库管理里补章节）
    var upBtn = $('#asUpload');
    if (upBtn) upBtn.addEventListener('click', uploadFromLibrary);
    var mgBtn = $('#asManage');
    if (mgBtn) mgBtn.addEventListener('click', function () {
      closeAssets();
      if (window.ZAWs) window.ZAWs.openAssetManage();
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { closeDrawer(); closeAssets(); closeMenu(); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openDrawer(true);
      }
    });
  }

  /* ---------------- 课程资料 ---------------- */
  var assetsLoaded = false;

  function fmtSize(bytes) {
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
  }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function openAssets() {
    $('#assetsDrawer').classList.add('is-open');
    $('#assetsDrawer').setAttribute('aria-hidden', 'false');
    if (!assetsLoaded) loadAssets();
    navPush('assets');                                // 返回键 = 关闭资料抽屉
  }
  function closeAssets() {
    $('#assetsDrawer').classList.remove('is-open');
    $('#assetsDrawer').setAttribute('aria-hidden', 'true');
    navForget('assets');
  }

  // 教师上传：选文件 → 直接建索引 → 刷新抽屉列表（标题取文件名，章节可在管理页补）
  function uploadFromLibrary() {
    if (!(window.Backend && Backend.online)) {
      Z.toast('需要课程服务器才能上传资料');
      return;
    }
    var inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.pdf,.pptx,.ppt,.txt,.md';
    inp.onchange = function () {
      var f = inp.files && inp.files[0];
      if (!f) return;
      if (f.size > 20 * 1024 * 1024) { Z.toast('单份资料不能超过 20MB'); return; }
      var btn = $('#asUpload');
      var label = btn ? btn.querySelector('span') : null;
      if (btn) btn.disabled = true;
      if (label) label.textContent = '上传并建索引…';
      var fd = new FormData();
      fd.append('file', f);
      fd.append('teacher_id', (user && user.id) || 0);
      fd.append('title', '');
      fd.append('chapter', '');
      fd.append('summary', '');
      fetch('/api/asset/upload', { method: 'POST', body: fd })
        .then(function (r) { return r.json().then(function (d) { return { r: r, d: d }; }); })
        .then(function (x) {
          if (!x.r.ok || x.d.ok === false) throw new Error(x.d.error || x.d.message || '上传失败');
          if (btn) btn.disabled = false;
          if (label) label.textContent = '上传资料';
          Z.toast('已上传「' + x.d.title + '」· 建 ' + (x.d.pages || 0) + ' 片索引', 'ok');
          if (x.d.index_status && x.d.index_status !== 'ok') {
            Z.toast('索引状态：' + x.d.index_status + '，可到「资料库管理」重建');
          }
          assetsLoaded = false;
          loadAssets();
        })
        .catch(function (e) {
          if (btn) btn.disabled = false;
          if (label) label.textContent = '上传资料';
          Z.toast('上传失败：' + (e.message || '未知错误'));
        });
    };
    inp.click();
  }

  /* 课程书籍与实验指导：与教师端「课程资料与索引」页顶部同一份清单。
     从 /api/assets 的章节结构里展平，按教材/实验指导书/拓展资料归类，
     整本 PDF/PPTX 在前、单篇 docx 在后。点「阅读」复用 .as-act[data-aid]，
     与资料条目走同一个 ZAWs.openReader，两端书单与阅读入口保持一致。 */
  function asBooksHtml(chapters) {
    var BOOK_CH = ['教材', '实验指导书', '拓展资料'];
    var flat = [];
    (chapters || []).forEach(function (ch) {
      (ch.items || []).forEach(function (it) {
        flat.push({ id: it.id, title: it.title, kind: it.kind,
                    chapter: ch.chapter, page_count: it.page_count, size: it.size });
      });
    });
    function isWhole(it) { return /^(pdf|pptx?)$/i.test(it.kind || ''); }
    var books = flat.filter(function (it) { return BOOK_CH.indexOf(it.chapter) > -1; });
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
      return '<div class="as-bk-card' + (whole ? '' : ' sheet') + '">' +
        '<div class="as-bk-hd"><span class="as-bk-tag">' + esc(sub) + '</span>' +
          '<span class="as-bk-kind">' + esc((it.kind || '').toUpperCase()) + '</span></div>' +
        '<div class="as-bk-title">' + esc(it.title) + '</div>' +
        '<div class="as-bk-meta">' + (it.page_count || 0) + ' 页 · ' + fmtSize(it.size) + '</div>' +
        '<button class="as-act" type="button" data-aid="' + it.id + '">阅读</button>' +
      '</div>';
    }).join('');
    return '<div class="as-books">' +
      '<div class="as-books-hd">课程书籍与实验指导 <span>· ' + books.length +
        ' 份 · 整本 ' + wholeCount + ' / 单篇 ' + (books.length - wholeCount) + '</span></div>' +
      '<div class="as-books-grid">' + cards + '</div></div>';
  }

  async function loadAssets() {
    var list = $('#asList');
    try {
      var data = await Backend.get('/assets');
      assetsLoaded = true;
      $('#asSub').textContent = '共 ' + data.total + ' 份资料 · 由课程服务器提供';
      var html = asBooksHtml(data.chapters);
      data.chapters.forEach(function (ch) {
        html += '<div class="as-chapter">' + esc(ch.chapter) + '</div>';
        ch.items.forEach(function (it) {
          var url = '/api/assets/' + it.id + '/file';
          var inline = (it.kind === 'pdf' || it.kind === 'txt');
          html += '<div class="as-item">'
            + '<div class="as-badge ' + esc(it.kind) + '">' + esc(it.kind.toUpperCase()) + '</div>'
            + '<div class="as-info">'
            +   '<div class="as-name">' + esc(it.title) + '</div>'
            +   '<div class="as-meta">' + esc(it.author || '课程组') + ' · ' + fmtSize(it.size)
            +     (it.page_count ? ' · ' + it.page_count + ' 页' : '')
            +     (it.summary ? ' · ' + esc(it.summary) : '') + '</div>'
            + '</div>'
            + '<div class="as-acts">'
            +   (inline
                ? '<button class="as-act" type="button" data-aid="' + it.id + '">打开</button>' +
                  '<a class="as-act ghost" href="' + url + '" target="_blank" rel="noopener">原文件</a>'
                : '<a class="as-act" href="' + url + '">下载</a>')
            + '</div>'
            + '</div>';
        });
      });
      list.innerHTML = html;
    } catch (e) {
      $('#asSub').textContent = '读取失败';
      list.innerHTML = '<div class="as-chapter">课程服务器暂不可用，请确认后端已启动（zhian/server/启动后端.bat）</div>';
    }
  }

  /* ---------------- 对外入口 ---------------- */
  window.ZAHome = {
    enter: function (u) {
      navStack.length = 0;                            // 换人/重新登录，层级归零
      try { history.replaceState(null, ''); } catch (e) {}
      render(u);
      bind();
      initModelSwitch();                              // 后端在线时加载模型切换器
      maybeClassGate();                               // 学生没有班级 → 先选班
    },
    /* 给工作区用的桥：层级压栈 / 当前用户 */
    pushLayer: function (name) { navPush(name); },
    forgetLayer: function (name) { navForget(name); },
    currentUser: function () { return user; },
    newChat: function () { newChat(); }
  };
})();
