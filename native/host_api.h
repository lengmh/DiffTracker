#pragma once
#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>

#ifdef _WIN32
/* Node-API 8 exports come from the embedding executable. Use its public
 * C ABI without an Electron-version-specific import library. */
#include <windows.h>
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);
typedef void (*napi_finalize)(napi_env, void *, void *);
typedef enum { napi_undefined, napi_null, napi_boolean, napi_number, napi_string,
               napi_symbol, napi_object } napi_valuetype;
typedef struct { uint64_t lower, upper; } napi_type_tag;
#define HOST_API(F) \
    F(napi_throw_error, (napi_env, const char *, const char *)) \
    F(napi_get_cb_info, (napi_env, napi_callback_info, size_t *, napi_value *, napi_value *, void **)) \
    F(napi_create_function, (napi_env, const char *, size_t, napi_callback, void *, napi_value *)) \
    F(napi_set_named_property, (napi_env, napi_value, const char *, napi_value)) \
    F(napi_get_value_string_utf8, (napi_env, napi_value, char *, size_t, size_t *)) \
    F(napi_create_string_utf8, (napi_env, const char *, size_t, napi_value *)) \
    F(napi_create_external, (napi_env, void *, napi_finalize, void *, napi_value *)) \
    F(napi_get_value_external, (napi_env, napi_value, void **)) \
    F(napi_type_tag_object, (napi_env, napi_value, const napi_type_tag *)) \
    F(napi_check_object_type_tag, (napi_env, napi_value, const napi_type_tag *, bool *)) \
    F(napi_create_array, (napi_env, napi_value *)) \
    F(napi_get_array_length, (napi_env, napi_value, uint32_t *)) \
    F(napi_get_element, (napi_env, napi_value, uint32_t, napi_value *)) \
    F(napi_set_element, (napi_env, napi_value, uint32_t, napi_value)) \
    F(napi_get_value_double, (napi_env, napi_value, double *)) \
    F(napi_create_double, (napi_env, double, napi_value *)) \
    F(napi_typeof, (napi_env, napi_value, napi_valuetype *)) \
    F(napi_is_buffer, (napi_env, napi_value, bool *)) \
    F(napi_get_buffer_info, (napi_env, napi_value, void **, size_t *)) \
    F(napi_create_buffer_copy, (napi_env, size_t, const void *, void **, napi_value *)) \
    F(napi_get_null, (napi_env, napi_value *)) \
    F(napi_get_undefined, (napi_env, napi_value *))
#define DECLARE(name, args) static int (*name)args;
HOST_API(DECLARE)
static BOOL CALLBACK resolve_exports(PINIT_ONCE once, PVOID param, PVOID *context) {
    (void)once; (void)param; (void)context;
    HMODULE host = GetModuleHandleW(NULL);
    if (!host) return FALSE;
#define RESOLVE(name, args) name = (int (*)args)GetProcAddress(host, #name); if (!name) return FALSE;
    HOST_API(RESOLVE)
    return TRUE;
}
static int load_api(void) {
    static INIT_ONCE once = INIT_ONCE_STATIC_INIT;
    return InitOnceExecuteOnce(&once, resolve_exports, NULL, NULL);
}
#define HOST_MODULE __declspec(dllexport) napi_value napi_register_module_v1(napi_env env, napi_value exports)
#else
#define NAPI_VERSION 8
#include <node_api.h>
static int load_api(void) { return 1; }
#define HOST_MODULE NAPI_MODULE_INIT()
#endif
