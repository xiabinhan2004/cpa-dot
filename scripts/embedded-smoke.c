#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <dlfcn.h>
#include <unistd.h>
#include <stdatomic.h>
#endif
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef struct { void *ptr; size_t len; } buffer;
typedef int (*host_call_fn)(void *, const char *, const uint8_t *, size_t, buffer *);
typedef void (*free_fn)(void *, size_t);
typedef int (*plugin_call_fn)(const char *, const uint8_t *, size_t, buffer *);
typedef void (*shutdown_fn)(void);
typedef struct { uint32_t abi_version; void *ctx; host_call_fn call; free_fn free_buffer; } host_api;
typedef struct { uint32_t abi_version; plugin_call_fn call; free_fn free_buffer; shutdown_fn shutdown; } plugin_api;
typedef int (*init_fn)(const host_api *, plugin_api *);

#if defined(_WIN32)
static volatile LONG operation_calls = 0;
static void note_operation(void) { InterlockedIncrement(&operation_calls); }
static int saw_operation(void) { return InterlockedCompareExchange(&operation_calls, 0, 0) > 0; }
#else
static atomic_int operation_calls = 0;
static void note_operation(void) { atomic_fetch_add(&operation_calls, 1); }
static int saw_operation(void) { return atomic_load(&operation_calls) > 0; }
#endif

static int host_call(void *ctx, const char *method, const uint8_t *request,
                     size_t length, buffer *response) {
    (void)ctx; (void)request; (void)length; (void)response;
    if (strcmp(method, "host.http.operation_open") == 0) note_operation();
    return 1;
}
static void host_free(void *ptr, size_t length) { (void)length; free(ptr); }
static char *encode64(const char *value) {
    static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t n = strlen(value), out = 4 * ((n + 2) / 3), i, j = 0;
    char *encoded = malloc(out + 1);
    if (!encoded) return NULL;
    for (i = 0; i < n; i += 3) {
        uint32_t b = (uint32_t)(unsigned char)value[i] << 16;
        if (i + 1 < n) b |= (uint32_t)(unsigned char)value[i + 1] << 8;
        if (i + 2 < n) b |= (unsigned char)value[i + 2];
        encoded[j++] = alphabet[(b >> 18) & 63]; encoded[j++] = alphabet[(b >> 12) & 63];
        encoded[j++] = i + 1 < n ? alphabet[(b >> 6) & 63] : '=';
        encoded[j++] = i + 2 < n ? alphabet[b & 63] : '=';
    }
    encoded[j] = '\0';
    return encoded;
}

int main(int argc, char **argv) {
    if (argc != 2) { fprintf(stderr, "usage: %s LIBRARY\n", argv[0]); return 2; }
#if defined(_WIN32)
    HMODULE library = LoadLibraryA(argv[1]);
    if (!library) { fprintf(stderr, "LoadLibrary failed: %lu\n", (unsigned long)GetLastError()); return 1; }
    FARPROC symbol = GetProcAddress(library, "cliproxy_plugin_init");
    init_fn init = NULL;
    _Static_assert(sizeof(symbol) == sizeof(init), "function pointer size");
    memcpy(&init, &symbol, sizeof(init));
    const char *base = getenv("TEMP");
    const char *separator = "\\";
    unsigned long pid = (unsigned long)GetCurrentProcessId();
#else
    void *library = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    if (!library) { fprintf(stderr, "dlopen: %s\n", dlerror()); return 1; }
    init_fn init = (init_fn)dlsym(library, "cliproxy_plugin_init");
    const char *base = getenv("TMPDIR");
    const char *separator = "/";
    unsigned long pid = (unsigned long)getpid();
#endif
    if (!base || !*base) base = ".";
    char path[4096];
    int count = snprintf(path, sizeof(path), "%s%sdot-smoke-auth-%lu-%lu.json", base, separator, pid, (unsigned long)time(NULL));
    if (count < 0 || (size_t)count >= sizeof(path)) return 1;
#if defined(_WIN32)
    for (char *c = path; *c; ++c) if (*c == '\\') *c = '/';
#endif
    FILE *auth = fopen(path, "wb");
    if (!auth) return 1;
    fputs("{\"access_token\":\"fixture-smoke-token\"}", auth);
    if (fclose(auth) != 0) { remove(path); return 1; }
    char config[8192];
    count = snprintf(config, sizeof(config), "auth_path: '%s'\nworker_path: 'missing-legacy-worker.mjs'\nnode_path: 'missing-legacy-node'\n", path);
    if (count < 0 || (size_t)count >= sizeof(config)) { remove(path); return 1; }
    char *config64 = encode64(config);
    char *payload64 = encode64("{\"model\":\"dot/gpt-6.2-sol\",\"messages\":[{\"role\":\"user\",\"content\":\"fixture\"}]}");
    int valid = 0;
    plugin_api plugin = {0};
    if (!config64 || !payload64 || !init) goto done;
    host_api host = {1, NULL, host_call, host_free};
    if (init(&host, &plugin) != 0 || !plugin.call || !plugin.free_buffer || !plugin.shutdown) goto done;
    size_t lifecycle_size = strlen(config64) + 128;
    char *lifecycle = malloc(lifecycle_size);
    if (!lifecycle) goto shutdown;
    snprintf(lifecycle, lifecycle_size, "{\"schema_version\":6,\"config_yaml\":\"%s\"}", config64);
    buffer response = {0};
    if (plugin.call("plugin.register", (const uint8_t *)lifecycle, strlen(lifecycle), &response) != 0 || !response.ptr) { free(lifecycle); goto shutdown; }
    char *registration = malloc(response.len + 1);
    if (!registration) { plugin.free_buffer(response.ptr, response.len); free(lifecycle); goto shutdown; }
    memcpy(registration, response.ptr, response.len); registration[response.len] = '\0';
    int registered = strstr(registration, "\"ok\":true") != NULL;
    free(registration); plugin.free_buffer(response.ptr, response.len); free(lifecycle);
    if (!registered) goto shutdown;
    size_t request_size = strlen(payload64) + 256;
    char *request = malloc(request_size);
    if (!request) goto shutdown;
    snprintf(request, request_size, "{\"Model\":\"dot/gpt-6.2-sol\",\"Format\":\"openai\",\"SourceFormat\":\"openai\",\"Payload\":\"%s\",\"host_callback_id\":\"fixture\"}", payload64);
    response.ptr = NULL; response.len = 0;
    if (plugin.call("executor.execute", (const uint8_t *)request, strlen(request), &response) == 0 && response.ptr) {
        char *result = malloc(response.len + 1);
        if (result) {
            memcpy(result, response.ptr, response.len); result[response.len] = '\0';
            valid = strstr(result, "Dot worker request failed") != NULL && saw_operation();
            if (!valid) fprintf(stderr, "embedded execution failed or missed host operation: %s\n", result);
            free(result);
        }
        plugin.free_buffer(response.ptr, response.len);
    }
    free(request);
shutdown:
    plugin.shutdown();
done:
    free(config64); free(payload64); remove(path);
#if defined(_WIN32)
    FreeLibrary(library);
#else
    dlclose(library);
#endif
    if (!valid) { fprintf(stderr, "embedded worker did not reach the host fixture\n"); return 1; }
    puts("Embedded worker reached the host HTTP callback despite stale legacy paths");
    return 0;
}
