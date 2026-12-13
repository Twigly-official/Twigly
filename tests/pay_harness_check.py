"""Local check for dist/pay/ using tests/pay-harness.html (fake fetch + fake PortOne SDK).

Usage: python tests/pay_harness_check.py [path-to-msedge-or-chrome]
Starts a local static server on 127.0.0.1, renders each scenario with headless Edge/Chrome
(--screenshot, result POSTed back) and checks the resulting screen state. No real payment or API call is made.
"""
import http.server, json, os, subprocess, sys, threading, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BROWSERS = [r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
ID = "twigly-3f2b8c1e-8a4d-4c2b-9f1e-0123456789ab"
DONE = "결제가 완료됐어요"
KEY = "twigly.pay.buyer.v1"
SAVED = {"name": "김저장", "phone": "01098765432", "email": "saved@example.com"}
EMPTY = {"name": "", "phone": "", "email": "", "remember": False}


def writes(r):
    return [op for op in r["storageOps"] if op.startswith("set")]


def only(view):
    return lambda r: r["visible"] == [view]


def notice(state, title=None):
    return lambda r: r["visible"] == ["pay-notice"] and r["noticeState"] == state and (title is None or r["noticeTitle"] == title)


def calls(path_prefix):
    return lambda r: [c for c in r["calls"] if c["path"].startswith(path_prefix)]


def complete_bodies_only_payment_id(r):
    return all(json.loads(c["body"]) == {"payment_id": ID} for c in calls("complete")(r))


CHECKS = {
    "invalid-missing": [notice("invalid"), lambda r: not r["calls"]],
    "invalid-format": [notice("invalid"), lambda r: not r["calls"]],
    "invalid-upper": [notice("invalid"), lambda r: not r["calls"]],
    "pending": [only("pay-checkout"), lambda r: r["amount"] == "1,900원", lambda r: r["orderName"] == "Twigly 새 위젯 뽑기 1회",
                lambda r: "12월 8일" in r["expires"] and "오후 3:15" in r["expires"], lambda r: r["buttonsDisabled"] == [True, True],
                lambda r: r["calls"][0]["method"] == "GET" and r["calls"][0]["headers"] is None and r["calls"][0]["credentials"] == "omit",
                lambda r: r["calls"][0]["path"] == f"checkout?payment_id={ID}", lambda r: r["focused"] == "pay-checkout-heading",
                lambda r: r["restored"] == EMPTY and not r["stored"] and not writes(r),
                lambda r: "709-06-03877" in r["footerBusiness"] and "트위글리" in r["footerBusiness"] and r["footerToggleVisible"]],
    "paid": [notice("done", DONE), lambda r: "앱으로 돌아가면 뽑기가 시작돼요" in r["noticeText"], lambda r: not r["retryVisible"]],
    "fulfilled": [notice("done", DONE)],
    "expired": [notice("expired"), lambda r: "앱에서 다시 시도" in r["noticeText"]],
    "expired-clock": [notice("expired")],
    "refund-required": [notice("refund_required"), lambda r: "전액 환불" in r["noticeText"]],
    "refunded": [notice("refunded"), lambda r: "환불" in r["noticeText"]],
    "not-found": [notice("not_found")],
    "unavailable": [notice("unavailable"), lambda r: r["retryVisible"]],
    "checkout-transient": [only("pay-checkout"), lambda r: len(r["calls"]) == 3 and r["sleeps"] == 2],
    "checkout-bad-body": [notice("error")],
    "card-success": [notice("done", DONE), lambda r: r["disabledAfterConsent"] == [False, False], lambda r: len(r["payments"]) == 1, lambda r: len(calls("complete")(r)) == 1,
                     complete_bodies_only_payment_id,
                     lambda r: {k: r["payments"][0][k] for k in ("storeId", "channelKey", "paymentId", "orderName", "totalAmount", "currency", "payMethod")}
                     == {"storeId": "store-test-fake", "channelKey": "channel-key-test-fake", "paymentId": ID, "orderName": "Twigly 새 위젯 뽑기 1회",
                         "totalAmount": 1900, "currency": "KRW", "payMethod": "CARD"},
                     lambda r: r["payments"][0]["customer"] == {"fullName": "김테스트", "phoneNumber": "01012345678", "email": "buyer@example.com"},
                     lambda r: r["payments"][0]["redirectUrl"] == f"https://twigly-official.github.io/Twigly/pay/?payment_id={ID}"],
    "easy-cancel": [only("pay-checkout"), lambda r: len(r["payments"]) == 1 and r["payments"][0]["payMethod"] == "EASY_PAY",
                    lambda r: len(calls("complete")(r)) == 1, complete_bodies_only_payment_id, lambda r: "다시 시도" in r["error"],
                    lambda r: r["buttonsDisabled"] == [False, False],
                    lambda r: "사용자가" not in r["error"]],
    "buyer-missing": [only("pay-checkout"), lambda r: not r["payments"], lambda r: "이름" in r["error"], lambda r: r["focused"] == "pay-name"],
    "buyer-bad-phone": [only("pay-checkout"), lambda r: not r["payments"], lambda r: "휴대폰" in r["error"]],
    "no-consent": [only("pay-checkout"), lambda r: not r["payments"], lambda r: r["disabledAfterConsent"] == [True, True],
                   lambda r: r["buttonsDisabled"] == [True, True]],
    "complete-retry": [notice("done", DONE), lambda r: len(calls("complete")(r)) == 3, complete_bodies_only_payment_id],
    "complete-failed": [notice("failed"), lambda r: r["retryVisible"] and r["retryLabel"] == "다시 결제하기"],
    "complete-down": [notice("error"), lambda r: len(calls("complete")(r)) == 4, lambda r: r["retryVisible"] and r["retryLabel"] == "다시 확인"],
    "complete-mismatch": [notice("mismatch"), lambda r: len(calls("complete")(r)) == 1, lambda r: not r["retryVisible"]],
    "complete-refund": [notice("refund_required")],
    "redirect-pending": [only("pay-loading"), lambda r: "이동" in r["loadingText"], lambda r: not calls("complete")(r)],
    "return-success": [notice("done", DONE), lambda r: r["replaced"] == [f"?payment_id={ID}"], lambda r: [c["path"] for c in r["calls"]] == ["complete"],
                       complete_bodies_only_payment_id],
    "return-fail": [only("pay-checkout"), lambda r: [c["path"] for c in r["calls"]] == ["complete", f"checkout?payment_id={ID}"], lambda r: "다시 시도" in r["error"], lambda r: "취소" in r["error"],
                    lambda r: r["replaced"] == [f"?payment_id={ID}"]],
    "easy-cancel-but-paid": [notice("done", DONE), lambda r: len(calls("complete")(r)) == 1],
    "return-fail-but-paid": [notice("done", DONE), lambda r: [c["path"] for c in r["calls"]] == ["complete"]],
    "return-mismatch": [notice("invalid"), lambda r: not r["calls"]],
    "sdk-fail": [only("pay-checkout"), lambda r: "불러오지 못했어요" in r["error"], lambda r: r["buttonsDisabled"] == [False, False]],
    # "Remember in this browser" (opt-in, default off, saved only after validation passes).
    "remember-default": [notice("done", DONE), lambda r: r["restored"] == EMPTY, lambda r: not r["stored"] and not writes(r), lambda r: len(r["payments"]) == 1],
    "remember-save": [notice("done", DONE), lambda r: writes(r) == [f"set:{KEY}"],
                      lambda r: json.loads(r["stored"][KEY]) == {"name": "김테스트", "phone": "01012345678", "email": "buyer@example.com"},
                      lambda r: all(c["body"] is None or "buyer@example.com" not in c["body"] for c in r["calls"])],
    "remember-invalid-no-save": [only("pay-checkout"), lambda r: not r["payments"], lambda r: not r["stored"] and not writes(r)],
    "remember-no-consent-no-save": [only("pay-checkout"), lambda r: not r["payments"], lambda r: not r["stored"] and not writes(r)],
    "remember-prefill": [only("pay-checkout"), lambda r: r["restored"] == {**SAVED, "remember": True}, lambda r: r["stored"] == {KEY: json.dumps(SAVED, ensure_ascii=False, separators=(",", ":"))},
                         lambda r: not writes(r)],
    "remember-prefill-pay": [notice("done", DONE), lambda r: r["payments"][0]["customer"] == {"fullName": "김저장", "phoneNumber": "01098765432", "email": "saved@example.com"},
                             lambda r: json.loads(r["stored"][KEY]) == SAVED],
    "remember-uncheck": [only("pay-checkout"), lambda r: r["restored"]["remember"] is True, lambda r: not r["rememberChecked"],
                         lambda r: not r["stored"] and f"remove:{KEY}" in r["storageOps"], lambda r: r["fields"]["email"] == "saved@example.com"],
    "remember-corrupt": [only("pay-checkout"), lambda r: r["restored"] == EMPTY, lambda r: not r["stored"] and f"remove:{KEY}" in r["storageOps"]],
    "remember-bad-shape": [only("pay-checkout"), lambda r: r["restored"] == EMPTY, lambda r: not r["stored"] and f"remove:{KEY}" in r["storageOps"]],
    "remember-storage-throws": [notice("done", DONE), lambda r: len(r["payments"]) == 1, lambda r: {"get:throw", "set:throw", "remove:throw"} <= set(r["storageOps"])],
    "remember-storage-blocked": [notice("done", DONE), lambda r: len(r["payments"]) == 1, lambda r: "access:throw" in r["storageOps"]],
}


class Handler(http.server.SimpleHTTPRequestHandler):
    results = {}

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/__pay_result":
            self.send_error(404); return
        value = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))).decode("utf-8"))
        Handler.results[value.get("scenario")] = value
        self.send_response(204); self.end_headers()


def main():
    browser = sys.argv[1] if len(sys.argv) > 1 else next((b for b in BROWSERS if os.path.exists(b)), None)
    if not browser:
        print("NOT_RUN: no Edge/Chrome found"); return 2
    shots = os.path.join(ROOT, ".cache", "pay-harness")
    os.makedirs(shots, exist_ok=True)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_address[1]
    failures = 0
    try:
        for name, checks in CHECKS.items():
            url = f"http://127.0.0.1:{port}/tests/pay-harness.html?s={name}"
            # --screenshot makes headless exit after the virtual time budget; the page POSTs its result back.
            subprocess.run([browser, "--headless=new", "--disable-gpu", "--no-first-run", "--hide-scrollbars", "--virtual-time-budget=10000",
                            "--window-size=900,1600", f"--user-data-dir={os.path.join(shots, 'profile-' + name)}",
                            f"--screenshot={os.path.join(shots, name + '.png')}", url], capture_output=True, timeout=120)
            # On Windows msedge.exe may hand off to a child and return early, so wait for the page's report.
            deadline = time.time() + 60
            while name not in Handler.results and time.time() < deadline:
                time.sleep(0.2)
            result = Handler.results.get(name)
            if not result:
                print(f"FAIL {name}: harness did not report"); failures += 1; continue
            if "harnessError" in result:
                print(f"FAIL {name}: {result['harnessError']}"); failures += 1; continue
            bad = [i for i, check in enumerate(checks) if not check(result)]
            if bad:
                failures += 1
                print(f"FAIL {name}: checks {bad} -> {json.dumps(result, ensure_ascii=False)}")
            else:
                print(f"PASS {name}")
    finally:
        server.shutdown()
    print(f"{len(CHECKS) - failures}/{len(CHECKS)} scenarios passed (screenshots: {shots})")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
