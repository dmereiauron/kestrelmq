from __future__ import annotations

import os
from datetime import datetime
from types import TracebackType
from typing import Any, TypedDict
from urllib.parse import urlsplit

import httpx

from ._errors import KestrelAPIError, KestrelTimeoutError
from ._version import __version__

__all__ = [
    "AsyncKestrelMQ",
    "DEFAULT_BASE_URL",
    "DEFAULT_TIMEOUT",
    "KestrelMQ",
    "SendEventResponse",
]

DEFAULT_BASE_URL = "http://localhost:3000"
DEFAULT_TIMEOUT = 10.0


class DeliverySummary(TypedDict):
    id: str
    routingRuleId: str | None
    integrationId: str | None
    status: str
    scheduledFor: str | None


class SendEventResponse(TypedDict):
    """`202 Accepted` body of `POST /v1/events`."""

    eventId: str
    eventName: str
    workspaceId: str
    idempotencyKey: str | None
    idempotentReplay: bool
    scheduledFor: str | None
    schemaWarnings: Any
    deliveryIds: list[str]
    deliveries: list[DeliverySummary]
    createdAt: str


def _normalize_base_url(raw: str) -> str:
    trimmed = raw.strip().rstrip("/")
    parts = urlsplit(trimmed)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise ValueError(f"Invalid KestrelMQ base_url: {raw!r} (expected http:// or https://)")
    return trimmed if trimmed.endswith("/v1") else f"{trimmed}/v1"


class _BaseClient:
    def __init__(
        self,
        api_key: str | None,
        base_url: str | None,
        timeout: float,
        workspace_id: str | None,
    ) -> None:
        key = (api_key if api_key is not None else os.environ.get("KESTRELMQ_API_KEY", "")).strip()
        if not key:
            raise ValueError("KestrelMQ api_key is required (or set KESTRELMQ_API_KEY)")
        if timeout <= 0:
            raise ValueError("KestrelMQ timeout must be a positive number of seconds")

        self._api_key = key
        self._base_url = _normalize_base_url(
            base_url or os.environ.get("KESTRELMQ_BASE_URL") or DEFAULT_BASE_URL
        )
        self._timeout = timeout
        self._workspace_id = (workspace_id or "").strip() or None

    @property
    def base_url(self) -> str:
        return self._base_url

    def _default_headers(self) -> dict[str, str]:
        headers = {
            "Accept": "application/json, application/problem+json",
            "Authorization": f"Bearer {self._api_key}",
            "User-Agent": f"kestrelmq-python/{__version__}",
        }
        if self._api_key.startswith("kmq_live_"):
            headers["X-API-Key"] = self._api_key
        if self._workspace_id:
            headers["X-Workspace-Id"] = self._workspace_id
        return headers

    @staticmethod
    def _build_event_request(
        event: str,
        payload: dict[str, Any],
        recipient: dict[str, Any] | None,
        deliver_at: str | datetime | None,
        idempotency_key: str | None,
    ) -> tuple[dict[str, Any], dict[str, str]]:
        if not isinstance(event, str) or not event.strip():
            raise ValueError("event must be a non-empty string")
        if not isinstance(payload, dict):
            raise TypeError("payload must be a dict")

        body: dict[str, Any] = {"event": event, "payload": payload}
        headers: dict[str, str] = {}
        if recipient is not None:
            body["recipient"] = recipient
        if deliver_at is not None:
            body["deliverAt"] = (
                deliver_at.isoformat() if isinstance(deliver_at, datetime) else deliver_at
            )
        key = (idempotency_key or "").strip()
        if key:
            headers["Idempotency-Key"] = key
            body["idempotencyKey"] = key
        return body, headers

    @staticmethod
    def _parse(response: httpx.Response) -> Any:
        if response.is_error:
            raise KestrelAPIError.from_response(response)
        if response.status_code == 204 or not response.content:
            return None
        return response.json()


class KestrelMQ(_BaseClient):
    """Synchronous KestrelMQ client.

    >>> client = KestrelMQ(api_key="kmq_live_...", base_url="http://localhost:3000")
    >>> client.send_event("order.paid", {"orderId": "ord_1"}, idempotency_key="order-paid-ord_1")
    """

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str | None = None,
        timeout: float = DEFAULT_TIMEOUT,
        workspace_id: str | None = None,
        http_client: httpx.Client | None = None,
    ) -> None:
        super().__init__(api_key, base_url, timeout, workspace_id)
        self._owns_client = http_client is None
        self._http = http_client or httpx.Client(timeout=timeout)

    def send_event(
        self,
        event: str,
        payload: dict[str, Any],
        *,
        recipient: dict[str, Any] | None = None,
        deliver_at: str | datetime | None = None,
        idempotency_key: str | None = None,
    ) -> SendEventResponse:
        """Ingest an event (`POST /v1/events`) and fan it out by routing rules."""
        body, headers = self._build_event_request(
            event, payload, recipient, deliver_at, idempotency_key
        )
        result: SendEventResponse = self._request("POST", "/events", json=body, headers=headers)
        return result

    def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        url = f"{self._base_url}{path}"
        try:
            response = self._http.request(
                method,
                url,
                json=json,
                headers={**self._default_headers(), **(headers or {})},
                timeout=self._timeout,
            )
        except httpx.TimeoutException as exc:
            raise KestrelTimeoutError(url, self._timeout) from exc
        return self._parse(response)

    def close(self) -> None:
        if self._owns_client:
            self._http.close()

    def __enter__(self) -> KestrelMQ:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.close()


class AsyncKestrelMQ(_BaseClient):
    """Asynchronous KestrelMQ client built on `httpx.AsyncClient`.

    >>> async with AsyncKestrelMQ(api_key="kmq_live_...") as client:
    ...     await client.send_event("user.signup", {"userId": "u_1"})
    """

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str | None = None,
        timeout: float = DEFAULT_TIMEOUT,
        workspace_id: str | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        super().__init__(api_key, base_url, timeout, workspace_id)
        self._owns_client = http_client is None
        self._http = http_client or httpx.AsyncClient(timeout=timeout)

    async def send_event(
        self,
        event: str,
        payload: dict[str, Any],
        *,
        recipient: dict[str, Any] | None = None,
        deliver_at: str | datetime | None = None,
        idempotency_key: str | None = None,
    ) -> SendEventResponse:
        """Ingest an event (`POST /v1/events`) and fan it out by routing rules."""
        body, headers = self._build_event_request(
            event, payload, recipient, deliver_at, idempotency_key
        )
        result: SendEventResponse = await self._request(
            "POST", "/events", json=body, headers=headers
        )
        return result

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        url = f"{self._base_url}{path}"
        try:
            response = await self._http.request(
                method,
                url,
                json=json,
                headers={**self._default_headers(), **(headers or {})},
                timeout=self._timeout,
            )
        except httpx.TimeoutException as exc:
            raise KestrelTimeoutError(url, self._timeout) from exc
        return self._parse(response)

    async def aclose(self) -> None:
        if self._owns_client:
            await self._http.aclose()

    async def __aenter__(self) -> AsyncKestrelMQ:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        await self.aclose()
