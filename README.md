# button

学園祭ゲーム「AI_TEACHER/EXE」の**手動討伐ボタン（係用ページ）**です。
Raspberry Pi が使えないとき、係の人が自分のスマホでこのページを開いてボタンを押すと、
「コップが倒れた」がハッカー PC に届きます。ブラウザだけで動きます（アプリ不要）。

```
係のスマホ（このページ）──POST──▶ ntfy.sh ──▶ ハッカーPC の中継プログラム（別リポジトリ）──▶ ゲーム
          ▲                                              │
          └──── SSE ◀── ntfy.sh ◀── 返事（受け付けた等）──┘
```

## ⚠ 秘密をこのリポジトリに置かない

このリポジトリは**公開**です。ntfy のトピック名は合言葉と同じで、知っている人は誰でもボタンを押せます。
**トピック名・合言葉・トークンは、コード・テスト・README・コミットメッセージ・Issue・PR に一切書かないでください。**
トピック名は URL の `#` の後ろ（サーバーには送られない部分）だけで渡し、係には QR コードで配ります。

## URL の形

```
https://ai-teacher-exe.github.io/button/#t=トピック名
```

| 項目 | 意味 | 既定 |
|---|---|---|
| `t` | トピック名（必須）。`[-_A-Za-z0-9]` の 8〜58 文字。ランダムな英数字24文字程度を推奨 | なし |
| `s` | ntfy のサーバー。`https://…` のみ（テスト用に `http://localhost` / `http://127.0.0.1` も可） | `https://ntfy.sh` |
| `cups` | ボタンの名前をカンマ区切りで 1〜12 個（各 `[A-Za-z0-9_-]` 1〜32 文字） | `cup1,cup2,cup3,cup4,cup5,cup6` |

例：`…/button/#t=XXXXXXXX&cups=cup1,cup2,cup3`

`t` などがおかしいときは「URL が正しくありません。係用の QR コードから開いてください」とだけ出て、ボタンは出ません。

## 通知の取り決め（中継プログラムと共通）

| トピック | 向き | 本文 |
|---|---|---|
| `T` | ページ → PC | `{"v":1,"type":"fall","cup":"cup3","press":"16文字の英数字"}` / `{"v":1,"type":"ping","press":"…"}` |
| `T-ack` | PC → ページ | `{"v":1,"press":"…","cup":"cup3","result":"ok"｜"stale"｜"error","detail":"…"}` / `{"v":1,"press":"…","result":"pong"}` |

- 送信に失敗（通信エラー・5xx）したら、**同じ press ID・同じ本文のまま** 0.5→1→2→4→5→5… 秒の間隔で最大30秒送り直します。中継プログラムは press ID で重複を除いてください。
- 429 は「送信の回数制限に達しました」と出し、`Retry-After` があればその秒数待って送り直します（30秒以内）。
- 送れてから10秒以内に返事がなければ「PC から返事がありません」。あとから返事が来れば表示を更新します。
- 返事は `EventSource("{s}/{T}-ack/sse")` で受け取り、自分が送った press ID 以外は無視します。
  切れたとき・画面がスリープから戻ったときは `?since=最後に受け取ったメッセージID` 付きでつなぎ直し、切れていた間の返事も受け取ります。

## 画面

- 上部：PC の状態（最後に返事が来た時刻）と「接続テスト」（pong が来れば緑、10秒来なければ赤）
- コップのボタン（スマホ幅で2列、PC 幅で3列）。一度送ったボタンは、3秒以内にもう一度押したときだけ再送します
- 「表示をリセット（次のゲーム用）」：表示だけ未送信に戻します。何も送りません
- 「QR を表示（係の交代用）」：今開いている URL を QR コードで表示します。次の係の人に読み取ってもらいます
- ログ（最新20行）

トピック名は画面にもログにも出しません（QR の中だけ）。

| スマホ幅（390px） | PC 幅（1280px） | QR |
|---|---|---|
| ![スマホ幅](docs/screenshots/page-390.png) | ![PC 幅](docs/screenshots/page-1280.png) | ![QR](docs/screenshots/qr-390.png) |

（スクリーンショットはテスト用のトピックで撮ったものです）

## ファイル

| ファイル | 内容 |
|---|---|
| `index.html` | ページ本体（HTML・CSS・JS を1ファイル） |
| `qrcode.js` | QR コードを作るライブラリ [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4（MIT、無改変で同梱） |
| `LICENSE-qrcode.txt` | 上のライブラリのライセンス |
| `tests/fake_ntfy.py` | テスト用の偽の ntfy サーバー（Python 標準ライブラリのみ） |
| `tests/button.test.js` | 自動テスト（Node の `node:test` ＋ Playwright） |
| `docs/screenshots/` | README 用のスクリーンショット |

外部の CDN やフォントは読み込みません。

## テストのやり方

本物の ntfy.sh は使わず、ローカルの偽の ntfy（`tests/fake_ntfy.py`）で確かめます。

必要なもの：Python 3、Node.js 18 以上、Playwright（Chromium 入り）。

```bash
cd tests
```

```bash
npm install
```

Playwright が入っていなければ：

```bash
npm install --no-save playwright && npx playwright install chromium
```

```bash
npm test
```

約80秒かかります（「返事なし10秒」「30秒送れない」を実際に待つため）。
`tests/screenshots/` にスクリーンショット（390×844 と 1280×800、QR）が保存されます。

偽の ntfy だけを動かして手で試すこともできます：

```bash
python3 tests/fake_ntfy.py --port 8090
```

別の端末で `python3 -m http.server 8000` を動かし、ブラウザで
`http://127.0.0.1:8000/#t=testtopic12345&s=http://127.0.0.1:8090` を開きます。返事は次のように流せます：

```bash
curl -X POST localhost:8090/_ctl/publish -d '{"topic":"testtopic12345-ack","message":"{\"v\":1,\"press\":\"…\",\"cup\":\"cup1\",\"result\":\"ok\"}"}'
```

送られた内容は `curl localhost:8090/_ctl/posts` で見られます。
