/* For Claire · 账号入口（每页右下角的小挂件）
   只做三件事：显示当前登录状态、提供登录/退出跳转、把 user 暴露给页面脚本。
   页面要同步数据时用 window.FCAccount.api(path, body)。 */
(function () {
  var state = { user: null, ready: false };

  function api(path, body, method) {
    return fetch(path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    }).then(function (r) {
      return r.json().catch(function () { return { ok: false }; });
    });
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }

  var CSS = ''
    + '.fc-acc{position:fixed;right:16px;top:14px;z-index:9999;font-family:var(--font,system-ui),sans-serif}'
    + '.fc-acc-pad{padding-right:150px}'
    + '.fc-acc-btn{display:flex;align-items:center;gap:8px;height:38px;padding:0 14px;border-radius:999px;'
    + 'border:1px solid rgba(31,42,35,.12);background:rgba(255,255,255,.92);color:#1f2a23;'
    + 'font-size:13.5px;cursor:pointer;box-shadow:0 6px 20px rgba(16,40,28,.12);backdrop-filter:blur(8px);transition:all .18s}'
    + '.fc-acc-btn:hover{border-color:#16a34a;color:#15803d;transform:translateY(-1px)}'
    + '.fc-acc-dot{width:7px;height:7px;border-radius:50%;background:#16a34a}'
    + '.fc-acc-name{max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
    + '.fc-acc-menu{position:absolute;right:0;top:46px;min-width:150px;padding:6px;border-radius:14px;'
    + 'border:1px solid rgba(31,42,35,.10);background:#fff;box-shadow:0 14px 34px rgba(16,40,28,.16);display:none}'
    + '.fc-acc-menu.on{display:block}'
    + '.fc-acc-item{display:block;padding:9px 12px;border-radius:9px;font-size:13.5px;color:#3d4d43;'
    + 'text-decoration:none;cursor:pointer;background:none;border:0;width:100%;text-align:left;font-family:inherit}'
    + '.fc-acc-item:hover{background:#f0faf3;color:#15803d}'
    + '@media (max-width:520px){.fc-acc{right:12px;top:10px}.fc-acc-btn{height:34px;padding:0 12px;font-size:13px}'
    + '.fc-acc-pad{padding-right:104px}}';

  function mount() {
    var st = document.createElement('style');
    st.textContent = CSS;
    document.head.appendChild(st);

    var box = el('div', 'fc-acc');
    var btn = el('button', 'fc-acc-btn');
    btn.type = 'button';
    var menu = el('div', 'fc-acc-menu');
    box.appendChild(menu);
    box.appendChild(btn);
    document.body.appendChild(box);

    // 给页面自己的顶栏留出右上角的位置，避免和账号入口重叠
    var bars = document.querySelectorAll('.nav, .topbar, .mm-topbar');
    for (var i = 0; i < bars.length; i++) {
      if (!bars[i].closest('.fc-acc')) bars[i].classList.add('fc-acc-pad');
    }

    function close() { menu.classList.remove('on'); }

    function render() {
      btn.innerHTML = '';
      menu.innerHTML = '';
      if (state.user) {
        btn.appendChild(el('span', 'fc-acc-dot'));
        btn.appendChild(el('span', 'fc-acc-name', state.user.nickname || state.user.username));
        var a1 = el('a', 'fc-acc-item', '我的账号');
        a1.href = '/login?view=account';
        var a2 = el('a', 'fc-acc-item', '我的打磨历史');
        a2.href = '/login?view=history';
        var b3 = el('button', 'fc-acc-item', '退出登录');
        b3.type = 'button';
        b3.onclick = function () {
          api('/api/auth/logout', {}, 'POST').then(function () {
            state.user = null;
            render();
            if (location.pathname.indexOf('draft') >= 0 || location.pathname === '/login') location.reload();
          });
        };
        menu.appendChild(a1);
        menu.appendChild(a2);
        if (state.user.role === 'admin') {
          var aAdmin = el('a', 'fc-acc-item', '后台账号数据');
          aAdmin.href = '/admin';
          menu.appendChild(aAdmin);
        }
        menu.appendChild(b3);
      } else {
        btn.appendChild(el('span', 'fc-acc-name', '登录 / 注册'));
        btn.onclick = function () { location.href = '/login'; };
        return;
      }
      btn.onclick = function (e) {
        e.stopPropagation();
        menu.classList.toggle('on');
      };
      document.addEventListener('click', close);
    }

    render();
  }

  function boot() {
    if (location.pathname === '/login' || location.pathname === '/login.html') return;
    api('/api/auth/me').then(function (r) {
      state.user = (r && r.user) || null;
      state.ready = true;
      mount();
      window.dispatchEvent(new CustomEvent('fc:account', { detail: state.user }));
    }).catch(function () {
      state.ready = true;
    });
  }

  window.FCAccount = {
    get user() { return state.user; },
    get ready() { return state.ready; },
    api: api,
    onReady: function (fn) {
      if (state.ready) fn(state.user);
      else window.addEventListener('fc:account', function () { fn(state.user); }, { once: true });
    },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
