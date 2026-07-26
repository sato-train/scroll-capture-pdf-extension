# scroll-capture-pdf-extension

表示中のWebページを**スクロールしながらキャプチャし、1つのPDFファイルとして保存する** Chrome拡張機能(Manifest V3)です。

`scroll-capture`(Playwright + sharp によるNode.jsツール)と同じ「スクロール→撮影→結合」というコンセプトを、Chrome拡張機能のAPIだけで実現したものです。

## 特徴

- ツールバーのアイコンをクリックするだけで、今開いているページ全体をPDF化してダウンロードします。
- 固定(`position: fixed`)/追従(`position: sticky`)ヘッダー・フッターを撮影中だけ一時的に非表示にするオプション。
- スクロール時の重複率、待機時間(lazy load対策)、最大撮影枚数を調整可能。
- 無限スクロールページにもある程度対応(高さが変化しなくなったら自動終了)。
- 非常に長いページはPDF仕様の1ページ最大サイズ(14400pt)を超える場合、自動的に複数ページに分割します。

## 仕組み

| ステップ | 使用API |
|---|---|
| ページ情報取得・スクロール制御・固定要素の一時非表示 | Content Script (`content-script.js`) |
| 表示領域のスクリーンショット撮影 | `chrome.tabs.captureVisibleTab()` |
| 撮影した画像を1つのPDFに結合 | [jsPDF](https://github.com/parallax/jsPDF) (Offscreen Document内で実行) |
| PDFファイルの保存 | `chrome.downloads.download()` |

`chrome.tabs.captureVisibleTab()` は「表示中のビューポート」しか撮影できないため、Playwright版と同様にスクロール→撮影を繰り返す方式を採用しています。また Manifest V3 の Service Worker には DOM がなく `Image`/`canvas` や `URL.createObjectURL` が使えないため、PDF生成処理は `chrome.offscreen` APIで作成した非表示ドキュメント内で実行しています。

## インストール方法(開発者モード)

1. このリポジトリをクローンまたはダウンロードします。
2. Chromeで `chrome://extensions` を開きます。
3. 右上の「デベロッパーモード」をONにします。
4. 「パッケージ化されていない拡張機能を読み込む」をクリックし、`pdf-capture-extension` フォルダ(このREADMEがあるフォルダ)を選択します。
5. ツールバーに拡張機能のアイコンが表示されます。

## 使い方

1. PDF化したいWebページ(http/https)を開きます。
2. 拡張機能のアイコンをクリックしてポップアップを開きます。
3. 必要に応じてオプションを調整します。
   - **固定ヘッダー/フッターを撮影中だけ非表示にする**: チェックすると `position: fixed`/`sticky` の要素を撮影中のみ隠します。
   - **待機時間 (ms)**: スクロール後、次の撮影までの待機時間。遅延読み込み(lazy load)が多いページでは大きくしてください。
   - **重複率**: スクロール時に前の撮影領域とどれだけ重ねるか(0〜0.9)。継ぎ目のズレ対策です。
   - **最大撮影枚数**: 無限スクロールページなどで撮影が終わらない場合の上限。
4. 「PDFとして保存する」をクリックすると、スクロールしながら撮影が始まり、完了すると `ダウンロード/PageToPDF/` フォルダにPDFが保存されます。

## 制限事項

- `chrome.tabs.captureVisibleTab()` は1秒に2回までの呼び出し制限があるため、撮影には多少時間がかかります(ページの長さに比例)。
- PDFの中身は画像です。テキスト選択やテキスト検索はできません(「見た目そのまま」を優先する方式のため)。テキスト選択可能なPDFが必要な場合は、ブラウザ標準の印刷機能(`Ctrl/Cmd+P` → PDFに保存)をご利用ください。
- `chrome://` などブラウザ内部ページ、拡張機能ストアページ、PDFビューア表示中のページはキャプチャできません。
- 非常に横に長い/複雑なレイアウトのページでは、まれにスクロール位置と撮影のタイミングがずれることがあります。

## ライセンス

MIT License. 同梱の [jsPDF](https://github.com/parallax/jsPDF) (`lib/jspdf.umd.min.js`) もMITライセンスです。
