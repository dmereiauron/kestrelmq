from __future__ import annotations

import hashlib
import hmac
import time

import pytest

from kestrelmq import verify_webhook_signature

SECRET = "whsec_current_test_secret"
OLD_SECRET = "whsec_previous_test_secret"
BODY = '{"event":"order.paid","payload":{"orderId":"ord_1"}}'


def sign(secret: str, timestamp: int | str, body: str | bytes = BODY) -> str:
    raw = body.encode() if isinstance(body, str) else body
    digest = hmac.new(secret.encode(), f"{timestamp}.".encode() + raw, hashlib.sha256)
    return f"v1={digest.hexdigest()}"


@pytest.fixture
def now() -> int:
    return int(time.time())


class TestSingleSecret:
    def test_valid_with_timestamp_kwarg(self, now: int) -> None:
        header = sign(SECRET, now)
        assert verify_webhook_signature(BODY, header, SECRET, timestamp=str(now))

    def test_valid_with_inline_timestamp(self, now: int) -> None:
        header = f"t={now},{sign(SECRET, now)}"
        assert verify_webhook_signature(BODY, header, SECRET)

    def test_accepts_bytes_payload(self, now: int) -> None:
        body = BODY.encode()
        assert verify_webhook_signature(body, sign(SECRET, now, body), SECRET, timestamp=now)

    def test_accepts_unicode_body(self, now: int) -> None:
        body = '{"name":"Zoë 🦅"}'
        assert verify_webhook_signature(body, sign(SECRET, now, body), SECRET, timestamp=now)

    def test_tolerates_whitespace_and_uppercase_hex(self, now: int) -> None:
        header = f" t={now} , {sign(SECRET, now).upper().replace('V1=', 'v1=')} "
        assert verify_webhook_signature(BODY, header, SECRET)


class TestRotation:
    def test_header_with_new_and_old_signatures(self, now: int) -> None:
        header = f"{sign(SECRET, now)},{sign(OLD_SECRET, now)}"
        assert verify_webhook_signature(BODY, header, SECRET, timestamp=now)
        assert verify_webhook_signature(BODY, header, OLD_SECRET, timestamp=now)

    def test_receiver_with_multiple_secrets(self, now: int) -> None:
        header = sign(OLD_SECRET, now)
        assert verify_webhook_signature(BODY, header, [SECRET, OLD_SECRET], timestamp=now)

    def test_rotated_header_rejected_for_unknown_secret(self, now: int) -> None:
        header = f"{sign(SECRET, now)},{sign(OLD_SECRET, now)}"
        assert not verify_webhook_signature(BODY, header, "whsec_other", timestamp=now)

    def test_empty_secret_entries_are_ignored(self, now: int) -> None:
        assert verify_webhook_signature(BODY, sign(SECRET, now), ["", SECRET], timestamp=now)


class TestTimestamps:
    def test_expired_timestamp(self, now: int) -> None:
        old = now - 301
        assert not verify_webhook_signature(BODY, sign(SECRET, old), SECRET, timestamp=old)

    def test_future_timestamp_beyond_tolerance(self, now: int) -> None:
        future = now + 301
        assert not verify_webhook_signature(BODY, sign(SECRET, future), SECRET, timestamp=future)

    def test_custom_tolerance(self, now: int) -> None:
        old = now - 600
        assert verify_webhook_signature(
            BODY, sign(SECRET, old), SECRET, tolerance_seconds=900, timestamp=old
        )
        assert not verify_webhook_signature(
            BODY, sign(SECRET, old), SECRET, tolerance_seconds=60, timestamp=old
        )

    def test_missing_timestamp(self, now: int) -> None:
        assert not verify_webhook_signature(BODY, sign(SECRET, now), SECRET)

    def test_conflicting_timestamps(self, now: int) -> None:
        header = f"t={now},{sign(SECRET, now)}"
        assert not verify_webhook_signature(BODY, header, SECRET, timestamp=now - 1)

    @pytest.mark.parametrize("bad", ["", "abc", "-5", "1.5"])
    def test_non_numeric_timestamp(self, bad: str) -> None:
        assert not verify_webhook_signature(BODY, sign(SECRET, bad), SECRET, timestamp=bad)

    def test_negative_tolerance(self, now: int) -> None:
        assert not verify_webhook_signature(
            BODY, sign(SECRET, now), SECRET, tolerance_seconds=-1, timestamp=now
        )


class TestInvalidSignatures:
    def test_tampered_body(self, now: int) -> None:
        header = sign(SECRET, now)
        assert not verify_webhook_signature(BODY + " ", header, SECRET, timestamp=now)

    def test_wrong_secret(self, now: int) -> None:
        assert not verify_webhook_signature(BODY, sign("whsec_wrong", now), SECRET, timestamp=now)

    def test_signature_bound_to_timestamp(self, now: int) -> None:
        header = sign(SECRET, now - 10)
        assert not verify_webhook_signature(BODY, header, SECRET, timestamp=now)

    @pytest.mark.parametrize(
        "header",
        ["", "v1=", "v1=zz", "v0=" + "a" * 64, "v1=" + "a" * 63, "sha256=" + "a" * 64, ",,,"],
    )
    def test_malformed_header(self, now: int, header: str) -> None:
        assert not verify_webhook_signature(BODY, header, SECRET, timestamp=now)

    def test_no_secrets(self, now: int) -> None:
        assert not verify_webhook_signature(BODY, sign(SECRET, now), [], timestamp=now)
        assert not verify_webhook_signature(BODY, sign("", now), "", timestamp=now)
