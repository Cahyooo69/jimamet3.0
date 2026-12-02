import atexit
from contextlib import contextmanager
from datetime import date, datetime, timezone
from decimal import Decimal
import logging
import re
import threading
from urllib.parse import parse_qsl, urlsplit
from uuid import UUID

from django.conf import settings
import requests

logger = logging.getLogger(__name__)

_ALLOWED_TABLES = frozenset(
    {
        "users",
        "images",
        "food_records",
        "nutritionists",
        "consultations",
        "consultation_messages",
        "coach_sessions",
        "coach_messages",
        "validated_foods",
        "rag_documents",
    }
)

# PostgREST embedded relations supported by direct SQL LEFT JOIN -> jsonb_build_object
_EMBEDDED_RELATIONS = {
    ("consultations", "users"): ("user_id", "id"),
    ("food_records", "images"): ("image_id", "id"),
}

_IDENT_RE = re.compile(r"^[a-z_][a-z0-9_]*$")
_BUCKET_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z")
_STORAGE_SEGMENT_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
_REL_RE = re.compile(r"^([a-z_][a-z0-9_]*)\(([^()]+)\)$")
_BINARY_OPS = {
    "eq": "=",
    "neq": "!=",
    "gt": ">",
    "gte": ">=",
    "lt": "<",
    "lte": "<=",
}


def _validate_table(table: str) -> str:
    if table not in _ALLOWED_TABLES:
        raise ValueError(f"Table '{table}' is not in the allowed schema allowlist.")
    return table


def _validate_ident(name: str) -> str:
    if not name or not _IDENT_RE.match(name):
        raise ValueError(f"Invalid SQL identifier: {name!r}")
    return name


def _split_top_level(expr: str) -> list[str]:
    """Split a PostgREST expression on top-level commas, preserving parenthesized groups."""
    parts: list[str] = []
    depth = 0
    start = 0
    for idx, ch in enumerate(expr):
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth < 0:
                raise ValueError(f"Unbalanced parentheses in filter expression: {expr!r}")
        elif ch == "," and depth == 0:
            item = expr[start:idx].strip()
            if item:
                parts.append(item)
            start = idx + 1
    if depth != 0:
        raise ValueError(f"Unbalanced parentheses in filter expression: {expr!r}")
    tail = expr[start:].strip()
    if tail:
        parts.append(tail)
    return parts


def _normalize_value(value):
    """Normalize psycopg native types to match PostgREST JSON shapes across all callers."""
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, dict):
        return {k: _normalize_value(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_normalize_value(v) for v in value]
    return value


def _normalize_row(row: dict) -> dict:
    return {k: _normalize_value(v) for k, v in row.items()}


def _parse_in_values(raw: str) -> list[str]:
    text = raw.strip()
    if not (text.startswith("(") and text.endswith(")")):
        raise ValueError(f"Invalid PostgREST 'in' filter: {raw!r}")
    inner = text[1:-1].strip()
    if not inner:
        return []
    out: list[str] = []
    for item in inner.split(","):
        cleaned = item.strip()
        if len(cleaned) >= 2 and cleaned[0] == '"' and cleaned[-1] == '"':
            cleaned = cleaned[1:-1]
        out.append(cleaned)
    return out


def _compile_column_filter(sql_mod, col: str, expr: str):
    """Compile a single PostgREST column filter (e.g. 'eq.foo', 'in.(a,b)', 'is.null') to SQL."""
    _validate_ident(col)
    col_ref = sql_mod.SQL("t.{}").format(sql_mod.Identifier(col))
    if not isinstance(expr, str) or "." not in expr:
        raise ValueError(f"Unsupported filter syntax for '{col}': {expr!r}")

    if expr == "not.is.null":
        return sql_mod.SQL("{} IS NOT NULL").format(col_ref), []

    op, rest = expr.split(".", 1)
    if op in _BINARY_OPS:
        return sql_mod.SQL("{} {} %s").format(col_ref, sql_mod.SQL(_BINARY_OPS[op])), [rest]
    if op == "is":
        val = rest.lower()
        if val == "null":
            return sql_mod.SQL("{} IS NULL").format(col_ref), []
        if val == "not_null":
            return sql_mod.SQL("{} IS NOT NULL").format(col_ref), []
        if val == "true":
            return sql_mod.SQL("{} IS TRUE").format(col_ref), []
        if val == "false":
            return sql_mod.SQL("{} IS FALSE").format(col_ref), []
        raise ValueError(f"Unsupported 'is' filter value for '{col}': {rest!r}")
    if op == "in":
        values = _parse_in_values(rest)
        if not values:
            return sql_mod.SQL("FALSE"), []
        placeholders = sql_mod.SQL(", ").join(sql_mod.Placeholder() for _ in values)
        return sql_mod.SQL("{} IN ({})").format(col_ref, placeholders), values

    raise ValueError(f"Unsupported filter operator '{op}' on column '{col}'.")


def _compile_group_filter(sql_mod, combinator: str, expr: str):
    """Compile a PostgREST 'and' / 'or' group expression like '(a.gte.1,a.lt.2)'."""
    text = (expr or "").strip()
    if not (text.startswith("(") and text.endswith(")")):
        raise ValueError(f"Invalid '{combinator}' filter group: {expr!r}")
    items = _split_top_level(text[1:-1])
    if not items:
        raise ValueError(f"Empty '{combinator}' filter group.")

    clauses = []
    values = []
    for item in items:
        if "." not in item:
            raise ValueError(f"Invalid filter item inside '{combinator}': {item!r}")
        col, col_expr = item.split(".", 1)
        clause, item_vals = _compile_column_filter(sql_mod, col.strip(), col_expr)
        clauses.append(clause)
        values.extend(item_vals)

    joiner = sql_mod.SQL(" AND ") if combinator == "and" else sql_mod.SQL(" OR ")
    return sql_mod.SQL("({})").format(joiner.join(clauses)), values


def _build_where_from_params(sql_mod, params: dict | None):
    clauses = []
    values = []
    for key, val in (params or {}).items():
        if key in ("select", "order", "limit", "offset"):
            continue
        if key in ("and", "or"):
            clause, sub_vals = _compile_group_filter(sql_mod, key, val)
        else:
            clause, sub_vals = _compile_column_filter(sql_mod, key, val)
        clauses.append(clause)
        values.extend(sub_vals)
    if not clauses:
        return sql_mod.SQL(""), []
    return sql_mod.SQL(" WHERE ") + sql_mod.SQL(" AND ").join(clauses), values


def _build_where_from_match(sql_mod, match: dict):
    if not match:
        raise ValueError("Refusing UPDATE/DELETE without match filter.")
    clauses = []
    values = []
    for col, val in match.items():
        _validate_ident(col)
        col_ref = sql_mod.SQL("t.{}").format(sql_mod.Identifier(col))
        if val is None:
            clauses.append(sql_mod.SQL("{} IS NULL").format(col_ref))
        else:
            clauses.append(sql_mod.SQL("{} = %s").format(col_ref))
            values.append(val)
    return sql_mod.SQL(" WHERE ") + sql_mod.SQL(" AND ").join(clauses), values


def _build_select_parts(sql_mod, table: str, select_expr: str):
    """Build SELECT projection list and optional LEFT JOIN clauses for embedded PostgREST relations."""
    select_items = []
    join_clauses = []
    join_idx = 0

    for token in _split_top_level(select_expr or "*"):
        if token == "*":
            select_items.append(sql_mod.SQL("t.*"))
            continue

        rel_match = _REL_RE.match(token)
        if rel_match:
            rel_table = _validate_table(rel_match.group(1))
            rel_key = (table, rel_table)
            if rel_key not in _EMBEDDED_RELATIONS:
                raise ValueError(f"Unsupported embedded relation '{rel_table}' on table '{table}'.")
            fk_col, pk_col = _EMBEDDED_RELATIONS[rel_key]
            alias = sql_mod.Identifier(f"j{join_idx}")
            join_idx += 1

            join_clauses.append(
                sql_mod.SQL(" LEFT JOIN public.{} AS {} ON t.{} = {}.{}").format(
                    sql_mod.Identifier(rel_table),
                    alias,
                    sql_mod.Identifier(fk_col),
                    alias,
                    sql_mod.Identifier(pk_col),
                )
            )

            rel_cols = [_validate_ident(c.strip()) for c in rel_match.group(2).split(",") if c.strip()]
            if not rel_cols:
                raise ValueError(f"Empty column list for embedded relation '{rel_table}'.")
            kv_pairs = []
            for rc in rel_cols:
                kv_pairs.append(sql_mod.Literal(rc))
                kv_pairs.append(sql_mod.SQL("{}.{}").format(alias, sql_mod.Identifier(rc)))

            select_items.append(
                sql_mod.SQL("CASE WHEN {}.{} IS NULL THEN NULL ELSE jsonb_build_object({}) END AS {}").format(
                    alias,
                    sql_mod.Identifier(pk_col),
                    sql_mod.SQL(", ").join(kv_pairs),
                    sql_mod.Identifier(rel_table),
                )
            )
            continue

        _validate_ident(token)
        select_items.append(sql_mod.SQL("t.{}").format(sql_mod.Identifier(token)))

    if not select_items:
        select_items.append(sql_mod.SQL("t.*"))
    return sql_mod.SQL(", ").join(select_items), sql_mod.SQL("").join(join_clauses)


def _build_order_clause(sql_mod, order_expr: str | None):
    if not order_expr:
        return sql_mod.SQL("")
    order_items = []
    for raw_part in order_expr.split(","):
        part = raw_part.strip()
        if not part:
            continue
        segments = part.split(".")
        col = _validate_ident(segments[0])
        direction = "ASC"
        nulls = ""
        for mod in segments[1:]:
            lower = mod.lower()
            if lower == "asc":
                direction = "ASC"
            elif lower == "desc":
                direction = "DESC"
            elif lower == "nullsfirst":
                nulls = " NULLS FIRST"
            elif lower == "nullslast":
                nulls = " NULLS LAST"
            else:
                raise ValueError(f"Unsupported ORDER BY modifier: {mod!r}")
        order_items.append(
            sql_mod.SQL("t.{} {}{}").format(
                sql_mod.Identifier(col),
                sql_mod.SQL(direction),
                sql_mod.SQL(nulls),
            )
        )
    if not order_items:
        return sql_mod.SQL("")
    return sql_mod.SQL(" ORDER BY ") + sql_mod.SQL(", ").join(order_items)


def _build_select_sql(sql_mod, table: str, params: dict | None):
    _validate_table(table)
    params = params or {}
    select_sql, join_sql = _build_select_parts(sql_mod, table, params.get("select", "*"))
    where_sql, values = _build_where_from_params(sql_mod, params)
    order_sql = _build_order_clause(sql_mod, params.get("order"))

    limit_sql = sql_mod.SQL("")
    if "limit" in params and params["limit"] not in (None, ""):
        limit_val = int(params["limit"])
        if limit_val < 0:
            raise ValueError("LIMIT cannot be negative.")
        limit_sql = sql_mod.SQL(" LIMIT %s")
        values.append(limit_val)

    offset_sql = sql_mod.SQL("")
    if "offset" in params and params["offset"] not in (None, ""):
        offset_val = int(params["offset"])
        if offset_val < 0:
            raise ValueError("OFFSET cannot be negative.")
        offset_sql = sql_mod.SQL(" OFFSET %s")
        values.append(offset_val)

    query = (
        sql_mod.SQL("SELECT {} FROM public.{} AS t").format(select_sql, sql_mod.Identifier(table))
        + join_sql
        + where_sql
        + order_sql
        + limit_sql
        + offset_sql
    )
    return query, values


def _build_count_sql(sql_mod, table: str, params: dict | None):
    _validate_table(table)
    where_sql, values = _build_where_from_params(sql_mod, params)
    query = sql_mod.SQL("SELECT COUNT(*) AS cnt FROM public.{} AS t").format(sql_mod.Identifier(table)) + where_sql
    return query, values


def _build_insert_sql(sql_mod, table: str, rows: list[dict]):
    _validate_table(table)
    if not rows:
        raise ValueError("Cannot INSERT empty row list.")
    cols = [_validate_ident(k) for k in rows[0].keys()]
    col_set = set(cols)
    for row in rows[1:]:
        if set(row.keys()) != col_set:
            raise ValueError("All rows in insert_many must share identical columns.")

    col_sql = sql_mod.SQL(", ").join(sql_mod.Identifier(c) for c in cols)
    row_tpl = sql_mod.SQL("({})").format(sql_mod.SQL(", ").join(sql_mod.Placeholder() for _ in cols))
    values_sql = sql_mod.SQL(", ").join(row_tpl for _ in rows)
    values = [row[c] for row in rows for c in cols]
    query = sql_mod.SQL("INSERT INTO public.{} ({}) VALUES {} RETURNING *").format(
        sql_mod.Identifier(table),
        col_sql,
        values_sql,
    )
    return query, values


def _build_update_sql(sql_mod, table: str, data: dict, *, match: dict | None = None, params: dict | None = None):
    _validate_table(table)
    if not data:
        raise ValueError("Cannot UPDATE with empty payload.")
    set_clauses = []
    values = []
    for col, val in data.items():
        _validate_ident(col)
        set_clauses.append(sql_mod.SQL("{} = %s").format(sql_mod.Identifier(col)))
        values.append(val)

    if match is not None:
        where_sql, where_vals = _build_where_from_match(sql_mod, match)
    else:
        where_sql, where_vals = _build_where_from_params(sql_mod, params)
        if not where_sql.as_string():
            raise ValueError("Refusing UPDATE without filter.")
    values.extend(where_vals)

    query = (
        sql_mod.SQL("UPDATE public.{} AS t SET {}").format(
            sql_mod.Identifier(table),
            sql_mod.SQL(", ").join(set_clauses),
        )
        + where_sql
        + sql_mod.SQL(" RETURNING *")
    )
    return query, values


def _is_safe_storage_path(bucket: str, object_path: str) -> bool:
    """Validate Supabase Storage bucket and relative object path against traversal/query injection."""
    if not isinstance(bucket, str) or not _BUCKET_RE.fullmatch(bucket):
        return False
    if not isinstance(object_path, str):
        return False
    cleaned = object_path.lstrip("/")
    if not cleaned or any(ch in cleaned for ch in ("?", "#", "\\", "%")):
        return False
    segments = cleaned.split("/")
    return all(_STORAGE_SEGMENT_RE.fullmatch(seg) is not None for seg in segments)


def _adapt_pg_value(col: str, val):
    """Adapt dict/list values for psycopg JSONB and pgvector columns."""
    if isinstance(val, dict):
        from psycopg.types.json import Jsonb

        return Jsonb(val)
    if isinstance(val, list):
        if col == "embedding" or col.endswith("_embedding"):
            return "[" + ",".join(f"{float(x):.6f}" for x in val) + "]"
        from psycopg.types.json import Jsonb

        return Jsonb(val)
    return val


def _build_upsert_sql(sql_mod, table: str, rows: list[dict], on_conflict: str):
    _validate_table(table)
    if not rows:
        raise ValueError("Cannot UPSERT empty row list.")
    cols = [_validate_ident(k) for k in rows[0].keys()]
    col_set = set(cols)
    for row in rows[1:]:
        if set(row.keys()) != col_set:
            raise ValueError("All rows in upsert must share identical columns.")

    conflict_cols = [_validate_ident(c.strip()) for c in (on_conflict or "").split(",") if c.strip()]
    if not conflict_cols:
        raise ValueError("UPSERT requires at least one on_conflict column.")

    col_sql = sql_mod.SQL(", ").join(sql_mod.Identifier(c) for c in cols)
    row_tpl = sql_mod.SQL("({})").format(
        sql_mod.SQL(", ").join(
            sql_mod.SQL("%s::vector") if (c == "embedding" or c.endswith("_embedding")) else sql_mod.Placeholder()
            for c in cols
        )
    )
    values_sql = sql_mod.SQL(", ").join(row_tpl for _ in rows)
    values = [_adapt_pg_value(c, row[c]) for row in rows for c in cols]

    conflict_sql = sql_mod.SQL(", ").join(sql_mod.Identifier(c) for c in conflict_cols)
    update_cols = [c for c in cols if c not in conflict_cols]
    if update_cols:
        set_sql = sql_mod.SQL(", ").join(
            sql_mod.SQL("{c} = EXCLUDED.{c}").format(c=sql_mod.Identifier(c)) for c in update_cols
        )
        action_sql = sql_mod.SQL("DO UPDATE SET {}").format(set_sql)
    else:
        action_sql = sql_mod.SQL("DO NOTHING")

    query = sql_mod.SQL("INSERT INTO public.{} ({}) VALUES {} ON CONFLICT ({}) {} RETURNING *").format(
        sql_mod.Identifier(table),
        col_sql,
        values_sql,
        conflict_sql,
        action_sql,
    )
    return query, values


def _build_rpc_sql(sql_mod, fn_name: str, params: dict | None):
    _validate_ident(fn_name)
    arg_parts = []
    values = []
    for k, v in (params or {}).items():
        _validate_ident(k)
        if (k == "embedding" or k.endswith("_embedding")) and isinstance(v, list):
            arg_parts.append(sql_mod.SQL("{} => %s::vector").format(sql_mod.Identifier(k)))
        else:
            arg_parts.append(sql_mod.SQL("{} => %s").format(sql_mod.Identifier(k)))
        values.append(_adapt_pg_value(k, v))
    query = sql_mod.SQL("SELECT * FROM public.{}({})").format(
        sql_mod.Identifier(fn_name),
        sql_mod.SQL(", ").join(arg_parts),
    )
    return query, values


def _build_delete_sql(sql_mod, table: str, match: dict | None = None, *, params: dict | None = None, returning_id: bool = False):
    _validate_table(table)
    if match is not None:
        where_sql, values = _build_where_from_match(sql_mod, match)
    else:
        where_sql, values = _build_where_from_params(sql_mod, params)
        if not where_sql.as_string():
            raise ValueError("Refusing DELETE without filter.")
    query = sql_mod.SQL("DELETE FROM public.{} AS t").format(sql_mod.Identifier(table)) + where_sql
    if returning_id:
        query += sql_mod.SQL(" RETURNING id")
    return query, values


class SupabaseClient:
    """
    Hybrid data access client for Supabase:
    - Direct pooled PostgreSQL (Transaction Pooler :6543, prepare_threshold=None) when DATABASE_URL is set
    - PostgREST HTTP fallback when DATABASE_URL is unset
    - Supabase Storage HTTP API for object uploads/deletes
    """

    def __init__(self, database_url: str | None = None):
        self.base_url = settings.SUPABASE_URL.rstrip("/")
        self.rest_url = settings.SUPABASE_REST_URL.rstrip("/")
        self.api_key = settings.SUPABASE_KEY
        self._explicit_database_url = database_url
        self._local = threading.local()
        self._pool_lock = threading.Lock()
        self._pg_pool = None
        self._pg_pool_url = ""

    @property
    def database_url(self) -> str:
        if self._explicit_database_url is not None:
            return self._explicit_database_url.strip()
        return getattr(settings, "DATABASE_URL", "").strip()

    @property
    def uses_postgres(self) -> bool:
        return bool(self.database_url)

    def _get_pg_pool(self):
        dsn = self.database_url
        if not dsn:
            raise RuntimeError("DATABASE_URL is not configured.")
        if self._pg_pool is not None and self._pg_pool_url == dsn:
            return self._pg_pool

        with self._pool_lock:
            if self._pg_pool is not None and self._pg_pool_url == dsn:
                return self._pg_pool
            if self._pg_pool is not None:
                try:
                    self._pg_pool.close()
                except Exception:
                    pass
                self._pg_pool = None

            from psycopg.rows import dict_row
            from psycopg_pool import ConnectionPool

            conn_kwargs = {
                "row_factory": dict_row,
                # Required for Supabase Supavisor / PgBouncer Transaction Pooler (port 6543)
                "prepare_threshold": None,
                "connect_timeout": 10,
                "keepalives": 1,
                "keepalives_idle": 30,
                "keepalives_interval": 10,
                "keepalives_count": 3,
            }
            query_keys = {k.lower() for k, _ in parse_qsl(urlsplit(dsn).query, keep_blank_values=True)}
            if "sslmode" not in query_keys:
                conn_kwargs["sslmode"] = "require"

            pool = ConnectionPool(
                conninfo=dsn,
                min_size=1,
                max_size=8,
                timeout=10,
                max_idle=120,
                max_lifetime=900,
                reconnect_timeout=10,
                kwargs=conn_kwargs,
                open=True,
            )
            self._pg_pool = pool
            self._pg_pool_url = dsn
            atexit.register(self.close)
            logger.info("Initialized direct PostgreSQL ConnectionPool (Transaction Pooler mode).")
            return pool

    def close(self) -> None:
        with self._pool_lock:
            if self._pg_pool is not None:
                try:
                    self._pg_pool.close()
                except Exception:
                    pass
                self._pg_pool = None
                self._pg_pool_url = ""

    @contextmanager
    def transaction(self):
        """
        Execute multiple DB operations atomically on a single PostgreSQL connection.
        Supports nested calls via SAVEPOINT (psycopg conn.transaction).
        Safe no-op when running in PostgREST mode.
        """
        if not self.uses_postgres:
            yield
            return

        existing_conn = getattr(self._local, "tx_conn", None)
        if existing_conn is not None:
            with existing_conn.transaction():
                yield
            return

        pool = self._get_pg_pool()
        with pool.connection() as conn:
            self._local.tx_conn = conn
            try:
                with conn.transaction():
                    yield
            finally:
                self._local.tx_conn = None

    def _run_pg(self, operation: str, table: str, fn):
        import psycopg

        tx_conn = getattr(self._local, "tx_conn", None)
        if tx_conn is not None:
            try:
                return fn(tx_conn)
            except psycopg.Error as exc:
                self._raise_pg_error(exc, operation, table)

        pool = self._get_pg_pool()
        for attempt in range(2):
            try:
                with pool.connection() as conn:
                    return fn(conn)
            except (psycopg.OperationalError, psycopg.InterfaceError) as exc:
                if attempt == 0 and operation in ("SELECT", "COUNT"):
                    logger.warning(
                        "PostgreSQL %s on '%s' hit stale connection, retrying once: %s",
                        operation,
                        table,
                        exc,
                    )
                    continue
                self._raise_pg_error(exc, operation, table)
            except psycopg.Error as exc:
                self._raise_pg_error(exc, operation, table)

    def _raise_pg_error(self, exc, operation: str, table: str) -> None:
        sqlstate = getattr(exc, "sqlstate", None) or "PG"
        diag = getattr(exc, "diag", None)
        msg = (getattr(diag, "message_primary", None) or str(exc)).strip()
        logger.error("PostgreSQL %s on '%s' failed (%s): %s", operation, table, sqlstate, msg)
        raise RuntimeError(f"Supabase {operation} on '{table}' failed ({sqlstate}): {msg}") from exc

    @property
    def _session(self) -> requests.Session:
        session = getattr(self._local, "session", None)
        if session is None:
            session = requests.Session()
            session.headers.update(
                {
                    "apikey": self.api_key,
                    "Authorization": f"Bearer {self.api_key}",
                    "Content-Type": "application/json",
                    "Prefer": "return=representation",
                }
            )
            self._local.session = session
        return session

    def _url(self, table: str) -> str:
        return f"{self.rest_url}/{table}"

    def _handle_response(self, resp, operation: str, table: str):
        """Handle Supabase PostgREST response, raising descriptive errors."""
        if not resp.ok:
            try:
                body = resp.json()
                msg = body.get("message", body.get("error", resp.text))
            except Exception:
                msg = resp.text
            logger.error(
                "Supabase %s on '%s' failed (%d): %s",
                operation,
                table,
                resp.status_code,
                msg,
            )
            raise RuntimeError(f"Supabase {operation} on '{table}' failed ({resp.status_code}): {msg}")
        return resp

    def select(self, table: str, params: dict = None) -> list:
        """SELECT rows from a table."""
        if self.uses_postgres:
            from psycopg import sql as pg_sql

            query, values = _build_select_sql(pg_sql, table, params)
            rows = self._run_pg("SELECT", table, lambda conn: conn.execute(query, values).fetchall())
            return [_normalize_row(r) for r in rows]

        resp = self._session.get(
            self._url(table),
            params=params or {},
            timeout=10,
        )
        self._handle_response(resp, "SELECT", table)
        return resp.json()

    def count(self, table: str, params: dict = None) -> int:
        """Return exact row count (COUNT(*) in Postgres, or HEAD + Prefer: count=exact in PostgREST)."""
        if self.uses_postgres:
            from psycopg import sql as pg_sql

            query, values = _build_count_sql(pg_sql, table, params)
            row = self._run_pg("COUNT", table, lambda conn: conn.execute(query, values).fetchone())
            return int((row or {}).get("cnt") or 0)

        resp = self._session.head(
            self._url(table),
            params=params or {},
            headers={"Prefer": "count=exact"},
            timeout=10,
        )
        self._handle_response(resp, "COUNT", table)
        content_range = resp.headers.get("Content-Range", "")
        if "/" in content_range:
            total = content_range.rsplit("/", 1)[-1].strip()
            if total.isdigit():
                return int(total)
        return 0

    def insert(self, table: str, data: dict) -> dict:
        """INSERT a single row."""
        if self.uses_postgres:
            from psycopg import sql as pg_sql

            query, values = _build_insert_sql(pg_sql, table, [data])
            row = self._run_pg("INSERT", table, lambda conn: conn.execute(query, values).fetchone())
            return _normalize_row(row) if row else {}

        resp = self._session.post(
            self._url(table),
            json=data,
            timeout=10,
        )
        self._handle_response(resp, "INSERT", table)
        result = resp.json()
        return result[0] if isinstance(result, list) and result else result

    def insert_many(self, table: str, rows: list[dict]) -> list:
        """INSERT multiple rows in a single statement/request."""
        if not rows:
            return []
        if self.uses_postgres:
            from psycopg import sql as pg_sql

            query, values = _build_insert_sql(pg_sql, table, rows)
            inserted = self._run_pg("INSERT", table, lambda conn: conn.execute(query, values).fetchall())
            return [_normalize_row(r) for r in inserted]

        resp = self._session.post(
            self._url(table),
            json=rows,
            timeout=10,
        )
        self._handle_response(resp, "INSERT", table)
        result = resp.json()
        return result if isinstance(result, list) else [result]

    def update(self, table: str, match: dict, data: dict) -> dict:
        """UPDATE rows matching exact equality filters."""
        if self.uses_postgres:
            from psycopg import sql as pg_sql

            query, values = _build_update_sql(pg_sql, table, data, match=match)
            rows = self._run_pg("UPDATE", table, lambda conn: conn.execute(query, values).fetchall())
            if not rows:
                logger.warning("Supabase UPDATE on '%s' matched 0 rows (match=%s)", table, match)
                return {}
            return _normalize_row(rows[0])

        params = {k: f"eq.{v}" for k, v in match.items()}
        resp = self._session.patch(
            self._url(table),
            params=params,
            json=data,
            timeout=10,
        )
        self._handle_response(resp, "UPDATE", table)
        result = resp.json()
        if isinstance(result, list):
            if not result:
                logger.warning(
                    "Supabase UPDATE on '%s' matched 0 rows (match=%s)",
                    table,
                    match,
                )
                return {}
            return result[0]
        return result

    def update_many(self, table: str, params: dict, data: dict) -> list:
        """UPDATE all rows matching PostgREST-style filter params."""
        if self.uses_postgres:
            from psycopg import sql as pg_sql

            query, values = _build_update_sql(pg_sql, table, data, params=params)
            rows = self._run_pg("UPDATE", table, lambda conn: conn.execute(query, values).fetchall())
            return [_normalize_row(r) for r in rows]

        resp = self._session.patch(
            self._url(table),
            params=params,
            json=data,
            timeout=10,
        )
        self._handle_response(resp, "UPDATE", table)
        result = resp.json()
        return result if isinstance(result, list) else []

    def update_where(self, table: str, params: dict, data: dict) -> dict:
        """UPDATE rows using PostgREST-style filter params (e.g. atomic conditional claim)."""
        if self.uses_postgres:
            from psycopg import sql as pg_sql

            query, values = _build_update_sql(pg_sql, table, data, params=params)
            rows = self._run_pg("UPDATE", table, lambda conn: conn.execute(query, values).fetchall())
            return _normalize_row(rows[0]) if rows else {}

        resp = self._session.patch(
            self._url(table),
            params=params,
            json=data,
            headers={"Prefer": "return=representation"},
            timeout=10,
        )
        self._handle_response(resp, "UPDATE", table)
        if resp.status_code == 204 or not (resp.text or "").strip():
            raise RuntimeError(f"Supabase UPDATE on '{table}' returned empty representation.")
        rows = resp.json()
        return rows[0] if isinstance(rows, list) and rows else {}

    def delete(self, table: str, match: dict) -> bool:
        """DELETE rows matching exact equality filters."""
        if self.uses_postgres:
            from psycopg import sql as pg_sql

            query, values = _build_delete_sql(pg_sql, table, match)
            self._run_pg("DELETE", table, lambda conn: conn.execute(query, values))
            return True

        params = {k: f"eq.{v}" for k, v in match.items()}
        resp = self._session.delete(
            self._url(table),
            params=params,
            timeout=10,
        )
        self._handle_response(resp, "DELETE", table)
        return True

    def upsert(self, table: str, data: list | dict, on_conflict: str = "doc_key") -> list | dict:
        """UPSERT one or multiple rows (direct PostgreSQL ON CONFLICT or PostgREST merge-duplicates)."""
        _validate_table(table)
        if on_conflict:
            for col in on_conflict.split(","):
                _validate_ident(col.strip())
        if self.uses_postgres:
            rows_in = data if isinstance(data, list) else [data]
            if not rows_in:
                return []
            from psycopg import sql as pg_sql

            query, values = _build_upsert_sql(pg_sql, table, rows_in, on_conflict)
            rows = self._run_pg("UPSERT", table, lambda conn: conn.execute(query, values).fetchall())
            normalized = [_normalize_row(r) for r in rows]
            return normalized if isinstance(data, list) else (normalized[0] if normalized else {})

        headers = {"Prefer": "resolution=merge-duplicates,return=representation"}
        resp = self._session.post(
            self._url(table),
            params={"on_conflict": on_conflict} if on_conflict else {},
            json=data,
            headers=headers,
            timeout=30,
        )
        self._handle_response(resp, "UPSERT", table)
        return resp.json()

    def rpc(self, fn_name: str, params: dict = None) -> list:
        """Invoke a PostgreSQL RPC function (direct PostgreSQL or PostgREST)."""
        _validate_ident(fn_name)
        if self.uses_postgres:
            from psycopg import sql as pg_sql

            query, values = _build_rpc_sql(pg_sql, fn_name, params)
            rows = self._run_pg("RPC", fn_name, lambda conn: conn.execute(query, values).fetchall())
            return [_normalize_row(r) for r in rows]

        url = f"{self.rest_url}/rpc/{fn_name}"
        resp = self._session.post(
            url,
            json=params or {},
            timeout=10,
        )
        self._handle_response(resp, "RPC", fn_name)
        return resp.json()

    def delete_where(self, table: str, params: dict) -> bool:
        """DELETE rows using PostgREST-style filter params; returns True only if >=1 row matched."""
        if self.uses_postgres:
            from psycopg import sql as pg_sql

            query, values = _build_delete_sql(pg_sql, table, params=params, returning_id=True)
            rows = self._run_pg("DELETE", table, lambda conn: conn.execute(query, values).fetchall())
            return bool(rows)

        resp = self._session.delete(
            self._url(table),
            params=params,
            headers={"Prefer": "return=representation"},
            timeout=10,
        )
        self._handle_response(resp, "DELETE", table)
        if resp.status_code == 204 or not (resp.text or "").strip():
            raise RuntimeError(f"Supabase DELETE on '{table}' returned empty representation.")
        rows = resp.json()
        return bool(rows) if isinstance(rows, list) else bool(rows)

    def upload_storage(
        self,
        bucket: str,
        object_path: str,
        data: bytes,
        content_type: str = "image/jpeg",
    ) -> str | None:
        """Upload binary object to Supabase Storage and return its public URL, or None."""
        if not self.base_url or not self.api_key or not _is_safe_storage_path(bucket, object_path):
            return None
        clean_path = object_path.lstrip("/")
        upload_url = f"{self.base_url}/storage/v1/object/{bucket}/{clean_path}"
        try:
            resp = self._session.post(
                upload_url,
                data=data,
                headers={
                    "Content-Type": content_type,
                    "x-upsert": "true",
                },
                timeout=10,
            )
            if resp.ok:
                return f"{self.base_url}/storage/v1/object/public/{bucket}/{clean_path}"
            logger.warning(
                "Supabase Storage upload to '%s/%s' failed (%d): %s",
                bucket,
                clean_path,
                resp.status_code,
                resp.text[:200],
            )
        except Exception as e:
            logger.warning("Supabase Storage upload error: %s", e)
        return None

    def delete_storage(self, bucket: str, object_path: str) -> bool:
        """Delete a binary object from Supabase Storage; logs and returns False on failure."""
        if not self.base_url or not self.api_key or not object_path:
            return False
        if not _is_safe_storage_path(bucket, object_path):
            logger.warning("Refusing unsafe Supabase Storage delete path: bucket=%r path=%r", bucket, object_path)
            return False
        clean_path = object_path.lstrip("/")
        delete_url = f"{self.base_url}/storage/v1/object/{bucket}/{clean_path}"
        try:
            # Omit session Content-Type: application/json so Supabase Storage Fastify accepts empty-body DELETE
            resp = self._session.delete(delete_url, headers={"Content-Type": None}, timeout=10)
            if resp.ok or resp.status_code == 404:
                return True
            logger.warning(
                "Supabase Storage delete '%s/%s' failed (%d): %s",
                bucket,
                clean_path,
                resp.status_code,
                resp.text[:200],
            )
        except Exception as e:
            logger.warning("Supabase Storage delete error: %s", e)
        return False


# Singleton instance
supabase = SupabaseClient()
