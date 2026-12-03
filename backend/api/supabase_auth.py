import secrets
from urllib.parse import parse_qs

from django.contrib.auth.hashers import make_password, check_password as _check_password
from django.contrib.auth.models import AnonymousUser
from django.core.signing import BadSignature, SignatureExpired, TimestampSigner
from rest_framework.authentication import BaseAuthentication
from rest_framework.exceptions import AuthenticationFailed
from rest_framework.permissions import BasePermission

from api.supabase_client import supabase
from api import cache as app_cache

_USER_SIGNER = TimestampSigner(salt="jimamet-user-auth")
_NUTRITIONIST_SIGNER = TimestampSigner(salt="jimamet-nutritionist-auth")
_WS_SIGNER = TimestampSigner(salt="jimamet-ws-ticket")
USER_TOKEN_MAX_AGE = 60 * 60 * 24 * 7  # 7 days
NUTRITIONIST_TOKEN_MAX_AGE = 60 * 60 * 24 * 7  # 7 days
WS_TOKEN_MAX_AGE = 120  # 2 minutes, single-use ticket


def hash_password(raw_password: str) -> str:
    """Hash password menggunakan Django PBKDF2 hasher (aman)."""
    return make_password(raw_password)


def verify_password(raw_password: str, hashed: str) -> bool:
    """Verifikasi password plain text terhadap hash-nya."""
    return _check_password(raw_password, hashed)


def sign_user_token(user_id: str) -> str:
    """Generate an unforgeable, expiring multi-device signed token for a regular user."""
    payload = f"{user_id}|{secrets.token_hex(12)}"
    return f"usr_{_USER_SIGNER.sign(payload)}"


def verify_user_token(token: str) -> str | None:
    """Verify signed user token and return user_id, or None if invalid/revoked."""
    if not token or not token.startswith("usr_"):
        return None
    if app_cache.revocation_get(app_cache.key_revoked_token(token)):
        return None
    try:
        unsigned = _USER_SIGNER.unsign(token[4:], max_age=USER_TOKEN_MAX_AGE)
        return unsigned.split("|", 1)[0]
    except (BadSignature, SignatureExpired):
        return None


def sign_nutritionist_token(nutritionist_id: str) -> str:
    """Generate an unforgeable, expiring signed token for a nutritionist."""
    payload = f"{nutritionist_id}|{secrets.token_hex(12)}"
    return f"ag_{_NUTRITIONIST_SIGNER.sign(payload)}"


def verify_nutritionist_token(token: str) -> str | None:
    """Verify signed nutritionist token and return nutritionist_id, or None."""
    if not token or not token.startswith("ag_"):
        return None
    if app_cache.revocation_get(app_cache.key_revoked_token(token)):
        return None
    try:
        unsigned = _NUTRITIONIST_SIGNER.unsign(token[3:], max_age=NUTRITIONIST_TOKEN_MAX_AGE)
        return unsigned.split("|", 1)[0]
    except (BadSignature, SignatureExpired):
        return None


def sign_ws_token(user, auth_token: str = "") -> str:
    """Issue a short-lived, single-use signed WebSocket ticket bound to the parent session."""
    role = getattr(user, "role", "user")
    nonce = secrets.token_hex(8)
    session_digest = app_cache.token_digest(auth_token) if auth_token else ""
    return _WS_SIGNER.sign(f"{role}|{user.id}|{nonce}|{session_digest}")


def verify_ws_token(ws_token: str) -> dict | None:
    """Verify and atomically consume a signed single-use WebSocket ticket."""
    if not ws_token:
        return None
    try:
        unsigned = _WS_SIGNER.unsign(ws_token, max_age=WS_TOKEN_MAX_AGE)
        parts = unsigned.split("|")
        if len(parts) != 4:
            return None
        role, user_id, nonce, session_digest = parts
        if role not in ("user", "nutritionist") or not user_id or not nonce:
            return None
        if session_digest and app_cache.revocation_get(app_cache.key_revoked_session_digest(session_digest)):
            return None
        used_key = app_cache.key_used_ws_token(nonce)
        if not app_cache.revocation_add(used_key, True, WS_TOKEN_MAX_AGE):
            return None
        result = {"id": user_id, "role": role}
        if session_digest:
            result["session_digest"] = session_digest
        return result
    except (BadSignature, SignatureExpired, ValueError):
        return None


def authenticate_ws_query(query_string: bytes) -> dict | None:
    """Authenticate a WebSocket connection strictly via short-lived single-use ?ws_token=..."""
    params = parse_qs(query_string.decode("utf-8", errors="ignore"))
    ws_token = (params.get("ws_token") or [""])[0].strip()
    if not ws_token:
        return None
    return verify_ws_token(ws_token)


class SupabaseUser(AnonymousUser):
    """
    Custom user model representing a normal user authenticated via Supabase token.
    Uses English naming matching schema v2.
    """

    is_active = True
    is_authenticated = True
    role = "user"

    def __init__(self, user_data: dict):
        self.id = user_data.get("id")
        self.username = user_data.get("username")
        self.email = user_data.get("email")
        self.full_name = user_data.get("full_name", "")

    @property
    def pk(self):
        return self.id

    @property
    def is_anonymous(self):
        return False

    def __str__(self):
        return self.username or self.email or str(self.id)

    def get_full_name(self):
        return self.full_name


class AhliGiziUser(AnonymousUser):
    """Custom user model representing a Nutritionist (Ahli Gizi)."""

    is_active = True
    is_authenticated = True
    role = "nutritionist"

    def __init__(self, user_data: dict):
        self.id = user_data.get("id")
        self.username = user_data.get("username")
        self.email = user_data.get("email")
        self.full_name = user_data.get("full_name", "")
        self.specialization = user_data.get("specialization", "")
        self.license_number = user_data.get("license_number", "")
        self.raw_data = dict(user_data)

    @property
    def pk(self):
        return self.id

    @property
    def is_anonymous(self):
        return False

    def __str__(self):
        return f"Nutritionist: {self.username}"

    def get_full_name(self):
        return self.full_name


class SupabaseTokenAuthentication(BaseAuthentication):
    """
    DRF authentication backend validating signed multi-device tokens (usr_ / ag_)
    with 5-minute user profile caching and zero DB hits on unsigned/forged tokens.
    """

    def authenticate(self, request):
        auth_header = request.headers.get("Authorization", "")
        token = ""
        if auth_header.startswith("Token "):
            token = auth_header[6:].strip()
        elif auth_header.startswith("Bearer "):
            token = auth_header[7:].strip()
        else:
            return None

        if not token:
            return None

        if token.startswith("ag_"):
            return self._authenticate_ahli_gizi(token)

        if token.startswith("usr_"):
            return self._authenticate_signed_user(token)

        raise AuthenticationFailed("Token tidak valid atau sudah kedaluwarsa. Silakan login ulang.")

    def _authenticate_signed_user(self, token: str):
        user_id = verify_user_token(token)
        if not user_id:
            raise AuthenticationFailed("Token tidak valid atau sudah kedaluwarsa.")

        cache_key = app_cache.key_auth_token(token)
        cached = app_cache.get(cache_key)
        if cached is not None:
            return (SupabaseUser(cached), token)

        try:
            rows = supabase.select("users", {"id": f"eq.{user_id}"})
            if not rows:
                raise AuthenticationFailed("Token tidak valid.")
            user_data = {k: v for k, v in rows[0].items() if k not in ("password", "token")}
            app_cache.set(cache_key, user_data, app_cache.TTL_AUTH_TOKEN)
            return (SupabaseUser(user_data), token)
        except AuthenticationFailed:
            raise
        except Exception:
            raise AuthenticationFailed("Gagal memverifikasi token.")

    def _authenticate_ahli_gizi(self, token: str):
        ahli_id = verify_nutritionist_token(token)
        if not ahli_id:
            raise AuthenticationFailed("Token ahli gizi tidak valid atau sudah kedaluwarsa.")

        cache_key = app_cache.key_auth_token(token)
        cached = app_cache.get(cache_key)
        if cached is not None:
            return (AhliGiziUser(cached), token)

        try:
            rows = supabase.select("nutritionists", {"id": f"eq.{ahli_id}"})
            if not rows:
                raise AuthenticationFailed("Token ahli gizi tidak valid.")
            user_data = {k: v for k, v in rows[0].items() if k not in ("password", "token")}
            app_cache.set(cache_key, user_data, app_cache.TTL_AUTH_TOKEN)
            return (AhliGiziUser(user_data), token)
        except AuthenticationFailed:
            raise
        except Exception:
            raise AuthenticationFailed("Gagal memverifikasi token ahli gizi.")

    def authenticate_header(self, request):
        return "Token"


class IsPatientUser(BasePermission):
    """Allow only regular patient accounts (blocks nutritionists from patient-only endpoints)."""

    message = "Endpoint ini hanya tersedia untuk akun pasien."

    def has_permission(self, request, view):
        user = getattr(request, "user", None)
        return bool(user and user.is_authenticated and getattr(user, "role", "user") != "nutritionist")
