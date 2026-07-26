// background.js (service worker)
// キャプチャ全体のオーケストレーション:
//  1. content-script経由でページ情報取得・スクロール制御
//  2. chrome.tabs.captureVisibleTab でスクロールごとに撮影(レート制限に注意)
//  3. 重複領域を考慮して画像リストを構築
//  4. offscreen document 上の jsPDF でPDF化
//  5. chrome.downloads.download でPDF保存

const OFFSCREEN_PATH = "offscreen.html";
const CAPTURE_INTERVAL_MS = 550; // captureVisibleTabは2回/秒制限のため余裕をもたせる

const jobs = new Map(); // tabId -> { cancelled: boolean }
const pdfWaiters = new Map(); // requestId -> {resolve, reject}

// ---------- Offscreen document 管理 ----------

let creatingOffscreen = null;

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  if (existing.length > 0) return;

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ["BLOBS"],
    justification: "スクリーンショット画像を結合してPDF(Blob)を生成するため",
  });
  await creatingOffscreen;
  creatingOffscreen = null;
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.target !== "background") return false;
  if (msg.type === "PDF_READY") {
    const waiter = pdfWaiters.get(msg.requestId);
    if (waiter) {
      pdfWaiters.delete(msg.requestId);
      waiter.resolve({ url: msg.url, filename: msg.filename });
    }
  } else if (msg.type === "PDF_ERROR") {
    const waiter = pdfWaiters.get(msg.requestId);
    if (waiter) {
      pdfWaiters.delete(msg.requestId);
      waiter.reject(new Error(msg.error));
    }
  }
  return false;
});

function buildPdfViaOffscreen(data) {
  return new Promise(async (resolve, reject) => {
    const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    pdfWaiters.set(requestId, { resolve, reject });
    try {
      await ensureOffscreenDocument();
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "BUILD_PDF",
        requestId,
        data,
      });
    } catch (e) {
      pdfWaiters.delete(requestId);
      reject(e);
    }
    // タイムアウト保護(5分)
    setTimeout(() => {
      if (pdfWaiters.has(requestId)) {
        pdfWaiters.delete(requestId);
        reject(new Error("PDF生成がタイムアウトしました"));
      }
    }, 5 * 60 * 1000);
  });
}

// ---------- content-script 通信ヘルパー ----------

async function sendToContentScript(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, {
      target: "content-script",
      ...message,
    });
  } catch (e) {
    throw new Error(
      "ページとの通信に失敗しました。ページを再読み込みしてから再試行してください。 (" +
        (e && e.message ? e.message : e) +
        ")"
    );
  }
}

async function injectContentScriptIfNeeded(tabId) {
  try {
    // すでに content-script が動いているか軽く確認
    await chrome.tabs.sendMessage(tabId, { target: "content-script", type: "GET_PAGE_INFO" });
  } catch (e) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content-script.js"],
    });
  }
}

// ---------- captureVisibleTab (レート制限対応) ----------

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function captureVisibleTabSafe(windowId, tries = 5) {
  for (let i = 0; i < tries; i++) {
    try {
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
      return dataUrl;
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      if (msg.includes("MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND") || msg.includes("quota")) {
        await sleep(500);
        continue;
      }
      throw e;
    }
  }
  throw new Error("captureVisibleTab の呼び出し回数制限を回避できませんでした");
}

// chrome.tabs.captureVisibleTab は 2回/秒 の制限があるため、
// 呼び出し間隔が最低 CAPTURE_INTERVAL_MS 空くように制御する。
let lastCaptureTime = 0;
async function throttledCapture(windowId) {
  const now = Date.now();
  const waitNeeded = CAPTURE_INTERVAL_MS - (now - lastCaptureTime);
  if (waitNeeded > 0) await sleep(waitNeeded);
  const dataUrl = await captureVisibleTabSafe(windowId);
  lastCaptureTime = Date.now();
  return dataUrl;
}

// ---------- 進捗通知 ----------

function reportProgress(tabId, payload) {
  chrome.runtime
    .sendMessage({ target: "popup", type: "PROGRESS", tabId, ...payload })
    .catch(() => {
      /* popupが閉じている場合は無視 */
    });
}

// ---------- メインキャプチャ処理 ----------

async function runCapture(tab, options) {
  const { hideFixed = false, delayMs = 400, overlapRatio = 0.08, maxShots = 500 } = options || {};
  const tabId = tab.id;
  const windowId = tab.windowId;

  const job = { cancelled: false };
  jobs.set(tabId, job);

  try {
    await injectContentScriptIfNeeded(tabId);

    const pageInfoRes = await sendToContentScript(tabId, { type: "GET_PAGE_INFO" });
    if (!pageInfoRes || !pageInfoRes.ok) {
      throw new Error(pageInfoRes && pageInfoRes.error ? pageInfoRes.error : "ページ情報の取得に失敗しました");
    }
    const pageInfo = pageInfoRes.data;
    const dpr = pageInfo.devicePixelRatio || 1;
    const viewportH = pageInfo.innerHeight;
    const viewportW = pageInfo.innerWidth;

    if (hideFixed) {
      await sendToContentScript(tabId, { type: "SET_HIDE_FIXED", enable: true });
      await sleep(100);
    }

    const overlapPx = Math.max(0, Math.min(0.9, overlapRatio)) * viewportH;
    const stepPx = Math.max(1, Math.floor(viewportH - overlapPx));

    const images = []; // { dataUrl, topPx, widthPx, heightPx } (CSS px単位)
    let currentScrollY = 0;
    let lastScrollHeight = pageInfo.scrollHeight;
    let shots = 0;
    let reachedEnd = false;

    // 先頭に戻す
    await sendToContentScript(tabId, { type: "SCROLL_TO", y: 0 });
    await sleep(delayMs);

    while (true) {
      if (job.cancelled) throw new Error("キャンセルされました");
      if (shots >= maxShots) break;

      reportProgress(tabId, { status: "capturing", shots, scrollY: currentScrollY, scrollHeight: lastScrollHeight });

      const dataUrl = await throttledCapture(windowId);

      const shotHeightPx = viewportH; // captureVisibleTabはビューポート全体を撮る
      const shotWidthPx = viewportW;

      images.push({
        dataUrl,
        topPx: currentScrollY,
        widthPx: shotWidthPx,
        heightPx: shotHeightPx,
        dpr,
      });
      shots++;

      if (reachedEnd) break; // 直前の撮影が最終フレームだった

      // スクロール実行
      const targetY = currentScrollY + stepPx;
      const scrollRes = await sendToContentScript(tabId, { type: "SCROLL_TO", y: targetY });
      if (!scrollRes || !scrollRes.ok) {
        throw new Error("スクロールに失敗しました");
      }

      await sleep(delayMs);

      const afterScrollRes = await sendToContentScript(tabId, { type: "GET_PAGE_INFO" });
      const actualScrollY = afterScrollRes && afterScrollRes.ok ? afterScrollRes.data.scrollY : targetY;
      const newScrollHeight = afterScrollRes && afterScrollRes.ok ? afterScrollRes.data.scrollHeight : lastScrollHeight;

      const reachedBottom = actualScrollY + viewportH >= newScrollHeight - 2;
      const noMove = actualScrollY <= currentScrollY;

      lastScrollHeight = newScrollHeight;

      if (noMove) {
        // スクロールが全く進まなかった = 直前と同じ位置を既に撮影済みなので、
        // 重複撮影せずここで終了する。
        break;
      }

      currentScrollY = actualScrollY;

      if (reachedBottom) {
        // 最後のフレームをまだ撮影していないため、現在位置での撮影を
        // 1回だけ追加してループを終える。
        reachedEnd = true;
      }
    }

    if (hideFixed) {
      await sendToContentScript(tabId, { type: "SET_HIDE_FIXED", enable: false });
    }

    // 元のスクロール位置に戻す(親切のため先頭に)
    await sendToContentScript(tabId, { type: "SCROLL_TO", y: 0 }).catch(() => {});

    if (images.length === 0) {
      throw new Error("キャプチャできませんでした");
    }

    // 全体の高さは最後の画像の底辺(topPx+heightPx)の最大値
    const totalHeightPx = Math.max(...images.map((im) => im.topPx + im.heightPx));
    const pageWidthPx = images[0].widthPx;

    reportProgress(tabId, { status: "building_pdf", shots });

    const { url, filename } = await buildPdfViaOffscreen({
      images: images.map(({ dataUrl, topPx, widthPx, heightPx }) => ({ dataUrl, topPx, widthPx, heightPx })),
      pageWidthPx,
      totalHeightPx,
      filenameTitle: pageInfo.title || "page",
    });

    reportProgress(tabId, { status: "downloading", shots });

    const downloadId = await chrome.downloads.download({
      url,
      filename: `PageToPDF/${filename}`,
      saveAs: false,
    });

    // ダウンロード完了後にBlob URLを解放
    const listener = (delta) => {
      if (delta.id === downloadId && delta.state && (delta.state.current === "complete" || delta.state.current === "interrupted")) {
        chrome.downloads.onChanged.removeListener(listener);
        chrome.runtime.sendMessage({ target: "offscreen", type: "REVOKE_URL", url }).catch(() => {});
      }
    };
    chrome.downloads.onChanged.addListener(listener);

    reportProgress(tabId, { status: "done", shots, filename });
    return { ok: true, filename, shots };
  } catch (e) {
    // 失敗時も固定要素表示を復元しておく
    try {
      await sendToContentScript(tabId, { type: "SET_HIDE_FIXED", enable: false });
    } catch (_) {
      /* ignore */
    }
    reportProgress(tabId, { status: "error", error: String(e && e.message ? e.message : e) });
    return { ok: false, error: String(e && e.message ? e.message : e) };
  } finally {
    jobs.delete(tabId);
  }
}

// ---------- popup からのメッセージ処理 ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== "service-worker") return false;

  if (msg.type === "START_CAPTURE") {
    (async () => {
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const tab = tabs[0];
        if (!tab) {
          sendResponse({ ok: false, error: "アクティブなタブが見つかりません" });
          return;
        }
        if (!/^https?:\/\//.test(tab.url || "")) {
          sendResponse({ ok: false, error: "このページはキャプチャできません(http/https のページのみ対応)" });
          return;
        }
        if (jobs.has(tab.id)) {
          sendResponse({ ok: false, error: "このタブは既にキャプチャ中です" });
          return;
        }
        const result = await runCapture(tab, msg.options);
        sendResponse(result);
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message ? e.message : e) });
      }
    })();
    return true; // 非同期応答
  }

  if (msg.type === "CANCEL_CAPTURE") {
    (async () => {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      if (tab && jobs.has(tab.id)) {
        jobs.get(tab.id).cancelled = true;
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: "実行中のキャプチャがありません" });
      }
    })();
    return true;
  }

  if (msg.type === "GET_STATUS") {
    (async () => {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      sendResponse({ running: !!(tab && jobs.has(tab.id)) });
    })();
    return true;
  }

  return false;
});
