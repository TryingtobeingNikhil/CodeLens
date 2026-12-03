import os
import sqlite3
import subprocess

import pytest
from watchdog.events import FileModifiedEvent

from backend.config import Settings
from backend.db_client import CodeLensDB
from backend.indexer import Indexer, RepoEventHandler
from backend.query import search
from tests.conftest import write

AUTH = '''import jwt

def refresh_jwt_token(token):
    """Refresh an expiring session token."""
    return jwt.encode(jwt.decode(token))


def unrelated_math(a, b):
    return a * b
'''

DB_CODE = '''class ConnectionPool:
    def acquire(self):
        """Get a database connection, retrying on connection errors."""
        return self.connect()
'''


def names(res):
    return [(r["file_path"], r["symbol_name"]) for r in res["results"]]


def test_index_and_hybrid_search(db, embedder, repo):
    write(repo, "auth/tokens.py", AUTH)
    write(repo, "db/pool.py", DB_CODE)
    result = Indexer(repo, db=db).index()
    assert result["changed"] == 2 and result["embed_error"] is None
    assert db.stats(os.path.realpath(repo))["embedded_chunks"] == result["total_chunks"]

    res = search("refresh session token", repo=os.path.realpath(repo))
    assert names(res)[0] == ("auth/tokens.py", "refresh_jwt_token")
    assert res["results"][0]["match"] == "both"
    assert 0 < res["results"][0]["score"] <= 1

    # Exact symbol name wins
    res = search("unrelatedMath", repo=os.path.realpath(repo))
    assert names(res)[0][1] == "unrelated_math"


def test_reindex_is_incremental_and_updates_moved_lines(db, embedder, repo):
    path = write(repo, "auth/tokens.py", AUTH)
    ix = Indexer(repo, db=db)
    ix.index()
    embedded_before = embedder.texts_embedded

    assert ix.index()["unchanged"] == 1  # nothing to do
    assert embedder.texts_embedded == embedded_before

    with open(path, "w") as f:
        f.write("\n\n\n# moved\n" + AUTH)
    ix.index()
    hit = next(r for r in search("refresh_jwt_token", repo=ix.repo)["results"]
               if r["symbol_name"] == "refresh_jwt_token")
    assert hit["line_start"] == 7  # was 3: line numbers follow the move
    assert embedder.texts_embedded == embedded_before  # moved, not changed: no re-embedding


def test_duplicate_content_in_two_files_is_kept(db, embedder, repo):
    write(repo, "a.py", AUTH)
    write(repo, "b.py", AUTH)
    Indexer(repo, db=db).index()
    files = {r["file_path"] for r in search("refresh_jwt_token", repo=os.path.realpath(repo))["results"]}
    assert files == {"a.py", "b.py"}


def test_deleted_and_gitignored_files(db, embedder, repo):
    write(repo, ".gitignore", "secret/\n")
    write(repo, "secret/keys.py", "def api_key():\n    return 'x'\n")
    gone = write(repo, "old.py", "def legacy_thing():\n    pass\n")
    ix = Indexer(repo, db=db)
    ix.index()
    assert "secret/keys.py" not in db.file_hashes(ix.repo)
    os.remove(gone)
    assert ix.index()["removed"] == 1
    assert not search("legacy_thing", repo=ix.repo)["results"]


def test_ollama_down_keeps_keyword_search_and_heals_later(db, embedder, repo):
    write(repo, "auth/tokens.py", AUTH)
    embedder.fail = True
    ix = Indexer(repo, db=db)
    result = ix.index()
    assert result["embed_error"] and result["total_chunks"] > 0
    res = search("refresh jwt", repo=ix.repo)
    assert res["warnings"] and res["results"][0]["symbol_name"] == "refresh_jwt_token"
    assert res["results"][0]["match"] == "keyword"

    embedder.fail = False
    assert ix.index()["embedded"] == result["total_chunks"]
    assert search("refresh jwt", repo=ix.repo)["results"][0]["match"] == "both"


def test_filters(db, embedder, repo):
    write(repo, "src/auth.py", AUTH)
    write(repo, "tests/test_auth.py", AUTH.replace("refresh_jwt_token", "test_refresh"))
    write(repo, "web/auth.ts", "export function refreshToken(t: string) { return t; }\n")
    ix = Indexer(repo, db=db)
    ix.index()

    def files(q):
        return {r["file_path"] for r in search(q, repo=ix.repo)["results"]}

    assert files("refresh token -in:tests") == {"src/auth.py", "web/auth.ts"}
    assert files("refresh token in:web") == {"web/auth.ts"}
    assert files("refresh token lang:py") == {"src/auth.py", "tests/test_auth.py"}
    kinds = {r["kind"] for r in search("token kind:function", repo=ix.repo)["results"]}
    assert kinds == {"function"}
    # Filter-only query lists matching chunks
    assert files("lang:ts") == {"web/auth.ts"}


def test_repos_are_isolated(db, embedder, tmp_path):
    a, b = tmp_path / "a", tmp_path / "b"
    write(str(a), "x.py", AUTH)
    write(str(b), "y.py", DB_CODE)
    Indexer(str(a), db=db).index()
    Indexer(str(b), db=db).index()
    res = search("token connection", repo=os.path.realpath(str(b)))
    assert {r["file_path"] for r in res["results"]} == {"y.py"}


def test_watcher_update_paths(db, embedder, repo):
    ix = Indexer(repo, db=db)
    ix.index()
    write(repo, "new.py", "def brand_new_feature():\n    pass\n")
    ix.update_paths(["new.py"])
    assert search("brand_new_feature", repo=ix.repo)["results"][0]["file_path"] == "new.py"
    os.remove(os.path.join(repo, "new.py"))
    ix.update_paths(["new.py"])
    assert not search("brand_new_feature", repo=ix.repo)["results"]


@pytest.mark.skipif(os.name != "posix", reason="POSIX symlinks and FIFOs")
def test_index_excludes_symlinks_and_special_files(db, embedder, tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    outside = write(tmp_path, "outside/source.py", "def outside_only():\n    pass\n")
    link = root / "linked.py"
    link.symlink_to(outside)
    (root / "redirect").symlink_to(tmp_path / "outside", target_is_directory=True)
    os.mkfifo(root / "pipe.py")
    write(root, "inside.py", "def inside_only():\n    pass\n")
    ix = Indexer(str(root), db=db)
    ix.index()
    ix.update_paths(["linked.py", "redirect/source.py", "../outside/source.py"])
    assert set(db.file_hashes(ix.repo)) == {"inside.py"}

    # An indexed file replaced by a link is removed by the watcher.
    (root / "inside.py").unlink()
    (root / "inside.py").symlink_to(outside)
    ix.update_paths(["inside.py"])
    assert db.count(ix.repo) == 0


def test_ignore_rules_change_reconciles_index(db, embedder, repo):
    write(repo, "tracked.py", "def kept():\n    pass\n")
    subprocess.run(["git", "-C", repo, "add", "tracked.py"], check=True)
    write(repo, "draft.py", "def removed():\n    pass\n")
    ix = Indexer(repo, db=db)
    assert ix.index()["changed"] == 2
    ignore = write(repo, ".gitignore", "*.py\n")
    handler = RepoEventHandler(ix, debounce=60)
    handler.on_any_event(FileModifiedEvent(ignore))
    assert handler._timer is not None
    handler._timer.cancel()
    handler._flush()
    assert set(db.file_hashes(ix.repo)) == {"tracked.py"}


def test_failed_git_listing_preserves_index_on_rebuild(db, embedder, repo, monkeypatch):
    write(repo, "auth.py", AUTH)
    ix = Indexer(repo, db=db)
    ix.index()
    monkeypatch.setattr(ix, "_git", lambda *args, **kwargs: None)
    with pytest.raises(RuntimeError, match="Could not list Git files"):
        ix.index(force=True)
    assert db.count(ix.repo) == 2


def test_qualified_and_normalized_names_use_exact_lookup(db, embedder, repo):
    write(repo, "auth.py", "class Other:\n    def refreshToken(self):\n        pass\n\n"
          "class Session:\n    def refresh_token(self):\n        pass\n")
    write(repo, "test_auth.py", "def refresh_token():\n    pass\n")
    ix = Indexer(repo, db=db)
    ix.index()
    hits = search("Session.refreshToken kind:method", repo=ix.repo, keyword_only=True)["results"]
    assert hits[0]["symbol_name"] == "Session.refresh_token"
    assert search("refreshToken in:test_auth", repo=ix.repo, keyword_only=True)["results"][0]["file_path"] == "test_auth.py"


def test_keyword_preview_does_not_embed_and_hybrid_recovers_from_wrong_dimensions(db, embedder, repo, monkeypatch):
    write(repo, "auth.py", AUTH)
    ix = Indexer(repo, db=db)
    ix.index()
    calls = []

    def wrong_size(text):
        calls.append(text)
        return [1.0, 2.0]

    monkeypatch.setattr(embedder, "embed_query", wrong_size)
    preview = search("refresh jwt tok", repo=ix.repo, live=True, keyword_only=True)
    assert preview["results"][0]["match"] == "keyword"
    assert not calls and not preview["warnings"]
    hybrid = search("refresh jwt token", repo=ix.repo)
    assert calls and hybrid["warnings"] and hybrid["results"][0]["match"] == "keyword"


def test_vectors_written_without_sqlite_vec_are_indexed_later(tmp_path, embedder, repo):
    from backend.db_client import CodeLensDB, set_db
    path = str(tmp_path / "shared")
    plain = CodeLensDB(path, use_vec=False)
    write(repo, "auth.py", AUTH)
    Indexer(repo, db=plain).index()
    plain.close()

    vec = CodeLensDB(path, use_vec=True)
    if not vec.use_vec:
        return
    set_db(vec)
    try:
        hits = search("refresh session token", repo=os.path.realpath(repo))["results"]
        assert hits[0]["symbol_name"] == "refresh_jwt_token" and hits[0]["match"] == "both"
    finally:
        set_db(None)
        vec.close()


def test_v2_index_migrates_exact_names_without_reindexing(tmp_path):
    db_path = tmp_path / "v2"
    db_path.mkdir()
    with sqlite3.connect(db_path / "codelens.db") as conn:
        conn.executescript("""
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
            INSERT INTO meta VALUES ('schema_version', '2');
            CREATE TABLE chunks (
                id INTEGER PRIMARY KEY, repo TEXT, file_path TEXT, symbol_name TEXT,
                kind TEXT, language TEXT, line_start INTEGER, line_end INTEGER,
                chunk_text TEXT, content_hash TEXT
            );
            INSERT INTO chunks VALUES (1, 'repo', 'auth.py', 'Session.refresh_token',
                'method', 'python', 1, 2, 'pass', 'hash');
        """)
    upgraded = CodeLensDB(str(db_path), use_vec=False)
    try:
        assert upgraded.exact_symbols("session.refreshtoken", "1", (), "repo", 10) == [1]
        assert upgraded.exact_symbols("refreshtoken", "1", (), "repo", 10) == [1]
        assert upgraded.count("repo") == 1
    finally:
        upgraded.close()


def test_changing_models_can_open_a_vec_database_without_the_extension(tmp_path, embedder, repo, monkeypatch):
    db_path = str(tmp_path / "models")
    original = CodeLensDB(db_path, use_vec=True)
    if not original.use_vec:
        original.close()
        pytest.skip("sqlite-vec cannot be loaded by this Python")
    write(repo, "auth.py", AUTH)
    ix = Indexer(repo, db=original, embedder=embedder)
    ix.index()
    original.close()

    monkeypatch.setattr(Settings, "EMBED_MODEL", "another-model")
    fallback = CodeLensDB(db_path, use_vec=False)
    try:
        assert fallback.count(ix.repo) == 2
        assert not fallback.has_embeddings(ix.repo)
        Indexer(repo, db=fallback, embedder=embedder).index()
    finally:
        fallback.close()

    restored = CodeLensDB(db_path, use_vec=True)
    try:
        assert restored.vector_search(embedder.embed_query("refresh token"), repo=ix.repo)
    finally:
        restored.close()


def test_sentence_word_matching_a_helper_name_is_not_boosted(db, embedder, repo):
    write(repo, "text.py", "def split_identifier(ident):\n    \"\"\"Break camelCase names into words.\"\"\"\n    return ident\n")
    write(repo, "tests/helpers.py", "def names(res):\n    return [r for r in res]\n")
    ix = Indexer(repo, db=db)
    ix.index()
    assert search("break camelCase names into words", repo=ix.repo)["results"][0]["symbol_name"] == "split_identifier"
    assert search("names", repo=ix.repo)["results"][0]["symbol_name"] == "names"


def test_failed_begin_raises_the_real_error(db, monkeypatch):
    class LockedConn:
        def execute(self, sql, *args):
            if sql.startswith("BEGIN"):
                raise sqlite3.OperationalError("database is locked")
            raise AssertionError(f"unexpected {sql}")

    monkeypatch.setattr(db, "_conn", lambda: LockedConn())
    with pytest.raises(sqlite3.OperationalError, match="locked"):
        db.remove_file("/repo", "a.py")
def test_watcher_start_failure_is_not_fatal(tmp_path, monkeypatch):
    from backend import indexer as indexer_mod

    def boom(self):
        raise OSError("inotify watch limit reached")

    monkeypatch.setattr(indexer_mod.Observer, "start", boom)
    idx = indexer_mod.Indexer(str(tmp_path), db=object(), embedder=object())
    idx.start_watchdog()
    assert idx.observer is None
