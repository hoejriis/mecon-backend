"""Bounds the contract states (contracts/coverage-ingestion/v1, README sections 4, 5, 7). They are the contract's,
not configuration. Retention is a Deployment setting, capped here."""

NATIVE_MAX_BATCH = 200
ADAPTER_MAX_BATCH = 50  # the third-party app sends 1 to 50 items per request
MAX_BODY_BYTES = 262144
MAX_FUTURE_SKEW_S = 300
MIN_CAPTURED_AT = 1577836800  # 2020-01-01T00:00:00Z
SCOPES_MAX_ENTRIES = 33
SCOPE_NAME_MAX_BYTES = 30
MAX_RETENTION_DAYS = 365  # a Deployment may shorten retention, never exceed it
TOMBSTONE_EXTRA_DAYS = 30  # a tombstone or retirement is kept for retention plus this

RATE_LIMITED_RETRY_AFTER_S = 30
STORAGE_RETRY_AFTER_S = 5


def effective_retention_days(setting: int) -> int:
    """``retention-max``: a setting above 365 days is treated as 365."""
    return min(int(setting), MAX_RETENTION_DAYS)

CATCHUP_DEFAULT_LIMIT = 100
CATCHUP_MAX_LIMIT = 500  # events per catch-up page, 1 to this

COARSE_DECIMALS = 3  # a fleet owner reads positions rounded to this many decimals
COARSE_PRECISION_M = 100  # and is told the true position is within this radius
COARSE_TIME_S = 3600  # and a time cut to the hour
