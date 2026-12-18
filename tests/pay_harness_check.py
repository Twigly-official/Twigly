"""Local check for dist/pay/ using tests/pay-harness.html (fake fetch + fake PortOne SDK).

Usage: python tests/pay_harness_check.py [path-to-msedge-or-chrome]
Starts a local static server on 127.0.0.1, renders each scenario with headless Edge/Chrome
(--screenshot, result POSTed back) and checks the resulting screen state. No real payment or API call is made.
"""
import http.server, json, os, subprocess, sys, threading, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BROWSERS = [r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
# Current payment_id: twigly- + order UUID without hyphens (39 chars). KG Inicis maps PortOne paymentId to oid (1~40 chars).
ID = "twigly-3f2b8c1e8a4d4c2b9f1e0123456789ab"
ORDER_ID = "3f2b8c1e-8a4d-4c2b-9f1e-0123456789ab"
LEGACY_ID = f"twigly-{ORDER_ID}"  # older form, still accepted by the page and the server
OID_MAX = 40
assert len(ID) == 39 <= OID_MAX and ID == "twigly-" + ORDER_ID.replace("-", "")
DONE = "결제가 완료됐어요"
IN_PROGRESS = "결제가 진행 중이에요"  # checkout 409 PAYMENT_IN_PROGRESS notice title
KEY = "twigly.pay.buyer.v1"
SAVED = {"name": "김저장", "phone": "01098765432", "email": "saved@example.com"}
EMPTY = {"name": "", "phone": "", "email": "", "remember": False}
# Pre-payment wording: one draw runs right after payment, no ticket (user decision 2026-12-17, same rules as macOS).
# Examples of payments that cannot be delivered added to the refund sentence (user decision 2026-12-18).
TERMS = ("동물 위젯 뽑기 1회 1,900원입니다. 결제가 완료되면 즉시 뽑기 1회가 진행되며, "
         "디지털 콘텐츠 제공이 시작된 것으로 보아 이후 단순 변심 및 뽑기 결과에 따른 청약철회(환불)가 제한될 수 있습니다. "
         "결제 후 동물 위젯이 지급되지 않았거나 중복 결제·결제 오류가 있는 경우에는 환불을 요청할 수 있으며, 지급할 수 없는 결제(결제 전 탈퇴, 모든 위젯 보유 등)는 결제 금액 전액이 자동으로 환불됩니다. 위 내용을 확인했으며 결제에 동의합니다.")
ORDER_NAME = "동물 위젯 뽑기 1회"  # PortOne order name sent by the server (was "동물 위젯 뽑기권 1장")
NONE = {"all": False, "items": [False, False, False], "submitDisabled": True}
ALL = {"all": True, "items": [True, True, True], "submitDisabled": False}
TOTAL = 26  # characters in the catalog (pricing page "총 26종")


def odds_text(owned):
    """Expected probability cell for one character when `owned` characters are already owned."""
    left = TOTAL - owned
    pct = 100 / left
    if left == 1:
        return "1/1 · 100%"
    exact = abs(pct * 100 - round(pct * 100)) < 1e-9
    return f"1/{left} · {'' if exact else '약 '}{pct:.2f}%"


def odds_ok(r):
    rows = r["oddsRows"]
    if [row["owned"] for row in rows] != [0, 10, 20, 25]:
        return False
    for row in rows:
        owned, left = row["owned"], TOTAL - row["owned"]
        if not row["cells"][0].startswith(f"{owned}마리") or not row["cells"][1].startswith(f"{left}종"):
            return False
        if row["cells"][2] != odds_text(owned):
            return False
    text = r["odds"]
    return ("아직 보유하지 않은 캐릭터 중 1종" in text and "같은 확률" in text and "중복으로 나오지 않" in text
            and "26 − 보유한 캐릭터 수" in text and r["oddsLink"] == "../pricing/#odds")


def step(r, i):
    return r["steps"][i]


def writes(r):
    return [op for op in r["storageOps"] if op.startswith("set")]


def only(view):
    return lambda r: r["visible"] == [view]


def notice(state, title=None):
    return lambda r: r["visible"] == ["pay-notice"] and r["noticeState"] == state and (title is None or r["noticeTitle"] == title)


def calls(path_prefix):
    return lambda r: [c for c in r["calls"] if c["path"].startswith(path_prefix)]


def checkout_calls(r):
    return len(calls("checkout")(r))


# Developer-console diagnostics (env.console recorded by the harness). Never buyer data, storeId or channelKey.
PRIVATE = ("김테스트", "01012345678", "010-1234-5678", "buyer@example.com", "김저장", "01098765432", "saved@example.com",
           "store-test-fake", "channel-key-test-fake")
PREFIX = "[Twigly pay] "


def console_entries(label, level=None):
    return lambda r: [e for e in r["console"] if e["args"] and e["args"][0] == PREFIX + label and (level is None or e["level"] == level)]


def console_private_free(r):
    dump = json.dumps(r["console"], ensure_ascii=False)
    return not any(value in dump for value in PRIVATE)


def portone_failure(source, code, **extra):
    """Exactly one PortOne failure warning with the code (and the given fields) and the payment id."""
    def check(r):
        entries = console_entries("PortOne requestPayment failed", "warn")(r)
        if len(entries) != 1:
            return False
        detail = entries[0]["args"][1]
        return (detail.get("source") == source and detail.get("code") == code and detail.get("paymentId") == ID
                and all(detail.get(k) == v for k, v in extra.items()) and set(detail) <= {"source", "code", "message", "pgCode", "pgMessage", "paymentId"})
    return check


def api_failure(code, status):
    return lambda r: any(e["args"][1].get("code") == code and e["args"][1].get("status") == status and e["args"][1].get("request_id") == "r"
                         for e in console_entries("API request failed", "warn")(r))


def no_console(r):
    return r["console"] == []


def complete_bodies_only_payment_id(r):
    return all(json.loads(c["body"]) == {"payment_id": ID} for c in calls("complete")(r))


CHECKS = {
    "invalid-missing": [notice("invalid"), lambda r: not r["calls"]],
    "invalid-format": [notice("invalid"), lambda r: not r["calls"]],
    "invalid-upper": [notice("invalid"), lambda r: not r["calls"]],
    "invalid-legacy-upper": [notice("invalid"), lambda r: not r["calls"]],
    "invalid-hex-long": [notice("invalid"), lambda r: not r["calls"]],
    "invalid-hex-short": [notice("invalid"), lambda r: not r["calls"]],
    "invalid-prefix": [notice("invalid"), lambda r: not r["calls"]],
    "invalid-mixed-hyphens": [notice("invalid"), lambda r: not r["calls"]],
    "legacy-id": [notice("done", DONE), lambda r: r["calls"][0]["path"] == f"checkout?payment_id={LEGACY_ID}",
                  lambda r: len(r["payments"]) == 1 and r["payments"][0]["paymentId"] == LEGACY_ID,
                  lambda r: [json.loads(c["body"]) for c in calls("complete")(r)] == [{"payment_id": LEGACY_ID}]],
    "pending": [only("pay-checkout"), lambda r: r["amount"] == "1,900원", lambda r: r["orderName"] == ORDER_NAME,
                lambda r: r["remaining"] == "15:00 남음" and r["remainingLabel"] == "남은 결제 가능 시간",
                lambda r: r["remainingRole"] == "timer" and r["remainingLive"] == "off" and r["activeTimers"] == 1,
                lambda r: r["title"] == "동물 위젯 뽑기 구매" and r["titleAlign"] in ("left", "start") and not r["subtitle"],
                lambda r: "결제 완료 즉시 뽑기 1회 진행" in r["summary"] and "뽑기권" not in r["summary"],
                lambda r: "즉시 뽑기 1회가 진행" in r["footerDelivery"] and "뽑기권" not in r["footerDelivery"] and "캐릭터 1종" not in r["footerDelivery"], lambda r: r["buttonsDisabled"] == [True], lambda r: r["submitLabel"] == "1,900원 결제하기",
                lambda r: r["calls"][0]["method"] == "GET" and r["calls"][0]["headers"] is None and r["calls"][0]["credentials"] == "omit",
                lambda r: r["calls"][0]["path"] == f"checkout?payment_id={ID}", lambda r: r["focused"] == "pay-checkout-heading",
                lambda r: r["restored"] == EMPTY and not r["stored"] and not writes(r),
                lambda r: all(x in r["footerBusiness"] for x in ("트위글리", "손유나", "010-2507-2680", "709-06-03877", "경상북도 영주시", "신고 면제")),
                lambda r: r["footerBusinessShown"] and not r["footerToggle"],
                lambda r: r["termsVisible"] and r["termsText"] == TERMS,
                lambda r: r["links"] == ["../policies.html#refund", "../policies.html#terms", "../policies.html#privacy", "../policies.html#portone-processing"],
                lambda r: r["radios"] == 0, odds_ok],
    # paid: earlier ticket-model orders (or an older server) keep the ticket wording.
    "paid": [notice("done", DONE), lambda r: "뽑기권 1장이 지급됐어요" in r["noticeText"] and "원할 때 사용할 수 있어요" in r["noticeText"],
             lambda r: "뽑기가 시작돼요" not in r["noticeText"], lambda r: not r["retryVisible"], lambda r: r["activeTimers"] == 0],
    # fulfilled: current model, one draw already ran on the server.
    "fulfilled": [notice("done", DONE), lambda r: "결제가 확인되어 뽑기 1회가 진행됐어요" in r["noticeText"] and "결과를 확인해 주세요" in r["noticeText"],
                  lambda r: "뽑기권" not in r["noticeText"], lambda r: not r["retryVisible"], lambda r: r["activeTimers"] == 0],
    "expired": [notice("expired"), lambda r: "앱에서 다시 시도" in r["noticeText"]],
    "expired-clock": [notice("expired"), lambda r: r["activeTimers"] == 0],
    "refund-required": [notice("refund_required"), lambda r: "전액 자동 환불" in r["noticeText"] and "동물 위젯을 지급할 수 없는" in r["noticeText"] and "뽑기권" not in r["noticeText"] and "유효 시각" not in r["noticeText"]],
    "refunded": [notice("refunded"), lambda r: "환불" in r["noticeText"]],
    "not-found": [notice("not_found"), api_failure("ORDER_NOT_FOUND", 404)],
    "unavailable": [notice("unavailable"), lambda r: r["retryVisible"]],
    "checkout-transient": [only("pay-checkout"), lambda r: len(r["calls"]) == 3 and r["sleeps"] == 2],
    "checkout-bad-body": [notice("error")],
    "card-success": [notice("done", DONE), no_console, lambda r: checkout_calls(r) == 2, lambda r: "뽑기 1회가 진행됐어요" in r["noticeText"], lambda r: r["disabledAfterConsent"] == [False], lambda r: len(r["payments"]) == 1, lambda r: len(calls("complete")(r)) == 1,
                     complete_bodies_only_payment_id,
                     lambda r: {k: r["payments"][0][k] for k in ("storeId", "channelKey", "paymentId", "orderName", "totalAmount", "currency", "payMethod")}
                     == {"storeId": "store-test-fake", "channelKey": "channel-key-test-fake", "paymentId": ID, "orderName": ORDER_NAME,
                         "totalAmount": 1900, "currency": "KRW", "payMethod": "CARD"},
                     lambda r: r["payments"][0]["customer"] == {"fullName": "김테스트", "phoneNumber": "01012345678", "email": "buyer@example.com"},
                     lambda r: r["payments"][0]["redirectUrl"] == f"https://twigly-official.github.io/Twigly/pay/?payment_id={ID}",
                     lambda r: r["payments"][0]["redirectUrl"] == "https://twigly-official.github.io/Twigly/pay/?payment_id=twigly-3f2b8c1e8a4d4c2b9f1e0123456789ab",
                     # PortOne paymentId becomes the KG Inicis oid: must be 1~40 chars.
                     lambda r: 1 <= len(r["payments"][0]["paymentId"]) <= OID_MAX,
                     # Countdown stops while the payment window is open and stays stopped after completion.
                     lambda r: r["timersDuringPayment"] == 0 and r["activeTimers"] == 0],
    "window-cancel": [only("pay-checkout"), lambda r: len(r["payments"]) == 1 and r["payments"][0]["payMethod"] == "CARD",
                    lambda r: [c["path"] for c in r["calls"]] == [f"checkout?payment_id={ID}", f"checkout?payment_id={ID}", "complete", f"checkout?payment_id={ID}"],
                    lambda r: len(calls("complete")(r)) == 1, complete_bodies_only_payment_id, lambda r: "다시 시도" in r["error"],
                    lambda r: r["buttonsDisabled"] == [False],
                    lambda r: "사용자가" not in r["error"],
                    # Window closed without payment: the countdown resumes.
                    lambda r: r["timersDuringPayment"] == 0 and r["activeTimers"] == 1 and r["remaining"] == "15:00 남음",
                    # Console: PortOne code/message and the expected 409 from `complete`, no buyer data.
                    portone_failure("window", "FAILURE_TYPE_PG", message="사용자가 결제를 취소했습니다"),
                    api_failure("PAYMENT_NOT_COMPLETED", 409), console_private_free],
    "buyer-missing": [only("pay-checkout"), lambda r: not r["payments"], lambda r: "이름" in r["error"], lambda r: r["focused"] == "pay-name"],
    "buyer-bad-phone": [only("pay-checkout"), lambda r: not r["payments"], lambda r: "휴대폰" in r["error"]],
    "no-consent": [only("pay-checkout"), lambda r: not r["payments"], lambda r: r["disabledAfterConsent"] == [True],
                   lambda r: r["buttonsDisabled"] == [True]],
    # Remaining-time countdown (fake clock advanced by the harness; see tests/pay-harness.html).
    "pending-short": [only("pay-checkout"), lambda r: r["remaining"] == "01:10 남음" and r["initial"]["urgent"] == "false"],
    "countdown": [only("pay-checkout"), lambda r: r["initial"]["remaining"] == "15:00 남음" and r["initial"]["live"] == "",
                  lambda r: [s["remaining"] for s in r["steps"]] == ["14:59 남음", "14:32 남음", "05:01 남음", "05:00 남음"],
                  lambda r: [s["live"] for s in r["steps"]] == ["", "", "", "결제 가능 시간이 5분 남았어요."],
                  lambda r: all(s["timers"] == 1 and s["checkoutCalls"] == 1 for s in r["steps"])],
    "countdown-expire": [notice("expired"),
                         lambda r: r["initial"]["remaining"] == "01:05 남음" and r["initial"]["urgent"] == "false",
                         lambda r: [(s["remaining"], s["urgent"]) for s in r["steps"][:3]] == [("01:01 남음", "false"), ("01:00 남음", "true"), ("00:01 남음", "true")],
                         lambda r: step(r, 1)["live"] == "결제 가능 시간이 1분 남았어요." and step(r, 2)["live"] == step(r, 1)["live"],
                         lambda r: step(r, 3)["visible"] == ["pay-notice"] and step(r, 3)["noticeState"] == "expired" and step(r, 3)["timers"] == 0,
                         lambda r: step(r, 3)["checkoutCalls"] == 2 and r["activeTimers"] == 0],
    "countdown-final-on-reload": [notice("done", DONE), lambda r: step(r, 0)["checkoutCalls"] == 2, lambda r: r["activeTimers"] == 0],
    "countdown-expire-no-pay": [notice("expired"), lambda r: not r["payments"], lambda r: r["activeTimers"] == 0],
    "complete-retry": [notice("done", DONE), lambda r: len(calls("complete")(r)) == 3, complete_bodies_only_payment_id],
    "complete-failed": [notice("failed"), lambda r: r["retryVisible"] and r["retryLabel"] == "다시 결제하기",
                        api_failure("PAYMENT_FAILED", 409), lambda r: not console_entries("PortOne requestPayment failed")(r), console_private_free],
    "complete-down": [notice("error"), lambda r: len(calls("complete")(r)) == 4, lambda r: r["retryVisible"] and r["retryLabel"] == "다시 확인"],
    "complete-mismatch": [notice("mismatch"), lambda r: len(calls("complete")(r)) == 1, lambda r: not r["retryVisible"]],
    "complete-refund": [notice("refund_required")],
    "redirect-pending": [only("pay-loading"), lambda r: "이동" in r["loadingText"], lambda r: not calls("complete")(r)],
    "return-success": [notice("done", DONE), lambda r: "뽑기 1회가 진행됐어요" in r["noticeText"], lambda r: r["replaced"] == [f"?payment_id={ID}"], lambda r: [c["path"] for c in r["calls"]] == ["complete"],
                       complete_bodies_only_payment_id],
    "return-fail": [only("pay-checkout"), lambda r: [c["path"] for c in r["calls"]] == ["complete", f"checkout?payment_id={ID}"], lambda r: "다시 시도" in r["error"], lambda r: "취소" in r["error"],
                    lambda r: r["replaced"] == [f"?payment_id={ID}"],
                    portone_failure("redirect", "FAILURE_TYPE_PG", message="취소", pgCode="PG-77", pgMessage="거절"),
                    api_failure("PAYMENT_FAILED", 409), console_private_free],
    "window-cancel-but-paid": [notice("done", DONE), lambda r: len(calls("complete")(r)) == 1, portone_failure("window", "FAILURE_TYPE_TIMEOUT"), console_private_free],
    "return-fail-but-paid": [notice("done", DONE), lambda r: [c["path"] for c in r["calls"]] == ["complete"]],
    "return-mismatch": [notice("invalid"), lambda r: not r["calls"]],
    "sdk-fail": [only("pay-checkout"), lambda r: "불러오지 못했어요" in r["error"], lambda r: r["buttonsDisabled"] == [False],
                 lambda r: [(e["level"], e["args"][1]["name"], e["args"][1]["message"]) for e in console_entries("PortOne SDK load failed")(r)] == [("error", "Error", "SDK")],
                 lambda r: not r["payments"], console_private_free],
    "window-throw": [only("pay-checkout"), lambda r: r["error"] == "결제창을 열지 못했어요. 잠시 후 다시 시도해 주세요.", lambda r: r["buttonsDisabled"] == [False],
                     lambda r: checkout_calls(r) == 3 and r["activeTimers"] == 1,
                     lambda r: len(r["payments"]) == 1,
                     lambda r: [(e["level"], e["args"][1]["name"], e["args"][1]["message"]) for e in console_entries("PortOne requestPayment threw")(r)]
                     == [("error", "TypeError", "fake requestPayment error")],
                     lambda r: "fake requestPayment error" in console_entries("PortOne requestPayment threw")(r)[0]["args"][1]["stack"], console_private_free],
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
    # Required consents: every item must be checked before the PortOne window can open.
    "consent-partial": [only("pay-checkout"), lambda r: r["disabledAfterConsent"] == [True], lambda r: not r["payments"],
                        lambda r: "필수 항목" in r["error"], lambda r: r["focused"] == "pay-consent-privacy",
                        lambda r: r["consentSteps"][0] == {"all": False, "items": [True, True, False], "submitDisabled": True}],
    "consent-all-toggle": [only("pay-checkout"), lambda r: r["consentSteps"] == [NONE, ALL, NONE], lambda r: not r["payments"]],
    "consent-all-then-pay": [notice("done", DONE), lambda r: r["consentSteps"] == [NONE, ALL], lambda r: len(r["payments"]) == 1 and r["payments"][0]["payMethod"] == "CARD"],
    "consent-item-uncheck": [only("pay-checkout"), lambda r: r["consentSteps"] == [NONE, ALL, {"all": False, "items": [True, True, False], "submitDisabled": True}],
                             lambda r: not r["payments"], lambda r: "필수 항목" in r["error"]],
    "remember-storage-blocked": [notice("done", DONE), lambda r: len(r["payments"]) == 1, lambda r: "access:throw" in r["storageOps"]],
    # Retry guard: re-read after a failed window, re-check before opening the window, PAYMENT_IN_PROGRESS notice.
    "window-fail-then-expired": [notice("expired"), lambda r: len(r["payments"]) == 1, lambda r: checkout_calls(r) == 3,
                                 lambda r: len(calls("complete")(r)) == 1, lambda r: r["activeTimers"] == 0],
    "window-fail-then-in-progress": [notice("in_progress", IN_PROGRESS), lambda r: len(r["payments"]) == 1, lambda r: checkout_calls(r) == 3,
                                     lambda r: r["retryVisible"] and r["retryLabel"] == "다시 확인", lambda r: r["activeTimers"] == 0],
    "prepay-fulfilled": [notice("done", DONE), lambda r: "뽑기 1회가 진행됐어요" in r["noticeText"], lambda r: not r["payments"],
                         lambda r: checkout_calls(r) == 2, lambda r: not calls("complete")(r), lambda r: r["activeTimers"] == 0],
    "prepay-paid": [notice("done", DONE), lambda r: "뽑기권 1장이 지급됐어요" in r["noticeText"], lambda r: not r["payments"], lambda r: checkout_calls(r) == 2],
    "prepay-expired": [notice("expired"), lambda r: not r["payments"], lambda r: checkout_calls(r) == 2, lambda r: r["activeTimers"] == 0],
    "prepay-expired-clock": [notice("expired"), lambda r: not r["payments"], lambda r: checkout_calls(r) == 2],
    "prepay-in-progress": [notice("in_progress", IN_PROGRESS), lambda r: not r["payments"], lambda r: checkout_calls(r) == 2,
                           lambda r: "진행 중인 결제" in r["noticeText"] and "앱에서 결과를 확인" in r["noticeText"],
                           lambda r: r["retryVisible"] and r["retryLabel"] == "다시 확인", api_failure("PAYMENT_IN_PROGRESS", 409), lambda r: r["activeTimers"] == 0],
    # Transient lookup failures are retried (3 sleeps) before the error notice; the window never opens.
    "prepay-network": [notice("error"), lambda r: not r["payments"], lambda r: checkout_calls(r) == 5 and r["sleeps"] == 3],
    "prepay-amount-changed": [only("pay-checkout"), lambda r: not r["payments"], lambda r: r["amount"] == "2,900원" and r["submitLabel"] == "2,900원 결제하기",
                              lambda r: checkout_calls(r) == 3],
    "in-progress": [notice("in_progress", IN_PROGRESS), lambda r: r["retryVisible"] and r["retryLabel"] == "다시 확인", api_failure("PAYMENT_IN_PROGRESS", 409)],
    "in-progress-retry": [only("pay-checkout"), lambda r: checkout_calls(r) == 2, lambda r: r["activeTimers"] == 1],
    "other-409": [notice("error", "결제 정보를 불러오지 못했어요"), lambda r: r["retryVisible"] and r["retryLabel"] == "다시 시도", api_failure("ORDER_NOT_PAYABLE", 409)],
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
