// offscreen.js
// service worker(background.js) から送られてくる画像(dataURL)群を
// jsPDF で1つのPDFに結合し、ダウンロード可能な Blob URL を作って返す。
// jsPDF は DOM (document / Image / canvas) が必要なため offscreen document 内で実行する。

const PT_PER_PX = 72 / 96; // CSSピクセル(96dpi) -> PDFポイント(72dpi)換算
// PDF仕様上、1ページの最大サイズは 14400pt (= 200inch)。安全マージンを取って少し小さくする。
const MAX_PAGE_PT = 14000;

function safeFileName(name) {
  const cleaned = (name || "page")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 100) || "page";
}

/**
 * images: [{ dataUrl, topPx, widthPx, heightPx }, ...] (topPx: ページ先頭からの絶対Y座標, 昇順)
 * pageWidthPx: PDFの幅として使うCSSピクセル幅
 * totalHeightPx: 全体の高さ(CSSピクセル)
 */
async function buildPdf({ images, pageWidthPx, totalHeightPx, filenameTitle }) {
  const { jsPDF } = window.jspdf;

  const pageWidthPt = Math.max(1, pageWidthPx * PT_PER_PX);
  const totalHeightPt = Math.max(1, totalHeightPx * PT_PER_PX);

  // 1ページに収まるか判定
  const pageHeightPt = Math.min(MAX_PAGE_PT, totalHeightPt);
  const numPages = Math.max(1, Math.ceil(totalHeightPt / pageHeightPt));
  const orientation = pageWidthPt > pageHeightPt ? "landscape" : "portrait";

  const doc = new jsPDF({
    orientation,
    unit: "pt",
    format: [pageWidthPt, pageHeightPt],
    compress: true,
  });

  // 必要なページ数だけ確保しておく(1ページ目は自動生成済み)
  for (let p = 1; p < numPages; p++) {
    doc.addPage([pageWidthPt, pageHeightPt], orientation);
  }

  // 各画像を、それが重なる全てのページに配置する。
  // PDFページのMediaBox外に描画された部分はビューアで自動的にクリップされるため、
  // ページ境界をまたぐ画像はそのまま複数ページに同じdataURLを異なるY座標で追加すればよい。
  for (let i = 0; i < images.length; i++) {
    const item = images[i];
    const imgTopPt = item.topPx * PT_PER_PX;
    const imgHeightPt = item.heightPx * PT_PER_PX;
    const imgWidthPt = item.widthPx * PT_PER_PX;
    const imgBottomPt = imgTopPt + imgHeightPt;

    const firstPage = Math.floor(imgTopPt / pageHeightPt);
    const lastPage = Math.min(numPages - 1, Math.floor((imgBottomPt - 1) / pageHeightPt));

    for (let p = Math.max(0, firstPage); p <= lastPage; p++) {
      const pageAbsTop = p * pageHeightPt;
      const y = imgTopPt - pageAbsTop;
      doc.setPage(p + 1);
      doc.addImage(
        item.dataUrl,
        "PNG",
        0,
        y,
        imgWidthPt,
        imgHeightPt,
        undefined,
        "FAST"
      );
    }
  }

  if (filenameTitle) {
    try {
      doc.setProperties({ title: filenameTitle });
    } catch (e) {
      // ignore
    }
  }

  return doc.output("blob");
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.target !== "offscreen") return false;

  if (msg.type === "BUILD_PDF") {
    (async () => {
      try {
        const blob = await buildPdf(msg.data);
        const url = URL.createObjectURL(blob);
        chrome.runtime.sendMessage({
          target: "background",
          type: "PDF_READY",
          requestId: msg.requestId,
          url,
          filename: safeFileName(msg.data.filenameTitle) + ".pdf",
        });
      } catch (e) {
        chrome.runtime.sendMessage({
          target: "background",
          type: "PDF_ERROR",
          requestId: msg.requestId,
          error: String(e && e.message ? e.message : e),
        });
      }
    })();
    return false;
  }

  if (msg.type === "REVOKE_URL") {
    try {
      URL.revokeObjectURL(msg.url);
    } catch (e) {
      // ignore
    }
    return false;
  }
});
