/* Node-API binding for the bundled SQLite engine. All calls are made
 * on the storage worker. Only SQL owned by the extension reaches this file. */
#include "host_api.h"
#include "sqlite_api.h"
#include <limits.h>
#include <stdlib.h>
#include <string.h>

typedef struct { sqlite3 *db; } connection;
static const napi_type_tag db_tag = { 0xb40e72b008d32755ULL, 0x93096df7ef76b983ULL };

static napi_value fail(napi_env env, const char *reason) {
    napi_throw_error(env, "ERR_REVIEW_SQLITE", reason);
    return NULL;
}

static void finish(napi_env env, void *data, void *hint) {
    (void)env; (void)hint;
    connection *c = data;
    if (c->db) sqlite3_close_v2(c->db);
    free(c);
}

static char *utf8(napi_env env, napi_value value, int *len) {
    size_t n = 0, written = 0;
    if (napi_get_value_string_utf8(env, value, NULL, 0, &n) || n >= INT_MAX) return NULL;
    char *s = malloc(n + 1);
    if (!s) return NULL;
    if (napi_get_value_string_utf8(env, value, s, n + 1, &written) || n != written) {
        free(s);
        return NULL;
    }
    *len = (int)n;
    return s;
}

static napi_value connect_db(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2], result;
    double mode;
    int len;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) || argc != 2 ||
        napi_get_value_double(env, args[1], &mode) || (mode != 1 && mode != 2 && mode != 6)) {
        return fail(env, "Invalid SQLite open arguments");
    }
    char *name = utf8(env, args[0], &len);
    if (!name || !len || strlen(name) != (size_t)len) {
        free(name);
        return fail(env, "Invalid SQLite file name");
    }
    connection *c = calloc(1, sizeof(connection));
    if (!c) { free(name); return fail(env, "Out of memory"); }
    int rc = sqlite3_open_v2(name, &c->db, (int)mode, NULL);
    free(name);
    if (rc || napi_create_external(env, c, finish, NULL, &result)) {
        finish(env, c, NULL);
        return fail(env, "Cannot open SQLite database");
    }
    if (napi_type_tag_object(env, result, &db_tag)) return fail(env, "Cannot tag SQLite handle");
    return result;
}

static connection *handle(napi_env env, napi_value value) {
    bool valid = false;
    void *data = NULL;
    if (napi_check_object_type_tag(env, value, &db_tag, &valid) || !valid ||
        napi_get_value_external(env, value, &data) || !data) return NULL;
    connection *c = data;
    return c->db ? c : NULL;
}

static napi_value disconnect_db(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg, output;
    connection *c;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) || argc != 1 ||
        !(c = handle(env, arg))) return fail(env, "Invalid SQLite connection");
    if (sqlite3_close_v2(c->db)) return fail(env, "SQLite close failed");
    c->db = NULL;
    if (napi_get_undefined(env, &output)) return NULL;
    return output;
}

static int bind_arg(napi_env env, sqlite3_stmt *st, int i, napi_value value) {
    napi_valuetype kind;
    double number;
    size_t size;
    void *data = NULL;
    bool buffer = false;
    if (napi_typeof(env, value, &kind)) return 1;
    switch (kind) {
        case napi_string: {
            int len;
            char *s = utf8(env, value, &len);
            if (!s) return 1;
            int rc = sqlite3_bind_text(st, i, s, len, SQLITE_TRANSIENT);
            free(s);
            return rc;
        }
        case napi_number:
            if (napi_get_value_double(env, value, &number)) return 1;
            return sqlite3_bind_double(st, i, number);
        case napi_null:
            return sqlite3_bind_null(st, i);
        case napi_object:
            if (napi_is_buffer(env, value, &buffer) || !buffer ||
                napi_get_buffer_info(env, value, &data, &size) || size > INT_MAX) return 1;
            return sqlite3_bind_blob(st, i, size ? data : (const void *)"", (int)size, SQLITE_TRANSIENT);
        default: return 1;
    }
}

static int get_value(napi_env env, sqlite3_stmt *st, int i, napi_value *out) {
    int kind = sqlite3_column_type(st, i);
    if (kind == SQLITE_NULL) return napi_get_null(env, out);
    if (kind == SQLITE_BLOB) {
        const void *data = sqlite3_column_blob(st, i);
        int n = sqlite3_column_bytes(st, i);
        if (n && !data) return 1;
        return napi_create_buffer_copy(env, (size_t)n, n ? data : (const void *)"", NULL, out);
    }
    if (kind == SQLITE_TEXT) {
        const char *text = (const char *)sqlite3_column_text(st, i);
        if (!text) return 1;
        return napi_create_string_utf8(env, text, (size_t)sqlite3_column_bytes(st, i), out);
    }
    return napi_create_double(env, sqlite3_column_double(st, i), out);
}

static napi_value query(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3], out, value, row;
    connection *c;
    sqlite3_stmt *st = NULL;
    uint32_t count = 0, index = 0;
    int len, rc;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) || argc < 2 ||
        !(c = handle(env, args[0]))) return fail(env, "Invalid SQLite connection");
    char *sql = utf8(env, args[1], &len);
    if (!sql || !len || strlen(sql) != (size_t)len) { free(sql); return fail(env, "Invalid SQL"); }
    if (argc == 2) {
        rc = sqlite3_exec(c->db, sql, NULL, NULL, NULL);
        free(sql);
        if (rc) return fail(env, sqlite3_errmsg(c->db));
        if (napi_get_undefined(env, &out)) return NULL;
        return out;
    }
    rc = sqlite3_prepare_v2(c->db, sql, len, &st, NULL);
    free(sql);
    if (rc || !st) return fail(env, sqlite3_errmsg(c->db));
    if (napi_get_array_length(env, args[2], &count) ||
        count != (uint32_t)sqlite3_bind_parameter_count(st) || napi_create_array(env, &out)) goto invalid;
    for (uint32_t i = 0; i < count; i++) {
        if (napi_get_element(env, args[2], i, &value) || bind_arg(env, st, (int)i + 1, value)) goto invalid;
    }
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        if (napi_create_array(env, &row)) goto invalid;
        for (int i = 0; i < sqlite3_column_count(st); i++) {
            if (get_value(env, st, i, &value) || napi_set_element(env, row, (uint32_t)i, value)) goto invalid;
        }
        if (napi_set_element(env, out, index++, row)) goto invalid;
    }
    if (sqlite3_finalize(st) || rc != SQLITE_DONE) return fail(env, sqlite3_errmsg(c->db));
    return out;
invalid:
    sqlite3_finalize(st);
    return fail(env, "Invalid statement data");
}

HOST_MODULE {
    napi_value fn, id;
    if (!load_api()) return NULL;
    const char *source = sqlite3_sourceid();
    if (sqlite3_threadsafe() != 1 || !sqlite3_compileoption_used("OMIT_LOAD_EXTENSION") ||
        sqlite3_compileoption_used("OMIT_WAL") || strcmp(source, SQLITE_SOURCE_ID) ||
        napi_create_string_utf8(env, source, strlen(source), &id) ||
        napi_set_named_property(env, exports, "sourceId", id)) {
        return fail(env, "Unexpected SQLite engine or build options");
    }
#define ADD(name, callback) \
    if (napi_create_function(env, name, strlen(name), callback, NULL, &fn) || \
        napi_set_named_property(env, exports, name, fn)) return NULL
    ADD("open", connect_db);
    ADD("close", disconnect_db);
    ADD("query", query);
    return exports;
}
