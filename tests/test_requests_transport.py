"""Exercise the real HTTP clients used by identity and streamed downloads."""

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs

import pytest
import requests

from lingbot_map.workspace import identity


@pytest.fixture
def provider():
    calls = []
    payload = bytes(range(256)) * 17

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            calls.append((self.path, self.headers["Content-Type"], parse_qs(body.decode())))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({"id_token": "synthetic-token"}).encode())

        def do_GET(self):
            if self.path in {"/redirect", "/redirect-again"}:
                self.send_response(302)
                self.send_header(
                    "Location", "/redirect-again" if self.path == "/redirect" else "/download"
                )
                self.end_headers()
                return
            self.send_response(503 if self.path == "/unavailable" else 200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"keys": []}' if self.path == "/certs" else payload)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", calls, payload
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_google_exchange_uses_real_requests_and_google_transport(provider, monkeypatch):
    base, calls, _ = provider
    original_session = requests.Session
    transport_calls = []

    class LocalSession(original_session):
        def __init__(self):
            super().__init__()
            self.trust_env = False

        def request(self, method, url, **kwargs):
            path = {
                "https://oauth2.googleapis.com/token": "/token",
                "https://www.googleapis.com/oauth2/v1/certs": "/certs",
            }[url]
            transport_calls.append((method.upper(), path, kwargs["timeout"]))
            return super().request(method, base + path, **kwargs)

    claims = {"sub": "synthetic-user", "nonce": "browser-nonce", "email_verified": True}

    def verify(token, request, audience):
        assert token == "synthetic-token" and audience == "client-id"
        response = request(url="https://www.googleapis.com/oauth2/v1/certs", timeout=999)
        assert response.status == 200
        assert response.headers["Content-Type"] == "application/json"
        assert json.loads(response.data) == {"keys": []}
        return claims

    monkeypatch.setattr(identity.requests, "Session", LocalSession)
    # Provider signature verification is already tested separately. This test covers
    # actual Requests form encoding and Google's Requests response adapter over HTTP.
    monkeypatch.setattr(identity, "verify_oauth2_token", verify)
    assert (
        identity.exchange_google_code(
            client_id="client-id",
            client_secret="synthetic-secret",
            redirect_uri="https://wayline.example/auth/google/callback",
            code="code + &",
            verifier="pkce-verifier",
            nonce="browser-nonce",
        )
        == claims
    )
    assert transport_calls == [("POST", "/token", 15), ("GET", "/certs", 15)]
    assert calls == [
        (
            "/token",
            "application/x-www-form-urlencoded",
            {
                "client_id": ["client-id"],
                "client_secret": ["synthetic-secret"],
                "code": ["code + &"],
                "redirect_uri": ["https://wayline.example/auth/google/callback"],
                "grant_type": ["authorization_code"],
                "code_verifier": ["pkce-verifier"],
            },
        )
    ]


def test_redirected_stream_preserves_bytes_and_acyclic_history(provider):
    base, _, payload = provider
    with requests.Session() as session:
        session.trust_env = False
        with session.get(base + "/redirect", stream=True, timeout=2) as response:
            response.raise_for_status()
            assert b"".join(response.iter_content(chunk_size=113)) == payload
            assert response.url == base + "/download"
            assert [item.status_code for item in response.history] == [302, 302]
            assert response.history[0].history == []
            assert all(item not in item.history for item in response.history)


def test_download_http_failure_is_not_silently_accepted(provider):
    base, _, _ = provider
    with requests.Session() as session:
        session.trust_env = False
        with session.get(base + "/unavailable", stream=True, timeout=2) as response:
            with pytest.raises(requests.HTTPError) as error:
                response.raise_for_status()
            assert error.value.response.status_code == 503
