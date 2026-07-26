// popup.js
const startBtn = document.getElementById("startBtn");
const cancelBtn = document.getElementById("cancelBtn");
const statusEl = document.getElementById("status");
const progressWrap = document.getElementById("progressWrap");
const progressBar = document.getElementById("progressBar");

const hideFixedEl = document.getElementById("hideFixed");
const delayMsEl = document.getElementById("delayMs");
const overlapRatioEl = document.getElementById("overlapRatio");
const maxShotsEl = document.getElementById("maxShots");

const STORAGE_KEY = "pdfCaptureOptions";

function setStatus(text, kind) {
  statusEl.textContent = text || "";
  statusEl.classList.remove("error", "success");
  if (kind) statusEl.classList.add(kind);
}

function setRunning(running) {
  startBtn.disabled = running;
  cancelBtn.hidden = !running;
  progressWrap.hidden = !running;
  if (!running) progressBar.style.width = "0%";
}

async function loadOptions() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const opts = stored[STORAGE_KEY] || {};
  if (typeof opts.hideFixed === "boolean") hideFixedEl.checked = opts.hideFixed;
  if (typeof opts.delayMs === "number") delayMsEl.value = opts.delayMs;
  if (typeof opts.overlapRatio === "number") overlapRatioEl.value = opts.overlapRatio;
  if (typeof opts.maxShots === "number") maxShotsEl.value = opts.maxShots;
}

function getOptions() {
  return {
    hideFixed: hideFixedEl.checked,
    delayMs: Number(delayMsEl.value) || 400,
    overlapRatio: Number(overlapRatioEl.value) || 0.08,
    maxShots: Number(maxShotsEl.value) || 500,
  };
}

async function saveOptions(opts) {
  await chrome.storage.local.set({ [STORAGE_KEY]: opts });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.target !== "popup" || msg.type !== "PROGRESS") return;

  switch (msg.status) {
    case "capturing": {
      setStatus(`スクロールしながら撮影中... (${msg.shots}枚目)`);
      const ratio = msg.scrollHeight ? Math.min(1, msg.scrollY / msg.scrollHeight) : 0;
      progressBar.style.width = `${Math.max(5, Math.round(ratio * 90))}%`;
      break;
    }
    case "building_pdf":
      setStatus(`PDFを生成中... (${msg.shots}枚を結合)`);
      progressBar.style.width = "95%";
      break;
    case "downloading":
      setStatus("ダウンロード中...");
      progressBar.style.width = "98%";
      break;
    case "done":
      setStatus(`保存しました: ${msg.filename}`, "success");
      progressBar.style.width = "100%";
      setRunning(false);
      break;
    case "error":
      setStatus(`エラー: ${msg.error}`, "error");
      setRunning(false);
      break;
  }
});

startBtn.addEventListener("click", async () => {
  const options = getOptions();
  await saveOptions(options);

  setRunning(true);
  setStatus("開始しています...");
  progressBar.style.width = "3%";

  try {
    const res = await chrome.runtime.sendMessage({
      target: "service-worker",
      type: "START_CAPTURE",
      options,
    });
    if (!res || !res.ok) {
      setStatus(`エラー: ${res && res.error ? res.error : "不明なエラー"}`, "error");
      setRunning(false);
    }
    // 成功時のUI更新は PROGRESS(done) メッセージ側で行う
  } catch (e) {
    setStatus(`エラー: ${e && e.message ? e.message : e}`, "error");
    setRunning(false);
  }
});

cancelBtn.addEventListener("click", async () => {
  try {
    await chrome.runtime.sendMessage({ target: "service-worker", type: "CANCEL_CAPTURE" });
    setStatus("キャンセルしています...");
  } catch (e) {
    // ignore
  }
});

(async () => {
  await loadOptions();
  try {
    const res = await chrome.runtime.sendMessage({ target: "service-worker", type: "GET_STATUS" });
    if (res && res.running) {
      setRunning(true);
      setStatus("キャプチャ実行中...");
    }
  } catch (e) {
    // service workerが未起動などの場合は無視
  }
})();
