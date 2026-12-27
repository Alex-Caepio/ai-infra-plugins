"""Workspace-local collections with immutable, content-addressed pgvector versions.

No model or application code is imported here. The caller supplies the same
splitter used by Classic RAG and an embedding function with a stable model ID.
"""
import hashlib
import json
import math
import os
from contextlib import contextmanager


class KnowledgeError(ValueError):
    """Expected failures whose messages can be displayed in the Workbench."""


def _schema_for(workspace):
    if not workspace:
        raise KnowledgeError("Не задана рабочая папка базы знаний.")
    digest = hashlib.sha256(f"{os.getuid()}:{workspace}".encode()).hexdigest()
    return "lgb_kb_" + digest[:32]


def _version(collection, documents, chunks, model, dimensions):
    # Include the exact split as well as file ordering (the tie breaker).
    data = json.dumps([collection, documents, chunks, model, dimensions],
                      sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return collection + "@" + hashlib.sha256(data.encode()).hexdigest()[:24]


def _vector(row, dimensions):
    # Send pgvector its native text representation via a bound parameter.
    # Validate before saving anything and normalize for float32 storage.
    try:
        values = [float(value) for value in row]
        norm = math.hypot(*values)
    except (ValueError, TypeError, OverflowError):
        raise KnowledgeError("Модель вернула некорректный вектор.") from None
    if len(values) != dimensions or not math.isfinite(norm) or not norm:
        raise KnowledgeError("Проверьте размерность и значения вектора эмбеддингов.")
    return json.dumps([value / norm for value in values], separators=(",", ":"), allow_nan=False)


def _selection(rows, index_version, top_k, threshold):
    """Return passages only for selected hits. Exclusions carry metadata."""
    hits, excluded = [], []
    budget = 3600
    for rank, row in enumerate(rows, 1):
        row["rank"] = rank
        if row["score"] < threshold:
            reason = "threshold"
        elif len(hits) >= top_k:
            reason = "limit"
        elif len(row["text"]) > budget:
            reason = "budget"
        else:
            hits.append(row)
            budget -= len(row["text"])
            continue
        if len(excluded) < 8:
            excluded.append({k: v for k, v in row.items() if k != "text"})
            excluded[-1]["reason"] = reason
    return dict(index_version=index_version, status="found" if hits else "empty",
                hits=hits, context_ids=[hit["chunk_id"] for hit in hits],
                excluded=excluded, total_chunks=len(rows), terms=[], metric="cosine")


def _extension(db):
    from psycopg import Error
    query = """SELECT n.nspname AS namespace FROM pg_extension e
               JOIN pg_namespace n ON e.extnamespace=n.oid WHERE e.extname='vector'"""
    row = db.execute(query).fetchone()
    if row is None:
        try:
            with db.transaction():
                db.execute("SELECT pg_advisory_xact_lock(hashtextextended('lgb:vector', 0))")
                db.execute("CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public")
                row = db.execute(query).fetchone()
        except Error:
            raise KnowledgeError(
                "Расширение pgvector недоступно. Установите pgvector для версии PostgreSQL "
                "и разрешите CREATE EXTENSION vector в выбранной базе."
            ) from None
    return row["namespace"]


def _migrate(db, schema, vector_schema):
    from psycopg import sql
    db.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
    if db.execute("SELECT to_regclass('kb_versions') IS NOT NULL AS ready").fetchone()["ready"]:
        return
    with db.transaction():
        db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (schema,))
        db.execute(sql.SQL("CREATE SCHEMA IF NOT EXISTS {}").format(sql.Identifier(schema)))
        db.execute(sql.SQL("""
            CREATE TABLE IF NOT EXISTS kb_collections (
                collection text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now()
            );
            CREATE TABLE IF NOT EXISTS kb_versions (
                index_version text PRIMARY KEY, collection text NOT NULL REFERENCES kb_collections,
                generation bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
                model_id text NOT NULL, dimensions integer NOT NULL CHECK (dimensions > 0),
                total_chunks integer NOT NULL CHECK (total_chunks > 0),
                indexed_chunks integer NOT NULL DEFAULT 0 CHECK (indexed_chunks BETWEEN 0 AND total_chunks),
                published_at timestamptz,
                CHECK ((published_at IS NOT NULL) = (indexed_chunks = total_chunks))
            );
            CREATE INDEX IF NOT EXISTS kb_latest ON kb_versions (collection, generation DESC)
                WHERE published_at IS NOT NULL;
            CREATE TABLE IF NOT EXISTS kb_documents (
                index_version text NOT NULL REFERENCES kb_versions, ordinal integer NOT NULL,
                doc_id text NOT NULL, body text NOT NULL, checksum text NOT NULL,
                PRIMARY KEY (index_version, doc_id)
            );
            CREATE TABLE IF NOT EXISTS kb_chunks (
                index_version text NOT NULL, ordinal integer NOT NULL,
                chunk_id text NOT NULL, doc_id text NOT NULL, line integer NOT NULL,
                body text NOT NULL, embedding {}.vector,
                PRIMARY KEY (index_version, chunk_id), UNIQUE (index_version, ordinal),
                FOREIGN KEY (index_version, doc_id) REFERENCES kb_documents
            )
        """).format(sql.Identifier(vector_schema)))


# A slow or retried build must never supersede a newer published version.
# Resolve "current" in the same snapshot used for progress and document counts.
_VERSIONS = """
    SELECT v.index_version, v.collection, v.model_id, v.dimensions,
           v.total_chunks, v.indexed_chunks, v.published_at IS NOT NULL AS ready,
           v.published_at IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM kb_versions newer WHERE newer.collection=v.collection
               AND newer.generation>v.generation AND newer.published_at IS NOT NULL
           ) AS "current",
           (SELECT jsonb_agg(jsonb_build_object('name', d.doc_id, 'bytes', octet_length(d.body))
                             ORDER BY d.ordinal)
              FROM kb_documents d WHERE d.index_version=v.index_version) AS documents
      FROM kb_versions v
"""


class KnowledgeBase:
    def __init__(self, database_url, workspace, model_id, dimensions, embed, chunk_metadata):
        if not isinstance(model_id, str) or not model_id.strip() or not model_id.isprintable():
            raise KnowledgeError("Выберите модель эмбеддингов.")
        if type(dimensions) is not int or not 1 <= dimensions <= 16000:
            raise KnowledgeError("Некорректная размерность эмбеддингов.")
        self.schema = _schema_for(workspace)
        self.database_url = database_url
        self.model_id = model_id
        self.dimensions = dimensions
        self.embed = embed
        self.chunk_metadata = chunk_metadata

    @contextmanager
    def _database(self):
        try:
            from psycopg import Connection, Error
            from psycopg.rows import dict_row
        except ImportError:
            raise KnowledgeError("Для базы знаний установите psycopg в окружении LangGraph.") from None
        try:
            with Connection.connect(self.database_url, autocommit=True, prepare_threshold=None,
                                    connect_timeout=8, row_factory=dict_row) as db:
                db.execute("SET search_path TO pg_catalog")
                db.execute("SET lock_timeout TO '8s'")
                namespace = _extension(db)
                _migrate(db, self.schema, namespace)
                yield db, namespace
        except Error:
            # Server diagnostics can include connection details and document data.
            raise KnowledgeError("Проверьте доступ к PostgreSQL и права на таблицы базы знаний.") from None

    def _metadata(self, db, version, *, ready=False, check_model=True):
        if not isinstance(version, str) or not version or len(version) > 160 or not version.isprintable():
            raise KnowledgeError("Выберите версию коллекции.")
        row = db.execute(_VERSIONS + " WHERE v.index_version=%s", (version,)).fetchone()
        if row is None:
            raise KnowledgeError("Версия коллекции недоступна в этой рабочей папке.")
        if ready and not row["ready"]:
            raise KnowledgeError("Индекс ещё не опубликован. Продолжите индексацию.")
        if check_model and (row["model_id"], row["dimensions"]) != (self.model_id, self.dimensions):
            raise KnowledgeError("Версия использует другую модель эмбеддингов. Создайте новый индекс.")
        return row

    def list_collections(self):
        with self._database() as (db, _):
            return db.execute(_VERSIONS + " ORDER BY v.generation DESC").fetchall()

    def stage(self, collection, documents):
        if (not isinstance(collection, str) or not collection.strip()
                or not collection.isprintable() or len(collection) > 80):
            raise KnowledgeError("Укажите имя коллекции длиной от 1 до 80 символов.")
        chunks = self.chunk_metadata(documents)
        if not chunks:
            raise KnowledgeError("В документах нет фрагментов для индексации.")
        version = _version(collection, documents, chunks, self.model_id, self.dimensions)
        with self._database() as (db, _), db.transaction():
            db.execute("INSERT INTO kb_collections(collection) VALUES (%s) ON CONFLICT DO NOTHING",
                       (collection,))
            inserted = db.execute("""
                INSERT INTO kb_versions(index_version,collection,model_id,dimensions,total_chunks)
                VALUES (%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING index_version
            """, (version, collection, self.model_id, self.dimensions, len(chunks))).fetchone()
            if inserted:
                with db.cursor() as cur:
                    cur.executemany("""
                        INSERT INTO kb_documents(index_version,ordinal,doc_id,body,checksum)
                        VALUES (%s,%s,%s,%s,%s)
                    """, [(version, i, doc["name"], doc["text"],
                           hashlib.sha256(doc["text"].encode()).hexdigest())
                          for i, doc in enumerate(documents)])
                    cur.executemany("""
                        INSERT INTO kb_chunks(index_version,ordinal,chunk_id,doc_id,line,body)
                        VALUES (%s,%s,%s,%s,%s,%s)
                    """, [(version, i, c["chunk_id"], c["doc_id"], c["line"], c["text"])
                          for i, c in enumerate(chunks)])
            return self._metadata(db, version)

    def _vectors(self, texts, *, query):
        rows = list(self.embed(texts, query=query))
        if len(rows) != len(texts):
            raise KnowledgeError("Модель вернула неверное число эмбеддингов.")
        return [_vector(row, self.dimensions) for row in rows]

    def build(self, index_version, batch_size=8):
        """Embed at most one batch, then commit vectors and progress together."""
        if type(batch_size) is not int or not 1 <= batch_size <= 64:
            raise KnowledgeError("Укажите размер пакета от 1 до 64.")
        with self._database() as (db, namespace):
            from psycopg import sql
            # This connection is private to one build. The session lock is
            # released on close/crash and keeps inference outside a transaction.
            if not isinstance(index_version, str):
                raise KnowledgeError("Выберите версию коллекции.")
            locked = db.execute("SELECT pg_try_advisory_lock(hashtextextended(%s, 1)) AS acquired",
                                (self.schema + ":" + index_version,)).fetchone()["acquired"]
            info = self._metadata(db, index_version)
            if info["ready"] or not locked:
                return info
            rows = db.execute("""
                SELECT chunk_id, body FROM kb_chunks WHERE index_version=%s
                AND embedding IS NULL ORDER BY ordinal LIMIT %s
            """, (index_version, batch_size)).fetchall()
            vectors = self._vectors([row["body"] for row in rows], query=False)
            with db.transaction(), db.cursor() as cur:
                cur.executemany(sql.SQL("""
                    UPDATE kb_chunks SET embedding=%s::{}.vector
                     WHERE index_version=%s AND chunk_id=%s AND embedding IS NULL
                """).format(sql.Identifier(namespace)), [
                    (vector, index_version, row["chunk_id"]) for vector, row in zip(vectors, rows)
                ])
                count = info["indexed_chunks"] + len(vectors)
                db.execute("""
                    UPDATE kb_versions SET indexed_chunks=%s,
                        published_at=CASE WHEN total_chunks=%s THEN now() END
                    WHERE index_version=%s
                """, (count, count, index_version))
                return self._metadata(db, index_version)

    def search(self, index_version, question, top_k, threshold):
        if (not isinstance(question, str) or not question.strip()
                or len(question) > 10000 or "\0" in question):
            raise KnowledgeError("Задайте непустой вопрос до 10000 символов.")
        if type(top_k) is not int or not 1 <= top_k <= 8:
            raise KnowledgeError("Лимит фрагментов должен быть целым числом от 1 до 8.")
        if type(threshold) not in (int, float) or not -1 <= threshold <= 1:
            raise KnowledgeError("Порог косинусного сходства должен быть от −1 до 1.")
        with self._database() as (db, namespace):
            from psycopg import sql
            self._metadata(db, index_version, ready=True)
            vector = self._vectors([question], query=True)[0]
            # Exact cosine ranking within one bounded (<=1024 chunks) version.
            # Unrelated model dimensions never participate in the distance.
            rows = db.execute(sql.SQL("""
                SELECT doc_id, chunk_id, line, body AS text,
                       1 - (embedding OPERATOR({}.<=>) %s::{}.vector) AS score
                FROM kb_chunks WHERE index_version=%s AND embedding IS NOT NULL
                ORDER BY score DESC, ordinal
            """).format(sql.Identifier(namespace), sql.Identifier(namespace)),
                (vector, index_version)).fetchall()
        return _selection(rows, index_version, top_k, threshold)

    def passages(self, index_version, ids):
        if (not isinstance(ids, list) or not 1 <= len(ids) <= 8
                or not all(isinstance(s, str) for s in ids) or len(set(ids)) != len(ids)):
            raise KnowledgeError("Нужны идентификаторы отобранных фрагментов.")
        with self._database() as (db, _):
            self._metadata(db, index_version, ready=True, check_model=False)
            rows = db.execute("""
                SELECT doc_id, chunk_id, line, body AS text FROM kb_chunks
                WHERE index_version=%s AND chunk_id=ANY(%s)
            """, (index_version, ids)).fetchall()
            if len(rows) != len(ids):
                raise KnowledgeError("Не все фрагменты доступны в этой версии.")
            chunks = {c["chunk_id"]: c for c in rows}
            return dict(chunks=[chunks[key] for key in ids])

    def contents(self, index_version):
        with self._database() as (db, _):
            self._metadata(db, index_version, ready=True, check_model=False)
            documents = db.execute("""
                SELECT doc_id AS name, body AS text FROM kb_documents
                WHERE index_version=%s ORDER BY ordinal
            """, (index_version,)).fetchall()
            chunks = db.execute("""
                SELECT doc_id, chunk_id, line, body AS text FROM kb_chunks
                WHERE index_version=%s ORDER BY ordinal
            """, (index_version,)).fetchall()
            return dict(documents=documents, chunks=chunks)
