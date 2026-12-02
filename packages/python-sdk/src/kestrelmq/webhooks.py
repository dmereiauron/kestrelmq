"""Verification of outbound KestrelMQ webhook signatures.

KestrelMQ signs ``f"{timestamp}.{raw_body}"`` with HMAC-SHA256 using the workspace
signing secret and sends:

* ``X-KestrelMQ-Timestamp``: Unix seconds.
* ``X-KestrelMQ-Signature``: ``v1=<hex>``. While a secret rotation grace window is
  open it carries two entries, ``v1=<new>,v1=<old>``.

The signature header may also carry the timestamp inline (``t=<unix>,v1=<hex>``).
"""

from __future__ import annotations

import hashlib
import hmac
import re
import time

__all__ = ["DEFAULT_TOLERANCE_SECONDS", "verify_webhook_signature"]

DEFAULT_TOLERANCE_SECONDS = 300

_V1_RE = re.compile(r"^v1=([0-9a-fA-F]{64})$")
_TS_RE = re.compile(r"^\d+$")


def verify_webhook_signature(
    payload: str | bytes,
    signature_header: str,
    secrets: str | list[str],
    tolerance_seconds: int = DEFAULT_TOLERANCE_SECONDS,
    *,
    timestamp: str | int | None = None,
) -> bool:
    """Return ``True`` when any ``v1=`` signature matches any of ``secrets``.

    Args:
        payload: The raw request body exactly as received. Do not re-serialize JSON.
        signature_header: The ``X-KestrelMQ-Signature`` value, e.g. ``v1=new,v1=old``
            or ``t=1733140000,v1=...``.
        secrets: One workspace signing secret, or several to accept during your own
            secret rollout.
        tolerance_seconds: Maximum clock difference, in either direction, between the
            signed timestamp and now.
        timestamp: The ``X-KestrelMQ-Timestamp`` value. Required when the signature
            header carries no ``t=`` entry.

    Never raises on malformed input; returns ``False`` instead.
    """
    if not isinstance(signature_header, str) or tolerance_seconds < 0:
        return False

    secret_list = [secrets] if isinstance(secrets, str) else list(secrets)
    keys = [s.encode("utf-8") for s in secret_list if isinstance(s, str) and s]
    if not keys:
        return False

    parts = [part.strip() for part in signature_header.split(",")]
    timestamps = [part[2:] for part in parts if part.startswith("t=")]
    if timestamp is not None:
        timestamps.append(str(timestamp).strip())
    # Missing or conflicting timestamps are ambiguous, so reject them.
    if not timestamps or any(ts != timestamps[0] for ts in timestamps):
        return False
    signed_ts = timestamps[0]
    if not _TS_RE.match(signed_ts):
        return False
    if abs(int(time.time()) - int(signed_ts)) > tolerance_seconds:
        return False

    candidates = [bytes.fromhex(m.group(1)) for part in parts if (m := _V1_RE.match(part))]
    if not candidates:
        return False

    body = payload.encode("utf-8") if isinstance(payload, str) else bytes(payload)
    message = signed_ts.encode("ascii") + b"." + body

    matched = False
    for key in keys:
        expected = hmac.new(key, message, hashlib.sha256).digest()
        for candidate in candidates:
            # Evaluate every pair so timing does not reveal which entry matched.
            matched |= hmac.compare_digest(candidate, expected)
    return matched
