// ======================================================================
// 手動討伐ボタンのページの自動テスト
// ======================================================================
// 偽の ntfy（tests/fake_ntfy.py）とページ配信用のサーバーを立ち上げ、
// Playwright の Chromium でページを開いて確かめる。
// 実行：cd tests && npm install && npm test
//
// ページとサーバーはポート違いの別オリジン（どちらも 127.0.0.1）にして、
// 本番と同じく CORS を通ることも確かめる。

const { test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const TOPIC = "testtopic12345";
const SHOTS = path.join(__dirname, "screenshots");

let pageErrors = [];
let ntfy, site, ntfyPort, sitePort, browser, ctx, page;

// ======================================================================
// 準備
// ======================================================================
function startProc(args, cwd, re) {
  return new Promise((resolve, reject) => {
    const p = spawn("python3", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    const onData = (d) => {
      buf += d.toString();
      const m = re.exec(buf);
      if (m) resolve({ proc: p, port: Number(m[1]) });
    };
    p.stdout.on("data", onData);
    p.stderr.on("data", onData);
    p.on("exit", (code) => reject(new Error("起動できません: " + args.join(" ") + " " + code + " " + buf)));
  });
}

async function freePort() {
  const net = require("node:net");
  return new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); });
  });
}

before(async () => {
  const n = await startProc([path.join(__dirname, "fake_ntfy.py")], __dirname, /PORT (\d+)/);
  ntfy = n.proc; ntfyPort = n.port;
  const port = await freePort();
  const s = await startProc(["-u", "-m", "http.server", String(port), "--bind", "127.0.0.1"], ROOT, /port (\d+)/i);
  site = s.proc; sitePort = s.port;
  browser = await chromium.launch();
  fs.mkdirSync(SHOTS, { recursive: true });
});

after(async () => {
  if (browser) await browser.close();
  if (ntfy) ntfy.kill();
  if (site) site.kill();
});

beforeEach(async () => {
  await ctl("POST", "reset", {});
  ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  page = await ctx.newPage();
  pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
});

afterEach(async () => {
  if (ctx) await ctx.close();
  assert.deepEqual(pageErrors, [], "ページで JavaScript のエラー");
});

// ======================================================================
// 道具
// ======================================================================
const NTFY = () => "http://127.0.0.1:" + ntfyPort;
const pageUrl = (hash) => "http://127.0.0.1:" + sitePort + "/index.html#" + hash;
const goodHash = () => "t=" + TOPIC + "&s=" + NTFY();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ctl(method, cmd, body) {
  const url = NTFY() + "/_ctl/" + cmd;
  const res = await fetch(url, method === "GET" ? {} : { method, body: JSON.stringify(body) });
  return res.json();
}
const posts = (topic = TOPIC) => ctl("GET", "posts?topic=" + topic);
const attempts = (topic = TOPIC) => ctl("GET", "attempts?topic=" + topic);
const ack = (obj) => ctl("POST", "publish", { topic: TOPIC + "-ack", message: JSON.stringify(obj) });

async function waitFor(fn, ms = 5000, what = "条件") {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(100);
  }
  throw new Error(what + " を待ちましたが満たされません: " + JSON.stringify(last));
}

async function openGood(hash = goodHash()) {
  await page.goto(pageUrl(hash));
  await waitFor(async () => (await ctl("GET", "subscribers?topic=" + TOPIC + "-ack")).count >= 1, 5000, "SSE の接続");
}

const cup = (name) => page.locator(`.cup[data-cup="${name}"]`);
const cupState = (name) => cup(name).getAttribute("data-state");
const cupStatus = (name) => cup(name).locator(".status").textContent();

async function waitState(name, state, ms = 5000) {
  await waitFor(async () => (await cupState(name)) === state, ms, `${name} が ${state}`);
}

async function pressAndGetPost(name, nBefore = 0) {
  await cup(name).click();
  const ps = await waitFor(async () => { const p = await posts(); return p.length > nBefore ? p : null; }, 5000, "POST");
  return JSON.parse(ps[ps.length - 1].body);
}

// ======================================================================
// 1. URL の確認
// ======================================================================
test("1. t がない・形が違う URL ではボタンが出ない", async () => {
  const bad = [
    "",
    "s=" + NTFY(),
    "t=short",
    "t=bad!topic12345",
    "t=" + "a".repeat(59),
    "t=" + TOPIC + "&s=http://example.com",
    "t=" + TOPIC + "&s=javascript:alert(1)",
    "t=" + TOPIC + "&cups=" + Array.from({ length: 13 }, (_, i) => "c" + i).join(","),
    "t=" + TOPIC + "&cups=cup1,cu%20p2",
  ];
  for (const h of bad) {
    await page.goto("about:blank");
    await page.goto(pageUrl(h));
    await page.waitForSelector("#badUrl:not([hidden])");
    assert.equal(await page.locator(".cup").count(), 0, h);
    assert.equal(await page.locator("#app").isVisible(), false, h);
    assert.equal((await page.locator("#badUrl").textContent()).trim(),
      "URL が正しくありません。係用の QR コードから開いてください");
  }
  // 正しい URL では6個、cups 指定ではその数
  await page.goto("about:blank");
  await page.goto(pageUrl(goodHash()));
  assert.equal(await page.locator(".cup").count(), 6);
  await page.goto("about:blank");
  await page.goto(pageUrl(goodHash() + "&cups=red,blue"));
  assert.equal(await page.locator(".cup").count(), 2);
});

// ======================================================================
// 2〜3. 送信と ok の返事
// ======================================================================
test("2〜3. 押すと正しい JSON が1回 POST され、自分の ok で受付OK・他人の返事では変わらない", async () => {
  await openGood();
  const body = await pressAndGetPost("cup3");
  assert.deepEqual(Object.keys(body).sort(), ["cup", "press", "type", "v"]);
  assert.equal(body.v, 1);
  assert.equal(body.type, "fall");
  assert.equal(body.cup, "cup3");
  assert.match(body.press, /^[A-Za-z0-9]{16}$/);
  await waitState("cup3", "waiting");
  await sleep(500);
  const ps = await posts();
  assert.equal(ps.length, 1);
  assert.equal(ps[0].body, JSON.stringify(body)); // 1行の JSON

  // 別の press ID の返事では変わらない
  await ack({ v: 1, press: "XXXXXXXXXXXXXXXX", cup: "cup3", result: "ok" });
  await sleep(700);
  assert.equal(await cupState("cup3"), "waiting");
  assert.match(await page.locator("#pcLast").textContent(), /まだありません/);

  await ack({ v: 1, press: body.press, cup: "cup3", result: "ok" });
  await waitState("cup3", "ok");
  assert.match(await cupStatus("cup3"), /^PC 受付OK \d\d:\d\d:\d\d$/);
  assert.match(await page.locator("#pcLast").textContent(), /最後の返事：\d\d:\d\d:\d\d/);
  // 他のボタンは未送信のまま
  assert.equal(await cupState("cup1"), "idle");
});

// ======================================================================
// 4. stale / error / 返事なし
// ======================================================================
test("4. stale・error・返事なし（10秒）の表示。その後の返事で更新される", async () => {
  await openGood();
  const b1 = await pressAndGetPost("cup1");
  const b2 = await pressAndGetPost("cup2", 1);
  const b4 = await pressAndGetPost("cup4", 2);
  await ack({ v: 1, press: b1.press, cup: "cup1", result: "stale" });
  await ack({ v: 1, press: b2.press, cup: "cup2", result: "error", detail: "ERR unknown_cup" });
  await waitState("cup1", "stale");
  await waitState("cup2", "error");
  assert.match(await cupStatus("cup1"), /古いため無視/);
  assert.equal(await cupStatus("cup2"), "エラー：ERR unknown_cup");

  await waitState("cup4", "waiting");
  await sleep(9000);
  assert.equal(await cupState("cup4"), "waiting"); // まだ10秒たっていない
  await waitState("cup4", "noreply", 3000);
  assert.equal(await cupStatus("cup4"), "PC から返事がありません");

  await ack({ v: 1, press: b4.press, cup: "cup4", result: "ok" });
  await waitState("cup4", "ok");
});

// ======================================================================
// 5. 送り直し
// ======================================================================
test("5a. 5xx・接続エラーの間は同じ press ID で送り直し、記録は1回分だけ", async () => {
  await openGood();
  await ctl("POST", "fail", { count: 3, status: 500 });
  await cup("cup5").click();
  await waitFor(async () => (await cupState("cup5")) === "retrying", 3000, "送り直し中");
  const ps = await waitFor(async () => { const p = await posts(); return p.length ? p : null; }, 10000, "POST");
  await sleep(1500);
  const att = await attempts();
  assert.equal(att.length, 4);
  assert.deepEqual(att.map((a) => a.status), [500, 500, 500, 200]);
  assert.equal(new Set(att.map((a) => a.body)).size, 1, "本文（press ID）は毎回同じ");
  assert.equal((await posts()).length, 1);
  await waitState("cup5", "waiting");
  const body = JSON.parse(ps[0].body);
  await ack({ v: 1, press: body.press, cup: "cup5", result: "ok" });
  await waitState("cup5", "ok");

  // 接続が切れる（ネットワークエラー）場合も同じ
  await ctl("POST", "reset", {});
  await page.reload();
  await waitFor(async () => (await ctl("GET", "subscribers?topic=" + TOPIC + "-ack")).count >= 1);
  await ctl("POST", "fail", { count: 2, status: 0 });
  await cup("cup6").click();
  await waitFor(async () => (await posts()).length === 1, 10000, "POST");
  const att2 = await attempts();
  assert.ok(att2.length >= 3);
  assert.equal(new Set(att2.map((a) => a.body)).size, 1);
  await waitState("cup6", "waiting");
});

test("5b. 429 は回数制限と表示し、Retry-After のあと送り直す", async () => {
  await openGood();
  await ctl("POST", "fail", { count: 1, status: 429, retry_after: "2" });
  const t0 = Date.now();
  await cup("cup2").click();
  await waitState("cup2", "ratelimit", 3000);
  assert.match(await cupStatus("cup2"), /送信の回数制限に達しました/);
  await waitFor(async () => (await posts()).length === 1, 6000, "POST");
  assert.ok(Date.now() - t0 >= 1900, "Retry-After の2秒を待っている");
  await waitState("cup2", "waiting");
});

test("5c. 30秒送れなければ「送れませんでした（スマホの電波を確認）」", async () => {
  await openGood();
  await ctl("POST", "fail", { count: 1000, status: 503 });
  const t0 = Date.now();
  await cup("cup1").click();
  await waitState("cup1", "sendfail", 35000);
  const took = Date.now() - t0;
  assert.ok(took > 20000 && took <= 31000, "かかった時間 " + took);
  assert.equal(await cupStatus("cup1"), "送れませんでした（スマホの電波を確認）");
  const att = await attempts();
  assert.equal(new Set(att.map((a) => a.body)).size, 1);
  assert.equal((await posts()).length, 0);
});

// ======================================================================
// 6. 誤操作防止
// ======================================================================
test("6. 一度送ったボタンは3秒以内の2回目だけ再送する。リセットは何も送らない", async () => {
  await openGood();
  const b1 = await pressAndGetPost("cup3");
  await ack({ v: 1, press: b1.press, cup: "cup3", result: "ok" });
  await waitState("cup3", "ok");

  await cup("cup3").click(); // 1回目：案内だけ
  assert.equal(await cup("cup3").locator(".hint").isVisible(), true);
  assert.equal(await cup("cup3").locator(".hint").textContent(), "もう一度押すと再送");
  await sleep(3500); // 3秒すぎた
  assert.equal(await cup("cup3").locator(".hint").isVisible(), false);
  await cup("cup3").click(); // また1回目扱い
  await sleep(500);
  assert.equal((await posts()).length, 1);
  await cup("cup3").click(); // 3秒以内の2回目 → 再送
  const ps = await waitFor(async () => { const p = await posts(); return p.length === 2 ? p : null; }, 5000, "再送");
  const b2 = JSON.parse(ps[1].body);
  assert.notEqual(b2.press, b1.press);
  await ack({ v: 1, press: b2.press, cup: "cup3", result: "ok" });
  await waitFor(async () => /（2回）$/.test(await cupStatus("cup3")), 5000, "2回の表示");

  // リセット：表示だけ未送信に戻り、何も送らない
  await page.locator("#resetBtn").click();
  await sleep(500);
  assert.equal(await cupState("cup3"), "idle");
  assert.equal((await attempts()).length, 2);
  // リセット後は1回押しで送る
  await pressAndGetPost("cup3", 2);
});

// ======================================================================
// 7. 接続テスト
// ======================================================================
test("7a. 接続テスト：pong で緑", async () => {
  await openGood();
  await page.locator("#pingBtn").click();
  const ps = await waitFor(async () => { const p = await posts(); return p.length ? p : null; }, 5000, "ping");
  const body = JSON.parse(ps[0].body);
  assert.deepEqual(Object.keys(body).sort(), ["press", "type", "v"]);
  assert.equal(body.type, "ping");
  assert.match(body.press, /^[A-Za-z0-9]{16}$/);
  assert.equal(await page.locator("#pc").getAttribute("data-state"), "testing");
  await ack({ v: 1, press: "someoneelse00000", result: "pong" });
  await sleep(500);
  assert.equal(await page.locator("#pc").getAttribute("data-state"), "testing");
  await ack({ v: 1, press: body.press, result: "pong" });
  await waitFor(async () => (await page.locator("#pc").getAttribute("data-state")) === "good", 5000, "緑");
  assert.equal(await page.locator("#pcText").textContent(), "PC とつながっています");
});

test("7b. 接続テスト：返らなければ10秒で赤", async () => {
  await openGood();
  await page.locator("#pingBtn").click();
  await sleep(9000);
  assert.equal(await page.locator("#pc").getAttribute("data-state"), "testing");
  await waitFor(async () => (await page.locator("#pc").getAttribute("data-state")) === "bad", 3000, "赤");
  assert.equal(await page.locator("#pcText").textContent(), "PC から返事がありません");
});

// ======================================================================
// 受信のつなぎ直し
// ======================================================================
test("受信が切れても、つなぎ直して切れていた間の返事を受け取る", async () => {
  await openGood();
  const b = await pressAndGetPost("cup2");
  await waitState("cup2", "waiting");
  await ctl("POST", "drop_sse", {});
  await ack({ v: 1, press: b.press, cup: "cup2", result: "ok" }); // 切れている間に届く
  await waitState("cup2", "ok", 6000);
});

test("画面がスリープから戻ったらつなぎ直す", async () => {
  await openGood();
  const before = (await ctl("GET", "subscribers?topic=" + TOPIC + "-ack")).count;
  assert.equal(before, 1);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  // つなぎ直したあとも接続は1本だけ（偽サーバーは keepalive を書くときに切断に気づく）
  await waitFor(async () => (await ctl("GET", "subscribers?topic=" + TOPIC + "-ack")).count === 1, 8000, "古い接続が閉じる");
  const b = await pressAndGetPost("cup1");
  await ack({ v: 1, press: b.press, cup: "cup1", result: "ok" });
  await waitState("cup1", "ok");
});

test("受信できないサーバーでは「返事の受信が切れています」を出す", async () => {
  const deadPort = await freePort();
  await page.goto(pageUrl("t=" + TOPIC + "&s=http://127.0.0.1:" + deadPort));
  await page.waitForSelector("#banner:not([hidden])", { timeout: 8000 });
  assert.match(await page.locator("#banner").textContent(), /返事の受信が切れています/);
});

// ======================================================================
// 8. QR コード
// ======================================================================
test("8. 「QR を表示」で QR が出て、読み取ると今の URL になる", async () => {
  await openGood();
  assert.equal(await page.locator("#qr").isVisible(), false);
  await page.locator("#qrBtn").click();
  assert.equal(await page.locator("#qr").isVisible(), true);
  await page.addScriptTag({ path: require.resolve("jsqr") });
  const decoded = await page.evaluate(() => {
    const c = document.getElementById("qrCanvas");
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height);
    const r = window.jsQR(d.data, d.width, d.height);
    return r && r.data;
  });
  assert.equal(decoded, page.url());
  assert.ok(decoded.includes("t=" + TOPIC));
  await page.screenshot({ path: path.join(SHOTS, "qr-390.png") });
  await page.locator("#qrClose").click();
  assert.equal(await page.locator("#qr").isVisible(), false);
});

// ======================================================================
// 9〜10. 画面の崩れ・トピック名を出さない
// ======================================================================
test("9〜10. スマホ幅・PC 幅のスクリーンショット、横にはみ出さない、トピック名が出ない", async () => {
  for (const [w, h, cols] of [[390, 844, 2], [1280, 800, 3]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto("about:blank");
    await ctl("POST", "reset", {});
    await openGood();
    // いろいろな状態にしておく
    const b1 = await pressAndGetPost("cup1");
    const b2 = await pressAndGetPost("cup2", 1);
    const b3 = await pressAndGetPost("cup3", 2);
    await pressAndGetPost("cup4", 3);
    await ack({ v: 1, press: b1.press, cup: "cup1", result: "ok" });
    await ack({ v: 1, press: b2.press, cup: "cup2", result: "stale" });
    await ack({ v: 1, press: b3.press, cup: "cup3", result: "error", detail: "ERR unknown_cup" });
    await page.locator("#pingBtn").click();
    const ping = await waitFor(async () => { const p = await posts(); return p.length === 5 ? p : null; });
    await ack({ v: 1, press: JSON.parse(ping[4].body).press, result: "pong" });
    await waitState("cup3", "error");
    await waitFor(async () => (await page.locator("#pc").getAttribute("data-state")) === "good");

    // 列の数
    const xs = await page.locator(".cup").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
    assert.equal(new Set(xs).size, cols, `${w}px で ${cols} 列`);
    // 横にはみ出さない
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(over <= 0, "横にはみ出し " + over);
    // ボタンは片手で押せる大きさ
    const box = await cup("cup1").boundingBox();
    assert.ok(box.height >= 120 && box.width >= 150, JSON.stringify(box));

    await page.screenshot({ path: path.join(SHOTS, `page-${w}.png`), fullPage: true });

    // トピック名が画面の文字・ログ・タイトルに出ていない（QR の中だけ）
    const text = await page.evaluate(() => document.body.innerText + "\n" + document.title + "\n" + document.body.textContent);
    assert.ok(!text.includes(TOPIC), "トピック名が画面に出ている");
    assert.ok(!text.includes(String(ntfyPort)), "サーバーの URL が画面に出ている");
    const logText = await page.locator("#log").textContent();
    assert.ok(logText.length > 0 && !logText.includes(TOPIC));
    assert.ok((await page.locator("#log li").count()) <= 20);
  }
});

test("ログは最新20行まで", async () => {
  await openGood();
  for (let i = 0; i < 15; i++) {
    await page.locator("#resetBtn").click();
  }
  await page.locator("#qrBtn").click();
  await page.locator("#qrClose").click();
  for (let i = 0; i < 10; i++) await page.locator("#resetBtn").click();
  assert.equal(await page.locator("#log li").count(), 20);
});
