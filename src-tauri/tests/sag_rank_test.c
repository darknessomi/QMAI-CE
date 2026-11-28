#include <assert.h>
#include <math.h>
#include <sqlite3.h>
#include <stdio.h>

int sag_register_rank(sqlite3 *db);

static sqlite3_stmt *prepare(sqlite3 *db, const char *sql) {
    sqlite3_stmt *statement = NULL;
    int rc = sqlite3_prepare_v2(db, sql, -1, &statement, NULL);
    if (rc != SQLITE_OK) fprintf(stderr, "SQLite: %s\n", sqlite3_errmsg(db));
    assert(rc == SQLITE_OK);
    return statement;
}

static void seed_documents(sqlite3 *db) {
    const char *sql =
        "CREATE VIRTUAL TABLE docs USING fts5(title, body);"
        "INSERT INTO docs VALUES ('river river', 'north bank');"
        "INSERT INTO docs VALUES ('canal', 'river port');"
        "INSERT INTO docs VALUES ('delta', 'canal road');"
        "INSERT INTO docs VALUES ('market', 'stone bridge');";
    assert(sqlite3_exec(db, sql, NULL, NULL, NULL) == SQLITE_OK);
}

static void assert_cached_scores_match_fts5(sqlite3 *db) {
    sqlite3_stmt *stats = prepare(
        db, "SELECT sag_stats(docs) FROM docs WHERE docs MATCH 'river OR canal' LIMIT 1");
    assert(sqlite3_step(stats) == SQLITE_ROW);
    assert(sqlite3_column_type(stats, 0) == SQLITE_BLOB);
    assert(sqlite3_column_bytes(stats, 0) == 3 * (int)sizeof(double));

    sqlite3_stmt *scores = prepare(
        db, "SELECT rowid, sag_bm25(docs, ?1, 8.0, 1.0), bm25(docs, 8.0, 1.0), sag_token_count(docs)"
            " FROM docs WHERE docs MATCH 'river OR canal' AND rowid <> 3 ORDER BY rowid");
    assert(sqlite3_bind_blob(scores, 1, sqlite3_column_blob(stats, 0),
                            sqlite3_column_bytes(stats, 0), SQLITE_TRANSIENT) == SQLITE_OK);
    assert(sqlite3_finalize(stats) == SQLITE_OK);

    for (int rowid = 1; rowid <= 2; ++rowid) {
        assert(sqlite3_step(scores) == SQLITE_ROW);
        assert(sqlite3_column_int(scores, 0) == rowid);
        double cached = sqlite3_column_double(scores, 1);
        double builtin = sqlite3_column_double(scores, 2);
        assert(cached < 0.0);
        assert(fabs(cached - builtin) < 1e-12);
        assert(sqlite3_column_int(scores, 3) == (rowid == 1 ? 4 : 3));
    }
    assert(sqlite3_step(scores) == SQLITE_DONE);
    assert(sqlite3_finalize(scores) == SQLITE_OK);
}

static void assert_malformed_statistics_report_an_error(sqlite3 *db) {
    sqlite3_stmt *query = prepare(
        db, "SELECT sag_bm25(docs, X'01') FROM docs WHERE docs MATCH 'river'");
    assert(sqlite3_step(query) == SQLITE_MISMATCH);
    sqlite3_finalize(query);
}

int main(void) {
    sqlite3 *db = NULL;
    assert(sqlite3_open(":memory:", &db) == SQLITE_OK);
    assert(sag_register_rank(db) == SQLITE_OK);
    seed_documents(db);
    assert_cached_scores_match_fts5(db);
    assert_malformed_statistics_report_an_error(db);
    assert(sqlite3_close(db) == SQLITE_OK);
}
