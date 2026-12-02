from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from typing import Any

import httpx
import pytest

from kestrelmq import (
    AsyncKestrelMQ,
    KestrelAPIError,
    KestrelMQ,
    KestrelTimeoutError,
    __version__,
)

API_KEY = "kmq_live_test_key_for_unit_tests"
BASE_URL = "https://api.example.test"

ACCEPTED: dict[str, Any] = {
    "eventId": "evt_1",
    "eventName": "order.paid",
    "workspaceId": "ws_1",
    "idempotencyKey": None,
    "idempotentReplay": False,
    "scheduledFor": None,
    "schemaWarnings": None,
    "deliveryIds": ["dlv_1"],
    "deliveries": [],
    "createdAt": "2026-12-02T00:00:00.000Z",
}


class Recorder:
    def __init__(self, response: httpx.Response | None = None) -> None:
        self.requests: list[httpx.Request] = []
        self.response = response or httpx.Response(202, json=ACCEPTED)

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        return self.response

    @property
    def last(self) -> httpx.Request:
        return self.requests[-1]

    def last_json(self) -> dict[str, Any]:
        return json.loads(self.last.content)


def make_sync(recorder: Recorder, **kwargs: Any) -> KestrelMQ:
    return KestrelMQ(
        API_KEY,
        base_url=BASE_URL,
        http_client=httpx.Client(transport=httpx.MockTransport(recorder)),
        **kwargs,
    )


def make_async(recorder: Recorder, **kwargs: Any) -> AsyncKestrelMQ:
    return AsyncKestrelMQ(
        API_KEY,
        base_url=BASE_URL,
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(recorder)),
        **kwargs,
    )


class TestConstruction:
    def test_requires_api_key(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.delenv("KESTRELMQ_API_KEY", raising=False)
        with pytest.raises(ValueError, match="api_key"):
            KestrelMQ()

    def test_reads_env(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("KESTRELMQ_API_KEY", API_KEY)
        monkeypatch.setenv("KESTRELMQ_BASE_URL", "https://kmq.example.test/")
        client = KestrelMQ()
        assert client.base_url == "https://kmq.example.test/v1"
        client.close()

    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            ("http://localhost:3000", "http://localhost:3000/v1"),
            ("http://localhost:3000/", "http://localhost:3000/v1"),
            ("https://api.example.test/v1/", "https://api.example.test/v1"),
        ],
    )
    def test_normalizes_base_url(self, raw: str, expected: str) -> None:
        assert KestrelMQ(API_KEY, base_url=raw).base_url == expected

    @pytest.mark.parametrize("raw", ["ftp://example.test", "not a url", "localhost:3000"])
    def test_rejects_invalid_base_url(self, raw: str) -> None:
        with pytest.raises(ValueError, match="base_url"):
            KestrelMQ(API_KEY, base_url=raw)

    def test_rejects_non_positive_timeout(self) -> None:
        with pytest.raises(ValueError, match="timeout"):
            KestrelMQ(API_KEY, base_url=BASE_URL, timeout=0)


class TestSendEvent:
    def test_posts_event_with_auth_headers(self) -> None:
        recorder = Recorder()
        client = make_sync(recorder)

        result = client.send_event("order.paid", {"orderId": "ord_1", "amount": 10})

        req = recorder.last
        assert req.method == "POST"
        assert str(req.url) == f"{BASE_URL}/v1/events"
        assert req.headers["Authorization"] == f"Bearer {API_KEY}"
        assert req.headers["X-API-Key"] == API_KEY
        assert req.headers["Content-Type"] == "application/json"
        assert req.headers["User-Agent"] == f"kestrelmq-python/{__version__}"
        assert "Idempotency-Key" not in req.headers
        assert "X-Workspace-Id" not in req.headers
        assert recorder.last_json() == {
            "event": "order.paid",
            "payload": {"orderId": "ord_1", "amount": 10},
        }
        assert result["deliveryIds"] == ["dlv_1"]

    def test_sends_optional_fields(self) -> None:
        recorder = Recorder()
        client = make_sync(recorder, workspace_id=" ws_1 ")

        client.send_event(
            "user.signup",
            {"userId": "u_1"},
            recipient={"email": "ada@example.com"},
            deliver_at=datetime(2026, 12, 24, 9, 0, tzinfo=timezone.utc),
        )

        assert recorder.last.headers["X-Workspace-Id"] == "ws_1"
        assert recorder.last_json() == {
            "event": "user.signup",
            "payload": {"userId": "u_1"},
            "recipient": {"email": "ada@example.com"},
            "deliverAt": "2026-12-24T09:00:00+00:00",
        }

    def test_passes_deliver_at_string_through(self) -> None:
        recorder = Recorder()
        make_sync(recorder).send_event("x", {}, deliver_at="2026-12-24T09:00:00Z")
        assert recorder.last_json()["deliverAt"] == "2026-12-24T09:00:00Z"

    def test_idempotency_key_sets_header_and_body(self) -> None:
        recorder = Recorder()
        make_sync(recorder).send_event("order.paid", {}, idempotency_key="  order-paid-ord_1 ")

        assert recorder.last.headers["Idempotency-Key"] == "order-paid-ord_1"
        assert recorder.last_json()["idempotencyKey"] == "order-paid-ord_1"

    def test_blank_idempotency_key_is_omitted(self) -> None:
        recorder = Recorder()
        make_sync(recorder).send_event("order.paid", {}, idempotency_key="   ")

        assert "Idempotency-Key" not in recorder.last.headers
        assert "idempotencyKey" not in recorder.last_json()

    def test_idempotent_replay_returns_body(self) -> None:
        replay = {**ACCEPTED, "idempotencyKey": "k1", "idempotentReplay": True}
        recorder = Recorder(httpx.Response(202, json=replay))

        result = make_sync(recorder).send_event("order.paid", {}, idempotency_key="k1")

        assert result["idempotentReplay"] is True

    def test_non_live_key_skips_x_api_key(self) -> None:
        recorder = Recorder()
        client = KestrelMQ(
            "jwt-access-token",
            base_url=BASE_URL,
            http_client=httpx.Client(transport=httpx.MockTransport(recorder)),
        )
        client.send_event("x", {})
        assert "X-API-Key" not in recorder.last.headers

    @pytest.mark.parametrize(
        ("event", "payload", "exc"),
        [("", {}, ValueError), ("   ", {}, ValueError), ("x", ["not", "dict"], TypeError)],
    )
    def test_validates_arguments(self, event: str, payload: Any, exc: type[Exception]) -> None:
        recorder = Recorder()
        with pytest.raises(exc):
            make_sync(recorder).send_event(event, payload)
        assert recorder.requests == []


class TestErrors:
    def test_problem_details_become_api_error(self) -> None:
        problem = {
            "type": "https://kestrelmq.dev/problems/rate-limit",
            "title": "Too Many Requests",
            "status": 429,
            "detail": "Workspace rate limit exceeded",
            "instance": "/v1/events",
            "timestamp": "2026-12-02T00:00:00.000Z",
        }
        response = httpx.Response(
            429,
            json=problem,
            headers={
                "content-type": "application/problem+json",
                "retry-after": "12",
                "x-request-id": "req_1",
            },
        )

        with pytest.raises(KestrelAPIError) as info:
            make_sync(Recorder(response)).send_event("x", {})

        err = info.value
        assert err.status == 429
        assert err.type == problem["type"]
        assert err.detail == "Workspace rate limit exceeded"
        assert err.instance == "/v1/events"
        assert err.retry_after == 12
        assert err.request_id == "req_1"

    def test_validation_errors_list(self) -> None:
        response = httpx.Response(
            400,
            json={"status": 400, "title": "Bad Request", "detail": "Validation failed",
                  "errors": ["event must be a string", 7]},
            headers={"content-type": "application/problem+json"},
        )
        with pytest.raises(KestrelAPIError) as info:
            make_sync(Recorder(response)).send_event("x", {})
        assert info.value.errors == ["event must be a string"]

    def test_plain_text_error(self) -> None:
        response = httpx.Response(502, text="upstream down")
        with pytest.raises(KestrelAPIError) as info:
            make_sync(Recorder(response)).send_event("x", {})
        assert info.value.status == 502
        assert info.value.detail == "upstream down"
        assert info.value.type == "about:blank"
        assert info.value.instance == "/v1/events"

    def test_timeout_is_wrapped(self) -> None:
        def raise_timeout(request: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("slow", request=request)

        client = KestrelMQ(
            API_KEY,
            base_url=BASE_URL,
            timeout=1.5,
            http_client=httpx.Client(transport=httpx.MockTransport(raise_timeout)),
        )
        with pytest.raises(KestrelTimeoutError) as info:
            client.send_event("x", {})
        assert info.value.timeout == 1.5


class TestAsyncClient:
    def test_send_event(self) -> None:
        recorder = Recorder()

        async def run() -> dict[str, Any]:
            async with make_async(recorder) as client:
                return dict(await client.send_event(
                    "order.paid", {"orderId": "ord_1"}, idempotency_key="k-async"
                ))

        result = asyncio.run(run())

        assert result["eventId"] == "evt_1"
        assert str(recorder.last.url) == f"{BASE_URL}/v1/events"
        assert recorder.last.headers["Idempotency-Key"] == "k-async"
        assert recorder.last_json()["idempotencyKey"] == "k-async"

    def test_api_error(self) -> None:
        recorder = Recorder(httpx.Response(
            401,
            json={"status": 401, "title": "Unauthorized", "detail": "Invalid API key"},
            headers={"content-type": "application/problem+json"},
        ))

        async def run() -> None:
            async with make_async(recorder) as client:
                await client.send_event("x", {})

        with pytest.raises(KestrelAPIError) as info:
            asyncio.run(run())
        assert info.value.status == 401
        assert info.value.detail == "Invalid API key"
