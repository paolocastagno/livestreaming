#!/usr/bin/env python3
"""Run one deterministic Chromium + Shaka Player session inside the client container via CDP."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import shutil
import socket
import struct
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


class _CdpClient:
    """Minimal pure-stdlib RFC 6455 WebSocket client for Chrome DevTools Protocol."""

    def __init__(self, ws_url: str, timeout: float = 15.0) -> None:
        parsed = urllib.parse.urlparse(ws_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 80
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"
        self._sock = socket.create_connection((host, port), timeout=timeout)
        self._sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self._sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self._sock.recv(4096)
            if not chunk:
                raise RuntimeError("CDP WebSocket handshake closed unexpectedly")
            buf += chunk
        header_end = buf.index(b"\r\n\r\n") + 4
        headers = buf[:header_end].decode("latin1")
        if " 101 " not in headers.splitlines()[0]:
            raise RuntimeError(f"CDP WebSocket handshake failed: {headers.splitlines()[0]}")
        expected = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        if expected not in headers:
            raise RuntimeError("CDP WebSocket accept key mismatch")
        self._rx_buf = bytearray(buf[header_end:])
        self._next_id = 1

    def _recv_exact(self, n: int) -> bytes:
        while len(self._rx_buf) < n:
            chunk = self._sock.recv(max(4096, n - len(self._rx_buf)))
            if not chunk:
                raise EOFError("CDP WebSocket closed")
            self._rx_buf.extend(chunk)
        out = bytes(self._rx_buf[:n])
        del self._rx_buf[:n]
        return out

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        mask = os.urandom(4)
        length = len(payload)
        header = bytearray([0x80 | opcode])
        if length < 126:
            header.append(0x80 | length)
        elif length <= 0xFFFF:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self._sock.sendall(bytes(header) + masked)

    def _recv_message(self) -> str:
        chunks: list[bytes] = []
        while True:
            b0, b1 = self._recv_exact(2)
            fin = (b0 & 0x80) != 0
            opcode = b0 & 0x0F
            masked = (b1 & 0x80) != 0
            length = b1 & 0x7F
            if length == 126:
                (length,) = struct.unpack("!H", self._recv_exact(2))
            elif length == 127:
                (length,) = struct.unpack("!Q", self._recv_exact(8))
            mask = self._recv_exact(4) if masked else b""
            payload = self._recv_exact(length)
            if masked:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
            if opcode == 0x8:  # close
                raise EOFError("CDP WebSocket closed by browser")
            if opcode == 0x9:  # ping
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:  # pong
                continue
            chunks.append(payload)
            if fin:
                return b"".join(chunks).decode("utf-8")

    def call(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        msg_id = self._next_id
        self._next_id += 1
        body = json.dumps({"id": msg_id, "method": method, "params": params or {}}).encode("utf-8")
        self._send_frame(0x1, body)
        while True:
            msg = json.loads(self._recv_message())
            if msg.get("id") == msg_id:
                if "error" in msg:
                    raise RuntimeError(f"CDP {method} error: {msg['error']}")
                return msg.get("result", {})

    def eval_js(self, expression: str) -> Any:
        res = self.call(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True, "awaitPromise": True},
        )
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS exception: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")

    def close(self) -> None:
        try:
            self._send_frame(0x8, b"")
        except OSError:
            pass
        try:
            self._sock.close()
        except OSError:
            pass


def _ensure_xvfb() -> None:
    if subprocess.run(["pgrep", "-f", "Xvfb :0"], check=False, stdout=subprocess.DEVNULL).returncode == 0:
        return
    subprocess.Popen(
        ["Xvfb", ":0", "-screen", "0", "1440x900x24", "-nolisten", "tcp"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(1.0)


def _wait_cdp_ws_url(port: int, timeout_sec: float = 20.0) -> str:
    deadline = time.monotonic() + timeout_sec
    url = f"http://127.0.0.1:{port}/json/list"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2.0) as resp:
                targets = json.loads(resp.read().decode("utf-8"))
            for t in targets:
                if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                    return str(t["webSocketDebuggerUrl"])
        except Exception:
            pass
        time.sleep(0.25)
    raise TimeoutError(f"Timed out waiting for Chromium CDP target on port {port}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--url", required=True)
    ap.add_argument("--duration-sec", type=float, default=120.0)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--startup-timeout-sec", type=float, default=45.0)
    ap.add_argument("--cdp-port", type=int, default=9223)
    args = ap.parse_args()

    # Stop any existing Chromium (e.g. idle noVNC session) so only one player uses CPU/bandwidth.
    subprocess.run(["pkill", "-9", "-f", "chromium"], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(0.5)
    _ensure_xvfb()

    profile_dir = Path(tempfile.mkdtemp(prefix="shaka-run-"))
    env = dict(os.environ)
    env["DISPLAY"] = ":0"
    cmd = [
        "chromium",
        "--no-sandbox",
        "--test-type",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-software-rasterizer=false",
        "--disable-features=TranslateUI",
        "--no-first-run",
        "--autoplay-policy=no-user-gesture-required",
        "--disable-application-cache",
        "--disk-cache-size=1",
        "--media-cache-size=1",
        f"--remote-debugging-port={args.cdp_port}",
        f"--user-data-dir={profile_dir}",
        "--window-size=1280,720",
        args.url,
    ]
    proc = subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    cdp: _CdpClient | None = None
    try:
        ws_url = _wait_cdp_ws_url(args.cdp_port, timeout_sec=25.0)
        cdp = _CdpClient(ws_url, timeout=30.0)
        cdp.call("Network.enable")
        cdp.call("Network.setCacheDisabled", {"cacheDisabled": True})

        deadline = time.monotonic() + args.startup_timeout_sec
        ready = False
        while time.monotonic() < deadline:
            ready = bool(cdp.eval_js("Boolean(window.__shakaTelemetry && window.__shakaTelemetry.isReady())"))
            if ready:
                break
            time.sleep(0.5)
        if not ready:
            raise TimeoutError("Shaka player did not become ready before startup timeout")

        print("SHAKA_READY", flush=True)
        time.sleep(max(1.0, float(args.duration_sec)))
        payload_str = cdp.eval_js("JSON.stringify(window.__shakaTelemetry.dump())")
        if not isinstance(payload_str, str) or not payload_str:
            raise RuntimeError("Empty telemetry payload from Shaka player")
        args.out.parent.mkdir(parents=True, exist_ok=True)
        tmp = args.out.with_suffix(".tmp")
        tmp.write_text(payload_str, encoding="utf-8")
        tmp.replace(args.out)
    finally:
        if cdp is not None:
            cdp.close()
        proc.terminate()
        try:
            proc.wait(timeout=4.0)
        except subprocess.TimeoutExpired:
            proc.kill()
        subprocess.run(["pkill", "-9", "-f", "chromium"], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        shutil.rmtree(profile_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
