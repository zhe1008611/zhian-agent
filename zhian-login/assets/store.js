/* =========================================================
   知安 · 账号数据层（静态演示版）
   ---------------------------------------------------------
   现阶段的唯一职责：把「读写用户」这件事收在一个文件里。
   正式接入后端时，只需把下面每个方法内部换成 fetch 调用，
   页面里的调用代码一行都不用改，例如：

     async register(payload){
       const res = await fetch('/api/auth/register', {
         method:'POST',
         headers:{'Content-Type':'application/json'},
         body:JSON.stringify(payload)
       });
       if(!res.ok) throw new Error((await res.json()).message);
       return res.json();
     }

   数据表设计（MySQL）参考：
     user(id, name, role ENUM('student','teacher'), status ENUM('active','pending'),
          email UNIQUE, phone UNIQUE, password_hash, salt, created_at)
   ========================================================= */
(function () {
  'use strict';

  var USERS_KEY   = 'zhian.users.v1';
  var SESSION_KEY = 'zhian.session.v1';

  /* 某些浏览器在 file:// 下会禁用 localStorage，这里做内存兜底，
     保证直接双击打开 HTML 时演示流程依然可用（刷新后数据丢失）。 */
  var memStore = {};

  function rawGet(key) {
    try { return localStorage.getItem(key); }
    catch (e) { return Object.prototype.hasOwnProperty.call(memStore, key) ? memStore[key] : null; }
  }
  function rawSet(key, value) {
    try { localStorage.setItem(key, value); }
    catch (e) { memStore[key] = value; }
  }
  function rawRemove(key) {
    try { localStorage.removeItem(key); } catch (e) { delete memStore[key]; }
  }

  function read(key, fallback) {
    try {
      var raw = rawGet(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }
  function write(key, value) {
    rawSet(key, JSON.stringify(value));
  }
  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  /* 密码不落明文。演示环境用 SHA-256(salt + password)，
     真实后端应换成 bcrypt / argon2（前端永远不存密码）。 */
  async function hashPassword(password, salt) {
    var data = new TextEncoder().encode(salt + ':' + password);
    if (window.crypto && crypto.subtle) {
      var buf = await crypto.subtle.digest('SHA-256', data);
      return Array.prototype.map
        .call(new Uint8Array(buf), function (b) { return ('00' + b.toString(16)).slice(-2); })
        .join('');
    }
    // 极旧环境降级（仅演示，安全性不保证）
    var s = salt + password, h = 0;
    for (var i = 0; i < s.length; i++) { h = (h << 5) - h + s.charCodeAt(i); h |= 0; }
    return 'fb' + Math.abs(h).toString(16);
  }

  /* 验证码校验统一入口：demo 走本地规则，live 走 /api/auth/sms/verify */
  async function verifyCode(phone, code) {
    if (window.AuthProvider && AuthProvider.verifySmsCode) {
      return await AuthProvider.verifySmsCode(phone, code);
    }
    return /^\d{6}$/.test(String(code || '').trim());
  }

  /* 惰性探测后端一次（注册页等无门禁页面也能用上后端库） */
  var backendProbed = false;
  async function ensureBackend() {
    if (!window.Backend || backendProbed) return;
    backendProbed = true;
    try { await Backend.detect(); } catch (e) { /* 离线则保持本地模式 */ }
  }

  /* ---------------------------------------------------------
     演示账号种子：仅在 demo 模式、且本地账号库为空时写入一次。
     正式接入后端后把 config.js 里的 demoAccounts 删掉即可，
     这段逻辑会自动跳过。
     --------------------------------------------------------- */
  var ready = (async function seedDemoAccounts() {
    var cfg = window.ZA_CONFIG;
    if (!cfg || cfg.mode !== 'demo' || !Array.isArray(cfg.demoAccounts) || !cfg.demoAccounts.length) return;

    var users = read(USERS_KEY, []);
    var changed = false;

    for (var i = 0; i < cfg.demoAccounts.length; i++) {
      var acc = cfg.demoAccounts[i];
      var exists = users.some(function (u) {
        return (acc.email && (u.email || '').toLowerCase() === acc.email.toLowerCase()) ||
               (acc.phone && u.phone === acc.phone);
      });
      if (exists) continue;

      var salt = Math.random().toString(16).slice(2, 12);
      users.push({
        id: uid(),
        name: acc.name,
        email: acc.email || '',
        phone: acc.phone || '',
        role: acc.role === 'teacher' ? 'teacher' : 'student',
        status: 'active',              // 演示账号直接可用
        salt: salt,
        passwordHash: await hashPassword(acc.password, salt),
        createdAt: new Date().toISOString(),
        demo: true
      });
      changed = true;
    }

    if (changed) write(USERS_KEY, users);
  })().catch(function (e) {
    // 演示账号写入失败不应阻断正常登录
    if (window.console) console.warn('[zhian] 演示账号初始化失败：', e);
  });

  var AuthStore = {
    /* 演示账号写入完成前，页面等待此 Promise 再发起登录 */
    ready: ready,

    /* ---- 查询 ---- */
    users: function () { return read(USERS_KEY, []); },

    findByEmail: function (email) {
      var v = String(email || '').trim().toLowerCase();
      if (!v) return null;
      return this.users().find(function (u) { return (u.email || '').toLowerCase() === v; }) || null;
    },

    findByPhone: function (phone) {
      var v = String(phone || '').trim();
      if (!v) return null;
      return this.users().find(function (u) { return u.phone === v; }) || null;
    },

    /* ---- 注册 ---- */
    register: async function (payload) {
      /* 后端在线：账号直接写入 SQLite（服务端 bcrypt），本地不再保存。
         注册页没有门禁流程，这里做一次惰性探测，避免账密分流。 */
      await ensureBackend();
      if (window.Backend && Backend.online) {
        var data = await Backend.post('/auth/register', payload);
        return data.user;
      }
      return this._registerLocal(payload);
    },

    _registerLocal: async function (payload) {
      var name = String(payload.name || '').trim();
      var email = String(payload.email || '').trim();
      var phone = String(payload.phone || '').trim();
      var role = payload.role === 'teacher' ? 'teacher' : 'student';

      if (!name) throw new Error('请填写姓名');
      if (!email && !phone) throw new Error('请填写邮箱或手机号');
      if (email && this.findByEmail(email)) throw new Error('该邮箱已注册，可直接登录');
      if (phone && this.findByPhone(phone)) throw new Error('该手机号已注册，可直接登录');

      // 手机号注册需校验短信验证码
      if (phone) {
        var passed = await verifyCode(phone, payload.code);
        if (!passed) throw new Error('短信验证码不正确或已过期');
      }

      var salt = Math.random().toString(16).slice(2, 12);
      var user = {
        id: uid(),
        name: name,
        email: email,
        phone: phone,
        role: role,
        // 教师账号需管理员审核后才能登录
        // 离线演示版没有审核人，教师账号直接可用；连上服务器时才走 pending 审核
        status: 'active',
        salt: salt,
        passwordHash: await hashPassword(payload.password || '', salt),
        createdAt: new Date().toISOString()
      };

      var users = this.users();
      users.push(user);
      write(USERS_KEY, users);
      return user;
    },

    /* ---- 登录校验 ---- */
    verify: async function (input) {
      /* 后端在线 + 邮箱登录：交给服务端校验（bcrypt）；
         手机号验证码登录后端暂未实现，仍走本地 */
      await ensureBackend();
      if (window.Backend && Backend.online && input.email) {
        var data = await Backend.post('/auth/login', {
          account: input.email, password: input.password, role: input.role
        });
        this.setSession(data.user);
        return data.user;
      }
      return this._verifyLocal(input);
    },

    _verifyLocal: async function (input) {
      var user = input.email ? this.findByEmail(input.email) : this.findByPhone(input.phone);
      if (!user) throw new Error(input.email ? '该邮箱尚未注册，请先注册' : '该手机号尚未注册，请先注册');

      // 邮箱登录：校验密码
      if (input.email) {
        var h = await hashPassword(input.password || '', user.salt);
        if (h !== user.passwordHash) throw new Error('密码不正确，请重试');
      }
      // 手机登录：验证码校验统一交给 AuthProvider
      // demo 模式为本地规则，live 模式会请求 /api/auth/sms/verify
      else {
        var ok = await verifyCode(input.phone, input.code);
        if (!ok) throw new Error('短信验证码不正确或已过期');
      }

      if (user.status === 'pending') throw new Error('教师账号待课程管理员审核，通过后才能登录');

      this.setSession(user);
      return user;
    },

    /* ---- 会话 ---- */
    setSession: function (user) {
      write(SESSION_KEY, {
        id: user.id, name: user.name, role: user.role,
        email: user.email || '',            // 会话存储的 key 用它，刷新后历史才不会丢
        phone: user.phone || '',
        is_admin: !!user.is_admin,          // 课程管理员（教师审核入口）
        klass: user.class || null,          // 学生班级（含任课老师）
        classes: user.classes || null,      // 教师名下班级
        loginAt: Date.now()
      });
    },
    /* 选班后同步会话，刷新不回退 */
    updateClass: function (klass) {
      var s = this.session();
      if (!s) return;
      s.klass = klass || null;
      write(SESSION_KEY, s);
    },
    session: function () { return read(SESSION_KEY, null); },
    signOut: function () { rawRemove(SESSION_KEY); },

    /* ---- 仅供演示：清空本地账号库 ---- */
    reset: function () {
      rawRemove(USERS_KEY);
      rawRemove(SESSION_KEY);
    }
  };

  window.AuthStore = AuthStore;
})();
