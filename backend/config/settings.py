"""
Django settings for Jimamet Medical Nutrition Platform.
"""

import os
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")

DEBUG = os.getenv("DEBUG", "False") == "True"
SECRET_KEY = os.getenv("SECRET_KEY", "").strip()
if not SECRET_KEY:
    if DEBUG:
        SECRET_KEY = "django-insecure-local-dev-only"
    else:
        raise RuntimeError("SECRET_KEY environment variable must be set when DEBUG=False.")
ALLOWED_HOSTS = ["*"] if DEBUG else [h.strip() for h in os.getenv("ALLOWED_HOSTS", "localhost,127.0.0.1").split(",") if h.strip()]

# Application definition
INSTALLED_APPS = [
    "daphne",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.staticfiles",
    # Third party
    "rest_framework",
    "corsheaders",
    "channels",
    # Local apps
    "api",
]

MIDDLEWARE = [
    "django.middleware.gzip.GZipMiddleware",
    "django.middleware.security.SecurityMiddleware",
    "corsheaders.middleware.CorsMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
]

ROOT_URLCONF = "config.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
            ],
        },
    },
]

WSGI_APPLICATION = "config.wsgi.application"
ASGI_APPLICATION = "config.asgi.application"

# Database — in-memory placeholder for Django internals; all app data lives in Supabase
DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": ":memory:",
    }
}

# Upload limits aligned with detection_controller (25 MB video + multipart overhead)
DATA_UPLOAD_MAX_MEMORY_SIZE = 26 * 1024 * 1024
FILE_UPLOAD_MAX_MEMORY_SIZE = 26 * 1024 * 1024

def _redis_url_for_db(url: str, db: int) -> str:
    """Return a Redis URL targeting a specific logical DB index without losing auth or TLS query params."""
    parts = urlsplit(url)
    if parts.scheme == "unix":
        query = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k != "db"]
        query.append(("db", str(db)))
        return f"unix://{parts.path}?{urlencode(query)}"
    return urlunsplit((parts.scheme, parts.netloc, f"/{db}", parts.query, parts.fragment))


REDIS_URL = os.getenv("REDIS_URL", "").strip()
if REDIS_URL:
    # Isolate Redis logical DBs so cache.clear() on /1 never flushes Channels (/0) or revoked tokens (/2)
    REDIS_CHANNELS_URL = _redis_url_for_db(REDIS_URL, 0)
    REDIS_CACHE_URL = _redis_url_for_db(REDIS_URL, 1)
    REDIS_REVOCATIONS_URL = _redis_url_for_db(REDIS_URL, 2)
    CACHES = {
        "default": {
            "BACKEND": "django.core.cache.backends.redis.RedisCache",
            "LOCATION": REDIS_CACHE_URL,
        },
        "auth_revocations": {
            "BACKEND": "django.core.cache.backends.redis.RedisCache",
            "LOCATION": REDIS_REVOCATIONS_URL,
            "KEY_PREFIX": "rev",
        },
    }
    CHANNEL_LAYERS = {
        "default": {
            "BACKEND": "channels_redis.core.RedisChannelLayer",
            "CONFIG": {
                "hosts": [
                    {
                        "address": REDIS_CHANNELS_URL,
                        # redis-py 8.x defaults socket_timeout=5s, colliding with channels_redis brpop_timeout=5s
                        "socket_timeout": 30,
                        "socket_connect_timeout": 5,
                    }
                ]
            },
        }
    }
else:
    # shortcut: in-memory cache and channel layer only work in 1 process, set REDIS_URL before running >1 worker
    CACHES = {
        "default": {
            "BACKEND": "django.core.cache.backends.locmem.LocMemCache",
            "LOCATION": "jimamet-cache",
            "OPTIONS": {"MAX_ENTRIES": 2000},
        },
        "auth_revocations": {
            "BACKEND": "django.core.cache.backends.locmem.LocMemCache",
            "LOCATION": "jimamet-revocations",
            "OPTIONS": {"MAX_ENTRIES": 50000},
        },
    }
    CHANNEL_LAYERS = {
        "default": {
            "BACKEND": "channels.layers.InMemoryChannelLayer",
        },
    }

# Supabase & Direct PostgreSQL configuration
SUPABASE_URL = os.getenv("SUPABASE_URL", "").strip()
SUPABASE_KEY = os.getenv("SUPABASE_KEY", "").strip()
SUPABASE_REST_URL = os.getenv("SUPABASE_REST_URL", "").strip()
DATABASE_URL = os.getenv("DATABASE_URL", "").strip()
if not DEBUG and not (SUPABASE_URL and SUPABASE_KEY and (DATABASE_URL or SUPABASE_REST_URL)):
    raise RuntimeError(
        "SUPABASE_URL, SUPABASE_KEY, and either DATABASE_URL or SUPABASE_REST_URL must be set when DEBUG=False."
    )

# Password validation
AUTH_PASSWORD_VALIDATORS = [
    {"NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator"},
    {"NAME": "django.contrib.auth.password_validation.MinimumLengthValidator"},
    {"NAME": "django.contrib.auth.password_validation.CommonPasswordValidator"},
    {"NAME": "django.contrib.auth.password_validation.NumericPasswordValidator"},
]

# Internationalization
LANGUAGE_CODE = "id"
TIME_ZONE = "Asia/Jakarta"
USE_I18N = True
USE_TZ = True

# Static files
STATIC_URL = "static/"

# Default primary key field type
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

# CORS
CORS_ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.getenv("CORS_ALLOWED_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000").split(",")
    if origin.strip()
]
# Allow RFC1918 LAN & tunnel dev origins only when DEBUG=True; production must list explicit origins
CORS_ALLOWED_ORIGIN_REGEXES = (
    [
        r"^https?://localhost(:\d+)?$",
        r"^https?://127\.0\.0\.1(:\d+)?$",
        r"^https?://(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$",
        r"^https?://([a-zA-Z0-9-]+\.)+ngrok(-free)?\.(app|dev|io|pro)$",
        r"^https?://([a-zA-Z0-9-]+\.)+(trycloudflare\.com|devtunnels\.ms|loca\.lt)$",
    ]
    if DEBUG
    else []
)
CORS_ALLOW_CREDENTIALS = True

# CSRF — trust localhost in DEBUG plus explicit origins in production
_extra_csrf = [
    origin.strip()
    for origin in os.getenv("CSRF_TRUSTED_ORIGINS", "").split(",")
    if origin.strip()
]
CSRF_TRUSTED_ORIGINS = list(dict.fromkeys(
    CORS_ALLOWED_ORIGINS + (["https://localhost:3000", "https://127.0.0.1:3000"] if DEBUG else []) + _extra_csrf
))

# Proxy trust for rate-limiting (prevents X-Forwarded-For spoofing while preserving real web client IPs)
TRUSTED_PROXY_SECRET = os.getenv("TRUSTED_PROXY_SECRET", "").strip()
try:
    _NUM_PROXIES = max(0, int(os.getenv("NUM_PROXIES", "0")))
except ValueError:
    _NUM_PROXIES = 0

# REST Framework — custom Supabase token auth + rate throttling
REST_FRAMEWORK = {
    "DEFAULT_AUTHENTICATION_CLASSES": [
        "api.supabase_auth.SupabaseTokenAuthentication",
    ],
    "DEFAULT_PERMISSION_CLASSES": [
        "rest_framework.permissions.AllowAny",
    ],
    **(
        {}
        if DEBUG
        else {
            "DEFAULT_RENDERER_CLASSES": [
                "rest_framework.renderers.JSONRenderer",
            ],
        }
    ),
    "DEFAULT_THROTTLE_CLASSES": [
        "api.throttles.TrustedAnonRateThrottle",
        "api.throttles.TrustedUserRateThrottle",
    ],
    "NUM_PROXIES": _NUM_PROXIES,
    "DEFAULT_THROTTLE_RATES": {
        "anon": "120/min",
        "user": "300/min",
        "auth_login": "10/min",
        "auth_login_account": "15/min",
        "auth_register": "5/hour",
        "coach_chat": "25/min",
        "consultation_create": "10/min",
        "consultation_chat": "60/min",
        "food_create": "60/min",
        "food_request_create": "10/min",
        "detect_food": "30/min",
        "detect_frame": "180/min",
        "detect_video": "5/min",
        "rag_search": "60/min",
        "rag_sync": "5/min",
    },
}

# Security headers (strict when DEBUG=False)
SECURE_CONTENT_TYPE_NOSNIFF = True
X_FRAME_OPTIONS = "DENY"
if not DEBUG:
    def _env_bool(name: str, default: bool = False) -> bool:
        raw = os.getenv(name)
        if raw is None:
            return default
        return raw.strip().lower() in ("true", "1", "yes")

    SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")
    CSRF_COOKIE_SECURE = True
    SESSION_COOKIE_SECURE = True
    if _env_bool("SECURE_SSL_REDIRECT", False):
        SECURE_SSL_REDIRECT = True
        SECURE_REDIRECT_EXEMPT = [r"^api/health/$", r"^api/ready/$"]

    # Decouple HSTS from SECURE_SSL_REDIRECT so TLS-terminating proxies can still enforce HSTS
    _default_hsts = "31536000" if (_env_bool("SECURE_SSL_REDIRECT", False) or _env_bool("SECURE_HSTS_ENABLED", False)) else "0"
    try:
        _hsts_seconds = max(0, int(os.getenv("SECURE_HSTS_SECONDS", _default_hsts)))
    except ValueError:
        _hsts_seconds = 0
    if _hsts_seconds > 0:
        SECURE_HSTS_SECONDS = _hsts_seconds
        SECURE_HSTS_INCLUDE_SUBDOMAINS = True

# Always emit application & error logs to stdout/stderr (even when DEBUG=False on a VPS)
LOGGING = {
    "version": 1,
    "disable_existing_loggers": False,
    "formatters": {
        "standard": {
            "format": "[%(asctime)s] %(levelname)s %(name)s: %(message)s",
        },
    },
    "handlers": {
        "console": {
            "class": "logging.StreamHandler",
            "formatter": "standard",
        },
    },
    "loggers": {
        "django": {
            "handlers": ["console"],
            "level": os.getenv("DJANGO_LOG_LEVEL", "WARNING"),
            "propagate": False,
        },
        "api": {
            "handlers": ["console"],
            "level": os.getenv("API_LOG_LEVEL", "INFO"),
            "propagate": False,
        },
    },
}
