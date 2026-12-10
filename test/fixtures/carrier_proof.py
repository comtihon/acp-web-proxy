"""Carrier's runner-proof verification, for cross-checking the client.

Copied verbatim (minus the pod half) from ai-agents-carrier
app/infrastructure/auth/agent_identity.py; keep in sync when that changes.

    python3 carrier_proof.py   reads a JSON list of {"proof", "token", "thumbprints",
                               "method", "url", "max_age"?, "now"?} on stdin (one
                               replay cache for all) and prints a list of
                               {"ok": true, "thumbprint"} | {"ok": false, "error"}.
"""
from __future__ import annotations

import base64
import hashlib
import json
import sys
import time
from typing import Any

import jwt

PROOF_TYP = "carrier-proof+jwt"


class IdentityError(Exception):
    pass


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def jwk_thumbprint(jwk: dict[str, Any]) -> str:
    kty = jwk.get("kty")
    if kty == "EC":
        members = {k: jwk[k] for k in ("crv", "kty", "x", "y")}
    else:
        raise IdentityError("unsupported key type")
    canonical = json.dumps(members, separators=(",", ":"), sort_keys=True).encode()
    return b64u(hashlib.sha256(canonical).digest())


def normalize_public_jwk(jwk: Any) -> dict[str, Any]:
    if not isinstance(jwk, dict) or jwk.get("kty") != "EC" or jwk.get("crv") != "P-256":
        raise IdentityError("device key must be an EC P-256 public JWK")
    if "d" in jwk:
        raise IdentityError("device key must not contain private material")
    out = {k: str(jwk[k]) for k in ("kty", "crv", "x", "y") if k in jwk}
    if len(out) != 4:
        raise IdentityError("device key is incomplete")
    jwt.algorithms.ECAlgorithm.from_jwk(json.dumps(out))
    return out


class ProofReplayCache:
    def __init__(self) -> None:
        self._seen: dict[str, float] = {}

    def check_and_add(self, jti: str, ttl: float) -> bool:
        now = time.monotonic()
        if self._seen.get(jti, 0) > now:
            return False
        self._seen[jti] = now + ttl
        return True


def verify_runner_proof(proof, grant_token, allowed_thumbprints, *, method, url, max_age, replay, now=None) -> str:
    try:
        header = jwt.get_unverified_header(proof)
    except jwt.PyJWTError:
        raise IdentityError("malformed proof") from None
    if header.get("typ") != PROOF_TYP or header.get("alg") != "ES256":
        raise IdentityError("proof must be an ES256 carrier-proof+jwt")
    jwk = normalize_public_jwk(header.get("jwk"))
    thumb = jwk_thumbprint(jwk)
    if thumb not in allowed_thumbprints:
        raise IdentityError("proof key is not the one this grant is bound to")
    key = jwt.algorithms.ECAlgorithm.from_jwk(json.dumps(jwk))
    try:
        claims = jwt.decode(proof, key, algorithms=["ES256"], options={"verify_aud": False, "verify_exp": False})
    except jwt.PyJWTError:
        raise IdentityError("bad proof signature") from None
    t = now if now is not None else time.time()
    iat = claims.get("iat")
    if not isinstance(iat, (int, float)) or abs(t - iat) > max_age:
        raise IdentityError("stale proof")
    if str(claims.get("htm", "")).upper() != method.upper():
        raise IdentityError("proof is for another method")
    if str(claims.get("htu", "")).split("?", 1)[0].rstrip("/") != url.split("?", 1)[0].rstrip("/"):
        raise IdentityError("proof is for another URL")
    if claims.get("ath") != b64u(hashlib.sha256(grant_token.encode()).digest()):
        raise IdentityError("proof is for another grant")
    jti = claims.get("jti")
    if not isinstance(jti, str) or not jti or not replay.check_and_add(jti, 2 * max_age):
        raise IdentityError("proof replayed")
    return thumb


if __name__ == "__main__":
    replay = ProofReplayCache()
    results = []
    for case in json.load(sys.stdin):
        try:
            thumb = verify_runner_proof(
                case["proof"], case["token"], set(case["thumbprints"]), method=case["method"],
                url=case["url"], max_age=case.get("max_age", 300), replay=replay, now=case.get("now"),
            )
            results.append({"ok": True, "thumbprint": thumb})
        except IdentityError as exc:
            results.append({"ok": False, "error": str(exc)})
    print(json.dumps(results))
