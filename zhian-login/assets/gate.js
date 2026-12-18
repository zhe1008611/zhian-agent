/* =========================================================
   知安 · 入口门禁（登录视图控制器）
   ---------------------------------------------------------
   home.html 是唯一入口：
     - 无登录态 → 显示登录视图（本文件负责）
     - 登录成功 → 同一页切换到主界面（ZAHome.enter）
   身份只认 AuthStore.session()，不接受任何 URL 参数覆盖，
   保证「教师登录进教师端、学生登录进学生端」。
   ========================================================= */
(function () {
  'use strict';

  var Z = window.ZA, S = window.AuthStore;
  var $ = Z.$, $$ = Z.$$;

  var loginView, mainView, barRight;
  var roleSeg, subText, registerLink, form, submitBtn;
  var email, password, phone, code;
  var emailErr, passwordErr, phoneErr, codeErr;
  var mode = 'email';
  var bound = false;

  function currentRole() { return roleSeg.dataset.active; }

  function renderSub() {
    var role = currentRole();
    var lead = mode === 'email' ? '输入邮箱，' : '输入手机号，';
    var tail = role === 'teacher' ? '进入备课与命题工作台' : '登录后继续学习与实验';
    subText.textContent = lead + tail;
    registerLink.href = 'register.html?role=' + role;
  }

  function setRole(role) {
    if (role !== 'teacher' && role !== 'student') return;
    $$('.seg-item', roleSeg).forEach(function (b) {
      var on = b.dataset.role === role;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    roleSeg.dataset.active = role;
    renderSub();
  }

  function setLoading(loading) {
    submitBtn.disabled = loading;
    submitBtn.textContent = loading ? '登录中…' : '登录';
  }

  function onSuccess(user, pickedRole) {
    setLoading(false);

    // 双保险：即使绕过了界面，也绝不允许用学生账号进教师端
    if (user.role !== pickedRole) {
      S.signOut();
      Z.toast(
        user.role === 'student'
          ? '该账号是学生账号，请切换到「学生」身份登录'
          : '该账号是教师账号，请切换到「教师」身份登录',
        'err'
      );
      return;
    }

    var roleLabel = user.role === 'teacher' ? '教师' : '学生';
    showMain();
    window.ZAHome.enter({
      id: user.id, name: user.name, role: user.role,
      email: user.email || '', phone: user.phone || '',
      is_admin: !!user.is_admin,
      klass: user.class || null, classes: user.classes || null
    });
    Z.toast('登录成功，欢迎回来，' + user.name + '（' + roleLabel + '）', 'ok');
  }

  function onFail(message) {
    setLoading(false);
    Z.toast(message, 'err');
  }

  function bind() {
    if (bound) return;
    bound = true;

    Z.initRoleSwitch(roleSeg, renderSub);
    Z.initTabs($('#loginTabs'), $('#panes'), function (name) { mode = name; renderSub(); });
    Z.togglePassword($('#eyeBtn1'), password);
    Z.initWechatModal($('#wechatModal'), $('#qrCanvas'));

    $('#forgotLink').addEventListener('click', function (e) {
      e.preventDefault();
      Z.toast('密码重置需通过邮箱或短信验证，接口接入后开放');
    });

    $('#sendCode').addEventListener('click', function () {
      var btn = this;
      if (!Z.isPhone(phone.value)) {
        Z.setError(phone, phoneErr, true, '请先填写有效的手机号');
        phone.focus();
        return;
      }
      Z.setError(phone, phoneErr, false);
      btn.disabled = true;

      AuthProvider.sendSmsCode(phone.value.trim())
        .then(function (res) {
          Z.startCountdown(btn, (res && res.cooldown) || 60);
          Z.toast(
            res && res.code ? ('演示验证码：' + res.code) : '验证码已发送（演示环境：任意 6 位数字）',
            'ok'
          );
        })
        .catch(function (err) { btn.disabled = false; Z.toast(err.message, 'err'); });
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var role = currentRole();

      if (mode === 'email') {
        var ok = true;
        if (!Z.isEmail(email.value)) { Z.setError(email, emailErr, true, '请输入有效的邮箱地址'); ok = false; }
        else Z.setError(email, emailErr, false);
        if (!password.value) { Z.setError(password, passwordErr, true, '密码不能为空'); ok = false; }
        else Z.setError(password, passwordErr, false);
        if (!ok) return;

        setLoading(true);
        S.verify({ email: email.value.trim(), password: password.value, role: role })
          .then(function (user) { onSuccess(user, role); })
          .catch(function (err) { onFail(err.message); });
      } else {
        var ok2 = true;
        if (!Z.isPhone(phone.value)) { Z.setError(phone, phoneErr, true, '请输入有效的手机号'); ok2 = false; }
        else Z.setError(phone, phoneErr, false);
        if (!/^\d{6}$/.test(code.value)) { Z.setError(code, codeErr, true, '请输入 6 位短信验证码'); ok2 = false; }
        else Z.setError(code, codeErr, false);
        if (!ok2) return;

        setLoading(true);
        S.verify({ phone: phone.value.trim(), code: code.value.trim() })
          .then(function (user) { onSuccess(user, role); })
          .catch(function (err) { onFail(err.message); });
      }
    });

    /* 演示账号快速填入（仅 demo 模式出现，正式版自动隐藏） */
    var cfg = window.ZA_CONFIG || {};
    var hint = $('#demoHint');
    if (hint && cfg.mode === 'demo' && cfg.demoAccounts && cfg.demoAccounts.length) {
      hint.hidden = false;
      $$('[data-demo]', hint).forEach(function (link) {
        link.addEventListener('click', function (e) {
          e.preventDefault();
          var role = link.dataset.demo;
          var acc = cfg.demoAccounts.filter(function (x) { return x.role === role; })[0];
          if (!acc) return;
          setRole(role);

          var targetMode = acc.email ? 'email' : 'phone';
          $$('.tab', $('#loginTabs')).forEach(function (t) {
            if (t.dataset.mode === targetMode) t.click();
          });

          if (acc.email) { email.value = acc.email; password.value = acc.password; }
          else { phone.value = acc.phone; code.value = '123456'; }
          Z.toast('已填入' + (role === 'teacher' ? '教师' : '学生') + '演示账号，点击「登录」即可', 'ok');
        });
      });
    }

    renderSub();
  }

  /* ---------------- 视图切换 ---------------- */
  function showLogin(opts) {
    loginView.hidden = false;
    mainView.hidden = true;
    barRight.style.visibility = 'hidden';
    var tag = $('.role-tag');
    if (tag) tag.hidden = true;          // 未登录不显示「学生端 / 教师端」
    document.title = '登录 · 知安课程智能体';
    if (opts && opts.role) setRole(opts.role);
    if (opts && opts.account) {
      if (Z.isEmail(opts.account)) { email.value = opts.account; }
      else { phone.value = opts.account; }
    }
    if (opts && opts.toast) Z.toast(opts.toast.text, opts.toast.type);
    if (!opts || !opts.keepFocus) email.focus();
  }

  function showMain() {
    loginView.hidden = true;
    mainView.hidden = false;
    barRight.style.visibility = '';
    var tag = $('.role-tag');
    if (tag) tag.hidden = false;
    document.title = '知安 · 课程智能体';
  }

  /* ---------------- 启动 ---------------- */
  async function boot() {
    loginView = $('#loginView');
    mainView = $('#mainView');
    barRight = $('.bar-right');
    roleSeg = $('#roleSeg'); subText = $('#subText'); registerLink = $('#registerLink');
    form = $('#loginForm'); submitBtn = $('#submitBtn');
    email = $('#email'); password = $('#password'); phone = $('#phone'); code = $('#code');
    emailErr = $('#emailErr'); passwordErr = $('#passwordErr'); phoneErr = $('#phoneErr'); codeErr = $('#codeErr');

    await S.ready;          // 等演示账号种子写完再判登录态
    if (window.Backend) {   // 探测课程服务器：在线则账密/资料/模型全走后端
      await Backend.detect();
      if (Backend.online) {
        var ab = document.getElementById('assetsBtn');
        if (ab) ab.hidden = false;
      }
    }
    bind();

    var session = S.session();
    if (session && session.role) {
      showMain();
      window.ZAHome.enter(session);
      return;
    }

    // 从注册页回跳：welcome / pending / email / role
    var preRole = Z.query('role');
    var preAccount = Z.query('email');
    var toast = null;
    if (Z.query('welcome')) toast = { text: '注册成功，请使用新账号登录', type: 'ok' };
    if (Z.query('pending')) toast = { text: '注册已提交，教师账号需管理员审核后方可登录' };

    showLogin({ role: preRole, account: preAccount, toast: toast });
  }

  window.ZAGate = {
    boot: boot,
    showLogin: showLogin,
    showMain: showMain,
    setRole: setRole
  };
})();
