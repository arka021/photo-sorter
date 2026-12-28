"""
Who may see what, and how often: sessions, rate limits and upload size of the guest app.

Session: after a selfie the guest's browser gets a random key in a cookie (HttpOnly: scripts cannot
read it; only sent to this event's addresses). The database only has its SHA-256 and an end time.
guest_of() is called for EVERY list, thumbnail and download.

Rate limits are kept in memory: one guest app runs per PC, and a restart may forget them.
"""

import hashlib
import ipaddress
import os
import secrets
import threading
import time
from collections import deque

from fastapi import HTTPException
from fastapi.responses import JSONResponse

import db

SESSION_HOURS = float(os.getenv("GUEST_SESSION_HOURS", "24"))
SELFIE_MAX_MB = float(os.getenv("SELFIE_MAX_MB", "12"))
OTHER_MAX_BYTES = 1024 * 1024  # a list of ticked photos
COOKIE = "guest_session"

WINDOW = 10 * 60          # seconds
PER_ADDRESS = 30          # selfies per internet address: guests on the venue's Wi-Fi share one
PER_PHONE = 5             # searches per phone number and event


# ---------- session ----------

def new_token():
    """(key for the cookie, its hash for the database)"""
    token = secrets.token_urlsafe(32)
    return token, _hash(token)


def _hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def cookie_path(slug):
    return f"/api/event/{slug}"


def set_session(response, request, slug, token):
    response.set_cookie(
        COOKIE, token, max_age=int(SESSION_HOURS * 3600), path=cookie_path(slug),
        httponly=True, samesite="strict",
        secure=request.url.scheme == "https",  # http only happens on this PC (localhost)
    )


def session(request, slug):
    """The guest {id, event_id, phone} of this browser for THIS event, or None."""
    token = request.cookies.get(COOKIE, "")
    if not 20 <= len(token) <= 100:
        return None
    return db.fetch_one(
        "SELECT v.id, v.event_id, v.phone FROM guest_visitors v JOIN guest_events e ON e.id = v.event_id "
        "WHERE v.token_hash = %s AND v.token_expires_at > now() AND e.slug = %s",
        (_hash(token), slug),
    )


def guest_of(request, slug):
    guest = session(request, slug)
    if not guest:
        raise HTTPException(401, "Your session has ended. Please take a new selfie.")
    return guest


# ---------- rate limits ----------

class RateLimit:
    """At most `limit` times per `window` seconds for each key."""

    def __init__(self, limit, window=WINDOW):
        self.limit, self.window = limit, window
        self._times, self._lock = {}, threading.Lock()

    def hit(self, key):
        """Count one try. Returns 0 if it is allowed, else the seconds to wait."""
        now = time.monotonic()
        with self._lock:
            if len(self._times) > 5000:  # forget everybody whose tries are all old
                self._times = {k: t for k, t in self._times.items() if t and now - t[-1] < self.window}
            times = self._times.setdefault(key, deque())
            while times and now - times[0] >= self.window:
                times.popleft()
            if len(times) >= self.limit:
                return int(self.window - (now - times[0])) + 1
            times.append(now)
            return 0


address_limit = RateLimit(PER_ADDRESS)
phone_limit = RateLimit(PER_PHONE)


def wait_message(seconds):
    minutes = max(1, round(seconds / 60))
    return f"Too many tries. Please wait {minutes} minute{'' if minutes == 1 else 's'} and try again."


def address_of(scope):
    """The guest's internet address. uvicorn already replaced the tunnel's own address with the
    real one (X-Forwarded-For, only trusted from this PC). IPv6: a phone can use any address of
    its /64 network, so the network counts."""
    host = (scope.get("client") or ("unknown",))[0]
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return host
    return str(ipaddress.ip_network(f"{ip}/64", strict=False)) if ip.version == 6 else host


# ---------- before anything is read ----------

class Guard:
    """Refuses uploads that are too big (while they arrive, not after) and selfies from an address
    that sent too many, and adds safety headers to every answer."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        is_selfie = scope["method"] == "POST" and scope["path"].endswith("/selfie")
        most = int(SELFIE_MAX_MB * 1024 * 1024) + 64 * 1024 if is_selfie else OTHER_MAX_BYTES
        too_big = f"The photo is too large (more than {SELFIE_MAX_MB:g} MB)." if is_selfie else "Too much data."

        async def send_safe(message):
            if message["type"] == "http.response.start":
                message["headers"] = list(message.get("headers", [])) + [
                    (b"x-content-type-options", b"nosniff"), (b"referrer-policy", b"no-referrer"),
                    (b"x-frame-options", b"DENY"),
                ]
            await send(message)

        async def refuse(status, text, headers=None):
            # take in (and throw away) what is still arriving: a browser that is cut off while it
            # sends shows "no connection" instead of this message. Twice the limit is enough.
            left = 2 * most
            while left > 0:
                message = await receive()
                left -= len(message.get("body", b""))
                if message["type"] != "http.request" or not message.get("more_body"):
                    break
            await JSONResponse({"detail": text}, status, headers)(scope, receive, send_safe)

        length = dict(scope["headers"]).get(b"content-length", b"0")
        if not length.isdigit() or int(length) > most:
            return await refuse(413, too_big, {"Connection": "close"})
        if is_selfie and (wait := address_limit.hit(address_of(scope))):
            return await refuse(429, wait_message(wait), {"Retry-After": str(wait), "Connection": "close"})

        got = 0

        async def receive_some():
            nonlocal got
            message = await receive()
            got += len(message.get("body", b""))
            if got > most:  # no or a wrong content-length
                raise HTTPException(413, too_big)
            return message

        await self.app(scope, receive_some, send_safe)
