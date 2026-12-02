"""Official lightweight Python SDK for KestrelMQ."""

from ._client import (
    DEFAULT_BASE_URL,
    DEFAULT_TIMEOUT,
    AsyncKestrelMQ,
    KestrelMQ,
    SendEventResponse,
)
from ._errors import KestrelAPIError, KestrelMQError, KestrelTimeoutError
from ._version import __version__
from .webhooks import DEFAULT_TOLERANCE_SECONDS, verify_webhook_signature

__all__ = [
    "DEFAULT_BASE_URL",
    "DEFAULT_TIMEOUT",
    "DEFAULT_TOLERANCE_SECONDS",
    "AsyncKestrelMQ",
    "KestrelAPIError",
    "KestrelMQ",
    "KestrelMQError",
    "KestrelTimeoutError",
    "SendEventResponse",
    "__version__",
    "verify_webhook_signature",
]
