/* =========================================================
   知安 · 认证页交互（登录 / 注册共用）
   ========================================================= */
(function () {
  'use strict';

  var $  = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  /* ---------------- Toast ---------------- */
  var toastEl = null, toastTimer = null;
  function toast(message, type) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = message;
    toastEl.className = 'toast ' + (type || '');
    // 强制重排以便重复触发动画
    void toastEl.offsetWidth;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 3200);
  }

  /* ---------------- 学生 / 教师 切换 ---------------- */
  function initRoleSwitch(el, onChange) {
    if (!el) return { get: function () { return 'student'; } };
    var items = $$('.seg-item', el);
    var current = el.dataset.active || 'student';

    items.forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.dataset.role === current) return;
        current = btn.dataset.role;
        items.forEach(function (b) {
          var on = b.dataset.role === current;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        el.dataset.active = current;
        if (onChange) onChange(current);
      });
    });

    return { get: function () { return current; } };
  }

  /* ---------------- 登录方式 Tab ---------------- */
  function initTabs(tabRoot, paneRoot, onChange) {
    if (!tabRoot || !paneRoot) return;
    var tabs = $$('.tab', tabRoot);
    var panes = $$('.pane', paneRoot);

    function activate(name) {
      tabs.forEach(function (t) { t.classList.toggle('is-active', t.dataset.mode === name); });
      panes.forEach(function (p) { p.classList.toggle('is-active', p.dataset.pane === name); });
      if (onChange) onChange(name);
    }

    tabs.forEach(function (t) {
      t.addEventListener('click', function () { activate(t.dataset.mode); });
    });
    return { activate: activate };
  }

  /* ---------------- 验证码倒计时 ---------------- */
  function startCountdown(btn, seconds) {
    var total = seconds || 60;
    var left = total;
    btn.disabled = true;
    btn.textContent = left + 's 后重发';
    var timer = setInterval(function () {
      left -= 1;
      if (left <= 0) {
        clearInterval(timer);
        btn.disabled = false;
        btn.textContent = '获取验证码';
      } else {
        btn.textContent = left + 's 后重发';
      }
    }, 1000);
  }

  /* ---------------- 微信扫码弹窗 ---------------- */
  function drawFakeQR(canvas) {
    var ctx = canvas.getContext('2d');
    var size = canvas.width;
    var n = 25;
    var cell = size / n;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);

    var dark = '#0a1220';
    var seed = Math.floor(Math.random() * 999983) + 7;
    function rnd() {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    }

    function inFinder(x, y) {
      return (x < 8 && y < 8) || (x > n - 9 && y < 8) || (x < 8 && y > n - 9);
    }
    function inLogo(x, y) { return x >= 9 && x <= 15 && y >= 9 && y <= 15; }

    for (var y = 0; y < n; y++) {
      for (var x = 0; x < n; x++) {
        if (inFinder(x, y) || inLogo(x, y)) continue;
        if (rnd() > 0.5) {
          ctx.fillStyle = dark;
          ctx.fillRect(Math.round(x * cell), Math.round(y * cell), Math.ceil(cell * 0.92), Math.ceil(cell * 0.92));
        }
      }
    }

    // 三个定位角
    function finder(fx, fy) {
      ctx.fillStyle = dark;
      ctx.fillRect(fx * cell, fy * cell, 7 * cell, 7 * cell);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect((fx + 1) * cell, (fy + 1) * cell, 5 * cell, 5 * cell);
      ctx.fillStyle = dark;
      ctx.fillRect((fx + 2) * cell, (fy + 2) * cell, 3 * cell, 3 * cell);
    }
    finder(0, 0);
    finder(n - 7, 0);
    finder(0, n - 7);
  }

  function initWechatModal(modal, canvas) {
    if (!modal) return;

    var mask = $('.qr-mask', modal);
    var refreshBtn = $('.qr-refresh', modal);
    var note = $('.modal-note', modal);
    var timer = null, token = null, ticks = 0, maxTicks = 60;

    function stopPolling() { if (timer) { clearInterval(timer); timer = null; } }
    function showExpired() { stopPolling(); if (mask) mask.classList.add('show'); }

    function drawImage(src) {
      if (!canvas) return;
      var img = new Image();
      img.onload = function () {
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      };
      img.src = src;
    }

    async function load() {
      stopPolling();
      ticks = 0;
      if (mask) mask.classList.remove('show');
      if (note) note.textContent = '演示二维码 · 正式版由服务端下发，120 秒内有效';

      var qr = null;
      if (window.AuthProvider && AuthProvider.getWechatQR) {
        try { qr = await AuthProvider.getWechatQR(); }
        catch (e) { toast(e.message, 'err'); }
      }
      token = (qr && qr.token) || null;

      // 服务端给图就用图，没给就本地画占位二维码
      if (qr && qr.qrImage) drawImage(qr.qrImage);
      else if (canvas) drawFakeQR(canvas);

      var cfg = window.ZA_CONFIG || {};
      var expire = (cfg.wechat && cfg.wechat.expire) || 120;
      var interval = (cfg.wechat && cfg.wechat.pollInterval) || 2000;
      maxTicks = Math.ceil(expire * 1000 / interval);

      timer = setInterval(async function () {
        ticks += 1;
        var state = 'waiting';
        if (window.AuthProvider && AuthProvider.pollWechatState) {
          try {
            var r = await AuthProvider.pollWechatState(token);
            state = (r && r.state) || 'waiting';
          } catch (e) { state = 'waiting'; }
        }

        if (state === 'confirmed') {
          stopPolling();
          // 真接微信登录后：此处用后端返回的用户信息走与账号登录相同的成功流程
          if (note) note.textContent = '扫码成功，正在进入…';
          return;
        }
        if (state === 'expired' || ticks >= maxTicks) showExpired();
      }, interval);
    }

    function open() {
      modal.classList.add('is-open');
      modal.setAttribute('aria-hidden', 'false');
      load();
    }
    function close() {
      modal.classList.remove('is-open');
      modal.setAttribute('aria-hidden', 'true');
      stopPolling();
    }

    $$('[data-open-wechat]').forEach(function (b) { b.addEventListener('click', open); });
    $$('[data-close-modal]', modal).forEach(function (b) { b.addEventListener('click', close); });
    if (refreshBtn) refreshBtn.addEventListener('click', load);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') close();
    });

    return { open: open, close: close };
  }

  /* ---------------- 工具 ---------------- */
  function isEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim()); }
  function isPhone(v) { return /^1[3-9]\d{9}$/.test(String(v || '').trim()); }

  function setError(input, errEl, show, message) {
    if (errEl) {
      if (message) errEl.textContent = message;
      errEl.classList.toggle('show', !!show);
    }
    if (input) input.style.borderColor = show ? 'rgba(255,120,120,.6)' : '';
  }

  function togglePassword(btn, input) {
    btn.addEventListener('click', function () {
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.style.color = show ? '#a8c2e6' : '';
      btn.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
    });
  }

  function query(name) {
    return new URLSearchParams(location.search).get(name);
  }

  /* 固定角色用于注册页与登录页联动时的默认值 */
  window.ZA = {
    $: $, $$: $$,
    toast: toast,
    initRoleSwitch: initRoleSwitch,
    initTabs: initTabs,
    startCountdown: startCountdown,
    initWechatModal: initWechatModal,
    isEmail: isEmail,
    isPhone: isPhone,
    setError: setError,
    togglePassword: togglePassword,
    query: query
  };
})();
