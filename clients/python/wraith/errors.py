"""Exception types raised by the Wraith client."""

from __future__ import annotations

from typing import Optional


class WraithError(Exception):
    """Base class for all errors raised by the Wraith client."""


class WraithAPIError(WraithError):
    """Raised when the API returns a non-2xx response.

    Attributes:
        status_code: The HTTP status code returned by the API.
        message: The error message extracted from the response body, if any.
        code: The stable error code returned by the API (e.g. 'not_found',
            'veil_rate_limited'), or None if absent.
        retry_after: Value of the Retry-After response header in seconds, if present.
    """

    def __init__(
        self,
        status_code: int,
        message: Optional[str] = None,
        code: Optional[str] = None,
        retry_after: Optional[int] = None,
    ):
        self.status_code = status_code
        self.message = message or f"HTTP {status_code}"
        self.code = code
        self.retry_after = retry_after
        detail = self.message
        if self.code:
            detail = f"[{self.code}] {detail}"
        super().__init__(f"Wraith API error {status_code}: {detail}")
