/* =========================================================
   知安 · 运行配置与能力提供者（demo / live 双实现）
   ---------------------------------------------------------
   参赛演示：mode = 'demo'，账号与登录全部在本地完成；
   正式接入：把 mode 改成 'live'，只要后端按注释里的接口实现，
   页面与 store.js 无需改动。
   ========================================================= */
(function () {
  'use strict';

  var CONFIG = {
    /* ── 模式开关：'demo' = 本地演示，'live' = 调用真实接口 ── */
    mode: 'demo',

    /* 真实后端地址前缀（live 模式使用） */
    apiBase: '/api',

    /* ── 轻后端探测（zhian/server/app.py） ──
       页面启动时 ping /api/ping：通了则账密读写、课程资料、题库、
       大模型转发全部改走后端（SQLite）；不通则自动回退本地演示模式，
       离线双击版行为完全不变。 */
    backend: {
      pingPath: '/api/ping',
      timeout: 1800          // 探测超时（毫秒），离线场景快速失败
    },

    demoAccounts: [],

    sms: {
      cooldown: 60,      // 前端重发倒计时（秒）
      demoCode: null,    // null = 任意 6 位数字通过；填 '123456' 则必须一致
      expire: 120        // 验证码有效期（秒），真实环境由服务端控制
    },

    wechat: {
      pollInterval: 2000, // 扫码状态轮询间隔（毫秒）
      expire: 120         // 二维码有效期（秒）
    },

    /* ── 大模型（对话）配置 ──
       demo 模式：不联网，用本地预设的课程回复模拟流式输出；
       live 模式：走下方 OpenAI 兼容接口，浏览器直连（已实测 CORS 通过）。

       凭据只允许在服务端配置。 */
    llm: {
      endpoint: 'https://api.siliconflow.cn/v1/chat/completions',
      model: 'Qwen/Qwen3-8B',
      apiKey: '',
      maxTokens: 2048,
      temperature: 0.7,
      // 课程助教人设：学生与教师各一份系统提示词
      systemPrompt: {
        student: '你是「知安」，高职课程《网络空间安全技术》的课程助教。' +
          '面向高职学生，用通俗、准确的语言讲解知识，多举贴近生活的例子，必要时给出小练习引导思考。' +
          '回答控制在 300 字以内，涉及命令或代码时给出可直接运行的示例。' +
          '只回答课程相关或学习相关的问题；无关问题礼貌地引导回课程。',
        teacher: '你是「知安」，高职课程《网络空间安全技术》的教学辅助智能体，服务对象是授课教师。' +
          '协助备课、命题、作业反馈与学情分析，输出可直接用于课堂的材料。' +
          '回答专业、结构化，适当给出教学建议与思政切入点，控制在 400 字以内。'
      }
    }
  };

  var isLive = CONFIG.mode === 'live';

  /* 统一的错误构造，方便上层直接 toast(e.message) */
  function fail(message) { throw new Error(message || '服务暂时不可用，请稍后重试'); }

  async function postJSON(path, body) {
    var res = await fetch(CONFIG.apiBase + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) fail(data.message);
    return data;
  }

  var Provider = {
    mode: CONFIG.mode,

    /* ============ 短信验证码 ============ */
    async sendSmsCode(phone) {
      if (isLive) {
        /* POST /api/auth/sms/send  { phone } -> { ok, cooldown } */
        return await postJSON('/auth/sms/send', { phone: phone });
      }
      return {
        ok: true,
        demo: true,
        phone: phone,
        cooldown: CONFIG.sms.cooldown,
        // 演示环境不发送真实短信；若配置了固定验证码则提示出来
        code: CONFIG.sms.demoCode
      };
    },

    async verifySmsCode(phone, code) {
      if (isLive) {
        /* POST /api/auth/sms/verify { phone, code } -> { verified: true } */
        var data = await postJSON('/auth/sms/verify', { phone: phone, code: code });
        if (!data.verified) fail(data.message || '验证码不正确或已过期');
        return true;
      }
      var value = String(code || '').trim();
      if (CONFIG.sms.demoCode) return value === CONFIG.sms.demoCode;
      return /^\d{6}$/.test(value);
    },

    /* ============ 微信扫码 ============ */
    async getWechatQR() {
      if (isLive) {
        /* GET /api/auth/wechat/qr -> { token, qrImage, expire } */
        var res = await fetch(CONFIG.apiBase + '/auth/wechat/qr');
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok) fail(data.message);
        return data;
      }
      return {
        token: 'demo-' + Math.random().toString(36).slice(2, 10),
        qrImage: null,          // null 表示由前端绘制占位二维码
        expire: CONFIG.wechat.expire
      };
    },

    /* 返回 { state: 'waiting' | 'confirmed' | 'expired', user? } */
    async pollWechatState(token) {
      if (isLive) {
        /* GET /api/auth/wechat/state?token=xxx -> { state, user } */
        var res = await fetch(CONFIG.apiBase + '/auth/wechat/state?token=' + encodeURIComponent(token));
        return await res.json().catch(function () { return { state: 'waiting' }; });
      }
      // 演示环境不会真正扫码成功，始终为等待状态
      return { state: 'waiting' };
    }
  };

  /* =========================================================
     Backend · 轻后端探测与直连通道
     Backend.online === true 时：
       账号读写  → /api/auth/*（SQLite，密码 bcrypt）
       课程资料  → /api/assets
       大模型    → /api/llm/chat（Key 在服务端，浏览器不接触）
     ========================================================= */
  var Backend = {
    online: false,

    detect: async function () {
      /* 离线双击打开（file://）不存在后端，直接判定离线，避免无谓的失败请求 */
      if (location.protocol === 'file:') { Backend.online = false; return false; }
      try {
        var ctrl = new AbortController();
        var timer = setTimeout(function () { ctrl.abort(); }, CONFIG.backend.timeout);
        var res = await fetch(CONFIG.backend.pingPath, { signal: ctrl.signal });
        clearTimeout(timer);
        var data = await res.json().catch(function () { return {}; });
        Backend.online = !!(res.ok && data.ok);
      } catch (e) {
        Backend.online = false;
      }
      return Backend.online;
    },

    /* 后端统一请求；网络层失败抛出带 offline 标记的错误，便于上层回退本地 */
    post: async function (path, body) {
      var res;
      try {
        res = await fetch(CONFIG.apiBase + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {})
        });
      } catch (e) {
        var err = new Error('课程服务器连接失败');
        err.offline = true;
        throw err;
      }
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || data.ok === false) throw new Error(data.error || data.message || ('请求失败（HTTP ' + res.status + '）'));
      return data;
    },

    get: async function (path) {
      var res;
      try {
        res = await fetch(CONFIG.apiBase + path);
      } catch (e) {
        var err = new Error('课程服务器连接失败');
        err.offline = true;
        throw err;
      }
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || data.ok === false) throw new Error(data.error || data.message || ('请求失败（HTTP ' + res.status + '）'));
      return data;
    }
  };

  /* =========================================================
     LLMProvider · 大模型对话（demo 模拟 / live 真实流式）
     统一入口：LLMProvider.streamChat({ messages, role, signal }, onDelta)
       messages: [{ role:'user'|'assistant', content }]（不含 system，由这里注入）
       onDelta(text) 每收到一小段就回调一次（两种模式行为一致）
     ========================================================= */
  var LLM = {

    /* 当前模型 provider（智谱）。选择持久化在 localStorage，
       仅作为请求参数发给后端；Key 始终留在服务端，浏览器不接触。 */
    provider: (function () {
      try { return localStorage.getItem('zhian.llm.provider') || 'zhipu'; }
      catch (e) { return 'zhipu'; }
    })(),
    setProvider: function (id) {
      LLM.provider = String(id || 'zhipu');
      try { localStorage.setItem('zhian.llm.provider', LLM.provider); } catch (e) {}
    },
    /* 拉取后端可用模型清单（不含 Key） */
    loadModels: async function () {
      if (!Backend.online) return [];
      try {
        var d = await Backend.get('/llm/models');
        return (d && d.models) || [];
      } catch (e) { return []; }
    },

    /* 后端转发通道：Key 在服务端，且服务端会注入课程简介作为上下文。
       后端返回 501（未配 Key）或网络失败且尚未输出任何内容时，
       抛出带 fallback 标记的错误，由 streamChat 回退到其他通道。 */
    async backendStream(messages, role, signal, onDelta, review, records, evalData, userId, chatId, agent, shortcut) {
      var res;
      try {
        res = await fetch(CONFIG.apiBase + '/llm/chat', {
          method: 'POST',
          signal: signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: messages.slice(-12), role: role,
            user_id: userId || '', chat_id: chatId || '', agent: agent || 'manager',
            provider: LLM.provider,
            shortcut: shortcut || '', review: review || null, records: records || null, eval_data: evalData || null
          })
        });
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        var err = new Error('课程服务器连接失败'); err.fallback = true; throw err;
      }
      if (res.status === 501) { var e501 = new Error('服务端未配置 Key'); e501.fallback = true; throw e501; }
      if (!res.ok) {
        var eBody = await res.json().catch(function () { return {}; });
        var err2 = new Error(eBody.error || ('请求失败（HTTP ' + res.status + '）'));
        err2.fallback = true;
        throw err2;
      }
      var reader = res.body.getReader();
      var decoder = new TextDecoder('utf-8');
      var buf = '', full = '';
      while (true) {
        var chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
        var lines = buf.split('\n');
        buf = lines.pop();
        for (var i = 0; i < lines.length; i++) {
          var line = lines[i].trim();
          if (!line || line.indexOf('data:') !== 0) continue;
          var payload = line.slice(5).trim();
          if (payload === '[DONE]') return full;
          try {
            var obj = JSON.parse(payload);
            if (obj.sources) {
              // 服务端回填的引用来源清单：页码以此为准，前端只做渲染
              if (window.ZAOnSources) window.ZAOnSources(obj.sources);
              continue;
            }
            if ((obj.agent || obj.agent_key) && window.ZAOnAgent) {
              window.ZAOnAgent(obj.agent || obj.agent_key);
              continue;
            }
            // Dify 原生检索元数据只作为诊断信息保留。它没有必然对应本地资产 ID，
            // 不转换成可点击页码，避免把 Dify 文档位置冒充为本地资料引用。
            if (obj.dify_sources && window.ZAOnDifySources) {
              window.ZAOnDifySources(obj.dify_sources);
              continue;
            }
            if (obj.progress && window.ZAOnProgress) {
              window.ZAOnProgress(obj.progress);
              continue;
            }
            if (obj.error) {
              // 上游错误：若已有内容则直接结束，否则回退
              if (full) return full;
              var err3 = new Error(obj.error); err3.fallback = true; throw err3;
            }
            var delta = obj.choices && obj.choices[0] && obj.choices[0].delta;
            if (delta && delta.content) { full += delta.content; onDelta(delta.content); }
          } catch (e) { if (e && e.fallback) throw e; /* 忽略半包 */ }
        }
      }
      return full;
    },

    /* live：OpenAI 兼容接口，SSE 流式读取（浏览器直连，Key 在前端，仅过渡方案） */
    async liveStream(messages, role, signal, onDelta) {
      if (!CONFIG.llm.apiKey) fail('尚未配置大模型 Key：请在 assets/config.js 的 llm.apiKey 中填入');
      var res = await fetch(CONFIG.llm.endpoint, {
        method: 'POST',
        signal: signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + CONFIG.llm.apiKey
        },
        body: JSON.stringify({
          model: CONFIG.llm.model,
          max_tokens: CONFIG.llm.maxTokens,
          temperature: CONFIG.llm.temperature,
          stream: true,
          messages: [{ role: 'system', content: CONFIG.llm.systemPrompt[role] || CONFIG.llm.systemPrompt.student }]
            .concat(messages.slice(-12))   // 只带最近 12 条，控制 token
        })
      });
      if (!res.ok) {
        var err = await res.json().catch(function () { return {}; });
        fail((err.error && err.error.message) || err.message || ('请求失败（HTTP ' + res.status + '）'));
      }
      var reader = res.body.getReader();
      var decoder = new TextDecoder('utf-8');
      var buf = '', full = '';
      while (true) {
        var chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
        var lines = buf.split('\n');
        buf = lines.pop();               // 最后一段可能不完整，留到下次
        for (var i = 0; i < lines.length; i++) {
          var line = lines[i].trim();
          if (!line || line.indexOf('data:') !== 0) continue;
          var payload = line.slice(5).trim();
          if (payload === '[DONE]') return full;
          try {
            var delta = JSON.parse(payload).choices[0].delta;
            if (delta && delta.content) { full += delta.content; onDelta(delta.content); }
          } catch (e) { /* 忽略半包 */ }
        }
      }
      return full;
    },

    /* demo：本地课程知识库 + 模拟流式（逐字吐出，体验与 live 一致） */
    demoStream(messages, role, signal, onDelta) {
      var last = messages[messages.length - 1];
      var text = LLM.mockReply(last ? last.content : '', role);
      return new Promise(function (resolve, reject) {
        var i = 0;
        (function tick() {
          if (signal && signal.aborted) { resolve(text.slice(0, i)); return; }
          if (i >= text.length) { resolve(text); return; }
          var n = 1 + Math.floor(Math.random() * 3);   // 每次吐 1~3 个字
          var part = text.slice(i, i + n);
          i += n;
          onDelta(part);
          setTimeout(tick, 18 + Math.random() * 30);
        })();
      });
    },

    /* 统一入口：后端在线 → 走后端转发（Key 不出服务端）；
       否则 live 直连 → demo 本地演示，逐级回退 */
    streamChat: async function (opts, onDelta) {
      if (Backend.online) {
        // 本地服务在线时严格使用 Dify。服务端或 Dify 失败必须显式报错，
        // 避免悄悄落到演示回复，让用户误以为收到真实课程答复。
        return await LLM.backendStream(opts.messages, opts.role, opts.signal, onDelta, opts.review, opts.records, opts.evalData,
          opts.userId, opts.chatId, opts.agent, opts.shortcut);
      }
      return LLM.demoStream(opts.messages, opts.role, opts.signal, onDelta);
    },

    /* demo：先判意图（备课/出题/复习/实验/批阅），再匹配课程主题 */
    _topic: function (q) {
      var T = [['Redis 未授权访问', 'redis'], ['SQL 注入', 'sql注入'], ['SQL 注入', 'sql 注入'],
        ['XSS 跨站脚本', 'xss'], ['CSRF 跨站请求伪造', 'csrf'], ['TCP 三次握手', '三次握手'],
        ['对称与非对称加密', '对称'], ['数字签名与哈希', '哈希'], ['HTTPS 与证书链', 'https'],
        ['Nmap 端口扫描', 'nmap'], ['缓冲区溢出', '溢出'], ['越权与访问控制', '越权'],
        ['同源策略', '同源']];
      var lower = q.toLowerCase();
      for (var i = 0; i < T.length; i++) if (lower.indexOf(T[i][1]) > -1) return T[i][0];
      return '';
    },

    mockReply: function (q, role) {
      q = String(q || '');
      var topic = LLM._topic(q) || '本节内容';
      /* ① 备课 */
      if (q.indexOf('备课') > -1 || q.indexOf('一节课') > -1 || q.indexOf('教学设计') > -1) {
        return '**《' + topic + '》45 分钟教学设计**\n\n' +
          '**教学目标**\n' +
          '- 能说出' + topic + '的核心原理与触发条件\n' +
          '- 能在给定代码或配置中定位风险点\n' +
          '- 能写出至少两条可落地的防护措施\n\n' +
          '**重难点**\n' +
          '- 重点：原理与利用路径\n' +
          '- 难点：为什么「看起来安全的写法」仍然出问题\n\n' +
          '**课堂节奏**\n' +
          '1. 导入 5′：一条真实安全事件，抛出问题\n' +
          '2. 讲授 15′：原理拆解 + 结构图板书\n' +
          '3. 演示 10′：隔离环境现场复现\n' +
          '4. 练习 10′：两人一组判断给定代码的风险\n' +
          '5. 小结 5′：防护清单 + 课后任务\n\n' +
          '**思政切入点**\n' +
          '由「没有网络安全就没有国家安全」引入，强调技术人员守土有责、测试须经授权。\n\n' +
          '（演示模式：以上为本地模板；填入 Key 切换 live 后，会结合你的教材与学情生成完整教案。）';
      }

      /* ② 出题 */
      if (q.indexOf('出题') > -1 || q.indexOf('一套题') > -1 || q.indexOf('命题') > -1 || q.indexOf('练习') > -1) {
        return '**《' + topic + '》课堂练习（5 题 · 含解析）**\n\n' +
          '1.【单选】' + topic + ' 最本质的成因是？\nA. 服务器性能不足　B. 用户输入被当作代码或指令执行　C. 未开启防火墙　D. 带宽太小\n**答案 B**\n\n' +
          '2.【单选】下列哪种做法能从根本阻断该类风险？\nA. 前端限制输入　B. 服务端参数化或白名单校验　C. 隐藏报错　D. 更换服务器\n**答案 B**（前端校验只是体验优化，绕过成本极低）\n\n' +
          '3.【多选】属于有效防护的有？\nA. 最小权限　B. 日志审计　C. 关闭所有端口　D. 定期安全测试\n**答案 A、B、D**\n\n' +
          '4.【判断】' + topic + ' 只会出现在登录页面。\n**错误**：任何接收外部输入的功能点都可能存在。\n\n' +
          '5.【简答】用三句话向非技术同事解释这个风险，并给一条建议。\n**评分点**：触发条件清晰 / 后果具体 / 建议可执行\n\n' +
          '需要调整难度分布或补充案例题，直接说。';
      }

      /* ③ 复习 */
      if (q.indexOf('复习') > -1 || q.indexOf('过一遍') > -1 || q.indexOf('梳理') > -1) {
        return '**《' + topic + '》复习提纲**\n\n' +
          '**一、一句话说清**\n' + topic + ' 的关键在于「信任边界」被突破：外部输入越过了本应存在的检查。\n\n' +
          '**二、必须记住的三点**\n' +
          '- 触发条件：什么输入、什么位置\n' +
          '- 典型后果：数据泄露 / 权限提升 / 服务不可用\n' +
          '- 防御主线：输入校验、最小权限、输出编码、审计\n\n' +
          '**三、自测三问**\n' +
          '1. 如果我是攻击者，第一步会试什么？\n' +
          '2. 这条防护如果被绕过，最可能的原因是什么？\n' +
          '3. 我能否用一句话给同学讲明白？\n\n' +
          '答不上来的那一条，就是下一轮要重点补的。要不要我出 5 道题检验一下？';
      }

      /* ④ 实验 */
      if (q.indexOf('实验') > -1 || q.indexOf('靶机') > -1 || q.indexOf('复现') > -1) {
        return '**实验：' + topic + '（隔离环境）**\n\n' +
          '**环境**\n' +
          '- 靶机 1 台（已预装漏洞版本）、攻击机 1 台，同一虚拟网段\n' +
          '- 记录每一步操作的截图，作为实验报告依据\n\n' +
          '**步骤**\n' +
          '1. 信息收集：确认目标服务与版本\n' +
          '2. 验证漏洞存在：用最小影响的方式确认\n' +
          '3. 复现与取证：记录请求与响应\n' +
          '4. 加固验证：按防护清单整改后重测，确认为已修复\n' +
          '5. 回滚：恢复快照，环境归零\n\n' +
          '**安全约束**\n' +
          '仅对课程分配的靶机操作；不得对校园网或其他真实系统测试。\n\n' +
          '（演示模式：实验编排工作区将在下一阶段接入，届时可在这里直接下发环境。）';
      }

      /* ⑤ 批阅 */
      if (q.indexOf('批阅') > -1 || q.indexOf('讲评') > -1 || q.indexOf('作业') > -1) {
        return '**作业批阅要点（' + topic + '）**\n\n' +
          '**高频问题**\n' +
          '- 只写结论、不写判断依据\n' +
          '- 防护措施停留在「加强意识」，不可执行\n' +
          '- 混淆相似概念（如把 XSS 与 CSRF 混为一谈）\n\n' +
          '**讲评建议**\n' +
          '1. 先展示 2 份典型答案（一份到位、一份缺依据），让学生互评\n' +
          '2. 给一张「判断依据」检查表，要求下次作业对照自检\n' +
          '3. 留一道迁移题：换一个场景，同一原理能否识别\n\n' +
          '把作业文件放进工作区后，我可以逐份给出分数与评语（工作区下一阶段接入）。';
      }

      /* ⑥ 学情 */
      if (q.indexOf('学情') > -1 || q.indexOf('得分') > -1 || q.indexOf('班级') > -1) {
        return '**班级学情概览（示例）**\n\n' +
          '- 平均分 76.4，及格率 86%\n' +
          '- 薄弱知识点：访问控制模型、证书链验证\n' +
          '- 高风险学生 5 人（连续两次低于 60）\n\n' +
          '**建议动作**\n' +
          '1. 下次课用 10 分钟重讲薄弱点，配 3 道即时练习题\n' +
          '2. 对高风险学生发起一次个别辅导任务\n\n' +
          '（演示数据；接入成绩库后这里会显示真实班级数据。）';
      }

      /* ⑦ 概念讲解：没有明确意图时，按课程主题讲知识点 */
      var KB = [
        { k: ['redis'], r: '**Redis 未授权访问**：未设密码且暴露在公网的 Redis 实例可被直接连接。\n\n原理：默认绑定 6379 端口且不认证；攻击者连接后可用 `CONFIG SET dir` 写入 SSH 公钥或计划任务。\n\n防护两条：① `bind 127.0.0.1` 不对外暴露；② 设置 `requirepass` 强密码。\n\n想动手验证的话，可以对我说「做个 Redis 实验」，我带你在实验环境里复现一遍。' },
        { k: ['sql注入', 'sql 注入'], r: '**SQL 注入**的本质：用户输入被拼进 SQL 语句，改变了原语义。\n\n常见三类，按利用成本排序：\n- **联合查询注入**：页面有回显，用 `UNION SELECT` 直接取数据；\n- **布尔盲注**：无回显，靠页面真假差异逐位猜解；\n- **时间盲注**：连真假差异都没有，用 `SLEEP()` 以响应时间判断。\n\n防御核心是**参数化查询**（预编译），让输入永远只是数据。要不要我出一道题帮你检验理解？' },
        { k: ['xss'], r: '**XSS（跨站脚本）**：攻击者的脚本在受害者浏览器里执行。\n\n一句话区分：XSS 是「借你的浏览器执行脚本」，CSRF 是「借你的身份发出请求」。\n\n三种类型：反射型（经 URL 触发）、存储型（写入数据库，危害最大）、DOM 型（前端脚本拼接导致）。\n\n防御：输出编码 + CSP + HttpOnly Cookie。需要我展开讲哪一种？' },
        { k: ['csrf'], r: '**CSRF（跨站请求伪造）**：利用你已登录的身份，让浏览器在你不知情时发出请求。\n\n关键点是「浏览器会自动带上 Cookie」，所以攻击者只要诱导你点开一个页面，就能以你的名义操作。\n\n防御三件套：**CSRF Token**（服务端校验随机值）、SameSite Cookie、重要操作二次验证。\n\n区别记住一句：XSS 偷的是「执行权」，CSRF 借的是「身份」。' },
        { k: ['三次握手', 'tcp'], r: '**TCP 三次握手**：\n1. 客户端发 `SYN`（seq=x）；\n2. 服务端回 `SYN+ACK`（seq=y, ack=x+1）；\n3. 客户端回 `ACK`（ack=y+1）。\n\n为什么不能两次？第三次是让服务端确认「客户端能收到」，防止失效的历史连接请求突然到达、浪费资源。\n\n建议用 Wireshark 抓一次真实握手，看序号变化，印象会深很多。' },
        { k: ['对称', '非对称', '加密', '密码学'], r: '**对称 vs 非对称加密**，一张表记住：\n\n| | 对称加密 | 非对称加密 |\n|---|---|---|\n| 密钥 | 一把，双方共享 | 公钥 + 私钥一对 |\n| 速度 | 快（AES） | 慢（RSA） |\n| 难点 | 密钥怎么安全给对方 | 公钥怎么确认是对方的 |\n\n所以 HTTPS 的实际做法是混合：用非对称协商会话密钥，之后用对称加密传数据。数字签名则反过来，私钥签、公钥验。' },
        { k: ['https', '中间人', '证书'], r: '**HTTPS 防的是传输链路上的窃听与篡改**，靠证书链验证服务器身份。\n\n它防不住的场景：客户端被安装了恶意根证书（企业审计软件、抓包工具都是这个原理），此时中间人有「合法身份」的假证书。\n\n结论：HTTPS 的信任根基是**本机根证书库必须干净**，这也是安全基线检查的一项。' },
        { k: ['nmap', '扫描', '端口'], r: '**Nmap 常用三段式**：\n\n```\nnmap -sn 192.168.1.0/24     # 主机发现\nnmap -sS -sV 192.168.1.10   # SYN 半开扫描 + 服务版本\nnmap -O 192.168.1.10        # 系统指纹\n```\n\n注意：只对**授权目标**扫描，未经授权扫描他人主机可能违法。课程实验环境已为你准备好隔离靶机。' },
        { k: ['溢出'], r: '**缓冲区溢出**三步理解：\n1. 程序给输入分配固定大小的栈空间（如 64 字节）；\n2. 输入超长且无边界检查，溢出部分**覆盖了返回地址**；\n3. 函数返回时跳到攻击者写入的地址，控制流被劫持。\n\n防护：编译开启栈保护（Canary）、DEP、ASLR，代码层使用安全函数。实验里先复现崩溃，再计算偏移量。' },
        { k: ['越权', '访问控制'], r: '**越权**分两种：\n- **水平越权**：改个订单 ID 就看到别人的订单——同权限用户之间；\n- **垂直越权**：普通用户直接调管理员接口——跨权限级别。\n\n代码里的高发位置：① 只在前端隐藏按钮、后端不校验；② 接口只验登录、不验资源归属；③ ID 可遍历。\n\n防御原则：**每个接口都要在服务端校验「你是谁」和「这东西是不是你的」**。' },
        { k: ['同源'], r: '**同源策略**限制的是「读取」，不是「发送」。\n\n- 允许跨域加载：`<img>`、`<script>`、`<link>`；\n- 限制跨域读取：`fetch`、`XMLHttpRequest` 的响应内容。\n\n这就是 JSONP 与 CSRF 能成立的原因——请求发出去了，只是读不到结果。CORS 则是服务端显式授权后的放开。' }
      ];
      for (var i = 0; i < KB.length; i++) {
        for (var j = 0; j < KB[i].k.length; j++) {
          if (q.toLowerCase().indexOf(KB[i].k[j]) > -1) return KB[i].r;
        }
      }

      /* ⑧ 兜底 */
      if (role === 'teacher') {
        return '收到。作为教学辅助，我可以帮你把这个问题展开成教学设计、题目或讲评稿。\n\n（当前是演示模式，回复来自本地课程知识库；在 assets/config.js 填入硅基流动免费 Key 并把 mode 改为 live 后，由真实大模型按教师视角生成完整方案。）\n\n可以试着指定课程内主题，例如「备一节课：SQL 注入」「出一套 XSS 练习题」「看看班级学情」。';
      }
      return '这个问题我已收到。当前是**演示模式**：回复来自本地课程知识库，不联网。\n\n在 `assets/config.js` 的 `llm.apiKey` 填入硅基流动（9B 以下模型永久免费）的 Key、并把 `mode` 改为 `live`，就能由真实大模型回答任意问题。\n\n现在可以试试这些课程关键词：**SQL 注入、XSS、CSRF、三次握手、对称加密、HTTPS、Nmap、缓冲区溢出、越权、Redis**。';
    }
  };

  window.ZA_CONFIG = CONFIG;
  window.AuthProvider = Provider;
  window.LLMProvider = LLM;
  window.Backend = Backend;
})();
