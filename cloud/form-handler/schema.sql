CREATE TABLE form_guard (
    key Utf8 NOT NULL,
    data Utf8,
    expires_at Uint64,
    PRIMARY KEY (key)
) WITH (TTL = Interval("PT0S") ON expires_at AS SECONDS);
