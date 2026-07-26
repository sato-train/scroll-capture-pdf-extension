// content-script.js
// スクロール制御・ページ情報取得・固定/sticky要素の一時非表示を行う。
// background(service worker)からの chrome.tabs.sendMessage で呼び出される。

(() => {
  const STYLE_ID = "__pdf_capture_hide_fixed_style__";

  function getPageInfo() {
    const doc = document.documentElement;
    return {
      scrollHeight: doc.scrollHeight,
      scrollWidth: doc.scrollWidth,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      title: document.title,
      url: location.href,
    };
  }

  function scrollToY(y) {
    // ページCSSで scroll-behavior: smooth が指定されていると、
    // window.scrollTo() の反映に時間がかかり直後の位置取得がずれるため、
    // キャプチャ中は一時的に instant 挙動へ強制する。
    const html = document.documentElement;
    const prevBehavior = html.style.scrollBehavior;
    html.style.scrollBehavior = "auto";
    window.scrollTo(0, y);
    html.style.scrollBehavior = prevBehavior;
    // scrollTo は同期的に反映されないことがあるため、実測値を返す
    return {
      scrollY: window.scrollY,
      scrollHeight: document.documentElement.scrollHeight,
    };
  }

  function setHideFixed(enable) {
    const existing = document.getElementById(STYLE_ID);
    if (enable) {
      if (existing) return;
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = `
        [style*="position:fixed"],
        [style*="position: fixed"],
        [style*="position:sticky"],
        [style*="position: sticky"] {
          visibility: hidden !important;
        }
      `;
      // クラス名ベースの推測(header/nav等)は誤爆が多いため、
      // computed style で position:fixed/sticky の要素も追加で隠す。
      document.head.appendChild(style);

      // computed style ベースの厳密な非表示処理
      const all = document.querySelectorAll("body *");
      const hidden = [];
      all.forEach((el) => {
        const pos = window.getComputedStyle(el).position;
        if (pos === "fixed" || pos === "sticky") {
          hidden.push({ el, prevVisibility: el.style.visibility });
          el.style.visibility = "hidden";
        }
      });
      window.__pdf_capture_hidden_elements__ = hidden;
    } else {
      if (existing) existing.remove();
      const hidden = window.__pdf_capture_hidden_elements__ || [];
      hidden.forEach(({ el, prevVisibility }) => {
        el.style.visibility = prevVisibility;
      });
      window.__pdf_capture_hidden_elements__ = [];
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.target !== "content-script") return;
    try {
      switch (msg.type) {
        case "GET_PAGE_INFO":
          sendResponse({ ok: true, data: getPageInfo() });
          break;
        case "SCROLL_TO":
          sendResponse({ ok: true, data: scrollToY(msg.y) });
          break;
        case "SET_HIDE_FIXED":
          setHideFixed(!!msg.enable);
          sendResponse({ ok: true });
          break;
        case "GET_SCROLL_HEIGHT":
          sendResponse({
            ok: true,
            data: { scrollHeight: document.documentElement.scrollHeight },
          });
          break;
        default:
          sendResponse({ ok: false, error: "Unknown message type" });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e && e.message ? e.message : e) });
    }
    // 同期応答なので true は返さない
  });
})();
