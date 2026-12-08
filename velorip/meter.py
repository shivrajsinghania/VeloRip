"""
Subprocess entry point that runs yt_dlp while counting real socket bytes
transferred over HTTP/HTTPS and reporting incremental VR_NET_DELTA lines
on stderr for VeloRip's data usage tracker.
"""

from __future__ import annotations

import atexit
import http.client
import socket
import sys
import threading

_LOCK = threading.Lock()
_RX_PENDING = 0
_TX_PENDING = 0


def _flush_delta(force: bool = False) -> None:
    global _RX_PENDING, _TX_PENDING
    with _LOCK:
        if not force and _RX_PENDING < 65536 and _TX_PENDING < 16384:
            return
        rx = _RX_PENDING
        tx = _TX_PENDING
        if rx == 0 and tx == 0:
            return
        _RX_PENDING = 0
        _TX_PENDING = 0
    try:
        sys.stderr.write(f"\nVR_NET_DELTA:{rx}:{tx}\n")
        sys.stderr.flush()
    except Exception:
        pass


def _install_socket_meter() -> None:
    orig_readinto = socket.SocketIO.readinto
    orig_http_send = http.client.HTTPConnection.send

    def metered_readinto(self: socket.SocketIO, b: bytearray | memoryview) -> int | None:
        n = orig_readinto(self, b)
        if n and n > 0:
            global _RX_PENDING
            with _LOCK:
                _RX_PENDING += n
            if _RX_PENDING >= 65536:
                _flush_delta(force=False)
        return n

    def metered_http_send(self: http.client.HTTPConnection, data: object) -> None:
        if isinstance(data, (bytes, bytearray, memoryview)):
            n = len(data)
            if n > 0:
                global _TX_PENDING
                with _LOCK:
                    _TX_PENDING += n
                if _TX_PENDING >= 16384:
                    _flush_delta(force=False)
        return orig_http_send(self, data)

    socket.SocketIO.readinto = metered_readinto  # type: ignore[method-assign]
    http.client.HTTPConnection.send = metered_http_send  # type: ignore[method-assign]
    atexit.register(_flush_delta, True)


def main() -> int:
    _install_socket_meter()
    import yt_dlp  # type: ignore[import-not-found]

    try:
        yt_dlp.main(sys.argv[1:])
        return 0
    except SystemExit as exc:
        return exc.code if isinstance(exc.code, int) else 0
    finally:
        _flush_delta(force=True)


if __name__ == "__main__":
    raise SystemExit(main())
