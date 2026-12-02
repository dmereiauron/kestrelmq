from __future__ import annotations

import json
from typing import Any

import httpx

__all__ = ["KestrelMQError", "KestrelAPIError", "KestrelTimeoutError"]


class KestrelMQError(Exception):
    """Base class for every error raised by the SDK."""


class KestrelAPIError(KestrelMQError):
    """Non-2xx response, parsed from RFC 9457 Problem Details when available."""

    def __init__(
        self,
        *,
        status: int,
        type: str,
        title: str,
        detail: str,
        instance: str,
        errors: list[str] | None = None,
        retry_after: int | None = None,
        request_id: str | None = None,
    ) -> None:
        super().__init__(detail)
        self.status = status
        self.type = type
        self.title = title
        self.detail = detail
        self.instance = instance
        self.errors = errors or []
        self.retry_after = retry_after
        self.request_id = request_id

    def __repr__(self) -> str:
        return f"KestrelAPIError(status={self.status}, type={self.type!r}, detail={self.detail!r})"

    @classmethod
    def from_response(cls, response: httpx.Response) -> KestrelAPIError:
        status = response.status_code
        fallback_title = response.reason_phrase or f"HTTP {status}"
        instance = response.request.url.raw_path.decode("ascii", "replace")
        retry_after = _parse_retry_after(response.headers.get("retry-after"))
        request_id = response.headers.get("x-request-id")

        body: Any = None
        content_type = response.headers.get("content-type", "").lower()
        if "json" in content_type and response.content:
            try:
                body = json.loads(response.content)
            except ValueError:
                body = None

        if isinstance(body, dict):
            raw_errors = body.get("errors")
            errors = (
                [item for item in raw_errors if isinstance(item, str)]
                if isinstance(raw_errors, list)
                else []
            )
            detail = body.get("detail")
            return cls(
                status=body["status"] if isinstance(body.get("status"), int) else status,
                type=body["type"] if isinstance(body.get("type"), str) else "about:blank",
                title=body["title"] if isinstance(body.get("title"), str) else fallback_title,
                detail=detail if isinstance(detail, str) and detail else fallback_title,
                instance=body["instance"] if isinstance(body.get("instance"), str) else instance,
                errors=errors,
                retry_after=retry_after,
                request_id=request_id,
            )

        text = response.text.strip()
        return cls(
            status=status,
            type="about:blank",
            title=fallback_title,
            detail=text or fallback_title,
            instance=instance,
            retry_after=retry_after,
            request_id=request_id,
        )


class KestrelTimeoutError(KestrelMQError):
    """The request did not complete within the configured timeout."""

    def __init__(self, url: str, timeout: float) -> None:
        super().__init__(f"KestrelMQ request to {url} timed out after {timeout}s")
        self.url = url
        self.timeout = timeout


def _parse_retry_after(raw: str | None) -> int | None:
    if raw is None:
        return None
    raw = raw.strip()
    return int(raw) if raw.isdigit() else None
