(() => {
  if (window.__XHS_STUDIO_INJECTED__) return;
  window.__XHS_STUDIO_INJECTED__ = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const BTN_ID = 'xhs-studio-export-btn';

  const setStatus = (text) => {
    const b = document.getElementById(BTN_ID);
    if (b) b.textContent = text;
  };

  const ensureButton = () => {
    if (!document.documentElement) return;
    if (document.getElementById(BTN_ID)) return;
    const btn = document.createElement('div');
    btn.id = BTN_ID;
    btn.textContent = '导出收藏 → 工作台';
    Object.assign(btn.style, {
      position: 'fixed',
      left: '16px',
      top: '120px',
      zIndex: '2147483647',
      padding: '10px 16px',
      background: 'linear-gradient(135deg, #ff2442, #ff6b81)',
      color: '#fff',
      fontSize: '14px',
      fontWeight: '600',
      fontFamily: 'system-ui, "Microsoft YaHei", sans-serif',
      borderRadius: '999px',
      cursor: 'pointer',
      boxShadow: '0 6px 18px rgba(0, 0, 0, 0.28)',
      userSelect: 'none',
    });
    btn.addEventListener('click', onExport);
    document.documentElement.appendChild(btn);
  };

  const favoritesCount = () => {
    const st = window.__INITIAL_STATE__;
    const arr = st && st.user && st.user.notes ? st.user.notes._rawValue[1] : null;
    return arr ? arr.length : 0;
  };

  let lastPayloadCount = 0;
  const buildPayload = () => {
    const arr =
      (window.__INITIAL_STATE__ && window.__INITIAL_STATE__.user.notes._rawValue[1]) || [];
    const seen = new Set();
    const items = [];
    arr.forEach((i) => {
      if (!i || !i.noteCard || !i.xsecToken || seen.has(i.id)) return;
      seen.add(i.id);
      const nc = i.noteCard;
      items.push({
        id: i.id,
        title: nc.displayTitle || '',
        author: (nc.user && nc.user.nickname) || '',
        cover: (nc.cover && (nc.cover.urlDefault || nc.cover.urlPre)) || '',
        note_type: nc.type === 'video' ? 'video' : 'normal',
        url: 'https://www.xiaohongshu.com/discovery/item/' + i.id,
        xsec_token: i.xsecToken,
      });
    });
    lastPayloadCount = items.length;
    return JSON.stringify({ items });
  };

  const captchaVisible = () => {
    const els = [
      ...document.querySelectorAll('[class*="captcha"], [id*="captcha"], [class*="Captcha"]'),
    ];
    if (
      els.some((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 120 && r.height > 80;
      })
    ) {
      return true;
    }
    const t = document.body ? document.body.innerText : '';
    if (/拖动滑块|请完成.{0,6}验证|安全验证/.test(t)) {
      return [...document.querySelectorAll('div')].some((e) => {
        const cs = getComputedStyle(e);
        if (cs.position !== 'fixed' && cs.position !== 'absolute') return false;
        const r = e.getBoundingClientRect();
        return r.width > 200 && r.height > 100 && /拖动滑块|验证/.test(e.innerText || '');
      });
    }
    return false;
  };

  const sendPayload = async (payload, final) => {
    const CHUNK = 6000;
    const total = Math.ceil(payload.length / CHUNK);
    for (let i = 0; i < total; i++) {
      setStatus(`发送 ${i + 1}/${total}…`);
      location.href =
        'xhsstudio://export?seq=' +
        i +
        '&total=' +
        total +
        '&final=' +
        (final ? 1 : 0) +
        '&links=' +
        encodeURIComponent(payload.slice(i * CHUNK, (i + 1) * CHUNK));
      await sleep(300);
    }
  };

  async function onExport() {
    try {
      const st = window.__INITIAL_STATE__;
      const loginVisible = !!document.querySelector('.login-container, .login-modal');
      if (!st || !st.user || loginVisible) {
        setStatus('请先登录小红书');
        return;
      }
      if (!location.href.includes('tab=fav')) {
        const clickText = (txt) => {
          const el = [...document.querySelectorAll('div,span,a')].find(
            (e) => e.children.length === 0 && e.textContent.trim() === txt,
          );
          if (el) {
            el.click();
            return true;
          }
          return false;
        };
        if (!location.href.includes('/user/profile/')) {
          if (clickText('\u6211')) await sleep(4000); // 我
        }
        if (clickText('\u6536\u85cf')) await sleep(4000); // 收藏
        if (favoritesCount() === 0) {
          setStatus('请先登录并打开收藏页');
          return;
        }
      }
      const cands = [...document.querySelectorAll('div')].filter(
        (d) => d.scrollHeight > d.clientHeight + 300 && d.clientHeight > 300,
      );
      cands.sort(
        (a, b) => b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight),
      );
      const scroller = cands[0];
      const t0 = Date.now();
      let last = -1;
      let stable = 0;
      let sentLen = 0;
      for (let i = 0; i < 1200; i++) {
        if (captchaVisible()) {
          setStatus('需要验证：请在窗口里完成滑块验证…');
          const snap = buildPayload();
          if (snap && snap.length > sentLen) {
            await sendPayload(snap, false);
            sentLen = snap.length;
          }
          let waited = 0;
          while (captchaVisible() && waited < 600) {
            await sleep(2000);
            waited += 2;
          }
          if (captchaVisible()) {
            setStatus('验证未完成，先保留已加载的 ' + favoritesCount() + ' 条');
            break;
          }
          setStatus('验证通过，继续加载…');
          await sleep(2500);
        }
        setStatus(`加载收藏 ${favoritesCount()}…`);
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
        window.scrollTo(0, document.body.scrollHeight);
        await sleep(1800 + Math.random() * 1000);
        const c = favoritesCount();
        if (c === last) stable += 1;
        else stable = 0;
        last = c;
        if (stable >= 12) break; // ~25 秒没有任何新增才认为到底
        if (last === 0 && stable >= 5) break; // 一直没有内容：多半是没登录
        if (Date.now() - t0 > 20 * 60 * 1000) break; // 最多 20 分钟
      }
      const payload = buildPayload();
      if (lastPayloadCount === 0) {
        setStatus('没有找到收藏');
        return;
      }
      await sendPayload(payload, true);
      setStatus('已发送 ' + lastPayloadCount + ' 条 ✓');
    } catch (e) {
      setStatus('出错: ' + e);
    }
  }

  const boot = () => {
    if (document.documentElement) ensureButton();
    else setTimeout(boot, 300);
  };
  boot();
  setInterval(() => {
    if (document.documentElement && !document.getElementById(BTN_ID)) ensureButton();
  }, 2000);
})();
